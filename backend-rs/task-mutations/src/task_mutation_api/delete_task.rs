// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task delete: `DELETE /api/tasks/{task_id}` and `DELETE /api/tasks/bulk`.
//!
//! Mirrors `TaskKindsService.delete_task` /
//! `bulk_delete_tasks`
//! (`app/services/adapters/task_kinds/operations.py`): resolve the active or
//! archived task, fall back to the group-chat member-leave path, clean up the
//! executor/sandbox runtime, close device sessions, mark the subtasks
//! `DELETE`, and soft-delete the task.

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlCol, FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::Value;

use tracing::{info, warn};
use wegent_python_compat::json_compat::python_json_value;

use super::{
    models::{MAX_TASK_DELETE_BATCH_SIZE, PersonalDeleteBatch},
    socketio,
};
use crate::TaskMutationsState;
use wegent_executor_manager::executor_manager::SandboxLookup;
use wegent_http_compat::FastApiError;
use wegent_task_store::sql_support::quote_sql_literal;
use wegent_task_store::task_store::task_update_timestamp;
use wegent_task_store::task_store_project_count::ProjectDeletionSource;

/// `SubtaskRole.ASSISTANT` — the only role the metric hooks queue.
const ASSISTANT_ROLE: &str = "ASSISTANT";

/// Decode one column of the failed-assistant projection positionally. The
/// projection aliases every column with the resolved physical table name,
/// which a caller cannot know, so look the column up by its mapper position.
fn subtask_column<T: FromMysqlCol>(row: &MysqlRow, column: &str) -> brz_mysql::MysqlResult<T> {
    let index = wegent_task_store::task_store::subtask_column_index(column)
        .ok_or_else(|| brz_mysql::MysqlError::ColumnNotFound(column.to_string()))?;
    row.get_at(index)
}

/// `_handle_member_leave`'s approved-member probe.
const APPROVED_MEMBER_QUERY: &str = "SELECT resource_members.id AS resource_members_id \nFROM resource_members \n\
     WHERE resource_members.resource_type = 'Task' AND resource_members.resource_id = ? \
     AND resource_members.entity_type = 'user' AND resource_members.entity_id = ? \
     AND resource_members.status = 'approved' \n LIMIT 1";

/// `_handle_member_leave`'s membership rejection.
const REJECT_MEMBER_QUERY: &str = "UPDATE resource_members SET status='rejected', reviewed_at=? \
     WHERE resource_members.id = ?";

/// The task fields the delete path reads from its first row.
struct TaskRow {
    user_id: i64,
    json: Value,
}

fn decode_task_row(row: &brz_mysql::MysqlRow) -> brz_mysql::MysqlResult<TaskRow> {
    Ok(TaskRow {
        user_id: row
            .get_at(wegent_task_store::task_store::task_column_index("user_id").unwrap())?,
        json: row
            .get_at::<Json<Value>>(
                wegent_task_store::task_store::task_column_index("json").unwrap(),
            )?
            .0,
    })
}

/// The subtask executor fields the cleanup targets are derived from.
pub(super) struct SubtaskExecutorRow {
    pub(super) executor_namespace: Option<String>,
    pub(super) executor_name: Option<String>,
    pub(super) executor_deleted_at: i8,
}

fn decode_subtask_executor(
    row: &brz_mysql::MysqlRow,
) -> brz_mysql::MysqlResult<SubtaskExecutorRow> {
    Ok(SubtaskExecutorRow {
        executor_namespace: subtask_column(row, "executor_namespace")?,
        executor_name: subtask_column(row, "executor_name")?,
        executor_deleted_at: subtask_column::<Option<i8>>(row, "executor_deleted_at")?.unwrap_or(0),
    })
}

/// The client treats the cursor as opaque. A source ordinal lets deployments
/// with disjoint task stores finish one source before scanning the next.
pub(super) fn personal_cursor(
    after_id: Option<&str>,
    sources: usize,
) -> Result<(usize, i64), FastApiError> {
    let Some(cursor) = after_id else {
        return Ok((0, 0));
    };
    let (source, id) = cursor.split_once(':').unwrap_or(("0", cursor));
    let invalid = || FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid after_id");
    let source = source.parse::<usize>().map_err(|_| invalid())?;
    let id = id.parse::<i64>().map_err(|_| invalid())?;
    if source >= sources || id <= 0 {
        return Err(invalid());
    }
    Ok((source, id))
}

