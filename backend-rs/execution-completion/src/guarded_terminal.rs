// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Reads for an expected-status transition. Resolve the subtask before
//! locking the parent, then refresh the attempt under its own row lock.

use super::{StatusWrite, sql, subtask_column};
use crate::{CompletionStore, resolve_tables};
use brz_mysql::{Mysql, MysqlResult, MysqlRow, MysqlTransaction};
use std::borrow::Cow;
use wegent_task_store::task_store_edit::TaskLookup;
use wegent_task_store::task_store_edit::task_for_update_statement;
use wegent_task_store::task_store_statements::{
    assistant_subtasks_by_task_statement, owner_matches_task_id_labeled_statement,
    subtask_by_id_labeled_refresh_statement, subtask_by_id_statement, subtask_projection,
};

type Tables = (Cow<'static, str>, Cow<'static, str>, StatusWrite);

pub(super) async fn resolve_attempt(
    ctx: &CompletionStore<'_, impl Mysql, impl brz_redis::Redis>,
    task_id: i64,
    subtask_id: i64,
    guarded: bool,
) -> MysqlResult<Option<Tables>> {
    let direct = guarded && ctx.direct_subtask(task_id, subtask_id);
    let mysql = ctx
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            if direct { subtask_id } else { task_id } as u64,
        ));
    if direct {
        let (_, table) = resolve_tables(ctx.task_store, ctx.tables, subtask_id).await?;
        if !belongs_to_task(&mysql, &table, task_id, subtask_id).await? {
            return Ok(None);
        }
    }
    let (tasks, subtasks) = resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let write = if guarded {
        if !direct && !belongs_to_task(&mysql, &subtasks, task_id, subtask_id).await? {
            return Ok(None);
        }
        StatusWrite::Guarded(ctx.task_store.and_then(|s| s.task_lookup(task_id)))
    } else {
        StatusWrite::Terminal
    };
    Ok(Some((tasks, subtasks, write)))
}

