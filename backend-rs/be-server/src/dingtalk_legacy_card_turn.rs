// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable existing-task turns submitted from a verified DingTalk card.

use anyhow::{Context, Result, ensure};
use brz_mysql::MysqlTransactionService;
use serde_json::{Value, json};
use wegent_backend_persistence::request_sql::{RequestSql, RouteKey, fetch_optional_as};
use wegent_backend_persistence::sql_support::StatementArg::{Int, Str};
use wegent_capabilities::task_skills::kinds::KindCacheStore;
use wegent_channel_streaming::dingtalk_card_identity::AuthorizedCardAccount;
use wegent_channel_streaming::dingtalk_card_inbox::{CardActionRecord, CardActionState};
use wegent_execution_preparation::resolution::resolve_team_bots_on;
use wegent_python_compat::json_compat::python_json_value;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};
use wegent_responses_api::continuation::{apply_request_labels, mark_pending};
use wegent_task_store::message_pair::{next_message_ids, subtask_rows};
use wegent_task_store::task_store::TaskStore;
use wegent_task_store::task_store_create::CreateSubtasksRequest;
use wegent_task_store::task_store_executor_reference::AssistantExecutor;

use crate::dingtalk_card_collaboration::{
    LockedCardTask, join_locked_card_task_on, lock_card_task_on, still_has_access,
};

/// The durable IDs and execution address. A recovery caller must separately
/// claim a pending assistant turn before scheduling execution.
#[derive(Debug)]
pub struct LegacyCardTurn {
    pub task_id: i64,
    pub owner_user_id: i64,
    pub sender_user_id: i64,
    pub user_subtask_id: i64,
    pub assistant_subtask_id: i64,
    pub assistant_status: String,
    pub executor: AssistantExecutor,
}

#[derive(Debug)]
pub enum LegacyCardSubmission {
    Inserted { turn: LegacyCardTurn, joined: bool },
    AlreadyStored(LegacyCardTurn),
}

/// Persist one new text turn while the caller owns its card receipt submission
/// lease. The same MySQL transaction owns membership, task state and subtasks.
/// The caller must roll back on error and release the lease before dispatch.
pub async fn persist_legacy_card_turn_on(
    transaction: &mut MysqlTransactionService,
    store: &dyn TaskStore,
    kinds: &KindCacheStore<'_, brz_mysql::MysqlService>,
    actor: &AuthorizedCardAccount<'_>,
    record: &CardActionRecord,
) -> Result<LegacyCardSubmission> {
    let task_id = validate_receipt(actor, record)?;
    let tables = store
        .message_storage_tables_on(transaction, task_id)
        .await?;
    let mut task = lock_card_task_on(transaction, &tables.tasks, actor).await?;
    if let Some(turn) = recover_locked(transaction, &tables.subtasks, &task, actor, record).await? {
        return Ok(LegacyCardSubmission::AlreadyStored(turn));
    }
    let prompt = prepare_text(&task, actor, record)?;
    let team = resolve_team(transaction, kinds, &task).await?;
    let membership = join_locked_card_task_on(transaction, &tables.tasks, actor, &mut task).await?;
    let turn = insert_turn(
        transaction,
        store,
        &mut task,
        actor.user_id(),
        record,
        prompt,
        &team,
    )
    .await?;
    Ok(LegacyCardSubmission::Inserted {
        turn,
        joined: membership.joined,
    })
}

/// Look for an event submitted before a crash. If absent, this path never
/// creates a replacement turn, so a running receipt can remain uncertain.
pub async fn recover_legacy_card_turn_on(
    transaction: &mut MysqlTransactionService,
    store: &dyn TaskStore,
    actor: &AuthorizedCardAccount<'_>,
    record: &CardActionRecord,
) -> Result<Option<LegacyCardTurn>> {
    let task_id = validate_receipt(actor, record)?;
    let tables = store
        .message_storage_tables_on(transaction, task_id)
        .await?;
    let task = lock_card_task_on(transaction, &tables.tasks, actor).await?;
    recover_locked(transaction, &tables.subtasks, &task, actor, record).await
}

fn validate_receipt(actor: &AuthorizedCardAccount<'_>, record: &CardActionRecord) -> Result<i64> {
    ensure!(
        actor.authorizes_record(record),
        "DingTalk card receipt does not match the authorized actor"
    );
    ensure!(
        !record.event_id.is_empty(),
        "DingTalk card receipt lacks a message ID"
    );
    actor
        .legacy_task_id()
        .filter(|id| *id > 0)
        .context("Invalid legacy DingTalk task address")
}

