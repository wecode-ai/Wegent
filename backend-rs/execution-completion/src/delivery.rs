// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist outstanding delivery alongside the terminal transition in Task metadata.
use std::future::Future;
use std::time::Duration;

use brz_mysql::{Mysql, MysqlResult};
use brz_redis::{ErrorKind, Redis, RedisError, RedisService, SetExpiration, SetOptions};
use serde_json::Value;

use super::{CompletionStore, LeaseReceipt, lease_receipt::accepted_owner, persist};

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

pub(super) fn labels(task: &mut Value) -> &mut Value {
    &mut task["metadata"]["labels"]
}

pub async fn acknowledge_delivery<M: Mysql, R: brz_redis::Redis>(
    ctx: &CompletionStore<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    delivery: Delivery<'_>,
) -> MysqlResult<()> {
    persist::acknowledge_delivery(ctx, task_id, subtask_id, delivery).await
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
    with_owned_lease_then(
        redis,
        key,
        |_| dependency(),
        accepted,
        work,
        |value| std::future::ready(Ok(value)),
    )
    .await
}

#[derive(Debug)]
pub enum LeaseFailure {
    Acquisition,
    OwnershipLost,
    Renewal(ErrorKind),
}

/// Stop renewing before an atomic handoff. The receiver must compare and
/// replace the owner before acting. The final compare-and-delete then only
/// releases leases that were never claimed by the receiver.
pub async fn with_owned_lease_then<R, T, U, E, F, G>(
    redis: &R,
    key: &str,
    dependency: impl Fn(LeaseFailure) -> E,
    accepted: Option<fn() -> T>,
    work: impl FnOnce(LeaseReceipt) -> F,
    handoff: impl FnOnce(U) -> G,
) -> Result<T, E>
where
    R: Redis,
    F: Future<Output = Result<U, E>>,
    G: Future<Output = Result<T, E>>,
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
                            return Err(dependency(LeaseFailure::Acquisition));
                        }
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(dependency(LeaseFailure::Acquisition));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => {
                tracing::warn!(%error, key, "delivery lock unavailable");
                return Err(dependency(LeaseFailure::Acquisition));
            }
        }
    }
    let receipt = LeaseReceipt::new(key, token);
    let result = match run_with_owned_lease(redis, &receipt, LEASE_MS, dependency, work).await {
        Ok(value) => handoff(value).await,
        Err(error) => Err(error),
    };
    if let Err(error) = receipt.release(redis).await {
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
    let result =
        run_with_owned_lease(redis, &receipt, lease_ms, |_| lease_lost(), |_| work()).await;
    let released = receipt.release(redis).await;
    let result = result?;
    if !released? {
        return Err(lease_lost());
    }
    Ok(Some(result))
}

async fn run_with_owned_lease<R, T, E, W, F>(
    redis: &R,
    receipt: &LeaseReceipt,
    lease_ms: u64,
    renewal_error: impl Fn(LeaseFailure) -> E,
    work: W,
) -> Result<T, E>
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
    let work = work(receipt.clone());
    tokio::pin!(work);
    loop {
        tokio::select! {
            result = &mut work => break result,
            _ = renewal.tick() => {
                let failure = match receipt.renew(redis, lease_ms).await {
                    Ok(true) => continue,
                    Ok(false) => LeaseFailure::OwnershipLost,
                    Err(error) => LeaseFailure::Renewal(error.kind()),
                };
                break Err(renewal_error(failure));
            }
        }
    }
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
