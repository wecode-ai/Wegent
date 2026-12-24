// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bounded internal history reads: sort ids, then load only selected payloads.

use crate::task_store_edit::{MessageEditOwnership, MessageEditTables, TaskTablePlan};
use brz_mysql::{MysqlResult, MysqlRow};

/// The task was loaded by id. History selects its own table again, this
/// time with the known owner. Only an owner-checked copy may omit the
/// statement's owner subquery. A missing copy uses the guarded base table.
pub async fn legacy_history_tables(
    mysql: &brz_mysql::MysqlService,
    plan: TaskTablePlan,
) -> MysqlResult<Option<MessageEditTables>> {
    for check in plan.checks {
        let found: Option<(i64,)> = mysql.fetch_optional(check.sql, ()).await?;
        if found != Some((check.expected,)) {
            return Ok(check.fallback.map(|(tasks, subtasks)| MessageEditTables {
                tasks,
                subtasks,
                ownership: MessageEditOwnership::StatementFilter,
            }));
        }
    }
    Ok(Some(MessageEditTables {
        tasks: plan.tables.0,
        subtasks: plan.tables.1,
        ownership: MessageEditOwnership::OwnershipProbe,
    }))
}

#[derive(Debug, Clone, Copy)]
pub struct SubtaskHistoryWindow {
    pub limit: i64,
    pub before_message_id: Option<i64>,
    pub summary_checkpoint_only: bool,
    pub selection: HistorySelection,
}

#[derive(Debug, Clone, Copy)]
pub enum HistorySelection {
    Ready,
    All,
    Cache,
    /// Completed user/assistant turns used by memory context, independent of chat retention.
    Memory,
}

#[derive(Debug, Clone)]
pub struct HistoryCandidate {
    pub id: i64,
    pub message_id: Option<i64>,
    pub created_at: Option<chrono::NaiveDateTime>,
}

impl HistoryCandidate {
    pub fn key(&self) -> (Option<i64>, Option<chrono::NaiveDateTime>, i64) {
        (self.message_id, self.created_at, self.id)
    }
}

pub fn history_ids_statement(table: &str, window: SubtaskHistoryWindow) -> String {
    let statement = history_id_filter(table, window);
    // Materialize only ordering keys before sorting: MySQL can otherwise carry
    // unprojected JSON eligibility payloads into its filesort. NO_MERGE keeps
    // those payloads out while retaining the DB-side candidate bound.
    let candidates = statement.replacen(
        "SELECT id FROM",
        "SELECT id, message_id, created_at FROM",
        1,
    );
    format!(
        "SELECT /*+ NO_MERGE(history_candidates) */ id FROM ({candidates}) \
         AS history_candidates ORDER BY message_id DESC, created_at DESC, id DESC LIMIT ?"
    )
}

fn history_id_filter(table: &str, window: SubtaskHistoryWindow) -> String {
    let mut statement = format!("SELECT id FROM {table} WHERE task_id = ?");
    match window.selection {
        HistorySelection::Ready => {
            statement.push_str(" AND status IN ('COMPLETED', 'CANCELLED', 'FAILED')");
        }
        HistorySelection::All => {}
        HistorySelection::Memory => {
            statement.push_str(" AND status IN ('COMPLETED') AND `role` IN ('USER', 'ASSISTANT')")
        }
        HistorySelection::Cache => {
            statement.push_str(
                " AND status = 'COMPLETED' AND \
                 ((role = 'USER' AND OCTET_LENGTH(prompt) > 0) OR \
                 (role = 'ASSISTANT' AND JSON_TYPE(JSON_EXTRACT(result, '$.value')) = 'STRING' \
                 AND OCTET_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(result, '$.value'))) > 0))",
            );
        }
    }
    if window.before_message_id.is_some() {
        statement.push_str(" AND message_id < ?");
    }
    if window.summary_checkpoint_only {
        statement.push_str(&summary_checkpoint_predicate(table));
    }
    statement
}

