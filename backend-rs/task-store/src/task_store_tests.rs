// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// The store stays usable behind `Arc<dyn TaskStore>` for any handle.
#[test]
fn the_store_is_send_and_sync_for_any_handle() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<DefaultTaskStore<brz_mysql::MysqlService>>();
    assert_send_sync::<MysqlRow>();
}

/// The single-table store's access read resolves no other table, so it
/// issues the same active-task statement as `get_active_task`.
#[tokio::test]
async fn the_single_table_store_reads_the_same_statement_for_both_active_reads() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let store = DefaultTaskStore::new(mysql.clone());
    assert!(store.get_active_task(7).await.unwrap().is_none());
    assert!(store.get_accessible_task(7).await.unwrap().is_none());
    let queries: Vec<String> = mysql.queries().into_iter().map(|query| query.sql).collect();
    assert_eq!(queries.len(), 2, "{queries:?}");
    assert_eq!(queries[0], queries[1]);
    assert!(queries[0].contains("FROM `tasks`"), "{queries:?}");
}

/// The recorded `get_runtime_state` rendering reads `status.updatedAt`
/// through the cached `TaskResource.json["status"]` parent, so the second
/// `CASE` repeats `$."status"` as its inner path in both the subject and the
/// `JSON_UNQUOTE` branch. Extracting the top-level `updatedAt` instead
/// returns SQL NULL for the status timestamp and silently falls back to the
/// task row's second-precision `updated_at`.
#[test]
fn runtime_state_statement_reads_the_status_timestamp_through_the_status_object() {
    let sql = runtime_state_statement(TASKS_TABLE);
    assert_eq!(
        sql.matches(r#"JSON_EXTRACT(`tasks`.json, '$."status"'), '$."updatedAt"'"#)
            .count(),
        2,
        "{sql}"
    );
    assert!(!sql.contains(r#"`tasks`.json, '$."updatedAt"'"#), "{sql}");
}

/// `get_active_project_task` predicates in the recorded order (id, project_id,
/// kind, is_active, user_id, then the optional origin) and reads the 12-column
/// task projection.
#[test]
fn active_project_task_statement_matches_the_recorded_predicate_order() {
    let with_origin = active_project_task_statement("tasks", true);
    let without_origin = active_project_task_statement("tasks", false);

    let expected = "SELECT id, user_id, kind, name, namespace, json, is_active, created_at, \
                    updated_at, project_id, client_origin, is_group_chat \nFROM tasks \n\
                    WHERE id = ? AND project_id = ? AND kind = 'Task' AND is_active = 1 \
                    AND user_id = ?";
    assert!(with_origin.starts_with(expected), "{with_origin}");
    assert!(
        with_origin.ends_with(" AND client_origin = ? \n LIMIT 1"),
        "{with_origin}"
    );
    assert!(
        without_origin.ends_with(" AND user_id = ? \n LIMIT 1"),
        "{without_origin}"
    );
    assert!(
        !without_origin.contains("client_origin = ?"),
        "{without_origin}"
    );
    // The id, project, and owner predicates bind before the origin.
    assert!(
        with_origin.contains("WHERE id = ? AND project_id = ?"),
        "{with_origin}"
    );
}

/// The internal workspace-archive endpoints' `_get_active_task` calls
/// `get_task_by_states(states=TaskResource.is_active_query())`, i.e. the active
/// *and* subscription states, with no owner filter. A single-state list
/// silently hides subscription tasks (`is_active = 2`) as a 404.
#[test]
fn ownerless_active_task_statement_covers_both_active_states() {
    let sql = active_task_no_owner_statement(TASKS_TABLE);
    assert!(sql.contains("is_active IN (1, 2)"), "{sql}");
    assert!(sql.ends_with("LIMIT 1"), "{sql}");
    assert!(!sql.contains("user_id = ?"), "{sql}");
    assert!(!sql.contains("client_origin = ?"), "{sql}");
}

/// The update clears the project link and rewrites the JSON, ordered the way
/// SQLAlchemy flushes the dirty columns (the mapper's column order:
/// `json`, `updated_at`, `project_id`).
#[test]
fn task_project_update_statement_clears_the_project_and_rewrites_json() {
    let sql = task_project_update_statement("tasks");
    assert!(sql.starts_with("UPDATE tasks"), "{sql}");
    assert!(
        sql.contains("SET json = ?, updated_at = ?, project_id = ?"),
        "{sql}"
    );
    assert!(sql.ends_with("WHERE tasks.id = ?"), "{sql}");
}

/// `db.refresh(task)`: the by-primary-key re-read after the project-link
/// write, with no kind/state filter and no `LIMIT`.
#[test]
fn task_by_id_refresh_statement_reads_by_primary_key_without_a_limit() {
    let sql = task_by_id_refresh_statement("tasks");
    assert!(
        sql.starts_with("SELECT tasks.id, tasks.user_id, tasks.kind, tasks.name"),
        "{sql}"
    );
    assert!(sql.contains("FROM tasks"), "{sql}");
    assert!(sql.ends_with("WHERE tasks.id = ?"), "{sql}");
    assert!(!sql.to_uppercase().contains("LIMIT"), "{sql}");
}

/// `subtask_store.get_latest_assistant_for_user_by_statuses`: the status list
/// is inlined in the caller's order, the row is ordered newest-first, and the
/// statement keeps the owner and assistant-role filters.
#[test]
fn latest_assistant_for_user_by_statuses_statement_inlines_the_statuses() {
    let sql = latest_assistant_for_user_by_statuses_statement("subtasks", &["PENDING", "RUNNING"]);
    assert!(
        sql.contains("WHERE task_id = ? AND user_id = ? AND `role` = 'ASSISTANT'"),
        "{sql}"
    );
    assert!(sql.contains("status IN ('PENDING', 'RUNNING')"), "{sql}");
    assert!(sql.contains("ORDER BY id DESC"), "{sql}");
    assert!(sql.trim_end().ends_with("LIMIT 1"), "{sql}");
}

/// `subtask_store.update_fields` for the cancel flow: the `SET` column order
/// follows the source model, and the row is targeted by primary key.
#[test]
fn update_subtask_completed_statement_keeps_the_source_column_order() {
    let sql = update_subtask_completed_statement("subtasks");
    assert!(
        sql.starts_with(
            "UPDATE subtasks SET status=?, progress=?, result=?, updated_at=?, completed_at=?"
        ),
        "{sql}"
    );
    assert!(sql.contains("WHERE subtasks.id = ?"), "{sql}");
}

/// `db.refresh(subtask)`: the by-primary-key re-read of the whole projection,
/// with no `LIMIT`.
#[test]
fn subtask_by_id_refresh_statement_reads_by_primary_key_without_a_limit() {
    let sql = subtask_by_id_refresh_statement("subtasks");
    assert!(sql.starts_with("SELECT id, user_id, task_id"), "{sql}");
    assert!(sql.contains("FROM `subtasks`"), "{sql}");
    assert!(sql.ends_with("WHERE subtasks.id = ?"), "{sql}");
    assert!(!sql.to_uppercase().contains("LIMIT"), "{sql}");
}

/// The single-table store's project-task read binds the id, project, and owner
/// before the origin, and only adds the origin predicate when one is selected.
#[tokio::test]
async fn the_public_store_reads_the_project_task_from_the_base_table() {
    use crate::sql_test_support::KindQueryCapture;

    for origin in [None, Some("frontend")] {
        let mysql = KindQueryCapture::default();
        let row = DefaultTaskStore::new(mysql.clone())
            .get_active_project_task(21577915845249, 2180, 157, origin)
            .await
            .unwrap();
        assert!(row.is_none());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 3 + usize::from(origin.is_some()));
        assert_eq!(queries[0].first_integer, Some(21577915845249));
        assert!(queries[0].sql.starts_with("SELECT id, user_id, kind"));
        assert!(queries[0].sql.contains("FROM tasks"));
        assert!(queries[0].sql.contains("WHERE id = ? AND project_id = ?"));
        assert!(
            queries[0]
                .sql
                .contains("AND kind = 'Task' AND is_active = 1")
        );
        assert_eq!(
            queries[0].sql.contains("AND client_origin = ?"),
            origin.is_some()
        );
        assert!(queries[0].sql.ends_with("LIMIT 1"));
    }
}

/// The single-table store's project-link update issues the UPDATE and the
/// source's `COMMIT`, binding the JSON, timestamp, project, then the id.
#[tokio::test]
async fn the_public_store_updates_the_project_task_and_commits() {
    use crate::sql_test_support::KindQueryCapture;

    let mysql = KindQueryCapture::writing();
    let store = DefaultTaskStore::new(mysql.clone());
    let updated_at =
        chrono::NaiveDateTime::parse_from_str("2026-10-07 15:09:33", "%Y-%m-%d %H:%M:%S").unwrap();
    store
        .set_task_project_and_json(
            21577915845249,
            0,
            157,
            "{\"metadata\": {\"labels\": {}}}",
            updated_at,
        )
        .await
        .unwrap();

    assert!(
        mysql.queries().is_empty(),
        "the read path was not exercised"
    );
    let writes = mysql.writes();
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert_eq!(
        writes[0].sql,
        "UPDATE tasks SET json = ?, updated_at = ?, project_id = ? WHERE tasks.id = ?"
    );
    assert_eq!(writes[0].args, 4);
    assert_eq!(writes[1].sql, "COMMIT");
}

/// The delete/update path's single-table statements: the active-or-archived
/// and owned-active reads, the unfiltered subtask listing, the subtask delete
/// sequence, and the two task json writes.
#[tokio::test]
async fn mutation_statements_match_the_recorded_single_table_shapes() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let store = DefaultTaskStore::new(mysql.clone());

    assert!(
        store
            .get_active_or_archived_task(7, Some("frontend"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .get_active_task_for_origin(7, None)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .get_owned_active_task(7, 157, Some("frontend"))
            .await
            .unwrap()
            .is_none()
    );
    let _ = store
        .list_subtasks_by_task_unfiltered(7, Some(157))
        .await
        .unwrap();
    let _ = store
        .mark_task_subtasks_deleted(7, 157, "2026-10-07 00:00:00.000000")
        .await
        .unwrap();
    let _ = store
        .soft_delete_task(7, 157, "{}", "2026-10-07 00:00:00.000000")
        .await
        .unwrap();
    let _ = store
        .update_task_json(7, 157, "{}", "2026-10-07 00:00:00.000000")
        .await
        .unwrap();

    let reads: Vec<String> = mysql.queries().into_iter().map(|query| query.sql).collect();
    let writes: Vec<String> = mysql.writes().into_iter().map(|query| query.sql).collect();

    assert!(
        reads[0].contains("is_active IN (1, 3)") && reads[0].contains("client_origin = ?"),
        "{reads:?}"
    );
    assert!(reads[1].contains("is_active IN (1, 2)"), "{reads:?}");
    assert!(
        reads[2].contains("is_active IN (1)") && reads[2].contains("user_id = ?"),
        "{reads:?}"
    );
    assert!(
        reads[3].contains("task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = ?)"),
        "{reads:?}"
    );
    assert!(
        reads[4].contains("subtasks.`role` = 'ASSISTANT' AND subtasks.status = 'FAILED'"),
        "{reads:?}"
    );
    assert!(reads[5].starts_with("SELECT subtasks.id "), "{reads:?}");
    assert_eq!(reads.len(), 6, "{reads:?}");

    assert!(
        writes[0].contains("UPDATE subtasks SET executor_deleted_at=?, status=?, updated_at=?"),
        "{writes:?}"
    );
    assert!(
        writes[0].contains("task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = ?)"),
        "{writes:?}"
    );
    assert_eq!(
        writes[1],
        "UPDATE tasks SET json=?, is_active=?, updated_at=? WHERE tasks.id = ?"
    );
    assert_eq!(
        writes[2],
        "UPDATE tasks SET json=?, updated_at=? WHERE tasks.id = ?"
    );
}

/// `_cancel_chat_shell_task`: the running-assistant read has no `ORDER BY`
/// and binds the task and user ids, and the terminal write binds
/// status/progress/timestamps; the `error_message` column appears only when
/// the stored value differs from the empty string the source writes.
#[tokio::test]
async fn cancel_flow_statements_match_the_recorded_shapes() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let store = DefaultTaskStore::new(mysql.clone());

    assert!(
        store
            .running_assistant_for_user(292195215235945, 2126)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store
            .update_subtask_cancelled(
                292195215235945,
                292195215235962,
                "2026-10-21 19:48:18.914062",
                "2026-10-21 19:48:18.914024",
                false,
            )
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .update_subtask_cancelled(
                292195215235945,
                292195215235962,
                "2026-10-21 19:48:18.914062",
                "2026-10-21 19:48:18.914024",
                true,
            )
            .await
            .unwrap(),
        0
    );

    let reads: Vec<String> = mysql.queries().into_iter().map(|query| query.sql).collect();
    let writes: Vec<String> = mysql.writes().into_iter().map(|query| query.sql).collect();

    assert_eq!(
        reads[0],
        "SELECT id, user_id, task_id, team_id, title, bot_ids, `role`, executor_namespace, \
         executor_name, executor_deleted_at, prompt, message_id, parent_id, status, progress, \
         result, error_message, created_at, updated_at, completed_at, sender_type, \
         sender_user_id, reply_to_subtask_id FROM `subtasks` WHERE task_id = ? AND \
         user_id = ? AND `role` = 'ASSISTANT' AND status = 'RUNNING' LIMIT 1"
    );
    assert_eq!(
        writes[0],
        "UPDATE subtasks SET status=?, progress=?, updated_at=?, completed_at=? \
         WHERE subtasks.id = ?"
    );
    assert_eq!(
        writes[1],
        "UPDATE subtasks SET status=?, progress=?, error_message=?, updated_at=?, \
         completed_at=? WHERE subtasks.id = ?"
    );
}

/// Records what one `TaskStore` read issues through the request handle.
#[derive(Default)]
struct LineageRecorder {
    calls: std::sync::Mutex<Vec<(crate::request_sql::RouteKey, String, usize)>>,
}

#[tokio::test]
async fn bounded_history_uses_owned_task_route_and_skips_disabled_reads() {
    use crate::task_store_history::{HistorySelection, SubtaskHistoryWindow};
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::default());
    let mut sql = LineageRecorder::default();
    for limit in [0, -1, 20] {
        assert!(
            store
                .list_subtasks_history_window_on(
                    &mut sql,
                    42,
                    7,
                    SubtaskHistoryWindow {
                        limit,
                        before_message_id: Some(30),
                        summary_checkpoint_only: false,
                        selection: HistorySelection::All,
                    },
                )
                .await
                .unwrap()
                .is_empty()
        );
    }
    let calls = sql.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    let (route, statement, count) = &calls[0];
    assert_eq!(*route, crate::request_sql::RouteKey::Task(42));
    assert_eq!(*count, 5);
    assert!(statement.starts_with(
        "SELECT /*+ NO_MERGE(history_candidates) */ id, message_id, created_at FROM ("
    ));
    assert!(statement.contains("SELECT id FROM tasks WHERE id = ? AND user_id = ?"));
    assert!(statement.ends_with("ORDER BY message_id DESC, created_at DESC, id DESC LIMIT ?"));
    assert!(!statement.contains("result"));
}

#[tokio::test]
async fn selected_history_payloads_recheck_owner_and_use_the_same_handle() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::default());
    let mut sql = LineageRecorder::default();
    store
        .load_subtask_history_payloads_on(&mut sql, 42, 7, &[])
        .await
        .unwrap();
    store
        .load_subtask_history_payloads_on(&mut sql, 42, 7, &[101, 102])
        .await
        .unwrap();
    let calls = sql.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    let (route, statement, count) = &calls[0];
    assert_eq!(*route, crate::request_sql::RouteKey::Task(42));
    assert_eq!(*count, 5);
    assert!(statement.contains("WHERE id IN (?, ?) AND subtasks.task_id = ?"));
    assert!(statement.contains("SELECT id FROM tasks WHERE id = ? AND user_id = ?"));
    assert!(!statement.contains("ORDER BY"));
}

