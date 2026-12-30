// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Positional lookup shared with the atomic identified-text writer.
//! Python uses the same hash key, prefixed ID fields and suffix watermark.
use brz_redis::{Redis, RedisResult};
use serde_json::{Map, Value};

use super::{STREAMING_TTL, blocks_key};

const SCAN_CHUNK_SIZE: usize = 256;
const SCAN_MAX_BYTES: usize = 1024 * 1024;
pub(super) const MAX_REPAIR_RETRIES: usize = 4096;

const FIND_BLOCK: &str = concat!(
    include_str!("block_index.lua"),
    r#"
-- Large hits are verified in Rust. Discard a stale mapping only if it is
-- still the one that failed validation.
if ARGV[2] ~= '' and redis.call('HGET', KEYS[2], 'block:' .. ARGV[1]) == ARGV[2] then
    redis.call('UNLINK', KEYS[2])
end
local pos, raw, start = find_block(KEYS[1], KEYS[2], ARGV[1])
if start then return {'more', tostring(start)} end
if pos then return {'found', tostring(pos), raw} end
return {}
"#
);

// The list is append-only except for in-place updates preserving the ID.
// Publish only if neither another repair nor a list reset moved our boundary.
const PUBLISH_PAGE: &str = concat!(
    include_str!("block_index.lua"),
    r#"
local blocks, index = KEYS[1], KEYS[2]
local start = tonumber(ARGV[1])
local length = redis.call('LLEN', blocks)
local stop = start + #ARGV - 3
if stop > length or watermark(blocks, index, length) ~= start then return 0 end
local last = redis.call('LINDEX', blocks, stop - 1)
if not last or redis.sha1hex(last) ~= ARGV[3] then return 0 end
local previous = tonumber(redis.call('HGET', index, '_watermark') or '0')
if previous > start and ARGV[4] ~= 'block:' .. (redis.call('HGET', index, '_watermark_id') or '') then
    redis.call('UNLINK', index)
    return 0
end
for i = 4, #ARGV do
    if ARGV[i] ~= '' then
        redis.call('HSET', index, ARGV[i], start + i - 4)
    end
end
advance(index, stop, string.sub(ARGV[#ARGV], 7), last, ARGV[2])
return length
"#
);

const RECORD_BLOCK: &str = concat!(
    include_str!("block_index.lua"),
    "\nrecord_block_position(KEYS[1], KEYS[2], ARGV[1], tonumber(ARGV[2]), ARGV[3])\nreturn 1\n"
);

pub(super) fn key(subtask_id: i64) -> String {
    format!("chat:streaming:blocks_index:{subtask_id}")
}

pub(super) async fn record<R: Redis>(
    redis: &R,
    subtask_id: i64,
    block_id: &str,
    position: i64,
) -> RedisResult<()> {
    let list_key = blocks_key(subtask_id);
    let key = key(subtask_id);
    let _: i64 = redis
        .eval(
            RECORD_BLOCK,
            [list_key, key],
            [
                block_id.to_string(),
                position.to_string(),
                STREAMING_TTL.to_string(),
            ],
        )
        .await?;
    Ok(())
}

// Borrow the encoded values so large nested tool outputs are skipped without
// allocating a JSON tree or unescaping their contents.
fn index_field(raw: &[u8]) -> Option<String> {
    use std::collections::BTreeMap;
    let fields =
        serde_json::from_slice::<BTreeMap<String, &serde_json::value::RawValue>>(raw).ok()?;
    let id: String = serde_json::from_str(fields.get("id")?.get()).ok()?;
    Some(format!("block:{id}"))
}

/// Read outside EVAL. Redis 4 lists have no byte-range cursor. Probe one
/// row, cap growth and limit published fields independently of payload size.
pub(super) async fn repair<R: Redis>(
    redis: &R,
    list: &str,
    index: &str,
    mut start: i64,
) -> RedisResult<()> {
    use sha1::{Digest, Sha1};
    let mut page_size = 1;
    // Finish the snapshot even for very long histories. Only a new attempt
    // after contention consumes the caller's retry budget.
    let mut snapshot = None;
    loop {
        // A replica may lag behind the EVAL that supplied this cursor.
        let mut range = brz_redis::cmd("LRANGE");
        range.arg(list).arg(start).arg(start + page_size as i64 - 1);
        let rows: Vec<brz_redis::RedisBytes> = redis.command(range).await?;
        if rows.is_empty() {
            return Ok(());
        }
        let largest = rows.iter().map(|row| row.len()).max().unwrap_or(1).max(1);
        page_size = (SCAN_MAX_BYTES / largest).clamp(1, SCAN_CHUNK_SIZE.min(page_size * 4));
        let mut args = vec![start.to_string(), STREAMING_TTL.to_string(), String::new()];
        let mut remaining = SCAN_MAX_BYTES;
        for raw in &rows {
            let field = index_field(raw).unwrap_or_default();
            if field.len() > remaining && args.len() > 3 {
                break;
            }
            remaining = remaining.saturating_sub(field.len());
            args.push(field);
        }
        args[2] = format!("{:x}", Sha1::digest(&rows[args.len() - 4]));
        start += (args.len() - 3) as i64;
        let length: i64 = redis.eval(PUBLISH_PAGE, [list, index], args).await?;
        if length == 0 || start >= *snapshot.get_or_insert(length) {
            break;
        }
    }
    Ok(())
}

pub(super) async fn find<R: Redis>(
    redis: &R,
    subtask_id: i64,
    block_id: &str,
) -> RedisResult<Option<(i64, Map<String, Value>)>> {
    let list_key = blocks_key(subtask_id);
    let index_key = key(subtask_id);
    let mut stale = None;
    for attempt in 0..=MAX_REPAIR_RETRIES {
        let result: Vec<String> = redis
            .eval(
                FIND_BLOCK,
                [list_key.as_str(), index_key.as_str()],
                [block_id, stale.as_deref().unwrap_or_default()],
            )
            .await?;
        match result.as_slice() {
            [tag, start] if tag == "more" => {
                let start = start.parse().map_err(|_| {
                    brz_redis::RedisError::new(
                        brz_redis::ErrorKind::ClientError,
                        "invalid block index cursor",
                    )
                })?;
                if attempt == MAX_REPAIR_RETRIES {
                    break;
                }
                stale = None;
                repair(redis, &list_key, &index_key, start).await?;
            }
            [tag, position, raw] if tag == "found" => {
                if let (Ok(pos), Ok(Value::Object(block))) =
                    (position.parse::<i64>(), serde_json::from_str::<Value>(raw))
                    && block.get("id").and_then(Value::as_str) == Some(block_id)
                {
                    return Ok(Some((pos, block)));
                }
                stale = Some(position.clone());
                continue;
            }
            _ => return Ok(None),
        }
    }
    tracing::warn!(
        subtask_id,
        block_id,
        max_retries = MAX_REPAIR_RETRIES,
        "block_index::find exceeded chunk scan budget"
    );
    Err(brz_redis::RedisError::new(
        brz_redis::ErrorKind::ClientError,
        format!("block_index::find exceeded chunk scan budget ({MAX_REPAIR_RETRIES})"),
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

    use super::super::identified_text::append;
    use super::*;

    struct ScriptedEvalRedis {
        replies: Mutex<VecDeque<RedisValue>>,
        eval_args: Mutex<Vec<Vec<String>>>,
    }

    impl ScriptedEvalRedis {
        fn new(replies: Vec<RedisValue>) -> Self {
            Self {
                replies: Mutex::new(replies.into()),
                eval_args: Mutex::new(Vec::new()),
            }
        }
    }

    impl Redis for ScriptedEvalRedis {
        async fn eval<S, K, A, R>(&self, _script: S, keys: K, arguments: A) -> RedisResult<R>
        where
            S: EncodeRedisArg + Send,
            K: EncodeRedisArgs + Send,
            A: EncodeRedisArgs + Send,
            R: FromRedisValue + Send,
        {
            let mut command = brz_redis::cmd("EVAL");
            keys.encode_args(&mut command)?;
            arguments.encode_args(&mut command)?;
            let args = (1..command.arg_count())
                .filter_map(|index| command.arg_at(index))
                .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                .collect();
            self.eval_args.lock().unwrap().push(args);
            let next = self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(RedisValue::Array(Vec::new()));
            R::from_redis_value(&next)
        }

        async fn command<R: FromRedisValue + Send>(
            &self,
            _command: brz_redis::Cmd,
        ) -> RedisResult<R> {
            R::from_redis_value(&RedisValue::Array(Vec::new()))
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

    fn bulk(text: &str) -> RedisValue {
        RedisValue::BulkString(text.as_bytes().to_vec().into())
    }

    #[tokio::test]
    async fn find_loops_through_bounded_chunks_until_found() {
        let redis = ScriptedEvalRedis::new(vec![
            RedisValue::Array(vec![bulk("more"), bulk("0")]),
            RedisValue::Array(vec![bulk("more"), bulk("0")]),
            RedisValue::Array(vec![
                bulk("found"),
                bulk("600"),
                bulk(r#"{"id":"tool-600","type":"tool","status":"pending"}"#),
            ]),
        ]);

        let found = find(&redis, 42, "tool-600")
            .await
            .expect("chunked find")
            .expect("block found");

        assert_eq!(found.0, 600);
        assert_eq!(found.1["id"], "tool-600");
        let calls = redis.eval_args.lock().unwrap();
        assert_eq!(calls.len(), 3);
        for call in calls.iter() {
            assert_eq!(call[0], "chat:streaming:blocks:42");
            assert_eq!(call[1], "chat:streaming:blocks_index:42");
            assert_eq!(call[2], "tool-600");
        }
    }

    #[tokio::test]
    async fn find_returns_none_after_final_chunk_miss() {
        let redis = ScriptedEvalRedis::new(vec![
            RedisValue::Array(vec![bulk("more"), bulk("0")]),
            RedisValue::Array(Vec::new()),
        ]);

        let found = find(&redis, 42, "missing").await.expect("chunked find");

        assert!(found.is_none());
        assert_eq!(redis.eval_args.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn find_returns_error_when_chunk_budget_is_exhausted() {
        let replies =
            vec![RedisValue::Array(vec![bulk("more"), bulk("0")]); MAX_REPAIR_RETRIES + 1];
        let redis = ScriptedEvalRedis::new(replies);

        let err = find(&redis, 42, "stuck")
            .await
            .expect_err("exhausted scan budget must return error, not None");

        assert!(err.to_string().contains("exceeded chunk scan budget"));
        assert_eq!(
            redis.eval_args.lock().unwrap().len(),
            MAX_REPAIR_RETRIES + 1
        );
    }

    #[tokio::test]
    async fn record_passes_block_position_and_ttl_to_atomic_script() {
        let redis = ScriptedEvalRedis::new(vec![RedisValue::Int(1)]);

        record(&redis, 42, "tool-1", 0).await.expect("record");

        let calls = redis.eval_args.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0],
            vec![
                "chat:streaming:blocks:42",
                "chat:streaming:blocks_index:42",
                "tool-1",
                "0",
                &STREAMING_TTL.to_string()
            ]
        );
    }
    #[tokio::test]
    async fn append_retries_when_lua_needs_more_index_chunks() {
        let redis = ScriptedEvalRedis::new(vec![
            RedisValue::Int(-1),
            RedisValue::Int(-1),
            RedisValue::Int(5),
        ]);

        append(&redis, 9, "hello", "text-2", Some(0))
            .await
            .expect("append succeeds after chunked index warm");

        assert_eq!(redis.eval_args.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn append_errors_when_chunk_retry_budget_is_exhausted() {
        let redis = ScriptedEvalRedis::new(vec![RedisValue::Int(-1); MAX_REPAIR_RETRIES + 1]);

        let err = append(&redis, 9, "hello", "text-2", Some(0))
            .await
            .expect_err("exhausted retry budget must error");

        assert!(err.to_string().contains("exceeded chunk scan budget"));
        assert_eq!(
            redis.eval_args.lock().unwrap().len(),
            MAX_REPAIR_RETRIES + 1
        );
    }
}
