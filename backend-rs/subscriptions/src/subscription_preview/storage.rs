// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Pending subscription configuration, chat block and Socket.IO notification.
use brz_redis::{Redis, RedisResult, cmd, pipe};
use serde_json::{Value, json};
use wegent_execution_runtime::session::{self, STREAMING_TTL};
use wegent_python_compat::py_json::python_dumps;
use wegent_socket_events::socketio_emit;

const PREVIEW_TTL: u64 = 86_400;

pub(super) async fn store(redis: &impl Redis, preview: &Value) -> bool {
    let Some(id) = preview["preview_id"].as_str() else {
        return false;
    };
    redis
        .set_ex(
            format!("subscription:preview:{id}"),
            PREVIEW_TTL,
            python_dumps(preview),
        )
        .await
        .is_ok()
}

pub(super) async fn tool_id(redis: &impl Redis, subtask_id: i64) -> Value {
    session::get_blocks(redis, subtask_id)
        .await
        .into_iter()
        .rev()
        .find(|block| {
            block.get("type").and_then(Value::as_str) == Some("tool")
                && block
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.contains("preview_subscription"))
        })
        .and_then(|mut block| block.shift_remove("tool_use_id"))
        .unwrap_or(Value::Null)
}

fn chat_block(preview: &Value, timestamp: i64) -> Value {
    json!({
        "id":preview["preview_id"],
        "type":"subscription_preview",
        "status":"pending",
        "preview_id":preview["preview_id"],
        "execution_id":preview["execution_id"],
        "task_id":preview["task_id"],
        "subtask_id":preview["subtask_id"],
        "config":preview["config"],
        "created_at":preview["created_at"],
        "timestamp":timestamp,
    })
}

pub(super) async fn publish(
    redis: &impl Redis,
    publisher: &impl Redis,
    preview: &Value,
    token: &Value,
) {
    let (Some(task_id), Some(subtask_id), Some(id)) = (
        token["task_id"].as_i64(),
        token["subtask_id"].as_i64(),
        preview["preview_id"].as_str(),
    ) else {
        return;
    };
    let block = chat_block(preview, chrono::Utc::now().timestamp_millis());
    session::finalize_current_text_block(redis, subtask_id).await;
    session::finalize_current_thinking_block(redis, subtask_id).await;
    // As in SessionManager.add_block, a storage error does not suppress notification.
    if upsert(redis, subtask_id, id, &block).await.is_err() {
        tracing::warn!(subtask_id, "failed to store subscription preview block");
    }
    let payload = json!([{"task_id":task_id,"subtask_id":subtask_id,"block":block}]);
    let message = socketio_emit::emit_message(
        "chat:block_created",
        &python_dumps(&payload),
        "/chat",
        &format!("task:{task_id}"),
    );
    if publisher
        .publish(socketio_emit::SOCKETIO_CHANNEL, message)
        .await
        .is_err()
    {
        tracing::warn!(subtask_id, "failed to publish subscription preview block");
    }
}

async fn upsert(redis: &impl Redis, subtask_id: i64, id: &str, block: &Value) -> RedisResult<()> {
    let list = session::blocks_key(subtask_id);
    let index = format!("chat:streaming:blocks_index:{subtask_id}");
    let mut write = pipe();
    if let Some(pos) = position(redis, &list, &index, id).await? {
        write
            .lset(&list, pos, python_dumps(block))?
            .expire(&list, STREAMING_TTL)?
            .expire(&index, STREAMING_TTL)?;
        let mut replies = redis.pipe(write).await?;
        replies.take::<()>().await?;
        replies.take::<i64>().await?;
        replies.take::<i64>().await?;
    } else {
        write
            .rpush(&list, (python_dumps(block),))?
            .expire(&list, STREAMING_TTL)?;
        let mut replies = redis.pipe(write).await?;
        let count = replies.take::<i64>().await?;
        replies.take::<i64>().await?;
        let mut record = pipe();
        record
            .hset(&index, format!("block:{id}"), count - 1)?
            .expire(&index, STREAMING_TTL)?;
        let mut replies = redis.pipe(record).await?;
        replies.take::<i64>().await?;
        replies.take::<i64>().await?;
    }
    Ok(())
}

