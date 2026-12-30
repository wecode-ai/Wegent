// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Pending subscription configuration, chat block and Socket.IO notification.
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_execution_runtime::session;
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
    let (Some(task_id), Some(subtask_id), Some(_)) = (
        token["task_id"].as_i64(),
        token["subtask_id"].as_i64(),
        preview["preview_id"].as_str(),
    ) else {
        return;
    };
    let Value::Object(mut block) = chat_block(preview, chrono::Utc::now().timestamp_millis())
    else {
        return;
    };
    // A storage error does not suppress notification.
    if session::add_block(redis, subtask_id, &mut block)
        .await
        .is_err()
    {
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

#[cfg(test)]
mod tests {
    use super::*;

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