/// Apply both group flags before limiting, including on older task documents.
/// The store's visibility filters exclude superseded copies across sources.
fn personal_task_ids_query(
    source: &ProjectDeletionSource,
    user_id: i64,
    client_origin: &str,
    after_id: i64,
    limit: usize,
) -> String {
    let origin = quote_sql_literal(client_origin);
    let table = &source.table;
    let visible = source.filter.as_deref().unwrap_or("TRUE");
    format!(
        "SELECT id FROM {table} WHERE user_id = {user_id} AND id > {after_id} \
         AND client_origin = {origin} AND is_active = 1 AND kind = 'Task' \
         AND namespace != 'system' AND ({visible}) AND is_group_chat IS NOT TRUE \
         AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.is_group_chat')), 'false') \
         IN ('false', '0', 'null') ORDER BY id LIMIT {limit}"
    )
}

pub(super) async fn delete_all_personal_tasks(
    state: &TaskMutationsState,
    user_id: i64,
    client_origin: &str,
    after_id: Option<&str>,
) -> Result<PersonalDeleteBatch, FastApiError> {
    let sources = state.views.task_store.project_deletion_sources(user_id);
    let (start, last_id) = personal_cursor(after_id, sources.len())?;
    // Read each source on the same writer snapshot, skipping completed ranges.
    // Release the connection before starting any external runtime cleanup.
    let (rows, last_source) = state
        .views
        .mysql
        .with_transaction(async move |tx| {
            let mut ids = Vec::with_capacity(MAX_TASK_DELETE_BATCH_SIZE);
            let mut last_source = start;
            for (index, source) in sources.iter().enumerate().skip(start) {
                let after = if index == start { last_id } else { 0 };
                let remaining = MAX_TASK_DELETE_BATCH_SIZE - ids.len();
                let sql = personal_task_ids_query(source, user_id, client_origin, after, remaining);
                let page: Vec<(i64,)> = tx.fetch_all(sql, ()).await?;
                if !page.is_empty() {
                    last_source = index;
                    ids.extend(page);
                }
                if ids.len() == MAX_TASK_DELETE_BATCH_SIZE {
                    break;
                }
            }
            Ok((ids, last_source))
        })
        .await
        .map_err(|error| internal(&error))?;
    // Keep external cleanup and database transactions bounded. Each task
    // commits or rolls back independently, including on partial failure.
    let rows = rows.as_slice();
    let worker = |offset: usize| async move {
        let mut count = 0;
        for &(id,) in rows.iter().skip(offset).step_by(4) {
            if delete_task(state, user_id, id, Some(client_origin))
                .await
                .is_ok()
            {
                count += 1;
            }
        }
        count
    };
    let (a, b, c, d) = tokio::join!(worker(0), worker(1), worker(2), worker(3));
    personal_delete_result(rows, last_source, a + b + c + d)
}

pub(super) fn personal_delete_result(
    rows: &[(i64,)],
    last_source: usize,
    count: usize,
) -> Result<PersonalDeleteBatch, FastApiError> {
    // A zero count terminates the history dialog's loop. Never signal that
    // the history is empty if all attempted deletes actually failed.
    if count == 0 && !rows.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to delete personal tasks",
        ));
    }
    // Advance only past a fully successful page. On partial failure the
    // caller continues from its previous cursor to revisit failed ids.
    let next_after_id = rows.last().filter(|_| count == rows.len()).map(|(id,)| {
        if last_source == 0 {
            id.to_string()
        } else {
            format!("{last_source}:{id}")
        }
    });
    Ok(PersonalDeleteBatch {
        message: "All personal tasks deleted successfully",
        count,
        next_after_id,
    })
}

