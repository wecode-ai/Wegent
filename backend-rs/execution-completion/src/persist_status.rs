// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The task-status update `_update_task_status_sync` performs after a
//! completion callback (`app/services/chat/storage/db.py`). Split from
//! [`persist`](super) so the file stays within the source-size bound.
use brz_mysql::{Json, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::{Map, Value, json};

use super::{guarded_terminal, sql};

use super::{
    CollaborationStatus, collaboration_status, complete_task_model, local_datetime,
    local_isoformat, render_task_crd, subtask_column, task_column,
};
use crate::delivery::{self, PendingDelivery};
use wegent_python_compat::py_json::python_dumps;
use wegent_task_store::task_store_statements::{
    assistant_subtasks_by_task_statement, subtask_by_id_statement,
};
use wegent_task_store::task_store_subscription_reads::{
    assistant_membership_statement, latest_assistant_statement,
};

#[derive(Clone, Copy)]
pub(super) enum StatusWrite {
    Nonterminal,
    Terminal,
    Guarded(Option<wegent_task_store::task_store_edit::TaskLookup>),
    SubscriptionRunning(Option<wegent_task_store::task_store_edit::TaskLookup>),
}

impl StatusWrite {
    pub(super) fn guarded(self) -> bool {
        matches!(self, Self::Guarded(_) | Self::SubscriptionRunning(_))
    }
}

/// `_update_task_status_sync`'s `try/except` around the status reads
/// (`app/services/chat/storage/db.py:207,285-287`): a store failure logs the
/// failing read and the caller returns before performing any write. The failure
/// never propagates into the callback response path.
pub(crate) fn read_status<T>(
    result: MysqlResult<T>,
    task_id: i64,
    read: &'static str,
) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            tracing::error!(%error, task_id, read, "callback task status read failed");
            None
        }
    }
}

pub(super) async fn read_assistants<T: MysqlTransaction>(
    mysql: &mut T,
    subtask_table: &str,
    task_id: i64,
    is_subscription: bool,
) -> MysqlResult<Vec<MysqlRow>> {
    let statement = if is_subscription {
        latest_assistant_statement(subtask_table)
    } else {
        assistant_subtasks_by_task_statement(subtask_table)
    };
    mysql
        .fetch_all(statement, (task_id,))
        .await
        .and_then(wegent_task_store::task_store_listing::order_assistant_subtasks)
}

pub(crate) async fn update_task_status_on<T: MysqlTransaction>(
    mysql: &mut T,
    task_table: &str,
    subtask_table: &str,
    task_id: i64,
    changed_subtask_id: i64,
) -> MysqlResult<Option<bool>> {
    let Some(task) = lock_task(mysql, task_table, task_id).await? else {
        return Ok(None);
    };
    Ok(update_locked_task_status(
        mysql,
        task_table,
        subtask_table,
        task,
        task_id,
        changed_subtask_id,
        None,
        StatusWrite::Nonterminal,
        false,
        None,
        None,
    )
    .await?
    .map(|task| task.auto_advance))
}

