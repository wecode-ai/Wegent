// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `session_manager` streaming Redis state shared by the responses cancel and
//! delete flows (`app/services/chat/storage/session.py`).
//!
//! `cancel_stream` sets the cross-worker cancellation flag, `unregister_stream`
//! clears it again, `delete_streaming_content` drops the accumulated partial
//! content, and `streaming_content` reads it back. Each helper mirrors the
//! source's `except Exception` swallow: a Redis failure is logged and treated
//! as absent.
use brz_redis::{Redis, RedisKey2};

/// `session_manager.CANCEL_KEY_PREFIX`.
const CANCEL_KEY_PREFIX: &str = "chat:cancel:";
const CANCEL_INTENT_KEY_PREFIX: &str = "chat:cancel-intent:";
/// Registration must preserve cancellation admitted before the owner starts.
pub const REGISTER_SCRIPT: &str = "
if redis.call('EXISTS', KEYS[2]) == 0 then
    return redis.call('DEL', KEYS[1])
end
return 0
";
/// `session_manager.STREAMING_KEY_PREFIX`.
const STREAMING_KEY_PREFIX: &str = "chat:streaming:";
/// `session_manager.CANCEL_FLAG_TTL` (seconds).
const CANCEL_FLAG_TTL: u64 = 300;

/// Cancellation flag shared by the Socket.IO and HTTP SSE entrypoints.
pub fn cancel_key(subtask_id: i64) -> String {
    format!("{CANCEL_KEY_PREFIX}{subtask_id}")
}

fn cancel_intent_key(subtask_id: i64) -> String {
    format!("{CANCEL_INTENT_KEY_PREFIX}{subtask_id}")
}

/// Mark a cancellation admitted before the stream owner finishes opening.
pub async fn request_cancellation<R: Redis>(
    redis: &R,
    subtask_id: i64,
) -> brz_redis::RedisResult<i64> {
    redis
        .eval(
            "redis.call('SET', KEYS[1], 'true', 'EX', ARGV[1]); redis.call('SET', KEYS[2], 'true', 'EX', ARGV[1]); return 1",
            [cancel_key(subtask_id), cancel_intent_key(subtask_id)],
            [CANCEL_FLAG_TTL],
        )
        .await
}

/// `session_manager.cancel_stream`: `SET chat:cancel:{subtask_id} true EX 300`.
pub async fn cancel_stream<R>(redis: Option<&R>, subtask_id: i64)
where
    R: Redis,
{
    let Some(redis) = redis else {
        return;
    };
    let key = RedisKey2(CANCEL_KEY_PREFIX, subtask_id);
    let options = brz_redis::SetOptions::default()
        .with_expiration(brz_redis::SetExpiration::Seconds(CANCEL_FLAG_TTL));
    if let Err(error) = redis.set_with(key, "true", options).await {
        tracing::error!(%error, subtask_id, "failed to set Redis cancel flag");
    }
}

/// `session_manager.delete_streaming_content`: `DEL chat:streaming:{id}`.
pub async fn delete_streaming_content<R>(redis: Option<&R>, subtask_id: i64)
where
    R: Redis,
{
    let Some(redis) = redis else {
        return;
    };
    let key = RedisKey2(STREAMING_KEY_PREFIX, subtask_id);
    if let Err(error) = redis.del(key).await {
        tracing::error!(%error, subtask_id, "failed to delete streaming content");
    }
}

/// Register without erasing a cancellation whose SQL transaction is committing.
pub async fn register_stream<R>(redis: Option<&R>, subtask_id: i64)
where
    R: Redis,
{
    let Some(redis) = redis else {
        return;
    };
    let keys = [cancel_key(subtask_id), cancel_intent_key(subtask_id)];
    let result: brz_redis::RedisResult<i64> =
        redis.eval(REGISTER_SCRIPT, keys, [] as [&str; 0]).await;
    if let Err(error) = result {
        tracing::warn!(%error, subtask_id, "failed to register Redis cancel lifecycle");
    }
}

/// `session_manager.unregister_stream`: atomically close the intent and flag.
pub async fn unregister_stream<R>(redis: Option<&R>, subtask_id: i64)
where
    R: Redis,
{
    let Some(redis) = redis else {
        return;
    };
    let keys = [cancel_key(subtask_id), cancel_intent_key(subtask_id)];
    if let Err(error) = redis.del_many(keys).await {
        tracing::warn!(%error, subtask_id, "failed to close Redis cancel lifecycle");
    }
}

/// `session_manager.get_streaming_content`: the raw string accumulated under
/// `chat:streaming:{subtask_id}`, or `None` on a miss or Redis error (the
/// source swallows the exception).
pub async fn streaming_content<R>(redis: Option<&R>, subtask_id: i64) -> Option<String>
where
    R: Redis,
{
    let redis = redis?;
    let key = RedisKey2(STREAMING_KEY_PREFIX, subtask_id);
    let content: Option<Vec<u8>> = match redis.get(key).await {
        Ok(content) => content,
        Err(error) => {
            tracing::error!(%error, subtask_id, "error getting streaming content");
            None
        }
    };
    content.map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `session_manager.is_cancelled`'s Redis half: the cache stores
/// `orjson.dumps(True)`, so only the `true` payload cancels.
pub async fn is_cancelled<R: Redis>(redis: &R, key: &str) -> bool {
    matches!(
        redis.get::<_, String>(key).await,
        Ok(Some(flag)) if flag == "true"
    )
}

#[test]
fn registration_preserves_the_python_multiline_script() {
    assert_eq!(REGISTER_SCRIPT.len(), 95);
    assert!(REGISTER_SCRIPT.starts_with("\nif redis.call('EXISTS', KEYS[2])"));
    assert!(REGISTER_SCRIPT.ends_with("return 0\n"));
}
