// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `persist_completed_result` and the task-status update it triggers
//! (`app/services/chat/storage/db.py`, `app/services/chat/trigger/lifecycle.py`).
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use brz_mysql::{FromMysqlCol, Json, Mysql, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use chrono::NaiveDateTime;
use serde_json::{Map, Value};

use super::sql;
use super::task_column;
use super::{CompletionStore, Delivery, DeviceAttempt, delivery};
use wegent_execution_runtime::session;
use wegent_python_compat::py_json::python_dumps;
use wegent_task_store::task_store::subtask_column_index;

#[path = "pipeline_status.rs"]
mod pipeline_status;
use pipeline_status::collaboration_status;
pub use pipeline_status::{CollaborationStatus, settle_unavailable_on};

#[path = "persist_status.rs"]
mod persist_status;
#[path = "persist_terminal.rs"]
mod persist_terminal;
use persist_status::read_status;
use persist_status::update_task_status_on;
use persist_status::{lock_task, update_locked_task_status};
use persist_terminal::{SubtaskWrite, lock_subtask, update_subtask_status_on};

/// `TaskStatus`'s field order (`app/schemas/kind.py`), used to render the task
/// CRD's `status` object the way `model_dump(mode="json")` does.
const TASK_STATUS_ORDER: [&str; 12] = [
    "state",
    "message",
    "status",
    "progress",
    "result",
    "errorMessage",
    "createdAt",
    "updatedAt",
    "completedAt",
    "subTasks",
    "app",
    "archive",
];

/// The `Task` CRD's top-level field order (`app/schemas/kind.py`).
const TASK_CRD_ORDER: [&str; 5] = ["apiVersion", "kind", "metadata", "spec", "status"];

/// `TaskMetadata`'s field order.
const TASK_METADATA_ORDER: [&str; 4] = ["name", "namespace", "displayName", "labels"];

/// `TaskSpec`'s field order.
const TASK_SPEC_ORDER: [&str; 12] = [
    "title",
    "prompt",
    "teamRef",
    "workspaceRef",
    "is_group_chat",
    "knowledgeBaseRefs",
    "knowledgeBaseScopes",
    "externalKnowledgeRefs",
    "device_id",
    "execution",
    "fork",
    "currentStage",
];

/// The `status.result` model's field order (`SubtaskResult`).
const TASK_RESULT_ORDER: [&str; 18] = [
    "usage",
    "value",
    "blocks",
    "sources",
    "silent_exit",
    "stop_reason",
    "file_changes",
    "loaded_skills",
    "messages_chain",
    "context_metrics",
    "executor_session",
    "reasoning_content",
    "retrieval_summary",
    "silent_exit_reason",
    "context_compactions",
    "deferred_user_input",
    "standalone_chat_workspace_path",
    "deferred_user_input_tool_use_id",
];

fn subtask_column<T: FromMysqlCol>(row: &MysqlRow, column: &str) -> Option<T> {
    let index = subtask_column_index(column)?;
    row.get_at::<Option<T>>(index).ok().flatten()
}

/// `Task.model_dump(mode="json")` (`app/schemas/kind.py:153-168,851-948`)
/// fills every omitted optional field with its default. The stored create
/// payload omits them, so the status update has to add them before rendering
/// the CRD the way the source does.
fn complete_task_model(payload: &mut Map<String, Value>) {
    if let Some(Value::Object(metadata)) = payload.get_mut("metadata") {
        // `ObjectMeta.displayName` / `ObjectMeta.labels`
        metadata.entry("displayName").or_insert(Value::Null);
        metadata.entry("labels").or_insert(Value::Null);
    }
    if let Some(Value::Object(spec)) = payload.get_mut("spec") {
        spec.entry("knowledgeBaseRefs").or_insert(Value::Null);
        spec.entry("knowledgeBaseScopes").or_insert(Value::Null);
        spec.entry("externalKnowledgeRefs")
            .or_insert_with(|| Value::Array(Vec::new()));
        spec.entry("device_id").or_insert(Value::Null);
        spec.entry("execution").or_insert(Value::Null);
        spec.entry("fork").or_insert(Value::Null);
        spec.entry("currentStage").or_insert(Value::Null);
    }
    if let Some(Value::Object(status)) = payload.get_mut("status") {
        // `Status.message` and `TaskStatus.subTasks`/`app`/`archive`.
        status.entry("message").or_insert(Value::Null);
        status.entry("subTasks").or_insert(Value::Null);
        status.entry("app").or_insert(Value::Null);
        status.entry("archive").or_insert(Value::Null);
    }
}

/// Re-render one task CRD document the way `Task.model_dump(mode="json")` does.
///
/// The source validates the stored document into its pydantic models and dumps
/// them again, so the written key order is the model's field order rather than
/// whatever order the row happened to hold.
fn render_task_crd(payload: Map<String, Value>) -> Map<String, Value> {
    let mut out = reorder(&payload, &TASK_CRD_ORDER);
    if let Some(Value::Object(metadata)) = out.get("metadata").cloned() {
        out.insert(
            "metadata".into(),
            Value::Object(reorder(&metadata, &TASK_METADATA_ORDER)),
        );
    }
    if let Some(Value::Object(spec)) = out.get("spec").cloned() {
        out.insert(
            "spec".into(),
            Value::Object(reorder(&spec, &TASK_SPEC_ORDER)),
        );
    }
    if let Some(Value::Object(status)) = out.get("status").cloned() {
        let mut status = reorder(&status, &TASK_STATUS_ORDER);
        if let Some(Value::Object(result)) = status.get("result").cloned() {
            status.insert(
                "result".into(),
                Value::Object(reorder(&result, &TASK_RESULT_ORDER)),
            );
        }
        out.insert("status".into(), Value::Object(status));
    }
    out
}

/// Re-render an object with `order` first, then any remaining keys in their
/// original order.
fn reorder(object: &Map<String, Value>, order: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for key in order {
        if let Some(value) = object.get(*key) {
            out.insert((*key).to_string(), value.clone());
        }
    }
    for (key, value) in object {
        if !out.contains_key(key) {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

/// Commit the subtask result and its parent status before consuming any stream state.
#[allow(clippy::too_many_arguments)]
pub async fn persist_completed_result<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    status: &str,
    result: Option<Value>,
    error: Option<&str>,
    error_code: Option<&str>,
    executor_name: Option<&str>,
    executor_namespace: Option<&str>,
) -> MysqlResult<Option<bool>> {
    let result = result.map(Arc::new);
    Ok(Box::pin(persist_terminal_transition(
        ctx,
        task_id,
        subtask_id,
        status,
        result.as_ref(),
        error,
        error_code,
        executor_name,
        executor_namespace,
        None,
        None,
    ))
    .await?
    .map(|transition| match transition {
        Transition::Committed { task, .. } | Transition::Replay { task, .. } => task.auto_advance,
    }))
}

pub enum Transition {
    Committed {
        task: CollaborationStatus,
        // The committed result when a replayable completion required a reply-only retry.
        reduced_result: Option<Value>,
    },
    Replay {
        task: CollaborationStatus,
        result: Option<Value>,
        error: Option<String>,
        source: Option<Value>,
    },
}

/// Retry the entire transaction so both rows and the delivery marker are
/// locked and rechecked again. Never retry a possibly successful COMMIT.
async fn write_terminal_with_retry<M, T, F>(
    mysql: &M,
    has_result: bool,
    ready_to_commit: &AtomicBool,
    reply_only: &AtomicBool,
    operation: F,
) -> MysqlResult<T>
where
    M: Mysql,
    T: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> MysqlResult<T> + Send + Copy,
{
    let mut retried = false;
    loop {
        ready_to_commit.store(false, Ordering::Relaxed);
        let outcome = mysql.with_transaction(operation).await;
        let Err(failure) = outcome else {
            return outcome;
        };
        if ready_to_commit.load(Ordering::Relaxed) {
            return Err(failure);
        }
        let code = failure.database_code();
        if !retried
            && (matches!(code, Some(1205 | 1213))
                || matches!(
                    failure,
                    MysqlError::QueryTimedOut | MysqlError::PoolTimedOut
                ))
        {
            retried = true;
            tracing::warn!(%failure, "retrying terminal transaction");
            if code != Some(1213) {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        } else if has_result
            && !reply_only.load(Ordering::Relaxed)
            && matches!(code, Some(1118 | 1153 | 1406 | 3150))
        {
            // Row, packet, column or JSON value too large. The parent task
            // also stores a copy of the result, so either UPDATE may fail.
            reply_only.store(true, Ordering::Relaxed);
            tracing::warn!(%failure, "retrying terminal transaction with reply text only");
        } else {
            return Err(failure);
        }
    }
}

enum PendingTransition {
    Written(
        SubtaskWrite,
        CollaborationStatus,
        crate::chat_metrics::RunLabels,
    ),
    Replay(Transition),
}

#[allow(clippy::too_many_arguments)]
pub async fn persist_terminal_transition<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    status: &str,
    result: Option<&Arc<Value>>,
    error: Option<&str>,
    error_code: Option<&str>,
    executor_name: Option<&str>,
    executor_namespace: Option<&str>,
    device_attempt: Option<&DeviceAttempt<'_>>,
    delivery: Option<(Delivery<'_>, Option<&Value>)>,
) -> MysqlResult<Option<Transition>> {
    let normalized_status = status.to_uppercase();
    let replayable_done = delivery.is_some() && normalized_status == "COMPLETED";
    let (task_table, subtask_table) =
        super::resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let mysql = ctx
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            task_id as u64,
        ));
    let ready_to_commit = AtomicBool::new(false);
    let reply_only = AtomicBool::new(false);
    let operation = async |transaction: &mut M::Transaction| {
        let reply_only = reply_only.load(Ordering::Relaxed);
        // Message edits and pipeline claims lock the task before its subtasks.
        let device_result = matches!(delivery, Some((Delivery::Device(_), _)))
            && matches!(normalized_status.as_str(), "COMPLETED" | "FAILED");
        let task = if device_result {
            let projection = wegent_task_store::task_store_statements::task_projection(&task_table);
            transaction.fetch_optional(format!(
                "SELECT {projection} FROM {task_table} WHERE id=? AND kind='Task' AND is_active IN (1,2,4) FOR UPDATE"
            ), (task_id,)).await?
        } else {
            lock_task(transaction, &task_table, task_id).await?
        };
        let Some(task) = task else {
            return Ok(None);
        };
        let Some(row) = lock_subtask(transaction, &subtask_table, subtask_id).await? else {
            return Ok(None);
        };
        if subtask_column::<i64>(&row, "task_id") != Some(task_id)
            || device_attempt.is_some_and(|attempt| {
                task_column::<i64>(&task, "user_id") != Some(attempt.owner_id)
            })
        {
            return Ok(None);
        }
        if let Some((Delivery::Device(stream), _)) = delivery {
            let Some(Json(task_json)) = task_column::<Json<Value>>(&task, "json") else {
                return Ok(None);
            };
            if !stream.matches(
                &task_json,
                subtask_id,
                subtask_column::<String>(&row, "executor_namespace").as_deref(),
                subtask_column::<String>(&row, "executor_name").as_deref(),
            ) {
                return Ok(None);
            }
            if device_result && task_column::<i64>(&task, "is_active") == Some(4) {
                if task_json["_project_deletion_claim"]["token"].is_string() {
                    return Err(MysqlError::InvalidQuery {
                        reason: "Device task deletion is pending".into(),
                    });
                }
                return Ok(None);
            }
        }
        if let Some((delivery, _)) = delivery
            && subtask_column::<String>(&row, "status").as_deref() == Some(&normalized_status)
            && let Some(Json(task_json)) = task_column::<Json<Value>>(&task, "json")
        {
            let marker = task_json["metadata"]["labels"][delivery.label(subtask_id)].as_str();
            let pending_execution = matches!(delivery, Delivery::Callback)
                && normalized_status == "COMPLETED"
                && wegent_task_store::pending_pipeline_parent(&task_json) == Some(subtask_id);
            if marker.is_some() || pending_execution {
                let saved = marker.and_then(|marker| serde_json::from_str::<Value>(marker).ok());
                let status = &task_json["status"];
                return Ok(Some(PendingTransition::Replay(Transition::Replay {
                    task: CollaborationStatus {
                        status: status["status"]
                            .as_str()
                            .unwrap_or(&normalized_status)
                            .to_owned(),
                        progress: status["progress"].as_i64(),
                        auto_advance: pending_execution
                            || marker == Some("advance")
                            || saved
                                .as_ref()
                                .is_some_and(|value| value["kind"] == "advance"),
                    },
                    result: subtask_column::<Json<Value>>(&row, "result").map(|value| value.0),
                    error: subtask_column::<String>(&row, "error_message"),
                    source: saved.and_then(|value| value.get("event").cloned()),
                })));
            }
        }
        if matches!(
            error_code,
            Some(
                "task_queue_failure"
                    | "task_queue_stalled"
                    | "EXECUTOR_DISPATCH_FAILED"
                    | "container_error"
            )
        ) && !can_fail_dispatch(transaction, &subtask_table, &task, task_id, subtask_id).await?
        {
            return Ok(None);
        }
        let Some(subtask) = update_subtask_status_on(
            transaction,
            &subtask_table,
            row,
            subtask_id,
            &normalized_status,
            result,
            reply_only,
            reply_only && replayable_done,
            error,
            executor_name,
            executor_namespace,
            device_attempt,
        )
        .await?
        else {
            return Ok(None);
        };
        let labels = super::metrics::labels(&subtask.row, &task);
        let task_status = update_locked_task_status(
            transaction,
            &task_table,
            &subtask_table,
            task,
            task_id,
            subtask_id,
            delivery,
            true,
            false,
            None,
            result.map(Arc::as_ref),
        )
        .await?
        .ok_or(MysqlError::RowNotFound)?;
        ready_to_commit.store(true, Ordering::Relaxed);
        Ok(Some(PendingTransition::Written(
            subtask,
            task_status,
            labels,
        )))
    };
    let has_result = result.is_some_and(|result| result.is_object());
    let committed =
        write_terminal_with_retry(&mysql, has_result, &ready_to_commit, &reply_only, operation)
            .await?;
    let (subtask, task_status, labels) = match committed {
        None => return Ok(None),
        Some(PendingTransition::Replay(transition)) => return Ok(Some(transition)),
        Some(PendingTransition::Written(subtask, task, labels)) => (subtask, task, labels),
    };
    let SubtaskWrite {
        row,
        result: stored,
        metrics_message,
    } = subtask;
    super::metrics::record(
        &row,
        &normalized_status,
        error_code,
        metrics_message.as_deref(),
        result.map(Arc::as_ref),
        labels,
    );
    publish_task_run_metrics(ctx, &row, subtask_id, &normalized_status, metrics_message).await;
    if let Err(failure) =
        session::cleanup_streaming_state(ctx.redis, subtask_id, Some(task_id)).await
    {
        tracing::warn!(%failure, task_id, subtask_id, "callback streaming cleanup failed");
    }
    Ok(Some(Transition::Committed {
        task: task_status,
        reduced_result: stored,
    }))
}

pub(super) async fn acknowledge_delivery<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    delivery: Delivery<'_>,
) -> MysqlResult<()> {
    let (task_table, _) = super::resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let mysql = ctx
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            task_id as u64,
        ));
    mysql
        .with_transaction(async |transaction| {
            let Some(task) = lock_task(transaction, &task_table, task_id).await? else {
                return Ok(());
            };
            let Some(Json(mut task)) = task_column::<Json<Value>>(&task, "json") else {
                return Ok(());
            };
            if let Delivery::Device(stream) = delivery
                && stream.attempt != delivery::device_attempt_id(&task, subtask_id)
            {
                return Ok(());
            }
            if let Some(labels) = delivery::labels(&mut task).as_object_mut()
                && labels.shift_remove(&delivery.label(subtask_id)).is_some()
            {
                transaction
                    .execute(
                        format!("UPDATE {task_table} SET json=? WHERE id=?"),
                        (python_dumps(&task), task_id),
                    )
                    .await?;
            }
            Ok(())
        })
        .await
}

