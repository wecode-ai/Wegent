//! One-shot model text generation without an execution session or tools.

use super::{chat, sse, upstream_transport, LocalModelProxyUpstream};
use axum::http::{header, HeaderMap};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::{fmt, time::Duration};

mod anthropic_text;

const MAX_STREAM_BUFFER_BYTES: usize = 8 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const SCHEMA_NAME: &str = "wework_text_output";

#[derive(Debug, PartialEq, Eq)]
pub enum TextGenerationError {
    UnsupportedFormat,
    InvalidRequest,
    Transport,
    Rejected(u16),
    Timeout,
    Refused,
    Failed,
    Incomplete,
    InvalidOutput,
}

impl TextGenerationError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedFormat => "unsupported_model_protocol",
            Self::InvalidRequest => "invalid_configuration",
            Self::Transport => "model_transport_failed",
            Self::Rejected(_) | Self::Failed => "model_request_failed",
            Self::Timeout => "model_request_timeout",
            Self::Refused => "model_request_refused",
            Self::Incomplete => "model_request_incomplete",
            Self::InvalidOutput => "invalid_model_output",
        }
    }
}

impl fmt::Display for TextGenerationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::UnsupportedFormat => "The selected model does not provide a supported direct API",
            Self::InvalidRequest => "The text generation model or request is invalid",
            Self::Transport => "Could not reach the selected model",
            Self::Rejected(status) => {
                return write!(formatter, "The model rejected the request (HTTP {status})");
            }
            Self::Timeout => "Text generation timed out",
            Self::Refused => "The model refused to generate the requested text",
            Self::Failed => "The model could not generate the requested text",
            Self::Incomplete => "The model stream ended without a successful result",
            Self::InvalidOutput => "The model output is invalid or too large",
        })
    }
}

impl std::error::Error for TextGenerationError {}

#[derive(Clone, Copy)]
enum TextProtocol {
    Responses,
    ChatCompletions,
    AnthropicMessages,
}

/// Stream text from a caller-authorized upstream. Dropping this future closes the request.
pub async fn generate_text(
    upstream: &LocalModelProxyUpstream,
    input: &Value,
    instructions: &str,
    schema: Option<&Value>,
    timeout: Duration,
    on_delta: impl FnMut(&str),
) -> Result<String, TextGenerationError> {
    let protocol = match upstream.api_format.as_str() {
        "openai-responses" if !upstream.uses_native_chatgpt_auth() => TextProtocol::Responses,
        "openai-chat-completions" => TextProtocol::ChatCompletions,
        "anthropic-messages" => TextProtocol::AnthropicMessages,
        _ => return Err(TextGenerationError::UnsupportedFormat),
    };
    let original_schema = match protocol {
        TextProtocol::AnthropicMessages => {
            schema.map(anthropic_text::compile_schema).transpose()?
        }
        _ => None,
    };
    let request_body = build_text_request(upstream, protocol, input, instructions, schema)?;
    tokio::time::timeout(timeout, async {
        let request_url = upstream.resolved_request_url();
        let client =
            upstream_transport::proxy_client_without_redirects(upstream.proxy_url.as_deref())
                .map_err(|_| TextGenerationError::InvalidRequest)?;
        let response = upstream_transport::send_upstream_request_with_rate_limit_retry(
            &client,
            upstream,
            None,
            &request_url,
            &request_body,
            &HeaderMap::new(),
            None,
        )
        .await
        .map_err(|_| TextGenerationError::Transport)?;
        if !response.status().is_success() {
            return Err(TextGenerationError::Rejected(response.status().as_u16()));
        }
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok());
        if !upstream_transport::is_event_stream_content_type(content_type) {
            return Err(TextGenerationError::Incomplete);
        }
        read_text_stream(
            response,
            protocol,
            schema.is_some(),
            original_schema.as_ref(),
            on_delta,
        )
        .await
    })
    .await
    .map_err(|_| TextGenerationError::Timeout)?
}

