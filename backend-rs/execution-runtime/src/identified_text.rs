// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Atomic appends addressed by provider item ID and Unicode character offset.
use brz_redis::{Redis, RedisResult};
use serde_json::Value;

use super::{
    BLOCK_CONTENT_KEY_FIELD, STREAMING_TTL, block_content_key, blocks_key, now_epoch_ms,
    streaming_key, text_block_json, text_block_key, thinking_block_key,
};
use wegent_python_compat::py_json::python_dumps;

// Redis strings contain UTF-8 bytes; offsets count Unicode code points.
const APPEND_IDENTIFIED_TEXT: &str = concat!(
    include_str!("block_index.lua"),
    r#"
local count = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', KEYS[3]) or '0')
local offset = tonumber(ARGV[1]) or current
if offset + count <= current then return 0 end
if offset > current then return redis.error_reply('Non-contiguous text block offset') end
local chunk_size = 256
local max_bytes = 1048576
local previous_index, previous_raw
local previous = redis.call('GET', KEYS[5])
if previous and previous ~= ARGV[6] then
    local idx, raw, has_more = find_block_chunk(KEYS[4], KEYS[7], previous, ARGV[5], chunk_size, max_bytes)
    if has_more then return -1 end
    previous_index, previous_raw = idx, raw
end
local thinking_index, thinking_raw
local thinking = redis.call('GET', KEYS[6])
if thinking then
    local idx, raw, has_more = find_block_chunk(KEYS[4], KEYS[7], thinking, ARGV[5], chunk_size, max_bytes)
    if has_more then return -1 end
    thinking_index, thinking_raw = idx, raw
end
local function mark_done(index, raw)
    if index then
        local block = cjson.decode(raw)
        block.status = 'done'
        redis.call('LSET', KEYS[4], index, cjson.encode(block))
    end
end
if previous_index then mark_done(previous_index, previous_raw) end
if thinking then
    mark_done(thinking_index, thinking_raw)
    redis.call('DEL', KEYS[6])
end
local skip = current - offset
local cursor = 1
for index = 1, skip do
    cursor = cursor + 1
    while cursor <= #ARGV[3] do
        local byte = string.byte(ARGV[3], cursor)
        if byte < 128 or byte >= 192 then break end
        cursor = cursor + 1
    end
end
if redis.call('EXISTS', KEYS[3]) == 0 then
    local index = redis.call('RPUSH', KEYS[4], ARGV[4]) - 1
    record_block_position(KEYS[4], KEYS[7], ARGV[6], index, ARGV[5])
end
local delta = string.sub(ARGV[3], cursor)
redis.call('APPEND', KEYS[1], delta)
redis.call('APPEND', KEYS[2], delta)
redis.call('SET', KEYS[3], offset + count, 'EX', ARGV[5])
redis.call('SET', KEYS[5], ARGV[6], 'EX', ARGV[5])
redis.call('EXPIRE', KEYS[1], ARGV[5])
redis.call('EXPIRE', KEYS[2], ARGV[5])
redis.call('EXPIRE', KEYS[4], ARGV[5])
redis.call('EXPIRE', KEYS[7], ARGV[5])
return count - skip
"#
);

const MAX_APPEND_SCAN_RETRIES: usize = 4096;

