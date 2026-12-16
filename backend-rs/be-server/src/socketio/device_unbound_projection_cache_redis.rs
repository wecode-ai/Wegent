// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Linearizable Redis-backed store for unbound runtime-projection negative
//! caching across `backend-rs` replicas.
//!
//! When Redis is configured, all replicas share this single primary keyspace
//! instead of maintaining process-local negative caches invalidated over
//! asynchronous Pub/Sub:
//! - Both reads (`MGET`/`GET` via `redis.command(...)`) and writes (`EVAL`,
//!   `INCR`) route strictly to the Redis primary, never a lagging
//!   `REDIS_SLAVE_URL` replica.
//! - Binding commits synchronously write a short-lived `"bound"` tombstone
//!   before returning, so peer replicas observe the binding on their very next
//!   read with zero Pub/Sub delivery delay.
//! - Unbound writes execute an atomic Lua script that refuses to overwrite a
//!   `"bound"` tombstone or a changed legacy-Python invalidation epoch.
//! - Any Redis transport error fails open (`RedisUnboundLookup::Error`) so
//!   mid-turn deltas fall back to MySQL instead of skipping projection.

use brz_redis::{Redis, RedisError};

use super::{INITIAL_MANAGER_SUFFIX, canonical_task_id};

const REDIS_TASK_KEY_PREFIX: &str = "wegent:unbound_proj:task:";
pub(super) const REDIS_LEGACY_EPOCH_KEY: &str = "wegent:unbound_proj:legacy_epoch";
pub(super) const REDIS_BOUND_MARKER: &str = "bound";
const REDIS_UNBOUND_TTL_MS: u64 = 1_000;
const REDIS_BOUND_TOMBSTONE_TTL_MS: u64 = 5_000;

/// Atomically records an unbound task entry only when the key is not marked
/// `"bound"` and the legacy epoch has not advanced since before the MySQL read.
pub(super) const RECORD_UNBOUND_SCRIPT: &str = "\
if redis.call('GET', KEYS[1]) == 'bound' then return 0 end
local ep = redis.call('GET', KEYS[2]) or '0'
if ep ~= ARGV[2] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
return 1
";

/// Atomically writes `"bound"` tombstones for both the primary task ID and its
/// `<base>` / `<base>-manager-initial` companion key in one round-trip.
pub(super) const MARK_BOUND_SCRIPT: &str = "\
for i = 1, #KEYS do
  redis.call('SET', KEYS[i], 'bound', 'PX', ARGV[1])
end
return 1
";

/// Deletes an unbound entry on terminal events without removing a `"bound"`
/// tombstone written concurrently by a binding commit.
pub(super) const CLEAR_UNBOUND_SCRIPT: &str = "\
if redis.call('GET', KEYS[1]) ~= 'bound' then
  redis.call('DEL', KEYS[1])
end
return 1
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RedisUnboundLookup {
    /// Entry matched `(current_epoch, user_id, device_id)` and may skip MySQL.
    UnboundHit,
    /// Key holds an active `"bound"` tombstone (no further Redis write needed).
    BoundMarker,
    /// Key absent, mismatched, or non-canonical padded ID; carries observed
    /// legacy epoch when Redis answered cleanly for canonical IDs.
    Miss(Option<String>),
    /// Redis command failed; caller must fail open to MySQL and avoid extra
    /// best-effort Redis writes on this event.
    Error,
}

pub(super) fn task_key(task_id: &str) -> String {
    format!("{REDIS_TASK_KEY_PREFIX}{task_id}")
}

fn entry_token(epoch: &str, user_id: i64, device_id: &str) -> String {
    format!("{epoch}:{user_id}:{device_id}")
}

fn companion_task_id(task_id: &str) -> String {
    if let Some(base) = task_id.strip_suffix(INITIAL_MANAGER_SUFFIX) {
        base.to_owned()
    } else {
        format!("{task_id}{INITIAL_MANAGER_SUFFIX}")
    }
}

