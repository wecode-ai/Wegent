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
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use brz_mysql::{Json, Mysql, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::{Map, Value};

use super::{local_datetime, sql, subtask_column};
use wegent_python_compat::py_json::{python_dumps, python_dumps_size};
use wegent_task_store::result_cap::{
    SUBTASK_RESULT_MAX_BYTES, cap_result_size_with_reduction, compact_reply_for_retry,
};

/// Retry the entire transaction so both rows and the delivery marker are
/// locked and rechecked again. Never retry a possibly successful COMMIT.
pub(super) async fn write_terminal_with_retry<M, T, F>(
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
    max_bytes: usize,
) -> Option<(Value, bool)> {
    let result = result?.as_object()?;
    let mut stored = if reply_only {
        compact_reply_for_retry(result)
    } else {
        result.clone()
    };
    // A size retry trims the new payload, not metadata from the running row.
    stored.shift_remove("_chat_metrics");
    let mut metadata = Map::new();
    if let Some(Value::Object(mut existing)) = existing {
        // Execution labels belong to the server's guarded startup transition.
        if let Some(labels) = existing.shift_remove("_chat_metrics") {
            metadata.insert("_chat_metrics".into(), labels);
        }
        if let Some(silent_exit) = existing
            .shift_remove("silent_exit")
            .filter(|v| !v.is_null())
        {
            metadata.insert("silent_exit".into(), silent_exit);
            if let Some(reason) = existing.shift_remove("silent_exit_reason") {
                metadata.insert("silent_exit_reason".into(), reason);
            }
        }
    }
    if let Some(Value::Array(steps)) = stored.get_mut("thinking") {
        for step in steps.iter_mut().filter_map(Value::as_object_mut) {
            step.shift_remove("input");
            step.shift_remove("output");
        }
    }
    Some(cap_with_running_metadata(stored, metadata, max_bytes))
}

fn cap_with_running_metadata(
    mut payload: Map<String, Value>,
    metadata: Map<String, Value>,
    max_bytes: usize,
) -> (Value, bool) {
    if metadata.is_empty() {
        return cap_result_size_with_reduction(Value::Object(payload), max_bytes);
    }
    let metadata = Value::Object(metadata);
    let metadata_bytes = python_dumps_size(&metadata);
    let remaining = max_bytes.checked_sub(metadata_bytes);
    if remaining.is_some_and(|bytes| bytes < 2) {
        return (metadata, !payload.is_empty());
    }
    let Value::Object(metadata) = metadata else {
        unreachable!("running metadata is an object");
    };
    let Some(payload_budget) = remaining else {
        // Even the metadata alone cannot fit. Keep the existing hard cap.
        payload.extend(metadata);
        return cap_result_size_with_reduction(Value::Object(payload), max_bytes);
    };
    for key in metadata.keys() {
        payload.shift_remove(key);
    }
    // Joining two nonempty Python JSON objects replaces two braces with
    // a comma and a space; their encoded lengths add exactly.
    let (mut result, capped) =
        cap_result_size_with_reduction(Value::Object(payload), payload_budget);
    result
        .as_object_mut()
        .expect("capped object")
        .extend(metadata);
    (result, capped)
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

pub(super) struct SubtaskWrite {
    pub(super) row: MysqlRow,
    pub(super) result: Option<Value>,
    pub(super) guidance: Option<super::delivery_snapshot::Guidance>,
    pub(super) metrics_message: Option<String>,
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
    keep_reduced_result: bool,
    error: Option<&str>,
    executor_name: Option<&str>,
    executor_namespace: Option<&str>,
    device_attempt: Option<&super::DeviceAttempt<'_>>,
    dispatch_rejected: bool,
    subscription: bool,
) -> MysqlResult<Option<SubtaskWrite>> {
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
            || !same_executor(executor_field(&row, "executor_name"), attempt.name)
            || !same_executor(
                executor_field(&row, "executor_namespace"),
                attempt.namespace,
            ))
    {
        return Ok(None);
    }
    let existing_executor_name = subtask_column::<String>(&row, "executor_name");
    // Move the row and a shared handle into the worker. Decoding the existing
    // result, copying the incoming JSON, and encoding it can all be expensive.
    let result = result.cloned();
    let metrics_error = error.map(str::to_owned);
    let (row, stored_json, stored, guidance, metrics_message) =
        tokio::task::spawn_blocking(move || {
            let existing = subtask_column::<Json<Value>>(&row, "result").map(|json| json.0);
            let (stored_json, stored, reduced) = if result.as_deref().is_some_and(Value::is_object)
            {
                let (stored, capped) = stored_result(
                    result.as_deref(),
                    existing,
                    reply_only,
                    SUBTASK_RESULT_MAX_BYTES,
                )
                .expect("object result");
                (
                    Some(python_dumps(&stored)),
                    Some(stored),
                    keep_reduced_result && (capped || reply_only),
                )
            } else {
                // A status-only write leaves the existing result in place.
                (None, existing, false)
            };
            let guidance = if reduced {
                super::delivery_snapshot::Guidance::removed(result.as_deref(), stored.as_ref())
            } else {
                None
            };
            let message = wegent_execution_runtime::task_run_metrics::failure_message(
                metrics_error.as_deref(),
                stored.as_ref(),
            );
            (
                row,
                stored_json,
                stored.filter(|_| reduced),
                guidance,
                message,
            )
        })
        .await
        .expect("terminal result preparation failed");

    // `fields["completed_at"] = datetime.now()` is assigned before the ORM's
    // `updated_at` `onupdate` stamp (`db.py:181-184`), so the two wall-clock
    // reads are independent and completed_at precedes updated_at, as the
    // recorded statements show.
    let completed_at = local_datetime(chrono::Local::now());
    let updated_at = local_datetime(chrono::Local::now());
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
    if device_attempt.is_some() || dispatch_rejected || subscription {
        use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
        let mut args = Vec::with_capacity(8);
        if with_executor {
            args.push(StatementArg::Str(namespace.to_owned()));
            args.push(StatementArg::Str(name.to_owned()));
        }
        args.push(StatementArg::Str(status.to_owned()));
        if with_result {
            args.push(StatementArg::Str(stored_json));
        }
        if with_error {
            args.push(StatementArg::Str(error.to_owned()));
        }
        args.extend([
            StatementArg::Str(updated_at),
            StatementArg::Str(completed_at),
            StatementArg::Int(subtask_id),
        ]);
        let mut statement = render_source_text(&sql, &args)?;
        // A subscription ORM flush updates the locked row by primary key.
        if device_attempt.is_some() || dispatch_rejected {
            let states = if dispatch_rejected {
                "'PENDING', 'RUNNING'"
            } else {
                "'RUNNING'"
            };
            statement.push_str(&format!(" AND {subtask_table}.status IN ({states})"));
        }
        let outcome = mysql.execute(statement, ()).await?;
        return Ok((outcome.rows_affected != 0).then_some(SubtaskWrite {
            row,
            result: stored,
            guidance,
            metrics_message,
        }));
    }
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
    Ok(Some(SubtaskWrite {
        row,
        result: stored,
        guidance,
        metrics_message,
    }))
}

fn executor_field(row: &MysqlRow, column: &str) -> Option<Option<String>> {
    let index = super::subtask_column_index(column)?;
    row.get_at::<Option<String>>(index).ok()
}

// SQL NULL and the empty string both mean an unassigned executor.
// Preserve the outer Option so a decoding failure can never authorize a write.
fn same_executor(actual: Option<Option<String>>, expected: &str) -> bool {
    actual.is_some_and(|value| value.as_deref().unwrap_or_default() == expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stalled_sweep_accepts_only_an_unchanged_executor() {
        assert!(same_executor(Some(None), ""));
        assert!(same_executor(Some(Some(String::new())), ""));
        assert!(!same_executor(None, ""));
        assert!(!same_executor(Some(Some("new-pod".into())), ""));
        assert!(!same_executor(Some(None), "device-id"));
        assert!(same_executor(Some(Some("device-id".into())), "device-id"));
    }

    #[test]
    fn an_absent_result_leaves_the_stored_value_untouched() {
        // `if result is not None` (`db.py:136`): a FAILED completion without a
        // payload writes no `result` column.
        assert_eq!(
            stored_result(
                None,
                Some(json!({"value": "existing"})),
                false,
                SUBTASK_RESULT_MAX_BYTES
            ),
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
            stored_result(Some(&input), None, true, SUBTASK_RESULT_MAX_BYTES)
                .map(|(result, _)| result),
            Some(json!({"value": "partial answer", "error_type": "EXECUTOR_DISPATCH_FAILED"})),
        );
    }

    #[test]
    fn oversized_result_preserves_metadata_when_untrusted_fields_are_shed() {
        let existing = json!({
            "silent_exit": true,
            "silent_exit_reason": "max_steps",
            "_chat_metrics": {"shell": "Chat"},
        });
        let input = json!({
            "value": "answer",
            "sources": ["x".repeat(SUBTASK_RESULT_MAX_BYTES)],
            "_chat_metrics": {"shell": "caller supplied"},
        });
        let (result, _) = stored_result(
            Some(&input),
            Some(existing),
            false,
            SUBTASK_RESULT_MAX_BYTES,
        )
        .expect("result");
        assert!(python_dumps(&result).len() <= SUBTASK_RESULT_MAX_BYTES);
        assert_eq!(
            result,
            json!({
                "value": "answer",
                "silent_exit": true,
                "silent_exit_reason": "max_steps",
                "_chat_metrics": {"shell": "Chat"},
            }),
        );
    }

    #[test]
    fn metadata_reservation_counts_escaped_fields_against_the_combined_cap() {
        let payload = json!({"value": "内容\n".repeat(100)});
        let metadata = json!({"silent_exit": true, "silent_exit_reason": "段落\n结束"});
        let max_bytes = 200;
        let (result, capped) = cap_with_running_metadata(
            payload.as_object().unwrap().clone(),
            metadata.as_object().unwrap().clone(),
            max_bytes,
        );
        assert!(capped);
        assert!(python_dumps(&result).len() <= max_bytes);
        assert_eq!(result["silent_exit"], metadata["silent_exit"]);
        assert_eq!(result["silent_exit_reason"], metadata["silent_exit_reason"]);
        assert!(result["value"].as_str().unwrap().contains("truncated"));
    }

    #[test]
    fn capped_result_keeps_removed_guidance_separate() {
        use crate::delivery_snapshot::Guidance;

        let first = json!({"type": "guidance", "id": "first", "content": "ask".repeat(100)});
        let last = json!({"type": "guidance", "id": "last"});
        let input = json!({
            "value": "answer",
            "blocks": [first, {"type": "text", "content": "answer"}, last],
        });
        let (stored, capped) = stored_result(Some(&input), None, false, 128).unwrap();
        assert!(capped);
        assert!(python_dumps(&stored).len() <= 128);
        assert_eq!(
            stored["blocks"],
            json!([{"type": "text", "content": "answer"}])
        );
        let guidance = Guidance::removed(Some(&input), Some(&stored)).unwrap();
        assert_eq!(guidance.blocks, [first, last]);
    }

    #[test]
    fn a_present_result_still_merges_and_sanitizes() {
        let existing = json!({"silent_exit": true, "silent_exit_reason": "max_steps", "_chat_metrics": {"shell": "Chat"}});
        let input = json!({"value": "ok", "_chat_metrics": "caller supplied", "thinking": [{"title": "step", "input": "in", "output": "out"}]});
        let (result, _) = stored_result(
            Some(&input),
            Some(existing),
            false,
            SUBTASK_RESULT_MAX_BYTES,
        )
        .expect("result");
        assert_eq!(result["value"], json!("ok"));
        assert_eq!(result["silent_exit"], json!(true));
        assert_eq!(result["silent_exit_reason"], json!("max_steps"));
        assert_eq!(result["_chat_metrics"], json!({"shell": "Chat"}));
        assert_eq!(result["thinking"], json!([{"title": "step"}]));
    }
}
