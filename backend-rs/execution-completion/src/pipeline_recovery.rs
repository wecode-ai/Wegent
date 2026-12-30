// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable inventory and Redis reservations for legacy pipeline handoffs.
//!
//! A reservation advances a score for five seconds. Read-only inspection
//! rechecks it under the pipeline watchdog before reading the durable handoff.

use std::error::Error;
use std::future::Future;
use std::time::Duration;

use brz_mysql::{FromMysqlRow, Mysql, MysqlService};
use brz_redis::{Redis, RedisResult, cmd};
use wegent_backend_persistence::task_routing::ByTaskId;
use wegent_task_store::legacy_pipeline_recovery::{self, HandoffKey, Verification};
use wegent_task_store::task_store::TaskStore;

use crate::delivery::try_with_owned_lease;

pub const QUEUE: &str = "wegent:terminal-delivery:pending:python";
const RETRY_DELAY: Duration = Duration::from_secs(5);
const WATCHDOG_LEASE_MS: u64 = 60_000;
pub const MAX_RECOVERIES: usize = 4;

const RESERVE_DUE: &str = "local due = redis.call('ZRANGEBYSCORE', KEYS[1], \
    '-inf', ARGV[1], 'LIMIT', 0, ARGV[3]); \
    for _, member in ipairs(due) do \
    redis.call('ZADD', KEYS[1], ARGV[2], member) end; \
    return due";

#[derive(Debug, FromMysqlRow, PartialEq, Eq)]
pub struct InventoryEntry {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_name")]
    member: String,
}

/// Read the next active handoff page.
///
/// The source reads this page in a read-only session: no explicit `BEGIN`, the
/// `SELECT` runs at `server_status` 0, and the transaction it implicitly opens
/// ends with a recorded `ROLLBACK` that Replay excludes as a no-effect read-only
/// transaction end. Keep the plain autocommit read so the connection stays in
/// that recorded shape; opening a writer transaction here adds an `BEGIN` the
/// recording never had and desyncs the shared pool.
pub async fn scan(mysql: &impl Mysql, after_id: i64) -> CheckResult<Vec<InventoryEntry>> {
    // Source uses the text protocol and renders the numeric cursor inline.
    Ok(mysql
        .fetch_all(
            format!(
                "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name \
                 FROM kinds \
                 WHERE kinds.kind = 'PipelineRecovery' AND kinds.namespace = 'internal' \
                 AND kinds.is_active IS true AND kinds.id > {after_id} ORDER BY kinds.id LIMIT 64"
            ),
            (),
        )
        .await?)
}

/// Index the scanned page and return the next cursor only after Redis accepts it.
/// An empty page restarts the ordered scan. Existing members keep their score.
/// `now` returns the time elapsed since the Unix epoch for each member.
pub async fn index(
    redis: &impl Redis,
    page: &[InventoryEntry],
    mut now: impl FnMut() -> Duration,
) -> RedisResult<i64> {
    let Some(last) = page.last() else {
        return Ok(0);
    };
    let mut command = cmd("ZADD");
    command.arg(QUEUE).arg("NX");
    for entry in page {
        command
            .arg(epoch_text(retry_at(now())))
            .arg(entry.member.as_str());
    }
    redis.command::<i64>(command).await?;
    Ok(last.id)
}

/// A legacy queue member and the score assigned by its atomic reservation.
#[derive(Debug)]
pub struct Reservation {
    member: String,
    reserved_until: f64,
}

impl Reservation {
    pub fn member(&self) -> &str {
        &self.member
    }

    pub fn handoff_key(&self) -> Option<HandoffKey> {
        HandoffKey::from_member(&self.member)
    }

    /// Recheck on the writer after obtaining the member's watchdog lease.
    pub async fn is_current(&self, redis: &impl Redis) -> RedisResult<bool> {
        // Leave ZSCORE on the writer to observe the reservation without replica lag.
        let mut command = cmd("ZSCORE");
        command.arg(QUEUE).arg(self.member.as_str());
        let score: Option<f64> = redis.command(command).await?;
        Ok(score == Some(self.reserved_until))
    }

