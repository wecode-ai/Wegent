// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `setup_chat_session` for the create flow
//! (`app/services/openapi/chat_session.py` -> `app/services/chat/trigger/
//! lifecycle.py:prepare_execution_session`).
//!
//! The source creates the placeholder Task and its Workspace, rewrites the
//! Task CRD, then numbers and inserts the paired user/assistant subtasks. The
//! recorded create case pins the row values: message ids 1/2 (an empty task
//! numbers from 1), the user subtask `COMPLETED`/`USER` and the assistant
//! subtask `PENDING`/`TEAM`, both carrying `bot_ids` as a JSON array.
use crate::http_compat::FastApiError;
use crate::json_compat::python_json_value;
use crate::request_sql::{RequestSql, RouteKey};
use crate::sql_support::StatementArg;
use crate::task_creation::{
    self, TaskCrdInput, WorkspaceRepository, build_task_crd, build_workspace_payload, task_name,
};
use crate::task_store::{
    CreateSubtasksRequest, CreateTaskShellRequest, TaskStore, WorkspacePayload,
};
use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_task_store::projection::task_column;

use super::continuation;

mod initial;
pub(crate) use initial::InitialSession;

/// The ids `setup_chat_session` returns to the caller.
pub struct ChatSessionSetup {
    pub task_id: i64,
    pub workspace_id: i64,
    pub user_subtask_id: i64,
    pub assistant_subtask_id: i64,
    /// The assistant subtask's `message_id` (`message_ids.next_message_id + 1`).
    pub assistant_message_id: i64,
    /// The user subtask's own `message_id` (`message_ids.next_message_id`).
    /// The `/chat` `chat:send` ACK names this value; deriving it from the
    /// assistant id would couple two independent rows.
    pub user_message_id: i64,
    /// The assistant subtask row's `executor_name` / `executor_namespace`
    /// (`TaskRequestBuilder` copies them onto the execution request).
    pub assistant_executor_name: String,
    pub assistant_executor_namespace: String,
    /// The assistant subtask row's `executor_deleted_at`: `_build_session_context`
    /// reads it to decide whether the persisted sessions join the inherited
    /// list. The create flow inserts the row, so it is always false there.
    pub assistant_executor_deleted: bool,
    /// The inserted assistant subtask's `created_at` (the task-run-metric
    /// hook's captured value, read inside the insert's savepoint).
    pub assistant_created_at: Option<chrono::NaiveDateTime>,
    /// `task_fork_history_resolver.resolve_for_task`'s subtasks: the task's
    /// rows from before this request inserted its pair (empty for a new
    /// task). `ExecutionSessionSetup.existing_subtasks` carries them to the
    /// memory-context builder and the pipeline-handoff branch.
    pub existing_subtasks: Vec<brz_mysql::MysqlRow>,
    /// Bounded subscriptions prepare a separate newest-first memory window.
    pub memory_history: Option<Vec<brz_mysql::MysqlRow>>,
    /// The Task CRD the request built or reused (`session.task` in the
    /// source): the endpoint hands it to `build_execution_request`, and the
    /// memory save reads its `workspaceRef` and `is_group_chat`.
    pub task_json: serde_json::Value,
    /// `_merge_project_workspace`'s selector (`request_builder.py:3119-3143`):
    /// a resumed Task's physical `project_id` (else digit-only
    /// `metadata.labels.projectId`) or the created Task's source group.
    pub workspace_project_id: i64,
    /// The Task's raw physical `project_id` property (`session.task.project_id`
    /// in `chat_session.py:157-166`), `None` when the column is NULL/zero. The
    /// memory metadata uses this value, never the label fallback.
    pub raw_project_id: Option<i64>,
}