#[async_trait::async_trait]
impl crate::request_sql::RequestSql for LineageRecorder {
    async fn execute_statement(
        &mut self,
        route: crate::request_sql::RouteKey,
        sql: &str,
        arguments: crate::request_sql::StatementArgs,
    ) -> MysqlResult<brz_mysql::MysqlExecution> {
        self.calls
            .lock()
            .unwrap()
            .push((route, sql.to_string(), arguments.len()));
        Ok(brz_mysql::MysqlExecution {
            rows_affected: 1,
            last_insert_id: 0,
        })
    }

    async fn fetch_optional_row(
        &mut self,
        route: crate::request_sql::RouteKey,
        sql: &str,
        arguments: crate::request_sql::StatementArgs,
    ) -> MysqlResult<Option<brz_mysql::MysqlRow>> {
        self.calls
            .lock()
            .unwrap()
            .push((route, sql.to_string(), arguments.len()));
        Ok(None)
    }

    async fn fetch_all_rows(
        &mut self,
        route: crate::request_sql::RouteKey,
        sql: &str,
        arguments: crate::request_sql::StatementArgs,
    ) -> MysqlResult<Vec<brz_mysql::MysqlRow>> {
        self.calls
            .lock()
            .unwrap()
            .push((route, sql.to_string(), arguments.len()));
        Ok(Vec::new())
    }
}