fn block_id(raw: &str) -> Option<String> {
    let mut block: Value = serde_json::from_str(raw).ok()?;
    match block.get_mut("id")?.take() {
        Value::String(id) => Some(id),
        Value::Null => None,
        value => Some(value.to_string()),
    }
}

fn lindex(list: &str, pos: i64) -> brz_redis::Cmd {
    let mut command = cmd("LINDEX");
    command.mark_readonly();
    command.arg(list).arg(pos);
    command
}

// Mirror SessionManager._find_block. A block can already be in the list
// if the previous append succeeded but indexing failed.
async fn position(
    redis: &impl Redis,
    list: &str,
    index: &str,
    id: &str,
) -> RedisResult<Option<i64>> {
    let field = format!("block:{id}");
    let mut entries = redis
        .hmget::<_, _, String>(index, [field.as_str(), "_watermark", "_watermark_id"])
        .await?;
    let mut next = || entries.next().transpose().map(Option::flatten);
    let idx = next()?.and_then(|v| v.parse::<i64>().ok());
    let mut start = next()?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let previous = next()?.unwrap_or_default();
    let mut replace = false;
    if let Some(pos) = idx {
        let raw: Option<String> = redis.command(lindex(list, pos)).await?;
        if raw.as_deref().and_then(block_id).as_deref() == Some(id) {
            return Ok(Some(pos));
        }
        replace = true;
        start = 0;
    }
    let rows = if start > 0 {
        let mut range = cmd("LRANGE");
        range.mark_readonly();
        range.arg(list).arg(start).arg(-1);
        let mut read = pipe();
        read.command(range)?.command(lindex(list, start - 1))?;
        let mut replies = redis.pipe(read).await?;
        let suffix: Vec<String> = replies.take_value().await?;
        let last: Option<String> = replies.take_value().await?;
        if last.is_some_and(|s| block_id(&s).unwrap_or_default() == previous) {
            suffix
        } else {
            // The list expired or was recreated underneath the index.
            replace = true;
            start = 0;
            redis.lrange(list, 0, -1).await?
        }
    } else {
        redis.lrange(list, 0, -1).await?
    };
    if rows.is_empty() {
        if start == 0 {
            redis.del(index).await?;
        }
        return Ok(None);
    }
    let fields = index_fields(start, &rows);
    let found = fields.get(&field).and_then(Value::as_i64);
    let mut hset = cmd("HSET");
    hset.arg(index);
    for (field, value) in fields {
        hset.arg(field).arg(
            value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_owned),
        );
    }
    let mut write = pipe();
    if replace {
        write.del((index,))?;
    }
    write.command(hset)?.expire(index, STREAMING_TTL)?;
    let mut replies = redis.pipe(write).await?;
    if replace {
        replies.take::<i64>().await?;
    }
    replies.take_value::<i64>().await?;
    replies.take::<i64>().await?;
    Ok(found)
}

fn index_fields(start: i64, rows: &[String]) -> serde_json::Map<String, Value> {
    let mut fields = serde_json::Map::new();
    let mut last = None;
    for (offset, raw) in rows.iter().enumerate() {
        last = block_id(raw);
        if let Some(id) = &last {
            fields.insert(format!("block:{id}"), json!(start + offset as i64));
        }
    }
    fields.insert("_watermark".into(), json!(start + rows.len() as i64));
    fields.insert("_watermark_id".into(), json!(last.unwrap_or_default()));
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suffix_tracks_the_last_position_and_preserves_malformed_slots() {
        let rows = [
            r#"{"id":"a"}"#.into(),
            "bad".into(),
            r#"{"id":"a"}"#.into(),
            r#"{"id":"b"}"#.into(),
        ];
        assert_eq!(
            Value::Object(index_fields(4, &rows)),
            json!({"block:a":6,"block:b":7,"_watermark":8,"_watermark_id":"b"})
        );
    }

    #[test]
    fn preview_is_an_independent_chat_block() {
        let preview = json!({"task_id":1,"subtask_id":2,"preview_id":"preview_abc","execution_id":"exec_xyz","config":{},"created_at":"now","tool_use_id":"tool"});
        let block = chat_block(&preview, 34);
        assert_eq!(block["id"], "preview_abc");
        assert_eq!(block["timestamp"], 34);
        assert_eq!(block["status"], "pending");
        assert!(block.get("tool_use_id").is_none());
    }
}