impl ChatSessionSetup {
    /// The memory writer uses its own window on bounded subscription turns,
    /// leaving the regular conversation history available for the model.
    pub(super) async fn memory_save_request(
        &self,
        mysql: &MysqlService,
        task_store: &Arc<dyn TaskStore>,
        input: &str,
        user_id: i64,
        user_name: &str,
        team_id: i64,
    ) -> brz_mysql::MysqlResult<super::memory_context::SaveRequest> {
        use super::memory_context;
        let is_group_chat = memory_context::is_group_chat(&self.task_json);
        let messages = memory_context::build_context_messages(
            mysql,
            task_store.as_ref(),
            self.task_id,
            self.memory_history
                .as_deref()
                .unwrap_or(&self.existing_subtasks),
            input,
            user_id,
            user_name,
            is_group_chat,
        )
        .await?;
        Ok(memory_context::SaveRequest {
            messages,
            user_id: user_id.to_string(),
            team_id: team_id.to_string(),
            task_id: self.task_id.to_string(),
            subtask_id: self.user_subtask_id.to_string(),
            workspace_id: memory_context::workspace_id(&self.task_json),
            project_id: memory_context::metadata_project_id(self.raw_project_id),
            is_group_chat,
        })
    }
}

/// `setup_chat_session` inputs after resolution.
pub struct SetupChatSessionInput<'a> {
    /// The authenticated actor and author of the user message.
    pub user_id: i64,
    /// The task and subtask owner. Only an approved group-chat continuation
    /// may use a different owner from the authenticated actor.
    pub owner_user_id: i32,
    /// The resolved `previous_response_id` follow-up: its Task was read on the
    /// request session at `openapi_responses.py:522-547`'s position, before
    /// team and model resolution. `None` creates a new Task.
    pub continuation: Option<continuation::Continuation>,
    pub pipeline: bool,
    /// Subscription-only DB window. None preserves ordinary chat preparation.
    pub history_window: Option<i64>,
    /// A Socket.IO group continuation can hydrate its cache after committing.
    pub deferred_history_limit: Option<i64>,
    pub(crate) form_lock: Option<ContinuationLock>,
    pub team_id: i64,
    pub bot_ids: &'a [i64],
    pub create_assistant: bool,
    pub model_override_type: Option<&'a str>,
    pub model_options: Option<&'a serde_json::Value>,
    pub input_text: &'a str,
    pub user_result: Option<&'a serde_json::Value>,
    pub additional_skills: &'a [serde_json::Value],
    /// The Task CRD template; its `task_id` is replaced with the allocated id.
    pub crd: TaskCrdInput<'a>,
    pub repository: WorkspaceRepository<'a>,
    pub client_origin: &'a str,
    /// `create_new_task`'s resolved API source group
    /// (`get_or_create_task_source_group(task_source="api")`); `0` when the
    /// request reuses a Task and no group is resolved.
    pub project_id: i64,
    /// DB datetime strings for the inserted rows.
    pub created_at: &'a str,
    pub updated_at: &'a str,
    pub completed_at: &'a str,
}

#[cfg(test)]
use wegent_task_store::message_pair::MessageIds;
use wegent_task_store::message_pair::{next_message_ids, subtask_rows};

/// `_merge_project_workspace`'s project selector: the Task's physical
/// `project_id` wins; otherwise `metadata.labels.projectId` counts only when
/// its string form is all digits (`str(value).isdigit()`).
pub(crate) fn resumed_project_id(column: Option<i64>, task_json: &serde_json::Value) -> i64 {
    if let Some(project_id) = column.filter(|project_id| *project_id > 0) {
        return project_id;
    }
    let Some(value) = task_json
        .get("metadata")
        .and_then(|metadata| metadata.get("labels"))
        .and_then(|labels| labels.get("projectId"))
    else {
        return 0;
    };
    let text = match value {
        serde_json::Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    if text.is_empty() || !text.chars().all(|character| character.is_ascii_digit()) {
        return 0;
    }
    text.parse().unwrap_or(0)
}

/// `setup_chat_session`: create the Task + Workspace, rewrite the Task CRD, and
/// insert the paired subtasks through the task store.
///
/// The request transaction is passed concretely because the Source's two
/// `begin_nested()` blocks become nested `with_transaction` scopes on it;
/// `brz-mysql`'s `ai-strict` owns all transaction control statements.
pub async fn setup_chat_session(
    store: &dyn TaskStore,
    transaction: &mut brz_mysql::MysqlTransactionService,
    input: &SetupChatSessionInput<'_>,
) -> Result<ChatSessionSetup, FastApiError> {
    setup_chat_session_with_labels(store, transaction, input, &[]).await
}

pub(super) async fn setup_chat_session_with_labels(
    store: &dyn TaskStore,
    transaction: &mut brz_mysql::MysqlTransactionService,
    input: &SetupChatSessionInput<'_>,
    labels: &[(&str, &str)],
) -> Result<ChatSessionSetup, FastApiError> {
    let pending_name = task_creation::pending_task_name();
    let writes = SessionWrites {
        reserved: None,
        pending_name: &pending_name,
        task_name: None,
        labels,
        workspace_created: input.created_at,
        workspace_updated: input.updated_at,
        renamed: input.updated_at,
        assistant_completed: input.completed_at,
    };
    setup_with_writes(store, transaction, input, &writes).await
}

/// Scheduling callers can bind a previously issued ID to a new session.
pub(crate) struct ReservedTurn<'a> {
    pub id: i64,
    pub namespace: &'a str,
    pub user_title: &'a str,
    pub assistant_title: &'a str,
}

