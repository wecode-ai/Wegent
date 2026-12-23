// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Start a turn before dispatching it to the selected execution backend.
use super::*;
use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
use wegent_task_store::task_store_statements::{
    subtask_by_id_statement, update_subtask_running_statement,
};

/// The statements `_update_subtask_sync` issues, in recorded order: the
/// `subtask_store.get_by_id` read of the assistant subtask (whose
/// `subqueryload(Subtask.contexts)` is the second read), then the status-only
/// flush. `ctx.tables` carries the deployment's `{{subtasks}}` template so the
/// first statement renders the task's shard, exactly like the recorded
/// `subtasks_0711` read.
///
/// Exposed so the create path's focused test can pin the read and its position
/// without a database.
pub fn running_transition_statements(tables: sql::Tables) -> [String; 3] {
    [
        format!("{} FOR UPDATE", sql::subtask_by_id(tables)),
        sql::contexts_by_subtask(),
        sql::update_subtask_running(tables),
    ]
}

/// Fence an embedded Chat launch against project deletion, without replacing
/// inherited executor references or advancing the turn before acceptance.
pub async fn claim_embedded_chat_dispatch<M: Mysql>(
    mysql: &M,
    task_table: &str,
    subtask_table: &str,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<bool> {
    use wegent_task_store::task_store_delete::{
        BLOCKED_CHAT_DISPATCH, EMBEDDED_CHAT_DISPATCH_PATH, PROJECT_DELETION_CLAIM,
    };

    mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(task_id as u64))
        .with_transaction(async |tx| {
            let task: Option<MysqlRow> = tx
                .fetch_optional(
                    wegent_task_store::task_store::task_for_update_first_statement(task_table),
                    (task_id,),
                )
                .await?;
            let Some(task) = task else {
                return Ok(false);
            };
            let active = sql::is_active_task(&task);
            let Json(payload) = task_column::<Json<Value>>(&task, "json")
                .ok_or_else(|| MysqlError::ColumnNotFound("task json".into()))?;
            let blocking_claim = task_column::<i64>(&task, "is_active") == Some(4)
                && payload[PROJECT_DELETION_CLAIM]["token"].is_string();
            if !(active || blocking_claim) || sql::dispatchable_task_status(&payload).is_none() {
                return Ok(false);
            }
            // Fetch a scoped assistant under the parent lock. An already
            // marked retry remains eligible even if the UPDATE is a no-op.
            let turn: Option<i64> = tx
                .fetch_optional(
                    format!(
                        "SELECT id FROM {subtask_table} WHERE id=? AND task_id=? \
                         AND `role`='ASSISTANT' AND status IN ('PENDING','RUNNING') FOR UPDATE"
                    ),
                    (subtask_id, task_id),
                )
                .await?;
            if turn.is_none() {
                return Ok(false);
            }
            if blocking_claim {
                // Restoring the task would leave this unlaunched turn running.
                // Keep the claim token intact for the deletion worker.
                tx.execute(
                    format!(
                        "UPDATE {task_table} SET json=JSON_SET(json, \
                         '$.{PROJECT_DELETION_CLAIM}.{BLOCKED_CHAT_DISPATCH}', CAST('true' AS JSON)) \
                         WHERE id=?"
                    ),
                    (task_id,),
                )
                .await?;
                return Ok(false);
            }
            tx.execute(
                format!(
                    "UPDATE {subtask_table} SET result=JSON_SET(\
                     CASE WHEN JSON_TYPE(result)='OBJECT' THEN result ELSE JSON_OBJECT() END, \
                     '{EMBEDDED_CHAT_DISPATCH_PATH}', CAST('true' AS JSON)) WHERE id=? AND task_id=?"
                ),
                (subtask_id, task_id),
            )
            .await?;
            Ok(true)
        })
        .await
}

pub async fn mark_subtask_running<M: Mysql, R: Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    shell: Option<&str>,
) -> MysqlResult<bool> {
    let (task_table, _) = crate::resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let Some(row) = commit_subtask_running(
        ctx.mysql,
        ctx.tables,
        &task_table,
        task_id,
        subtask_id,
        shell,
    )
    .await?
    else {
        return Ok(false);
    };
    if subtask_column::<String>(&row, "status").as_deref() == Some("PENDING") {
        publish_task_run_metrics(ctx, &row, subtask_id, "RUNNING", None).await;
    }
    Ok(true)
}

