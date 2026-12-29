// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventEnvelope {
    pub event_type: String,
    pub task_id: String,
    pub subtask_id: String,
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executor_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executor_namespace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_attempt_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ResponsesEventBuilder {
    task_id: String,
    subtask_id: String,
    model: String,
    response_id: String,
    item_id: String,
    created_at: i64,
    message_id: Option<i64>,
    executor_name: Option<String>,
    executor_namespace: Option<String>,
    executor_session: Option<Value>,
    validation_id: Option<String>,
    execution_attempt_id: Option<String>,
    // Clones belong to one execution; the prepared engine publishes data for
    // the runner's final callback without sharing state between requests.
    completed_fields: Arc<Mutex<CompletedFields>>,
}

#[derive(Debug, Default)]
struct CompletedFields {
    file_changes: Option<Value>,
    final_report: Option<String>,
}

impl ResponsesEventBuilder {
    pub fn new(
        task_id: impl Into<String>,
        subtask_id: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        let task_id = task_id.into();
        let subtask_id = subtask_id.into();
        Self {
            task_id,
            subtask_id: subtask_id.clone(),
            model: model.into(),
            response_id: default_response_id(),
            item_id: format!("msg_{subtask_id}"),
            created_at: current_epoch_seconds(),
            message_id: None,
            executor_name: None,
            executor_namespace: None,
            executor_session: None,
            validation_id: None,
            execution_attempt_id: None,
            completed_fields: Arc::default(),
        }
    }

    pub fn with_response_id(mut self, response_id: impl Into<String>) -> Self {
        self.response_id = response_id.into();
        self
    }

    pub fn with_message_id(mut self, message_id: Option<i64>) -> Self {
        self.message_id = message_id;
        self
    }

    pub fn with_executor_info(
        mut self,
        executor_name: Option<&str>,
        executor_namespace: Option<&str>,
    ) -> Self {
        self.executor_name = executor_name.map(ToOwned::to_owned);
        self.executor_namespace = executor_namespace.map(ToOwned::to_owned);
        self
    }

    pub fn with_executor_session(mut self, executor_session: Option<Value>) -> Self {
        self.executor_session = executor_session;
        self
    }

    pub fn with_execution_attempt_id(mut self, attempt: Option<&str>) -> Self {
        self.execution_attempt_id = attempt.map(str::to_owned);
        self
    }

    pub fn with_validation_id(mut self, validation_id: Option<&str>) -> Self {
        self.validation_id = validation_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        self
    }

    pub fn response_created(&self, shell_type: Option<&str>) -> EventEnvelope {
        let mut data = json!({
            "type": "response.created",
            "response": self.response_payload("in_progress", json!([])),
        });
        if let Some(shell_type) = shell_type {
            data["shell_type"] = json!(shell_type);
        }
        self.envelope("response.created", data)
    }

    pub fn output_item_id(&self) -> &str {
        &self.item_id
    }

    pub fn response_completed(&self, content: &str) -> EventEnvelope {
        let output = json!([{
            "type": "message",
            "id": self.item_id,
            "status": "completed",
            "role": "assistant",
            "content": [{
                "type": "output_text",
                "text": content,
                "annotations": []
            }]
        }]);
        let mut response = self.response_payload("completed", output);
        response["usage"] = Value::Null;
        response["stop_reason"] = json!("end_turn");
        {
            let fields = self.completed_fields.lock().unwrap();
            if let Some(fields) = fields.file_changes.as_ref() {
                for key in ["file_changes", "task_file_changes"] {
                    if let Some(value) = fields.get(key) {
                        response[key] = value.clone();
                    }
                }
            }
            if let Some(report) = fields.final_report.as_deref() {
                response["final_report"] = json!(report);
            }
        }
        self.envelope(
            "response.completed",
            json!({"type": "response.completed", "response": response}),
        )
    }

    pub fn record_completed_file_change_fields(&self, fields: Value) {
        self.completed_fields.lock().unwrap().file_changes = Some(fields);
    }

    pub fn record_final_report(&self, content: impl Into<String>) {
        let mut fields = self.completed_fields.lock().unwrap();
        fields.final_report.get_or_insert_with(|| content.into());
    }

    pub fn response_text_delta(&self, delta: &str, offset: usize) -> EventEnvelope {
        self.response_text_delta_for_item(&self.item_id, delta, offset)
    }

    pub fn response_text_delta_for_item(
        &self,
        item_id: &str,
        delta: &str,
        offset: usize,
    ) -> EventEnvelope {
        self.envelope(
            "response.output_text.delta",
            json!({
                "type": "response.output_text.delta",
                "item_id": item_id,
                "output_index": 0,
                "content_index": 0,
                "delta": delta,
                "offset": offset
            }),
        )
    }

