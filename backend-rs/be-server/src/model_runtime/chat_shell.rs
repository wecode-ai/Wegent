// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `chat_shell_model_service` + `stateless_runtime_service`: the stateless
//! chat-shell `/v1/responses` client and its text extraction.

use std::collections::VecDeque;
use std::time::Duration;

use brz_http::Client as HttpClient;
use brz_http_server::Bytes;
use futures_util::Stream;
use serde_json::{Map, Value};

use crate::http_compat::FastApiError;
use crate::transaction_outcome::ResponseBodyLease;
use wegent_responses_streaming::openai_client;

/// `_build_client(timeout=300.0)`'s per-read budget.
const READ_TIMEOUT: Duration = Duration::from_secs(300);
/// Bound for a buffered non-streaming response body.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// `DEFAULT_METADATA`.
const DEFAULT_HISTORY_LIMIT: i64 = 0;

/// The inputs of one `stateless_runtime_service` call.
pub(super) struct Completion<'a> {
    pub model: &'a str,
    pub input: &'a Value,
    pub instructions: Option<&'a Value>,
    pub model_config: Option<&'a Value>,
    pub metadata: Option<&'a Value>,
    pub tools: Option<&'a Value>,
}

/// `settings.CHAT_SHELL_URL` (source default `http://localhost:8100`).
pub(super) fn chat_shell_url() -> String {
    std::env::var("CHAT_SHELL_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "http://localhost:8100".to_string())
}

/// `settings.CHAT_SHELL_TOKEN or "dummy"`.
fn chat_shell_token() -> String {
    std::env::var("CHAT_SHELL_TOKEN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "dummy".to_string())
}

/// `complete_text`: buffer the chat-shell response and extract its text.
pub(super) async fn complete_text(request: &Completion<'_>) -> Result<String, FastApiError> {
    let mut response = send(request, false).await?;
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len().saturating_add(chunk.len()) > MAX_BODY_BYTES {
                    tracing::error!("model runtime chat-shell response exceeded the read limit");
                    return Err(FastApiError::unhandled());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => {
                tracing::error!(%error, "model runtime chat-shell body failed");
                return Err(FastApiError::unhandled());
            }
        }
    }
    Ok(extract_response_text(&body))
}

/// `create_response` / `create_streaming_response`: post to chat-shell.
pub(super) async fn send(
    request: &Completion<'_>,
    stream: bool,
) -> Result<brz_http::Response, FastApiError> {
    let client = HttpClient::builder()
        .read_timeout(READ_TIMEOUT)
        .build()
        .map_err(|error| {
            tracing::error!(%error, "model runtime chat-shell client build failed");
            FastApiError::unhandled()
        })?;
    let url = format!("{}/v1/responses", chat_shell_url().trim_end_matches('/'));
    let body = build_body(request, stream);
    let builder = client.post(&url).map_err(|error| {
        tracing::error!(%error, "model runtime chat-shell request build failed");
        FastApiError::unhandled()
    })?;
    let builder = builder
        .header("content-type", "application/json")
        .header("accept", openai_client::OPENAI_ACCEPT)
        .header("authorization", format!("Bearer {}", chat_shell_token()))
        .json(&body);
    let builder = openai_client::apply_openai_client_headers(builder);
    let request = builder.build().map_err(|error| {
        tracing::error!(%error, "model runtime chat-shell request build failed");
        FastApiError::unhandled()
    })?;
    let response = client.execute(request).await.map_err(|error| {
        tracing::error!(%error, "model runtime chat-shell request failed");
        FastApiError::unhandled()
    })?;
    if !response.status().is_success() {
        tracing::error!(
            status = response.status().as_u16(),
            "model runtime chat-shell rejected the request"
        );
        return Err(FastApiError::unhandled());
    }
    Ok(response)
}

/// The OpenAI SDK request body: `create_response`'s keyword arguments plus the
/// `extra_body` `metadata` and `model_config`.
pub(super) fn build_body(request: &Completion<'_>, stream: bool) -> Value {
    let mut body = Map::new();
    body.insert("input".to_string(), normalize_input_messages(request.input));
    body.insert(
        "instructions".to_string(),
        request.instructions.cloned().unwrap_or(Value::Null),
    );
    body.insert(
        "model".to_string(),
        Value::String(request.model.to_string()),
    );
    body.insert("stream".to_string(), Value::Bool(stream));
    body.insert("tools".to_string(), tools_value(request.tools));
    body.insert("metadata".to_string(), merge_metadata(request.metadata));
    body.insert(
        "model_config".to_string(),
        request.model_config.cloned().unwrap_or_else(empty_object),
    );
    Value::Object(body)
}

/// `normalize_input_messages`: a string becomes one user message; a list keeps
/// its role/content pairs.
fn normalize_input_messages(input: &Value) -> Value {
    match input {
        Value::String(_) => {
            let mut message = Map::new();
            message.insert("role".to_string(), Value::String("user".to_string()));
            message.insert("content".to_string(), input.clone());
            Value::Array(vec![Value::Object(message)])
        }
        Value::Array(messages) => Value::Array(
            messages
                .iter()
                .map(|message| {
                    let mut normalized = Map::new();
                    normalized.insert(
                        "role".to_string(),
                        message.get("role").cloned().unwrap_or(Value::Null),
                    );
                    normalized.insert(
                        "content".to_string(),
                        message.get("content").cloned().unwrap_or(Value::Null),
                    );
                    Value::Object(normalized)
                })
                .collect(),
        ),
        _ => Value::Array(Vec::new()),
    }
}

/// `tools if tools else None`.
fn tools_value(tools: Option<&Value>) -> Value {
    match tools {
        Some(value) if json_truthy(value) => value.clone(),
        _ => Value::Null,
    }
}

/// `_merge_metadata`.
fn merge_metadata(metadata: Option<&Value>) -> Value {
    let mut merged = Map::new();
    merged.insert(
        "history_limit".to_string(),
        Value::Number(DEFAULT_HISTORY_LIMIT.into()),
    );
    merged.insert("stateless".to_string(), Value::Bool(true));
    if let Some(Value::Object(values)) = metadata {
        for (key, value) in values {
            merged.insert(key.clone(), value.clone());
        }
    }
    merged.insert(
        "history_limit".to_string(),
        Value::Number(DEFAULT_HISTORY_LIMIT.into()),
    );
    merged.insert("stateless".to_string(), Value::Bool(true));
    Value::Object(merged)
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}

fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().map(|value| value != 0.0).unwrap_or(true),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

/// `extract_response_text`: prefer the SSE delta stream, then a JSON object's
/// `output_text`/`output`, then the raw text.
pub(super) fn extract_response_text(body: &[u8]) -> String {
    let Ok(text) = std::str::from_utf8(body) else {
        return String::new();
    };
    let text = text.trim();
    if text.is_empty() {
        return String::new();
    }
    if text.contains("event:")
        && text.contains("response.output_text.delta")
        && let Some(parsed) = extract_text_from_sse_blob(text)
        && !parsed.is_empty()
    {
        return parsed;
    }
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        if let Some(output_text) = value.get("output_text").and_then(Value::as_str) {
            let trimmed = output_text.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if let Some(output) = value.get("output").and_then(Value::as_array) {
            let texts: Vec<&str> = output
                .iter()
                .filter_map(|item| item.get("content").and_then(Value::as_array))
                .flatten()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .collect();
            return texts.join("\n").trim().to_string();
        }
    }
    text.to_string()
}

/// `_extract_text_from_sse_blob`: joined deltas, else the completed output.
fn extract_text_from_sse_blob(raw: &str) -> Option<String> {
    let mut deltas: Vec<String> = Vec::new();
    let mut completed = String::new();
    for line in raw.lines() {
        let Some(payload) = line.trim().strip_prefix("data:") else {
            continue;
        };
        let payload = payload.trim();
        if payload.is_empty() {
            continue;
        }
        let Ok(Value::Object(event)) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        match event.get("type").and_then(Value::as_str) {
            Some("response.output_text.delta") => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    deltas.push(delta.to_string());
                }
            }
            Some("response.completed") => {
                if let Some(response) = event.get("response").and_then(Value::as_object) {
                    for text in output_texts(response.get("output")) {
                        completed = text.trim().to_string();
                    }
                }
            }
            _ => {}
        }
    }
    if !deltas.is_empty() {
        return Some(deltas.concat().trim().to_string());
    }
    if !completed.is_empty() {
        return Some(completed);
    }
    None
}