/// The scheduler creates each row at a separate instant. HTTP callers can
/// still supply a single timestamp for their whole unit of work.
pub(crate) struct SessionWrites<'a> {
    pub reserved: Option<ReservedTurn<'a>>,
    pub task_name: Option<&'a str>,
    pub labels: &'a [(&'a str, &'a str)],
    pub pending_name: &'a str,
    pub workspace_created: &'a str,
    pub workspace_updated: &'a str,
    pub renamed: &'a str,
    pub assistant_completed: &'a str,
}

pub(crate) async fn setup_with_writes(
    store: &dyn TaskStore,
    transaction: &mut brz_mysql::MysqlTransactionService,
    input: &SetupChatSessionInput<'_>,
    writes: &SessionWrites<'_>,
) -> Result<ChatSessionSetup, FastApiError> {
    // `previous_response_id` follow-up: the recorded conversation's Task is
    // reused, marked `PENDING`, and only gains the paired subtasks
    // (`prepare_execution_session`'s `task_id` branch). The Task row was read
    // on this request's `sql` handle before team/model resolution.
    if let Some(continuation) = input.continuation.as_ref() {
        // `prepare_execution_session`'s `get_task_with_access_check`
        // (`lifecycle.py:287`) re-reads the resumed Task on the request
        // session; its row is what the pending CRD rewrite flushes.
        let task_id = continuation.task_id;
        let owner_user_id = input.owner_user_id;
        let is_owner = i64::from(owner_user_id) == input.user_id;
        if input.deferred_history_limit.is_some() {
            if !input.holds_form_lock(task_id) {
                let route = store
                    .task_write_route_on(transaction, task_id)
                    .await
                    .map_err(internal)?;
                // Read the current document under the same lock that serializes
                // group sends. A plain message must preserve a concurrent turn's state.
                lock_continuable_task(
                    transaction,
                    store.table_templates().tasks,
                    route,
                    task_id,
                    owner_user_id,
                    continuation.is_subscription && is_owner,
                )
                .await?;
            }
            if !is_owner
                && !wegent_access::task_membership::is_approved_member_on(
                    transaction,
                    task_id,
                    input.user_id,
                    true,
                )
                .await
                .map_err(internal)?
            {
                return Err(missing_task(task_id));
            }
        } else if !is_owner {
            return Err(missing_task(task_id));
        }
        let row = if continuation.is_subscription {
            store
                .get_active_states_task_owned_on(&mut *transaction, task_id, owner_user_id)
                .await
        } else {
            store
                .get_active_task_owned_on(&mut *transaction, task_id, owner_user_id)
                .await
        }
        .map_err(internal)?
        .ok_or_else(|| missing_task(task_id))?;
        if !is_owner
            && (task_column::<i64>(&row, "is_active") != Some(1)
                || task_column::<String>(&row, "client_origin").as_deref()
                    != Some(input.client_origin))
        {
            return Err(missing_task(task_id));
        }
        let mut task_json = task_column::<brz_mysql::Json<serde_json::Value>>(&row, "json")
            .map(|json| json.0)
            .unwrap_or(serde_json::Value::Null);
        if task_column::<i64>(&row, "is_group_chat") == Some(1)
            && let Some(spec) = task_json
                .get_mut("spec")
                .and_then(serde_json::Value::as_object_mut)
        {
            spec.insert("is_group_chat".into(), serde_json::Value::Bool(true));
        }
        continuation::apply_request_labels(
            &mut task_json,
            input.crd.model_id,
            input.crd.force_override_bot_model,
            input.crd.auto_delete_executor,
        );
        for &(key, value) in writes.labels {
            task_json["metadata"]["labels"][key] = serde_json::json!(value);
        }
        apply_model_option_labels(&mut task_json, input);
        if let Some(device_id) = input.crd.device_id {
            task_json["spec"]["device_id"] = serde_json::json!(device_id);
        }
        if input.create_assistant {
            continuation::mark_pending(&mut task_json, input.crd.updated_at);
        }
        let raw_project_id = task_column::<i64>(&row, "project_id").filter(|id| *id > 0);
        let project_id = resumed_project_id(raw_project_id, &task_json);
        let payload = python_json_value(&task_json);
        // A resumed Task skips the task-creation savepoint, so the subtask
        // insert is the session's first nested transaction. The pending
        // `update_json` flush lands just before that savepoint, after the
        // fork-history and executor reads. The snapshot rides back to the
        // caller so the builder sees the resumed Task, not a fresh CRD.
        return append_subtasks(
            store,
            transaction,
            input,
            writes,
            continuation.task_id,
            0,
            None,
            Some(&payload),
            task_json,
            project_id,
            raw_project_id,
            task_column::<i64>(&row, "is_active") == Some(2),
        )
        .await;
    }

    let workspace = |task_id: i64| {
        let name = format!("workspace-{task_id}");
        let payload = build_workspace_payload(&name, "default", &input.repository);
        WorkspacePayload {
            name,
            namespace: "default".to_string(),
            json: python_json_value(&payload),
        }
    };
    let shell = CreateTaskShellRequest {
        reservation: writes.reserved.as_ref().map(|r| (r.id, r.namespace)),
        user_id: input.user_id,
        client_origin: input.client_origin,
        is_group_chat: input.crd.is_group_chat,
        project_id: input.project_id,
        created_at: input.created_at,
        workspace_created_at: writes.workspace_created,
        updated_at: input.updated_at,
        workspace_updated_at: writes.workspace_updated,
        pending_name: writes.pending_name,
        workspace: &workspace,
    };

    let (task_id, workspace_id) = store
        .create_task_shell_with_workspace(transaction, &shell)
        .await
        .map_err(internal)?;

    // `create_new_task`: the Task CRD rewrite (`UPDATE tasks SET name, json`,
    // qs29) happens after the executor-reference reads and before the subtask
    // savepoint, so the CRD is built here but applied inside `append_subtasks`.
    let crd_input = TaskCrdInput {
        task_id,
        ..input.crd
    };
    let mut task_json = build_task_crd(&crd_input);
    if input.crd.is_group_chat && !input.create_assistant {
        // A new plain group turn never emits an assistant completion event.
        task_json["status"]["status"] = serde_json::json!("COMPLETED");
        task_json["status"]["progress"] = serde_json::json!(100);
        task_json["status"]["completedAt"] = serde_json::json!(input.crd.updated_at);
    }
    if writes.reserved.is_some()
        && !input.crd.is_group_chat
        && let Some(spec) = task_json["spec"].as_object_mut()
    {
        spec.remove("is_group_chat");
    }
    for &(key, value) in writes.labels {
        task_json["metadata"]["labels"][key] = serde_json::json!(value);
    }
    if let Some(name) = writes.task_name {
        task_json["metadata"]["name"] = serde_json::json!(name);
    }
    if input.pipeline {
        task_json["spec"]["currentStage"] = serde_json::json!(0);
    }
    let has_model_options = apply_model_option_labels(&mut task_json, input);
    let payload = if input.additional_skills.is_empty() && !has_model_options {
        python_json_value(&task_json)
    } else {
        let labels = &mut task_json["metadata"]["labels"];
        if !input.additional_skills.is_empty() {
            let names = input
                .additional_skills
                .iter()
                .filter_map(|reference| reference["name"].as_str())
                .collect::<Vec<_>>();
            labels["additionalSkills"] =
                serde_json::Value::String(python_json_value(&serde_json::json!(names)));
            labels["requestedSkillRefs"] = serde_json::Value::String(python_json_value(
                &serde_json::json!(input.additional_skills),
            ));
        }
        python_json_value(&task_json)
    };
    let name = writes
        .task_name
        .map(str::to_owned)
        .unwrap_or_else(|| task_name(task_id));
    let rename = Some((name, payload));

    append_subtasks(
        store,
        transaction,
        input,
        writes,
        task_id,
        workspace_id,
        rename,
        None,
        task_json,
        input.project_id,
        (input.project_id != 0).then_some(input.project_id),
        false,
    )
    .await
}