async fn can_fail_dispatch<T: MysqlTransaction>(
    tx: &mut T,
    subtask_table: &str,
    task: &MysqlRow,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<bool> {
    let can_fail = task_column::<Json<Value>>(task, "json")
        .is_some_and(|json| sql::dispatchable_task_status(&json.0).is_some());
    Ok(can_fail && sql::latest_assistant_id(tx, subtask_table, task_id).await? == Some(subtask_id))
}

pub async fn persist_executor_failure<M: Mysql>(
    mysql: &M,
    task_table: &str,
    subtask_table: &str,
    task_id: i64,
    subtask_id: i64,
    result: Option<&Arc<Value>>,
    message: &str,
) -> MysqlResult<Option<(MysqlRow, Option<String>, crate::chat_metrics::RunLabels)>> {
    let mysql = mysql.route(wegent_backend_persistence::task_routing::ByTaskId(
        task_id as u64,
    ));
    let has_result = result.is_some_and(|result| result.is_object());
    let ready_to_commit = AtomicBool::new(false);
    let reply_only = AtomicBool::new(false);
    let operation = async |transaction: &mut M::Transaction| {
        let reply_only = reply_only.load(Ordering::Relaxed);
        let Some(task) = lock_task(transaction, task_table, task_id).await? else {
            return Ok(None);
        };
        if !can_fail_dispatch(transaction, subtask_table, &task, task_id, subtask_id).await? {
            return Ok(None);
        }
        let Some(row) = lock_subtask(transaction, subtask_table, subtask_id).await? else {
            return Ok(None);
        };
        if subtask_column::<i64>(&row, "task_id") != Some(task_id)
            || !matches!(
                subtask_column::<String>(&row, "status").as_deref(),
                Some("PENDING" | "RUNNING")
            )
        {
            return Ok(None);
        }
        let Some(settled) = update_subtask_status_on(
            transaction,
            subtask_table,
            row,
            subtask_id,
            "FAILED",
            result,
            reply_only,
            false,
            Some(message),
            None,
            None,
            None,
        )
        .await?
        else {
            return Ok(None);
        };
        let labels = super::metrics::labels(&settled.row, &task);
        update_locked_task_status(
            transaction,
            task_table,
            subtask_table,
            task,
            task_id,
            subtask_id,
            None,
            true,
            false,
            Some("FAILED"),
            None,
        )
        .await?
        .ok_or(MysqlError::RowNotFound)?;
        ready_to_commit.store(true, Ordering::Relaxed);
        Ok(Some((settled.row, settled.metrics_message, labels)))
    };
    write_terminal_with_retry(&mysql, has_result, &ready_to_commit, &reply_only, operation).await
}

/// `TaskRunMetricHooks._after_commit` (`app/services/task_run_metric_hooks.py:157-175`):
/// a committed assistant-subtask mutation publishes the task-run metrics. The
/// hook logs and swallows a store failure, so a Redis error leaves the caller's
/// committed result intact.
pub async fn publish_task_run_metrics<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    row: &MysqlRow,
    subtask_id: i64,
    status: &str,
    message: Option<String>,
) {
    let Some(event) = subtask_metric_event(
        subtask_column::<String>(row, "role").as_deref(),
        subtask_column::<NaiveDateTime>(row, "created_at"),
        subtask_id,
        status,
        message,
    ) else {
        return;
    };
    if let Err(failure) = wegent_execution_runtime::task_run_metrics::record_events(
        ctx.redis,
        std::slice::from_ref(&event),
    )
    .await
    {
        tracing::warn!(%failure, "task run metrics publish failed");
    }
}