fn output_texts(output: Option<&Value>) -> Vec<&str> {
    let Some(output) = output.and_then(Value::as_array) else {
        return Vec::new();
    };
    output
        .iter()
        .filter_map(|item| item.get("content").and_then(Value::as_array))
        .flatten()
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .filter(|text| !text.trim().is_empty())
        .collect()
}

/// `serialize_stream_event`: re-emit each upstream `data:` event as its own
/// `data: {json}\n\n` frame. The transaction lease stays held until the
/// response stream ends or is dropped.
pub(super) fn reemit(
    upstream: brz_http::Response,
    lease: ResponseBodyLease,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    futures_util::stream::unfold(
        StreamState {
            response: upstream,
            buffer: Vec::new(),
            pending: VecDeque::new(),
            done: false,
            lease: Some(lease),
        },
        |mut state| async move {
            loop {
                if let Some(bytes) = state.pending.pop_front() {
                    return Some((Ok(bytes), state));
                }
                if state.done {
                    return None;
                }
                match state.response.chunk().await {
                    Ok(Some(chunk)) => {
                        state.buffer.extend_from_slice(&chunk);
                        drain_frames(&mut state.buffer, &mut state.pending);
                    }
                    Ok(None) => {
                        state.done = true;
                        let tail = std::mem::take(&mut state.buffer);
                        push_frame(&tail, &mut state.pending);
                    }
                    Err(error) => {
                        tracing::error!(%error, "model runtime chat-shell stream failed");
                        return Some((Err(std::io::Error::other(error.to_string())), state));
                    }
                }
            }
        },
    )
}

struct StreamState {
    response: brz_http::Response,
    buffer: Vec<u8>,
    pending: VecDeque<Bytes>,
    done: bool,
    /// Held (never read) so the request transaction stays open until the
    /// response stream ends or is dropped.
    #[allow(
        dead_code,
        reason = "the request transaction lease is released on drop"
    )]
    lease: Option<ResponseBodyLease>,
}

fn drain_frames(buffer: &mut Vec<u8>, pending: &mut VecDeque<Bytes>) {
    while let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
        let mut line: Vec<u8> = buffer.drain(..=index).collect();
        line.pop();
        push_frame(&line, pending);
    }
}

fn push_frame(line: &[u8], pending: &mut VecDeque<Bytes>) {
    let Ok(text) = std::str::from_utf8(line) else {
        return;
    };
    let Some(payload) = text.trim_end().strip_prefix("data:") else {
        return;
    };
    let payload = payload.trim();
    if payload.is_empty() {
        return;
    }
    let mut frame = Vec::with_capacity(payload.len() + 8);
    frame.extend_from_slice(b"data: ");
    frame.extend_from_slice(payload.as_bytes());
    frame.extend_from_slice(b"\n\n");
    pending.push_back(Bytes::from(frame));
}