fn apply_model_option_labels(
    task_json: &mut serde_json::Value,
    input: &SetupChatSessionInput<'_>,
) -> bool {
    let mut changed = false;
    if let Some(model_type) = input.model_override_type.filter(|value| !value.is_empty()) {
        task_json["metadata"]["labels"]["forceOverrideBotModelType"] =
            serde_json::json!(model_type);
        changed = true;
    }
    if let Some(options) = input
        .model_options
        .filter(|value| value.as_object().is_some_and(|map| !map.is_empty()))
    {
        task_json["metadata"]["labels"]["modelOptions"] =
            serde_json::json!(python_json_value(options));
        changed = true;
    }
    changed
}

/// `max(subtasks.message_id)` then `create_assistant_subtask`'s executor
/// reference resolution and the paired user/assistant subtask insert for
/// `task_id`, shared by the new-task and `previous_response_id` paths.
#[allow(clippy::too_many_arguments)]
async fn append_subtasks(
    store: &dyn TaskStore,
    transaction: &mut brz_mysql::MysqlTransactionService,
    input: &SetupChatSessionInput<'_>,
    writes: &SessionWrites<'_>,
    task_id: i64,
    workspace_id: i64,
    rename: Option<(String, String)>,
    json_update: Option<&str>,
    task_json: serde_json::Value,
    workspace_project_id: i64,
    raw_project_id: Option<i64>,
    retained_subscription: bool,
) -> Result<ChatSessionSetup, FastApiError> {
    let task_owner_user_id = i64::from(input.owner_user_id);
    // `task_fork_history_resolver.resolve_for_task` (`lifecycle.py:363-370`):
    // `subtask_store.list_by_task_ordered(task_id, owner_user_id)` reads the
    // task's subtasks in `message_id, created_at` order before the next
    // message id is computed. A new task has none.
    let history_window = super::subscription_window::resolve_on(
        &mut *transaction,
        &task_json,
        task_owner_user_id,
        input.history_window,
        retained_subscription,
    )
    .await
    .map_err(internal)?;
    let group_history_window = input.deferred_history_limit;
    let existing_subtasks = if group_history_window.is_some() && history_window.is_none() {
        Vec::new()
    } else {
        load_existing_subtasks(
            store,
            &mut *transaction,
            task_id,
            task_owner_user_id,
            history_window,
        )
        .await
        .map_err(internal)?
    };
    let memory_history = load_memory_history(
        store,
        &mut *transaction,
        task_id,
        task_owner_user_id,
        history_window.filter(|_| group_history_window.is_none()),
        super::memory_context::context_limit(),
    )
    .await
    .map_err(internal)?;
    // `resolve_lineage`'s depth-0 read for the created task (qs25): the
    // source's `_lineage_task` reads the current task through the owner guard
    // before it breaks on `fork is None`. It is a distinct business read from
    // the qs23 owner guard even though the SQL shape is the same.
    let _lineage_task = store
        .lineage_task_on(&mut *transaction, task_id, task_owner_user_id)
        .await
        .map_err(internal)?;
    if input.continuation.is_some()
        && group_history_window.is_none()
        && !input.holds_form_lock(task_id)
    {
        let route = store
            .task_write_route_on(transaction, task_id)
            .await
            .map_err(internal)?;
        lock_continuable_task(
            transaction,
            store.table_templates().tasks,
            route,
            task_id,
            input.owner_user_id,
            retained_subscription,
        )
        .await?;
    }
    let existing_max = store
        .max_subtask_message_id(&mut *transaction, task_id)
        .await
        .map_err(internal)?;
    let ids = next_message_ids(existing_max);

    // `create_assistant_subtask` resolves the executor reference in the same
    // transaction as the insert (qs27/28).
    let executor = if input.create_assistant {
        store
            .resolve_task_executor_on(&mut *transaction, task_id)
            .await
            .map_err(internal)?
    } else {
        Default::default()
    };

    // The allocator runs before SQLAlchemy flushes the pending Task
    // rename on entering the subtask savepoint.
    let reserved = if rename.is_some() {
        store
            .reserve_new_turn_ids(task_id, input.create_assistant)
            .await
            .map_err(internal)?
    } else {
        None
    };

    // qs29: `create_new_task`'s `UPDATE tasks SET name, json`, emitted after
    // the executor reads and before the subtask savepoint.
    if let Some((name, payload)) = rename {
        store
            .rename_and_update_task_json(
                &mut *transaction,
                task_id,
                input.user_id,
                &name,
                &payload,
                writes.renamed,
            )
            .await
            .map_err(internal)?;
    }

    // A resumed Task's `update_json` flush: one `UPDATE tasks SET json`
    // immediately before the subtask savepoint, as the source's session
    // flushes the pending CRD when `begin_nested()` starts.
    if let Some(payload) = json_update {
        store
            .update_task_json_on(
                &mut *transaction,
                task_id,
                task_owner_user_id,
                payload,
                input.updated_at,
            )
            .await
            .map_err(internal)?;
    }

    let bot_ids = python_json_value(&serde_json::json!(input.bot_ids));
    let user_result = input.user_result.map(python_json_value);
    let (mut user_subtask, mut assistant_subtask) = subtask_rows(
        task_owner_user_id,
        task_id,
        input.team_id,
        &bot_ids,
        input.input_text,
        input.completed_at,
        ids,
    );
    user_subtask.sender_user_id = input.user_id;
    if let Some((user, assistant)) = reserved {
        user_subtask.id = user;
        assistant_subtask.id = assistant;
    }
    if let Some(reserved) = &writes.reserved {
        user_subtask.title = reserved.user_title;
        assistant_subtask.title = reserved.assistant_title;
        user_subtask.sender_user_id = 0;
        user_subtask.progress = 0;
    }
    assistant_subtask.completed_at = writes.assistant_completed;
    if let Some(result) = user_result.as_deref() {
        user_subtask.result = result;
    }
    // `create_assistant_subtask` resolves the executor reference in the same
    // transaction as the insert; `build_execution_request` later reads the
    // assistant subtask's executor fields from the inserted row.
    let rows = CreateSubtasksRequest {
        user_subtask,
        assistant_subtask,
    };
    let rows = if input.create_assistant {
        rows
    } else {
        rows.without_assistant()
    };
    let inserted = store
        .create_subtasks_with_executor(transaction, &rows, &executor)
        .await
        .map_err(internal)?;

    Ok(ChatSessionSetup {
        task_json,
        workspace_project_id,
        raw_project_id,
        task_id,
        workspace_id,
        user_subtask_id: inserted.user_subtask_id,
        assistant_subtask_id: inserted.assistant_subtask_id,
        assistant_message_id: if input.create_assistant {
            ids.next_message_id + 1
        } else {
            0
        },
        user_message_id: ids.next_message_id,
        assistant_executor_name: inserted.executor.name,
        assistant_executor_namespace: inserted.executor.namespace,
        assistant_executor_deleted: false,
        assistant_created_at: inserted.assistant_created_at,
        existing_subtasks,
        memory_history,
    })
}

