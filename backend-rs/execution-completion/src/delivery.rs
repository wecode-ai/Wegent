// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist outstanding delivery alongside the terminal transition in Task metadata.
use std::future::Future;
use std::time::Duration;

use brz_mysql::{Json, Mysql, MysqlResult, MysqlTransaction};
use brz_redis::{
    ErrorKind, Redis, RedisError, RedisResult, RedisService, SetExpiration, SetOptions,
};
use serde_json::{Value, json};
use wegent_python_compat::py_json::python_dumps;

use super::{
    CompletionStore, LeaseReceipt, lease_receipt::accepted_owner,
    persist::persist_status::lock_task, task_column,
};

#[derive(Clone, Copy)]
pub struct DeviceStream<'a> {
    pub owner: i64,
    pub devices: [Option<&'a str>; 3],
    pub attempt: &'a str,
}

pub fn device_attempt_id(task: &Value, subtask_id: i64) -> String {
    let initial = subtask_id.to_string();
    task["status"]["executionAttempts"]
        .get(&initial)
        .and_then(Value::as_str)
        .map_or(initial, str::to_owned)
}

impl DeviceStream<'_> {
    pub fn matches(
        self,
        task: &Value,
        subtask_id: i64,
        namespace: Option<&str>,
        executor: Option<&str>,
    ) -> bool {
        namespace == Some(format!("user-{}", self.owner).as_str())
            && executor
                .and_then(|name| name.strip_prefix("device-"))
                .is_some_and(|id| !id.is_empty() && self.devices.contains(&Some(id)))
            && self.attempt == device_attempt_id(task, subtask_id)
    }
}

#[derive(Clone, Copy)]
pub enum Delivery<'a> {
    Callback,
    Device(DeviceStream<'a>),
}

impl Delivery<'_> {
    fn name(self) -> &'static str {
        match self {
            Self::Callback => "callback",
            Self::Device(_) => "device",
        }
    }

    pub fn label(self, subtask_id: i64) -> String {
        format!("terminal-delivery-{}-{subtask_id}", self.name())
    }
}

pub use wegent_execution_runtime::delivery::{notification_key, publish_once};

pub(super) struct PendingDelivery<'a> {
    pub(super) delivery: Delivery<'a>,
    pub(super) source: Option<&'a Value>,
    pub(super) snapshot: Option<&'a str>,
}

impl PendingDelivery<'_> {
    pub(super) fn marker(&self, advance: bool) -> Value {
        let kind = if advance { "advance" } else { "notify" };
        match self.source {
            Some(source) => json!({"kind": kind, "event": source}).to_string().into(),
            None => json!(kind),
        }
    }
}

impl Delivery<'_> {
    pub(super) fn snapshot_label(self, subtask_id: i64) -> String {
        format!("{}-snapshot", self.label(subtask_id))
    }
}

pub(super) fn labels(task: &mut Value) -> &mut Value {
    &mut task["metadata"]["labels"]
}

pub async fn acknowledge_delivery<M: Mysql, R: brz_redis::Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    delivery: Delivery<'_>,
) -> MysqlResult<()> {
    let (task_table, _) = super::resolve_tables(ctx.task_store, ctx.tables, task_id).await?;
    let mysql = ctx
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            task_id as u64,
        ));
    mysql
        .with_transaction(async |transaction| {
            let Some(task) = lock_task(transaction, &task_table, task_id).await? else {
                return Ok(());
            };
            let Some(Json(mut task)) = task_column::<Json<Value>>(&task, "json") else {
                return Ok(());
            };
            if let Delivery::Device(stream) = delivery
                && stream.attempt != device_attempt_id(&task, subtask_id)
            {
                return Ok(());
            }
            let labels = labels(&mut task);
            if let Some(labels) = labels.as_object_mut()
                && labels.shift_remove(&delivery.label(subtask_id)).is_some()
            {
                if let Some(snapshot) = labels.shift_remove(&delivery.snapshot_label(subtask_id))
                    && let Some(snapshot) = snapshot.as_str()
                {
                    super::delivery_snapshot::remove(transaction, snapshot, task_id, subtask_id)
                        .await?;
                }
                transaction
                    .execute(
                        format!("UPDATE {task_table} SET json=? WHERE id=?"),
                        (python_dumps(&task), task_id),
                    )
                    .await?;
            }
            Ok(())
        })
        .await
}

/// One worker at a time delivers an attempt. The database marker survives a
/// failed request, while the renewable lease prevents concurrent replays.
pub async fn with_delivery_lock<T, E, F>(
    redis: &RedisService,
    subtask_id: i64,
    delivery: Delivery<'_>,
    dependency: impl Fn() -> E,
    work: impl FnOnce() -> F,
) -> Result<T, E>
where
    F: Future<Output = Result<T, E>>,
{
    with_owned_lease(
        redis,
        &delivery_lock_key(subtask_id, delivery),
        dependency,
        None,
        |_| work(),
    )
    .await
}