/// The `TaskRunMetricEvent` one committed subtask status change produces.
///
/// `_before_flush` tracks assistant subtasks only and this flow never changes a
/// subtask's role, so the committed role is the tracked role. The update path
/// modifies an existing subtask, so it never records the id in the run totals,
/// while a status change always syncs the failure aggregates.
fn subtask_metric_event(
    role: Option<&str>,
    created_at: Option<NaiveDateTime>,
    subtask_id: i64,
    status: &str,
    message: Option<String>,
) -> Option<wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent> {
    if role != Some("ASSISTANT") {
        return None;
    }
    Some(
        wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent {
            subtask_id,
            created_at: created_at?,
            failed: status == "FAILED",
            state_changed_at: chrono::Local::now().naive_local(),
            message,
            record_total: false,
            sync_failure: true,
        },
    )
}

/// The statements `_update_subtask_sync` issues, in recorded order: the
/// `subtask_store.get_by_id` read of the assistant subtask (whose
/// `subqueryload(Subtask.contexts)` is the second read), then the status-only
/// flush. `ctx.tables` carries the deployment's `{{subtasks}}` template so the
/// first statement renders the task's shard, exactly like the recorded
/// `subtasks_0711` read.
///
/// Exposed so the create path's focused test can pin the read and its position
/// without a database.
pub fn running_transition_statements(tables: sql::Tables) -> [String; 3] {
    [
        format!("{} FOR UPDATE", sql::subtask_by_id(tables)),
        sql::contexts_by_subtask(),
        sql::update_subtask_running(tables),
    ]
}

