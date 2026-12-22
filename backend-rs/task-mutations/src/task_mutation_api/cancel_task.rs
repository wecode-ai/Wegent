// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/tasks/{task_id}/cancel`.
//!
//! Mirrors `cancel_task`
//! (`app/services/adapters/task_kinds/operations.py:1180`) and its route
//! (`app/api/endpoints/adapter/tasks.py:679`): the `get_task_detail`
//! ownership/terminal-state gate, the `chat_shell` branch
//! (`_cancel_chat_shell_task`) and the executor branch
//! (`_cancel_executor_task`).
//!
//! The chat-shell branch locks the owner's task row, then either finalizes a
//! stuck PENDING cancellation (every PENDING/RUNNING assistant subtask plus
//! the task CRD) or cancels the running assistant subtask and rewrites the
//! task CRD in that same transaction. The session's after-commit metrics hook
//! publishes the committed subtask state; the cross-worker cancellation flag is
//! set last, exactly like the route's `BackgroundTasks` entry.

mod device;
use brz_http_server::StatusCode;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use chrono::{Local, NaiveDateTime};
use serde_json::{Value, json};
use tracing::warn;

use super::models::{TaskCancelResponse, TaskUpdateBody};
use super::task_crd;
use super::update_task;
use crate::TaskMutationsState;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::FastApiError;
use wegent_python_compat::py_json::python_dumps;
use wegent_resource_store::crd::CrdDocument;
use wegent_task_store::task_store::{task_column_index, task_update_timestamp};
use wegent_task_store::task_store_cancel_statements::{
    active_task_for_cancel_statement, regular_task_for_cancel_statement,
    subtasks_by_task_statuses_statement, task_for_update_owned_statement,
    update_subtask_on_cancel_statement, update_task_on_cancel_statement,
};
use wegent_task_store::task_store_statements::subtask_column_index;
use wegent_task_views::task_detail_api::assembly::{TaskNotFound, build_task_detail};

/// `cancel_task`'s `final_states`: a task in one of these cannot be cancelled.
const FINAL_STATES: [&str; 4] = ["COMPLETED", "FAILED", "CANCELLED", "DELETE"];

/// `cancel_task` at the route's boundaries.
pub async fn cancel_task(
    state: &TaskMutationsState,
    user_id: i64,
    task_id: i64,
) -> Result<TaskCancelResponse, FastApiError> {
    // `get_task_detail(db, task_id, user_id)` with no `client_origin`, then
    // `task_dict.get("status", "")`.
    let (status, device) = task_status(state, task_id, user_id).await?;
    if let Some(device) = device {
        return device::cancel(state, task_id, &device).await;
    }

    if let Some(error) = final_state_error(&status) {
        return Err(error);
    }

    if status == "CANCELLING" {
        // `_is_cancellation_stuck` finalization (`finalize_stuck_cancellation`
        // plus the `TaskCompletedEvent` publish) is a recovery path with no
        // recorded case; this handler keeps the source's in-progress answer
        // and defers that branch.
        return Ok(TaskCancelResponse::already_cancelling());
    }

    cancel_active_task(state, task_id, user_id).await
}

/// `get_task_detail` through the shared detail chain; only the status is
/// and device binding are consumed, after all access checks.
async fn task_status(
    state: &TaskMutationsState,
    task_id: i64,
    user_id: i64,
) -> Result<(String, Option<String>), FastApiError> {
    match build_task_detail(&state.views, task_id, user_id, None, false).await {
        Ok(outcome) => {
            let device = serde_json::from_str::<Option<String>>(outcome.body.device_id.get())
                .map_err(internal)?
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            Ok((outcome.body.status, device))
        }
        Err(error) => {
            if error.downcast_ref::<TaskNotFound>().is_some() {
                return Err(FastApiError::detail(
                    StatusCode::NOT_FOUND,
                    "Task not found",
                ));
            }
            warn!(%error, %task_id, "[cancel] task detail failed");
            Err(FastApiError::unhandled())
        }
    }
}

/// The source's 400 for a task that already reached a terminal state.
fn final_state_error(status: &str) -> Option<FastApiError> {
    FINAL_STATES.contains(&status).then(|| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Task is already {}, cannot cancel",
                status.to_ascii_lowercase()
            ),
        )
    })
}

