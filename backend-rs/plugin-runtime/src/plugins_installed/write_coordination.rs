// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared protocol with Python's plugin-write coordinator. The lease only
//! covers this user's plugin writes; it never locks the `users` table.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use brz_mysql::{FromMysqlRow, Mysql, MysqlError, MysqlResult, MysqlTransaction};
use brz_redis::{Redis, SetExpiration, SetOptions};
use tokio::{sync::Notify, time::Instant};
use tracing::Instrument;

use crate::http_compat::FastApiError;

mod native;
mod scoped;
#[cfg(feature = "test-support")]
pub use native::NATIVE_LEASE_PROMOTION_SCRIPT;
pub(crate) use native::{
    NativeAdmissionError, NativeAdmissionTiming, NativeWriteAdmission, complete_native_write,
};
pub(super) use scoped::BatchLeasePoll;
pub(crate) use scoped::installation_write_revision;
pub(super) use scoped::{installation_scope, installed_write_name};

const LEASE_SECONDS: u64 = 180;
pub(super) const ACQUIRE_WAIT: Duration = Duration::from_secs(3);
/// redis-py `Lock.acquire`'s default `sleep` (`redis/lock.py`): a blocked
/// acquisition retries one `SET ... NX PX` every 100ms and gives up when the
/// next attempt would pass `blocking_timeout`. The recorded source lease
/// polls at this cadence, so matching it keeps the replayed attempt count and
/// phase identical to the recorded retry loop.
const ACQUIRE_RETRY: Duration = Duration::from_millis(100);
// A bounded operation avoids keeping a renewal task alive after cancellation.
// Business-record revision checks reject conflicting suspended writers.
pub(super) const OPERATION_BUDGET: Duration = Duration::from_secs(20);
/// redis-py `Lock.release`'s immutable Lua bytes, verbatim from
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, RELEASE_SHA};
const POLICY_QUERY: &str = "SELECT id, json, is_active FROM kinds WHERE user_id = ? AND kind = \
    'ConnectorAuthPolicy' AND namespace = 'plugin-auth' AND name = \
    'account' LIMIT 2";

pub(super) fn log_write_stage_error(
    error: &MysqlError,
    user_id: i64,
    operation: &'static str,
    stage: &'static str,
    started: Instant,
    deadline: Option<Instant>,
) {
    let elapsed = started.elapsed();
    let remaining = deadline.map(|end| end.saturating_duration_since(Instant::now()));
    // Fast contention is retried by the caller; never log each lease poll.
    if elapsed < Duration::from_millis(500)
        && remaining.is_none_or(|remaining| remaining > Duration::from_millis(100))
    {
        return;
    }
    tracing::warn!(
        %error,
        user_id,
        operation,
        stage,
        elapsed_ms = elapsed.as_millis() as u64,
        remaining_ms = ?remaining.map(|value| value.as_millis() as u64),
        "Plugin write coordination stage failed"
    );
}

pub struct PluginWriteLease<'a, R: Redis> {
    redis: &'a R,
    /// `None` when the source acquires no lease for an empty scope.
    key: Option<String>,
    token: Option<String>,
    user_id: i64,
    name: String,
    additional: Vec<(String, String)>,
    installations: Option<Vec<i64>>,
    /// Exact names in installation ID order for in-transaction account writes.
    scoped_names: Vec<String>,
    verify_timing: Option<VerifyTiming>,
    pub deadline: Instant,
}

#[derive(Default)]
struct VerifyTiming {
    micros: AtomicU64,
    calls: AtomicU64,
}

struct VerifyCall<'a> {
    timing: &'a VerifyTiming,
    started: Instant,
}

impl Drop for VerifyCall<'_> {
    fn drop(&mut self) {
        self.timing
            .micros
            .fetch_add(self.started.elapsed().as_micros() as u64, Ordering::Relaxed);
        self.timing.calls.fetch_add(1, Ordering::Relaxed);
    }
}

#[derive(Debug, FromMysqlRow)]
struct PolicyRow {
    id: i64,
    json: serde_json::Value,
    is_active: Option<bool>,
}

impl PolicyRow {
    fn revision(&self) -> MysqlResult<PluginWriteRevision> {
        Ok(PluginWriteRevision {
            id: self.id,
            revision: business_revision(&self.json)?,
        })
    }
}

/// The account policy revision only fences authentication decisions made
/// against the global automatic-authentication preference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PluginWriteRevision {
    id: i64,
    revision: i64,
}