/// Resolve outside the writer transaction so a non-locking read cannot
/// pin a REPEATABLE READ snapshot before the task lock is acquired.
pub(super) async fn belongs_to_task(
    mysql: &impl Mysql,
    subtasks: &str,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<bool> {
    // The Python driver sends a text query for each probe, even when the
    // sweep reads the same subtask twice on a pooled connection.
    let statement = subtask_by_id_statement(subtasks).replacen('?', &subtask_id.to_string(), 1);
    let first: Option<MysqlRow> = mysql.fetch_optional(statement, ()).await?;
    Ok(first
        .as_ref()
        .and_then(|row| subtask_column::<i64>(row, "task_id"))
        == Some(task_id))
}

pub(super) async fn lock_attempt(
    tx: &mut impl MysqlTransaction,
    tasks: &str,
    subtasks: &str,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<Option<(MysqlRow, MysqlRow)>> {
    let Some(task) = tx
        .fetch_optional(task_for_update_statement(tasks), (task_id,))
        .await?
        .filter(sql::is_active_task)
    else {
        return Ok(None);
    };
    let lock = format!(
        "{} FOR UPDATE",
        subtask_by_id_labeled_refresh_statement(subtasks)
    );
    let subtask = tx.fetch_optional(lock, (subtask_id,)).await?;
    Ok(subtask.map(|row| (task, row)))
}

/// A subscription's recent window may omit the attempt that just settled.
/// get_by_id loads that attempt with its contexts, independently of the
/// latest assistant that determines the parent status.
pub(super) async fn changed_assistant(
    tx: &mut impl MysqlTransaction,
    subtasks: &str,
    task_id: i64,
    id: i64,
) -> MysqlResult<bool> {
    let row: Option<(i64, String)> = tx
        .fetch_optional(
            format!("SELECT task_id, role FROM {subtasks} WHERE id = ?"),
            (id,),
        )
        .await?;
    Ok(row.is_some_and(|(owner, role)| owner == task_id && role == "ASSISTANT"))
}

pub(super) async fn assistants(
    tx: &mut impl MysqlTransaction,
    tasks: &str,
    subtasks: &str,
    task_id: i64,
    owner: i64,
    subscription: bool,
    lookup: Option<TaskLookup>,
) -> MysqlResult<Vec<MysqlRow>> {
    let owned = if let Some(lookup) = lookup {
        lookup(task_id, owner, true).matches(tx, tasks).await?
    } else {
        tx.fetch_optional::<_, _, MysqlRow>(
            owner_matches_task_id_labeled_statement(tasks),
            (task_id, owner),
        )
        .await?
        .is_some()
    };
    if !owned {
        return Ok(Vec::new());
    }
    if !subscription {
        let statement = format!(
            "{} ORDER BY {subtasks}.message_id ASC",
            assistant_subtasks_by_task_statement(subtasks)
        );
        return tx.fetch_all(statement, (task_id,)).await;
    }

    // list_by_task_ordered(recent_limit=1) first limits the id projection,
    // then loads only the selected row and its contexts.
    let latest = format!(
        "SELECT {subtasks}.id AS {subtasks}_id FROM {subtasks} \
         WHERE {subtasks}.task_id = ? AND {subtasks}.`role` IN ('ASSISTANT') \
         ORDER BY {subtasks}.message_id DESC, {subtasks}.created_at DESC, {subtasks}.id DESC LIMIT 1"
    );
    let Some((id,)) = tx
        .fetch_optional::<_, _, (i64,)>(latest, (task_id,))
        .await?
    else {
        return Ok(Vec::new());
    };
    let statement = format!(
        "SELECT {} FROM {subtasks} WHERE {subtasks}.id IN (?)",
        subtask_projection(subtasks)
    );
    let rows = tx.fetch_all(statement, (id,)).await?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persist::{StatusWrite, update_locked_task_status};
    use serde_json::json;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value};

    fn fixture_row(sql: &str, subscription: bool) -> Row {
        if sql.contains("FROM subtask_contexts") || sql.contains("FROM kinds") {
            return vec![("id", Value::I64(99))];
        }
        if sql.contains("FROM tasks_0007") {
            return vec![
                ("id", Value::I64(42)),
                ("user_id", Value::I64(7)),
                ("kind", Value::Text("Task".into())),
                ("name", Value::Text("example".into())),
                ("namespace", Value::Text("default".into())),
                (
                    "json",
                    Value::Text(
                        json!({
                            "spec":{"teamRef":{"user_id":9, "name":"test", "namespace":"default"}},
                            "status":{"status":"RUNNING", "progress":0}
                        })
                        .to_string(),
                    ),
                ),
                ("is_active", Value::I64(if subscription { 2 } else { 1 })),
            ];
        }
        if sql.starts_with("SELECT task_id, role FROM subtasks_0007") {
            return vec![
                ("task_id", Value::I64(42)),
                ("role", Value::Text("ASSISTANT".into())),
            ];
        }
        if sql.starts_with("SELECT subtasks_0007.id AS subtasks_0007_id FROM") {
            return vec![("id", Value::I64(11))];
        }
        vec![
            ("id", Value::I64(11)),
            ("user_id", Value::I64(7)),
            ("task_id", Value::I64(42)),
            ("team_id", Value::I64(9)),
            ("title", Value::Text(String::new())),
            ("bot_ids", Value::Text("[]".into())),
            ("role", Value::Text("ASSISTANT".into())),
            ("executor_namespace", Value::Null),
            ("executor_name", Value::Null),
            ("executor_deleted_at", Value::Null),
            ("prompt", Value::Null),
            ("message_id", Value::I64(1)),
            ("parent_id", Value::Null),
            ("status", Value::Text("FAILED".into())),
            ("progress", Value::I64(0)),
            (
                "result",
                Value::Text(json!({"error_type":"executor_missing"}).to_string()),
            ),
            ("error_message", Value::Text("executor's gone".into())),
        ]
    }

    #[tokio::test]
    async fn repeated_ownership_probes_use_text_sql_and_check_the_parent() {
        let fixture = MysqlRows::start_results(|sql| {
            let row = fixture_row(sql, false);
            (row.clone(), vec![row])
        })
        .await;
        for (task_id, expected) in [(42, true), (43, false)] {
            assert_eq!(
                belongs_to_task(&fixture.mysql, "subtasks_0007", task_id, i64::MAX)
                    .await
                    .unwrap(),
                expected
            );
        }
        let queries = fixture.queries();
        assert_eq!(queries.len(), 2);
        assert_eq!(queries[0], queries[1]);
        assert!(queries[0].ends_with("WHERE subtasks_0007.id = 9223372036854775807 \n LIMIT 1"));
    }

    #[tokio::test]
    async fn guarded_completion_resolves_then_locks_and_recalculates_the_parent() {
        for (subscription, changed_id) in [(false, 11), (true, 11), (true, 10), (false, 10)] {
            let fixture = MysqlRows::start_results(move |sql| {
                let mut row = fixture_row(sql, subscription);
                if changed_id == 10 && sql.contains("FROM subtasks_0007") {
                    if sql.contains("subtasks_0007.id IN (?)")
                        || sql.ends_with("ORDER BY subtasks_0007.message_id ASC")
                    {
                        for (name, value) in &mut row {
                            match *name {
                                "status" => *value = Value::Text("COMPLETED".into()),
                                "result" => *value = Value::Text(r#"{"value":"latest"}"#.into()),
                                _ => {}
                            }
                        }
                    } else if sql.contains("WHERE subtasks_0007.id =") {
                        row[0].1 = Value::I64(changed_id);
                    }
                }
                let found = !(subscription && sql.contains("namespace != 'system'"));
                let mut rows = if found { vec![row.clone()] } else { vec![] };
                if !subscription
                    && changed_id == 10
                    && sql.ends_with("ORDER BY subtasks_0007.message_id ASC")
                {
                    let mut earlier = fixture_row(sql, false);
                    earlier[0].1 = Value::I64(changed_id);
                    rows.insert(0, earlier);
                }
                (row, rows)
            })
            .await;
            let tasks = "tasks_0007";
            let subtasks = "subtasks_0007";
            assert!(
                belongs_to_task(&fixture.mysql, subtasks, 42, changed_id)
                    .await
                    .unwrap()
            );
            fixture
                .mysql
                .with_transaction(async |tx| {
                    let (task, _) = lock_attempt(tx, tasks, subtasks, 42, changed_id)
                        .await?
                        .unwrap();
                    let result = update_locked_task_status(
                        tx,
                        tasks,
                        subtasks,
                        task,
                        42,
                        changed_id,
                        None,
                        StatusWrite::Guarded(None),
                        false,
                        None,
                        None,
                    )
                    .await?
                    .unwrap();
                    if changed_id == 10 {
                        assert_eq!(result.status, "COMPLETED");
                        assert_eq!(result.progress, Some(100));
                    } else {
                        assert_eq!(result.status, "FAILED");
                    }
                    assert!(!result.auto_advance);
                    Ok(())
                })
                .await
                .unwrap();
            let reads = fixture.queries();
            assert!(reads[0].contains("FROM subtasks_0007") && reads[0].contains("LIMIT 1"));
            assert!(reads[1].ends_with("WHERE tasks_0007.id = ? FOR UPDATE"));
            assert!(reads[2].ends_with("WHERE subtasks_0007.id = ? FOR UPDATE"));
            assert!(reads[3].contains("tasks_0007.user_id = ?"));
            if subscription {
                assert!(reads[4].contains("message_id DESC") && reads[4].ends_with("LIMIT 1"));
                assert!(reads[5].ends_with("subtasks_0007.id IN (?)"));
                assert!(
                    !reads
                        .iter()
                        .any(|sql| sql.contains("FROM subtask_contexts"))
                );
                if changed_id != 11 {
                    assert!(reads.iter().any(|q| {
                        q.contains("SELECT task_id, role FROM subtasks_0007 WHERE id = ?")
                    }));
                }
                assert!(!reads.iter().any(|sql| sql.contains("FROM kinds")));
            } else {
                assert!(reads[4].ends_with("ORDER BY subtasks_0007.message_id ASC"));
                assert!(reads[5].contains("namespace != 'system'"));
                assert!(reads[6].contains("FROM kinds"));
            }
            let requests = fixture.requests();
            assert!(requests.iter().any(|request| {
                request.sql.starts_with("UPDATE tasks_0007 SET json=")
                    && request.sql.contains(if changed_id == 10 {
                        "latest"
                    } else {
                        "executor_missing"
                    })
                    && request.sql.ends_with("WHERE tasks_0007.id = 42")
            }));
        }
    }
}
