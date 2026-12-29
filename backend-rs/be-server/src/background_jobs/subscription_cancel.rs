// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cancel the previous turn before dispatching a bound subscription.
use super::model;
use crate::task_store::TaskStore;
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_task_store::{
    projection::task_column,
    task_store::{
        MessageEditOwnership, active_task_projection_statement,
        owner_matches_task_id_labeled_statement, subtask_projection,
    },
};

fn sql_time(now: chrono::DateTime<chrono::Local>) -> String {
    model::iso(now.naive_local()).replace('T', " ")
}

async fn cancel_executor(
    optional_redis: Option<&RedisService>,
    task: i64,
    user: i64,
    running: MysqlRow,
) -> Result<()> {
    let subtask = running.get_at::<i64>(0)?;
    let executor = running.get_at::<Option<String>>(8)?.unwrap_or_default();
    if let Some(device) = executor.strip_prefix("device-") {
        if let Some(redis) = optional_redis {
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
        wegent_execution_runtime::stream_state::cancel_stream(optional_redis, subtask).await;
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

pub(crate) async fn cancel_task(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task: i64,
    user: i64,
) -> Result<bool> {
    // A legacy task can have migrated to its owner's shard while its subtasks
    // remain in the base table. Resolve the pair independently of the caller.
    let tables = task_store.message_edit_tables(task).await?;
    let Some(row): Option<MysqlRow> = mysql
        .fetch_optional(
            active_task_projection_statement(&tables.tasks).replace('?', &task.to_string()),
            (),
        )
        .await?
    else {
        return Ok(false);
    };
    if task_column::<i64>(&row, "user_id") != Some(user) {
        return Ok(false);
    }
    let value = task_column::<Json<Value>>(&row, "json")
        .context("Task has no CRD")?
        .0;
    let subtask_table = task_store.cleanup_subtask_table(task);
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
            let owner: Option<MysqlRow> = mysql.fetch_optional(sql, ()).await?;
            if owner.is_none() {
                return Ok(false);
            }
            String::new()
        }
    };
    if let Some(running) = mysql
        .fetch_optional(format!("{select}{ownership} \n LIMIT 1"), ())
        .await?
    {
        cancel_executor(redis, task, user, running).await?;
    }
    let update = task_update(&tables.tasks, task, value).await?;
    let completed = sql_time(chrono::Local::now());
    let updated = sql_time(chrono::Local::now());
    mysql.with_transaction(async |tx| {
        // The store collects previous failures for metrics, then synchronizes
        // affected identities before flushing the pending Task document.
        let _: Vec<MysqlRow> = tx.fetch_all(format!("{select} AND {table}.`role` = 'ASSISTANT' AND {table}.status = 'FAILED'"),()).await?;
        let _: Vec<MysqlRow> = tx.fetch_all(format!("SELECT {table}.id \nFROM {table} \nWHERE {filter}"),()).await?;
        tx.execute(format!("UPDATE {table} SET status='CANCELLED', progress=100, updated_at='{updated}', completed_at='{completed}' WHERE {filter}"),()).await?;
        if let Some(sql) = update {
            tx.execute(sql, ()).await?;
        }
        Ok(())
    }).await?;
    Ok(true)
}