/// A form submission already holds this lock in the session transaction.
#[derive(Debug)]
pub(crate) struct ContinuationLock {
    task_id: i64,
    owner_user_id: i32,
}

impl SetupChatSessionInput<'_> {
    fn holds_form_lock(&self, task_id: i64) -> bool {
        self.form_lock
            .as_ref()
            .is_some_and(|lock| lock.task_id == task_id && lock.owner_user_id == self.owner_user_id)
    }
}

/// Recheck the current state and hold the task through the insert.
pub(crate) async fn lock_continuable_task(
    sql: &mut dyn RequestSql,
    tasks: &str,
    route: RouteKey,
    task_id: i64,
    owner_user_id: i32,
    retained_subscription: bool,
) -> Result<ContinuationLock, FastApiError> {
    let allowed_state = if retained_subscription { 2 } else { 1 };
    let active = sql
        .fetch_optional_row(
            route,
            &format!(
                "SELECT id FROM {tasks} WHERE id = ? AND user_id = ? AND kind = 'Task' \
                 AND is_active IN (1, ?) FOR UPDATE"
            ),
            vec![
                StatementArg::Int(task_id),
                StatementArg::Int(i64::from(owner_user_id)),
                StatementArg::Int(allowed_state),
            ],
        )
        .await
        .map_err(internal)?;
    active
        .map(|_| ContinuationLock {
            task_id,
            owner_user_id,
        })
        .ok_or_else(|| missing_task(task_id))
}