fn prepare_text<'a>(
    task: &LockedCardTask,
    actor: &AuthorizedCardAccount<'_>,
    record: &'a CardActionRecord,
) -> Result<&'a str> {
    ensure!(
        record.state == CardActionState::Running,
        "DingTalk card receipt must be marked running before submitting"
    );
    ensure!(record.binding.ready, "回答仍在生成，请完成后再追问");
    ensure!(
        actor.can_join_bound_group() || task.client_origin != "wework",
        "Wework 任务私聊已改为助理模式，请先发送 /standin。"
    );
    let task_status = task.document["status"]["status"].as_str();
    ensure!(
        !matches!(task_status, Some("RUNNING" | "PENDING")),
        "Task is still running"
    );
    ensure!(task_status != Some("DELETE"), "原任务已不可用");
    ensure!(
        task.document.get("status").is_none_or(Value::is_object),
        "Invalid task status"
    );
    let prompt = record.text.trim();
    ensure!(
        !prompt.is_empty() && record.text.chars().count() <= 20_000,
        "Invalid DingTalk card follow-up text"
    );
    Ok(prompt)
}

struct ResolvedTeam {
    id: i64,
    bot_ids: Vec<i64>,
}

async fn resolve_team(
    transaction: &mut MysqlTransactionService,
    kinds: &KindCacheStore<'_, brz_mysql::MysqlService>,
    task: &LockedCardTask,
) -> Result<ResolvedTeam> {
    let team_ref = &task.document["spec"]["teamRef"];
    let name = team_ref["name"]
        .as_str()
        .filter(|name| !name.is_empty())
        .context("Invalid task team reference")?;
    let namespace = team_ref["namespace"].as_str().unwrap_or("default");
    let team_owner = team_ref["user_id"].as_i64().unwrap_or(task.owner_user_id);
    let statement = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Team' \
                             AND kinds.namespace = ? AND kinds.name = ? AND kinds.user_id = ? \
                             AND kinds.is_active = true LIMIT 1"
    );
    let team: KindRow = fetch_optional_as(
        transaction,
        RouteKey::None,
        &statement,
        vec![
            Str(namespace.to_owned()),
            Str(name.to_owned()),
            Int(team_owner),
        ],
    )
    .await?
    .context("Task team not found")?;
    let bots = resolve_team_bots_on(transaction, kinds, team.user_id, &team.json.0).await?;
    ensure!(!bots.bot_ids.is_empty(), "No valid bots found in team");
    Ok(ResolvedTeam {
        id: team.id,
        bot_ids: bots.bot_ids,
    })
}

fn card_user_result(record: &CardActionRecord) -> Value {
    json!({"source": {
        "source": "im",
        "channel_type": "dingtalk",
        "channel_label": "钉钉",
        "channel_id": record.binding.channel_id,
        "message_id": record.event_id,
    }})
}