pub(crate) fn business_revision(document: &serde_json::Value) -> MysqlResult<i64> {
    match document.get("spec").and_then(|spec| spec.get("revision")) {
        None => Ok(0),
        Some(value) => value
            .as_i64()
            .filter(|revision| *revision >= 0 && *revision < i64::MAX)
            .ok_or_else(|| coordination_error("plugin_write_conflict")),
    }
}

const TRACKER_CLOSED_BIT: usize = 1usize << (usize::BITS - 1);

/// Tracks cancellation-protected plugin write tasks owned by one runtime state
/// so shutdown can atomically close new admission and drain in-flight lease
/// cleanups before exit.
#[derive(Default)]
pub struct PluginWriteTracker {
    state: AtomicUsize,
    drained: Notify,
}

impl PluginWriteTracker {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn close(&self) {
        self.state.fetch_or(TRACKER_CLOSED_BIT, Ordering::AcqRel);
    }

    pub(super) fn try_enter(self: &Arc<Self>) -> Option<ActivePluginWriteGuard> {
        let mut current = self.state.load(Ordering::Acquire);
        loop {
            if current & TRACKER_CLOSED_BIT != 0 {
                return None;
            }
            let next = current.checked_add(1)?;
            if next & TRACKER_CLOSED_BIT != 0 {
                return None;
            }
            match self.state.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Some(ActivePluginWriteGuard {
                        _inner: Arc::new(ActivePluginWriteGuardInner {
                            tracker: Arc::clone(self),
                        }),
                    });
                }
                Err(observed) => current = observed,
            }
        }
    }

    /// Closes new write admission and waits up to `grace` for all in-flight
    /// cancellation-protected plugin writes to finish releasing their Redis
    /// write leases.
    pub async fn close_and_drain(&self, grace: Duration) -> bool {
        self.close();
        let deadline = Instant::now() + grace;
        loop {
            let notified = self.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if (self.state.load(Ordering::Acquire) & !TRACKER_CLOSED_BIT) == 0 {
                return true;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return (self.state.load(Ordering::Acquire) & !TRACKER_CLOSED_BIT) == 0;
            }
        }
    }
}

/// Shared admission lease owned by an in-flight plugin write. Clones keep the
/// same admitted lifetime alive for detached cleanup tasks without re-entering
/// the tracker after shutdown has closed new admission.
#[derive(Clone)]
pub(crate) struct ActivePluginWriteGuard {
    _inner: Arc<ActivePluginWriteGuardInner>,
}

struct ActivePluginWriteGuardInner {
    tracker: Arc<PluginWriteTracker>,
}

impl Drop for ActivePluginWriteGuardInner {
    fn drop(&mut self) {
        let prev = self.tracker.state.fetch_sub(1, Ordering::AcqRel);
        if (prev & !TRACKER_CLOSED_BIT) == 1 {
            self.tracker.drained.notify_waiters();
        }
    }
}

pub(super) struct GuardedFuture<T> {
    pub(super) future: std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'static>>,
    pub(super) _guard: ActivePluginWriteGuard,
}

impl<T> std::future::Future for GuardedFuture<T> {
    type Output = T;

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        self.future.as_mut().poll(cx)
    }
}

pub(crate) fn complete_plugin_write<T, F>(
    tracker: &Arc<PluginWriteTracker>,
    operation: F,
) -> impl std::future::Future<Output = MysqlResult<T>> + Send + 'static
where
    T: Send + 'static,
    F: std::future::Future<Output = MysqlResult<T>> + Send + 'static,
{
    let tracker = Arc::clone(tracker);
    async move {
        // Client cancellation must not drop the transaction before its lease is released.
        // Once shutdown closes the tracker, reject new writes before acquiring any lease.
        let guard = tracker
            .try_enter()
            .ok_or_else(|| coordination_error("plugin_write_unavailable"))?;
        let guarded = GuardedFuture {
            future: Box::pin(operation),
            _guard: guard,
        };
        tokio::spawn(guarded.in_current_span()).await.map_err(|_| {
            brz_mysql::MysqlError::InvalidQuery {
                reason: "plugin write task failed".into(),
            }
        })?
    }
}