    pub fn response_process_block_created(
        &self,
        block_id: &str,
        block_type: &str,
        process_kind: &str,
        content: &str,
    ) -> EventEnvelope {
        self.envelope(
            "response.block.created",
            json!({
                "type": "response.block.created",
                "block": {
                    "id": block_id,
                    "type": block_type,
                    "process_kind": process_kind,
                    "content": content,
                    "status": "done",
                    "timestamp": current_epoch_millis()
                }
            }),
        )
    }

    pub fn response_reasoning_delta(&self, delta: &str) -> EventEnvelope {
        self.envelope(
            "response.reasoning_summary_text.delta",
            json!({
                "type": "response.reasoning_summary_text.delta",
                "item_id": self.item_id,
                "output_index": 0,
                "content_index": 0,
                "delta": delta
            }),
        )
    }

    pub fn response_function_call_added(
        &self,
        call_id: &str,
        name: &str,
        arguments: &Value,
    ) -> EventEnvelope {
        let arguments_text = serialize_json(arguments);
        self.envelope(
            "response.output_item.added",
            json!({
                "type": "response.output_item.added",
                "response_id": self.response_id,
                "output_index": 0,
                "item": {
                    "type": "function_call",
                    "id": call_id,
                    "call_id": call_id,
                    "name": name,
                    "arguments": arguments_text
                },
                "display_name": name,
                "argument_status": "done",
                "arguments_summary": arguments
            }),
        )
    }

    pub fn response_function_call_arguments_done(
        &self,
        call_id: &str,
        arguments: &Value,
    ) -> EventEnvelope {
        self.envelope(
            "response.function_call_arguments.done",
            json!({
                "type": "response.function_call_arguments.done",
                "response_id": self.response_id,
                "item_id": call_id,
                "call_id": call_id,
                "output_index": 0,
                "arguments": serialize_json(arguments),
                "arguments_summary": arguments
            }),
        )
    }

    pub fn response_function_call_done(
        &self,
        call_id: &str,
        name: &str,
        arguments: &Value,
        output: Option<&str>,
        is_error: bool,
    ) -> EventEnvelope {
        self.envelope(
            "response.output_item.done",
            json!({
                "type": "response.output_item.done",
                "response_id": self.response_id,
                "output_index": 0,
                "item": {
                    "type": "function_call",
                    "id": call_id,
                    "call_id": call_id,
                    "name": name,
                    "arguments": serialize_json(arguments),
                    "status": if is_error { "failed" } else { "completed" },
                    "output": output
                }
            }),
        )
    }

    pub fn response_tool_block_created(
        &self,
        tool_use_id: &str,
        name: &str,
        input: &Value,
        parent_tool_use_id: Option<&str>,
    ) -> EventEnvelope {
        let mut block = json!({
            "id": tool_use_id,
            "type": "tool",
            "tool_use_id": tool_use_id,
            "tool_name": name,
            "tool_input": input,
            "status": "pending",
            "timestamp": current_epoch_millis()
        });
        if let Some(parent_tool_use_id) = parent_tool_use_id {
            block["parent_tool_use_id"] = json!(parent_tool_use_id);
        }
        self.envelope(
            "response.block.created",
            json!({
                "type": "response.block.created",
                "block": block
            }),
        )
    }

    pub fn response_context_compaction_completed(&self, id: &str) -> EventEnvelope {
        self.envelope(
            "response.block.created",
            json!({
                "type": "response.block.created",
                "block": {
                    "id": id,
                    "type": "tool",
                    "tool_use_id": id,
                    "tool_name": "context_compaction",
                    "status": "done",
                    "timestamp": current_epoch_millis()
                }
            }),
        )
    }

    pub fn response_subagent_block_created(
        &self,
        tool_use_id: &str,
        name: &str,
        input: &Value,
        parent_tool_use_id: Option<&str>,
        title: Option<&str>,
        status: Option<&str>,
    ) -> EventEnvelope {
        let description = input.get("description").and_then(Value::as_str);
        let title = title
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                input
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
            .or(description);
        let agent_type = input
            .get("subagent_type")
            .or_else(|| input.get("agent_type"))
            .and_then(Value::as_str);
        let status = status.unwrap_or("queued");
        let mut block = json!({
            "id": tool_use_id,
            "type": "subagent",
            "tool_use_id": tool_use_id,
            "tool_name": name,
            "tool_input": input,
            "title": title,
            "description": description,
            "agent_type": agent_type,
            "status": status,
            "timestamp": current_epoch_millis(),
            "children": []
        });
        if matches!(status, "streaming" | "queued" | "running") {
            block["agent_status"] = json!("running");
        } else if matches!(status, "done" | "completed") {
            block["agent_status"] = json!("done");
        }
        if let Some(parent_tool_use_id) = parent_tool_use_id {
            block["parent_tool_use_id"] = json!(parent_tool_use_id);
        }
        self.envelope(
            "response.block.created",
            json!({
                "type": "response.block.created",
                "block": block
            }),
        )
    }

