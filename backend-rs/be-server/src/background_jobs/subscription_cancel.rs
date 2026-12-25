// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cancel the previous turn before dispatching a bound subscription.
use super::{AppState, context, model};
use crate::transaction_outcome::{self, Completion};
use anyhow::{Context, Result};
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_task_store::{
    projection::task_column,
    task_store::{
        MessageEditOwnership, owner_matches_task_id_labeled_statement, subtask_projection,
        task_for_update_first_statement,
    },
    task_store_subscription_reads::session_start_message_id,
};

fn sql_time(now: chrono::DateTime<chrono::Local>) -> String {
    model::iso(now.naive_local()).replace('T', " ")
}

async fn cancel_executor(app: &AppState, task: i64, user: i64, running: MysqlRow) -> Result<()> {
    let subtask = running.get_at::<i64>(0)?;
    let executor = running.get_at::<Option<String>>(8)?.unwrap_or_default();
    if let Some(device) = executor.strip_prefix("device-") {
        if let Some(redis) = app.redis.as_ref() {
            let event = crate::socketio_emit::device_execution_message(
                "task:cancel",
                &json!({"task_id": task, "subtask_id": subtask}),
                "/local-executor",
                &format!("device:{user}:{device}"),
            );
            if let Err(error) = redis.publish::<_, _>("socketio", event).await {
                tracing::warn!(%error, "subscription device cancellation publish failed");
            }
        }
    } else {
        wegent_execution_runtime::stream_state::cancel_stream(app.redis.as_ref(), subtask).await;
    }
    Ok(())
}

async fn task_update(table: &str, task: i64, mut value: Value) -> Result<Option<String>> {
    if matches!(
        value["status"]["status"].as_str(),
        Some("COMPLETED" | "FAILED" | "CANCELLED" | "DELETE")
    ) {
        return Ok(None);
    }
    if value["status"].is_object() {
        value["status"]["status"] = json!("CANCELLED");
        let updated = chrono::Local::now();
        let completed = chrono::Local::now();
        value["status"]["updatedAt"] = json!(model::iso(updated.naive_local()));
        value["status"]["completedAt"] = json!(model::iso(completed.naive_local()));
    }
    // MySQL's binary JSON order differs from TeamTaskRef's field order.
    // Task.model_dump(exclude_none=True) omits an unset team owner.
    if let Some(team) = value
        .pointer_mut("/spec/teamRef")
        .and_then(Value::as_object_mut)
        && let Some(owner) = team.shift_remove("user_id").filter(|v| !v.is_null())
    {
        team.insert("user_id".into(), owner);
    }
    let payload = quote_sql_literal(&wegent_task_mutations::dump_task_crd(&value));
    let updated = sql_time(chrono::Local::now());
    Ok(Some(format!(
        "UPDATE {table} SET json={payload}, updated_at='{updated}' WHERE {table}.id = {task}"
    )))
}

pub(crate) async fn cancel_task(app: &AppState, task: i64, user: i64) -> Result<bool> {
    cancel_scoped_task(app, task, user, CancellationScope::Task).await
}

pub(super) enum CancellationScope<'a> {
    Task,
    Execution(i64),
    Placement(&'a Value, &'a context::ContextData),
}

pub(super) async fn cancel_scoped_task(
    app: &AppState,
    task: i64,
    user: i64,
    scope: CancellationScope<'_>,
) -> Result<bool> {
    // A legacy task can have migrated to its owner's shard while its subtasks
    // remain in the base table. Resolve the pair independently of the caller.
    let tables = app.task_store.message_edit_tables(task).await?;
    let subtask_table = app.task_store.cleanup_subtask_table(task);
    let table = subtask_table.as_str();
    let filter = format!("{table}.task_id = {task} AND {table}.status IN ('PENDING', 'RUNNING')");
    let select = format!(
        "SELECT {} \nFROM {table} \nWHERE {filter}",
        subtask_projection(table)
    );
    let ownership = match tables.ownership {
        MessageEditOwnership::StatementFilter => format!(
            " AND {table}.task_id IN (SELECT tasks.id \nFROM tasks \nWHERE tasks.user_id = {user})"
        ),
        MessageEditOwnership::OwnershipProbe => {
            let sql = owner_matches_task_id_labeled_statement(&tables.tasks)
                .replacen('?', &task.to_string(), 1)
                .replacen('?', &user.to_string(), 1);
            let owner: Option<MysqlRow> = app.mysql.fetch_optional(sql, ()).await?;
            if owner.is_none() {
                return Ok(false);
            }
            String::new()
        }
    };
    let cancellation = transaction_outcome::run(&app.mysql, async |tx| {
        let Some(row): Option<MysqlRow> = tx
            .fetch_optional(task_for_update_first_statement(&tables.tasks), (task,))
            .await?
        else {
            return Ok(Completion::Rollback(None));
        };
        if task_column::<i64>(&row, "user_id") != Some(user)
            || task_column::<String>(&row, "kind").as_deref() != Some("Task")
            || !matches!(task_column::<i64>(&row, "is_active"), Some(1 | 2))
        {
            return Ok(Completion::Rollback(None));
        }
        let value = task_column::<Json<Value>>(&row, "json").context("Task has no CRD")?.0;
        match scope {
            CancellationScope::Placement(expected, data) => {
                anyhow::ensure!(
                    session_start_message_id(expected) == session_start_message_id(&value),
                    "subscription placement changed before cancellation"
                );
                if context::target_changed(&value, data.device.as_deref()) {
                    context::verify_execution_target(tx, data).await?;
                }
            }
            CancellationScope::Execution(id) if !context::execution_owns_placement(&value, id) => {
                return Ok(Completion::Rollback(None));
            }
            _ => {}
        }
        let running = tx.fetch_optional(format!("{select}{ownership} \n LIMIT 1"), ()).await?;
        let update = task_update(&tables.tasks, task, value).await?;
        let completed = sql_time(chrono::Local::now());
        let updated = sql_time(chrono::Local::now());
        tx.execute(format!("UPDATE {table} SET status='CANCELLED', progress=100, updated_at='{updated}', completed_at='{completed}' WHERE {filter}"),()).await?;
        if let Some(sql) = update {
            tx.execute(sql, ()).await?;
        }
        Ok(Completion::Commit(Some(running)))
    }, || anyhow::anyhow!("subscription task cancellation failed")).await?;
    let Some(running) = cancellation else {
        return Ok(false);
    };
    // The event targets only the subtask selected and cancelled inside the
    // transaction. Do not hold the task lock during Redis or runtime I/O.
    if let Some(running) = running {
        cancel_executor(app, task, user, running).await?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_subscription_execution_cannot_cancel_the_new_placement() {
        let task = json!({"metadata": {"labels": {
            "backgroundExecutionId": "42", "subscriptionSessionStartMessageId": "13"
        }}});
        assert!(!context::execution_owns_placement(&task, 41));
        assert!(context::execution_owns_placement(&task, 42));
    }
}