impl<'a, R: Redis> PluginWriteLease<'a, R> {
    pub async fn acquire(redis: Option<&'a R>, user_id: i64) -> MysqlResult<Self> {
        let redis = redis.ok_or_else(|| coordination_error("plugin_write_unavailable"))?;
        let mut random = [0_u8; 16];
        getrandom::getrandom(&mut random)
            .map_err(|_| coordination_error("plugin_write_unavailable"))?;
        let token = random.iter().map(|byte| format!("{byte:02x}")).collect();
        Self::acquire_token(redis, user_id, token, ACQUIRE_WAIT).await
    }

    async fn acquire_token(
        redis: &'a R,
        user_id: i64,
        token: String,
        wait: Duration,
    ) -> MysqlResult<Self> {
        let one_attempt = wait.is_zero();
        let deadline = Instant::now()
            + if one_attempt {
                Duration::from_secs(1)
            } else {
                wait
            };
        Self::acquire_named_token(
            redis,
            user_id,
            "@account-policy",
            token,
            deadline,
            one_attempt,
        )
        .await
    }

    async fn acquire_named_token(
        redis: &'a R,
        user_id: i64,
        name: &str,
        token: String,
        acquire_deadline: Instant,
        one_attempt: bool,
    ) -> MysqlResult<Self> {
        let key = format!("wegent:plugin-write:{user_id}:{name}");
        loop {
            if Instant::now() >= acquire_deadline {
                return Err(coordination_error("plugin_write_busy"));
            }
            let result = tokio::time::timeout_at(
                acquire_deadline,
                redis.set_with(
                    key.as_str(),
                    token.as_str(),
                    SetOptions::default()
                        .if_absent()
                        .with_expiration(SetExpiration::Milliseconds(LEASE_SECONDS * 1000)),
                ),
            )
            .await;
            match result {
                Ok(Ok(true)) => {
                    let deadline = Instant::now() + OPERATION_BUDGET;
                    return Ok(Self {
                        redis,
                        key: Some(key),
                        token: Some(token),
                        user_id,
                        name: name.to_owned(),
                        additional: Vec::new(),
                        installations: None,
                        scoped_names: Vec::new(),
                        verify_timing: None,
                        deadline,
                    });
                }
                Ok(Ok(false)) => {}
                Ok(Err(_)) => return Err(coordination_error("plugin_write_unavailable")),
                Err(_) => {
                    tracing::warn!(
                        user_id,
                        plugin_scope = name,
                        outcome = "redis_reply_unknown",
                        "Plugin write SET did not complete before its acquisition deadline"
                    );
                    return Err(coordination_error("plugin_write_busy"));
                }
            }
            if one_attempt {
                return Err(coordination_error("plugin_write_busy"));
            }
            // `Lock.acquire` computes `next_try_at` after each failed attempt
            // and stops once that attempt would pass `stop_trying_at`.
            let next_try_at = Instant::now() + ACQUIRE_RETRY;
            if next_try_at > acquire_deadline {
                return Err(coordination_error("plugin_write_busy"));
            }
            tokio::time::sleep_until(next_try_at).await;
        }
    }

    pub(crate) async fn within_budget<F: std::future::Future>(
        &self,
        operation: F,
    ) -> Result<F::Output, tokio::time::error::Elapsed> {
        tokio::time::timeout_at(self.deadline, operation).await
    }

    async fn within_policy_budget<F: std::future::Future>(
        &self,
        operation: F,
    ) -> Result<F::Output, tokio::time::error::Elapsed> {
        self.within_budget(tokio::time::timeout(ACQUIRE_WAIT, operation))
            .await?
    }

