// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cancel only the current device turn. Always lock the task before the latest assistant.
use super::*;
use wegent_task_store::{
    projection::task_column,
    task_store_edit::{MessageEditTables, task_for_update_statement},
    task_store_statements::subtask_projection,
};

enum Action {
    Already,
    Finalized,
    Deliver(i64, i64),
    Recover(i64),
}

fn stale(updated: &Value, now: chrono::DateTime<Local>) -> bool {
    let Some(raw) = updated.as_str() else {
        return false;
    };
    let age = if let Ok(time) = chrono::DateTime::parse_from_rfc3339(raw) {
        now.signed_duration_since(time)
    } else if let Ok(time) = raw.parse::<NaiveDateTime>() {
        now.naive_local() - time
    } else {
        return false;
    };
    let timeout = std::env::var("CANCELLING_STUCK_TIMEOUT_SECONDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1800);
    age > chrono::Duration::seconds(timeout)
}

async fn lock_task(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    id: i64,
) -> Result<Value, FastApiError> {
    let row: Option<MysqlRow> = tx
        .fetch_optional(task_for_update_statement(&tables.tasks), (id,))
        .await
        .map_err(internal)?;
    row.filter(|r| task_column::<i64>(r, "is_active") == Some(1))
        .and_then(|r| task_column::<Json<Value>>(&r, "json"))
        .map(|v| v.0)
        .filter(Value::is_object)
        .ok_or_else(|| FastApiError::not_found("Task not found"))
}

async fn latest(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    id: i64,
) -> Result<Option<(i64, MysqlRow)>, FastApiError> {
    let t = &tables.subtasks;
    let subtask:Option<i64>=tx.fetch_optional(format!("SELECT {t}.id AS {t}_id FROM {t} WHERE {t}.task_id = ? AND {t}.`role` = 'ASSISTANT' AND {t}.status IN ('PENDING', 'RUNNING') ORDER BY {t}.message_id DESC, {t}.id DESC LIMIT 1 FOR UPDATE"),(id,)).await.map_err(internal)?;
    let Some(subtask) = subtask else {
        return Ok(None);
    };
    let row: Option<MysqlRow> = tx
        .fetch_optional(
            format!(
                "SELECT {} FROM {t} WHERE {t}.id IN (?) FOR UPDATE",
                subtask_projection(t)
            ),
            (subtask,),
        )
        .await
        .map_err(internal)?;
    Ok(row.map(|r| (subtask, r)))
}

async fn write_task(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    id: i64,
    mut task: Value,
    done: bool,
) -> Result<(), FastApiError> {
    let now = Local::now();
    let updated = update_task::crd_timestamp(now);
    let payload = if done {
        let end = Local::now();
        task_crd::dump_on_cancel(&task, &updated, &update_task::crd_timestamp(end))
    } else {
        task["status"]["status"] = json!("CANCELLING");
        task["status"]["updatedAt"] = json!(updated);
        task["status"]["completedAt"] = Value::Null;
        task["status"]["errorMessage"] = json!("");
        python_dumps(&task)
    };
    let row_time = Local::now();
    tx.execute(
        update_task_on_cancel_statement(&tables.tasks, id, &payload, &sql_datetime(row_time)),
        (),
    )
    .await
    .map_err(internal)?;
    Ok(())
}

fn column(name: &str) -> Result<usize, FastApiError> {
    subtask_column_index(name).ok_or_else(FastApiError::internal)
}

fn cancelled_result(result: Option<Json<Value>>, partial: Option<String>) -> Value {
    let mut result = result
        .and_then(|v| v.0.as_object().cloned())
        .unwrap_or_default();
    if let Some(value) = partial {
        result.insert("value".into(), json!(value));
    }
    result.entry("value").or_insert(json!(""));
    Value::Object(result)
}

async fn finalize(
    state: &TaskMutationsState,
    tables: &MessageEditTables,
    id: i64,
    expected: i64,
) -> Result<bool, FastApiError> {
    let partial = match &state.views.redis {
        Some(redis) => {
            wegent_execution_runtime::session::get_streaming_content(redis, expected).await
        }
        None => None,
    };
    let saved = transaction_outcome::run(
        &state.views.mysql,
        async |tx| {
            let task = lock_task(tx, tables, id).await?;
            if task["status"]["status"] != "CANCELLING" {
                return Ok(Completion::Rollback(None));
            }
            let Some((subtask, row)) = latest(tx, tables, id).await? else {
                return Ok(Completion::Rollback(None));
            };
            if subtask != expected {
                return Ok(Completion::Rollback(None));
            }
            let user: i64 = row.get_at(column("user_id")?).map_err(internal)?;
            let created: Option<NaiveDateTime> =
                row.get_at(column("created_at")?).map_err(internal)?;
            let result = cancelled_result(
                row.get_at(column("result")?).map_err(internal)?,
                partial.clone(),
            );
            let end = Local::now();
            let updated = Local::now();
            tx.execute(
                update_subtask_on_cancel_statement(
                    &tables.subtasks,
                    expected,
                    &python_dumps(&result),
                    &sql_datetime(updated),
                    &sql_datetime(end),
                ),
                (),
            )
            .await
            .map_err(internal)?;
            write_task(tx, tables, id, task, true).await?;
            Ok(Completion::Commit(Some((
                user,
                result,
                created,
                updated.naive_local(),
            ))))
        },
        FastApiError::internal,
    )
    .await?;
    let Some((user, result, created, updated)) = saved else {
        return Ok(false);
    };
    publish_subtask_metric(state, expected, created, Some(&result), updated).await;
    if let Some(publisher) = state.cancelled_tasks.upgrade() {
        publisher.publish_cancelled(id, expected, user).await;
        publisher.device_cancel_callback(id, expected, result).await;
    }
    Ok(true)
}

pub(super) async fn cancel(
    state: &TaskMutationsState,
    id: i64,
    device: &str,
) -> Result<TaskCancelResponse, FastApiError> {
    let tables = state
        .views
        .task_store
        .message_edit_tables(id)
        .await
        .map_err(internal)?;
    let action = transaction_outcome::run(
        &state.views.mysql,
        async |tx| {
            let task = lock_task(tx, &tables, id).await?;
            let status = task["status"]["status"].as_str().ok_or_else(|| {
                FastApiError::detail(StatusCode::BAD_REQUEST, "Task status is unavailable")
            })?;
            if !matches!(status, "PENDING" | "RUNNING" | "CANCELLING") {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    format!("Task is already {}, cannot cancel", status.to_lowercase()),
                ));
            }
            if status == "CANCELLING" && !stale(&task["status"]["updatedAt"], Local::now()) {
                return Ok(Completion::Rollback(Action::Already));
            }
            let Some((subtask, row)) = latest(tx, &tables, id).await? else {
                write_task(tx, &tables, id, task, true).await?;
                return Ok(Completion::Commit(Action::Finalized));
            };
            if status == "CANCELLING" {
                return Ok(Completion::Rollback(Action::Recover(subtask)));
            }
            let user: i64 = row.get_at(column("user_id")?).map_err(internal)?;
            write_task(tx, &tables, id, task, false).await?;
            Ok(Completion::Commit(Action::Deliver(subtask, user)))
        },
        FastApiError::internal,
    )
    .await?;
    let finalized = TaskCancelResponse {
        message: "Task cancellation finalized",
        status: "CANCELLED",
    };
    match action {
        Action::Already => Ok(TaskCancelResponse::already_cancelling()),
        Action::Finalized => Ok(finalized),
        Action::Recover(subtask) => {
            if finalize(state, &tables, id, subtask).await.unwrap_or(false) {
                Ok(finalized)
            } else {
                Ok(TaskCancelResponse::already_cancelling())
            }
        }
        Action::Deliver(subtask, user) => {
            let missed = match state
                .views
                .task_store
                .streaming_subtask_by_id(subtask)
                .await
            {
                Ok(Some(row)) if row.task_id == id && row.status == "RUNNING" => {
                    match state.cancelled_tasks.upgrade() {
                        Some(p) => {
                            !p.send_device_cancel(id, subtask, user, device.to_owned())
                                .await
                        }
                        None => true,
                    }
                }
                Ok(Some(row)) => row.task_id == id && row.status == "PENDING",
                Ok(None) => false,
                Err(_) => true,
            };
            if missed && let Err(error) = finalize(state, &tables, id, subtask).await {
                warn!(?error, id, subtask, "device cancellation recovery failed");
            }
            Ok(TaskCancelResponse {
                message: "Cancel request accepted",
                status: "CANCELLING",
            })
        }
    }
}

#[test]
fn cancellation_preserves_result_fields_and_partial_output() {
    let prior = || Some(Json(json!({"value":"before","other":1})));
    assert_eq!(
        cancelled_result(prior(), Some("stream".into())),
        json!({"value":"stream","other":1})
    );
    assert_eq!(cancelled_result(prior(), None)["value"], "before");
    assert_eq!(cancelled_result(None, None), json!({"value":""}));
}
#[test]
fn invalid_or_fresh_timestamp_does_not_steal_the_turn() {
    let now = Local::now();
    assert!(!stale(&Value::Null, now));
    assert!(!stale(&json!("invalid"), now));
    assert!(!stale(
        &json!(now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)),
        now
    ));
}
