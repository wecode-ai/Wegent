// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::borrow::Cow;

use serde_json::Value;

mod partial_messages;
pub(crate) use partial_messages::ClaudePartialMessages;
mod async_tasks;
pub use async_tasks::{extract_claude_subagent_update, ClaudeAsyncTaskTracker};
mod stdout_limits;
use stdout_limits::{max_buffer_bytes, CLAUDE_STDOUT_MAX_RAW_MESSAGE_BYTES};

use crate::{
    interactive_mcp::{is_deferred_user_input_result, is_interactive_form_tool, DeferredToolUse},
    runner::ExecutionOutcome,
};

const OMITTED_IMAGE_DATA: &str = "[binary image data omitted]";

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeStreamSummary {
    pub outcome: ExecutionOutcome,
    pub(crate) final_report: Option<String>,
    pub session_id: Option<String>,
    pub(crate) user_message_id: Option<String>,
    pub(crate) auto_memory_path: Option<String>,
    pub deferred_tool_use: Option<DeferredToolUse>,
    pub stop_reason: Option<String>,
    pub usage: Value,
    pub retryable_api_error: bool,
}

impl ClaudeStreamSummary {
    pub(crate) fn with_preceding_report(mut self, previous: &mut Self) -> Self {
        if self.final_report.is_none() {
            self.final_report = previous.final_report.take();
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeToolUse {
    pub id: String,
    pub name: String,
    pub input: Value,
    pub parent_tool_use_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeToolResult {
    pub tool_use_id: String,
    pub content: Option<String>,
    pub is_error: bool,
    pub parent_tool_use_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeChildBlock {
    pub id: String,
    pub block_type: String,
    pub parent_tool_use_id: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeRootBlock {
    pub id: Option<String>,
    pub block_type: String,
    pub process_kind: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeOutputTextBlock {
    pub content: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClaudeMessageBlock {
    Root(ClaudeRootBlock),
    OutputText(ClaudeOutputTextBlock),
    ToolUse(ClaudeToolUse),
    ToolResult(ClaudeToolResult),
    Child(ClaudeChildBlock),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeSubagentUpdate {
    pub tool_use_id: String,
    pub status: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeStdoutJsonError {
    pub line_number: usize,
    pub message: String,
    pub preview: String,
}

impl ClaudeStdoutJsonError {
    pub fn failure_message(&self) -> String {
        format!(
            "invalid Claude stdout JSON at line {}: {}; preview={}",
            self.line_number, self.message, self.preview
        )
    }
}

#[derive(Debug, Default)]
pub struct ClaudeStdoutJsonBuffer {
    buffer: String,
}

impl ClaudeStdoutJsonBuffer {
    pub fn push_line(
        &mut self,
        line: &str,
        line_number: usize,
    ) -> Result<Option<Value>, ClaudeStdoutJsonError> {
        let line = line.trim();
        if line.is_empty() {
            return Ok(None);
        }
        if self.buffer.is_empty() && !line.starts_with('{') {
            return Ok(None);
        }

        self.buffer.push_str(line);
        if self.buffer.len() > CLAUDE_STDOUT_MAX_RAW_MESSAGE_BYTES {
            let error = ClaudeStdoutJsonError {
                line_number,
                message: format!(
                    "JSON message exceeded maximum raw size of {CLAUDE_STDOUT_MAX_RAW_MESSAGE_BYTES} bytes"
                ),
                preview: preview_stdout_line(&self.buffer),
            };
            self.buffer.clear();
            return Err(error);
        }

        let max_buffer_bytes = max_buffer_bytes();
        match serde_json::from_str::<Value>(&self.buffer) {
            Ok(mut value) => {
                omit_inline_image_data(&mut value);
                let normalized_size = if self.buffer.len() > max_buffer_bytes {
                    omit_redundant_task_transcripts(&mut value);
                    serde_json::to_vec(&value)
                        .map(|serialized| serialized.len())
                        .unwrap_or(self.buffer.len())
                } else {
                    self.buffer.len()
                };
                if normalized_size > max_buffer_bytes {
                    let error = ClaudeStdoutJsonError {
                        line_number,
                        message: format!(
                            "JSON message exceeded maximum buffer size of {max_buffer_bytes} bytes"
                        ),
                        preview: preview_stdout_line(&self.buffer),
                    };
                    self.buffer.clear();
                    return Err(error);
                }
                self.buffer.clear();
                Ok(Some(value))
            }
            Err(_) => Ok(None),
        }
    }
}

pub fn compact_claude_stdout_line<'a>(
    line: &'a str,
    line_number: usize,
) -> Result<Cow<'a, str>, ClaudeStdoutJsonError> {
    if line.len() <= max_buffer_bytes() {
        return Ok(Cow::Borrowed(line));
    }

    let mut buffer = ClaudeStdoutJsonBuffer::default();
    let Some(value) = buffer.push_line(line, line_number)? else {
        return Ok(Cow::Borrowed(line));
    };
    serde_json::to_string(&value)
        .map(Cow::Owned)
        .map_err(|error| ClaudeStdoutJsonError {
            line_number,
            message: format!("failed to serialize normalized Claude stdout JSON: {error}"),
            preview: preview_stdout_line(line),
        })
}

fn omit_redundant_task_transcripts(value: &mut Value) {
    let has_tool_result = value["message"]["content"]
        .as_array()
        .is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block["type"] == "tool_result"
                    && block["tool_use_id"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty())
                    && match &block["content"] {
                        Value::String(text) => !text.is_empty(),
                        Value::Array(content) => !content.is_empty(),
                        _ => false,
                    }
            })
        });
    if value["type"] != "user" || !has_tool_result {
        return;
    }

    for key in ["toolUseResult", "tool_use_result"] {
        let Some(task) = value
            .get_mut(key)
            .and_then(|result| result.get_mut("task"))
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        if task.get("task_type").and_then(Value::as_str) != Some("local_agent")
            || task.get("isRawTranscript").and_then(Value::as_bool) != Some(true)
        {
            continue;
        }
        let duplicates = match (
            task.get("output").and_then(Value::as_str),
            task.get("result").and_then(Value::as_str),
        ) {
            (Some(output), Some(result)) => output == result,
            _ => false,
        };
        if duplicates {
            // Keep the canonical tool_result (including its output-file reference).
            // These raw transcript copies are metadata, not Claude's conversation.
            task.remove("output");
            task.remove("result");
        }
    }
}

fn omit_inline_image_data(value: &mut Value) -> bool {
    match value {
        Value::Array(items) => {
            let mut omitted = false;
            for item in items {
                omitted = omit_inline_image_data(item) || omitted;
            }
            omitted
        }
        Value::Object(object) => {
            let is_image = object.get("type").and_then(Value::as_str) == Some("image");
            let omitted_here = if is_image {
                object
                    .get_mut("source")
                    .and_then(Value::as_object_mut)
                    .filter(|source| source.get("type").and_then(Value::as_str) == Some("base64"))
                    .and_then(|source| source.get_mut("data"))
                    .map(|data| {
                        *data = Value::String(OMITTED_IMAGE_DATA.to_owned());
                    })
                    .is_some()
            } else {
                false
            };
            object.values_mut().fold(omitted_here, |omitted, value| {
                omit_inline_image_data(value) || omitted
            })
        }
        _ => false,
    }
}

pub fn collect_ndjson_outcome(output: &str) -> ExecutionOutcome {
    collect_claude_stream_summary(output).outcome
}

pub(crate) fn extract_claude_result_error(output: &str) -> Option<String> {
    for line in output.lines().rev().map(str::trim) {
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("result") {
            continue;
        }
        return match extract_result_outcome(&value, false) {
            Some(ExecutionOutcome::Failed { message })
            | Some(ExecutionOutcome::Cancelled { message }) => Some(message),
            _ => None,
        };
    }
    None
}

pub fn collect_claude_stream_summary(output: &str) -> ClaudeStreamSummary {
    collect_stream_summary(output, false, false)
}

pub(crate) fn collect_stream_summary(
    output: &str,
    require_root_session: bool,
    is_subscription: bool,
) -> ClaudeStreamSummary {
    let mut current_assistant_text = String::new();
    let mut final_text = String::new();
    let mut final_report = None;
    let mut terminal_outcome = None;
    // Mid-stream `type:error` events (e.g. GLM's "Tool call preview did not
    // complete before the turn ended") are recoverable: the SDK often keeps the
    // turn alive and emits a success `type:result` afterwards. Buffer them and
    // only fall back to Failed when no authoritative result ever arrives.
    let mut pending_error: Option<String> = None;
    let mut session_id = None;
    let mut user_message_id = None;
    let mut auto_memory_path = None;
    let mut deferred_tool_use = None;
    let mut stop_reason = None;
    let mut usage = Value::Null;
    let mut retryable_api_error = false;
    let mut json_buffer = ClaudeStdoutJsonBuffer::default();
    let mut saw_claude_message = false;
    let mut saw_result_message = false;
    let mut async_tasks = ClaudeAsyncTaskTracker::default();
    let mut partial_messages = ClaudePartialMessages::default();
    for (index, line) in output.lines().enumerate() {
        let line_number = index + 1;
        let Some(value) = (match json_buffer.push_line(line, line_number) {
            Ok(value) => value,
            Err(error) => {
                return ClaudeStreamSummary {
                    outcome: ExecutionOutcome::Failed {
                        message: error.failure_message(),
                    },
                    final_report: None,
                    session_id,
                    user_message_id: None,
                    auto_memory_path: None,
                    deferred_tool_use,
                    stop_reason,
                    usage,
                    retryable_api_error,
                };
            }
        }) else {
            continue;
        };
        let line = line.trim();
        if value.get("type").and_then(Value::as_str).is_some() {
            saw_claude_message = true;
        }
        let result = value["type"] == "result";
        let child = if result && is_subscription {
            !is_root_result(&value)
        } else {
            is_child_agent_event(&value)
        };
        if require_root_session && child && result {
            continue;
        }
        if !require_root_session || !child {
            retryable_api_error |= if is_subscription {
                native_retryable_error(&value)
            } else {
                contains_retryable_api_error(line)
            };
        }
        let root_init = !child && value["type"] == "system" && value["subtype"] == "init";
        let root_receipt = !child && (result || root_init);
        if let Some(id) = value["session_id"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty() && (!require_root_session || root_receipt))
        {
            if require_root_session && session_id.as_deref().is_some_and(|observed| observed != id)
            {
                return ClaudeStreamSummary {
                    outcome: ExecutionOutcome::Failed {
                        message: "Claude Code reported conflicting session identities".into(),
                    },
                    final_report: None,
                    session_id: None,
                    user_message_id: None,
                    auto_memory_path: None,
                    deferred_tool_use: None,
                    stop_reason: None,
                    usage: Value::Null,
                    retryable_api_error: false,
                };
            }
            session_id = Some(id.to_owned());
            if root_init {
                auto_memory_path = value["memory_paths"]["auto"].as_str().map(str::to_owned);
            }
        }
        async_tasks.observe(&value);
        let value = match partial_messages.normalize(value) {
            Ok(Some(value)) => value,
            Ok(None) => continue,
            Err(message) => {
                return ClaudeStreamSummary {
                    outcome: ExecutionOutcome::Failed { message },
                    final_report: None,
                    session_id,
                    user_message_id: None,
                    auto_memory_path: None,
                    deferred_tool_use,
                    stop_reason,
                    usage,
                    retryable_api_error,
                };
            }
        };
        if value.get("type").and_then(Value::as_str) != Some("result")
            && if is_subscription {
                native_tool_waits_for_user(&value)
            } else {
                is_deferred_user_input_result(&value)
            }
        {
            return ClaudeStreamSummary {
                outcome: ExecutionOutcome::WaitingForUserInput {
                    stop_reason: "tool_deferred".to_owned(),
                },
                final_report: None,
                session_id,
                user_message_id: None,
                auto_memory_path: None,
                deferred_tool_use,
                stop_reason,
                usage,
                retryable_api_error,
            };
        }
        if value.get("type").and_then(Value::as_str) == Some("user") {
            current_assistant_text.clear();
        }
        if value.get("type").and_then(Value::as_str) == Some("result") {
            if is_subscription && final_report.is_none() {
                if let Some(report) = submitted_report(&value, &async_tasks) {
                    final_report = Some(report.to_owned());
                }
            }
            saw_result_message = true;
            if !child && value["subtype"] == "success" {
                user_message_id = value["user_message_uuid"].as_str().map(str::to_owned);
            }
            if let Some(reason) = value
                .get("stop_reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                stop_reason = Some(reason.to_owned());
            }
            if let Some(value) = value.get("usage") {
                usage = value.clone();
            }
            if let Some(tool_use) = extract_deferred_tool_use(&value) {
                deferred_tool_use = Some(tool_use);
            }
            match extract_result_outcome(&value, is_subscription) {
                Some(outcome)
                    if matches!(
                        outcome,
                        ExecutionOutcome::Cancelled { .. }
                            | ExecutionOutcome::WaitingForUserInput { .. }
                    ) =>
                {
                    return ClaudeStreamSummary {
                        outcome,
                        final_report: None,
                        session_id,
                        user_message_id: None,
                        auto_memory_path: None,
                        deferred_tool_use,
                        stop_reason,
                        usage,
                        retryable_api_error,
                    };
                }
                Some(failed) => {
                    // Authoritative failed result overrides any buffered
                    // mid-stream error.
                    terminal_outcome = Some(failed);
                    pending_error = None;
                }
                None => {
                    // Success result: any prior mid-stream error was recovered
                    // from, so drop it.
                    pending_error = None;
                }
            }
            continue;
        }
        if let Some(error) = extract_error(&value) {
            // Buffer instead of committing: a later `type:result` is authoritative.
            pending_error = Some(error);
            continue;
        }
        if !async_tasks.has_active_task() {
            if let Some(text) = extract_claude_assistant_message_text(&value) {
                current_assistant_text.push_str(&text);
                final_text = current_assistant_text.clone();
                continue;
            }
            if let Some(delta) = extract_claude_text_delta(&value) {
                current_assistant_text.push_str(&delta);
                final_text = current_assistant_text.clone();
                continue;
            }
        }
        if let Some(delta) = extract_codex_agent_delta(&value) {
            final_text.push_str(&delta);
        }
    }

    let outcome = terminal_outcome
        .or_else(|| pending_error.map(|message| ExecutionOutcome::Failed { message }))
        .or_else(|| {
            async_tasks
                .completion_error()
                .map(|message| ExecutionOutcome::Failed { message })
        })
        .unwrap_or_else(|| {
            if saw_claude_message && !saw_result_message {
                ExecutionOutcome::Failed {
                    message: "Claude stdout ended before result message".to_owned(),
                }
            } else {
                if let Some(report) = &final_report {
                    if !final_text.contains(report.as_str()) {
                        final_text = if final_text.is_empty() {
                            report.clone()
                        } else {
                            format!("{report}\n\n{final_text}")
                        };
                    }
                }
                ExecutionOutcome::Completed {
                    content: final_text,
                }
            }
        });
    ClaudeStreamSummary {
        outcome,
        final_report,
        session_id,
        user_message_id,
        auto_memory_path,
        deferred_tool_use,
        stop_reason,
        usage,
        retryable_api_error,
    }
}

pub(crate) fn submitted_report<'a>(
    result: &'a Value,
    tasks: &ClaudeAsyncTaskTracker,
) -> Option<&'a str> {
    if !is_root_result(result)
        || result["subtype"] != "success"
        || result["is_error"] != false
        || tasks.has_active_task()
    {
        return None;
    }
    result["structured_output"]["final_report"]
        .as_str()
        .filter(|report| !report.trim().is_empty())
}

fn is_root_result(event: &Value) -> bool {
    event["type"] == "result"
        && event["parent_tool_use_id"].is_null()
        && event["parentToolUseId"].is_null()
}

pub fn extract_claude_session_id(output: &str) -> Option<String> {
    let mut session_id = None;
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(value) = value.get("session_id").and_then(Value::as_str) {
            let value = value.trim();
            if !value.is_empty() {
                session_id = Some(value.to_owned());
            }
        }
    }
    session_id
}

fn extract_error(value: &Value) -> Option<String> {
    (value.get("type").and_then(Value::as_str) == Some("error"))
        .then(|| value.get("message").and_then(Value::as_str))
        .flatten()
        .map(ToOwned::to_owned)
}

fn extract_result_outcome(value: &Value, is_subscription: bool) -> Option<ExecutionOutcome> {
    if value.get("type").and_then(Value::as_str) != Some("result") {
        return None;
    }
    let deferred = if is_subscription {
        matches!(
            value["stop_reason"].as_str(),
            Some("tool_deferred" | "tool_deferred_unavailable")
        ) && is_deferred_user_input_result(&value["result"])
    } else {
        is_deferred_user_input_result(value)
    };
    if deferred {
        return Some(ExecutionOutcome::WaitingForUserInput {
            stop_reason: result_stop_reason(value),
        });
    }
    if !value
        .get("is_error")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }

