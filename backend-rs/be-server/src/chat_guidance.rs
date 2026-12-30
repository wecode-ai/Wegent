// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/internal/chat/guidance/{task_id}/{subtask_id}/expire` — expire
//! the queued Chat Shell guidance items for one subtask.
//!
//! Terminal admission and cleanup for the Chat Shell guidance queue.

use brz_http_server::Query;
use brz_redis::RedisService;
use brz_redis::{Redis, RedisBytes};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::http_compat::FastApiError;
use crate::socketio_emit::{SOCKETIO_CHANNEL, emit_message};

pub(crate) const GUIDANCE_TTL_SECONDS: u64 = 60 * 60 * 24;

/// `GuidanceQueue.key`: the Redis list key for one Chat Shell subtask
/// (`chat:guidance:{task_id}:{subtask_id}`). Shared by every guidance-queue
/// endpoint (this drain/expire handler and the consume pop).
pub(crate) fn queue_key(task_id: i64, subtask_id: i64) -> String {
    format!("chat:guidance:{task_id}:{subtask_id}")
}

pub(crate) fn state_key(queue: &str) -> String {
    // Match the existing list's hash slot without changing its key.
    format!("{{{queue}}}:state")
}

/// Response for the expire endpoint (`GuidanceExpireResponse`).
#[derive(Debug, Serialize)]
struct GuidanceExpireResponse {
    expired_ids: Vec<String>,
}

#[derive(Deserialize)]
struct ExpireQuery {
    #[serde(default)]
    cancelled: bool,
}

#[derive(Serialize)]
struct GuidanceCloseResponse {
    closed: bool,
}

#[brz_http_server::post("/api/internal/chat/guidance/:task_id/:subtask_id/close-if-empty")]
async fn close_guidance_if_empty(
    #[inject(redis)] redis_client: &Option<RedisService>,
    task_id: i64,
    subtask_id: i64,
    #[auth] _service: crate::internal_auth::InternalService,
) -> Result<GuidanceCloseResponse, FastApiError> {
    let redis = redis_client.as_ref().ok_or_else(FastApiError::unhandled)?;
    let key = queue_key(task_id, subtask_id);
    let queue_state = state_key(&key);
    let closed: i64 = redis
        .eval(
            "if redis.call('LLEN', KEYS[1]) > 0 then return 0 end
             redis.call('HSETNX', KEYS[2], 'closed', '1')
             redis.call('EXPIRE', KEYS[2], ARGV[1])
             return 1",
            [key.as_str(), queue_state.as_str()],
            [GUIDANCE_TTL_SECONDS.to_string()],
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, task_id, subtask_id, "guidance queue close failed");
            FastApiError::unhandled()
        })?;
    Ok(GuidanceCloseResponse {
        closed: closed == 1,
    })
}

/// POST /api/internal/chat/guidance/{task_id}/{subtask_id}/expire.
#[brz_http_server::post("/api/internal/chat/guidance/:task_id/:subtask_id/expire")]
async fn expire_guidance(
    #[inject(redis)] redis: &Option<RedisService>,
    task_id: i64,
    subtask_id: i64,
    query: Query<ExpireQuery>,
    #[auth] _service: crate::internal_auth::InternalService,
) -> Result<GuidanceExpireResponse, FastApiError> {
    let expired_ids =
        expire_pending_guidance(redis.as_ref(), task_id, subtask_id, query.0.cancelled).await?;
    Ok(GuidanceExpireResponse { expired_ids })
}

pub(crate) async fn expire_pending_guidance(
    redis: Option<&RedisService>,
    task_id: i64,
    subtask_id: i64,
    cancelled: bool,
) -> Result<Vec<String>, FastApiError> {
    settle_pending_guidance(redis, task_id, subtask_id, cancelled, false).await
}

pub(crate) async fn reopen_guidance(
    redis: Option<&RedisService>,
    task_id: i64,
    subtask_id: i64,
    cancelled: bool,
) -> Result<(), FastApiError> {
    settle_pending_guidance(redis, task_id, subtask_id, cancelled, true).await?;
    Ok(())
}