/// The `previous_response_id` lookup runs on the request handle, on the task
/// shard, with the active-owned statement and `(task_id, owner_user_id)`.
#[tokio::test]
async fn active_task_owned_on_uses_the_request_handle_and_the_owner_guard() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::writing());
    let mut sql = LineageRecorder::default();
    let row = store
        .get_active_task_owned_on(&mut sql, 893_078_319_907_087, 6498)
        .await
        .expect("read");
    assert!(row.is_none(), "the recorder returns no row");
    let calls = sql.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(
        calls[0].0,
        crate::request_sql::RouteKey::Task(893_078_319_907_087)
    );
    assert_eq!(
        calls[0].1,
        crate::task_store_statements::active_task_owned_labeled_statement(TASKS_TABLE)
    );
    assert_eq!(calls[0].2, 2, "binds (task_id, owner_user_id)");
}

/// The resumed Task's `update_json` runs on the request handle, on the task
/// shard, with the source's `json`/`updated_at`/`id` binding.
#[tokio::test]
async fn update_task_json_on_runs_on_the_request_handle() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::writing());
    let mut sql = LineageRecorder::default();
    let affected = store
        .update_task_json_on(
            &mut sql,
            893_078_319_907_087,
            6498,
            "{\"status\": \"PENDING\"}",
            "2026-10-27 07:00:42.000000",
        )
        .await
        .expect("update");
    assert_eq!(affected, 1, "the recorder reports one affected row");
    let calls = sql.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(
        calls[0].0,
        crate::request_sql::RouteKey::Task(893_078_319_907_087)
    );
    assert_eq!(calls[0].1, update_task_json_statement(TASKS_TABLE));
    assert_eq!(calls[0].2, 3, "binds (json, updated_at, task_id)");
}

