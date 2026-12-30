// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Atomic appends addressed by provider item ID and Unicode character offset.
use brz_redis::{Redis, RedisResult};
use serde_json::Value;

use super::block_index::{MAX_REPAIR_RETRIES, repair};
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
local previous_index, previous_raw
local previous = redis.call('GET', KEYS[5])
if previous and previous ~= ARGV[6] then
    local idx, raw, start = find_block(KEYS[4], KEYS[7], previous)
    if start then return -1 - start end
    previous_index, previous_raw = idx, raw
end
local thinking_index, thinking_raw
local thinking = redis.call('GET', KEYS[6])
if thinking then
    local idx, raw, start = find_block(KEYS[4], KEYS[7], thinking)
    if start then return -1 - start end
    thinking_index, thinking_raw = idx, raw
end
local function completed(raw, id)
    if not raw then return nil end
    local ok, block = pcall(cjson.decode, raw)
    if not ok or type(block) ~= 'table' or block.id ~= id then return nil end
    block.status = 'done'
    return cjson.encode(block)
end
local text_done = completed(previous_raw, previous)
local thinking_done = completed(thinking_raw, thinking)
if (previous_raw and not text_done) or (thinking_raw and not thinking_done) then
    redis.call('UNLINK', KEYS[7])
    return -1
end
if text_done then redis.call('LSET', KEYS[4], previous_index, text_done) end
if thinking_done then redis.call('LSET', KEYS[4], thinking_index, thinking_done) end
if thinking then redis.call('DEL', KEYS[6]) end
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
    for attempt in 0..=MAX_REPAIR_RETRIES {
        let written: i64 = redis
            .eval(APPEND_IDENTIFIED_TEXT, &keys, &arguments)
            .await?;
        if written >= 0 {
            return Ok(());
        }
        if attempt == MAX_REPAIR_RETRIES {
            break;
        }
        repair(redis, &keys[3], &keys[6], -1 - written).await?;
    }
    Err(brz_redis::RedisError::new(
        brz_redis::ErrorKind::ClientError,
        format!("identified_text::append exceeded chunk scan budget ({MAX_REPAIR_RETRIES})"),
    ))
}