pub async fn mark_subtask_running<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    shell: Option<&str>,
) -> MysqlResult<bool> {
    let (task_table, _) = super::resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let Some(row) = commit_subtask_running(
        ctx.mysql,
        ctx.tables,
        &task_table,
        task_id,
        subtask_id,
        shell,
    )
    .await?
    else {
        return Ok(false);
    };
    if subtask_column::<String>(&row, "status").as_deref() == Some("PENDING") {
        publish_task_run_metrics(ctx, &row, subtask_id, "RUNNING", None).await;
    }
    Ok(true)
}

/// Commit both startup states before any dispatch. Lock the Task first, in the
/// same order as turn creation and executor binding.
pub async fn commit_subtask_running<M: Mysql>(
    mysql: &M,
    tables: sql::Tables,
    task_table: &str,
    task_id: i64,
    subtask_id: i64,
    shell: Option<&str>,
) -> MysqlResult<Option<MysqlRow>> {
    let [read_subtask, read_contexts, update_running] = running_transition_statements(tables);
    mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(task_id as u64))
        .with_transaction(async |tx| {
            let task: Option<MysqlRow> = tx
                .fetch_optional(
                    wegent_task_store::task_store::task_for_update_first_statement(task_table),
                    (task_id,),
                )
                .await?;
            let Some(task) = task else { return Ok(None) };
            if !sql::is_active_task(&task) {
                return Ok(None);
            }
            let Json(payload) = task_column::<Json<Value>>(&task, "json")
                .ok_or_else(|| MysqlError::ColumnNotFound("task json".into()))?;
            let Some(status) = sql::dispatchable_task_status(&payload) else {
                return Ok(None);
            };
            let task_is_running = status == "RUNNING";
            let Some(row) = tx
                .fetch_optional::<_, _, MysqlRow>(read_subtask, (subtask_id,))
                .await?
            else {
                return Ok(None);
            };
            if subtask_column::<String>(&row, "role").as_deref() != Some("ASSISTANT")
                || subtask_column::<i64>(&row, "task_id") != Some(task_id)
            {
                return Ok(None);
            }
            // subtasks.updated_at is DATETIME(0). Sending fractions lets MySQL
            // round RUNNING into the future, past legitimate stream activity.
            let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
            match subtask_column::<String>(&row, "status").as_deref() {
                Some("RUNNING") => {}
                Some("PENDING") => {
                    // Preserve the eager context read in the dispatch transaction.
                    let _: Vec<MysqlRow> = tx.fetch_all(read_contexts, (subtask_id,)).await?;
                    let updated = if let Some(shell) = shell {
                        let mut result = subtask_column::<Json<Value>>(&row, "result")
                            .map(|value| value.0)
                            .filter(Value::is_object)
                            .unwrap_or_else(|| Value::Object(Map::new()));
                        result["_chat_metrics"] = super::metrics::startup_labels(&row, &task)
                            .with_shell(shell)
                            .metadata();
                        tx.execute(
                            format!(
                                "UPDATE {} SET status=?, result=?, updated_at=? WHERE id=? AND task_id=? AND status='PENDING'",
                                tables.subtasks
                            ),
                            (
                                "RUNNING",
                                python_dumps(&result),
                                now.as_str(),
                                subtask_id,
                                task_id,
                            ),
                        )
                        .await?
                    } else {
                        tx.execute(update_running, ("RUNNING", now.as_str(), subtask_id))
                            .await?
                    };
                    if updated.rows_affected != 1 {
                        return Ok(None);
                    }
                }
                _ => return Ok(None),
            }
            if !task_is_running && let Value::Object(mut payload) = payload {
                payload["status"]["status"] = Value::String("RUNNING".into());
                payload["status"]["updatedAt"] = Value::String(local_isoformat());
                complete_task_model(&mut payload);
                let json = python_dumps(&Value::Object(render_task_crd(payload)));
                tx.execute(
                    sql::update_task_json_statement(task_table),
                    (json, now, task_id),
                )
                .await?;
            }
            Ok(Some(row))
        })
        .await
}