/// `task_kinds_service.delete_all_archived_tasks`: list every archived task
/// owned by the caller, then delete each one through the shared delete path.
/// The source does not catch a failure, so the first error aborts the request.
pub async fn delete_archived_tasks(
    state: &TaskMutationsState,
    user_id: i64,
    client_origin: &str,
) -> Result<i64, FastApiError> {
    let task_ids = state
        .views
        .task_store
        .list_archived_task_ids(user_id, client_origin)
        .await
        .map_err(|error| internal(&error))?;
    for task_id in &task_ids {
        delete_task(state, user_id, *task_id, Some(client_origin)).await?;
    }
    Ok(task_ids.len() as i64)
}

/// `task_kinds_service.delete_task` at the route's boundaries. The
/// `client_origin` is optional: the adapter routes pass their validated
/// origin, while `DELETE /api/v1/responses/{response_id}` passes none.
pub async fn delete_task(
    state: &TaskMutationsState,
    user_id: i64,
    task_id: i64,
    client_origin: Option<&str>,
) -> Result<(), FastApiError> {
    let origin = client_origin;
    let task = match state
        .views
        .task_store
        .get_active_or_archived_task(task_id, origin)
        .await
        .map_err(|error| internal(&error))?
    {
        Some(row) => decode_task_row(&row).map_err(|error| internal(&error))?,
        None => {
            // No active/archived row: the source falls through to the
            // member-leave path, which either rejects membership (200 no-op)
            // or raises 404.
            return handle_member_leave(state, task_id, user_id, origin).await;
        }
    };

    if task.user_id != user_id {
        return handle_member_leave(state, task_id, user_id, origin).await;
    }

    let device_ids = cleanup_executor_runtime(state, task_id, task.user_id).await?;

    let deletion = wegent_task_store::task_store_delete::delete_owned_task(
        &state.views.mysql,
        state.views.task_store.as_ref(),
        task_id,
        task.user_id,
        |now| mark_task_deleted_payload(&task.json, now),
    );
    // Python schedules device notifications on the event loop while the
    // request worker deletes the task. Keep both futures in this request.
    let (deleted, ()) = tokio::join!(
        deletion,
        close_device_sessions(state, task_id, user_id, &device_ids)
    );
    let deleted = deleted.map_err(|error| internal(&error))?;
    publish_delete_metrics(state, &deleted).await;
    Ok(())
}

pub(super) async fn publish_delete_metrics(
    state: &TaskMutationsState,
    deleted: &wegent_task_store::task_store::DeletedSubtasks,
) {
    let metric_events = queued_metric_events(deleted);
    publish_queued_metrics(state, &metric_events).await;
}

/// `queue_bulk_subtask_status_metrics` (`task_run_metric_hooks.py:199-224`):
/// each queued FAILED ASSISTANT row becomes one metric event stamped with the
/// queue-time clock, published with `status=DELETE` (never FAILED) and
/// `sync_failure=True`.
fn queued_metric_events(
    deleted: &wegent_task_store::task_store::DeletedSubtasks,
) -> Vec<QueuedMetricEvent> {
    let mut events = Vec::new();
    for row in &deleted.failed_assistant {
        let Ok(role) = subtask_column::<String>(row, "role") else {
            continue;
        };
        if role != ASSISTANT_ROLE {
            continue;
        }
        let Ok(Some(created_at)) =
            subtask_column::<Option<chrono::NaiveDateTime>>(row, "created_at")
        else {
            continue;
        };
        let Ok(subtask_id) = subtask_column::<i64>(row, "id") else {
            continue;
        };
        let error_message = subtask_column::<Option<String>>(row, "error_message")
            .ok()
            .flatten();
        let result = subtask_column::<Option<Json<Value>>>(row, "result")
            .ok()
            .flatten()
            .map(|json| json.0);
        events.push(QueuedMetricEvent {
            subtask_id,
            created_at,
            state_changed_at: deleted.queued_at,
            message: wegent_execution_runtime::task_run_metrics::failure_message(
                error_message.as_deref(),
                result.as_ref(),
            ),
        });
    }
    events
}

/// One queued event awaiting the after-commit publish.
struct QueuedMetricEvent {
    subtask_id: i64,
    created_at: chrono::NaiveDateTime,
    state_changed_at: chrono::NaiveDateTime,
    message: Option<String>,
}