    /// Create the real account policy in a short transaction under the lease.
    /// First creation has no database uniqueness guarantee if leases overlap;
    /// later reads reject duplicates instead of choosing an arbitrary parent.
    pub(crate) async fn ensure_policy<M: Mysql>(&self, mysql: &M) -> MysqlResult<()> {
        let bootstrap = if self.name != "@account-policy" {
            let ready = self
                .within_budget(mysql.with_transaction(async |tx| {
                    Ok(load_policy(tx, self.user_id)
                        .await?
                        .is_some_and(|row| row.is_active == Some(true)))
                }))
                .await
                .map_err(|_| coordination_error("plugin_write_busy"))??;
            if ready {
                return self.verify_owned().await;
            }
            Some(
                self.within_budget(Self::acquire(Some(self.redis), self.user_id))
                    .await
                    .map_err(|_| coordination_error("plugin_write_busy"))??,
            )
        } else {
            None
        };
        self.initialize_policy(mysql, bootstrap)
            .await
            .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))
    }

    async fn initialize_policy<M: Mysql>(
        &self,
        mysql: &M,
        bootstrap: Option<Self>,
    ) -> Result<MysqlResult<()>, tokio::time::error::Elapsed> {
        // A timeout can leave the COMMIT pending. In that case the bootstrap
        // lease expires instead of admitting another first-policy creator.
        let result = self
            .within_policy_budget(async {
                self.verify_policy_leases(bootstrap.as_ref()).await?;
                self.initialize_policy_row(mysql).await
            })
            .await?;
        if matches!(&result, Ok(_) | Err(MysqlError::InvalidQuery { .. }))
            && let Some(lease) = bootstrap
        {
            lease.release().await;
        }
        Ok(result)
    }

    async fn verify_policy_leases(&self, bootstrap: Option<&Self>) -> MysqlResult<()> {
        self.verify_owned().await?;
        if let Some(lease) = bootstrap {
            lease.verify_owned().await?;
        }
        Ok(())
    }

    async fn initialize_policy_row<M: Mysql>(&self, mysql: &M) -> MysqlResult<()> {
        mysql
            .with_transaction(async |transaction| {
                ensure_policy_in(transaction, self.user_id).await?;
                self.verify_owned().await
            })
            .await
    }

    /// Capture the fence from the readiness read. A concurrent policy change
    /// still fails the final validation in the READ COMMITTED transaction.
    pub(crate) async fn ensure_policy_on<T: MysqlTransaction>(
        &mut self,
        transaction: &mut T,
    ) -> MysqlResult<PluginWriteRevision> {
        if let Some(row) = load_policy(transaction, self.user_id)
            .await?
            .filter(|row| row.is_active == Some(true))
        {
            self.verify_owned().await?;
            return row.revision();
        }
        self.bootstrap_policy_on(transaction).await?;
        self.read_revision(transaction).await
    }

    async fn bootstrap_policy_on<T: MysqlTransaction>(
        &mut self,
        transaction: &mut T,
    ) -> MysqlResult<()> {
        if self.name != "@account-policy" {
            let bootstrap = Self::acquire(Some(self.redis), self.user_id).await?;
            self.include(bootstrap.for_installations(Vec::new()));
        }
        self.verify_owned().await?;
        ensure_policy_in(transaction, self.user_id).await?;
        self.verify_owned().await
    }

    /// Read before any installation state. An ordinary read creates no row
    /// lock; the final atomic update validates this transaction's snapshot.
    pub(crate) async fn read_revision<T: MysqlTransaction>(
        &self,
        transaction: &mut T,
    ) -> MysqlResult<PluginWriteRevision> {
        let row = load_policy(transaction, self.user_id)
            .await?
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
        if row.is_active != Some(true) {
            return Err(coordination_error("plugin_write_conflict"));
        }
        row.revision()
    }

    pub(crate) async fn validate_policy_revision<T: MysqlTransaction>(
        &self,
        transaction: &mut T,
        expected: PluginWriteRevision,
    ) -> MysqlResult<()> {
        transaction.execute(
            "UPDATE kinds SET json=json WHERE id=? AND user_id=? AND kind='ConnectorAuthPolicy' AND namespace='plugin-auth' AND name='account' AND is_active=1 AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)=?",
            (expected.id, self.user_id, expected.revision),
        ).await?;
        let current = self.read_revision(transaction).await?;
        if current != expected {
            return Err(coordination_error("plugin_write_conflict"));
        }
        self.verify_owned().await
    }

    pub(crate) fn track_verify_timing(&mut self) {
        self.verify_timing = Some(VerifyTiming::default());
    }

    pub(crate) fn verify_timing(&self) -> Option<(u64, u64)> {
        self.verify_timing.as_ref().map(|timing| {
            (
                timing.micros.load(Ordering::Relaxed) / 1000,
                timing.calls.load(Ordering::Relaxed),
            )
        })
    }

    pub(crate) fn is_account_policy_lease(&self) -> bool {
        self.name == "@account-policy"
    }

    pub async fn verify_owned(&self) -> MysqlResult<()> {
        if Instant::now() >= self.deadline {
            return Err(coordination_error("plugin_write_lease_lost"));
        }
        // Generic commands default to the primary. The typed GET reads a
        // replica, which can lag behind the SET that acquired this lease.
        for (key, token) in self
            .key
            .iter()
            .zip(self.token.iter())
            .chain(self.additional.iter().map(|(key, token)| (key, token)))
        {
            let mut get = brz_redis::cmd("GET");
            get.arg(key.as_str());
            let call = self.verify_timing.as_ref().map(|timing| VerifyCall {
                timing,
                started: Instant::now(),
            });
            let result = self
                .redis
                .command::<Option<brz_redis::RedisBytes>>(get)
                .await;
            drop(call);
            let current = result.map_err(|_| coordination_error("plugin_write_unavailable"))?;
            if current.is_none_or(|value| value.as_ref() != token.as_bytes()) {
                return Err(coordination_error("plugin_write_lease_lost"));
            }
        }
        Ok(())
    }

    /// Verify one named lease key against its token, like the source inner
    /// `acquire_plugin_write_locks(scopes)` re-check of an already-held key.
    /// A name this lease does not hold (the scopes are a subset in practice)
    /// verifies nothing, matching the source's no-op for an unheld identity.
    pub(crate) async fn verify_named(&self, name: &str) -> MysqlResult<()> {
        let key = format!("wegent:plugin-write:{}:{}", self.user_id, name);
        let token = self
            .key
            .as_ref()
            .zip(self.token.as_ref())
            .filter(|(held, _)| held.as_str() == key.as_str())
            .map(|(_, token)| token.as_str())
            .or_else(|| {
                self.additional
                    .iter()
                    .find(|(held, _)| held == &key)
                    .map(|(_, token)| token.as_str())
            });
        let Some(token) = token else {
            return Ok(());
        };
        let mut get = brz_redis::cmd("GET");
        get.arg(key.as_str());
        let current = self
            .redis
            .command::<Option<brz_redis::RedisBytes>>(get)
            .await
            .map_err(|_| coordination_error("plugin_write_unavailable"))?;
        if current.is_none_or(|value| value.as_ref() != token.as_bytes()) {
            return Err(coordination_error("plugin_write_lease_lost"));
        }
        Ok(())
    }

    pub async fn release(mut self) {
        let mut keys = self
            .key
            .take()
            .zip(self.token.take())
            .into_iter()
            .collect::<Vec<_>>();
        keys.append(&mut self.additional);
        for (key, token) in keys {
            Self::release_key(self.redis, self.user_id, &key, &token).await;
        }
    }

    async fn release_key(redis: &R, user_id: i64, key: &str, token: &str) {
        // redis-py `Script.__call__`: EVALSHA first, then load the same
        // canonical bytes with `SCRIPT LOAD` on NOSCRIPT and retry.
        let result = tokio::time::timeout(Duration::from_millis(500), async {
            let first = redis
                .evalsha::<_, _, _, i64>(RELEASE_SHA, [key], [token])
                .await;
            // redis-py only loads the script on NOSCRIPT; transport, NOAUTH,
            // BUSY and ordinary errors must not add commands.
            if first
                .as_ref()
                .err()
                .is_none_or(|error| error.kind() != brz_redis::ErrorKind::NoScript)
            {
                return first;
            }
            let mut load = brz_redis::cmd("SCRIPT");
            load.arg("LOAD").arg(RELEASE_SCRIPT);
            // Wait for the load reply before retrying; a lazy pipe would let
            // the retry race the load.
            if redis.command::<brz_redis::RedisBytes>(load).await.is_err() {
                return first;
            }
            redis
                .evalsha::<_, _, _, i64>(RELEASE_SHA, [key], [token])
                .await
        })
        .await;
        if !matches!(result, Ok(Ok(_))) {
            // Once committed, unlock failure must not turn success into an
            // error. Redis expiry bounds cleanup after failure/cancellation.
            tracing::warn!(user_id, "plugin write lease cleanup failed");
        }
    }
}

