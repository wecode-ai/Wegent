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
use brz_mysql::{Json, MysqlRow, MysqlTransaction, MysqlTransactionService};
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_task_store::{
    projection::task_column,
    task_store::{MessageEditOwnership, task_for_update_first_statement},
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

pub(in super::super) enum CancellationScope<'a> {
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
    let target = CancellationTarget::resolve(task_store.as_ref(), task, user).await?;
    let cancel = transaction_outcome::run(
        mysql,
        async |tx| {
            let Some(task) = target.lock_on(tx, scope).await? else {
                return Ok(Completion::Rollback(None));
            };
            let stop = target.cancel_locked(tx, task).await?;
            if let Some(stop) = &stop {
                stop.schedule(jobs).await?;
            }
            Ok(Completion::Commit(Some(stop)))
        },
        || anyhow::anyhow!("subscription task cancellation failed"),
    )
    .await?;
    let Some(stop) = cancel else {
        return Ok(false);
    };
    send_stop(stop, redis).await;
    Ok(true)
}

pub(in super::super) async fn send_stop(stop: Option<Stop>, redis: Option<&RedisService>) {
    if let Some(stop) = stop
        && let Err(error) = stop.send(redis).await
    {
        tracing::warn!(%error, task = stop.task, "subscription cancellation queued for redelivery");
    }
}

pub(in super::super) struct CancellationTarget {
    tables: wegent_task_store::task_store::MessageEditTables,
    subtasks: String,
    task: i64,
    user: i64,
}

impl CancellationTarget {
    pub(in super::super) async fn resolve(
        store: &dyn TaskStore,
        task: i64,
        user: i64,
    ) -> Result<Self> {
        // A legacy task can migrate while its subtasks remain in the base table.
        Ok(Self {
            tables: store.message_edit_tables(task).await?,
            subtasks: store.cleanup_subtask_table(task),
            task,
            user,
        })
    }

    pub(in super::super) async fn lock_on(
        &self,
        tx: &mut MysqlTransactionService,
        scope: CancellationScope<'_>,
    ) -> Result<Option<Value>> {
        let Self {
            tables, task, user, ..
        } = self;
        let (task, user) = (*task, *user);
        let Some(row): Option<MysqlRow> = tx
            .fetch_optional(task_for_update_first_statement(&tables.tasks), (task,))
            .await?
        else {
            return Ok(None);
        };
        if task_column::<i64>(&row, "user_id") != Some(user)
            || task_column::<String>(&row, "kind").as_deref() != Some("Task")
            || !matches!(task_column::<i64>(&row, "is_active"), Some(1 | 2))
        {
            return Ok(None);
        }
        let value = task_column::<Json<Value>>(&row, "json")
            .context("Task has no CRD")?
            .0;
        match scope {
            CancellationScope::Placement(expected, data) => {
                verify_cancellation_state(expected, &value)?;
                anyhow::ensure!(
                    session_start_message_id(expected) == session_start_message_id(&value)
                        && execution_label(expected) == execution_label(&value),
                    "subscription placement changed before cancellation"
                );
                if context::target_changed(&value, data.device.as_deref()) {
                    context::verify_execution_target(tx, data).await?;
                }
            }
            CancellationScope::Execution(id)
                if execution_label(&value)
                    .as_str()
                    .and_then(|id| id.parse().ok())
                    != Some(id) =>
            {
                return Ok(None);
            }
            _ => {}
        }
        Ok(Some(value))
    }

    pub(in super::super) async fn cancel_locked(
        &self,
        tx: &mut MysqlTransactionService,
        value: Value,
    ) -> Result<Option<Stop>> {
        let Self {
            tables,
            subtasks: table,
            task,
            user,
        } = self;
        let (task, user) = (*task, *user);
        let filter =
            format!("{table}.task_id = {task} AND {table}.status IN ('PENDING', 'RUNNING')");
        let ownership = match tables.ownership {
            MessageEditOwnership::StatementFilter => format!(
                " AND {table}.task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = {user})"
            ),
            MessageEditOwnership::OwnershipProbe => String::new(),
        };
        // A newer pending assistant must not hide the running assistant.
        // Pending rows are cancelled below without sending a device stop.
        let running: Option<(i64, Option<String>)> = tx
            .fetch_optional(
                format!(
                    "SELECT id, executor_name FROM {table} WHERE {table}.task_id = {task} \
             AND {table}.status='RUNNING' {ownership} AND {table}.`role`='ASSISTANT' \
             ORDER BY {table}.message_id DESC LIMIT 1 FOR UPDATE"
                ),
                (),
            )
            .await?;
        let stop = running.map(|(subtask, executor)| Stop {
            task,
            user,
            subtask,
            executor,
            attempt: wegent_execution_completion::delivery::device_attempt_id(&value, subtask),
        });
        let update = task_update(&tables.tasks, task, value).await?;
        let completed = sql_time(chrono::Local::now());
        let updated = sql_time(chrono::Local::now());
        tx.execute(format!("UPDATE {table} SET status='CANCELLED', progress=100, updated_at='{updated}', completed_at='{completed}' WHERE {filter}"),()).await?;
        if let Some(sql) = update {
            tx.execute(sql, ()).await?;
        }
        Ok(stop)
    }
}

fn execution_label(task: &Value) -> &Value {
    &task["metadata"]["labels"]["backgroundExecutionId"]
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
