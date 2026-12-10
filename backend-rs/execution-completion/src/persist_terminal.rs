// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The terminal subtask `update_fields` flush (`app/services/chat/storage/db.py`
//! `_update_subtask_sync`) and the `result` assignment it applies.
//!
//! `if result is not None` (`db.py:136`) decides whether the `result` column is
//! part of the UPDATE: a FAILED completion without a payload collects `None`
//! and leaves the stored value untouched. `updated_at` and `completed_at` are
//! independent wall-clock reads, `completed_at` first (`db.py:181-184`).
use std::sync::Arc;

use brz_mysql::{Json, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::Value;

use super::{local_datetime, sql, subtask_column};
use wegent_python_compat::py_json::python_dumps;
use wegent_task_store::result_cap::{
    SUBTASK_RESULT_MAX_BYTES, cap_result_size, compact_reply_for_retry,
};

/// `_update_subtask_sync`'s `result` assignment (`db.py:136-177`).
///
/// Only a caller-provided object result is merged with the row's `silent_exit`
/// flags and sanitized; `None` means "do not update the column" and leaves the
/// stored value untouched, which is the shape a FAILED completion without a
/// payload records. A non-object result is treated as absent, matching the
/// collected payloads this flow passes.
fn stored_result(
    result: Option<&Value>,
    existing: Option<Value>,
    reply_only: bool,
) -> Option<Value> {
    let result = result?.as_object()?;
    let mut stored = if reply_only {
        compact_reply_for_retry(result)
    } else {
        result.clone()
    };
    if !reply_only {
        stored.shift_remove("_chat_metrics");
        if let Some(Value::Object(mut existing)) = existing {
            // Execution labels belong to the server's guarded startup transition.
            if let Some(metadata) = existing.shift_remove("_chat_metrics") {
                stored.insert("_chat_metrics".into(), metadata);
            }
            if let Some(silent_exit) = existing
                .shift_remove("silent_exit")
                .filter(|v| !v.is_null())
            {
                stored.insert("silent_exit".into(), silent_exit);
                if let Some(reason) = existing.shift_remove("silent_exit_reason") {
                    stored.insert("silent_exit_reason".into(), reason);
                }
            }
        }
        if let Some(Value::Array(steps)) = stored.get_mut("thinking") {
            for step in steps.iter_mut().filter_map(Value::as_object_mut) {
                step.shift_remove("input");
                step.shift_remove("output");
            }
        }
    }
    Some(cap_result_size(
        Value::Object(stored),
        SUBTASK_RESULT_MAX_BYTES,
    ))
}

pub(super) async fn lock_subtask<T: MysqlTransaction>(
    mysql: &mut T,
    subtask_table: &str,
    subtask_id: i64,
) -> MysqlResult<Option<MysqlRow>> {
    let sql = format!(
        "{} FOR UPDATE",
        wegent_task_store::task_store_statements::subtask_by_id_statement(subtask_table)
    );
    mysql.fetch_optional(sql, (subtask_id,)).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn update_subtask_status_on<T: MysqlTransaction>(
    mysql: &mut T,
    subtask_table: &str,
    row: MysqlRow,
    subtask_id: i64,
    status: &str,
    result: Option<&Arc<Value>>,
    reply_only: bool,
    error: Option<&str>,
    executor_name: Option<&str>,
    executor_namespace: Option<&str>,
    device_attempt: Option<&super::DeviceAttempt<'_>>,
) -> MysqlResult<Option<(MysqlRow, Option<String>)>> {
    let current_status = subtask_column::<String>(&row, "status");
    if matches!(
        current_status.as_deref(),
        Some("COMPLETED" | "FAILED" | "CANCELLED" | "DELETE")
    ) {
        return Ok(None);
    }
    if let Some(attempt) = device_attempt
        && (current_status.as_deref() != Some("RUNNING")
            || subtask_column::<i64>(&row, "user_id") != Some(attempt.owner_id)
            || subtask_column::<String>(&row, "executor_name").as_deref() != Some(attempt.name)
            || subtask_column::<String>(&row, "executor_namespace").as_deref()
                != Some(attempt.namespace))
    {
        return Ok(None);
    }
    let existing_executor_name = subtask_column::<String>(&row, "executor_name");
    // Move the row and a shared handle into the worker. Decoding the existing
    // result, copying the incoming JSON, and encoding it can all be expensive.
    let result = result.cloned();
    let metrics_error = error.map(str::to_owned);
    let (row, stored_json, metrics_message) = tokio::task::spawn_blocking(move || {
        let existing = subtask_column::<Json<Value>>(&row, "result").map(|json| json.0);
        let (stored_json, metrics_result) = if result.as_deref().is_some_and(Value::is_object) {
            let stored = stored_result(result.as_deref(), existing, reply_only);
            (stored.as_ref().map(python_dumps), stored)
        } else {
            // A status-only write leaves the existing result visible to metrics.
            (None, existing)
        };
        let message = wegent_execution_runtime::task_run_metrics::failure_message(
            metrics_error.as_deref(),
            metrics_result.as_ref(),
        );
        (row, stored_json, message)
    })
    .await
    .expect("terminal result preparation failed");

    // `fields["completed_at"] = datetime.now()` is assigned before the ORM's
    // `updated_at` `onupdate` stamp (`db.py:181-184`), so the two wall-clock
    // reads are independent and completed_at precedes updated_at, as the
    // recorded statements show.
    let completed_at = local_datetime();
    let updated_at = local_datetime();
    let with_result = stored_json.is_some();
    let stored_json = stored_json.unwrap_or_default();
    let with_executor = executor_name.is_some_and(|name| !name.is_empty())
        && existing_executor_name.is_none_or(|name| name.is_empty());
    let with_error = error.is_some();
    let namespace = executor_namespace.unwrap_or_default();
    let name = executor_name.unwrap_or_default();
    let error = error.unwrap_or_default();
    let sql = sql::update_subtask_terminal(subtask_table, with_result, with_error, with_executor);

    // Read and write on the same writer transaction; metrics publish after commit.
    let outcome = match (with_executor, with_error, with_result) {
        (true, true, true) => {
            mysql
                .execute(
                    sql,
                    (
                        namespace,
                        name,
                        status,
                        stored_json,
                        error,
                        updated_at,
                        completed_at,
                        subtask_id,
                    ),
                )
                .await
        }
        (true, true, false) => {
            mysql
                .execute(
                    sql,
                    (
                        namespace,
                        name,
                        status,
                        error,
                        updated_at,
                        completed_at,
                        subtask_id,
                    ),
                )
                .await
        }
        (true, false, true) => {
            mysql
                .execute(
                    sql,
                    (
                        namespace,
                        name,
                        status,
                        stored_json,
                        updated_at,
                        completed_at,
                        subtask_id,
                    ),
                )
                .await
        }
        (true, false, false) => {
            mysql
                .execute(
                    sql,
                    (
                        namespace,
                        name,
                        status,
                        updated_at,
                        completed_at,
                        subtask_id,
                    ),
                )
                .await
        }
        (false, true, true) => {
            mysql
                .execute(
                    sql,
                    (
                        status,
                        stored_json,
                        error,
                        updated_at,
                        completed_at,
                        subtask_id,
                    ),
                )
                .await
        }
        (false, true, false) => {
            mysql
                .execute(sql, (status, error, updated_at, completed_at, subtask_id))
                .await
        }
        (false, false, true) => {
            mysql
                .execute(
                    sql,
                    (status, stored_json, updated_at, completed_at, subtask_id),
                )
                .await
        }
        (false, false, false) => {
            mysql
                .execute(sql, (status, updated_at, completed_at, subtask_id))
                .await
        }
    };
    if outcome?.rows_affected == 0 {
        return Ok(None);
    }
    Ok(Some((row, metrics_message)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_absent_result_leaves_the_stored_value_untouched() {
        // `if result is not None` (`db.py:136`): a FAILED completion without a
        // payload writes no `result` column.
        assert_eq!(
            stored_result(None, Some(json!({"value": "existing"})), false),
            None
        );
    }

    #[test]
    fn a_reduced_failure_preserves_the_error_type_used_by_device_replay() {
        let input = json!({
            "value": "partial answer",
            "error_type": "EXECUTOR_DISPATCH_FAILED",
            "error_info": {"category": "system"},
            "sources": ["reference"]
        });
        assert_eq!(
            stored_result(Some(&input), None, true),
            Some(json!({"value": "partial answer", "error_type": "EXECUTOR_DISPATCH_FAILED"})),
        );
    }

    #[test]
    fn a_present_result_still_merges_and_sanitizes() {
        let existing = json!({"silent_exit": true, "silent_exit_reason": "max_steps", "_chat_metrics": {"shell": "Chat"}});
        let input = json!({"value": "ok", "_chat_metrics": "caller supplied", "thinking": [{"title": "step", "input": "in", "output": "out"}]});
        let result = stored_result(Some(&input), Some(existing), false).expect("result");
        assert_eq!(result["value"], json!("ok"));
        assert_eq!(result["silent_exit"], json!(true));
        assert_eq!(result["silent_exit_reason"], json!("max_steps"));
        assert_eq!(result["_chat_metrics"], json!({"shell": "Chat"}));
        assert_eq!(result["thinking"], json!([{"title": "step"}]));
    }
}
