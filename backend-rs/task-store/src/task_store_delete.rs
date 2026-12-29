// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task deletion uses the same physical task/subtask pair as message edits.
//! The subtask status change and the task soft delete commit together.

use std::collections::BTreeSet;

use brz_mysql::{Json, MysqlError, MysqlResult, MysqlRow, MysqlService, MysqlTransaction};
use chrono::{DateTime, Local};
use serde_json::Value;

use crate::sql_support::{
    StatementArg::{Int, Str},
    render_source_text,
};
use crate::task_store::{
    DeletedSubtasks, MessageEditOwnership, MessageEditTables, failed_assistant_subtasks_statement,
    mark_subtasks_deleted_statement, soft_delete_task_statement,
};
use crate::task_store_edit::{
    edit_sql, edit_task_column, owner_matches_task_id, task_for_update_statement,
};

const SNAPSHOT_KIND: &str = "TerminalDeliverySnapshot";
const SNAPSHOT_GUIDANCE_NS: &str = "terminal-guidance";
const SNAPSHOT_SOURCE_NS: &str = "terminal-source";

/// Task deletion outcome after re-reading the locked task row post-cleanup.
pub enum OwnedTaskDelete {
    Deleted(DeletedSubtasks),
    AlreadyDeleted,
    NotFound,
    InProgress,
}

fn subtask_update(
    table: &str,
    task_id: i64,
    owner: Option<i64>,
    updated_at: String,
) -> MysqlResult<String> {
    let mut args = vec![Int(1), Str("DELETE".into()), Str(updated_at), Int(task_id)];
    if let Some(id) = owner {
        args.push(Int(id));
    }
    render_source_text(
        &mark_subtasks_deleted_statement(table, owner.is_some()),
        &args,
    )
}

fn task_update(table: &str, task_id: i64, json: String, updated_at: String) -> MysqlResult<String> {
    render_source_text(
        &soft_delete_task_statement(table),
        &[Str(json), Int(0), Str(updated_at), Int(task_id)],
    )
}

