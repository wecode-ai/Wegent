// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::MysqlError;
use brz_redis::{Redis, RedisError, RedisService};
use serde_json::Value;

const TTL_SECONDS: u64 = 600;

pub fn pending_binding_index(user: i64) -> String {
    format!("subscription:binding:pending:index:{user}")
}

pub fn pending_binding_key(user: i64, channel: i64) -> String {
    format!("subscription:binding:pending:{user}:{channel}")
}

const READ_CURRENT: &str = r#"
if redis.call('get', KEYS[1]) ~= KEYS[2] then return nil end
return redis.call('get', KEYS[2])
"#;

const START: &str = r#"
local function snapshot(key)
  return {redis.call('get', key) or '', redis.call('pttl', key)}
end
local now = redis.call('time')
local saved = cmsgpack.pack({
  snapshot(KEYS[1]), snapshot(KEYS[2]), now[1] * 1000 + math.floor(now[2] / 1000)
})
-- One undo record per user also covers a lost START response.
redis.call('setex', KEYS[3], ARGV[2], saved)
redis.call('setex', KEYS[2], ARGV[2], ARGV[1])
redis.call('setex', KEYS[1], ARGV[2], KEYS[2])
return 1
"#;

const RESTORE: &str = r#"
-- A replacement may have started after the failed MySQL transaction unlocked.
if redis.call('get', KEYS[1]) ~= KEYS[2] or redis.call('get', KEYS[2]) ~= ARGV[1] then
  return 0
end
local packed = redis.call('get', KEYS[3])
if not packed then return 0 end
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
redis.call('del', KEYS[3])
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
}

impl<'a> PendingKeys<'a> {
    pub(super) fn new(redis: &'a RedisService, user: i64, channel: i64) -> Self {
        let index = pending_binding_index(user);
        Self {
            redis,
            undo: format!("{index}:undo"),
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

    pub(super) async fn start(&self, raw: &str) -> Result<(), MysqlError> {
        let _: i64 = self
            .redis
            .eval(START, self.write_keys(), (raw, TTL_SECONDS))
            .await
            .map_err(redis_error)?;
        Ok(())
    }

    fn write_keys(&self) -> [&str; 3] {
        [self.index.as_str(), self.key.as_str(), self.undo.as_str()]
    }

    pub(super) async fn restore(&self, raw: &str) {
        let result: Result<i64, _> = self.redis.eval(RESTORE, self.write_keys(), [raw]).await;
        if let Err(error) = result {
            tracing::warn!(%error, "Could not restore Redis state after a failed binding start");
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