/// `TaskRunMetricHooks._after_commit` on the delete session: hand the queued
/// events to `TaskRunMetricsStore.record_events` and swallow a store failure,
/// so a Redis error never changes the committed result.
async fn publish_queued_metrics(state: &TaskMutationsState, events: &[QueuedMetricEvent]) {
    if events.is_empty() {
        return;
    }
    let Some(redis) = state.views.redis.as_ref() else {
        return;
    };
    let publishable: Vec<wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent> = events
        .iter()
        .map(
            |event| wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent {
                subtask_id: event.subtask_id,
                created_at: event.created_at,
                // The source publishes a deleted subtask with `status=DELETE`.
                failed: false,
                state_changed_at: event.state_changed_at,
                message: event.message.clone(),
                record_total: false,
                sync_failure: true,
            },
        )
        .collect();
    if let Err(error) =
        wegent_execution_runtime::task_run_metrics::record_events(redis, &publishable).await
    {
        tracing::warn!(%error, "task run metrics publish failed");
    }
}

/// `bulk_delete_tasks`: delete every id, swallowing per-id failures.
pub(crate) async fn bulk_delete_tasks(
    state: &TaskMutationsState,
    user_id: i64,
    task_ids: &[i64],
    client_origin: &str,
) -> Result<i64, FastApiError> {
    let mut count = 0i64;
    for &task_id in task_ids {
        match delete_task(state, user_id, task_id, Some(client_origin)).await {
            Ok(()) => count += 1,
            Err(error) => {
                warn!(%task_id, ?error, "bulk_delete_tasks: failed to delete task");
                // The source rolls back the failed iteration and continues.
                let _ = state.views.mysql.execute("ROLLBACK", ()).await;
            }
        }
    }
    Ok(count)
}

/// `_handle_member_leave`: an approved member leaving a group chat is
/// rejected; anyone else gets the source 404.
async fn handle_member_leave(
    state: &TaskMutationsState,
    task_id: i64,
    user_id: i64,
    client_origin: Option<&str>,
) -> Result<(), FastApiError> {
    if state
        .views
        .task_store
        .get_active_task_for_origin(task_id, client_origin)
        .await
        .map_err(|error| internal(&error))?
        .is_none()
    {
        return Err(not_found());
    }

    let member: Option<MemberId> = state
        .views
        .mysql
        .fetch_optional(APPROVED_MEMBER_QUERY, (task_id, user_id.to_string()))
        .await
        .map_err(|error| internal(&error))?;
    let Some(member) = member else {
        return Err(not_found());
    };

    let reviewed_at = task_update_timestamp();
    state
        .views
        .mysql
        .execute(
            REJECT_MEMBER_QUERY,
            (reviewed_at, member.resource_members_id),
        )
        .await
        .map_err(|error| internal(&error))?;
    // `_handle_member_leave` commits its own change.
    state
        .views
        .mysql
        .execute("COMMIT", ())
        .await
        .map_err(|error| internal(&error))?;
    // Returning without deleting still yields the route's 200 body.
    Ok(())
}

#[derive(FromMysqlRow)]
struct MemberId {
    resource_members_id: i64,
}

/// The source's cleanup targets: `unique_executor_keys` and `device_ids`, both
/// collected into `set`s, so a subtask that repeats an executor contributes one
/// target. Order follows first appearance.
pub(super) fn collect_cleanup_targets(
    subtasks: Vec<SubtaskExecutorRow>,
) -> (Vec<(String, String)>, Vec<String>) {
    let mut executor_keys: Vec<(String, String)> = Vec::new();
    let mut device_ids: Vec<String> = Vec::new();
    for subtask in subtasks {
        let Some(name) = subtask.executor_name.filter(|name| !name.is_empty()) else {
            continue;
        };
        if subtask.executor_deleted_at != 0 {
            continue;
        }
        if let Some(device_id) = name.strip_prefix("device-") {
            if !device_ids.iter().any(|existing| existing == device_id) {
                device_ids.push(device_id.to_owned());
            }
        } else {
            let key = (subtask.executor_namespace.unwrap_or_default(), name);
            if !executor_keys.iter().any(|existing| existing == &key) {
                executor_keys.push(key);
            }
        }
    }
    (executor_keys, device_ids)
}