fn unique_policy(mut rows: Vec<PolicyRow>) -> MysqlResult<Option<PolicyRow>> {
    if rows.len() > 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let row = rows.pop();
    if let Some(row) = &row {
        if !row
            .json
            .get("spec")
            .is_some_and(serde_json::Value::is_object)
        {
            return Err(coordination_error("plugin_write_conflict"));
        }
        business_revision(&row.json)?;
    }
    Ok(row)
}

async fn load_policy<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
) -> MysqlResult<Option<PolicyRow>> {
    let result = unique_policy(transaction.fetch_all(POLICY_QUERY, (user_id,)).await?);
    if result.is_err() {
        tracing::warn!(user_id, "plugin write policy is invalid or duplicated");
    }
    result
}

async fn restore_policy<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    row: PolicyRow,
) -> MysqlResult<()> {
    if row.is_active == Some(true) {
        return Ok(());
    }
    let revision = business_revision(&row.json)?;
    let result = transaction
        .execute(
            "UPDATE kinds SET json = JSON_SET(json, '$.spec.revision', ?), \
             is_active = true, updated_at = NOW() WHERE id = ? AND user_id = ? \
             AND kind = 'ConnectorAuthPolicy' AND namespace = 'plugin-auth' \
             AND name = 'account' AND is_active IS false AND \
             COALESCE(JSON_EXTRACT(json, '$.spec.revision'), 0) = ?",
            (revision + 1, row.id, user_id, revision),
        )
        .await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

async fn ensure_policy_in<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
) -> MysqlResult<()> {
    if let Some(row) = load_policy(transaction, user_id).await? {
        return restore_policy(transaction, user_id, row).await;
    }
    transaction
        .execute(
            "INSERT INTO kinds (user_id, kind, namespace, name, json, is_active, \
             created_at, updated_at) VALUES (?, 'ConnectorAuthPolicy', \
             'plugin-auth', 'account', \
             '{\"spec\":{\"enabled\":true,\"revision\":0}}', true, NOW(), NOW())",
            (user_id,),
        )
        .await
        .map(|_| ())
}