/// The depth-0 lineage read (qs25) runs on the request handle, on the task
/// shard, with the owner guard's statement and `(task_id, owner_user_id)`.
#[tokio::test]
async fn lineage_task_read_uses_the_request_handle_and_the_owner_guard() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::writing());
    let mut sql = LineageRecorder::default();
    let row = store
        .lineage_task_on(&mut sql, 904_623_194_249_955, 6582)
        .await
        .expect("read");
    assert!(row.is_none(), "the recorder returns no row");
    let calls = sql.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(
        calls[0].0,
        crate::request_sql::RouteKey::Task(904_623_194_249_955)
    );
    assert_eq!(
        calls[0].1,
        crate::task_store_statements::owner_matches_task_id_labeled_statement(TASKS_TABLE)
    );
    assert_eq!(calls[0].2, 2, "binds (task_id, owner_user_id)");
}

/// The create path's post-commit refresh is Source's plain PK re-read: one
/// `task_by_id_refresh_statement` on the task shard, and no owner probe.
#[tokio::test]
async fn refresh_task_on_is_a_plain_primary_key_read() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::writing());
    let mut sql = LineageRecorder::default();
    let _ = store
        .refresh_task_on(&mut sql, 904_623_194_249_955, 6582)
        .await
        .expect("refresh");
    let calls = sql.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "exactly one statement: {calls:?}");
    assert_eq!(
        calls[0].0,
        crate::request_sql::RouteKey::Task(904_623_194_249_955)
    );
    assert_eq!(calls[0].1, task_by_id_refresh_statement(TASKS_TABLE));
    assert_eq!(calls[0].2, 1, "binds the primary key only");
    assert!(
        !calls
            .iter()
            .any(|(_, sql, _)| sql == &owner_matches_task_id_labeled_statement(TASKS_TABLE)),
        "no owner probe may accompany the refresh: {calls:?}"
    );
}

/// The executor-reference resolution is its own request-handle step (qs27/28),
/// so the task's rename UPDATE can run between it and the subtask savepoint.
#[tokio::test]
async fn resolve_task_executor_reads_the_task_for_update_on_the_handle() {
    let store = DefaultTaskStore::new(crate::sql_test_support::KindQueryCapture::writing());
    let mut sql = LineageRecorder::default();
    let _ = store
        .resolve_task_executor_on(&mut sql, 904_623_194_249_955)
        .await
        .expect("resolve");
    let calls = sql.calls.lock().unwrap().clone();
    assert!(!calls.is_empty(), "the resolution reads the task row");
    assert_eq!(
        calls[0].0,
        crate::request_sql::RouteKey::Task(904_623_194_249_955)
    );
    assert_eq!(
        calls[0].1,
        task_for_update_first_statement(TASKS_TABLE),
        "the locking task read is the resolution's first statement"
    );
    assert!(
        !calls.iter().any(|(_, sql, _)| sql.starts_with("SAVEPOINT")),
        "the savepoint must not be part of the resolution step: {calls:?}"
    );
}