/// Commit both startup states before any dispatch. Lock the Task first, in the
/// same order as turn creation and executor binding.
pub async fn commit_subtask_running<M: Mysql>(
    mysql: &M,
    tables: sql::Tables,
    task_table: &str,
    task_id: i64,
    subtask_id: i64,
    shell: Option<&str>,
) -> MysqlResult<Option<MysqlRow>> {
    let [read_subtask, read_contexts, update_running] = running_transition_statements(tables);
    mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(task_id as u64))
        .with_transaction(async |tx| {
            let task: Option<MysqlRow> = tx
                .fetch_optional(
                    wegent_task_store::task_store::task_for_update_first_statement(task_table),
                    (task_id,),
                )
                .await?;
            let Some(task) = task else { return Ok(None) };
            if !sql::is_active_task(&task) {
                return Ok(None);
            }
            let Json(payload) = task_column::<Json<Value>>(&task, "json")
                .ok_or_else(|| MysqlError::ColumnNotFound("task json".into()))?;
            let Some(status) = sql::dispatchable_task_status(&payload) else {
                return Ok(None);
            };
            let task_is_running = status == "RUNNING";
            let Some(row) = tx
                .fetch_optional::<_, _, MysqlRow>(read_subtask, (subtask_id,))
                .await?
            else {
                return Ok(None);
            };
            if subtask_column::<String>(&row, "role").as_deref() != Some("ASSISTANT")
                || subtask_column::<i64>(&row, "task_id") != Some(task_id)
            {
                return Ok(None);
            }
            // subtasks.updated_at is DATETIME(0). Sending fractions lets MySQL
            // round RUNNING into the future, past legitimate stream activity.
            let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
            match subtask_column::<String>(&row, "status").as_deref() {
                Some("RUNNING") => {}
                Some("PENDING") => {
                    // Preserve the eager context read in the dispatch transaction.
                    let _: Vec<MysqlRow> = tx.fetch_all(read_contexts, (subtask_id,)).await?;
                    let updated = if let Some(shell) = shell {
                        let mut result = subtask_column::<Json<Value>>(&row, "result")
                            .map(|value| value.0)
                            .filter(Value::is_object)
                            .unwrap_or_else(|| Value::Object(Map::new()));
                        result["_chat_metrics"] = crate::metrics::startup_labels(&row, &task)
                            .with_shell(shell)
                            .metadata();
                        tx.execute(
                            format!(
                                "UPDATE {} SET status=?, result=?, updated_at=? WHERE id=? AND task_id=? AND status='PENDING'",
                                tables.subtasks
                            ),
                            (
                                "RUNNING",
                                python_dumps(&result),
                                now.as_str(),
                                subtask_id,
                                task_id,
                            ),
                        )
                        .await?
                    } else {
                        tx.execute(update_running, ("RUNNING", now.as_str(), subtask_id))
                            .await?
                    };
                    if updated.rows_affected != 1 {
                        return Ok(None);
                    }
                }
                _ => return Ok(None),
            }
            if !task_is_running && let Value::Object(mut payload) = payload {
                payload["status"]["status"] = Value::String("RUNNING".into());
                payload["status"]["updatedAt"] = Value::String(local_isoformat(chrono::Local::now()));
                complete_task_model(&mut payload);
                let json = python_dumps(&Value::Object(render_task_crd(payload)));
                tx.execute(
                    sql::update_task_json_statement(task_table),
                    (json, now, task_id),
                )
                .await?;
            }
            Ok(Some(row))
        })
        .await
}

/// Both managed subscription transports use the dispatcher's nonterminal
/// transition. The committed assistant status and its metrics are visible
/// before the parent is recomputed in a separate ORM session.
pub async fn mark_subscription_running<M: Mysql, R: Redis>(
    mysql: &M,
    redis: Option<&R>,
    store: &dyn wegent_task_store::task_store::TaskStore,
    task_id: i64,
    subtask_id: i64,
    owner: i64,
) -> MysqlResult<bool> {
    let subtask_table = store.message_edit_tables(subtask_id).await?.subtasks;
    let started = mysql
        .with_transaction(async |tx| {
            start_assistant(tx, &subtask_table, task_id, subtask_id, owner).await
        })
        .await?;
    let Some(started) = started else {
        return Ok(false);
    };
    if let (Some(redis), Some(event)) = (redis, started.metric)
        && let Err(error) =
            wegent_execution_runtime::task_run_metrics::record_events(redis, &[event]).await
    {
        tracing::warn!(%error, "subscription task run metrics publish failed");
    }
    // A migrated task can have a legacy id even when the assistant has a
    // sharded id. Resolve the parent only after committing the child.
    let tables = store.message_edit_tables(task_id).await?;
    let lookup = store.task_lookup(task_id);
    mysql
        .with_transaction(async |tx| {
            refresh_parent(
                tx,
                &tables.tasks,
                &tables.subtasks,
                task_id,
                subtask_id,
                owner,
                lookup,
            )
            .await
        })
        .await
}