    /// Never remove a reservation already assigned to another worker.
    pub async fn retire_current(&self, redis: &impl Redis) -> RedisResult<()> {
        redis
            .eval::<_, _, _, i64>(
                "local score = redis.call('ZSCORE', KEYS[1], ARGV[1]); \
             if score and tonumber(score) == tonumber(ARGV[2]) then \
             return redis.call('ZREM', KEYS[1], ARGV[1]); end; return 0",
                [QUEUE],
                [
                    self.member.as_str(),
                    epoch_text(self.reserved_until).as_str(),
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn with_current<T, F>(
        &self,
        cache_redis: &impl Redis,
        watchdog_redis: &impl Redis,
        work: impl FnOnce(HandoffKey) -> F,
    ) -> CheckResult<Guarded<T>>
    where
        F: Future<Output = CheckResult<T>>,
    {
        let Some(key) = self.handoff_key() else {
            return Ok(Guarded::InvalidMember);
        };
        let lock = format!(
            "wegent:lock:pipeline-auto-advance:{}",
            key.completed_subtask_id()
        );
        let checked = try_with_owned_lease(watchdog_redis, &lock, WATCHDOG_LEASE_MS, || async {
            if !self.is_current(cache_redis).await? {
                return Ok::<_, Box<dyn Error + Send + Sync>>(Guarded::Superseded);
            }
            Ok::<_, Box<dyn Error + Send + Sync>>(Guarded::Current(work(key).await?))
        })
        .await?;
        Ok(checked.unwrap_or(Guarded::WatchdogBusy))
    }
}

pub type CheckResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Debug)]
pub enum Guarded<T> {
    InvalidMember,
    WatchdogBusy,
    Superseded,
    Current(T),
}

/// A diagnostic snapshot whose locks have been released by the time it returns.
#[derive(Debug)]
pub enum Inspection {
    Durable(Verification),
    ChildExecutionActive,
}

pub fn execution_lease_key(task_id: i64, subtask_id: i64) -> String {
    format!("wegent:lock:pipeline-execution:{task_id}:{subtask_id}")
}

/// Inspect without retiring inventory, dispatching, or transferring ownership.
///
/// Pass the Python cache Redis writer for the queue and execution leases.
/// The watchdog uses Python's broker Redis when configured, or cache Redis
/// otherwise. The clients may select different Redis databases.
pub async fn inspect_reserved(
    mysql: &MysqlService,
    task_store: &dyn TaskStore,
    cache_redis: &impl Redis,
    watchdog_redis: &impl Redis,
    reservation: &Reservation,
) -> CheckResult<Guarded<Inspection>> {
    reservation
        .with_current(cache_redis, watchdog_redis, |key| async move {
            let tables = task_store.message_edit_tables(key.task_id()).await?;
            let ready = mysql
                .route(ByTaskId(key.task_id() as u64))
                .with_transaction(async |tx| {
                    legacy_pipeline_recovery::verify_on(tx, &tables, key).await
                })
                .await?;
            inspect_execution(cache_redis, ready).await
        })
        .await
}

async fn inspect_execution(redis: &impl Redis, verified: Verification) -> CheckResult<Inspection> {
    if let Verification::Ready(intent) = &verified
        && let Some(pair) = intent.next_pair
        && execution_active(redis, intent.key.task_id(), pair.assistant_subtask_id).await?
    {
        return Ok(Inspection::ChildExecutionActive);
    }
    Ok(Inspection::Durable(verified))
}

pub async fn execution_active(
    redis: &impl Redis,
    task_id: i64,
    assistant_subtask_id: i64,
) -> RedisResult<bool> {
    let mut command = cmd("EXISTS");
    command.arg(execution_lease_key(task_id, assistant_subtask_id));
    Ok(redis.command::<i64>(command).await? != 0)
}

/// Atomically move due members forward by the retry delay and return them.
/// `now` is the time elapsed since the Unix epoch.
pub async fn reserve_due(
    redis: &impl Redis,
    now: Duration,
    available: usize,
) -> RedisResult<Vec<Reservation>> {
    let limit = available.min(MAX_RECOVERIES);
    if limit == 0 {
        return Ok(Vec::new());
    }
    let reserved_until = retry_at(now);
    let members: Vec<String> = redis
        .eval(
            RESERVE_DUE,
            [QUEUE],
            [
                epoch_text(now.as_secs_f64()),
                epoch_text(reserved_until),
                limit.to_string(),
            ],
        )
        .await?;
    Ok(members
        .into_iter()
        .map(|member| Reservation {
            member,
            reserved_until,
        })
        .collect())
}

// Python repr selects the even final digit when two shortest decimals
// round-trip to the same epoch. Redis Lua receives these as strings.
fn epoch_text(seconds: f64) -> String {
    serde_json::to_string(&seconds).expect("finite epoch seconds")
}

fn retry_at(now: Duration) -> f64 {
    now.as_secs_f64() + RETRY_DELAY.as_secs_f64()
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_redis::{RedisService, SetExpiration, SetOptions};
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
    use wegent_task_store::legacy_pipeline_recovery::{CommittedPair, LegacyIntent};

    #[test]
    fn epoch_arguments_use_even_rounding_and_preserve_whole_seconds() {
        let now = Duration::from_secs_f64(1_797_419_372.628_906_2);
        assert_eq!(epoch_text(now.as_secs_f64()), "1797419372.6289062");
        assert_eq!(epoch_text(retry_at(now)), "1797419377.6289062");
        assert_eq!(epoch_text(1_700_000_000.0), "1700000000.0");
    }

    async fn disposable_redis() -> RedisService {
        let address = std::env::var("WEGENT_TEST_REDIS_ADDRESS").unwrap();
        let address: std::net::SocketAddr = address.parse().unwrap();
        assert!(address.ip().is_loopback());
        RedisService::single(address.to_string()).await.unwrap()
    }

    #[tokio::test]
    async fn legacy_pipeline_recovery_scan_decodes_active_inventory_in_id_order() {
        let rows = MysqlRows::start_results(|sql| {
            assert!(sql.contains("kinds.kind = 'PipelineRecovery'"));
            assert!(sql.contains("kinds.namespace = 'internal'"));
            assert!(sql.contains("kinds.is_active IS true AND kinds.id > 42"));
            assert!(sql.ends_with("ORDER BY kinds.id LIMIT 64"));
            let row = vec![
                ("kinds_id", Value::I64(43)),
                ("kinds_name", Value::Text("12:34".into())),
            ];
            (row.clone(), vec![row])
        })
        .await;
        assert_eq!(
            scan(&rows.mysql, 42).await.unwrap(),
            [InventoryEntry {
                id: 43,
                member: "12:34".into(),
            }]
        );
    }

    /// The recorded inventory read runs without an explicit transaction; the
    /// capture panics on `with_transaction`, so a reader that opened one would
    /// fail here instead of desyncing the recorded read-only connection.
    #[tokio::test]
    async fn legacy_pipeline_recovery_scan_reads_without_a_transaction() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();
        assert!(scan(&mysql, 42).await.unwrap().is_empty());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        // Text protocol: the cursor is rendered inline, not bound.
        assert_eq!(queries[0].args, 0);
        assert!(queries[0].sql.contains("kinds.kind = 'PipelineRecovery'"));
        assert!(queries[0].sql.contains("kinds.id > 42"));
    }