fn missing_task(task_id: i64) -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::NOT_FOUND,
        format!("Task {task_id} not found"),
    )
}

/// Keep subscription preparation bounded without changing ordinary chat reads.
/// A zero subscription history limit turns off chat history only. The memory
/// context still reserves one slot for the incoming user message.
pub(crate) async fn load_memory_history(
    store: &dyn TaskStore,
    sql: &mut dyn crate::request_sql::RequestSql,
    task_id: i64,
    user_id: i64,
    history_window: Option<i64>,
    context_limit: usize,
) -> brz_mysql::MysqlResult<Option<Vec<brz_mysql::MysqlRow>>> {
    if history_window.is_none() {
        return Ok(None);
    }
    let limit = context_limit.saturating_sub(1);
    if limit == 0 {
        return Ok(Some(Vec::new()));
    }
    let mut rows = store
        .list_subtasks_history_window_on(
            sql,
            task_id,
            user_id,
            crate::task_store::SubtaskHistoryWindow {
                limit: i64::try_from(limit).unwrap_or(i64::MAX),
                before_message_id: None,
                summary_checkpoint_only: false,
                selection: wegent_task_store::task_store_history::HistorySelection::Memory,
            },
        )
        .await?;
    rows.reverse();
    Ok(Some(rows))
}

