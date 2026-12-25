// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::dingtalk_gateway::CallbackTopic;

/// Message IDs correlate transport acknowledgements and identify durable card actions.
pub struct StreamEvent {
    channel_id: i64,
    pub topic: CallbackTopic,
    pub message_id: String,
    pub request_id: Option<String>,
    pub data: Value,
}

impl StreamEvent {
    /// The configured channel that opened the authenticated WebSocket.
    pub fn channel_id(&self) -> i64 {
        self.channel_id
    }

    #[cfg(feature = "test-support")]
    pub fn from_test_frame(channel_id: i64, raw: &[u8]) -> Result<Self> {
        match parse_frame(channel_id, raw)? {
            Frame::Callback(event) => Ok(event),
            _ => bail!("Expected a DingTalk callback frame"),
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(channel_id: i64, topic: CallbackTopic, data: Value) -> Self {
        Self {
            channel_id,
            topic,
            message_id: "offline-stream-event".to_owned(),
            request_id: None,
            data,
        }
    }
}

/// DingTalk's callback response. The protocol nests this in the ACK's JSON string.
pub struct CallbackResponse {
    pub code: u16,
    pub response: String,
}

pub(super) enum Frame {
    Callback(StreamEvent),
    Ack {
        message_id: String,
        message: &'static str,
        code: u16,
        data: Value,
        disconnect: bool,
    },
    Ignore,
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(rename = "type")]
    kind: String,
    headers: Headers,
    #[serde(default)]
    data: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Headers {
    topic: Option<String>,
    message_id: String,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

pub(super) fn parse_frame(channel_id: i64, raw: &[u8]) -> Result<Frame> {
    let envelope: Envelope = match serde_json::from_slice(raw) {
        Ok(envelope) => envelope,
        Err(error) if error.is_syntax() || error.is_eof() => {
            bail!("DingTalk Stream sent malformed JSON");
        }
        Err(_) => {
            tracing::warn!("DingTalk Stream ignored an invalid message envelope");
            return Ok(Frame::Ignore);
        }
    };
    let data = match envelope.data.as_deref().filter(|data| !data.is_empty()) {
        None => Value::Object(Map::new()),
        Some(data) => match serde_json::from_str(data) {
            Ok(value) => value,
            Err(_) => {
                tracing::warn!("DingTalk Stream ignored an invalid message payload");
                return Ok(Frame::Ignore);
            }
        },
    };
    let headers = envelope.headers;
    match envelope.kind.as_str() {
        "CALLBACK" => Ok(callback_frame(channel_id, headers, data)),
        "SYSTEM" => Ok(Frame::Ack {
            message_id: headers.message_id,
            message: "OK",
            code: 200,
            data,
            disconnect: headers.topic.as_deref() == Some("disconnect"),
        }),
        "EVENT" => Ok(Frame::Ack {
            message_id: headers.message_id,
            message: "not implement",
            code: 404,
            data,
            disconnect: false,
        }),
        _ => Ok(Frame::Ignore),
    }
}

fn callback_frame(channel_id: i64, headers: Headers, data: Value) -> Frame {
    let Some(topic) = headers
        .topic
        .and_then(|topic| serde_json::from_value::<CallbackTopic>(Value::String(topic)).ok())
    else {
        tracing::warn!("DingTalk Stream ignored an unregistered callback topic");
        return Frame::Ignore;
    };
    if headers.message_id.is_empty() {
        tracing::warn!("DingTalk Stream ignored a callback without a message ID");
        return Frame::Ignore;
    }
    let request_id = headers.extra.iter().find_map(|(key, value)| {
        if !key.eq_ignore_ascii_case("x-request-id") {
            return None;
        }
        let value = value.as_str()?;
        let trimmed = value.trim();
        (!trimmed.is_empty() && !value.chars().any(char::is_control)).then(|| trimmed.to_owned())
    });
    Frame::Callback(StreamEvent {
        channel_id,
        topic,
        message_id: headers.message_id,
        request_id,
        data,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AckHeaders<'a> {
    message_id: &'a str,
    content_type: &'static str,
}

#[derive(Serialize)]
struct Acknowledgement<'a> {
    code: u16,
    headers: AckHeaders<'a>,
    message: &'a str,
    data: String,
}

fn ack(message_id: &str, message: &str, code: u16, data: String) -> Result<Message> {
    let payload = Acknowledgement {
        code,
        headers: AckHeaders {
            message_id,
            content_type: "application/json",
        },
        message,
        data,
    };
    Ok(Message::text(serde_json::to_string(&payload)?))
}

pub(super) fn encode_ack(
    message_id: &str,
    message: &str,
    code: u16,
    data: &Value,
) -> Result<Message> {
    ack(message_id, message, code, serde_json::to_string(data)?)
}

pub(super) fn callback_ack(message_id: &str, response: CallbackResponse) -> Result<Message> {
    #[derive(Serialize)]
    struct Response {
        response: String,
    }
    let data = Response {
        response: response.response,
    };
    ack(message_id, "", response.code, serde_json::to_string(&data)?)
}