pub(crate) async fn redis_lookup<R: Redis>(
    redis: &R,
    user_id: i64,
    device_id: &str,
    runtime_task_id: &str,
) -> RedisUnboundLookup {
    let Some(task_id) = canonical_task_id(runtime_task_id) else {
        return RedisUnboundLookup::Miss(None);
    };
    let key = task_key(task_id);
    // Use `redis.command(cmd("MGET"))` so reads route strictly to the Redis
    // primary, matching `EVAL` writes and avoiding `REDIS_SLAVE_URL` lag.
    let mut command = brz_redis::cmd("MGET");
    command.arg(REDIS_LEGACY_EPOCH_KEY).arg(key.as_str());
    let Ok(values) = redis.command::<Vec<Option<String>>>(command).await else {
        return RedisUnboundLookup::Error;
    };
    let epoch = values.first().and_then(|v| v.as_deref()).unwrap_or("0");
    let Some(entry) = values.get(1).and_then(|v| v.as_deref()) else {
        return RedisUnboundLookup::Miss(Some(epoch.to_owned()));
    };
    if entry == REDIS_BOUND_MARKER {
        return RedisUnboundLookup::BoundMarker;
    }
    if entry == entry_token(epoch, user_id, device_id) {
        RedisUnboundLookup::UnboundHit
    } else {
        RedisUnboundLookup::Miss(Some(epoch.to_owned()))
    }
}

pub(crate) async fn redis_snapshot_epoch<R: Redis>(
    redis: &R,
    runtime_task_id: &str,
) -> Option<String> {
    let _ = canonical_task_id(runtime_task_id)?;
    let mut command = brz_redis::cmd("GET");
    command.arg(REDIS_LEGACY_EPOCH_KEY);
    match redis.command::<Option<String>>(command).await {
        Ok(Some(epoch)) => Some(epoch),
        Ok(None) => Some("0".to_owned()),
        Err(_) => None,
    }
}

pub(crate) async fn redis_record_unbound_if_fresh<R: Redis>(
    redis: &R,
    user_id: i64,
    device_id: &str,
    runtime_task_id: &str,
    observed_epoch: Option<&str>,
) {
    let Some(task_id) = canonical_task_id(runtime_task_id) else {
        return;
    };
    let Some(epoch) = observed_epoch else {
        return;
    };
    let key = task_key(task_id);
    let token = entry_token(epoch, user_id, device_id);
    let ttl = REDIS_UNBOUND_TTL_MS.to_string();
    let _: Result<i64, _> = redis
        .eval(
            RECORD_UNBOUND_SCRIPT,
            (key.as_str(), REDIS_LEGACY_EPOCH_KEY),
            (token.as_str(), epoch, ttl.as_str()),
        )
        .await;
}

pub(crate) async fn redis_mark_bound<R: Redis>(
    redis: &R,
    runtime_task_id: &str,
) -> Result<(), RedisError> {
    redis_mark_bound_attempts(redis, runtime_task_id, 2).await
}

pub(crate) async fn redis_mark_bound_once<R: Redis>(
    redis: &R,
    runtime_task_id: &str,
) -> Result<(), RedisError> {
    redis_mark_bound_attempts(redis, runtime_task_id, 1).await
}

async fn redis_mark_bound_attempts<R: Redis>(
    redis: &R,
    runtime_task_id: &str,
    max_attempts: usize,
) -> Result<(), RedisError> {
    let task_id = runtime_task_id.trim();
    if task_id.is_empty() {
        return Ok(());
    }
    let primary = task_key(task_id);
    let companion = task_key(&companion_task_id(task_id));
    let ttl = REDIS_BOUND_TOMBSTONE_TTL_MS.to_string();
    let mut attempt = 0;
    loop {
        let result: Result<i64, RedisError> = redis
            .eval(
                MARK_BOUND_SCRIPT,
                (primary.as_str(), companion.as_str()),
                (ttl.as_str(),),
            )
            .await;
        match result {
            Ok(_) => return Ok(()),
            Err(_) if attempt + 1 < max_attempts => attempt += 1,
            Err(error) => return Err(error),
        }
    }
}

pub(crate) async fn redis_clear_unbound<R: Redis>(redis: &R, runtime_task_id: &str) {
    let Some(task_id) = canonical_task_id(runtime_task_id) else {
        return;
    };
    let key = task_key(task_id);
    let _: Result<i64, _> = redis
        .eval(CLEAR_UNBOUND_SCRIPT, (key.as_str(),), ("",))
        .await;
}