/// Keep narrow candidate reads and selected payload reads on the caller's route.
pub async fn history_candidates_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    tables: crate::task_store_tables::TableTemplates,
    task_id: i64,
    owner_user_id: Option<i64>,
    window: SubtaskHistoryWindow,
    route: crate::request_sql::RouteKey,
) -> MysqlResult<Vec<HistoryCandidate>> {
    if window.limit <= 0 {
        return Ok(Vec::new());
    }
    use crate::task_store_statements::StatementArg;
    // Cursor reads can seek into the task's message index without
    // materializing all earlier candidates.
    let mut statement = if matches!(window.selection, HistorySelection::Cache)
        && window.before_message_id.is_some()
        && !window.summary_checkpoint_only
    {
        let mut indexed = history_id_filter(tables.subtasks, window).replacen(
            "SELECT id FROM",
            "SELECT id, message_id, created_at FROM",
            1,
        );
        indexed.push_str(" ORDER BY message_id DESC, created_at DESC, id DESC LIMIT ?");
        indexed
    } else if matches!(window.selection, HistorySelection::Memory)
        && owner_user_id.is_none()
        && window.before_message_id.is_none()
        && !window.summary_checkpoint_only
    {
        memory_candidate_statement(tables.subtasks)
    } else {
        history_ids_statement(tables.subtasks, window).replacen(
            "*/ id FROM",
            "*/ id, message_id, created_at FROM",
            1,
        )
    };
    let mut args = vec![StatementArg::Int(task_id)];
    if let Some(owner_user_id) = owner_user_id {
        statement = statement.replacen(
            "WHERE task_id = ?",
            &format!(
                "WHERE task_id = ? AND task_id IN \
                 (SELECT id FROM {} WHERE id = ? AND user_id = ?)",
                tables.tasks
            ),
            1,
        );
        args.extend([StatementArg::Int(task_id), StatementArg::Int(owner_user_id)]);
    }
    if let Some(before) = window.before_message_id {
        args.push(StatementArg::Int(before));
    }
    args.push(StatementArg::Int(window.limit));
    let mut candidates = sql
        .fetch_all_rows(route, &statement, args)
        .await?
        .into_iter()
        .map(|row| {
            Ok(HistoryCandidate {
                id: row.get_at(0)?,
                message_id: row.get_at(1)?,
                created_at: row.get_at(2)?,
            })
        })
        .collect::<MysqlResult<Vec<_>>>()?;
    candidates.sort_by_key(|row| std::cmp::Reverse(row.key()));
    candidates.dedup_by_key(|row| row.id);
    Ok(candidates)
}

fn memory_candidate_statement(table: &str) -> String {
    format!(
        "SELECT {table}.id AS {table}_id, {table}.message_id AS {table}_message_id, \
         {table}.created_at AS {table}_created_at FROM {table} \
         WHERE {table}.task_id = ? AND {table}.status IN ('COMPLETED') \
         AND {table}.`role` IN ('USER', 'ASSISTANT') \
         ORDER BY {table}.message_id DESC, {table}.created_at DESC, {table}.id DESC LIMIT ?"
    )
}

pub async fn history_payloads_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    tables: crate::task_store_tables::TableTemplates,
    task_id: i64,
    owner_user_id: Option<i64>,
    ids: &[i64],
    route: crate::request_sql::RouteKey,
) -> MysqlResult<Vec<MysqlRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    use crate::task_store_statements::StatementArg;
    let mut statement = format!(
        "{} AND {}.task_id = ?",
        crate::task_store_statements::subtasks_by_ids_statement(tables.subtasks, ids.len()),
        tables.subtasks
    );
    let mut args: Vec<_> = ids.iter().copied().map(StatementArg::Int).collect();
    args.push(StatementArg::Int(task_id));
    if let Some(owner_user_id) = owner_user_id {
        statement.push_str(&format!(
            " AND {}.task_id IN (SELECT id FROM {} WHERE id = ? AND user_id = ?)",
            tables.subtasks, tables.tasks
        ));
        args.extend([StatementArg::Int(task_id), StatementArg::Int(owner_user_id)]);
    }
    let rows = sql.fetch_all_rows(route, &statement, args).await?;
    let mut by_id: std::collections::HashMap<_, _> = rows
        .into_iter()
        .map(|row| Ok((row.get_required::<i64>("id")?, row)))
        .collect::<MysqlResult<_>>()?;
    Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
}

