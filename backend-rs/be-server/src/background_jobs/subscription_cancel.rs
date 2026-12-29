// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cancel the previous turn before dispatching a bound subscription.
use super::super::stop::Stop;
use super::{context, model};
use crate::transaction_outcome::{self, Completion};
use crate::{background_jobs::BackgroundJobsClient, task_store::TaskStore};
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_task_store::{
    projection::task_column,
    task_store::{
        MessageEditOwnership, owner_matches_task_id_labeled_statement,
        task_for_update_first_statement,
    },
    task_store_subscription_reads::session_start_message_id,
};

fn sql_time(now: chrono::DateTime<chrono::Local>) -> String {
    model::iso(now.naive_local()).replace('T', " ")
}

fn verify_cancellation_state(expected: &Value, current: &Value) -> Result<()> {
    let status = current["status"]["status"].as_str();
    if status == Some("CANCELLING") {
        anyhow::ensure!(
            wegent_task_mutations::device_cancellation_is_stale(
                &current["status"]["updatedAt"],
                chrono::Local::now(),
            ),
            "subscription task cancellation is still in progress"
        );
    }
    if expected["status"]["status"] == "CANCELLING"
        && matches!(status, Some("RUNNING" | "PENDING" | "CANCELLING"))
    {
        anyhow::ensure!(
            expected["status"] == current["status"],
            "subscription task changed during cancellation recovery"
        );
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
    jobs: &BackgroundJobsClient,
    task: i64,
    user: i64,
) -> Result<bool> {
    cancel_scoped_task(
        mysql,
        redis,
        task_store,
        jobs,
        task,
        user,
        CancellationScope::Task,
    )
    .await
}

pub(super) enum CancellationScope<'a> {
    Task,
    Execution(i64),
    Placement(&'a Value, &'a context::ContextData),
}

pub(super) async fn cancel_scoped_task(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    jobs: &BackgroundJobsClient,
    task: i64,
    user: i64,
    scope: CancellationScope<'_>,
) -> Result<bool> {
    // A legacy task can have migrated to its owner's shard while its subtasks
    // remain in the base table. Resolve the pair independently of the caller.
    let tables = task_store.message_edit_tables(task).await?;
    let subtask_table = task_store.cleanup_subtask_table(task);
    let table = subtask_table.as_str();
    let filter = format!("{table}.task_id = {task} AND {table}.status IN ('PENDING', 'RUNNING')");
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
    let cancellation = transaction_outcome::run(mysql, async |tx| {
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
                verify_cancellation_state(expected, &value)?;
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
        // A pending assistant may inherit an executor name before binding.
        // Cancelling it in SQL prevents binding, so no device receipt can arrive.
        let active: Option<(i64, Option<String>, String)> = tx.fetch_optional(format!(
            "SELECT id, executor_name, status FROM {table} WHERE {filter} \
             {ownership} AND {table}.`role`='ASSISTANT' ORDER BY {table}.message_id DESC LIMIT 1 FOR UPDATE"
        ), ()).await?;
        let stop = active.filter(|(_, _, status)| status == "RUNNING")
            .map(|(subtask, executor, _)| Stop {
                task, user, subtask, executor,
                attempt: wegent_execution_completion::delivery::device_attempt_id(&value, subtask),
            });
        let update = task_update(&tables.tasks, task, value).await?;
        let completed = sql_time(chrono::Local::now());
        let updated = sql_time(chrono::Local::now());
        tx.execute(format!("UPDATE {table} SET status='CANCELLED', progress=100, updated_at='{updated}', completed_at='{completed}' WHERE {filter}"),()).await?;
        if let Some(sql) = update {
            tx.execute(sql, ()).await?;
        }
        if let Some(stop) = &stop {
            stop.schedule(jobs).await?;
        }
        Ok(Completion::Commit(Some(stop)))
    }, || anyhow::anyhow!("subscription task cancellation failed")).await?;
    let Some(running) = cancellation else {
        return Ok(false);
    };
    if let Some(stop) = running
        && let Err(error) = stop.send(redis).await
    {
        tracing::warn!(%error, task, "subscription cancellation queued for redelivery");
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_stale_cancellation_can_resume_without_cancelling_a_new_turn() {
        let stale = json!({"status":{"status":"CANCELLING","updatedAt":"2000-01-01T00:00:00"}});
        let fresh =
            json!({"status":{"status":"CANCELLING","updatedAt":chrono::Local::now().to_rfc3339()}});
        let running = json!({"status":{"status":"RUNNING"}});
        let cancelled = json!({"status":{"status":"CANCELLED"}});
        assert!(verify_cancellation_state(&stale, &stale).is_ok());
        assert!(verify_cancellation_state(&stale, &fresh).is_err());
        assert!(verify_cancellation_state(&stale, &running).is_err());
        assert!(verify_cancellation_state(&stale, &cancelled).is_ok());
    }

    #[test]
    fn an_older_subscription_execution_cannot_cancel_the_new_placement() {
        let task = json!({"metadata": {"labels": {
            "backgroundExecutionId": "42", "subscriptionSessionStartMessageId": "13"
        }}});
        assert!(!context::execution_owns_placement(&task, 41));
        assert!(context::execution_owns_placement(&task, 42));
    }
}