fn delivery_snapshot_names(task_id: i64, payload: &Value) -> Vec<String> {
    let Some(labels) = payload
        .get("metadata")
        .and_then(|metadata| metadata.get("labels"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let prefix = format!("{task_id}:");
    let names: BTreeSet<String> = labels
        .iter()
        .filter_map(|(label, value)| {
            let is_snapshot = (label.starts_with("terminal-delivery-callback-")
                || label.starts_with("terminal-delivery-device-"))
                && label.ends_with("-snapshot");
            let name = value.as_str()?;
            (is_snapshot && name.starts_with(&prefix)).then(|| name.to_owned())
        })
        .collect();
    names.into_iter().collect()
}

fn snapshot_delete_sql(names: &[String]) -> MysqlResult<String> {
    let placeholders = vec!["?"; names.len()].join(", ");
    let template = format!(
        "DELETE FROM kinds WHERE kind = ? AND is_active = false AND name IN ({placeholders}) \
         AND namespace IN (?, ?)"
    );
    let mut args = Vec::with_capacity(names.len() + 3);
    args.push(Str(SNAPSHOT_KIND.to_owned()));
    for name in names {
        args.push(Str(name.clone()));
    }
    args.push(Str(SNAPSHOT_GUIDANCE_NS.to_owned()));
    args.push(Str(SNAPSHOT_SOURCE_NS.to_owned()));
    render_source_text(&template, &args)
}

/// Retire inactive `TerminalDeliverySnapshot` Kind rows referenced by the task.
async fn retire_delivery_snapshots(
    tx: &mut impl MysqlTransaction,
    task_id: i64,
    payload: &Value,
) -> MysqlResult<()> {
    let names = delivery_snapshot_names(task_id, payload);
    if names.is_empty() {
        return Ok(());
    }
    tx.execute(snapshot_delete_sql(&names)?, ()).await?;
    Ok(())
}

async fn lock_owned_task_for_delete(
    tx: &mut impl MysqlTransaction,
    table: &str,
    task_id: i64,
    owner: i64,
    client_origin: Option<&str>,
) -> MysqlResult<Result<Value, OwnedTaskDelete>> {
    let Some(row) = tx
        .fetch_optional(edit_sql(task_for_update_statement(table), &[task_id])?, ())
        .await?
    else {
        return Ok(Err(OwnedTaskDelete::NotFound));
    };
    let row_owner: i64 = edit_task_column(&row, "user_id")?;
    let kind: String = edit_task_column(&row, "kind")?;
    let origin: Option<String> = edit_task_column(&row, "client_origin")?;
    if row_owner != owner
        || kind != "Task"
        || client_origin.is_some_and(|expected| origin.as_deref() != Some(expected))
    {
        return Ok(Err(OwnedTaskDelete::NotFound));
    }
    let is_active: i64 = edit_task_column(&row, "is_active")?;
    match is_active {
        0 => Ok(Err(OwnedTaskDelete::AlreadyDeleted)),
        1 | 3 => {
            let payload = edit_task_column::<Option<Json<Value>>>(&row, "json")?
                .map_or_else(|| Value::Object(Default::default()), |json| json.0);
            Ok(Ok(payload))
        }
        _ => Ok(Err(OwnedTaskDelete::InProgress)),
    }
}

async fn delete_subtasks(
    tx: &mut impl MysqlTransaction,
    table: &str,
    task_id: i64,
    filter: Option<i64>,
) -> MysqlResult<DeletedSubtasks> {
    let mut ids = vec![task_id];
    ids.extend(filter);
    let failed_assistant: Vec<MysqlRow> = tx
        .fetch_all(
            failed_assistant_subtasks_statement(table, filter.is_some()),
            ids,
        )
        .await?;
    let queued_at = Local::now().naive_local();
    let updated_at = Local::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let sql = subtask_update(table, task_id, filter, updated_at)?;
    let rows_affected = tx.execute(sql, ()).await?.rows_affected;
    Ok(DeletedSubtasks {
        rows_affected,
        failed_assistant,
        queued_at,
    })
}

/// Resolve legacy owner and copy again after external executor cleanup. An
/// index mismatch must abort both writes, even if the old shard still exists.
/// Reload the task under its writer lock so concurrent terminal delivery
/// snapshots committed during runtime cleanup are retired in the same
/// transaction as the soft delete.
pub async fn delete_owned_task(
    mysql: &MysqlService,
    store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    owner: i64,
    client_origin: Option<&str>,
    payload: impl FnOnce(&Value, DateTime<Local>) -> String + Send,
) -> MysqlResult<OwnedTaskDelete> {
    let Some(lookup) = store.task_lookup(task_id) else {
        let tables = store.message_edit_tables(task_id).await?;
        return mysql
            .with_transaction(async move |tx| {
                let current = match lock_owned_task_for_delete(
                    tx,
                    &tables.tasks,
                    task_id,
                    owner,
                    client_origin,
                )
                .await?
                {
                    Ok(current) => current,
                    Err(status) => return Ok(status),
                };
                let deleted = finish_task_delete(tx, &tables, task_id, owner, &current, |at| {
                    payload(&current, at)
                })
                .await?;
                Ok(OwnedTaskDelete::Deleted(deleted))
            })
            .await;
    };
    mysql
        .with_transaction(async move |tx| {
            let (tasks, subtasks) =
                lookup(task_id, owner, true)
                    .resolve(tx)
                    .await?
                    .ok_or_else(|| MysqlError::InvalidQuery {
                        reason: "task owner changed during cleanup".into(),
                    })?;
            let current = match lock_owned_task_for_delete(
                tx,
                &tasks,
                task_id,
                owner,
                client_origin,
            )
            .await?
            {
                Ok(current) => current,
                Err(status) => return Ok(status),
            };
            let filter = (tasks == crate::task_store::TASKS_TABLE).then_some(owner);
            let deleted = write_delete(tx, &tasks, &subtasks, task_id, filter, &current, |at| {
                payload(&current, at)
            })
            .await?;
            Ok(OwnedTaskDelete::Deleted(deleted))
        })
        .await
}

// Keep prompt/result blobs off the cleanup path. A migrated legacy task has
// already passed its owner-index and copy checks in the same transaction.
fn cleanup_query(
    tasks: &str,
    subtasks: &str,
    task_id: i64,
    owner: i64,
    guard: Option<&MessageEditOwnership>,
) -> String {
    let mut query = format!(
        "SELECT executor_namespace, executor_name FROM {subtasks} \
         WHERE task_id = {task_id} AND OCTET_LENGTH(executor_name) > 0 \
         AND (executor_deleted_at IS NULL OR executor_deleted_at = 0)"
    );
    let Some(guard) = guard else {
        return query;
    };
    query.push_str(&format!(
        " AND (EXISTS (SELECT 1 FROM {tasks} WHERE id = {task_id} AND user_id = {owner})"
    ));
    if matches!(guard, MessageEditOwnership::OwnershipProbe) {
        // As in owner_matches_task_id, a single matching subtask owner also
        // qualifies. The outer row guarantees the subtask set isn't empty.
        query.push_str(&format!(
            " OR NOT EXISTS (SELECT 1 FROM {subtasks} WHERE task_id = {task_id} AND NOT (user_id <=> {owner}))"
        ));
    }
    query.push(')');
    query
}

/// Resolve ownership and read only live executor references before cleanup.
pub async fn cleanup_rows(
    mysql: &MysqlService,
    store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    owner: i64,
) -> MysqlResult<Vec<MysqlRow>> {
    let Some(lookup) = store.task_lookup(task_id) else {
        let tables = store.message_edit_tables(task_id).await?;
        let query = cleanup_query(
            &tables.tasks,
            &tables.subtasks,
            task_id,
            owner,
            Some(&tables.ownership),
        );
        return mysql.fetch_all(query, ()).await;
    };
    mysql
        .with_transaction(async move |tx| {
            let (tasks, subtasks) =
                lookup(task_id, owner, true)
                    .resolve(tx)
                    .await?
                    .ok_or_else(|| MysqlError::InvalidQuery {
                        reason: "task owner changed before cleanup".into(),
                    })?;
            let guard = (tasks == crate::task_store::TASKS_TABLE)
                .then_some(&MessageEditOwnership::StatementFilter);
            let query = cleanup_query(&tasks, &subtasks, task_id, owner, guard);
            tx.fetch_all(query, ()).await
        })
        .await
}

/// Return queued metrics only after the transaction has committed.
pub async fn commit_task_delete(
    mysql: &MysqlService,
    tables: &MessageEditTables,
    task_id: i64,
    owner: i64,
    task_json: &Value,
    payload: impl FnOnce(DateTime<Local>) -> String + Send,
) -> MysqlResult<DeletedSubtasks> {
    mysql
        .with_transaction(async move |tx| {
            finish_task_delete(tx, tables, task_id, owner, task_json, payload).await
        })
        .await
}

/// Finalize within an existing transaction holding the verified project claim.
pub async fn finish_task_delete(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    task_id: i64,
    owner: i64,
    task_json: &Value,
    payload: impl FnOnce(DateTime<Local>) -> String + Send,
) -> MysqlResult<DeletedSubtasks> {
    let filter = match tables.ownership {
        MessageEditOwnership::StatementFilter => Some(owner),
        MessageEditOwnership::OwnershipProbe => {
            if !owner_matches_task_id(tx, &tables.tasks, &tables.subtasks, task_id, owner).await? {
                return Ok(DeletedSubtasks::unchanged());
            }
            None
        }
    };
    write_delete(
        tx,
        &tables.tasks,
        &tables.subtasks,
        task_id,
        filter,
        task_json,
        payload,
    )
    .await
}

async fn write_delete(
    tx: &mut impl MysqlTransaction,
    tasks: &str,
    subtasks: &str,
    task_id: i64,
    filter: Option<i64>,
    task_json: &Value,
    payload: impl FnOnce(DateTime<Local>) -> String + Send,
) -> MysqlResult<DeletedSubtasks> {
    let deleted = delete_subtasks(tx, subtasks, task_id, filter).await?;
    retire_delivery_snapshots(tx, task_id, task_json).await?;
    let status_at = Local::now();
    let json = payload(status_at);
    let updated_at = Local::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    tx.execute(task_update(tasks, task_id, json, updated_at)?, ())
        .await?;
    Ok(deleted)
}

pub const INPROCESS_CHAT_NAMESPACE: &str = "standalone";
pub const INPROCESS_CHAT_EXECUTORS: [&str; 2] = ["inprocess-chat", "inprocess_chat"];
pub const EMBEDDED_CHAT_DISPATCH_PATH: &str = "$._embedded_chat_dispatch";
pub const PROJECT_DELETION_CLAIM: &str = "_project_deletion_claim";
pub const BLOCKED_CHAT_DISPATCH: &str = "blocked_chat_dispatch";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ProjectDeletionRuntime {
    Finished,
    RunningExternal,
    Unresolved,
}

pub struct ProjectDeletionExecutorRefs {
    pub pending: Vec<(Option<String>, String)>,
    pub runtime: ProjectDeletionRuntime,
    pub running_devices: Vec<String>,
    pub has_unfinished_chat: bool,
}

/// Read pending runtime refs and whether any subtask is still running.
pub async fn project_deletion_executor_refs(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    task_id: i64,
    owner: i64,
) -> MysqlResult<ProjectDeletionExecutorRefs> {
    let table = &tables.subtasks;
    let filter = match tables.ownership {
        MessageEditOwnership::OwnershipProbe => {
            if !owner_matches_task_id(tx, &tables.tasks, table, task_id, owner).await? {
                return Err(MysqlError::RowNotFound);
            }
            String::new()
        }
        MessageEditOwnership::StatementFilter => format!(
            " AND {table}.task_id IN (SELECT {}.id FROM {} WHERE {}.user_id = {owner})",
            tables.tasks, tables.tasks, tables.tasks
        ),
    };
    let has_executor = format!("{table}.executor_name != ''");
    let pending = format!("{has_executor} AND {table}.executor_deleted_at IS NOT true");
    let unfinished = format!(
        "({table}.status IS NULL OR {table}.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'DELETE'))"
    );
    let [chat_executor, legacy_chat_executor] = INPROCESS_CHAT_EXECUTORS;
    let chat_names = format!("('{chat_executor}', '{legacy_chat_executor}')");
    let local_namespace = format!("({table}.executor_namespace <=> '{INPROCESS_CHAT_NAMESPACE}')");
    let inprocess_chat = format!(
        "(({local_namespace} AND COALESCE({table}.executor_name IN {chat_names}, FALSE)) \
          OR COALESCE(JSON_EXTRACT({table}.result, '{EMBEDDED_CHAT_DISPATCH_PATH}') = CAST('true' AS JSON), FALSE))"
    );
    let sql = format!(
        "SELECT CASE WHEN {pending} THEN {table}.executor_namespace END AS pending_namespace,
                CASE WHEN {pending} THEN {table}.executor_name END AS pending_executor,
                MAX(CASE
                    WHEN NOT {unfinished} THEN 0
                    WHEN {pending} AND {table}.status = 'RUNNING'
                        AND NOT {local_namespace} AND {table}.executor_name NOT IN {chat_names}
                        AND NOT {inprocess_chat} THEN 1
                    ELSE 2 END) AS runtime_state,
                MAX(CASE WHEN {unfinished} AND {inprocess_chat} THEN 1 ELSE 0 END)
                    AS has_unfinished_chat
         FROM {table}
         WHERE {table}.task_id = ? AND ({pending} OR {unfinished}){filter}
         GROUP BY pending_namespace, pending_executor"
    );
    let rows: Vec<(Option<String>, Option<String>, i64, i64)> =
        tx.fetch_all(sql, (task_id,)).await?;
    let mut pending = Vec::new();
    let mut runtime = ProjectDeletionRuntime::Finished;
    let mut running_devices = Vec::new();
    let mut has_unfinished_chat = false;
    for (namespace, name, runtime_state, unfinished_chat) in rows {
        has_unfinished_chat |= unfinished_chat != 0;
        let state = match runtime_state {
            0 => ProjectDeletionRuntime::Finished,
            1 => ProjectDeletionRuntime::RunningExternal,
            _ => ProjectDeletionRuntime::Unresolved,
        };
        runtime = runtime.max(state);
        if let Some(name) = name {
            if state == ProjectDeletionRuntime::RunningExternal
                && let Some(id) = name.strip_prefix("device-")
            {
                running_devices.push(id.to_owned());
            }
            pending.push((namespace, name));
        }
    }
    Ok(ProjectDeletionExecutorRefs {
        pending,
        runtime,
        running_devices,
        has_unfinished_chat,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cleanup_fetches_live_references_in_one_owner_scoped_read() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};

        let db = MysqlRows::start(|_| {
            vec![
                ("executor_namespace", Value::Null),
                ("executor_name", Value::Text("device-abc".into())),
            ]
        })
        .await;
        let store = crate::task_store::DefaultTaskStore::new(db.mysql.clone());
        let rows = cleanup_rows(&db.mysql, &store, 42, 7).await.unwrap();
        assert_eq!(rows[0].get_at::<String>(1).unwrap(), "device-abc");
        let queries = db.queries();
        assert_eq!(queries.len(), 1);
        let sql = &queries[0];
        assert!(sql.starts_with("SELECT executor_namespace, executor_name FROM subtasks "));
        assert!(sql.contains("WHERE task_id = 42"));
        assert!(sql.contains("executor_deleted_at IS NULL OR executor_deleted_at = 0"));
        assert!(sql.contains("EXISTS (SELECT 1 FROM tasks WHERE id = 42 AND user_id = 7)"));
        assert!(!sql.contains("OR NOT EXISTS"));

        let sharded = cleanup_query(
            "tasks_0007",
            "subtasks_0007",
            42,
            7,
            Some(&MessageEditOwnership::OwnershipProbe),
        );
        assert!(
            sharded.contains("EXISTS (SELECT 1 FROM tasks_0007 WHERE id = 42 AND user_id = 7)")
        );
        assert!(sharded.contains(
            "OR NOT EXISTS (SELECT 1 FROM subtasks_0007 WHERE task_id = 42 AND NOT (user_id <=> 7))"
        ));
    }

    #[tokio::test]
    async fn project_runtime_refs_include_unfinished_subtasks_without_executor_refs() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
        for (table, ownership, state, marked_chat) in [
            ("subtasks", MessageEditOwnership::StatementFilter, 0, false),
            (
                "subtasks_0007",
                MessageEditOwnership::OwnershipProbe,
                0,
                false,
            ),
            (
                "subtasks_0007",
                MessageEditOwnership::OwnershipProbe,
                1,
                false,
            ),
            (
                "subtasks_0007",
                MessageEditOwnership::OwnershipProbe,
                2,
                false,
            ),
            (
                "subtasks_0007",
                MessageEditOwnership::OwnershipProbe,
                2,
                true,
            ),
        ] {
            let database = MysqlRows::start_results_with_text_updates(move |sql| {
                if !sql.contains("AS pending_executor") {
                    let row = vec![("id", Value::I64(8))];
                    return (row.clone(), vec![row]);
                }
                let chat = vec![
                    ("pending_namespace", Value::Text("standalone".into())),
                    ("pending_executor", Value::Text("inprocess-chat".into())),
                    ("runtime_state", Value::I64(0)),
                    ("has_unfinished_chat", Value::I64(0)),
                ];
                let mut rows = vec![chat.clone()];
                if state != 0 {
                    let name = if marked_chat {
                        Value::Text("inherited-external".into())
                    } else if state == 1 {
                        Value::Text("device-live".into())
                    } else {
                        // A cleared marker can still belong to an unfinished Chat.
                        Value::Null
                    };
                    rows.push(vec![
                        ("pending_namespace", Value::Null),
                        ("pending_executor", name),
                        ("runtime_state", Value::I64(state)),
                        ("has_unfinished_chat", Value::I64(i64::from(marked_chat))),
                    ]);
                }
                (chat, rows)
            })
            .await;
            let tables = MessageEditTables {
                tasks: table.replacen("subtasks", "tasks", 1),
                subtasks: table.into(),
                ownership,
            };
            let runtime = database
                .mysql
                .with_transaction(async |tx| {
                    project_deletion_executor_refs(tx, &tables, 8, 7).await
                })
                .await
                .unwrap();

            assert_eq!(
                runtime.runtime,
                match state {
                    0 => ProjectDeletionRuntime::Finished,
                    1 => ProjectDeletionRuntime::RunningExternal,
                    _ => ProjectDeletionRuntime::Unresolved,
                }
            );
            assert!(
                runtime
                    .pending
                    .contains(&(Some("standalone".into()), "inprocess-chat".into()))
            );
            assert_eq!(
                runtime.pending.len(),
                if state == 1 || marked_chat { 2 } else { 1 }
            );
            if marked_chat {
                assert!(
                    runtime
                        .pending
                        .contains(&(None, "inherited-external".into()))
                );
            }
            assert_eq!(
                runtime.running_devices,
                if state == 1 { vec!["live"] } else { vec![] }
            );
            assert_eq!(runtime.has_unfinished_chat, marked_chat);
            let queries = database.queries();
            let aggregate = queries
                .iter()
                .find(|sql| sql.contains("AS pending_executor"))
                .unwrap();
            assert!(aggregate.contains(&format!("FROM {table}")));
            assert!(aggregate.contains("GROUP BY pending_namespace, pending_executor"));
            assert!(aggregate.contains("JSON_EXTRACT("));
            assert!(aggregate.contains(EMBEDDED_CHAT_DISPATCH_PATH));
            assert!(
                aggregate.contains(".executor_name NOT IN ('inprocess-chat', 'inprocess_chat')")
            );
            if table == "subtasks" {
                assert!(aggregate.contains("tasks.user_id = 7"));
            }
        }
    }

    #[tokio::test]
    async fn delete_preserves_failed_rows_and_their_queue_clock_until_commit() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
        let database = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE") {
                return (vec![], vec![]);
            }
            let row = vec![("id", Value::I64(7))];
            (row.clone(), vec![row])
        })
        .await;
        let tables = MessageEditTables {
            tasks: "tasks".into(),
            subtasks: "subtasks".into(),
            ownership: MessageEditOwnership::StatementFilter,
        };
        let before = Local::now().naive_local();
        let deleted = commit_task_delete(
            &database.mysql,
            &tables,
            8,
            9,
            &serde_json::json!({}),
            |_| "{}".into(),
        )
        .await
        .unwrap();
        assert_eq!(deleted.failed_assistant.len(), 1);
        assert_eq!(
            deleted.failed_assistant[0]
                .get_required::<i64>("id")
                .unwrap(),
            7
        );
        assert!((before..=Local::now().naive_local()).contains(&deleted.queued_at));
        assert!(database.requests().iter().any(|q| q.sql == "COMMIT"));
    }

    #[tokio::test]
    async fn delete_retires_only_this_tasks_terminal_delivery_snapshots() {
        use serde_json::json;
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Col};

        let database = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE") || sql.starts_with("DELETE") {
                return (vec![], vec![]);
            }
            let row = vec![("id", Col::I64(7))];
            (row.clone(), vec![row])
        })
        .await;
        let tables = MessageEditTables {
            tasks: "tasks".into(),
            subtasks: "subtasks".into(),
            ownership: MessageEditOwnership::StatementFilter,
        };
        let payload = json!({
            "metadata": {
                "labels": {
                    "terminal-delivery-callback-43-snapshot": "8:43:abc",
                    "terminal-delivery-device-44-snapshot": "8:44:def",
                    "terminal-delivery-callback-45-snapshot": "99:45:foreign",
                    "terminal-delivery-callback-43": "notify",
                    "other": "8:99:ignored"
                }
            }
        });
        commit_task_delete(&database.mysql, &tables, 8, 9, &payload, |_| "{}".into())
            .await
            .unwrap();
        let deletes: Vec<String> = database
            .requests()
            .into_iter()
            .map(|q| q.sql)
            .filter(|sql| sql.starts_with("DELETE FROM kinds"))
            .collect();
        assert_eq!(deletes.len(), 1);
        assert_eq!(
            deletes[0],
            "DELETE FROM kinds WHERE kind = 'TerminalDeliverySnapshot' AND is_active = false \
             AND name IN ('8:43:abc', '8:44:def') \
             AND namespace IN ('terminal-guidance', 'terminal-source')"
        );
    }

    #[tokio::test]
    async fn delete_owned_task_locks_and_retires_snapshots_committed_during_cleanup() {
        use serde_json::json;
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Col};

        let fresh_payload = json!({
            "metadata": {
                "labels": {
                    "terminal-delivery-callback-43-snapshot": "42:43:late"
                }
            },
            "status": {"status": "COMPLETED"}
        });
        let fresh_text = fresh_payload.to_string();
        let database = MysqlRows::start_results_with_text_updates(move |sql| {
            if sql.starts_with("UPDATE") || sql.starts_with("DELETE") {
                return (vec![], vec![]);
            }
            if sql.contains("FOR UPDATE") {
                let row = vec![
                    ("tasks_id", Col::I64(42)),
                    ("tasks_user_id", Col::I64(7)),
                    ("tasks_kind", Col::Text("Task".into())),
                    ("tasks_name", Col::Text("task-42".into())),
                    ("tasks_namespace", Col::Text("default".into())),
                    ("tasks_json", Col::Text(fresh_text.clone())),
                    ("tasks_is_active", Col::I64(1)),
                    ("tasks_created_at", Col::DateTime),
                    ("tasks_updated_at", Col::DateTime),
                    ("tasks_project_id", Col::I64(0)),
                    ("tasks_client_origin", Col::Text("web".into())),
                    ("tasks_is_group_chat", Col::I8(0)),
                ];
                return (row.clone(), vec![row]);
            }
            let row = vec![("id", Col::I64(43))];
            (row.clone(), vec![row])
        })
        .await;
        let store = crate::task_store::DefaultTaskStore::new(database.mysql.clone());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None::<Value>));
        let captured = seen.clone();
        let outcome = delete_owned_task(
            &database.mysql,
            &store,
            42,
            7,
            Some("web"),
            move |current, _| {
                *captured.lock().unwrap() = Some(current.clone());
                "{}".into()
            },
        )
        .await
        .unwrap();
        assert!(matches!(outcome, OwnedTaskDelete::Deleted(_)));
        assert_eq!(seen.lock().unwrap().as_ref(), Some(&fresh_payload));
        let requests: Vec<String> = database.requests().into_iter().map(|q| q.sql).collect();
        let lock_pos = requests
            .iter()
            .position(|sql| sql.contains("WHERE tasks.id = 42 FOR UPDATE"))
            .expect("locked reload");
        let delete_pos = requests
            .iter()
            .position(|sql| {
                sql.starts_with("DELETE FROM kinds WHERE kind = 'TerminalDeliverySnapshot'")
                    && sql.contains("42:43:late")
            })
            .expect("snapshot retirement");
        let update_pos = requests
            .iter()
            .position(|sql| sql.starts_with("UPDATE tasks SET json="))
            .expect("task soft delete");
        assert!(lock_pos < delete_pos && delete_pos < update_pos);
    }

    #[test]
    fn delete_updates_inline_values_without_reinterpreting_json() {
        let stamp = "2026-01-01 00:00:01.123456";
        assert_eq!(
            subtask_update("subtasks_0001", 7, None, stamp.into()).unwrap(),
            "UPDATE subtasks_0001 SET executor_deleted_at=1, status='DELETE', updated_at='2026-01-01 00:00:01.123456' WHERE subtasks_0001.task_id = 7"
        );
        assert_eq!(
            task_update(
                "tasks_0001",
                7,
                r#"{"note": "isn't it?"}"#.into(),
                stamp.into()
            )
            .unwrap(),
            r#"UPDATE tasks_0001 SET json='{"note": "isn\'t it?"}', is_active=0, updated_at='2026-01-01 00:00:01.123456' WHERE tasks_0001.id = 7"#
        );
    }

    #[test]
    fn base_subtask_delete_keeps_owner_filter() {
        let sql = subtask_update("subtasks", 8, Some(9), "2026-01-01 00:00:00".into()).unwrap();
        assert!(sql.ends_with("WHERE subtasks.task_id = 8 AND subtasks.task_id IN (SELECT tasks.id \nFROM tasks \nWHERE tasks.user_id = 9)"));
    }
}