/// Read the full projection by index because the labels include the shard.
async fn is_chat_shell_task(
    tx: &mut impl MysqlTransaction,
    table: &str,
    task_id: i64,
) -> Result<bool, FastApiError> {
    let row: Option<MysqlRow> = tx
        .fetch_optional(active_task_for_cancel_statement(table, task_id), ())
        .await
        .map_err(internal)?;
    let Some(row) = row else {
        return Ok(false);
    };
    let json: Option<Json<Value>> = row
        .get_at(task_column_index("json").ok_or_else(FastApiError::internal)?)
        .map_err(internal)?;
    Ok(json.is_some_and(|v| is_chat_shell_document(&v.0)))
}

/// `task_crd.metadata.labels.get("source") == "chat_shell"`, with a missing
/// document or label block rendering `False`.
fn is_chat_shell_document(task_json: &Value) -> bool {
    if task_json["metadata"]["labels"]["managedTransport"] == "chat_shell" {
        return true;
    }
    CrdDocument::project(task_json)
        .metadata
        .and_then(|metadata| metadata.labels)
        .and_then(|labels| labels.source)
        .is_some_and(|source| source == "chat_shell")
}

/// One finalized subtask captured before the locked transaction commits, for
/// the after-commit task-run metric publish.
struct FinalizedSubtask {
    id: i64,
    created_at: Option<NaiveDateTime>,
    state_changed_at: NaiveDateTime,
}

/// Select the executor path or finish the owner-locked chat transaction.
enum ChatCancel {
    Executor,
    /// `get_by_id_for_update` found no owned task.
    NotFound,
    /// The task already reached a terminal state after the detail gate.
    Final(String),
    /// The task was PENDING: every non-final assistant subtask and the task
    /// CRD were finalized in the locked transaction.
    Finalized(Vec<FinalizedSubtask>),
    /// Not PENDING: fall through to the running/no-stream branches.
    Running,
}

/// `_cancel_chat_shell_task`: lock the owner's task, finalize a stuck PENDING
/// cancellation, or cancel the caller's running assistant stream.
async fn cancel_active_task(
    state: &TaskMutationsState,
    task_id: i64,
    user_id: i64,
) -> Result<TaskCancelResponse, FastApiError> {
    let tables = state
        .views
        .task_store
        .message_edit_tables(task_id)
        .await
        .map_err(internal)?;
    let outcome = transaction_outcome::run(
        &state.views.mysql,
        async |tx| {
            if !is_chat_shell_task(tx, &tables.tasks, task_id).await? {
                return Ok(Completion::Rollback(ChatCancel::Executor));
            }
            let task: Option<MysqlRow> = tx
                .fetch_optional(
                    task_for_update_owned_statement(&tables.tasks, task_id, user_id),
                    (),
                )
                .await
                .map_err(|_| FastApiError::internal())?;
            let Some(task) = task else {
                return Ok(Completion::Rollback(ChatCancel::NotFound));
            };
            let active: i64 = task
                .get_at(task_column_index("is_active").ok_or_else(FastApiError::internal)?)
                .map_err(internal)?;
            if active != 1 {
                return Ok(Completion::Rollback(ChatCancel::NotFound));
            }
            let status = task_status_from_row(&task)?;
            if status == "PENDING" {
                return finalize_stuck_cancellation(tx, &tables, task_id).await;
            }
            if FINAL_STATES.contains(&status.as_str()) {
                return Ok(Completion::Rollback(ChatCancel::Final(status)));
            }
            Ok(Completion::Rollback(ChatCancel::Running))
        },
        FastApiError::internal,
    )
    .await?;

    match outcome {
        ChatCancel::Executor => cancel_executor_task(state, task_id, user_id).await,
        ChatCancel::NotFound => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Task not found",
        )),
        ChatCancel::Final(status) => {
            Err(final_state_error(&status).unwrap_or_else(FastApiError::internal))
        }
        ChatCancel::Finalized(finalized) => {
            // `TaskRunMetricHooks._after_commit`: publish each committed
            // subtask's terminal state after the task CRD was committed. The
            // source batches the tracked rows into one `record_events` call.
            let result = json!({"value": ""});
            let events = finalized
                .iter()
                .filter_map(|subtask| {
                    subtask_metric_event(
                        subtask.id,
                        subtask.created_at,
                        Some(&result),
                        subtask.state_changed_at,
                    )
                })
                .collect::<Vec<_>>();
            publish_subtask_metrics(state, &events).await;
            for subtask in finalized {
                super::cancel_after_commit::publish_cancelled(state, task_id, subtask.id, user_id)
                    .await;
            }
            Ok(TaskCancelResponse::chat_stopped())
        }
        ChatCancel::Running => cancel_running_chat_shell(state, task_id, user_id).await,
    }
}