    pub fn response_child_block_created(
        &self,
        block_id: &str,
        block_type: &str,
        parent_tool_use_id: &str,
        content: &str,
    ) -> EventEnvelope {
        self.envelope(
            "response.block.created",
            json!({
                "type": "response.block.created",
                "block": {
                    "id": block_id,
                    "type": block_type,
                    "parent_tool_use_id": parent_tool_use_id,
                    "content": content,
                    "status": "done",
                    "timestamp": current_epoch_millis()
                }
            }),
        )
    }

    pub fn response_tool_block_updated(
        &self,
        tool_use_id: &str,
        input: &Value,
        output: Option<&str>,
        is_error: bool,
        parent_tool_use_id: Option<&str>,
    ) -> EventEnvelope {
        let mut updates = json!({
            "tool_input": input,
            "tool_output": output,
            "status": if is_error { "error" } else { "done" }
        });
        if let Some(parent_tool_use_id) = parent_tool_use_id {
            updates["parent_tool_use_id"] = json!(parent_tool_use_id);
        }
        self.envelope(
            "response.block.updated",
            json!({
                "type": "response.block.updated",
                "block_id": tool_use_id,
                "updates": updates
            }),
        )
    }

    pub fn response_subagent_block_updated(
        &self,
        tool_use_id: &str,
        status: Option<&str>,
        output: Option<&str>,
        summary: Option<&str>,
        parent_tool_use_id: Option<&str>,
        agent_status: Option<&str>,
    ) -> EventEnvelope {
        let mut updates = json!({});
        if let Some(status) = status {
            updates["status"] = json!(status);
        }
        if let Some(output) = output {
            updates["output"] = json!(output);
        }
        if let Some(summary) = summary {
            updates["summary"] = json!(summary);
        }
        if let Some(parent_tool_use_id) = parent_tool_use_id {
            updates["parent_tool_use_id"] = json!(parent_tool_use_id);
        }
        let derived_agent_status = agent_status.or(match status {
            Some("streaming" | "queued" | "running") => Some("running"),
            Some("done" | "completed" | "error" | "failed") => Some("done"),
            _ => None,
        });
        if let Some(agent_status) = derived_agent_status {
            updates["agent_status"] = json!(agent_status);
        }
        self.envelope(
            "response.block.updated",
            json!({
                "type": "response.block.updated",
                "block_id": tool_use_id,
                "updates": updates
            }),
        )
    }

    pub fn response_waiting_for_user_input(&self, stop_reason: &str) -> EventEnvelope {
        let stop_reason = stop_reason.trim();
        let mut response = self.response_payload("completed", json!([]));
        response["usage"] = Value::Null;
        response["stop_reason"] = json!(if stop_reason.is_empty() {
            "tool_deferred"
        } else {
            stop_reason
        });
        response["silent_exit"] = json!(true);
        response["silent_exit_reason"] = json!("waiting_for_user_input");
        self.envelope(
            "response.completed",
            json!({"type": "response.completed", "response": response}),
        )
    }

    pub fn response_cancelled(&self, message: &str) -> EventEnvelope {
        let mut response = self.response_payload("cancelled", json!([]));
        response["error"] = json!({
            "code": "cancelled",
            "message": message,
        });
        self.envelope(
            "response.incomplete",
            json!({"type": "response.incomplete", "response": response}),
        )
    }

    pub fn error(&self, message: &str, code: &str) -> EventEnvelope {
        self.envelope(
            "error",
            json!({"type": "error", "code": code, "message": message}),
        )
    }

    /// Build a typed envelope for an adapter-specific response event.
    pub fn envelope(&self, event_type: &str, data: Value) -> EventEnvelope {
        EventEnvelope {
            event_type: event_type.to_owned(),
            task_id: self.task_id.clone(),
            subtask_id: self.subtask_id.clone(),
            data,
            message_id: self.message_id,
            executor_name: self.executor_name.clone(),
            executor_namespace: self.executor_namespace.clone(),
            validation_id: self.validation_id.clone(),
            execution_attempt_id: self.execution_attempt_id.clone(),
        }
    }

    fn response_payload(&self, status: &str, output: Value) -> Value {
        let mut response = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created_at,
            "model": self.model,
            "status": status,
            "output": output
        });
        if let Some(executor_session) = &self.executor_session {
            response["executor_session"] = executor_session.clone();
        }
        response
    }
}

fn default_response_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("resp_{nanos:024x}")
}

fn current_epoch_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

fn current_epoch_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

fn serialize_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned())
}