fn summary_checkpoint_predicate(table: &str) -> String {
    // A scalar lookup keeps JSON_TABLE out of MySQL's semijoin rewrite:
    // that rewrite can sort full payloads or lose correlated summary markers.
    let result = format!("{table}.result");
    let message =
        format!("JSON_EXTRACT({result}, CONCAT('$.messages_chain[', marker_index - 1, ']'))");
    let kwargs = format!(
        "JSON_EXTRACT({result}, CONCAT('$.messages_chain[', marker_index - 1, \
         '].additional_kwargs'))"
    );
    let marker = format!(
        "JSON_EXTRACT({result}, CONCAT('$.messages_chain[', marker_index - 1, \
         '].additional_kwargs.summary_compacted'))"
    );
    format!(
        " AND role = 'ASSISTANT' AND status = 'COMPLETED' \
         AND (SELECT 1 FROM JSON_TABLE(\
         CASE WHEN JSON_TYPE({result}) = 'OBJECT' \
         AND JSON_TYPE(JSON_EXTRACT({result}, '$.messages_chain')) = 'ARRAY' \
         THEN {result} ELSE JSON_OBJECT('messages_chain', JSON_ARRAY()) END, \
         '$.messages_chain[*]' COLUMNS(marker_index FOR ORDINALITY)) AS checkpoint_markers \
         WHERE JSON_TYPE({message}) = 'OBJECT' AND JSON_TYPE({kwargs}) = 'OBJECT' \
         AND JSON_TYPE({marker}) = 'BOOLEAN' \
         AND JSON_UNQUOTE({marker}) = 'true' LIMIT 1) = 1"
    )
}