/// `finalize_stuck_cancellation`: mark every PENDING/RUNNING assistant subtask
/// CANCELLED and rewrite the task CRD in the caller's transaction. The source
/// returns no finalized ids when the regular-active task is missing or already
/// terminal, and then performs no write.
async fn finalize_stuck_cancellation(
    tx: &mut brz_mysql::MysqlTransactionService,
    tables: &wegent_task_store::task_store_edit::MessageEditTables,
    task_id: i64,
) -> Result<Completion<ChatCancel>, FastApiError> {
    let regular: Option<MysqlRow> = tx
        .fetch_optional(
            regular_task_for_cancel_statement(&tables.tasks, task_id),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    let Some(regular) = regular else {
        return Ok(Completion::Rollback(ChatCancel::Finalized(Vec::new())));
    };
    let task_json: Option<Json<Value>> = regular
        .get_at(task_column_index("json").ok_or_else(FastApiError::internal)?)
        .map_err(internal)?;
    let Some(task_json) =
        task_json.filter(|json| json.0.as_object().is_some_and(|object| !object.is_empty()))
    else {
        return Ok(Completion::Rollback(ChatCancel::Finalized(Vec::new())));
    };
    let current_status = task_json.0["status"]["status"].as_str().unwrap_or_default();
    if FINAL_STATES.contains(&current_status) {
        return Ok(Completion::Rollback(ChatCancel::Finalized(Vec::new())));
    }

    let rows: Vec<MysqlRow> = tx
        .fetch_all(
            subtasks_by_task_statuses_statement(&tables.subtasks, task_id),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    let mut pending = Vec::new();
    for row in rows {
        let role: String = row
            .get_at(subtask_column_index("role").ok_or_else(FastApiError::internal)?)
            .map_err(internal)?;
        if role != "ASSISTANT" {
            continue;
        }
        let id: i64 = row
            .get_at(subtask_column_index("id").ok_or_else(FastApiError::internal)?)
            .map_err(internal)?;
        let created_at: Option<NaiveDateTime> = row
            .get_at(subtask_column_index("created_at").ok_or_else(FastApiError::internal)?)
            .map_err(internal)?;
        // The update timestamp is sampled separately after completion.
        let completed_at = Local::now();
        let updated_at = Local::now();
        pending.push((id, created_at, updated_at, completed_at));
    }

    // `update_task_on_cancel`: two `datetime.now()` clocks render the CRD
    // timestamps, and `update_json` stamps the row's `updated_at` last.
    let status_updated_at = Local::now();
    let status_completed_at = Local::now();
    let payload = task_crd::dump_on_cancel(
        &task_json.0,
        &update_task::crd_timestamp(status_updated_at),
        &update_task::crd_timestamp(status_completed_at),
    );
    let row_updated_at = Local::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    // SQLAlchemy observes one flush instant for all dirty assistant rows,
    // after both models have their own timestamps and before the first write.
    let mut finalized = Vec::with_capacity(pending.len());
    if !pending.is_empty() {
        let state_changed_at = Local::now().naive_local();
        let result = json!({"value": ""});
        let result_json = python_dumps(&result);
        for (id, created_at, updated_at, completed_at) in pending {
            let sql = update_subtask_on_cancel_statement(
                &tables.subtasks,
                id,
                &result_json,
                &sql_datetime(updated_at),
                &sql_datetime(completed_at),
            );
            tx.execute(sql, ()).await.map_err(internal)?;
            finalized.push(FinalizedSubtask {
                id,
                created_at,
                state_changed_at,
            });
        }
    }
    tx.execute(
        update_task_on_cancel_statement(&tables.tasks, task_id, &payload, &row_updated_at),
        (),
    )
    .await
    .map_err(internal)?;
    Ok(Completion::Commit(ChatCancel::Finalized(finalized)))
}

/// The stored task document's `status.status` (the detail gate reads the same
/// field).
fn task_status_from_row(row: &MysqlRow) -> Result<String, FastApiError> {
    let json: Json<Value> = row
        .get_at(task_column_index("json").ok_or_else(FastApiError::internal)?)
        .map_err(internal)?;
    Ok(json.0["status"]["status"]
        .as_str()
        .unwrap_or_default()
        .to_owned())
}

/// `datetime.now()` rendered for a MySQL `DATETIME` column.
fn sql_datetime(value: chrono::DateTime<Local>) -> String {
    value
        .naive_local()
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string()
}

/// `_cancel_chat_shell_task`'s running-stream branch: cancel the caller's
/// running assistant subtask, then rewrite the task CRD.
async fn cancel_running_chat_shell(
    state: &TaskMutationsState,
    task_id: i64,
    user_id: i64,
) -> Result<TaskCancelResponse, FastApiError> {
    let running = state
        .views
        .task_store
        .running_assistant_for_user(task_id, user_id)
        .await
        .map_err(internal)?;

    let Some(running) = running else {
        // No running stream: finalize the task as COMPLETED. `update_task`
        // failures are logged and do not change the answer.
        if let Err(error) =
            update_task::update_task(state, user_id, task_id, None, &status_update("COMPLETED"))
                .await
        {
            warn!(%task_id, status = error.status().as_u16(), "[cancel] update failed");
        }
        return Ok(TaskCancelResponse::no_running_stream());
    };

    let subtask_id = running.get_required::<i64>("id").map_err(internal)?;
    // `update_fields` writes `error_message=""`; the ORM only flushes the
    // column when the stored value differs.
    let stored_error_message = running.get::<String>("error_message").map_err(internal)?;
    let result = running
        .get::<Json<Value>>("result")
        .map_err(internal)?
        .map(|json| json.0);
    let created_at = running
        .get::<NaiveDateTime>("created_at")
        .map_err(internal)?;

    // `completed_at=datetime.now()` is bound before `update_fields` stamps
    // `updated_at`; the flush-time clock the metrics hook reads comes last.
    let completed_at = task_update_timestamp();
    let updated_at = task_update_timestamp();
    let state_changed_at = chrono::Local::now().naive_local();

    state
        .views
        .task_store
        .update_subtask_cancelled(
            task_id,
            subtask_id,
            &updated_at,
            &completed_at,
            stored_error_message
                .as_deref()
                .is_some_and(|value| !value.is_empty()),
        )
        .await
        .map_err(internal)?;
    state
        .views
        .mysql
        .execute("COMMIT", ())
        .await
        .map_err(internal)?;

    // `TaskRunMetricHooks._after_commit`: the committed subtask state.
    publish_subtask_metric(
        state,
        subtask_id,
        created_at,
        result.as_ref(),
        state_changed_at,
    )
    .await;

    // `update_task(status="CANCELLED")`; its failure is logged, not raised.
    if let Err(error) =
        update_task::update_task(state, user_id, task_id, None, &status_update("CANCELLED")).await
    {
        warn!(%task_id, status = error.status().as_u16(), "[cancel] task update failed");
    }

    // The route's `BackgroundTasks` entry (`_call_chat_shell_cancel`): a Redis
    // flag for the streaming worker, with failures logged inside.
    wegent_execution_runtime::stream_state::cancel_stream(state.views.redis.as_ref(), subtask_id)
        .await;

    Ok(TaskCancelResponse::chat_stopped())
}

/// `TaskRunMetricHooks._after_commit` for the committed subtask update: publish
/// the terminal state and swallow a Redis failure, so it cannot change the
/// committed cancel result.
async fn publish_subtask_metric(
    state: &TaskMutationsState,
    subtask_id: i64,
    created_at: Option<NaiveDateTime>,
    result: Option<&Value>,
    state_changed_at: NaiveDateTime,
) {
    let event = subtask_metric_event(subtask_id, created_at, result, state_changed_at);
    if let Some(event) = event {
        publish_subtask_metrics(state, std::slice::from_ref(&event)).await;
    }
}

/// One `TaskRunMetricHooks._before_flush`/`_after_flush_postexec` event for a
/// committed CANCELLED subtask. Only `FAILED` sets the failure flag; the
/// running branch just reset `error_message` to the empty string.
fn subtask_metric_event(
    subtask_id: i64,
    created_at: Option<NaiveDateTime>,
    result: Option<&Value>,
    state_changed_at: NaiveDateTime,
) -> Option<wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent> {
    wegent_execution_runtime::task_run_metric_hooks::committed_status_change(
        created_at,
        subtask_id,
        false,
        Some(""),
        result,
        state_changed_at,
    )
}

/// Publish the committed subtask metric batch; a Redis failure is logged and
/// never changes the committed cancel result.
async fn publish_subtask_metrics(
    state: &TaskMutationsState,
    events: &[wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent],
) {
    let Some(redis) = state.views.redis.as_ref() else {
        return;
    };
    if let Err(error) =
        wegent_execution_runtime::task_run_metrics::record_events(redis, events).await
    {
        warn!(%error, "[cancel] task run metrics publish failed");
    }
}

/// `_cancel_executor_task`: mark the task CANCELLED, then ask executor-manager
/// to stop the runtime. Only the task update can fail the request.
async fn cancel_executor_task(
    state: &TaskMutationsState,
    task_id: i64,
    user_id: i64,
) -> Result<TaskCancelResponse, FastApiError> {
    if let Err(error) =
        update_task::update_task(state, user_id, task_id, None, &status_update("CANCELLED")).await
    {
        // The source re-raises as `Failed to update task status: {str(e)}`,
        // where `str(HTTPException)` renders `<status>: <detail>`.
        let status = error.status().as_u16();
        let detail = error.detail_message().unwrap_or("Internal Server Error");
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to update task status: {status}: {detail}"),
        ));
    }
    // The source registers `_call_executor_cancel` as a `BackgroundTasks`
    // entry, which runs after the response. The target has no post-response
    // task facility, so the same bounded call (60-second deadline, failures
    // logged) is awaited inline; the returned body and status are unchanged.
    state.executor_manager.cancel_task(task_id).await;
    Ok(TaskCancelResponse::cancel_accepted())
}