async fn settle_pending_guidance(
    optional_redis: Option<&RedisService>,
    task_id: i64,
    subtask_id: i64,
    cancelled: bool,
    reopen: bool,
) -> Result<Vec<String>, FastApiError> {
    let Some(redis) = optional_redis else {
        tracing::error!(
            task_id,
            subtask_id,
            "guidance queue: Redis service is not available"
        );
        return Err(FastApiError::unhandled());
    };
    let key = queue_key(task_id, subtask_id);
    let queue_state = state_key(&key);
    let ttl = GUIDANCE_TTL_SECONDS.to_string();
    let keys = [key.as_str(), queue_state.as_str()];
    let data = format!(
        r#"[{{"task_id":{task_id},"subtask_id":{subtask_id},"guidance_ids":[],"cancelled":false}}]"#
    );
    let event = emit_message(
        "chat:guidance_expired",
        &data,
        "/chat",
        &format!("task:{task_id}"),
    );
    let (prefix, suffix) = event.split_once("[]").expect("empty guidance ID array");
    let (before_cancelled, suffix) = suffix.split_once("false").expect("cancellation flag");
    let queue_error = |error: brz_redis::RedisError| {
        tracing::error!(%error, task_id, subtask_id, "guidance queue expire failed");
        FastApiError::unhandled()
    };

    let raw_items: Vec<RedisBytes> = redis
        .eval(
            "if ARGV[5] == 'cancelled' then
                 redis.call('HSET', KEYS[2], 'closed', 'cancelled')
             else
                 redis.call('HSETNX', KEYS[2], 'closed', '1')
             end
             redis.call('EXPIRE', KEYS[2], ARGV[1])
             local items = redis.call('LRANGE', KEYS[1], 0, -1)
             local ids = {}
             for _, raw in ipairs(items) do
                 local item = cjson.decode(raw)
                 local id = type(item) == 'table' and item.guidance_id
                 if type(id) == 'string' and id ~= '' then
                     ids[#ids + 1] = id
                 elseif type(id) == 'number' and id ~= 0 then
                     ids[#ids + 1] = tostring(id)
                 elseif id == true then
                     ids[#ids + 1] = 'True'
                 elseif type(id) == 'table' and next(id) then
                     ids[#ids + 1] = cjson.encode(id)
                 end
             end
             if #ids > 0 then
                 local cancelled = redis.call('HGET', KEYS[2], 'closed') == 'cancelled'
                 local event = ARGV[3] .. cjson.encode(ids) .. ARGV[4] .. tostring(cancelled) .. ARGV[6]
                 redis.call('PUBLISH', ARGV[2], event)
             end
             redis.call('DEL', KEYS[1])
             if ARGV[7] == 'reopen' then redis.call('HDEL', KEYS[2], 'closed') end
             return items",
            keys,
            [
                ttl.as_str(),
                SOCKETIO_CHANNEL,
                prefix,
                before_cancelled,
                if cancelled { "cancelled" } else { "closed" },
                suffix,
                if reopen { "reopen" } else { "closed" },
            ],
        )
        .await
        .map_err(queue_error)?;
    let expired_ids = parse_expired_ids(raw_items.iter().map(RedisBytes::as_ref))?;
    tracing::info!(task_id, subtask_id, ?expired_ids, "guidance queue expired");
    Ok(expired_ids)
}

/// Collect the `guidance_id` of every drained item (`GuidanceQueue.expire`).
///
/// A `guidance_id` is only appended when it is Python-truthy, matching the
/// source's `if guidance_id:`. `enqueue` always writes a non-empty string
/// `guidance_id`, so the recorded contract is a non-empty string; scalar
/// values render through [`python_str`] and a non-object element is an error
/// because the source's `data.get(...)` would raise.
fn parse_expired_ids<'a>(
    items: impl Iterator<Item = &'a [u8]>,
) -> Result<Vec<String>, FastApiError> {
    let mut expired_ids = Vec::new();
    for raw in items {
        let value: Value = serde_json::from_slice(raw).map_err(|error| {
            tracing::error!(%error, "guidance queue item is not valid JSON");
            FastApiError::unhandled()
        })?;
        let Some(field) = value.as_object().and_then(|data| data.get("guidance_id")) else {
            continue;
        };
        if let Some(guidance_id) = python_str(field) {
            expired_ids.push(guidance_id);
        }
    }
    Ok(expired_ids)
}

/// `str(value)` for the Python-truthy scalars the queue stores.
///
/// Mirrors Python truthiness (`0`, `""`, `False`, `null`, and empty containers
/// are skipped) and `str()` for the scalar forms. Non-scalar values would
/// render Python's `repr`; the queue never stores them (`guidance_id` is
/// always a non-empty string), so they are rendered as their JSON text.
fn python_str(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::Bool(false) => None,
        Value::Bool(true) => Some("True".to_owned()),
        Value::Number(number) => match number.as_f64() {
            Some(value) if value != 0.0 => Some(number.to_string()),
            _ => None,
        },
        Value::String(text) if text.is_empty() => None,
        Value::String(text) => Some(text.clone()),
        Value::Array(items) if items.is_empty() => None,
        Value::Object(map) if map.is_empty() => None,
        other => Some(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn queue_key_uses_the_source_prefix_and_ids() {
        assert_eq!(queue_key(123, 456), "chat:guidance:123:456");
    }

    #[test]
    fn empty_queue_renders_the_source_body() {
        let expired_ids = parse_expired_ids(std::iter::empty()).unwrap();
        let body = serde_json::to_string(&GuidanceExpireResponse { expired_ids }).unwrap();
        assert_eq!(body, r#"{"expired_ids":[]}"#);
    }

    #[test]
    fn drains_only_truthy_guidance_ids() {
        let items = [
            json!({"task_id": 1, "guidance_id": "guidance-abc"}),
            json!({"guidance_id": ""}),
            json!({"guidance_id": null}),
            json!({"other": 1}),
            json!({"guidance_id": "guidance-def"}),
        ];
        let raw: Vec<Vec<u8>> = items
            .iter()
            .map(|item| item.to_string().into_bytes())
            .collect();
        let expired_ids = parse_expired_ids(raw.iter().map(Vec::as_slice)).unwrap();
        assert_eq!(expired_ids, vec!["guidance-abc", "guidance-def"]);
    }

    #[test]
    fn scalar_guidance_ids_render_like_python_str() {
        assert_eq!(python_str(&json!("x")), Some("x".to_owned()));
        assert_eq!(python_str(&json!(5)), Some("5".to_owned()));
        assert_eq!(python_str(&json!(true)), Some("True".to_owned()));
        assert_eq!(python_str(&json!(0)), None);
        assert_eq!(python_str(&json!(false)), None);
        assert_eq!(python_str(&json!(null)), None);
    }

    #[test]
    fn invalid_item_json_fails_the_request() {
        let raw = [b"not-json".to_vec()];
        assert!(parse_expired_ids(raw.iter().map(Vec::as_slice)).is_err());
    }
}
