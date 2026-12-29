// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Recover cancellation after a worker exits between SQL commit and delivery.
use super::BackgroundJobRegistry;
use crate::{background_jobs::BackgroundJobsClient, responses::dispatch::DispatchResources};
use anyhow::{Context, Result, ensure};
use brz_mysql::MysqlTransaction;
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

const JOB: &str = "app.tasks.subscription_tasks.cancel_turn";

#[derive(Serialize, Deserialize)]
pub(super) struct Stop {
    pub task: i64,
    pub user: i64,
    pub subtask: i64,
    pub executor: Option<String>,
    pub attempt: String,
}

fn receipt(task: i64, subtask: i64, attempt: &str) -> String {
    wegent_execution_runtime::delivery::attempt_notification_key(
        task,
        subtask,
        "subscription-stop",
        Some(attempt),
    )
}

pub(crate) async fn acknowledge(
    redis: &RedisService,
    task: i64,
    subtask: i64,
    attempt: &str,
) -> brz_redis::RedisResult<()> {
    redis
        .set_with(
            receipt(task, subtask, attempt),
            "1",
            SetOptions::default().with_expiration(SetExpiration::Seconds(86400)),
        )
        .await?;
    Ok(())
}

impl Stop {
    // Enqueue while holding the updated subtask lock. The recovery reader waits
    // for commit and ignores rollbacks. A fresh job id also covers SQL retries.
    pub(super) async fn schedule(&self, jobs: &BackgroundJobsClient) -> Result<()> {
        let result = jobs
            .submit(
                JOB,
                self,
                Some(Utc::now() + chrono::Duration::seconds(5)),
                None,
            )
            .await?;
        ensure!(
            matches!(result, brz_schedule::SubmitResult::Inserted),
            "stop recovery was not scheduled"
        );
        Ok(())
    }

    async fn committed(&self, app: &DispatchResources) -> Result<bool> {
        let tables = app
            .requests
            .task_store
            .message_edit_tables(self.task)
            .await?;
        let subtasks = app.requests.task_store.cleanup_subtask_table(self.task);
        let sql = format!(
            "SELECT JSON_UNQUOTE(JSON_EXTRACT(t.json, '$.status.executionAttempts.\"{}\"')) \
             FROM {} t STRAIGHT_JOIN {subtasks} s ON s.task_id=t.id \
             WHERE t.id=? AND t.user_id=? AND t.kind='Task' AND s.id=? \
             AND s.status='CANCELLED' AND s.executor_name <=> ? FOR UPDATE",
            self.subtask, tables.tasks
        );
        let row: Option<(Option<String>,)> = app
            .requests
            .mysql
            .with_transaction(async |tx| {
                tx.fetch_optional(
                    sql,
                    (self.task, self.user, self.subtask, self.executor.clone()),
                )
                .await
            })
            .await?;
        Ok(row.is_some_and(|(attempt,)| {
            attempt.unwrap_or_else(|| self.subtask.to_string()) == self.attempt
        }))
    }

    async fn recover(&self, app: &DispatchResources) -> Result<bool> {
        let redis = app
            .requests
            .redis
            .as_ref()
            .context("missing cancellation Redis")?;
        let key = receipt(self.task, self.subtask, &self.attempt);
        if redis.get::<_, String>(key).await?.is_some() || !self.committed(app).await? {
            return Ok(false);
        }
        self.send(Some(redis)).await?;
        Ok(self
            .executor
            .as_deref()
            .is_some_and(|name| name.starts_with("device-")))
    }

    pub(super) async fn send(&self, redis: Option<&RedisService>) -> Result<()> {
        let redis = redis.context("subscription cancellation requires Redis")?;
        if let Some(device) = self
            .executor
            .as_deref()
            .and_then(|name| name.strip_prefix("device-"))
        {
            let event = crate::socketio_emit::device_execution_message(
                "task:cancel",
                &json!({"task_id": self.task, "subtask_id": self.subtask, "execution_attempt_id": self.attempt}),
                "/local-executor",
                &format!("device:{}:{device}", self.user),
            );
            redis.publish("socketio", event).await?;
        } else {
            wegent_execution_runtime::stream_state::request_cancellation(redis, self.subtask)
                .await?;
            acknowledge(redis, self.task, self.subtask, &self.attempt).await?;
        }
        Ok(())
    }
}

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    app: Arc<DispatchResources>,
) -> Result<()> {
    registry.register(JOB, move |_, payload| {
        let app = app.clone();
        async move {
            let stop: Stop = serde_json::from_value(payload)?;
            ensure!(
                !stop.recover(&app).await?,
                "awaiting device terminal acknowledgement"
            );
            Ok(Value::Null)
        }
    })?;
    registry.max_failures(JOB, 10)
}

#[cfg(test)]
pub(crate) async fn verify_recovery(app: &DispatchResources) -> Result<()> {
    let redis = app.requests.redis.as_ref().unwrap();
    let stop = Stop {
        task: 12,
        user: 7,
        subtask: 43,
        executor: Some("device-old".into()),
        attempt: "43".into(),
    };
    let key = receipt(12, 43, "43");
    redis.del(&key).await?;
    app.requests
        .mysql
        .execute(
            "UPDATE subtasks SET executor_name='device-old', status='RUNNING' WHERE id=43",
            (),
        )
        .await?;
    assert!(
        !stop.recover(app).await?,
        "a rolled back cancellation must not send"
    );
    // Simulate losing the original worker immediately after commit.
    app.requests
        .mysql
        .execute("UPDATE subtasks SET status='CANCELLED' WHERE id=43", ())
        .await?;
    let mut listener = redis.subscribe("socketio").await?;
    assert!(stop.recover(app).await?);
    let message = tokio::time::timeout(std::time::Duration::from_secs(2), listener.next_message())
        .await??
        .context("missing cancellation")?;
    let event: Value = serde_json::from_slice(&message.payload)?;
    assert_eq!(event["event"], "task:cancel");
    assert_eq!(event["room"], "device:7:old");
    assert_eq!(event["data"][0]["subtask_id"], 43);
    assert_eq!(event["data"][0]["execution_attempt_id"], "43");
    acknowledge(redis, 12, 43, "43").await?;
    assert!(!stop.recover(app).await?, "acknowledgement ends redelivery");
    redis.del(key).await?;
    app.requests
        .mysql
        .execute("UPDATE subtasks SET executor_name=NULL WHERE id=43", ())
        .await?;
    Ok(())
}