/// `TaskUpdate(status=...)`: only the status field is set, matching
/// `model_dump(exclude_unset=True)`.
fn status_update(status: &str) -> TaskUpdateBody {
    let mut update = TaskUpdateBody::default();
    update.status.set(status.to_owned());
    update
}

fn internal(error: impl std::fmt::Display) -> FastApiError {
    warn!(%error, "[cancel] database error");
    FastApiError::unhandled()
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_json::FieldState as _;
    use serde_json::json;

    #[test]
    fn terminal_states_are_rejected_with_the_source_detail() {
        for status in FINAL_STATES {
            let error = final_state_error(status).expect("terminal state rejects");
            let expected = format!(
                "Task is already {}, cannot cancel",
                status.to_ascii_lowercase()
            );
            assert_eq!(error.status(), StatusCode::BAD_REQUEST);
            assert_eq!(error.detail_message(), Some(expected.as_str()));
        }
        for status in ["PENDING", "RUNNING", "CANCELLING"] {
            assert!(final_state_error(status).is_none(), "{status}");
        }
    }

    #[test]
    fn chat_shell_detection_reads_the_source_label() {
        assert!(is_chat_shell_document(&json!({
            "metadata": {"labels": {"source": "chat_shell"}}
        })));
        assert!(!is_chat_shell_document(&json!({
            "metadata": {"labels": {"source": "codex"}}
        })));
        assert!(!is_chat_shell_document(&json!({})));
        assert!(!is_chat_shell_document(
            &json!({"metadata": {"labels": null}})
        ));
        assert!(is_chat_shell_document(&json!({"metadata":{"labels":{
            "source":"project_automation","managedTransport":"chat_shell"
        }}})));
    }

    #[test]
    fn status_update_sets_only_the_status_field() {
        let update = status_update("CANCELLED");
        assert_eq!(update.status.value().map(String::as_str), Some("CANCELLED"));
        assert!(!update.title.is_present());
        assert!(!update.prompt.is_present());
        assert!(!update.progress.is_present());
        assert!(!update.result.is_present());
        assert!(!update.error_message.is_present());
        assert!(!update.git_url.is_present());
        assert!(!update.git_repo_id.is_present());
    }

    #[test]
    fn cancel_responses_match_the_source_bodies() {
        let chat = serde_json::to_value(TaskCancelResponse::chat_stopped()).unwrap();
        assert_eq!(
            chat,
            json!({"message": "Chat stopped successfully", "status": "CANCELLED"})
        );
        let none = serde_json::to_value(TaskCancelResponse::no_running_stream()).unwrap();
        assert_eq!(
            none,
            json!({"message": "No running stream to cancel", "status": "COMPLETED"})
        );
        let pending = serde_json::to_value(TaskCancelResponse::already_cancelling()).unwrap();
        assert_eq!(
            pending,
            json!({"message": "Task is already being cancelled", "status": "CANCELLING"})
        );
        let accepted = serde_json::to_value(TaskCancelResponse::cancel_accepted()).unwrap();
        assert_eq!(
            accepted,
            json!({"message": "Cancel request accepted", "status": "CANCELLED"})
        );
    }
}
