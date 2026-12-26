// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    time::Duration,
};

use brz_mysql::MysqlError;
use brz_redis::{Redis, RedisError, RedisService, SetExpiration, SetOptions};
use serde_json::Value;

const TTL_SECONDS: u64 = 600;
// Outlast the 30-second MySQL transaction timeout and Redis finalization.
const START_LEASE_SECONDS: u64 = 60;
const START_WAIT: Duration = Duration::from_secs(10);
const REDIS_RETRY_DELAY: Duration = Duration::from_millis(100);

pub fn pending_binding_index(user: i64) -> String {
    format!("subscription:binding:pending:index:{user}")
}

pub fn pending_binding_key(user: i64, channel: i64) -> String {
    format!("subscription:binding:pending:{user}:{channel}")
}

pub fn pending_binding_start_keys(index: &str) -> [String; 2] {
    [format!("{index}:undo"), format!("{index}:start")]
}

/// Correlate binding diagnostics without logging session or message identifiers.
pub fn binding_log_id(value: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

const READ_CURRENT: &str = r#"
if redis.call('get', KEYS[1]) ~= KEYS[2] then return nil end
return redis.call('get', KEYS[2])
"#;

const SNAPSHOT: &str = r#"
local now = redis.call('time')
local millis = now[1] * 1000 + math.floor(now[2] / 1000)
local index = redis.call('get', KEYS[1]) or ''
local function snapshot(key, value)
  local ttl = redis.call('pttl', key)
  return {value, ttl < 0 and ttl or millis + ttl}
end
-- A callback can still refresh a displaced channel and the index TTL.
local displaced = ''
if index ~= '' and index ~= KEYS[2] then displaced = redis.call('get', index) or '' end
-- Keep the session in slot 4 for the callback's lease guard.
local saved = {
  snapshot(KEYS[1], index),
  snapshot(KEYS[2], redis.call('get', KEYS[2]) or ''),
  false,
  ARGV[1]
}
return {cjson.encode(saved), displaced}
"#;

const START: &str = r#"
if redis.call('get', KEYS[4]) ~= ARGV[3] then return -1 end
local saved = cjson.decode(ARGV[4])
local index = redis.call('get', KEYS[1]) or ''
if index ~= saved[1][1] or (redis.call('get', KEYS[2]) or '') ~= saved[2][1] then return 0 end
if index ~= '' and index ~= KEYS[2] and (redis.call('get', index) or '') ~= ARGV[5] then return 0 end
-- One undo record per user also covers a lost START response.
redis.call('setex', KEYS[3], ARGV[2], ARGV[4])
redis.call('setex', KEYS[2], ARGV[2], ARGV[1])
redis.call('setex', KEYS[1], ARGV[2], KEYS[2])
return 1
"#;

const FINISH: &str = r#"
if redis.call('get', KEYS[4]) ~= ARGV[1] then return 0 end
local outcome = 1
-- A cancel or callback may have consumed the current attempt after commit.
if ARGV[2] ~= '' and redis.call('get', KEYS[1]) == KEYS[2]
  and redis.call('get', KEYS[2]) == ARGV[2] then
  local encoded = redis.call('get', KEYS[3])
  if encoded then
    local saved = cjson.decode(encoded)
    local function restore(key, entry)
      local expiry = entry[2]
      if expiry == -2 then
        redis.call('del', key)
      else
        redis.call('set', key, entry[1])
        if expiry ~= -1 then redis.call('pexpireat', key, expiry) end
      end
    end
    restore(KEYS[1], saved[1])
    restore(KEYS[2], saved[2])
    outcome = 2
  end
end
if ARGV[3] == 'start' then redis.call('del', KEYS[3]) end
redis.call('del', KEYS[4])
return outcome
"#;

const DELETE: &str = r#"
if redis.call('get', KEYS[1]) ~= KEYS[2] then return 0 end
local raw = redis.call('get', KEYS[2])
if not raw then return 0 end
local ok, pending = pcall(cjson.decode, raw)
if not ok or type(pending) ~= 'table' or pending.session_id ~= ARGV[1] then return 0 end
redis.call('del', KEYS[1], KEYS[2])
return 1
"#;

pub(super) struct PendingKeys<'a> {
    redis: &'a RedisService,
    user: i64,
    channel: i64,
    index: String,
    key: String,
    undo: String,
    lease: String,
}

impl<'a> PendingKeys<'a> {
    pub(super) fn new(redis: &'a RedisService, user: i64, channel: i64) -> Self {
        let index = pending_binding_index(user);
        let [undo, lease] = pending_binding_start_keys(&index);
        Self {
            redis,
            user,
            channel,
            undo,
            lease,
            index,
            key: pending_binding_key(user, channel),
        }
    }