    #[tokio::test]
    #[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
    async fn legacy_pipeline_recovery_index_preserves_reservations_and_retries_due_members() {
        let redis = disposable_redis().await;
        let page = [
            InventoryEntry {
                id: 43,
                member: "12:34".into(),
            },
            InventoryEntry {
                id: 44,
                member: "12:35".into(),
            },
        ];
        let at = Duration::from_secs;
        assert_eq!(index(&redis, &page, || at(100)).await.unwrap(), 44);
        assert_eq!(index(&redis, &[], || at(104)).await.unwrap(), 0);
        assert!(reserve_due(&redis, at(104), 4).await.unwrap().is_empty());

        let [first] = reserve_due(&redis, at(105), 1)
            .await
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(first.member(), "12:34");
        assert!(first.is_current(&redis).await.unwrap());
        assert_eq!(index(&redis, &page, || at(106)).await.unwrap(), 44);
        assert!(first.is_current(&redis).await.unwrap());

        let [second] = reserve_due(&redis, at(106), 4)
            .await
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(second.member(), "12:35");
        let [retried] = reserve_due(&redis, at(110), 4)
            .await
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(retried.member(), "12:34");
        assert!(!first.is_current(&redis).await.unwrap());
        assert!(retried.is_current(&redis).await.unwrap());
        first.retire_current(&redis).await.unwrap();
        assert!(retried.is_current(&redis).await.unwrap());
        retried.retire_current(&redis).await.unwrap();
        assert!(!retried.is_current(&redis).await.unwrap());
        second.retire_current(&redis).await.unwrap();
        assert!(!second.is_current(&redis).await.unwrap());
    }