    let message = extract_result_error_message(value)
        .map(str::to_owned)
        .unwrap_or_else(|| "Claude execution failed".to_owned());

    if is_interruption_message(&message)
        || value
            .get("subtype")
            .and_then(Value::as_str)
            .is_some_and(is_interruption_message)
    {
        Some(ExecutionOutcome::Cancelled { message })
    } else {
        Some(ExecutionOutcome::Failed { message })
    }
}

/// Extract the best available error message from a Claude `result` event.
///
/// Claude may report failures in `result`, `message`, or the `errors` array. This
/// function prefers non-empty `result`, then `message`, then the first non-empty
/// string in `errors`.
fn extract_result_error_message(value: &Value) -> Option<&str> {
    let result = value
        .get("result")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let errors = value.get("errors").and_then(Value::as_array);

    result.or(message).or_else(|| {
        errors.and_then(|errors| {
            errors.iter().find_map(|error| {
                error
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
        })
    })
}

fn non_empty_string_field(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn result_stop_reason(value: &Value) -> String {
    value
        .get("stop_reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("tool_deferred")
        .to_owned()
}

fn extract_deferred_tool_use(value: &Value) -> Option<DeferredToolUse> {
    let stop_reason = value.get("stop_reason").and_then(Value::as_str)?;
    if stop_reason != "tool_deferred" && stop_reason != "tool_deferred_unavailable" {
        return None;
    }
    let raw = value
        .get("deferred_tool_use")
        .or_else(|| value.get("deferredToolUse"))?;
    let name = raw.get("name").and_then(Value::as_str)?.to_owned();
    if !is_interactive_form_tool(&name) {
        return None;
    }
    let id = raw
        .get("id")
        .or_else(|| raw.get("tool_use_id"))
        .or_else(|| raw.get("toolUseId"))
        .and_then(Value::as_str)?
        .to_owned();
    let input = raw
        .get("input")
        .or_else(|| raw.get("arguments"))
        .cloned()
        .unwrap_or_else(|| Value::Object(Default::default()));
    Some(DeferredToolUse { id, name, input })
}

fn is_interruption_message(value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    value.contains("interrupted") || value.contains("cancelled") || value.contains("canceled")
}

fn contains_retryable_api_error(value: &str) -> bool {
    [
        "API Error: Cannot read properties of undefined",
        "API Error: undefined is not an object",
    ]
    .iter()
    .any(|pattern| value.contains(pattern))
}

fn native_retryable_error(value: &Value) -> bool {
    match value["type"].as_str() {
        Some("error") => [&value["message"], &value["error"]["message"]]
            .into_iter()
            .filter_map(Value::as_str)
            .any(contains_retryable_api_error),
        Some("result") if value["is_error"] == true => {
            ["result", "message"].into_iter().any(|key| {
                value[key]
                    .as_str()
                    .is_some_and(contains_retryable_api_error)
            }) || value["errors"].as_array().is_some_and(|errors| {
                errors
                    .iter()
                    .filter_map(Value::as_str)
                    .any(contains_retryable_api_error)
            })
        }
        _ => false,
    }
}

fn native_tool_waits_for_user(value: &Value) -> bool {
    match value["type"].as_str() {
        Some("tool_result") => is_deferred_user_input_result(value),
        Some("user") => value["message"]["content"]
            .as_array()
            .is_some_and(|blocks| {
                blocks.iter().any(|block| {
                    block["type"] == "tool_result" && is_deferred_user_input_result(block)
                })
            }),
        _ => false,
    }
}

pub fn extract_text(value: &Value) -> Option<String> {
    extract_claude_assistant_text(value)
        .or_else(|| extract_claude_text_delta(value))
        .or_else(|| extract_codex_agent_delta(value))
}

pub fn extract_claude_assistant_message_text(value: &Value) -> Option<String> {
    extract_claude_assistant_text(value)
}

pub fn extract_reasoning(value: &Value) -> Option<String> {
    extract_claude_thinking_delta(value).or_else(|| extract_claude_assistant_thinking(value))
}

pub fn extract_claude_message_blocks(value: &Value) -> Vec<ClaudeMessageBlock> {
    let Some(message) = value.get("message") else {
        return Vec::new();
    };
    let Some(content) = message.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };
    let parent_tool_use_id = parent_tool_use_id(value);
    let is_root_assistant = is_claude_assistant_message(value);
    let message_id = non_empty_string_field(message, "id");
    let has_tool_use = content
        .iter()
        .any(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"));
    let child_message_id = (value.get("type").and_then(Value::as_str) == Some("assistant"))
        .then(|| message_id.clone())
        .flatten();

    content
        .iter()
        .enumerate()
        .filter_map(
            |(index, block)| match block.get("type").and_then(Value::as_str) {
                Some("text") if is_root_assistant => {
                    claude_root_text_block(block, index, message_id.as_deref(), has_tool_use)
                }
                Some("thinking") if is_root_assistant => claude_root_process_block(
                    block,
                    index,
                    message_id.as_deref(),
                    "thinking",
                    "reasoning",
                )
                .map(ClaudeMessageBlock::Root),
                Some("text" | "thinking") => claude_child_block_from_content(
                    block,
                    index,
                    child_message_id.as_deref(),
                    parent_tool_use_id.as_deref(),
                )
                .map(ClaudeMessageBlock::Child),
                Some("tool_use") => claude_tool_use_from_content(block, &parent_tool_use_id)
                    .map(ClaudeMessageBlock::ToolUse),
                Some("tool_result") => claude_tool_result_from_content(block, &parent_tool_use_id)
                    .map(ClaudeMessageBlock::ToolResult),
                _ => None,
            },
        )
        .collect()
}

fn claude_root_text_block(
    block: &Value,
    index: usize,
    message_id: Option<&str>,
    has_tool_use: bool,
) -> Option<ClaudeMessageBlock> {
    if has_tool_use {
        return claude_root_process_block(block, index, message_id, "text", "assistant_message")
            .map(ClaudeMessageBlock::Root);
    }
    Some(ClaudeMessageBlock::OutputText(ClaudeOutputTextBlock {
        content: non_empty_content_field(block, "text")?,
    }))
}

fn claude_root_process_block(
    block: &Value,
    index: usize,
    message_id: Option<&str>,
    block_type: &str,
    process_kind: &str,
) -> Option<ClaudeRootBlock> {
    Some(ClaudeRootBlock {
        id: message_id.map(|message_id| format!("{message_id}:{block_type}:{index}")),
        block_type: block_type.to_owned(),
        process_kind: process_kind.to_owned(),
        content: non_empty_content_field(block, block_type)?,
    })
}

pub fn extract_claude_tool_uses(value: &Value) -> Vec<ClaudeToolUse> {
    let parent_tool_use_id = parent_tool_use_id(value);
    let Some(content) = value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    content
        .iter()
        .filter_map(|block| claude_tool_use_from_content(block, &parent_tool_use_id))
        .collect()
}

pub fn extract_claude_tool_results(value: &Value) -> Vec<ClaudeToolResult> {
    let parent_tool_use_id = parent_tool_use_id(value);
    let Some(content) = value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    content
        .iter()
        .filter_map(|block| claude_tool_result_from_content(block, &parent_tool_use_id))
        .collect()
}

pub fn extract_claude_child_blocks(value: &Value) -> Vec<ClaudeChildBlock> {
    let Some(parent_tool_use_id) = parent_tool_use_id(value) else {
        return Vec::new();
    };
    if value.get("type").and_then(Value::as_str) != Some("assistant") {
        return Vec::new();
    }
    let Some(message) = value.get("message") else {
        return Vec::new();
    };
    let Some(message_id) = message
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Vec::new();
    };
    let Some(content) = message.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };

    content
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            claude_child_block_from_content(
                block,
                index,
                Some(message_id),
                Some(&parent_tool_use_id),
            )
        })
        .collect()
}