/// Update a video completion's task status and record an auto-advance receipt
/// in the same writer transaction as the completed subtask.
#[allow(clippy::too_many_arguments)]
pub async fn update_video_completion_on(
    transaction: &mut impl MysqlTransaction,
    tasks: &str,
    subtasks: &str,
    task: MysqlRow,
    task_id: i64,
    subtask_id: i64,
    message_id: Option<i64>,
    result: &Value,
) -> MysqlResult<bool> {
    let event = serde_json::json!({
        "type": "done", "task_id": task_id, "subtask_id": subtask_id, "message_id": message_id,
    });
    Ok(update_locked_task_status(
        transaction,
        tasks,
        subtasks,
        task,
        task_id,
        subtask_id,
        Some((Delivery::Callback, Some(&event))),
        true,
        true,
        None,
        Some(result),
    )
    .await?
    .is_some_and(|status| status.auto_advance))
}

/// `_update_task_status_sync`: derive the task's status from its assistant
/// subtasks. A failed transaction carries no auto-advance intent.
pub async fn update_task_status<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    changed_subtask_id: i64,
) -> bool {
    // Task updates and message edits use the same task-model selection.
    // Resolve it before opening the transaction so the store can probe a
    // migrated task without borrowing another connection inside it.
    let Some((task_table, subtask_table)) = read_status(
        super::resolve_tables(ctx.task_store, ctx.tables, task_id).await,
        task_id,
        "task_table",
    ) else {
        return false;
    };
    let mysql = ctx
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            task_id as u64,
        ));
    match mysql
        .with_transaction(async |transaction| {
            update_task_status_on(
                transaction,
                &task_table,
                &subtask_table,
                task_id,
                changed_subtask_id,
            )
            .await
        })
        .await
    {
        Ok(auto_advance) => auto_advance.unwrap_or_default(),
        Err(error) => {
            tracing::error!(%error, "callback task status transaction failed");
            false
        }
    }
}

