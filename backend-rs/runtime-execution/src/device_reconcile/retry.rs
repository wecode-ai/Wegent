// SPDX-License-Identifier: Apache-2.0

use super::{ExecutionRow, NaiveDateTime};
use crate::execution_intent::retry_execution_payload;
use crate::project_chat_message::{Message, message_activity_key};
use crate::sql_support::StatementArg;
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};

/// The reply has a single card keyed by the triggering comment. Return it to
/// the same pending state as initial admission before the new attempt starts.
pub(super) async fn rebind_comment(
    tx: &mut impl MysqlTransaction,
    card: &mut Message,
    previous: i64,
    retry: i64,
) -> MysqlResult<()> {
    if card.trigger_message_id.is_empty() || card.metadata.0["execution_id"] != previous {
        return Ok(());
    }
    card.metadata = Json(json!({"execution_id":retry,"run_status":"queued"}));
    card.content.clear();
    card.status = "pending".into();
    card.message_type = "agent_status".into();
    card.runtime_device_id.clear();
    tx.execute(
        "UPDATE project_chat_messages SET content='',status='pending',message_type='agent_status',
         metadata=?,runtime_device_id='',runtime_activity_key=? WHERE id=?",
        (
            Json(&card.metadata.0),
            message_activity_key(&card.message_id),
            card.id,
        ),
    )
    .await?;
    Ok(())
}

/// `_new_retry_attempt`: one isolated queued attempt after Runtime proved the
/// previous one ended.
pub(super) async fn insert_retry_attempt<T: MysqlTransaction>(
    transaction: &mut T,
    previous: &ExecutionRow,
    intent: &Value,
    now: NaiveDateTime,
) -> MysqlResult<i64> {
    let payload = retry_execution_payload(intent)?;
    let args: Vec<Option<StatementArg>> = vec![
        previous.loop_item_id.clone().map(StatementArg::Str),
        previous.cloud_project_id.clone().map(StatementArg::Str),
        previous.executor_owner_user_id.map(StatementArg::Int),
        previous.agent_id.clone().map(StatementArg::Str),
        previous.team_id.map(StatementArg::Int),
        previous.automation_run_id.clone().map(StatementArg::Str),
        previous
            .execution_environment
            .clone()
            .map(StatementArg::Str),
        previous.execution_device_id.clone().map(StatementArg::Str),
        previous.assigner_user_id.map(StatementArg::Int),
        previous.priority_weight.map(StatementArg::Int),
        Some(StatementArg::DateTime(now)),
        Some(StatementArg::Int(previous.attempt_no.unwrap_or(0) + 1)),
        Some(StatementArg::Int(previous.id)),
        previous.execution_scope.clone().map(StatementArg::Str),
        previous.execution_note.clone().map(StatementArg::Str),
        Some(StatementArg::Str(
            if previous
                .approval_status
                .as_deref()
                .is_some_and(|value| !value.is_empty())
            {
                "approved".to_owned()
            } else {
                String::new()
            },
        )),
        previous.approved_by_user_id.map(StatementArg::Int),
        previous.approved_at.map(StatementArg::DateTime),
        Some(StatementArg::Str(payload)),
        Some(StatementArg::Int(previous.retry_attempt.unwrap_or(0) + 1)),
        Some(StatementArg::Int(previous.max_retries.unwrap_or(0))),
    ];
    let inserted = transaction
        .execute(
            "INSERT INTO loop_item_executions (loop_item_id, cloud_project_id, \
             executor_owner_user_id, agent_id, team_id, automation_run_id, execution_environment, \
             execution_device_id, assigner_user_id, status, priority_weight, queued_at, attempt_no, \
             previous_execution_id, execution_scope, execution_note, approval_status, \
             approved_by_user_id, approved_at, execution_payload, retry_attempt, max_retries, \
             observed_state, sync_state, error_message) \
             VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?,'unconfirmed','pending','')",
            args,
        )
        .await?;
    Ok(inserted.last_insert_id as i64)
}
