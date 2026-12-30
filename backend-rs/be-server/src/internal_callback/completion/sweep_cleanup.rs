// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Inline completion waits for runtime cleanup before follower delivery. Snapshot bindings
//! without keeping a database transaction open across executor-manager calls.
use super::{
    Completion, TaskCompletedEvent,
    handlers::subscription::{RuntimeReference, delete_bindings},
    task_column,
};
use crate::{
    background_jobs::subscription::{
        model::{self, Execution},
        state::now_micros,
    },
    sql_support::{StatementArg, render_source_text},
    task_store_statements as sql,
};
use brz_mysql::{Json, Mysql, MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::Value;
use wegent_task_store::task_store_edit::TaskLookup;

async fn owned(
    tx: &mut impl MysqlTransaction,
    table: &str,
    id: i64,
    owner: i64,
    lookup: Option<TaskLookup>,
) -> MysqlResult<bool> {
    if let Some(lookup) = lookup {
        return lookup(id, owner, true).matches(tx, table).await;
    }
    let statement = format!(
        "SELECT {table}.id AS {table}_id FROM {table} \
         WHERE {table}.id = ? AND {table}.user_id = ? LIMIT 1"
    );
    let row: Option<(i64,)> = tx.fetch_optional(statement, (id, owner)).await?;
    Ok(row.is_some())
}

fn page(table: &str, after: Option<i64>) -> String {
    let cursor = after
        .map(|id| format!(" AND {table}.id > {id}"))
        .unwrap_or_default();
    format!(
        "SELECT {table}.id AS {table}_id, {table}.user_id AS {table}_user_id, \
         {table}.task_id AS {table}_task_id, {table}.executor_namespace AS {table}_executor_namespace, \
         {table}.executor_name AS {table}_executor_name, \
         {table}.executor_deleted_at AS {table}_executor_deleted_at \
         FROM {table} WHERE {table}.task_id = ? AND {table}.executor_deleted_at = false{cursor} \
         ORDER BY {table}.id LIMIT 100"
    )
}

/// `iter_runtime_cleanup_rows` projects only the six mapped columns above.
/// Even a short page is followed by a cursor read until the result is empty.
async fn runtime_bindings(
    tx: &mut impl MysqlTransaction,
    table: &str,
    task_id: i64,
) -> MysqlResult<Vec<RuntimeReference>> {
    type BindingRow = (i64, i64, i64, Option<String>, Option<String>, i64);
    let mut bindings = Vec::new();
    let mut after = None;
    loop {
        let batch: Vec<BindingRow> = tx.fetch_all(page(table, after), (task_id,)).await?;
        if batch.is_empty() {
            return Ok(bindings);
        }
        for (id, _, _, namespace, name, _) in batch {
            if after.is_some_and(|prev| prev >= id) {
                return Ok(Vec::new());
            }
            after = Some(id);
            bindings.push(RuntimeReference {
                id,
                namespace,
                name,
            });
        }
    }
}

/// The deletion guard must distinguish a NULL binding from an empty name.
fn mark_deleted(
    table: &str,
    task_id: i64,
    row: RuntimeReference,
    updated_at: chrono::NaiveDateTime,
) -> MysqlResult<String> {
    let mut args = Vec::with_capacity(5);
    args.push(StatementArg::DateTime(updated_at));
    args.push(StatementArg::Int(task_id));
    args.push(StatementArg::Int(row.id));
    let mut predicate = |field| match field {
        Some(value) => {
            args.push(StatementArg::Str(value));
            "= ?"
        }
        None => "IS NULL",
    };
    let namespace = predicate(row.namespace);
    let name = predicate(row.name);
    let sql = format!(
        "UPDATE {table} SET executor_deleted_at=1, updated_at=? \
         WHERE {table}.task_id = ? AND {table}.id = ? \
         AND {table}.executor_namespace {namespace} AND {table}.executor_name {name} \
         AND {table}.executor_deleted_at = false"
    );
    render_source_text(&sql, &args)
}

/// Return whether the Source committed before runtime deletion, expiring the
/// execution row for the subsequent notification lookup.
pub(crate) async fn cleanup_inline_execution<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    event: &TaskCompletedEvent<'_>,
    execution: &Execution,
) -> MysqlResult<bool> {
    let (id, owner) = (event.task_id, event.user_id);
    if execution.task_id != id
        || execution.user_id != owner
        || !matches!(event.status, "COMPLETED" | "FAILED" | "CANCELLED")
    {
        return Ok(false);
    }
    // The subscription, store routing checks and runtime rows share one snapshot.
    let lookup = ctx
        .hooks
        .and_then(|hooks| hooks.mutations.views.task_store.task_lookup(id));
    let mysql = ctx.mysql.route(crate::task_routing::ByTaskId(id as u64));
    let (mut tasks, mut subtasks) = if lookup.is_some() {
        (ctx.tables.tasks.into(), ctx.tables.subtasks.into())
    } else {
        super::resolve_tables(ctx.storage().task_store, ctx.tables, id).await?
    };
    let mut rows = mysql
        .with_transaction(async |tx| {
            let subscription: Option<MysqlRow> = tx
                .fetch_optional(
                    model::subscription_statement(false),
                    (execution.subscription_id,),
                )
                .await?;
            if subscription.is_none() {
                return Ok(Vec::new());
            }
            if let Some(lookup) = lookup {
                let Some(pair) = lookup(id, owner, false).resolve(tx).await? else {
                    return Ok(Vec::new());
                };
                tasks = pair.0.into();
                subtasks = pair.1.into();
            }
            let task: Option<MysqlRow> = tx
                .fetch_optional(sql::active_task_projection_statement(&tasks), (id,))
                .await?;
            let Some(task) = task else {
                return Ok(Vec::new());
            };
            // An older attempt may fail after the latest assistant completed.
            // Release a finished runtime even if those outcomes differ, but
            // never delete a runtime that the parent is still using.
            if task_column::<i64>(&task, "user_id") != Some(owner)
                || !task_column::<Json<Value>>(&task, "json").is_some_and(|doc| {
                    matches!(
                        doc.0["status"]["status"].as_str(),
                        Some("COMPLETED" | "FAILED" | "CANCELLED")
                    )
                })
                || !owned(tx, &tasks, id, owner, lookup).await?
            {
                return Ok(Vec::new());
            }
            runtime_bindings(tx, &subtasks, id).await
        })
        .await?;
    if rows.is_empty() {
        return Ok(false);
    }
    let (sandbox, mut deleted) = delete_bindings(ctx.executor_manager, id, &rows, false).await;
    if !sandbox {
        if deleted.is_empty() {
            return Ok(true);
        }
        // Index the successful HTTP results before opening the write transaction.
        // Keep the original page order for the prepared binding updates.
        deleted.sort_unstable();
        rows.retain(|row| {
            let Some(name) = row.name.as_deref() else {
                return false;
            };
            let key = (row.namespace.as_deref().unwrap_or_default(), name);
            deleted
                .binary_search_by(|(ns, executor)| (ns.as_str(), executor.as_str()).cmp(&key))
                .is_ok()
        });
    }
    mysql
        .with_transaction(async |tx| {
            if !owned(tx, &tasks, id, owner, lookup).await? {
                return Ok(());
            }
            for row in rows {
                let instant = now_micros().and_utc();
                let statement = mark_deleted(&subtasks, id, row, instant.naive_utc())?;
                tx.execute(statement, ()).await?;
            }
            Ok(())
        })
        .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::super::Tables;
    use super::*;
    #[tokio::test]
    async fn a_swept_turn_of_an_already_finished_run_still_checks_the_runtime_page() {
        use super::super::handlers::subscription::{boundary_tests::*, handle_task_completed};
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let execution = running_execution();
        let (id, user) = (execution.task_id, execution.user_id);
        let fixture = MysqlRows::start_results(move |sql| {
            let row = if sql.contains("FROM background_executions") {
                execution_row("COMPLETED")
            } else if sql.contains("FROM kinds") {
                subscription_row()
            } else if sql.contains("FROM tasks_0007") && sql.contains("is_active") {
                vec![
                    ("id", Cell::I64(id)),
                    ("user_id", Cell::I64(user)),
                    ("kind", Cell::Text("Task".into())),
                    ("name", Cell::Text("demo".into())),
                    ("namespace", Cell::Text("default".into())),
                    (
                        "json",
                        Cell::Text(r#"{"status":{"status":"FAILED"}}"#.into()),
                    ),
                ]
            } else {
                vec![("id", Cell::I64(id))]
            };
            let found = !sql.contains("status IN") && !sql.contains("FROM subtasks_0007");
            (row.clone(), if found { vec![row] } else { vec![] })
        })
        .await;
        let ctx = Completion {
            hooks: None,
            mysql: &fixture.mysql,
            redis: &NoRedis::default(),
            tables: Tables {
                tasks: "tasks_0007",
                subtasks: "subtasks_0007",
            },
            executor_manager: &crate::executor_manager::ExecutorManager::new("http://127.0.0.1:1")
                .unwrap(),
        };
        let event = TaskCompletedEvent {
            dispatch_rejected: false,
            status: "FAILED",
            result: Some(&serde_json::json!({"error_type":"executor_missing"})),
            subtask_id: 11,
            ..completed_event(&execution)
        };
        handle_task_completed(&ctx, &event, false).await;
        let queries = fixture.queries();
        assert_eq!(queries.len(), 6);
        assert!(queries[2].contains("FROM kinds"));
        assert!(queries[3].contains("FROM tasks_0007"));
        assert!(queries[4].contains("tasks_0007.user_id = ?"));
        assert_eq!(queries[5], page("subtasks_0007", None));
    }

    #[test]
    fn first_page_includes_lowest_id_and_next_page_excludes_cursor() {
        for table in ["subtasks", "subtasks_0007"] {
            assert!(!page(table, None).contains(".id >"));
            assert!(page(table, Some(17)).ends_with(&format!(
                "AND {table}.id > 17 ORDER BY {table}.id LIMIT 100"
            )));
        }
    }

    #[tokio::test]
    async fn cleanup_reads_a_short_shard_page_and_checks_the_next_cursor() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let fixture = MysqlRows::start_results(|sql| {
            let row = vec![
                ("subtasks_0007_id", Cell::I64(19)),
                ("subtasks_0007_user_id", Cell::I64(8)),
                ("subtasks_0007_task_id", Cell::I64(17)),
                (
                    "subtasks_0007_executor_namespace",
                    Cell::Text("space".into()),
                ),
                ("subtasks_0007_executor_name", Cell::Text("worker".into())),
                ("subtasks_0007_executor_deleted_at", Cell::I8(0)),
            ];
            let rows = if sql.contains(".id >") {
                vec![]
            } else {
                vec![row.clone()]
            };
            (row, rows)
        })
        .await;
        let bindings = fixture
            .mysql
            .with_transaction(async |tx| runtime_bindings(tx, "subtasks_0007", 17).await)
            .await
            .unwrap();
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].id, 19);
        assert_eq!(bindings[0].namespace.as_deref(), Some("space"));
        assert_eq!(bindings[0].name.as_deref(), Some("worker"));
        let reads = fixture.queries();
        assert_eq!(reads.len(), 2);
        for query in &reads {
            assert_eq!(query.matches(" AS ").count(), 6);
            assert!(!query.contains("prompt") && !query.contains("result"));
        }
        assert!(reads[1].contains("AND subtasks_0007.id > 19 ORDER BY"));
    }

    #[test]
    fn deletion_guards_the_prepared_binding_without_normalizing_nulls() {
        let binding = RuntimeReference {
            id: 17,
            namespace: None,
            name: Some(String::new()),
        };
        let sql = mark_deleted("subtasks", 9, binding, chrono::NaiveDateTime::default()).unwrap();
        assert!(sql.ends_with("WHERE subtasks.task_id = 9 AND subtasks.id = 17 AND subtasks.executor_namespace IS NULL AND subtasks.executor_name = '' AND subtasks.executor_deleted_at = false"));
    }
}