pub fn delivery_lock_key(subtask_id: i64, delivery: Delivery<'_>) -> String {
    match delivery {
        Delivery::Device(_) => device_delivery_lock_key(subtask_id),
        Delivery::Callback => format!("wegent:lock:{}", delivery.label(subtask_id)),
    }
}

pub fn device_delivery_lock_key(subtask_id: i64) -> String {
    format!("wegent:lock:terminal-delivery-device-{subtask_id}")
}

pub async fn with_owned_lease<R, T, E, W, F>(
    redis: &R,
    key: &str,
    dependency: impl Fn() -> E,
    accepted: Option<fn() -> T>,
    work: W,
) -> Result<T, E>
where
    R: Redis,
    W: FnOnce(LeaseReceipt) -> F,
    F: Future<Output = Result<T, E>>,
{
    const LEASE_MS: u64 = 30_000;
    let token = wegent_backend_persistence::redis_lock::lock_token();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Milliseconds(LEASE_MS))
        .if_absent();
    loop {
        match redis.set_with(key, token.as_str(), options).await {
            Ok(true) => break,
            Ok(false) => {
                if let Some(accepted) = accepted {
                    match accepted_owner(redis, key).await {
                        Ok(true) => return Ok(accepted()),
                        Ok(false) => {}
                        Err(error) => {
                            tracing::warn!(%error, key, "execution acceptance unavailable");
                            return Err(dependency());
                        }
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(dependency());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => {
                tracing::warn!(%error, key, "delivery lock unavailable");
                return Err(dependency());
            }
        }
    }
    let receipt = LeaseReceipt::new(key, token);
    let (result, released) = run_with_owned_lease(redis, receipt, LEASE_MS, dependency, work).await;
    if let Err(error) = released {
        tracing::warn!(%error, key, "delivery lock release failed");
    }
    result
}

/// Take a renewable lease without waiting for an existing owner.
pub(crate) async fn try_with_owned_lease<R, T, E, F>(
    redis: &R,
    key: &str,
    lease_ms: u64,
    work: impl FnOnce() -> F,
) -> Result<Option<T>, E>
where
    R: Redis,
    E: From<RedisError>,
    F: Future<Output = Result<T, E>>,
{
    let token = wegent_backend_persistence::redis_lock::lock_token();
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Milliseconds(lease_ms))
        .if_absent();
    if !redis.set_with(key, token.as_str(), options).await? {
        return Ok(None);
    }
    let lease_lost =
        || RedisError::new(ErrorKind::ClientError, "Redis lease ownership lost").into();
    let receipt = LeaseReceipt::new(key, token);
    let (result, released) =
        run_with_owned_lease(redis, receipt, lease_ms, lease_lost, |_| work()).await;
    let result = result?;
    if !released? {
        return Err(lease_lost());
    }
    Ok(Some(result))
}

async fn run_with_owned_lease<R, T, E, W, F>(
    redis: &R,
    receipt: LeaseReceipt,
    lease_ms: u64,
    renewal_error: impl Fn() -> E,
    work: W,
) -> (Result<T, E>, RedisResult<bool>)
where
    R: Redis,
    W: FnOnce(LeaseReceipt) -> F,
    F: Future<Output = Result<T, E>>,
{
    let renewal_interval = Duration::from_millis(lease_ms / 3);
    let mut renewal = tokio::time::interval_at(
        tokio::time::Instant::now() + renewal_interval,
        renewal_interval,
    );
    let result = {
        let work = work(receipt.clone());
        tokio::pin!(work);
        loop {
            tokio::select! {
                result = &mut work => break result,
                _ = renewal.tick() => {
                    if !matches!(receipt.renew(redis, lease_ms).await, Ok(true)) {
                        break Err(renewal_error());
                    }
                }
            }
        }
    };
    (result, receipt.release(redis).await)
}

#[cfg(test)]
mod device_stream_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redispatch_of_cancelled_subtask_rejects_late_terminal_and_replayed_ack() {
        let initial = json!({"status":{"status":"CANCELLED"}});
        let redispatched =
            json!({"status":{"status":"RUNNING","executionAttempts":{"73":"retry-1"}}});
        let legacy = DeviceStream {
            owner: 11,
            devices: [Some("device-route"), None, None],
            attempt: "73",
        };
        let current = DeviceStream {
            attempt: "retry-1",
            ..legacy
        };
        let namespace = Some("user-11");
        let executor = Some("device-device-route");
        assert!(legacy.matches(&initial, 73, namespace, executor));
        assert!(!legacy.matches(&redispatched, 73, namespace, executor));
        assert!(current.matches(&redispatched, 73, namespace, executor));
        assert!(!current.matches(&redispatched, 73, Some("user-12"), executor));
        assert!(!current.matches(&redispatched, 73, namespace, Some("device-other")));
        use wegent_execution_runtime::delivery::attempt_notification_key;
        let key = |attempt| attempt_notification_key(22, 73, "callback", attempt);
        assert_eq!(key(None), key(Some("73")));
        assert_ne!(key(Some("73")), key(Some("retry-1")));
    }
}