fn claude_tool_use_from_content(
    block: &Value,
    parent_tool_use_id: &Option<String>,
) -> Option<ClaudeToolUse> {
    if block.get("type").and_then(Value::as_str) != Some("tool_use") {
        return None;
    }
    Some(ClaudeToolUse {
        id: non_empty_string_field(block, "id")?,
        name: non_empty_string_field(block, "name").unwrap_or_else(|| "Tool".to_owned()),
        input: block
            .get("input")
            .cloned()
            .unwrap_or_else(|| Value::Object(Default::default())),
        parent_tool_use_id: parent_tool_use_id.clone(),
    })
}

fn claude_tool_result_from_content(
    block: &Value,
    parent_tool_use_id: &Option<String>,
) -> Option<ClaudeToolResult> {
    if block.get("type").and_then(Value::as_str) != Some("tool_result") {
        return None;
    }
    Some(ClaudeToolResult {
        tool_use_id: non_empty_string_field(block, "tool_use_id")?,
        content: stringify_tool_result_content(block.get("content")),
        is_error: block
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        parent_tool_use_id: parent_tool_use_id.clone(),
    })
}

fn claude_child_block_from_content(
    block: &Value,
    index: usize,
    message_id: Option<&str>,
    parent_tool_use_id: Option<&str>,
) -> Option<ClaudeChildBlock> {
    let message_id = message_id?;
    let parent_tool_use_id = parent_tool_use_id?;
    let (block_type, content) = match block.get("type").and_then(Value::as_str) {
        Some("text") => ("text", non_empty_content_field(block, "text")?),
        Some("thinking") => ("thinking", non_empty_content_field(block, "thinking")?),
        _ => return None,
    };
    Some(ClaudeChildBlock {
        id: format!("{message_id}:{block_type}:{index}"),
        block_type: block_type.to_owned(),
        parent_tool_use_id: parent_tool_use_id.to_owned(),
        content,
    })
}