struct Started {
    metric: Option<wegent_execution_runtime::task_run_metrics::SubtaskMetricEvent>,
}

async fn start_assistant(
    tx: &mut impl MysqlTransaction,
    table: &str,
    task_id: i64,
    subtask_id: i64,
    owner: i64,
) -> MysqlResult<Option<Started>> {
    let statement = subtask_by_id_statement(table).replace('?', &subtask_id.to_string());
    let Some(row): Option<MysqlRow> = tx.fetch_optional(statement, ()).await? else {
        return Ok(None);
    };
    if subtask_column::<i64>(&row, "task_id") != Some(task_id)
        || subtask_column::<i64>(&row, "user_id") != Some(owner)
        || subtask_column::<String>(&row, "role").as_deref() != Some("ASSISTANT")
    {
        return Ok(None);
    }
    match subtask_column::<String>(&row, "status").as_deref() {
        Some("RUNNING") => return Ok(Some(Started { metric: None })),
        Some("PENDING") => {}
        _ => return Ok(None),
    }
    let updated = chrono::Local::now();
    let changed = chrono::Local::now();
    let mut statement = render_source_text(
        &update_subtask_running_statement(table),
        &[
            StatementArg::Str("RUNNING".into()),
            StatementArg::Str(local_datetime(updated)),
            StatementArg::Int(subtask_id),
        ],
    )?;
    // Keep the live writer's compare-and-set protection against cancellation.
    {
        statement.push_str(" AND status='PENDING'");
    }
    if tx.execute(statement, ()).await?.rows_affected != 1 {
        return Ok(None);
    }
    let event = subtask_metric_event(
        Some("ASSISTANT"),
        subtask_column(&row, "created_at"),
        subtask_id,
        "RUNNING",
        None,
    )
    .map(|mut event| {
        event.state_changed_at = changed.naive_local();
        event
    });
    Ok(Some(Started { metric: event }))
}