fn build_text_request(
    upstream: &LocalModelProxyUpstream,
    protocol: TextProtocol,
    input: &Value,
    instructions: &str,
    schema: Option<&Value>,
) -> Result<Vec<u8>, TextGenerationError> {
    let model = upstream
        .model_id
        .as_deref()
        .filter(|model| !model.trim().is_empty())
        .ok_or(TextGenerationError::InvalidRequest)?;
    let input = match input {
        Value::String(text) if !text.trim().is_empty() => {
            json!([{"role": "user", "content": text}])
        }
        Value::Array(messages) if !messages.is_empty() && messages.iter().all(is_text_message) => {
            input.clone()
        }
        _ => return Err(TextGenerationError::InvalidRequest),
    };
    let mut request = json!({"model": model, "input": input, "stream": true, "tools": []});
    if !instructions.trim().is_empty() {
        request["instructions"] = json!(instructions);
    }
    if let Some(limit) = upstream.max_output_tokens {
        request["max_output_tokens"] = json!(limit);
    }
    if schema.is_some_and(|schema| !schema.is_object()) {
        return Err(TextGenerationError::InvalidRequest);
    }
    let openai_schema =
        || schema.map(|schema| json!({"name": SCHEMA_NAME, "schema": schema, "strict": true}));
    match protocol {
        TextProtocol::Responses => {
            request["store"] = json!(false);
            if let Some(mut format) = openai_schema() {
                format["type"] = json!("json_schema");
                request["text"] = json!({"format": format});
            }
        }
        TextProtocol::ChatCompletions => {
            let model_hint = upstream.routing_model_id.as_deref().or(Some(model));
            (request, _) = chat::responses_to_chat_with_model_hint(&request, model_hint)
                .map_err(|_| TextGenerationError::InvalidRequest)?;
            if let Some(schema) = openai_schema() {
                request["response_format"] = json!({"type": "json_schema", "json_schema": schema});
            }
        }
        TextProtocol::AnthropicMessages => {
            request = anthropic_text::build_request(request, schema)?;
        }
    }
    serde_json::to_vec(&request).map_err(|_| TextGenerationError::InvalidRequest)
}

fn is_text_message(message: &Value) -> bool {
    matches!(message["type"].as_str(), None | Some("message"))
        && matches!(
            message["role"].as_str(),
            Some("user" | "assistant" | "system" | "developer")
        )
        && (message["content"].is_string()
            || message["content"].as_array().is_some_and(|parts| {
                !parts.is_empty()
                    && parts.iter().all(|part| {
                        matches!(part["type"].as_str(), Some("input_text" | "output_text"))
                            && part["text"].is_string()
                    })
            }))
}

async fn read_text_stream(
    response: reqwest::Response,
    protocol: TextProtocol,
    structured: bool,
    original_schema: Option<&jsonschema::Validator>,
    mut on_delta: impl FnMut(&str),
) -> Result<String, TextGenerationError> {
    let mut stream = response.bytes_stream();
    let mut frames = sse::FrameDecoder::default();
    let mut text = String::new();
    let mut anthropic_stream = anthropic_text::MessageStream::default();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| TextGenerationError::Transport)?;
        if chunk.len() > MAX_STREAM_BUFFER_BYTES.saturating_sub(frames.pending_bytes()) {
            return Err(TextGenerationError::InvalidOutput);
        }
        frames
            .push(&chunk)
            .map_err(|_| TextGenerationError::InvalidOutput)?;
        while let Some(block) = frames.next_frame() {
            let Some(event) = sse::Event::parse(block) else {
                continue;
            };
            if event.data == "[DONE]" {
                return Err(TextGenerationError::Incomplete);
            }
            let data = serde_json::from_str(&event.data)
                .map_err(|_| TextGenerationError::InvalidOutput)?;
            let completed = match protocol {
                TextProtocol::Responses => {
                    responses_text_event(&data, event.name, &mut text, &mut on_delta)?
                }
                TextProtocol::ChatCompletions => chat_text_event(&data, &mut text, &mut on_delta)?,
                TextProtocol::AnthropicMessages => {
                    anthropic_stream.apply(&data, event.name, &mut text, &mut on_delta)?
                }
            };
            if completed {
                validate_text_result(&text, structured, original_schema)?;
                return Ok(text);
            }
        }
    }
    Err(TextGenerationError::Incomplete)
}