pub(crate) async fn load_existing_subtasks(
    store: &dyn TaskStore,
    sql: &mut dyn crate::request_sql::RequestSql,
    task_id: i64,
    user_id: i64,
    history_window: Option<i64>,
) -> brz_mysql::MysqlResult<Vec<brz_mysql::MysqlRow>> {
    if let Some(limit) = history_window {
        store
            .list_subtasks_history_window_on(
                sql,
                task_id,
                user_id,
                crate::task_store::SubtaskHistoryWindow {
                    limit,
                    before_message_id: None,
                    summary_checkpoint_only: false,
                    selection: wegent_task_store::task_store_history::HistorySelection::All,
                },
            )
            .await
    } else {
        Ok(store
            .list_subtasks_by_task_ordered_on(sql, task_id, user_id)
            .await?
            .rows)
    }
}

/// `setup_chat_session`'s dependency failure: the source propagates the
/// exception, which FastAPI renders as a `500`.
fn internal(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "setup_chat_session dependency failure");
    FastApiError::internal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn continuation_rejects_a_task_deleted_during_preparation() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

        for exists in [false, true] {
            let fixture = MysqlRows::start_results(move |_| {
                let row = vec![("id", Value::I64(42))];
                let result = if exists { vec![row.clone()] } else { vec![] };
                (row, result)
            })
            .await;
            let granted = lock_continuable_task(
                &mut &fixture.mysql,
                "tasks",
                RouteKey::Task(42),
                42,
                7,
                false,
            )
            .await;
            if exists {
                assert!(granted.is_ok());
            } else {
                assert_eq!(
                    granted.unwrap_err().detail_message(),
                    Some("Task 42 not found")
                );
            }
        }
    }

    #[test]
    fn an_empty_task_numbers_from_one() {
        assert_eq!(
            next_message_ids(None),
            MessageIds {
                next_message_id: 1,
                parent_id: 0
            }
        );
        assert_eq!(
            next_message_ids(Some(2)),
            MessageIds {
                next_message_id: 3,
                parent_id: 2
            }
        );
    }

    #[test]
    fn subtask_rows_match_the_recorded_values() {
        let (user, assistant) = subtask_rows(
            6527,
            897_064_049_841_442,
            568_317,
            "[568316]",
            "不吃糊饼",
            "2026-10-10 14:20:16.519036",
            MessageIds {
                next_message_id: 1,
                parent_id: 0,
            },
        );
        assert_eq!(user.role, "USER");
        assert_eq!(user.title, "User message");
        assert_eq!(user.status, "COMPLETED");
        assert_eq!(user.progress, 100);
        assert_eq!(user.prompt, "不吃糊饼");
        assert_eq!(user.message_id, 1);
        assert_eq!(user.parent_id, 0);
        assert_eq!(user.sender_type, "USER");
        assert_eq!(user.sender_user_id, 6527);
        assert_eq!(user.result, "null");
        assert_eq!(user.bot_ids, "[568316]");

        assert_eq!(assistant.role, "ASSISTANT");
        assert_eq!(assistant.title, "Assistant response");
        assert_eq!(assistant.status, "PENDING");
        assert_eq!(assistant.progress, 0);
        assert_eq!(assistant.prompt, "");
        assert_eq!(assistant.message_id, 2);
        assert_eq!(assistant.parent_id, 1);
        assert_eq!(assistant.sender_type, "TEAM");
        assert_eq!(assistant.sender_user_id, 0);
        assert_eq!(assistant.bot_ids, "[568316]");
    }

    #[test]
    fn memory_metadata_uses_the_project_column_even_when_resume_uses_the_label() {
        let labelled = serde_json::json!({"metadata": {"labels": {"projectId": "2584"}}});
        assert_eq!(resumed_project_id(Some(0), &labelled), 2584);
        assert_eq!(
            wegent_execution_request::memory_context::metadata_project_id(Some(0)),
            None
        );
    }

    #[test]
    fn resumed_project_id_prefers_the_column_then_digit_labels() {
        // `_merge_project_workspace` (`request_builder.py:3119-3143`): the
        // physical `project_id` wins; otherwise `metadata.labels.projectId`
        // counts only when `str(value).isdigit()`.
        let labels = |value: serde_json::Value| serde_json::json!({"metadata": {"labels": {"projectId": value}}});
        assert_eq!(
            resumed_project_id(Some(2584), &labels(serde_json::json!("1"))),
            2584
        );
        assert_eq!(
            resumed_project_id(Some(0), &labels(serde_json::json!("2584"))),
            2584
        );
        assert_eq!(
            resumed_project_id(None, &labels(serde_json::json!(2584))),
            2584
        );
        assert_eq!(
            resumed_project_id(Some(0), &labels(serde_json::json!("-1"))),
            0
        );
        assert_eq!(
            resumed_project_id(Some(0), &labels(serde_json::json!("12a"))),
            0
        );
        assert_eq!(
            resumed_project_id(Some(0), &labels(serde_json::json!(true))),
            0
        );
        assert_eq!(
            resumed_project_id(Some(0), &serde_json::json!({"metadata": {}})),
            0
        );
    }

    #[test]
    fn bot_ids_render_as_a_json_array() {
        assert_eq!(
            python_json_value(&serde_json::json!([568_316_i64])),
            "[568316]"
        );
        let empty = python_json_value(&serde_json::json!([] as [i64; 0]));
        assert_eq!(empty, "[]");
    }
}