/// The runtime cleanup the delete performs before the database writes:
/// sandbox lookup, sandbox/executor deletion, and device session close.
async fn cleanup_executor_runtime(
    state: &TaskMutationsState,
    task_id: i64,
    owner_user_id: i64,
) -> Result<Vec<String>, FastApiError> {
    let rows = wegent_task_store::task_store_delete::cleanup_rows(
        &state.views.mysql,
        state.views.task_store.as_ref(),
        task_id,
        owner_user_id,
    )
    .await
    .map_err(|error| internal(&error))?;

    let mut decoded = Vec::with_capacity(rows.len());
    for row in &rows {
        decoded.push(decode_subtask_executor(row).map_err(|error| internal(&error))?);
    }
    let (executor_keys, device_ids) = collect_cleanup_targets(decoded);

    let sandbox_id = task_id.to_string();
    let cleanup_mode = match state.executor_manager.get_sandbox(&sandbox_id).await {
        SandboxLookup::Found => "sandbox",
        SandboxLookup::NotFound => "executor",
        SandboxLookup::Failed => "fallback",
    };

    if cleanup_mode == "sandbox" || cleanup_mode == "fallback" {
        let (deleted, error) = state.executor_manager.delete_sandbox(&sandbox_id).await;
        if deleted {
            info!(%task_id, "[delete_task] sandbox runtime cleanup succeeded");
        } else {
            info!(%task_id, ?error, "[delete_task] sandbox runtime cleanup skipped");
        }
    }

    if cleanup_mode == "executor" || cleanup_mode == "fallback" {
        let mut executor_cleanup_succeeded = false;
        for (namespace, name) in &executor_keys {
            match state
                .executor_manager
                .delete_executor_task(name, namespace)
                .await
            {
                Ok(()) => executor_cleanup_succeeded = true,
                Err(error) => {
                    warn!(%task_id, namespace, name, %error, "[delete_task] executor delete failed");
                }
            }
        }
        if !executor_cleanup_succeeded && device_ids.is_empty() {
            let _ = state
                .executor_manager
                .cleanup_sandbox_by_task(task_id)
                .await;
        }
    }

    Ok(device_ids)
}

async fn close_device_sessions(
    state: &TaskMutationsState,
    task_id: i64,
    requesting_user_id: i64,
    device_ids: &[String],
) {
    if let Some(redis) = state.views.redis.as_ref() {
        for device_id in device_ids {
            if let Err(error) =
                socketio::publish_close_session(redis, requesting_user_id, device_id, task_id).await
            {
                warn!(%task_id, device_id, %error, "[delete_task] close-session publish failed");
            }
        }
    }
}

/// `mark_task_deleted_payload` (`app/services/task_status.py`): deep copy the
/// task JSON, set `status.status = "DELETE"` and
/// `status.updatedAt = datetime.now().isoformat()`.
pub(super) fn mark_task_deleted_payload(
    task_json: &Value,
    now: chrono::DateTime<chrono::Local>,
) -> String {
    let mut payload = task_json.clone();
    if !payload.is_object() {
        payload = Value::Object(Default::default());
    }
    if !payload.get("status").is_some_and(Value::is_object)
        && let Some(object) = payload.as_object_mut()
    {
        object.insert("status".to_owned(), Value::Object(Default::default()));
    }
    if let Some(status) = payload.get_mut("status").and_then(Value::as_object_mut) {
        status.insert("status".to_owned(), Value::String("DELETE".to_owned()));
        status.insert(
            "updatedAt".to_owned(),
            Value::String(
                now.format(if now.timestamp_subsec_micros() == 0 {
                    "%Y-%m-%dT%H:%M:%S"
                } else {
                    "%Y-%m-%dT%H:%M:%S%.6f"
                })
                .to_string(),
            ),
        );
    }
    python_json_value(&payload)
}

fn not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Task not found")
}

fn internal(error: &impl std::fmt::Display) -> FastApiError {
    warn!(%error, "[delete_task] database error");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}
