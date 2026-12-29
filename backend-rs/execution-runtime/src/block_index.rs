// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Positional lookup shared with the atomic identified-text writer.
//! Python uses the same hash key, prefixed ID fields and suffix watermark.
use brz_redis::{Redis, RedisResult};
use serde_json::{Map, Value};

use super::{STREAMING_TTL, blocks_key};

pub(super) const SCAN_CHUNK_SIZE: usize = 256;
pub(super) const SCAN_MAX_BYTES: usize = 1024 * 1024;
const MAX_SCAN_CHUNKS: usize = 4096;

const FIND_BLOCK: &str = concat!(
    include_str!("block_index.lua"),
    "\nlocal index, raw, has_more = find_block_chunk(KEYS[1], KEYS[2], ARGV[1], ARGV[2], ARGV[3], ARGV[4])\n",
    "if index then return {'found', tostring(index), raw} end\n",
    "if has_more then return {'more'} end\n",
    "return {}\n"
);

const RECORD_BLOCK: &str = concat!(
    include_str!("block_index.lua"),
    "\nrecord_block_position(KEYS[1], KEYS[2], ARGV[1], ARGV[2], ARGV[3])\nreturn 1\n"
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

pub(super) async fn find<R: Redis>(
    redis: &R,
    subtask_id: i64,
    block_id: &str,
) -> RedisResult<Option<(i64, Map<String, Value>)>> {
    let list_key = blocks_key(subtask_id);
    let index_key = key(subtask_id);
    for _ in 0..MAX_SCAN_CHUNKS {
        let result: Vec<String> = redis
            .eval(
                FIND_BLOCK,
                [list_key.as_str(), index_key.as_str()],
                [
                    block_id.to_string(),
                    STREAMING_TTL.to_string(),
                    SCAN_CHUNK_SIZE.to_string(),
                    SCAN_MAX_BYTES.to_string(),
                ],
            )
            .await?;
        match result.as_slice() {
            [tag] if tag == "more" => {
                tokio::task::yield_now().await;
                continue;
            }
            [tag, position, raw] if tag == "found" => {
                let (Ok(position), Ok(Value::Object(block))) =
                    (position.parse::<i64>(), serde_json::from_str::<Value>(raw))
                else {
                    return Ok(None);
                };
                return Ok(Some((position, block)));
            }
            _ => return Ok(None),
        }
    }
    tracing::warn!(
        subtask_id,
        block_id,
        max_chunks = MAX_SCAN_CHUNKS,
        "block_index::find exceeded chunk scan budget"
    );
    Err(brz_redis::RedisError::new(
        brz_redis::ErrorKind::ClientError,
        format!("block_index::find exceeded chunk scan budget ({MAX_SCAN_CHUNKS})"),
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
            RedisValue::Array(vec![bulk("more")]),
            RedisValue::Array(vec![bulk("more")]),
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
            assert_eq!(call[3], STREAMING_TTL.to_string());
            assert_eq!(call[4], SCAN_CHUNK_SIZE.to_string());
            assert_eq!(call[5], SCAN_MAX_BYTES.to_string());
        }
    }

    #[tokio::test]
    async fn find_returns_none_after_final_chunk_miss() {
        let redis = ScriptedEvalRedis::new(vec![
            RedisValue::Array(vec![bulk("more")]),
            RedisValue::Array(Vec::new()),
        ]);

        let found = find(&redis, 42, "missing").await.expect("chunked find");

        assert!(found.is_none());
        assert_eq!(redis.eval_args.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn find_returns_error_when_chunk_budget_is_exhausted() {
        let replies = vec![RedisValue::Array(vec![bulk("more")]); MAX_SCAN_CHUNKS];
        let redis = ScriptedEvalRedis::new(replies);

        let err = find(&redis, 42, "stuck")
            .await
            .expect_err("exhausted scan budget must return error, not None");

        assert!(err.to_string().contains("exceeded chunk scan budget"));
        assert_eq!(redis.eval_args.lock().unwrap().len(), MAX_SCAN_CHUNKS);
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
}