pub(crate) async fn redis_bump_legacy_epoch<R: Redis>(redis: &R) -> Result<i64, RedisError> {
    let mut attempt = 0;
    loop {
        let mut command = brz_redis::cmd("INCR");
        command.arg(REDIS_LEGACY_EPOCH_KEY);
        match redis.command::<i64>(command).await {
            Ok(epoch) => return Ok(epoch),
            Err(_) if attempt == 0 => attempt += 1,
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use brz_redis::{
        Cmd, EncodeRedisArg, EncodeRedisArgs, ErrorKind, FromRedisBulk, FromRedisValue,
        RedisResult, RedisValues, SetOptions,
    };

    use super::*;

    /// In-memory Redis test double shared across simulated replicas with fault
    /// injection for transient and persistent Redis errors. Rejects slave-routed
    /// `get`/`mget` calls to enforce primary-routed `command(...)` reads.
    #[derive(Clone, Default)]
    struct SharedFakeRedis {
        kv: Arc<Mutex<HashMap<String, String>>>,
        fail_next_evals: Arc<AtomicUsize>,
        fail_all_mgets: Arc<AtomicBool>,
        eval_attempts: Arc<AtomicUsize>,
    }

    impl SharedFakeRedis {
        fn raw(&self, key: &str) -> Option<String> {
            self.kv.lock().unwrap().get(key).cloned()
        }

        fn decode_args<A: EncodeRedisArgs>(args: A) -> Vec<String> {
            let mut command = brz_redis::cmd("ARG");
            args.encode_args(&mut command).expect("encode args");
            (1..command.arg_count())
                .map(|index| String::from_utf8_lossy(command.arg_at(index).unwrap()).into_owned())
                .collect()
        }

        fn decode_key<K: EncodeRedisArg>(key: &K) -> String {
            key.as_encoded_bytes()
                .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                .unwrap_or_default()
        }
    }

    impl Redis for SharedFakeRedis {
        async fn eval<S, K, A, R>(&self, script: S, keys: K, arguments: A) -> RedisResult<R>
        where
            S: EncodeRedisArg + Send,
            K: EncodeRedisArgs + Send,
            A: EncodeRedisArgs + Send,
            R: FromRedisValue + Send,
        {
            self.eval_attempts.fetch_add(1, Ordering::SeqCst);
            if self
                .fail_next_evals
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                .is_ok()
            {
                return Err(RedisError::new(
                    ErrorKind::ClientError,
                    "injected redis eval failure",
                ));
            }
            let script_str = Self::decode_key(&script);
            let key_list = Self::decode_args(keys);
            let arg_list = Self::decode_args(arguments);
            let mut store = self.kv.lock().unwrap();
            let result = if script_str == RECORD_UNBOUND_SCRIPT {
                let current = store.get(&key_list[0]).map(String::as_str);
                let epoch = store.get(&key_list[1]).map(String::as_str).unwrap_or("0");
                if current == Some(REDIS_BOUND_MARKER) || epoch != arg_list[1] {
                    0
                } else {
                    store.insert(key_list[0].clone(), arg_list[0].clone());
                    1
                }
            } else if script_str == MARK_BOUND_SCRIPT {
                for key in &key_list {
                    store.insert(key.clone(), REDIS_BOUND_MARKER.to_owned());
                }
                1
            } else if script_str == CLEAR_UNBOUND_SCRIPT {
                if store.get(&key_list[0]).map(String::as_str) != Some(REDIS_BOUND_MARKER) {
                    store.remove(&key_list[0]);
                }
                1
            } else {
                return Err(RedisError::new(ErrorKind::ClientError, "unexpected script"));
            };
            R::from_redis_value(&brz_redis::Value::Int(result))
        }

        async fn command<R>(&self, command: Cmd) -> RedisResult<R>
        where
            R: FromRedisValue + Send,
        {
            let op = String::from_utf8_lossy(command.arg_at(0).unwrap_or_default()).into_owned();
            match op.as_str() {
                "MGET" => {
                    if self.fail_all_mgets.load(Ordering::SeqCst) {
                        return Err(RedisError::new(
                            ErrorKind::ClientError,
                            "injected redis mget failure",
                        ));
                    }
                    let store = self.kv.lock().unwrap();
                    let items: Vec<brz_redis::Value> = (1..command.arg_count())
                        .map(|index| {
                            let key = String::from_utf8_lossy(command.arg_at(index).unwrap());
                            match store.get(key.as_ref()) {
                                Some(raw) => {
                                    brz_redis::Value::BulkString(raw.as_bytes().to_vec().into())
                                }
                                None => brz_redis::Value::Nil,
                            }
                        })
                        .collect();
                    R::from_redis_value(&brz_redis::Value::Array(items))
                }
                "GET" => {
                    let key = String::from_utf8_lossy(command.arg_at(1).unwrap()).into_owned();
                    let store = self.kv.lock().unwrap();
                    let value = match store.get(&key) {
                        Some(raw) => brz_redis::Value::BulkString(raw.as_bytes().to_vec().into()),
                        None => brz_redis::Value::Nil,
                    };
                    R::from_redis_value(&value)
                }
                "INCR" => {
                    let key = String::from_utf8_lossy(command.arg_at(1).unwrap()).into_owned();
                    let mut store = self.kv.lock().unwrap();
                    let next = store
                        .get(&key)
                        .and_then(|v| v.parse::<i64>().ok())
                        .unwrap_or(0)
                        + 1;
                    store.insert(key, next.to_string());
                    R::from_redis_value(&brz_redis::Value::Int(next))
                }
                _ => Err(RedisError::new(ErrorKind::ClientError, "unsupported cmd")),
            }
        }

        async fn get<K, R>(&self, _: K) -> RedisResult<Option<R>>
        where
            K: EncodeRedisArg + Send,
            R: FromRedisBulk + Send,
        {
            Err(RedisError::new(
                ErrorKind::ClientError,
                "typed get routes to slave; use primary-routed command(GET)",
            ))
        }

        async fn mget<K, R>(&self, _: K) -> RedisResult<Vec<Option<R>>>
        where
            K: EncodeRedisArgs + Send,
            R: FromRedisBulk + Send,
        {
            Err(RedisError::new(
                ErrorKind::ClientError,
                "typed mget routes to slave; use primary-routed command(MGET)",
            ))
        }

        async fn set<K, V>(&self, _: K, _: V) -> RedisResult<()>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArg + Send,
        {
            Ok(())
        }
        async fn set_with<K, V>(&self, _: K, _: V, _: SetOptions) -> RedisResult<bool>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArg + Send,
        {
            Ok(true)
        }
        async fn append<K, V>(&self, _: K, _: V) -> RedisResult<i64>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArg + Send,
        {
            Ok(0)
        }
        async fn expire<K>(&self, _: K, _: u64) -> RedisResult<bool>
        where
            K: EncodeRedisArg + Send,
        {
            Ok(true)
        }
        async fn del<K>(&self, _: K) -> RedisResult<i64>
        where
            K: EncodeRedisArg + Send,
        {
            Ok(0)
        }
        async fn del_many<K>(&self, _: K) -> RedisResult<i64>
        where
            K: EncodeRedisArgs + Send,
        {
            Ok(0)
        }
        async fn lset<K, V>(&self, _: K, _: i64, _: V) -> RedisResult<()>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArg + Send,
        {
            Ok(())
        }
        async fn lrange<K, R>(&self, _: K, _: i64, _: i64) -> RedisResult<Vec<R>>
        where
            K: EncodeRedisArg + Send,
            R: FromRedisValue + Send,
        {
            Ok(Vec::new())
        }
        async fn publish<C, M>(&self, _: C, _: M) -> RedisResult<i64>
        where
            C: EncodeRedisArg + Send,
            M: EncodeRedisArg + Send,
        {
            Ok(0)
        }
        async fn rpush<K, V>(&self, _: K, _: V) -> RedisResult<i64>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArgs + Send,
        {
            Ok(0)
        }
        async fn pfcount<K>(&self, _: K) -> RedisResult<i64>
        where
            K: EncodeRedisArgs + Send,
        {
            Ok(0)
        }
        async fn hget<K, F, R>(&self, _: K, _: F) -> RedisResult<Option<R>>
        where
            K: EncodeRedisArg + Send,
            F: EncodeRedisArg + Send,
            R: FromRedisBulk + Send,
        {
            Ok(None)
        }
        async fn hmget<K, F, R>(&self, _: K, _: F) -> RedisResult<RedisValues<R>>
        where
            K: EncodeRedisArg + Send,
            F: EncodeRedisArgs + Send,
            R: FromRedisBulk + Send,
        {
            Err(RedisError::new(ErrorKind::ClientError, "unsupported"))
        }
    }

    #[tokio::test]
    async fn cross_replica_redis_invalidation_is_immediate_without_pubsub_and_blocks_stale_writes()
    {
        let redis = SharedFakeRedis::default();
        // Replica B seeds unbound state for a task and its manager-initial variant.
        let epoch = redis_snapshot_epoch(&redis, "task-shared").await;
        redis_record_unbound_if_fresh(&redis, 7, "dev-b", "task-shared", epoch.as_deref()).await;
        redis_record_unbound_if_fresh(
            &redis,
            7,
            "dev-b",
            "task-shared-manager-initial",
            epoch.as_deref(),
        )
        .await;
        assert_eq!(
            redis_lookup(&redis, 7, "dev-b", "task-shared").await,
            RedisUnboundLookup::UnboundHit
        );

        // Replica A commits a binding and writes the tombstone synchronously (no Pub/Sub).
        redis_mark_bound(&redis, "task-shared").await.unwrap();

        // Replica B immediately sees BoundMarker on its very next primary-routed lookup.
        assert_eq!(
            redis_lookup(&redis, 7, "dev-b", "task-shared").await,
            RedisUnboundLookup::BoundMarker
        );
        assert_eq!(
            redis_lookup(&redis, 7, "dev-b", "task-shared-manager-initial").await,
            RedisUnboundLookup::BoundMarker
        );

        // A concurrent in-flight MySQL read on Replica B that finishes AFTER Replica A
        // marked the task bound must not overwrite the tombstone.
        redis_record_unbound_if_fresh(&redis, 7, "dev-b", "task-shared", epoch.as_deref()).await;
        assert_eq!(
            redis.raw(&task_key("task-shared")).as_deref(),
            Some(REDIS_BOUND_MARKER)
        );
        assert_eq!(
            redis_lookup(&redis, 7, "dev-b", "task-shared").await,
            RedisUnboundLookup::BoundMarker
        );
    }

    #[tokio::test]
    async fn redis_store_rejects_padded_ids_retries_transient_errors_and_fails_open() {
        let redis = SharedFakeRedis::default();
        let epoch = redis_snapshot_epoch(&redis, "task-real").await;

        // Padded task IDs must never seed or hit the canonical key.
        redis_record_unbound_if_fresh(&redis, 7, "dev-1", " task-real", epoch.as_deref()).await;
        assert!(redis.raw(&task_key("task-real")).is_none());
        assert!(matches!(
            redis_lookup(&redis, 7, "dev-1", "task-real").await,
            RedisUnboundLookup::Miss(Some(_))
        ));

        redis_record_unbound_if_fresh(&redis, 7, "dev-1", "task-real", epoch.as_deref()).await;
        assert_eq!(
            redis_lookup(&redis, 7, "dev-1", " task-real").await,
            RedisUnboundLookup::Miss(None)
        );

        // A single transient Redis error during mark_bound is retried and succeeds.
        redis.fail_next_evals.store(1, Ordering::SeqCst);
        let before_attempts = redis.eval_attempts.load(Ordering::SeqCst);
        redis_mark_bound(&redis, "task-real").await.unwrap();
        assert_eq!(
            redis.eval_attempts.load(Ordering::SeqCst) - before_attempts,
            2
        );
        assert_eq!(
            redis.raw(&task_key("task-real")).as_deref(),
            Some(REDIS_BOUND_MARKER)
        );

        // Best-effort mark_bound_once does not retry on failure.
        redis.fail_next_evals.store(1, Ordering::SeqCst);
        let before_once = redis.eval_attempts.load(Ordering::SeqCst);
        assert!(redis_mark_bound_once(&redis, "task-once").await.is_err());
        assert_eq!(redis.eval_attempts.load(Ordering::SeqCst) - before_once, 1);

        // Persistent Redis errors surface from mark_bound and return Error (fail-open) on lookup.
        redis.fail_next_evals.store(2, Ordering::SeqCst);
        assert!(redis_mark_bound(&redis, "task-outage").await.is_err());

        redis.fail_all_mgets.store(true, Ordering::SeqCst);
        assert_eq!(
            redis_lookup(&redis, 7, "dev-1", "task-real").await,
            RedisUnboundLookup::Error
        );
        redis.fail_all_mgets.store(false, Ordering::SeqCst);

        // Legacy Python epoch bump invalidates pre-existing unbound keys without touching tombstones.
        let before_bump = redis_snapshot_epoch(&redis, "task-legacy").await;
        redis_record_unbound_if_fresh(&redis, 7, "dev-1", "task-legacy", before_bump.as_deref())
            .await;
        assert_eq!(
            redis_lookup(&redis, 7, "dev-1", "task-legacy").await,
            RedisUnboundLookup::UnboundHit
        );
        redis_bump_legacy_epoch(&redis).await.unwrap();
        assert!(matches!(
            redis_lookup(&redis, 7, "dev-1", "task-legacy").await,
            RedisUnboundLookup::Miss(Some(_))
        ));
        // Stale read from before the legacy epoch bump cannot re-populate.
        redis_record_unbound_if_fresh(&redis, 7, "dev-1", "task-legacy", before_bump.as_deref())
            .await;
        assert!(matches!(
            redis_lookup(&redis, 7, "dev-1", "task-legacy").await,
            RedisUnboundLookup::Miss(Some(_))
        ));
    }
}