pub(super) async fn refresh_parent(
    tx: &mut impl MysqlTransaction,
    tasks: &str,
    subtasks: &str,
    task_id: i64,
    subtask_id: i64,
    owner: i64,
    lookup: Option<wegent_task_store::task_store_edit::TaskLookup>,
) -> MysqlResult<bool> {
    let mut statement =
        sql::active_task_projection_statement(tasks).replace('?', &task_id.to_string());
    {
        statement.push_str(" FOR UPDATE");
    }
    let Some(task): Option<MysqlRow> = tx.fetch_optional(statement, ()).await? else {
        return Ok(false);
    };
    if task_column::<i64>(&task, "user_id") != Some(owner)
        || task_column::<Json<Value>>(&task, "json")
            .is_none_or(|payload| sql::dispatchable_task_status(&payload.0).is_none())
    {
        return Ok(false);
    }
    Ok(update_locked_task_status(
        tx,
        tasks,
        subtasks,
        task,
        task_id,
        subtask_id,
        None,
        StatusWrite::SubscriptionRunning(lookup),
        false,
        Some("RUNNING"),
        None,
    )
    .await?
    .is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

    #[tokio::test]
    async fn embedded_dispatch_marks_the_turn_without_replacing_its_executor_or_status() {
        for (active, eligible, claimed) in [
            (true, true, false),
            (true, false, false),
            (false, true, false),
            (false, true, true),
            (false, false, true),
        ] {
            let fixture = MysqlRows::start_results_with_text_updates(move |sql| {
                if sql.starts_with("UPDATE ") {
                    return (vec![], vec![vec![]]);
                }
                if sql.contains("FROM tasks_0007") {
                    let row = vec![
                        ("id", Cell::I64(42)),
                        ("user_id", Cell::I64(7)),
                        ("kind", Cell::Text("Task".into())),
                        ("name", Cell::Text("example".into())),
                        ("namespace", Cell::Text("default".into())),
                        (
                            "json",
                            Cell::Text(if claimed {
                                r#"{"status":{"status":"RUNNING"},"_project_deletion_claim":{"token":"current"}}"#.into()
                            } else {
                                r#"{"status":{"status":"RUNNING"}}"#.into()
                            }),
                        ),
                        ("is_active", Cell::I64(if active { 1 } else { 4 })),
                    ];
                    return (row.clone(), vec![row]);
                }
                let row = vec![("id", Cell::I64(11))];
                let values = if eligible { vec![row.clone()] } else { vec![] };
                (row, values)
            })
            .await;
            assert_eq!(
                claim_embedded_chat_dispatch(&fixture.mysql, "tasks_0007", "subtasks_0007", 42, 11)
                    .await
                    .unwrap(),
                active && eligible
            );
            let queries = fixture.queries();
            assert!(queries[0].contains("FROM tasks_0007"));
            assert!(queries[0].ends_with("FOR UPDATE"));
            if active || claimed {
                assert!(queries[1].contains("AND status IN ('PENDING','RUNNING') FOR UPDATE"));
            }
            if active && eligible {
                assert!(queries[2].contains("UPDATE subtasks_0007 SET result=JSON_SET("));
                assert!(queries[2].contains("$._embedded_chat_dispatch"));
                assert!(!queries[2].contains("executor_name"));
                assert!(!queries[2].contains("SET status"));
            }
            if claimed && eligible {
                assert!(queries[2].contains("UPDATE tasks_0007 SET json=JSON_SET("));
                assert!(queries[2].contains("$._project_deletion_claim.blocked_chat_dispatch"));
            }
            assert_eq!(
                queries.len(),
                if !active && !claimed {
                    1
                } else if eligible {
                    3
                } else {
                    2
                }
            );
        }
    }

    #[tokio::test]
    async fn subscription_starts_assistant_before_reloading_the_latest_turn() {
        let fixture = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![vec![]]);
            }
            let row = if sql.contains("FROM tasks_0007") {
                vec![
                    ("id", Cell::I64(42)),
                    ("user_id", Cell::I64(7)),
                    ("kind", Cell::Text("Task".into())),
                    ("name", Cell::Text("example".into())),
                    ("namespace", Cell::Text("default".into())),
                    (
                        "json",
                        Cell::Text(
                            serde_json::json!({"spec":{},"status":{"status":"PENDING"}})
                                .to_string(),
                        ),
                    ),
                    ("is_active", Cell::I64(2)),
                ]
            } else if sql.contains("subtask_contexts") || sql.contains("message_id DESC") {
                vec![("id", Cell::I64(11))]
            } else {
                vec![
                    ("id", Cell::I64(11)),
                    ("user_id", Cell::I64(7)),
                    ("task_id", Cell::I64(42)),
                    ("team_id", Cell::I64(3)),
                    ("title", Cell::Null),
                    ("bot_ids", Cell::Null),
                    ("role", Cell::Text("ASSISTANT".into())),
                    ("namespace", Cell::Null),
                    ("executor", Cell::Null),
                    ("deleted", Cell::Null),
                    ("prompt", Cell::Null),
                    ("message_id", Cell::I64(9)),
                    ("parent_id", Cell::Null),
                    (
                        "status",
                        Cell::Text(
                            if sql.contains(" IN (") {
                                "RUNNING"
                            } else {
                                "PENDING"
                            }
                            .into(),
                        ),
                    ),
                    ("progress", Cell::I64(0)),
                    ("result", Cell::Null),
                    ("error", Cell::Null),
                    ("created_at", Cell::DateTime),
                ]
            };
            let absent = sql.contains("namespace != 'system'") || sql.contains("subtask_contexts");
            let rows = if absent { vec![] } else { vec![row.clone()] };
            (row, rows)
        })
        .await;
        let mysql = &fixture.mysql;
        let start = mysql
            .with_transaction(async |tx| start_assistant(tx, "subtasks_0007", 42, 11, 7).await)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(start.metric.unwrap().subtask_id, 11);
        assert!(
            mysql
                .with_transaction(async |tx| refresh_parent(
                    tx,
                    "tasks_0007",
                    "subtasks_0007",
                    42,
                    11,
                    7,
                    None
                )
                .await)
                .await
                .unwrap()
        );
        let sql = fixture.queries();
        assert_eq!(sql.len(), 8);
        assert!(sql[0].contains("subtasks_0007.id = 11"));
        assert!(sql[1].starts_with("UPDATE subtasks_0007 SET status='RUNNING', updated_at="));
        assert!(sql[2].contains("tasks_0007.is_active IN (1, 2)"));
        assert!(sql[3].contains("tasks_0007.user_id = "));
        assert!(sql[4].contains("message_id DESC"));
        assert!(sql[5].contains("subtasks_0007.id IN"));
        assert!(
            !sql.iter()
                .any(|query| query.contains("FROM subtask_contexts"))
        );
        assert!(sql[6].contains("namespace != 'system'"));
        assert!(sql[7].starts_with("UPDATE tasks_0007 SET json=") && sql[7].contains("RUNNING"));
        assert!(
            mysql
                .with_transaction(async |tx| start_assistant(tx, "subtasks_0007", 42, 11, 8).await)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(fixture.queries().len(), 9);
    }
}
