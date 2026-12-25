// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_mysql::MysqlError;
use brz_redis::{Redis, RedisError, RedisService, SetExpiration, SetOptions};
use serde_json::Value;

const TTL_SECONDS: u64 = 600;
// Outlast the 30-second MySQL transaction timeout and Redis finalization.
const START_LEASE_SECONDS: u64 = 60;
const START_WAIT: Duration = Duration::from_secs(10);
const START_POLL: Duration = Duration::from_millis(100);

pub fn pending_binding_index(user: i64) -> String {
    format!("subscription:binding:pending:index:{user}")
}

pub fn pending_binding_key(user: i64, channel: i64) -> String {
    format!("subscription:binding:pending:{user}:{channel}")
}

pub fn pending_binding_start_keys(index: &str) -> [String; 2] {
    [format!("{index}:undo"), format!("{index}:start")]
}

const READ_CURRENT: &str = r#"
if redis.call('get', KEYS[1]) ~= KEYS[2] then return nil end
return redis.call('get', KEYS[2])
"#;

const START: &str = r#"
if redis.call('get', KEYS[4]) ~= ARGV[3] then return 0 end
local function snapshot(key)
  return {redis.call('get', key) or '', redis.call('pttl', key)}
end
local now = redis.call('time')
local saved = cmsgpack.pack({
  snapshot(KEYS[1]), snapshot(KEYS[2]), now[1] * 1000 + math.floor(now[2] / 1000), ARGV[3]
})
-- One undo record per user also covers a lost START response.
redis.call('setex', KEYS[3], ARGV[2], saved)
redis.call('setex', KEYS[2], ARGV[2], ARGV[1])
redis.call('setex', KEYS[1], ARGV[2], KEYS[2])
return 1
"#;

const FINISH: &str = r#"
if redis.call('get', KEYS[4]) ~= ARGV[1] then return 0 end
-- A cancel or callback may have consumed the current attempt after commit.
if ARGV[2] ~= '' and redis.call('get', KEYS[1]) == KEYS[2]
  and redis.call('get', KEYS[2]) == ARGV[2] then
  local packed = redis.call('get', KEYS[3])
  if packed then
    local saved = cmsgpack.unpack(packed)
    local now = redis.call('time')
    local elapsed = math.max(0, now[1] * 1000 + math.floor(now[2] / 1000) - saved[3])
    local function restore(key, entry)
      local ttl = entry[2]
      if ttl == -1 then
        redis.call('set', key, entry[1])
      elseif ttl > elapsed then
        redis.call('psetex', key, ttl - elapsed, entry[1])
      else
        redis.call('del', key)
      end
    end
    restore(KEYS[1], saved[1])
    restore(KEYS[2], saved[2])
  end
end
if ARGV[3] == 'start' then redis.call('del', KEYS[3]) end
redis.call('del', KEYS[4])
return 1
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
        let mut delay = START_POLL;
        loop {
            if self
                .redis
                .set_with(self.lease.as_str(), token, options)
                .await
                .map_err(redis_error)?
            {
                return Ok(true);
            }
            if tokio::time::Instant::now() + delay >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_secs(1));
        }
    }

    pub(super) async fn start(&self, session: &str, raw: &str) -> Result<(), MysqlError> {
        let applied: i64 = self
            .redis
            .eval(START, self.write_keys(), (raw, TTL_SECONDS, session))
            .await
            .map_err(redis_error)?;
        if applied != 1 {
            return Err(MysqlError::InvalidQuery {
                reason: "Subscription binding start lost its Redis lease".into(),
            });
        }
        Ok(())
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

    pub(super) async fn finish_cancel(&self, token: &str) {
        self.finish_mutation(token, "", "cancel").await;
    }

    async fn finish_mutation(&self, token: &str, rollback: &str, operation: &str) {
        let result: Result<i64, _> = self
            .redis
            .eval(FINISH, self.write_keys(), [token, rollback, operation])
            .await;
        if let Err(error) = result {
            tracing::warn!(%error, "Could not finalize subscription binding mutation in Redis");
        }
    }

    pub(super) async fn delete(&self, session: &str) -> Result<bool, MysqlError> {
        let deleted: i64 = self
            .redis
            .eval(DELETE, self.keys(), [session])
            .await
            .map_err(redis_error)?;
        Ok(deleted == 1)
    }
}

fn redis_error(error: RedisError) -> MysqlError {
    tracing::warn!(%error, "Subscription binding Redis operation failed");
    MysqlError::InvalidQuery {
        reason: "Subscription binding Redis operation failed".into(),
    }
}