    #[tokio::test]
    #[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
    async fn legacy_pipeline_watchdog_respects_python_owner_reservation_and_child_lease() {
        let redis = disposable_redis().await;
        let watchdog = "wegent:lock:pipeline-auto-advance:64";
        let child_lease = "wegent:lock:pipeline-execution:51:66";
        let reservation = Reservation {
            member: "51:64".into(),
            reserved_until: 205.0,
        };
        let python_options = SetOptions::default()
            .with_expiration(SetExpiration::Seconds(60))
            .if_absent();
        async fn unexpected_inspection(_: HandoffKey) -> CheckResult<()> {
            panic!("inspection must not reach the writer")
        }
        assert!(redis.set_with(watchdog, "1", python_options).await.unwrap());
        assert!(matches!(
            reservation
                .with_current(&redis, &redis, unexpected_inspection)
                .await
                .unwrap(),
            Guarded::WatchdogBusy
        ));
        assert_eq!(
            redis.get::<_, String>(watchdog).await.unwrap().as_deref(),
            Some("1")
        );
        redis.del(watchdog).await.unwrap();

        redis
            .zadd(QUEUE, 206.0, reservation.member())
            .await
            .unwrap();
        assert!(matches!(
            reservation
                .with_current(&redis, &redis, unexpected_inspection)
                .await
                .unwrap(),
            Guarded::Superseded
        ));
        assert_eq!(redis.get::<_, String>(watchdog).await.unwrap(), None);

        redis
            .zadd(QUEUE, reservation.reserved_until, reservation.member())
            .await
            .unwrap();
        assert!(
            redis
                .set_with(child_lease, "python-executor", python_options)
                .await
                .unwrap()
        );
        let redis_ref = &redis;
        let inspect_child = move |key| async move {
            assert!(
                !redis_ref
                    .set_with(watchdog, "1", python_options)
                    .await
                    .unwrap()
            );
            inspect_execution(
                redis_ref,
                Verification::Ready(LegacyIntent {
                    key,
                    owner_user_id: 1,
                    next_stage_index: 1,
                    advance_info: serde_json::Value::Null,
                    next_pair: Some(CommittedPair {
                        user_subtask_id: 65,
                        assistant_subtask_id: 66,
                    }),
                    dispatch_acknowledged: true,
                }),
            )
            .await
        };
        assert!(matches!(
            reservation
                .with_current(&redis, &redis, inspect_child)
                .await
                .unwrap(),
            Guarded::Current(Inspection::ChildExecutionActive)
        ));
        assert_eq!(redis.get::<_, String>(watchdog).await.unwrap(), None);
        assert!(reservation.is_current(&redis).await.unwrap());
        assert_eq!(
            redis
                .get::<_, String>(child_lease)
                .await
                .unwrap()
                .as_deref(),
            Some("python-executor")
        );
        redis.del(child_lease).await.unwrap();
        assert!(matches!(
            reservation
                .with_current(&redis, &redis, inspect_child)
                .await
                .unwrap(),
            Guarded::Current(Inspection::Durable(Verification::Ready(intent))) if intent.dispatch_acknowledged
        ));

        let stale = reservation
            .with_current(&redis, &redis, |_| async {
                redis.del(watchdog).await?;
                assert!(redis.set_with(watchdog, "1", python_options).await?);
                Ok(Inspection::Durable(Verification::Missing))
            })
            .await;
        assert!(stale.is_err());
        assert_eq!(
            redis.get::<_, String>(watchdog).await.unwrap().as_deref(),
            Some("1")
        );

        redis.del(watchdog).await.unwrap();
        let mut cleanup = cmd("ZREM");
        cleanup.arg(QUEUE).arg(reservation.member());
        assert_eq!(redis.command::<i64>(cleanup).await.unwrap(), 1);
    }
}