/// Atomically append the unseen UTF-8 suffix to the stream and identified block.
/// Offsets count Unicode code points: replays are ignored, overlaps are trimmed,
/// and forward gaps fail before any block or content state changes.
#[tracing::instrument(skip_all, fields(subtask_id = subtask_id, block_id = block_id, offset = ?offset))]
pub(super) async fn append<R: Redis>(
    redis: &R,
    subtask_id: i64,
    content: &str,
    block_id: &str,
    offset: Option<u64>,
) -> RedisResult<()> {
    if content.is_empty() {
        return Ok(());
    }
    let content_key = block_content_key(subtask_id, block_id);
    let mut block = text_block_json(block_id.to_string(), now_epoch_ms());
    block.insert(
        BLOCK_CONTENT_KEY_FIELD.into(),
        Value::String(content_key.clone()),
    );
    let keys = [
        streaming_key(subtask_id),
        content_key.clone(),
        format!("{content_key}:offset"),
        blocks_key(subtask_id),
        text_block_key(subtask_id),
        thinking_block_key(subtask_id),
        super::block_index::key(subtask_id),
    ];
    let arguments = [
        offset.map(|offset| offset.to_string()).unwrap_or_default(),
        content.chars().count().to_string(),
        content.to_string(),
        python_dumps(&Value::Object(block)),
        STREAMING_TTL.to_string(),
        block_id.to_string(),
    ];
    for _ in 0..MAX_APPEND_SCAN_RETRIES {
        let written: i64 = redis
            .eval(APPEND_IDENTIFIED_TEXT, &keys, &arguments)
            .await?;
        if written >= 0 {
            return Ok(());
        }
        tokio::task::yield_now().await;
    }
    Err(brz_redis::RedisError::new(
        brz_redis::ErrorKind::ClientError,
        format!("identified_text::append exceeded chunk scan budget ({MAX_APPEND_SCAN_RETRIES})"),
    ))
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use brz_redis::{
        EncodeRedisArg, EncodeRedisArgs, FromRedisBulk, FromRedisValue, RedisResult, RedisValues,
        Value as RedisValue,
    };

    use super::*;

    struct ScriptedAppendRedis {
        replies: Mutex<VecDeque<RedisValue>>,
        eval_count: Mutex<usize>,
    }

    impl ScriptedAppendRedis {
        fn new(replies: Vec<RedisValue>) -> Self {
            Self {
                replies: Mutex::new(replies.into()),
                eval_count: Mutex::new(0),
            }
        }
    }

    impl Redis for ScriptedAppendRedis {
        async fn eval<S, K, A, R>(&self, _script: S, _keys: K, _arguments: A) -> RedisResult<R>
        where
            S: EncodeRedisArg + Send,
            K: EncodeRedisArgs + Send,
            A: EncodeRedisArgs + Send,
            R: FromRedisValue + Send,
        {
            *self.eval_count.lock().unwrap() += 1;
            let next = self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(RedisValue::Int(0));
            R::from_redis_value(&next)
        }

        async fn get<K, R>(&self, _key: K) -> RedisResult<Option<R>>
        where
            K: EncodeRedisArg + Send,
            R: FromRedisBulk + Send,
        {
            Ok(None)
        }

        async fn set<K, V>(&self, _key: K, _value: V) -> RedisResult<()>
        where
            K: EncodeRedisArg + Send,
            V: EncodeRedisArg + Send,
        {
            Ok(())
        }

        async fn del_many<K>(&self, _keys: K) -> RedisResult<i64>
        where
            K: EncodeRedisArgs + Send,
        {
            Ok(0)
        }

        async fn mget<K, R>(&self, _keys: K) -> RedisResult<Vec<Option<R>>>
        where
            K: EncodeRedisArgs + Send,
            R: FromRedisBulk + Send,
        {
            Ok(Vec::new())
        }

        async fn pfcount<K>(&self, _keys: K) -> RedisResult<i64>
        where
            K: EncodeRedisArgs + Send,
        {
            Ok(0)
        }

        async fn hget<K, F, R>(&self, _key: K, _field: F) -> RedisResult<Option<R>>
        where
            K: EncodeRedisArg + Send,
            F: EncodeRedisArg + Send,
            R: FromRedisBulk + Send,
        {
            Ok(None)
        }

        async fn hmget<K, F, R>(&self, _key: K, _fields: F) -> RedisResult<RedisValues<R>>
        where
            K: EncodeRedisArg + Send,
            F: EncodeRedisArgs + Send,
            R: FromRedisBulk + Send,
        {
            Err(brz_redis::RedisError::new(
                brz_redis::ErrorKind::ClientError,
                "stub does not serve HMGET",
            ))
        }
    }

    #[tokio::test]
    async fn append_retries_when_lua_needs_more_index_chunks() {
        let redis = ScriptedAppendRedis::new(vec![
            RedisValue::Int(-1),
            RedisValue::Int(-1),
            RedisValue::Int(5),
        ]);

        append(&redis, 9, "hello", "text-2", Some(0))
            .await
            .expect("append succeeds after chunked index warm");

        assert_eq!(*redis.eval_count.lock().unwrap(), 3);
    }

    #[tokio::test]
    async fn append_errors_when_chunk_retry_budget_is_exhausted() {
        let redis = ScriptedAppendRedis::new(vec![RedisValue::Int(-1); MAX_APPEND_SCAN_RETRIES]);

        let err = append(&redis, 9, "hello", "text-2", Some(0))
            .await
            .expect_err("exhausted retry budget must error");

        assert!(err.to_string().contains("exceeded chunk scan budget"));
        assert_eq!(*redis.eval_count.lock().unwrap(), MAX_APPEND_SCAN_RETRIES);
    }
}
