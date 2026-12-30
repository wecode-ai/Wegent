// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Statements for the task cancel flow (`task_kinds_service.cancel_task`).
//!
//! `_cancel_chat_shell_task` locks the owner's task row, then either finalizes
//! the stuck cancellation (every PENDING/RUNNING assistant subtask plus the
//! task CRD in one transaction) or cancels the running assistant subtask and
//! rewrites the task CRD in that same transaction. These builders stay beside
//! the store so the physical table choice (`subtasks_0078` on a sharded
//! deployment) remains one decision.

use crate::sql_support::quote_sql_literal;
use crate::task_store_statements::{
    SUBTASK_COLUMNS, active_task_projection_statement, regular_active_task_statement,
};
use crate::task_store_statements::{subtask_projection, task_projection};

/// `subtask_store.get_running_assistant_for_user`: the caller's running
/// assistant subtask of `task_id`, read from `table`.
///
/// The source query has no `ORDER BY`; `first()` therefore keeps the row
/// order the database returns, which this statement preserves by ending in a
/// bare `LIMIT 1`.
pub fn running_assistant_for_user_statement(table: &str) -> String {
    format!(
        "SELECT {SUBTASK_COLUMNS} \nFROM `{table}` \n\
         WHERE task_id = ? AND user_id = ? AND `role` = 'ASSISTANT' \
         AND status = 'RUNNING' \n LIMIT 1"
    )
}

/// `subtask_store.update_fields` for `_cancel_chat_shell_task`: the columns
/// SQLAlchemy flushes for `status=CANCELLED, progress=100, completed_at=now,
/// error_message=""`.
///
/// The ORM only emits dirty columns, so `reset_error_message` includes
/// `error_message` exactly when the stored value differs from the empty string
/// the caller writes. The `SET` order follows the source model's mapped-column
/// order (`error_message` precedes `updated_at`).
pub fn update_subtask_cancelled_statement(table: &str, reset_error_message: bool) -> String {
    let error_message = if reset_error_message {
        "error_message=?, "
    } else {
        ""
    };
    format!(
        "UPDATE {table} SET status=?, progress=?, {error_message}updated_at=?, \
         completed_at=? WHERE {table}.id = ?"
    )
}

/// The active-task probe and the post-lock regular read both use the full
/// labeled projection on the physical table chosen for this cancellation.
pub fn active_task_for_cancel_statement(table: &str, task_id: i64) -> String {
    active_task_projection_statement(table).replacen('?', &task_id.to_string(), 1)
}

pub fn regular_task_for_cancel_statement(table: &str, task_id: i64) -> String {
    regular_active_task_statement(table).replacen('?', &task_id.to_string(), 1)
}

/// `task_store.get_by_id_for_update(task_id, owner_user_id)`: the full task
/// projection of the caller's row under a row lock. The cancel path passes
/// the owner, so the source renders `id = ? AND user_id = ? FOR UPDATE`
/// without `LIMIT` (`one_or_none` relies on the primary key).
pub fn task_for_update_owned_statement(table: &str, task_id: i64, user_id: i64) -> String {
    format!(
        "SELECT {projection} \nFROM {table} \n\
         WHERE {table}.id = {task_id} AND {table}.user_id = {user_id} FOR UPDATE",
        projection = task_projection(table)
    )
}

/// `subtask_store.list_by_task_statuses(statuses=[PENDING, RUNNING])`: the
/// full labeled subtask projection of the task's non-final rows. The source
/// filters the assistant role in Python, so the statement has no role
/// predicate.
pub fn subtasks_by_task_statuses_statement(table: &str, task_id: i64) -> String {
    format!(
        "SELECT {projection} \nFROM {table} \n\
         WHERE {table}.task_id = {task_id} AND {table}.status IN ('PENDING', 'RUNNING')",
        projection = subtask_projection(table)
    )
}

/// `update_subtask_on_cancel`'s `update_fields`: the columns SQLAlchemy
/// flushes for `status=CANCELLED, progress=100, completed_at=now,
/// updated_at=now, result={"value": ""}`. The `SET` order follows the source
/// model's mapped-column order.
pub fn update_subtask_on_cancel_statement(
    table: &str,
    id: i64,
    result: &str,
    updated_at: &str,
    completed_at: &str,
) -> String {
    format!(
        "UPDATE {table} SET status='CANCELLED', progress=100, result={}, updated_at={}, \
         completed_at={} WHERE {table}.id = {id}",
        json_literal(result),
        quote_sql_literal(updated_at),
        quote_sql_literal(completed_at)
    )
}

/// Use the table already locked by the caller. A second shard lookup here
/// could observe a different migration state in the middle of a flush.
pub fn update_task_on_cancel_statement(
    table: &str,
    id: i64,
    payload: &str,
    updated_at: &str,
) -> String {
    format!(
        "UPDATE {table} SET json={}, updated_at={} WHERE {table}.id = {id}",
        json_literal(payload),
        quote_sql_literal(updated_at)
    )
}

fn json_literal(value: &str) -> String {
    quote_sql_literal(value).replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_lock_reads_the_owner_row_without_limit() {
        let sql = task_for_update_owned_statement("tasks_0064", 42, 9);
        assert!(sql.starts_with("SELECT tasks_0064.id AS tasks_0064_id, "));
        assert!(sql.ends_with("WHERE tasks_0064.id = 42 AND tasks_0064.user_id = 9 FOR UPDATE"));
        assert!(!sql.contains("LIMIT"));
    }

    #[test]
    fn finalize_lists_pending_and_running_subtasks_without_a_role_filter() {
        let sql = subtasks_by_task_statuses_statement("subtasks_0064", 42);
        assert!(sql.starts_with("SELECT subtasks_0064.id AS subtasks_0064_id, "));
        assert!(sql.contains("subtasks_0064.`role` AS subtasks_0064_role"));
        assert!(sql.ends_with(
            "WHERE subtasks_0064.task_id = 42 AND subtasks_0064.status IN ('PENDING', 'RUNNING')"
        ));
        assert!(!sql.contains("role ="));
    }

    #[test]
    fn on_cancel_update_keeps_the_model_column_order_and_writes_result() {
        assert_eq!(
            update_subtask_on_cancel_statement(
                "subtasks_0064",
                8,
                r#"{"value": ""}"#,
                "updated",
                "completed"
            ),
            r#"UPDATE subtasks_0064 SET status='CANCELLED', progress=100, result='{\"value\": \"\"}', updated_at='updated', completed_at='completed' WHERE subtasks_0064.id = 8"#
        );
        assert_eq!(
            update_task_on_cancel_statement(
                "tasks_0064",
                42,
                r#"{"prompt": "what's this?"}"#,
                "updated"
            ),
            r#"UPDATE tasks_0064 SET json='{\"prompt\": \"what\'s this?\"}', updated_at='updated' WHERE tasks_0064.id = 42"#
        );
    }
}
