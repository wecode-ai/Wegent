// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Render device-local execution events into chat frames.

use brz_redis::RedisService;
use serde_json::{Map, Value, json};

/// `LocalTaskResponsesHandler.emit_execution_event`.
pub(super) async fn emit_local_execution_event(
    optional_redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
    local_task_id: &str,
    runtime: Option<&Value>,
    event: &crate::internal_callback::event::ExecutionEvent,
) -> Result<(), String> {
    let base = local_chat_payload(
        device_id,
        local_task_id,
        runtime.cloned().unwrap_or(Value::Null),
        event,
    );
    let Some((name, payload)) = local_chat_frame(event, base) else {
        return Ok(());
    };
    let Some(redis) = optional_redis else {
        return Ok(());
    };
    crate::internal_callback::publish_emit_in_room(
        redis,
        name,
        &format!("user:{user_id}"),
        Value::Object(payload),
    )
    .await
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// `emit_execution_event`'s frame switch: the `/chat` event name and payload.
pub(super) fn local_chat_frame(
    event: &crate::internal_callback::event::ExecutionEvent,
    base: Map<String, Value>,
) -> Option<(&'static str, Map<String, Value>)> {
    let mut payload = base;
    match event.event_type.as_str() {
        "start" => {
            payload.insert(
                "shell_type".into(),
                Value::String(
                    event
                        .data
                        .get("shell_type")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("Codex")
                        .to_string(),
                ),
            );
            Some(("chat:start", payload))
        }
        "chunk" => {
            payload.insert("content".into(), Value::String(event.content.clone()));
            payload.insert("offset".into(), json!(event.offset));
            if let Some(result) = event.result.as_ref() {
                payload.insert("result".into(), result.clone());
            }
            if let Some(block_id) = event.data.get("block_id").filter(|value| !value.is_null()) {
                payload.insert("block_id".into(), block_id.clone());
            }
            if let Some(block_offset) = event
                .data
                .get("block_offset")
                .filter(|value| !value.is_null())
            {
                payload.insert("block_offset".into(), block_offset.clone());
            }
            Some(("chat:chunk", payload))
        }
        "thinking" => {
            payload.insert("content".into(), json!(""));
            payload.insert("offset".into(), json!(event.offset));
            payload.insert("result".into(), json!({"reasoning_chunk": event.content}));
            Some(("chat:chunk", payload))
        }
        "done" => {
            payload.insert("offset".into(), json!(event.offset));
            payload.insert(
                "result".into(),
                event.result.clone().unwrap_or_else(|| json!({})),
            );
            Some(("chat:done", payload))
        }
        "error" => {
            payload.insert(
                "error".into(),
                Value::String(
                    event
                        .error
                        .clone()
                        .unwrap_or_else(|| "Unknown error".to_string()),
                ),
            );
            let info = crate::chat_errors::classify_chat_error(
                event.error_code.as_deref(),
                event.error.as_deref(),
            );
            payload.insert(
                "type".into(),
                json!(event.error_code.as_deref().unwrap_or(info.code)),
            );
            payload.insert(
                "error_info".into(),
                json!({
                    "code": info.code,
                    "category": info.category,
                    "retry_policy": info.retry_policy,
                    "stage": crate::chat_errors::error_stage(info.code),
                }),
            );
            Some(("chat:error", payload))
        }
        "cancelled" => Some(("chat:cancelled", payload)),
        "tool_start" => {
            payload.insert("block".into(), Value::Object(local_tool_block(event)));
            Some(("chat:block_created", payload))
        }
        "tool_argument_delta" | "tool_argument_done" | "tool_result" => {
            local_tool_update_payload(&payload, event).map(|update| ("chat:block_updated", update))
        }
        "block_created" => event
            .data
            .get("block")
            .filter(|block| block.is_object())
            .map(|block| {
                payload.insert("block".into(), block.clone());
                ("chat:block_created", payload)
            }),
        "block_updated" => {
            let block_id = event.data.get("block_id")?;
            let updates = event
                .data
                .get("updates")
                .filter(|value| value.is_object())?;
            payload.insert("block_id".into(), Value::String(block_id.to_string()));
            if let Value::Object(updates) = updates {
                for (key, value) in updates {
                    payload.insert(key.clone(), value.clone());
                }
            }
            Some(("chat:block_updated", payload))
        }
        _ => None,
    }
}

/// `local_task_chat_payload`.
pub(super) fn local_chat_payload(
    device_id: &str,
    local_task_id: &str,
    runtime: Value,
    event: &crate::internal_callback::event::ExecutionEvent,
) -> Map<String, Value> {
    let mut payload = Map::new();
    payload.insert("subtask_id".into(), json!(event.subtask_id));
    payload.insert("device_id".into(), Value::String(device_id.to_string()));
    payload.insert(
        "local_task_id".into(),
        Value::String(local_task_id.to_string()),
    );
    payload.insert("runtime".into(), runtime);
    if let Some(message_id) = event.message_id {
        payload.insert("message_id".into(), json!(message_id));
    }
    payload
}

/// `local_task_tool_block`.
fn local_tool_block(event: &crate::internal_callback::event::ExecutionEvent) -> Map<String, Value> {
    let mut block = crate::internal_callback::session::create_tool_block(
        event.tool_use_id.as_deref().unwrap_or_default(),
        event.tool_name.as_deref().unwrap_or_default(),
        event.tool_input.as_ref(),
        event.data.get("display_name").and_then(Value::as_str),
        event.data.get("tool_protocol").and_then(Value::as_str),
        event.data.get("server_label").and_then(Value::as_str),
    );
    if event.data.get("argument_status").and_then(Value::as_str) == Some("streaming") {
        block.insert(
            "status".into(),
            Value::String("generating_arguments".into()),
        );
        block.insert("argument_status".into(), Value::String("streaming".into()));
    }
    block
}

/// `local_task_tool_update_payload`.
pub(super) fn local_tool_update_payload(
    base: &Map<String, Value>,
    event: &crate::internal_callback::event::ExecutionEvent,
) -> Option<Map<String, Value>> {
    let tool_use_id = event
        .tool_use_id
        .as_deref()
        .filter(|value| !value.is_empty())?;
    let mut payload = base.clone();
    payload.insert("block_id".into(), Value::String(tool_use_id.to_string()));
    if let Some(tool_input) = event.tool_input.as_ref() {
        payload.insert("tool_input".into(), tool_input.clone());
    }
    match event.event_type.as_str() {
        "tool_argument_delta" => {
            payload.insert("status".into(), json!("generating_arguments"));
        }
        "tool_argument_done" => {
            payload.insert("status".into(), json!("pending"));
        }
        "tool_result" => {
            let failed = matches!(
                event.data.get("status").and_then(Value::as_str),
                Some("error" | "failed")
            );
            payload.insert(
                "status".into(),
                json!(if failed { "error" } else { "done" }),
            );
            if let Some(tool_output) = event.tool_output.as_ref() {
                payload.insert("tool_output".into(), tool_output.clone());
            }
        }
        _ => return None,
    }
    Some(payload)
}