/// `datetime.now()` in the `DATETIME(6)` form the source binds to its columns.
fn local_datetime() -> String {
    chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string()
}

/// `datetime.now().isoformat()`: microsecond precision, no offset.
fn local_isoformat() -> String {
    chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%dT%H:%M:%S%.6f")
        .to_string()
}

#[cfg(test)]
#[path = "persist_retry_tests.rs"]
mod persist_retry_tests;

#[cfg(test)]
#[path = "persist_status_read_tests.rs"]
mod persist_status_read_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `_before_flush` tracks assistant subtasks: a user subtask, an untracked
    /// row, and a missing creation stamp publish nothing.
    #[test]
    fn only_assistant_subtask_changes_produce_a_metric_event() {
        let created = chrono::NaiveDate::from_ymd_opt(2026, 10, 16)
            .expect("valid date")
            .and_hms_opt(10, 56, 4)
            .expect("valid time");
        assert!(subtask_metric_event(Some("USER"), Some(created), 7, "COMPLETED", None).is_none());
        assert!(subtask_metric_event(Some("ASSISTANT"), None, 7, "COMPLETED", None).is_none());
        let event = subtask_metric_event(
            Some("ASSISTANT"),
            Some(created),
            7,
            "FAILED",
            Some("boom".to_string()),
        )
        .expect("assistant subtask recorded");
        assert_eq!(event.subtask_id, 7);
        assert_eq!(event.created_at, created);
        assert!(event.failed);
        assert!(event.sync_failure);
        assert!(!event.record_total);
        assert_eq!(event.message.as_deref(), Some("boom"));
    }

    #[test]
    fn task_crd_is_rendered_in_the_model_field_order() {
        let stored = json!({
            "status": {"progress": 100, "state": "Available", "status": "COMPLETED"},
            "apiVersion": "agent.wecode.io/v1",
            "spec": {"fork": null, "title": "t", "prompt": "p"},
            "kind": "Task",
            "metadata": {"labels": {"source": "chat_shell"}, "name": "task-1", "namespace": "default"},
        });
        let rendered = render_task_crd(stored.as_object().unwrap().clone());
        assert_eq!(
            python_dumps(&Value::Object(rendered)),
            "{\"apiVersion\": \"agent.wecode.io/v1\", \"kind\": \"Task\", \
             \"metadata\": {\"name\": \"task-1\", \"namespace\": \"default\", \"labels\": {\"source\": \"chat_shell\"}}, \
             \"spec\": {\"title\": \"t\", \"prompt\": \"p\", \"fork\": null}, \
             \"status\": {\"state\": \"Available\", \"status\": \"COMPLETED\", \"progress\": 100}}"
        );
    }

    /// `Task.model_dump(mode="json")` fills every omitted optional field, so
    /// the status update carries the keys the stored create payload lacks
    /// (`app/schemas/kind.py:153-168,851-948`; recorded `UPDATE tasks` qs1642).
    #[test]
    fn task_status_update_dumps_the_full_model_shape() {
        let mut payload = json!({
            "status": {
                "progress": 0, "state": "Available", "status": "RUNNING", "result": null,
                "errorMessage": "", "createdAt": "2026-10-20T15:01:11.726425",
                "updatedAt": "2026-10-20T15:01:12.423528", "completedAt": null
            },
            "apiVersion": "agent.wecode.io/v1",
            "spec": {
                "title": "t", "prompt": "p", "teamRef": {"name": "team", "namespace": "n"},
                "workspaceRef": {"name": "w", "namespace": "default"}, "is_group_chat": false
            },
            "kind": "Task",
            "metadata": {"labels": {}, "name": "task-1", "namespace": "default"}
        })
        .as_object()
        .unwrap()
        .clone();
        complete_task_model(&mut payload);
        let rendered = Value::Object(render_task_crd(payload));
        assert_eq!(
            rendered.pointer("/metadata/displayName"),
            Some(&Value::Null)
        );
        for field in [
            "knowledgeBaseRefs",
            "knowledgeBaseScopes",
            "device_id",
            "execution",
            "fork",
            "currentStage",
        ] {
            assert_eq!(
                rendered.pointer(&format!("/spec/{field}")),
                Some(&Value::Null),
                "{field}"
            );
        }
        assert_eq!(
            rendered.pointer("/spec/externalKnowledgeRefs"),
            Some(&json!([]))
        );
        for field in ["message", "subTasks", "app", "archive"] {
            assert_eq!(
                rendered.pointer(&format!("/status/{field}")),
                Some(&Value::Null),
                "{field}"
            );
        }
        let status = rendered.get("status").unwrap().as_object().unwrap();
        assert_eq!(
            status.keys().map(String::as_str).collect::<Vec<_>>(),
            vec![
                "state",
                "message",
                "status",
                "progress",
                "result",
                "errorMessage",
                "createdAt",
                "updatedAt",
                "completedAt",
                "subTasks",
                "app",
                "archive",
            ]
        );
    }
}