fn non_empty_content_field(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_claude_assistant_text(value: &Value) -> Option<String> {
    if !is_claude_assistant_message(value) {
        return None;
    }

    let content = value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array)?;

    let mut text = String::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(block_text) = block.get("text").and_then(Value::as_str) {
                text.push_str(block_text);
            }
        }
    }
    (!text.is_empty()).then_some(text)
}

fn is_claude_assistant_message(value: &Value) -> bool {
    if value.get("type").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    if is_child_agent_event(value) {
        return false;
    }

    value
        .get("message")
        .and_then(|message| message.get("role"))
        .and_then(Value::as_str)
        .map(|role| role == "assistant")
        .unwrap_or(true)
}

pub(crate) fn is_child_agent_event(value: &Value) -> bool {
    parent_tool_use_id(value).is_some()
}

fn parent_tool_use_id(value: &Value) -> Option<String> {
    value
        .get("parent_tool_use_id")
        .and_then(Value::as_str)
        .or_else(|| value.get("parentToolUseId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn stringify_tool_result_content(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(value) => Some(value.clone()),
        Value::Array(items) => {
            let mut text = String::new();
            for item in items {
                if let Some(value) = item.get("text").and_then(Value::as_str) {
                    text.push_str(value);
                } else if let Some(value) = item.as_str() {
                    text.push_str(value);
                }
            }
            (!text.is_empty()).then_some(text)
        }
        value => serde_json::to_string(value).ok(),
    }
}

fn extract_claude_text_delta(value: &Value) -> Option<String> {
    if is_child_agent_event(value) {
        return None;
    }
    let delta = value.get("delta")?;
    (delta.get("type").and_then(Value::as_str) == Some("text_delta"))
        .then(|| delta.get("text").and_then(Value::as_str))
        .flatten()
        .map(ToOwned::to_owned)
}

fn extract_claude_thinking_delta(value: &Value) -> Option<String> {
    if is_child_agent_event(value) {
        return None;
    }
    let delta = value.get("delta")?;
    (delta.get("type").and_then(Value::as_str) == Some("thinking_delta"))
        .then(|| delta.get("thinking").and_then(Value::as_str))
        .flatten()
        .map(ToOwned::to_owned)
}

fn extract_claude_assistant_thinking(value: &Value) -> Option<String> {
    if !is_claude_assistant_message(value) {
        return None;
    }

    let content = value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array)?;

    let mut thinking = String::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("thinking") {
            if let Some(block_thinking) = block.get("thinking").and_then(Value::as_str) {
                thinking.push_str(block_thinking);
            }
        }
    }
    (!thinking.is_empty()).then_some(thinking)
}

fn extract_codex_agent_delta(value: &Value) -> Option<String> {
    (value.get("method").and_then(Value::as_str) == Some("item/agentMessage/delta"))
        .then(|| value.get("params")?.get("delta")?.as_str())
        .flatten()
        .map(ToOwned::to_owned)
}

fn preview_stdout_line(value: &str) -> String {
    let value = value.replace(['\r', '\n'], "\\n");
    let mut chars = value.chars();
    let preview: String = chars.by_ref().take(200).collect();
    if chars.next().is_some() {
        format!("{preview}...")
    } else {
        preview
    }
}