pub(crate) fn coordination_error(code: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: code.to_string(),
    }
}

/// Whether one error is the source's `PluginWriteError` category.
///
/// `_prepare_plugins_for_registered_device` treats that category as a deferred
/// plugin sync and falls back to Skills/MCP-only desired state; every other
/// failure aborts the best-effort follow-up.
pub(crate) fn is_plugin_write_error(error: &MysqlError) -> bool {
    plugin_write_error_code(error).is_some()
}

pub fn plugin_write_error_code(error: &MysqlError) -> Option<&'static str> {
    let MysqlError::InvalidQuery { reason } = error else {
        return None;
    };
    match reason.as_str() {
        "plugin_write_busy" => Some("plugin_write_busy"),
        "plugin_write_unavailable" => Some("plugin_write_unavailable"),
        "plugin_write_lease_lost" => Some("plugin_write_lease_lost"),
        "plugin_write_conflict" => Some("plugin_write_conflict"),
        _ => None,
    }
}

/// Lease failures the source raises as an HTTP response rather than a 500.
pub(crate) fn is_lease_http_error(error: &MysqlError) -> bool {
    matches!(error, MysqlError::InvalidQuery { reason }
        if plugin_write_error_code(error).is_some() || reason == "installed_plugin_not_found")
}

pub(super) fn http_error(error: MysqlError) -> FastApiError {
    if let MysqlError::InvalidQuery { reason } = &error
        && reason == "installed_plugin_not_found"
    {
        // `installed_write_name` raises `HTTPException(404, detail)`.
        return FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Installed plugin not found",
        );
    }
    if let MysqlError::InvalidQuery { reason } = &error
        && matches!(
            reason.as_str(),
            "plugin_write_busy"
                | "plugin_write_unavailable"
                | "plugin_write_lease_lost"
                | "plugin_write_conflict"
        )
    {
        return FastApiError::detail(brz_http_server::StatusCode::SERVICE_UNAVAILABLE, reason)
            .with_header("cache-control", "no-store".to_string());
    }
    tracing::error!(
        db_errno = error.database_code(),
        "plugin auto update transaction failed"
    );
    FastApiError::unhandled()
}

impl<'a, R: Redis + Sync> wegent_plugin_store::LeaseCheck for PluginWriteLease<'a, R> {
    fn check<'b>(
        &'b self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = MysqlResult<()>> + Send + 'b>> {
        Box::pin(self.verify_owned())
    }

    fn verify_named<'b>(
        &'b self,
        name: &'b str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = MysqlResult<()>> + Send + 'b>> {
        Box::pin(PluginWriteLease::verify_named(self, name))
    }
}

#[cfg(test)]
#[path = "write_coordination_tests.rs"]
mod tests;

#[cfg(test)]
mod release_script_tests {
    use super::*;
    use sha1::{Digest as _, Sha1};

    #[test]
    fn the_release_script_is_the_source_redis_py_bytes() {
        let digest = Sha1::digest(RELEASE_SCRIPT.as_bytes());
        let hex = digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert_eq!(hex, RELEASE_SHA);
    }
}