pub(crate) async fn lock_task<T: MysqlTransaction>(
    mysql: &mut T,
    task_table: &str,
    task_id: i64,
) -> MysqlResult<Option<MysqlRow>> {
    let sql = format!(
        "{} FOR UPDATE",
        sql::active_task_projection_statement(task_table)
    );
    mysql.fetch_optional(sql, (task_id,)).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn update_locked_task_status<T: MysqlTransaction>(
    mysql: &mut T,
    task_table: &str,
    subtask_table: &str,
    task: MysqlRow,
    task_id: i64,
    changed_subtask_id: i64,
    pending_delivery: Option<PendingDelivery<'_>>,
    write: StatusWrite,
    advance_only: bool,
    required_status: Option<&str>,
    terminal_result: Option<&Value>,
) -> MysqlResult<Option<CollaborationStatus>> {
    let owner_user_id = task_column::<i64>(&task, "user_id").ok_or(MysqlError::RowNotFound)?;
    let task_json: Option<Value> = task_column::<Json<Value>>(&task, "json").map(|json| json.0);
    let is_subscription = task_column::<i64>(&task, "is_active") == Some(2);

    let terminal = matches!(write, StatusWrite::Terminal | StatusWrite::Guarded(_));
    let subtasks =
        if let StatusWrite::Guarded(lookup) | StatusWrite::SubscriptionRunning(lookup) = write {
            guarded_terminal::assistants(
                mysql,
                task_table,
                subtask_table,
                task_id,
                owner_user_id,
                is_subscription,
                lookup,
            )
            .await?
        } else {
            let _owner: Vec<MysqlRow> = mysql
                .fetch_all(
                    sql::owner_matches_task_id_statement(task_table),
                    (task_id, owner_user_id),
                )
                .await?;
            if !is_subscription && required_status.is_some() {
                // can_fail_dispatch already verified the latest assistant under
                // the task lock. Refresh only its newly written status and result.
                mysql
                    .fetch_all(
                        subtask_by_id_statement(subtask_table),
                        (changed_subtask_id,),
                    )
                    .await?
            } else {
                read_assistants(mysql, subtask_table, task_id, is_subscription).await?
            }
        };
    let Some(last) = subtasks.last() else {
        return Ok(None);
    };
    let last_status = subtask_column::<String>(last, "status").unwrap_or_default();
    let is_latest = subtask_column::<i64>(last, "id") == Some(changed_subtask_id);
    let recalculate = if is_subscription && !is_latest {
        if write.guarded() {
            guarded_terminal::changed_assistant(mysql, subtask_table, task_id, changed_subtask_id)
                .await?
        } else {
            mysql
                .fetch_optional::<_, _, (i64,)>(
                    assistant_membership_statement(subtask_table),
                    (changed_subtask_id, task_id),
                )
                .await?
                .is_some()
        }
    } else {
        // A terminal write can settle an earlier assistant (e.g. the stalled
        // sweep). Source still derives the parent from the latest assistant.
        // Only that latest assistant can trigger a pipeline handoff.
        is_latest
            || (terminal
                && subtasks.iter().any(|assistant| {
                    subtask_column::<i64>(assistant, "id") == Some(changed_subtask_id)
                }))
    };
    if !recalculate && !terminal {
        return Ok(None);
    }
    if required_status.is_some_and(|required| {
        last_status != required || subtask_column::<i64>(last, "id") != Some(changed_subtask_id)
    }) {
        return Ok(None);
    }
    let last_result = subtask_column::<Json<Value>>(last, "result").map(|json| json.0);
    let Some(Value::Object(mut payload)) = task_json else {
        return Err(MysqlError::InvalidQuery {
            reason: "Task JSON must be an object".into(),
        });
    };
    let Some(Value::Object(status_object)) = payload.get("status").cloned() else {
        return Err(MysqlError::InvalidQuery {
            reason: "Task status must be an object".into(),
        });
    };
    let previous_status = status_object.get("status").and_then(Value::as_str);
    // An older assistant can settle while the latest one is still running or
    // pending. Commit its terminal state without undoing the parent's
    // cancellation.
    let preserve_parent = !recalculate
        || matches!(previous_status, Some("CANCELLED" | "DELETE"))
        || (terminal
            && !is_latest
            && previous_status == Some("CANCELLING")
            && matches!(last_status.as_str(), "RUNNING" | "PENDING"));
    let mut decision = if preserve_parent {
        CollaborationStatus {
            status: previous_status.unwrap_or(&last_status).to_owned(),
            progress: status_object.get("progress").and_then(Value::as_i64),
            auto_advance: false,
        }
    } else {
        if let StatusWrite::Guarded(Some(lookup)) | StatusWrite::SubscriptionRunning(Some(lookup)) =
            write
            && !lookup(task_id, owner_user_id, false)
                .matches(mysql, task_table)
                .await?
        {
            return Ok(None);
        }
        collaboration_status(
            mysql,
            task_table,
            task_id,
            &payload,
            last,
            &last_status,
            previous_status == Some("CANCELLING"),
            write.guarded(),
        )
        .await?
    };
    // A stale completion must never advance the latest assistant.
    decision.auto_advance &= is_latest;
    let new_status = &decision.status;
    let progress = decision.progress;

    if new_status == "RUNNING"
        && matches!(
            status_object.get("status").and_then(Value::as_str),
            Some("CANCELLING" | "CANCELLED")
        )
    {
        return Ok(None);
    }
    if !preserve_parent {
        let mut updated = status_object;
        updated.insert("status".into(), Value::String(new_status.clone()));
        if let Some(result) = last_result {
            updated.insert("result".into(), result);
        }
        if let Some(progress) = progress {
            updated.insert("progress".into(), json!(progress));
        }
        if matches!(
            new_status.as_str(),
            "COMPLETED" | "CANCELLED" | "PENDING_CONFIRMATION"
        ) {
            let completed = local_isoformat(chrono::Local::now());
            updated.insert("completedAt".into(), Value::String(completed));
        }
        let stamp = local_isoformat(chrono::Local::now());
        if last_status == "COMPLETED" && new_status == "FAILED" {
            updated.insert("completedAt".into(), Value::String(stamp.clone()));
            updated.insert(
                "errorMessage".into(),
                json!(wegent_task_store::task_store_pipeline::PIPELINE_UNAVAILABLE),
            );
        } else if last_status == "FAILED" {
            updated.insert(
                "errorMessage".into(),
                subtask_column::<String>(last, "error_message").map_or(Value::Null, Value::String),
            );
        }
        updated.insert("updatedAt".into(), Value::String(stamp));
        payload.insert("status".into(), Value::Object(updated));

        if is_latest
            && last_status == "COMPLETED"
            && let Some(path) = terminal_result
                .and_then(|result| result.get("standalone_chat_workspace_path"))
                .filter(|path| !path.is_null())
            && let Value::Object(spec) = payload
                .entry("spec")
                .or_insert_with(|| Value::Object(Map::new()))
        {
            spec.insert("standaloneChatWorkspacePath".into(), path.clone());
        }
    }
    complete_task_model(&mut payload);
    let mut document = Value::Object(render_task_crd(payload));
    if terminal {
        wegent_task_store::settle_pipeline_handoff(&mut document, changed_subtask_id);
    }
    if let Some(pending) = pending_delivery
        && (!advance_only || decision.auto_advance)
    {
        let labels = delivery::labels(&mut document);
        let snapshot_label = pending.delivery.snapshot_label(changed_subtask_id);
        // A new execution attempt can complete the same subtask. Its receipt
        // must never replay the previous attempt's snapshot.
        let replaced = labels
            .as_object_mut()
            .and_then(|labels| labels.shift_remove(&snapshot_label));
        if let Some(name) = replaced.as_ref().and_then(Value::as_str) {
            crate::delivery_snapshot::remove(mysql, name, task_id, changed_subtask_id).await?;
        }
        if let Some(snapshot) = pending.snapshot {
            labels[snapshot_label] = json!(snapshot);
        }
        labels[pending.delivery.label(changed_subtask_id)] = pending.marker(decision.auto_advance);
    }
    let json_text = python_dumps(&document);
    // update_json assigns the timestamp. The status writer observes that
    // same value again before persistence, without another clock read.
    let updated_at = chrono::Local::now();
    let row_updated_at = local_datetime(updated_at);
    let sql = sql::update_task_json_statement(task_table);
    let written = if write.guarded() {
        use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
        let statement = render_source_text(
            &sql,
            &[
                StatementArg::Str(json_text),
                StatementArg::Str(row_updated_at),
                StatementArg::Int(task_id),
            ],
        )?;
        mysql.execute(statement, ()).await?
    } else {
        mysql
            .execute(sql, (json_text, row_updated_at, task_id))
            .await?
    };
    Ok((required_status.is_none() || written.rows_affected != 0).then_some(decision))
}