async fn insert_turn(
    transaction: &mut MysqlTransactionService,
    store: &dyn TaskStore,
    task: &mut LockedCardTask,
    sender_user_id: i64,
    record: &CardActionRecord,
    prompt: &str,
    team: &ResolvedTeam,
) -> Result<LegacyCardTurn> {
    let now = chrono::Local::now().naive_local();
    let mysql_time = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    mark_pending(
        &mut task.document,
        &now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
    );
    let model_id = task.document["metadata"]["labels"]["modelId"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    apply_request_labels(
        &mut task.document,
        model_id.as_deref(),
        model_id.is_some(),
        None,
    );
    ensure!(
        store
            .update_task_json_on(
                transaction,
                task.task_id,
                task.owner_user_id,
                &python_json_value(&task.document),
                &mysql_time
            )
            .await?
            == 1,
        "DingTalk task did not reach pending status"
    );
    let maximum = store
        .max_subtask_message_id(transaction, task.task_id)
        .await?;
    let ids = message_ids(&task.document, maximum)?;
    let encoded_bots = python_json_value(&json!(team.bot_ids));
    let user_result = python_json_value(&card_user_result(record));
    let (mut user, assistant) = subtask_rows(
        task.owner_user_id,
        task.task_id,
        team.id,
        &encoded_bots,
        prompt,
        &mysql_time,
        ids,
    );
    user.sender_user_id = sender_user_id;
    user.result = &user_result;
    let pair = store
        .create_user_and_assistant_subtasks_with_executor_reference(
            transaction,
            &CreateSubtasksRequest {
                user_subtask: user,
                assistant_subtask: assistant,
            },
        )
        .await?;
    ensure!(
        pair.user_subtask_id > 0 && pair.assistant_subtask_id > 0,
        "DingTalk task turn insert was incomplete"
    );
    Ok(LegacyCardTurn {
        task_id: task.task_id,
        owner_user_id: task.owner_user_id,
        sender_user_id,
        user_subtask_id: pair.user_subtask_id,
        assistant_subtask_id: pair.assistant_subtask_id,
        assistant_status: "PENDING".to_owned(),
        executor: pair.executor,
    })
}

fn message_ids(
    task: &Value,
    local_max: Option<i64>,
) -> Result<wegent_task_store::message_pair::MessageIds> {
    // Source uses the immediate fork's immutable inherited cutoff and the
    // current task's latest message ID, whichever is greater.
    let inherited = task["spec"]["fork"]["afterMessageId"]
        .as_i64()
        .unwrap_or_default();
    let last = local_max.unwrap_or_default().max(inherited).max(0);
    ensure!(last <= i64::MAX - 2, "DingTalk task message IDs exhausted");
    Ok(next_message_ids(Some(last)))
}

async fn recover_locked(
    transaction: &mut MysqlTransactionService,
    table: &str,
    task: &LockedCardTask,
    actor: &AuthorizedCardAccount<'_>,
    record: &CardActionRecord,
) -> Result<Option<LegacyCardTurn>> {
    let statement = format!(
        "SELECT id, user_id, sender_user_id, message_id FROM `{table}` \
        WHERE task_id = ? AND `role` = 'USER' \
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(result, '$.source.channel_type')) = BINARY 'dingtalk' \
        AND JSON_TYPE(JSON_EXTRACT(result, '$.source.channel_id')) = 'INTEGER' \
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(result, '$.source.channel_id')) AS SIGNED) = ? \
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(result, '$.source.message_id')) = BINARY ? \
        LIMIT 2 FOR UPDATE"
    );
    let route = RouteKey::Task(task.task_id as u64);
    let users = transaction
        .fetch_all_rows(
            route,
            &statement,
            vec![
                Int(task.task_id),
                Int(record.binding.channel_id),
                Str(record.event_id.clone()),
            ],
        )
        .await?;
    let user = match users.as_slice() {
        [] => return Ok(None),
        [user] => user,
        _ => anyhow::bail!("Duplicate DingTalk task event has multiple persisted user turns"),
    };
    let owner: i64 = user.get_required("user_id")?;
    let sender = match user.get_required::<i64>("sender_user_id")? {
        0 => owner,
        id => id,
    };
    ensure!(
        owner == task.owner_user_id
            && sender == actor.user_id()
            && still_has_access(transaction, task, actor).await?,
        "DingTalk task event belongs to another account or access was revoked"
    );
    let assistant_statement = format!(
        "SELECT id, status, executor_namespace, executor_name, executor_deleted_at \
        FROM `{table}` WHERE task_id = ? AND user_id = ? AND `role` = 'ASSISTANT' \
        AND parent_id = ? LIMIT 2 FOR UPDATE"
    );
    let assistants = transaction
        .fetch_all_rows(
            route,
            &assistant_statement,
            vec![
                Int(task.task_id),
                Int(task.owner_user_id),
                Int(user.get_required("message_id")?),
            ],
        )
        .await?;
    let [assistant] = assistants.as_slice() else {
        anyhow::bail!("Persisted DingTalk user turn does not have exactly one assistant turn");
    };
    Ok(Some(LegacyCardTurn {
        task_id: task.task_id,
        owner_user_id: owner,
        sender_user_id: sender,
        user_subtask_id: user.get_required("id")?,
        assistant_subtask_id: assistant.get_required("id")?,
        assistant_status: assistant.get_required("status")?,
        executor: AssistantExecutor {
            namespace: assistant
                .get::<String>("executor_namespace")?
                .unwrap_or_default(),
            name: assistant
                .get::<String>("executor_name")?
                .unwrap_or_default(),
            deleted_at: assistant
                .get::<i64>("executor_deleted_at")?
                .unwrap_or_default(),
        },
    }))
}

#[cfg(test)]
mod tests;