/// The history detail endpoint checks the task owner before reading the turn.
/// Resolve legacy task migrations through the store, as for the summary list.
pub async fn history_task_owner(
    mysql: &brz_mysql::MysqlService,
    store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Option<i64>> {
    let tables = store.message_edit_tables(task_id).await?;
    let query = crate::task_store_statements::task_by_id_labeled_refresh_statement(&tables.tasks);
    let sql = format!(
        "{} \n LIMIT 1",
        query.replacen('?', &task_id.to_string(), 1)
    );
    let row: Option<MysqlRow> = mysql.fetch_optional(sql, ()).await?;
    row.as_ref()
        .map(|row| crate::task_store_edit::edit_task_column(row, "user_id"))
        .transpose()
}

/// The ordinary store checks task ownership in the same statement as the read.
pub async fn base_history_subtask(
    mysql: &brz_mysql::MysqlService,
    subtask_id: i64,
    owner: i64,
) -> MysqlResult<Option<MysqlRow>> {
    use crate::task_store_statements::subtask_projection;
    let columns = subtask_projection("subtasks");
    mysql.fetch_optional(
        format!(
            "SELECT {columns} FROM subtasks WHERE subtasks.id = {subtask_id} \
             AND subtasks.task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = {owner}) LIMIT 1"
        ),
        (),
    ).await
}

/// Load associations only after the store has checked the subtask's owner.
pub async fn owned_history_subtask(
    mysql: &brz_mysql::MysqlService,
    store: &dyn crate::task_store::TaskStore,
    subtask_id: i64,
    owner: i64,
) -> MysqlResult<Option<MysqlRow>> {
    store.history_subtask(mysql, subtask_id, owner).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_history_checks_owner_and_copy_before_dropping_owner_filter() {
        use crate::task_store_edit::TableCheck;
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
        for (owner, migrated) in [(8, false), (7, false), (7, true)] {
            let fixture = MysqlRows::start_results(move |sql| {
                let (row, exists) = if sql.contains("user_id") {
                    (vec![("user_id", Value::I64(owner))], true)
                } else {
                    (vec![("id", Value::I64(42))], migrated)
                };
                (row.clone(), if exists { vec![row] } else { vec![] })
            })
            .await;
            let plan = TaskTablePlan {
                tables: ("tasks_0007".into(), "subtasks_0007".into()),
                checks: vec![
                    TableCheck {
                        sql: "SELECT user_id FROM tasks WHERE id = 42 AND user_id = 7".into(),
                        expected: 7,
                        fallback: None,
                    },
                    TableCheck {
                        sql: "SELECT id FROM tasks_0007 WHERE id = 42".into(),
                        expected: 42,
                        fallback: Some(("tasks".into(), "subtasks".into())),
                    },
                ],
            };
            let tables = legacy_history_tables(&fixture.mysql, plan).await.unwrap();
            if owner != 7 {
                assert!(tables.is_none());
                assert_eq!(fixture.queries().len(), 1);
                continue;
            }
            let tables = tables.unwrap();
            assert_eq!(fixture.queries().len(), 2);
            assert_eq!(
                tables.subtasks,
                if migrated {
                    "subtasks_0007"
                } else {
                    "subtasks"
                }
            );
            assert_eq!(
                matches!(tables.ownership, MessageEditOwnership::OwnershipProbe),
                migrated
            );
        }
    }

    #[test]
    fn history_window_filters_before_sorting_ids_and_bounds_the_query() {
        let mut queries = Vec::new();
        for checkpoint_only in [false, true] {
            let window = SubtaskHistoryWindow {
                limit: 20,
                before_message_id: Some(30),
                summary_checkpoint_only: checkpoint_only,
                selection: HistorySelection::Ready,
            };
            queries.push(history_ids_statement("subtasks_0001", window));
        }
        for query in &queries {
            assert!(query.contains("SELECT id, message_id, created_at FROM subtasks_0001"));
            assert!(query.contains("AND message_id < ?"));
            assert!(query.starts_with("SELECT /*+ NO_MERGE(history_candidates) */ id FROM ("));
            assert!(query.ends_with("ORDER BY message_id DESC, created_at DESC, id DESC LIMIT ?"));
            assert!(!query.split("FROM").next().unwrap().contains("result"));
        }
        assert!(queries[1].contains("JSON_TYPE"));
        assert!(queries[1].contains("= 'BOOLEAN'"));
        assert!(queries[1].contains("'true' LIMIT 1) = 1"));
        assert!(!queries[1].contains("EXISTS"));
    }

    #[test]
    fn memory_uses_completed_dialog_turns_in_descending_order() {
        let sql = memory_candidate_statement("subtasks_0042");
        assert!(sql.starts_with("SELECT subtasks_0042.id AS subtasks_0042_id, "));
        assert!(sql.contains("status IN ('COMPLETED')"));
        assert!(sql.contains("`role` IN ('USER', 'ASSISTANT')"));
        assert!(sql.ends_with("ORDER BY subtasks_0042.message_id DESC, subtasks_0042.created_at DESC, subtasks_0042.id DESC LIMIT ?"));
    }

    #[test]
    fn preparation_and_cache_keep_their_distinct_eligibility_filters() {
        let window = SubtaskHistoryWindow {
            limit: 20,
            before_message_id: Some(30),
            summary_checkpoint_only: false,
            selection: HistorySelection::All,
        };
        let all = history_ids_statement("subtasks", window);
        assert!(!all.contains("status"));
        let cache = history_ids_statement(
            "subtasks",
            SubtaskHistoryWindow {
                selection: HistorySelection::Cache,
                ..window
            },
        );
        assert!(cache.contains("status = 'COMPLETED'"));
        assert!(cache.contains("role = 'USER' AND OCTET_LENGTH(prompt) > 0"));
        assert!(cache.contains("JSON_TYPE(JSON_EXTRACT(result, '$.value')) = 'STRING'"));
        assert!(cache.contains("OCTET_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(result, '$.value'))) > 0"));
        assert!(cache.contains("NO_MERGE(history_candidates)"));
        assert!(cache.ends_with("ORDER BY message_id DESC, created_at DESC, id DESC LIMIT ?"));
    }
}