fn validate_text_result(
    text: &str,
    structured: bool,
    original_schema: Option<&jsonschema::Validator>,
) -> Result<(), TextGenerationError> {
    if text.trim().is_empty() {
        return Err(TextGenerationError::InvalidOutput);
    }
    if structured {
        let result = serde_json::from_str(text).map_err(|_| TextGenerationError::InvalidOutput)?;
        if original_schema.is_some_and(|validator| !validator.is_valid(&result)) {
            return Err(TextGenerationError::InvalidOutput);
        }
    }
    Ok(())
}

fn responses_text_event(
    event: &Value,
    name: Option<&str>,
    text: &mut String,
    on_delta: &mut impl FnMut(&str),
) -> Result<bool, TextGenerationError> {
    match event["type"].as_str().or(name) {
        Some("response.output_text.delta") => {
            let delta = event["delta"]
                .as_str()
                .ok_or(TextGenerationError::InvalidOutput)?;
            push_text(text, delta, on_delta)?;
        }
        Some("response.refusal.delta" | "response.refusal.done") => {
            return Err(TextGenerationError::Refused);
        }
        Some("response.output_item.added" | "response.output_item.done") => {
            validate_response_item(&event["item"])?;
        }
        Some("response.failed" | "error") => return Err(TextGenerationError::Failed),
        Some("response.incomplete" | "response.cancelled") => {
            return Err(TextGenerationError::Incomplete)
        }
        Some("response.completed") => {
            let response = &event["response"];
            if response["status"] != "completed" || !response["incomplete_details"].is_null() {
                return Err(TextGenerationError::Incomplete);
            }
            if !response["error"].is_null() {
                return Err(TextGenerationError::Failed);
            }
            if let Some(output) = response["output"].as_array() {
                let mut completed_text = String::new();
                for item in output {
                    validate_response_item(item)?;
                    for part in item["content"].as_array().into_iter().flatten() {
                        if part["type"] == "output_text" {
                            let part = part["text"]
                                .as_str()
                                .ok_or(TextGenerationError::InvalidOutput)?;
                            append_text(&mut completed_text, part)?;
                        }
                    }
                }
                if !completed_text.is_empty() {
                    let delta = completed_text
                        .strip_prefix(text.as_str())
                        .ok_or(TextGenerationError::InvalidOutput)?;
                    push_text(text, delta, on_delta)?;
                }
            }
            return Ok(true);
        }
        _ => (),
    }
    Ok(false)
}

fn validate_response_item(item: &Value) -> Result<(), TextGenerationError> {
    match item["type"].as_str() {
        Some("reasoning") => Ok(()),
        Some("message")
            if !item["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|part| part["type"] == "refusal")) =>
        {
            Ok(())
        }
        Some("message") => Err(TextGenerationError::Refused),
        _ => Err(TextGenerationError::InvalidOutput),
    }
}

fn chat_text_event(
    event: &Value,
    text: &mut String,
    on_delta: &mut impl FnMut(&str),
) -> Result<bool, TextGenerationError> {
    if !event["error"].is_null() {
        return Err(TextGenerationError::Failed);
    }
    let Some(choice) = event["choices"].get(0) else {
        return Ok(false);
    };
    let delta = &choice["delta"];
    if delta["refusal"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
    {
        return Err(TextGenerationError::Refused);
    }
    if !delta["function_call"].is_null()
        || delta["tool_calls"]
            .as_array()
            .is_some_and(|calls| !calls.is_empty())
    {
        return Err(TextGenerationError::InvalidOutput);
    }
    match choice["finish_reason"].as_str() {
        None | Some("stop") => (),
        Some("content_filter") => return Err(TextGenerationError::Refused),
        Some(_) => return Err(TextGenerationError::Incomplete),
    }
    if let Some(delta) = delta["content"].as_str() {
        push_text(text, delta, on_delta)?;
    }
    Ok(choice["finish_reason"] == "stop")
}

fn append_text(text: &mut String, delta: &str) -> Result<(), TextGenerationError> {
    if delta.len() > MAX_TEXT_BYTES.saturating_sub(text.len()) {
        return Err(TextGenerationError::InvalidOutput);
    }
    text.push_str(delta);
    Ok(())
}

fn push_text(
    text: &mut String,
    delta: &str,
    on_delta: &mut impl FnMut(&str),
) -> Result<(), TextGenerationError> {
    append_text(text, delta)?;
    if !delta.is_empty() {
        on_delta(delta);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