    fn keys(&self) -> [&str; 2] {
        [self.index.as_str(), self.key.as_str()]
    }

    pub(super) async fn current(&self) -> Result<Option<Value>, MysqlError> {
        let raw: Option<String> = self
            .redis
            .eval(READ_CURRENT, self.keys(), [] as [&str; 0])
            .await
            .map_err(redis_error)?;
        Ok(raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .filter(Value::is_object))
    }

    // Keep HTTP binding mutations serialized through COMMIT and Redis
    // compensation. The MySQL user row unlocks before we learn the commit result.
    pub(super) async fn acquire_mutation(&self, token: &str) -> Result<bool, MysqlError> {
        let options = SetOptions::default()
            .with_expiration(SetExpiration::Seconds(START_LEASE_SECONDS))
            .if_absent();
        let deadline = tokio::time::Instant::now() + START_WAIT;
        let mut delay = REDIS_RETRY_DELAY;
        loop {
            match self
                .redis
                .set_with(self.lease.as_str(), token, options)
                .await
            {
                Ok(true) => return Ok(true),
                Ok(false) => {}
                Err(error) => {
                    // SET may have acquired the lease before its reply was lost.
                    self.release_mutation(token).await;
                    return Err(redis_error(error));
                }
            }
            if tokio::time::Instant::now() + delay >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_secs(1));
        }
    }

    pub(super) async fn start(&self, session: &str, raw: &str) -> Result<(), MysqlError> {
        let ttl = TTL_SECONDS.to_string();
        // A post-commit callback or expiration can invalidate the read-only snapshot.
        for _ in 0..2 {
            let (snapshot, displaced): (String, String) = self
                .redis
                .eval(SNAPSHOT, self.keys(), [session])
                .await
                .map_err(redis_error)?;
            let applied: i64 = self
                .redis
                .eval(
                    START,
                    self.write_keys(),
                    [raw, ttl.as_str(), session, &snapshot, &displaced],
                )
                .await
                .map_err(redis_error)?;
            match applied {
                1 => return Ok(()),
                -1 => {
                    return Err(MysqlError::InvalidQuery {
                        reason: "Subscription binding start lost its Redis lease".into(),
                    });
                }
                _ => {}
            }
        }
        Err(MysqlError::InvalidQuery {
            reason: "Subscription binding snapshot changed while starting".into(),
        })
    }

    fn write_keys(&self) -> [&str; 4] {
        [
            self.index.as_str(),
            self.key.as_str(),
            self.undo.as_str(),
            self.lease.as_str(),
        ]
    }

    pub(super) async fn finish_start(&self, session: &str, rollback: Option<&str>) {
        self.finish_mutation(session, rollback.unwrap_or_default(), "start")
            .await;
    }

    pub(super) async fn release_mutation(&self, token: &str) {
        self.finish_mutation(token, "", "release").await;
    }

    async fn finish_mutation(&self, token: &str, rollback: &str, operation: &str) {
        let finish = || {
            self.redis
                .eval(FINISH, self.write_keys(), [token, rollback, operation])
        };
        let mut result: Result<i64, _> = finish().await;
        // The token check also protects a new lease if the first FINISH applied.
        if result.as_ref().is_err_and(|error| error.is_retriable()) {
            tokio::time::sleep(REDIS_RETRY_DELAY).await;
            result = finish().await;
        }
        match result {
            Ok(outcome) if !rollback.is_empty() => tracing::info!(
                user_id = self.user,
                channel_id = self.channel,
                binding_attempt = binding_log_id(token),
                outcome,
                "Subscription binding Redis rollback finished"
            ),
            Err(error) => {
                tracing::warn!(%error, "Could not finalize subscription binding mutation in Redis");
            }
            Ok(_) => {}
        }
    }

    pub(super) async fn delete(&self, session: &str) -> Result<bool, MysqlError> {
        let deleted: i64 = self
            .redis
            .eval(DELETE, self.keys(), [session])
            .await
            .map_err(redis_error)?;
        tracing::info!(
            user_id = self.user,
            channel_id = self.channel,
            binding_attempt = binding_log_id(session),
            deleted = deleted == 1,
            "Subscription binding Redis cancellation finished"
        );
        Ok(deleted == 1)
    }
}

fn redis_error(error: RedisError) -> MysqlError {
    tracing::warn!(%error, "Subscription binding Redis operation failed");
    MysqlError::InvalidQuery {
        reason: "Subscription binding Redis operation failed".into(),
    }
}
