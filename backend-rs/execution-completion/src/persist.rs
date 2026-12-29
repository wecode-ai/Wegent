// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `persist_completed_result` and the task-status update it triggers
//! (`app/services/chat/storage/db.py`, `app/services/chat/trigger/lifecycle.py`).
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use brz_mysql::{FromMysqlCol, Json, Mysql, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use chrono::NaiveDateTime;
use serde_json::{Map, Value};

use super::delivery::PendingDelivery;
use super::sql;
use super::task_column;
use super::{CompletionStore, Delivery, DeviceAttempt, delivery_snapshot};
use wegent_execution_runtime::session;
use wegent_python_compat::py_json::python_dumps;
use wegent_task_store::task_store::subtask_column_index;

#[path = "guarded_terminal.rs"]
mod guarded_terminal;

#[path = "pipeline_status.rs"]
mod pipeline_status;
use pipeline_status::collaboration_status;
pub use pipeline_status::{CollaborationStatus, settle_unavailable_on};

#[path = "persist_status.rs"]
pub(super) mod persist_status;
#[path = "persist_terminal.rs"]
mod persist_terminal;
use persist_status::{
    StatusWrite, lock_task, read_status, update_locked_task_status, update_task_status_on,
};
use persist_terminal::{
    SubtaskWrite, lock_subtask, update_subtask_status_on, write_terminal_with_retry,
};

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
const TASK_RESULT_ORDER: [&str; 20] = [
    "usage",
    "value",
    "blocks",
    "sources",
    "silent_exit",
    "stop_reason",
    "file_changes",
    "_chat_metrics",
    "loaded_skills",
    "messages_chain",
    "context_metrics",
    "executor_session",
    "reasoning_content",
    "retrieval_summary",
    "task_file_changes",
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
    if let Some(Value::Object(mut spec)) = out.get("spec").cloned() {
        if let Some(Value::Object(team)) = spec.get_mut("teamRef") {
            *team = reorder(team, &["name", "namespace", "user_id"]);
        }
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
        // The committed result when a replayable completion was capped or retried.
        reduced_result: Option<Value>,
        guidance: Option<Vec<Value>>,
    },
    Replay {
        task: CollaborationStatus,
        result: Option<Value>,
        error: Option<String>,
        source: Option<Value>,
        guidance: Option<Vec<Value>>,
    },
}

enum PendingTransition {
    Written(
        SubtaskWrite,
        CollaborationStatus,
        crate::chat_metrics::RunLabels,
        Option<NaiveDateTime>,
    ),
    Replay {
        task: CollaborationStatus,
        result: Option<Value>,
        error: Option<String>,
        source: Option<Value>,
        snapshot: Option<delivery_snapshot::Rows>,
    },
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
    let subscription = ctx.subscription_stream;
    let Some((task_table, subtask_table, write)) = guarded_terminal::resolve_attempt(
        ctx,
        task_id,
        subtask_id,
        device_attempt.is_some() || ctx.dispatch_rejected || subscription,
    )
    .await?
    else {
        return Ok(None);
    };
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
        let (task, row) = if write.guarded() {
            let Some(pair) = guarded_terminal::lock_attempt(
                transaction,
                &task_table,
                &subtask_table,
                task_id,
                subtask_id,
            )
            .await?
            else {
                return Ok(None);
            };
            pair
        } else {
            let task = if device_result {
                let projection =
                    wegent_task_store::task_store_statements::task_projection(&task_table);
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
            (task, row)
        };
        if subtask_column::<i64>(&row, "task_id") != Some(task_id)
            || device_attempt.is_some_and(|attempt| {
                task_column::<i64>(&task, "user_id") != Some(attempt.owner_id)
                    || (normalized_status == "FAILED"
                        && !attempt.name.starts_with("device-")
                        && task_column::<Json<Value>>(&task, "json")
                            .is_some_and(|json| cancelled_task(&json.0)))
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
                let snapshot = match task_json["metadata"]["labels"]
                    [delivery.snapshot_label(subtask_id)]
                .as_str()
                {
                    Some(name) => {
                        Some(delivery_snapshot::read(transaction, name, task_id, subtask_id).await?)
                    }
                    None => None,
                };
                return Ok(Some(PendingTransition::Replay {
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
                    snapshot,
                    source: saved.and_then(|value| value.get("event").cloned()),
                }));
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
            replayable_done,
            error,
            executor_name,
            executor_namespace,
            device_attempt,
            ctx.dispatch_rejected,
            subscription,
        )
        .await?
        else {
            return Ok(None);
        };
        let changed_at = if subscription
            && device_attempt.is_none()
            && !ctx.dispatch_rejected
            && matches!(normalized_status.as_str(), "FAILED" | "COMPLETED")
            && subtask_column::<String>(&subtask.row, "role").as_deref() == Some("ASSISTANT")
        {
            Some(chrono::Local::now().naive_local())
        } else {
            None
        };
        let labels = super::metrics::labels(&subtask.row, &task);
        // The raw device envelope can contain the same oversized result.
        // Keep it outside the Task JSON whenever the device result was reduced.
        let external_source = delivery.and_then(|(kind, source)| {
            (matches!(kind, Delivery::Device(_)) && subtask.result.is_some())
                .then_some(source)
                .flatten()
        });
        let snapshot = (subtask.guidance.is_some() || external_source.is_some()).then(|| {
            let token = wegent_backend_persistence::redis_lock::lock_token();
            format!("{task_id}:{subtask_id}:{token}")
        });
        let task_status = update_locked_task_status(
            transaction,
            &task_table,
            &subtask_table,
            task,
            task_id,
            subtask_id,
            delivery.map(|(delivery, source)| PendingDelivery {
                delivery,
                source: if external_source.is_some() {
                    None
                } else {
                    source
                },
                snapshot: snapshot.as_deref(),
            }),
            write,
            false,
            None,
            result.map(Arc::as_ref),
        )
        .await?
        .ok_or(MysqlError::RowNotFound)?;
        if let Some(name) = snapshot {
            delivery_snapshot::write(
                transaction,
                &name,
                subtask.guidance.as_ref(),
                external_source,
            )
            .await?;
        }
        ready_to_commit.store(true, Ordering::Relaxed);
        Ok(Some(PendingTransition::Written(
            subtask,
            task_status,
            labels,
            changed_at,
        )))
    };
    let has_result = result.is_some_and(|result| result.is_object());
    let committed =
        write_terminal_with_retry(&mysql, has_result, &ready_to_commit, &reply_only, operation)
            .await?;
    let (subtask, task_status, labels, changed_at) = match committed {
        None => return Ok(None),
        Some(PendingTransition::Replay {
            task,
            result,
            error,
            source,
            snapshot,
        }) => {
            let (guidance, snapshot_source) = match snapshot {
                Some(rows) => delivery_snapshot::decode(rows).await?,
                None => (None, None),
            };
            return Ok(Some(Transition::Replay {
                task,
                result,
                error,
                source: snapshot_source.or(source),
                guidance,
            }));
        }
        Some(PendingTransition::Written(subtask, task, labels, changed_at)) => {
            (subtask, task, labels, changed_at)
        }
    };
    let SubtaskWrite {
        row,
        result: stored,
        guidance,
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
    // update_fields_if_status is a bulk UPDATE. It does not dirty an ORM
    // instance, so the session's task-run metrics flush hook does not run.
    if !write.guarded() || (subscription && device_attempt.is_none() && !ctx.dispatch_rejected) {
        publish_task_run_metrics_at(
            ctx,
            &row,
            subtask_id,
            &normalized_status,
            metrics_message,
            changed_at,
        )
        .await;
    }
    if let Err(failure) =
        session::cleanup_settled_streaming_state(ctx.redis, subtask_id, task_id).await
    {
        tracing::warn!(%failure, task_id, subtask_id, "callback streaming cleanup failed");
    }
    Ok(Some(Transition::Committed {
        task: task_status,
        reduced_result: stored,
        guidance: guidance.map(|guidance| guidance.blocks),
    }))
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
            false,
            false,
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
            StatusWrite::Terminal,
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
    publish_task_run_metrics_at(ctx, row, subtask_id, status, message, None).await;
}

async fn publish_task_run_metrics_at<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    row: &MysqlRow,
    subtask_id: i64,
    status: &str,
    message: Option<String>,
    changed_at: Option<NaiveDateTime>,
) {
    let Some(mut event) = subtask_metric_event(
        subtask_column::<String>(row, "role").as_deref(),
        subtask_column::<NaiveDateTime>(row, "created_at"),
        subtask_id,
        status,
        message,
    ) else {
        return;
    };
    if let Some(changed_at) = changed_at {
        event.state_changed_at = changed_at;
    }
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

#[path = "device_running.rs"]
mod device_running;
pub use device_running::DeviceTurn;

#[path = "persist_running.rs"]
mod persist_running;
pub use persist_running::{
    claim_embedded_chat_dispatch, commit_subtask_running, mark_subscription_running,
    mark_subtask_running, running_transition_statements,
};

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
        Some(PendingDelivery {
            delivery: Delivery::Callback,
            source: Some(&event),
            snapshot: None,
        }),
        StatusWrite::Terminal,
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

fn local_datetime(now: chrono::DateTime<chrono::Local>) -> String {
    now.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

fn local_isoformat(now: chrono::DateTime<chrono::Local>) -> String {
    now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
}

fn cancelled_task(task: &Value) -> bool {
    matches!(
        task["status"]["status"].as_str(),
        Some("CANCELLING" | "CANCELLED" | "DELETE")
    )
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

    #[test]
    fn stalled_sweep_respects_concurrent_task_cancellation() {
        for status in ["CANCELLING", "CANCELLED", "DELETE"] {
            assert!(cancelled_task(
                &serde_json::json!({"status":{"status":status}})
            ));
        }
        assert!(!cancelled_task(
            &serde_json::json!({"status":{"status":"RUNNING"}})
        ));
    }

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
    fn completed_assistant_result_and_team_follow_source_field_order() {
        let stored = json!({
            "spec": {"teamRef":{"name":"team","user_id":7,"namespace":"default"}},
            "status": {"result":{
                "loaded_skills":[], "silent_exit_reason":null, "_chat_metrics":{},
                "task_file_changes":[], "file_changes":[], "retrieval_summary":null
            }}
        });
        let rendered = render_task_crd(stored.as_object().unwrap().clone());
        assert_eq!(
            rendered["spec"]["teamRef"].to_string(),
            r#"{"name":"team","namespace":"default","user_id":7}"#
        );
        assert_eq!(
            rendered["status"]["result"].to_string(),
            r#"{"file_changes":[],"_chat_metrics":{},"loaded_skills":[],"retrieval_summary":null,"task_file_changes":[],"silent_exit_reason":null}"#
        );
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
