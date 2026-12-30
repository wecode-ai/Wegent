// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! DingTalk chatbot messages arriving over a configured Stream connection.

use anyhow::{Context, Result, ensure};
use serde_json::Value;
use wegent_python_compat::json_compat::python_truthy;

use crate::dingtalk_gateway::CallbackTopic;
use crate::dingtalk_socket::StreamEvent;

mod accounts;
#[cfg(test)]
mod tests;

pub use accounts::{
    ChatbotUserMapper, LegacyChatMessage, ResolvedChatbotMessage, resolve_account,
    resolve_existing_account,
};

/// Verified transport context and provider-originated identity. No numeric
/// Wegent account, team, or task ID can be taken from the incoming payload.
pub struct ChatbotMessage {
    channel_id: i64,
    stream_message_id: String,
    request_id: Option<String>,
    data: Value,
    text: String,
    images: Vec<String>,
}

impl ChatbotMessage {
    pub fn decode(event: StreamEvent, expected_channel: i64) -> Result<Self> {
        ensure!(
            event.channel_id() == expected_channel && expected_channel > 0,
            "DingTalk chatbot callback arrived on the wrong channel"
        );
        ensure!(
            event.topic == CallbackTopic::ChatbotMessage,
            "DingTalk callback is not a chatbot message"
        );
        ensure!(event.data.is_object(), "Invalid DingTalk chatbot payload");
        let (text, images) = content(&event.data)?;
        Ok(Self {
            channel_id: expected_channel,
            stream_message_id: event.message_id,
            request_id: event.request_id,
            data: event.data,
            text,
            images,
        })
    }

    pub fn channel_id(&self) -> i64 {
        self.channel_id
    }

    pub fn stream_message_id(&self) -> &str {
        &self.stream_message_id
    }

    pub fn request_id(&self) -> Option<&str> {
        self.request_id.as_deref()
    }

    pub fn message_id(&self) -> Option<String> {
        let id = &self.data["msgId"];
        if !python_truthy(id) {
            return None;
        }
        normalized_id(id)
    }

    pub fn sender_id(&self) -> Option<&str> {
        non_empty_string(&self.data["senderId"])
    }

    pub fn sender_staff_id(&self) -> Option<&str> {
        non_empty_string(&self.data["senderStaffId"])
    }

    pub fn sender_corp_id(&self) -> Option<&str> {
        non_empty_string(&self.data["senderCorpId"])
    }

    pub fn sender_nick(&self) -> Option<&str> {
        self.data["senderNick"].as_str()
    }

    pub fn conversation_id(&self) -> Option<&str> {
        non_empty_string(&self.data["conversationId"])
    }

    pub fn conversation_title(&self) -> Option<&str> {
        self.data["conversationTitle"].as_str()
    }

    pub fn is_group(&self) -> bool {
        self.data["conversationType"] == "2"
    }

    pub fn is_mention(&self) -> bool {
        python_truthy(&self.data["isInAtList"])
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn image_download_codes(&self) -> &[String] {
        &self.images
    }

    /// Source fetches a direct file or a file quoted by a text message.
    pub fn file_content(&self) -> Option<&Value> {
        let text = &self.data["text"];
        let replied = &text["repliedMsg"];
        match self.data["msgtype"].as_str() {
            Some("file") => self.data.get("content"),
            Some("text") if python_truthy(&text["isReplyMsg"]) && replied["msgType"] == "file" => {
                replied.get("content")
            }
            _ => None,
        }
    }

    pub fn reply_to_message_id(&self) -> Option<String> {
        let text = &self.data["text"];
        let replied = &text["repliedMsg"];
        if !python_truthy(&text["isReplyMsg"]) && !replied.is_object() {
            return None;
        }
        [
            &self.data["originalProcessQueryKey"],
            &replied["processQueryKey"],
            &replied["msgId"],
            &self.data["originalMsgId"],
        ]
        .into_iter()
        .find_map(normalized_id)
    }

    /// Provider data for the authenticated IM reply and card-quote handlers.
    pub fn callback_data(&self) -> &Value {
        &self.data
    }

    fn eligible_for_legacy_text(&self) -> bool {
        !self.text.is_empty()
            && self.images.is_empty()
            && self.file_content().is_none()
            && matches!(self.data["msgtype"].as_str(), Some("text" | "richText"))
            && !is_im_command(&self.text)
    }
}

fn content(data: &Value) -> Result<(String, Vec<String>)> {
    match data["msgtype"].as_str() {
        Some("text") => {
            let text = data["text"]
                .as_object()
                .context("Missing DingTalk text payload")?;
            let content = match text.get("content") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(content)) => content.trim().to_owned(),
                _ => anyhow::bail!("Invalid DingTalk text payload"),
            };
            Ok((content, Vec::new()))
        }
        Some("picture") => Ok((
            String::new(),
            non_empty_string(&data["content"]["downloadCode"])
                .map(str::to_owned)
                .into_iter()
                .collect(),
        )),
        Some("richText") => {
            let mut text = Vec::new();
            let mut images = Vec::new();
            for part in data["content"]["richText"].as_array().into_iter().flatten() {
                if let Some(value) = part["text"].as_str() {
                    text.push(value);
                }
                if let Some(value) = non_empty_string(&part["downloadCode"]) {
                    images.push(value.to_owned());
                }
            }
            Ok((text.join(" ").trim().to_owned(), images))
        }
        _ => Ok((String::new(), Vec::new())),
    }
}

fn non_empty_string(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn normalized_id(value: &Value) -> Option<String> {
    match value {
        Value::String(value) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        Value::Number(value) if value.is_i64() || value.is_u64() => Some(value.to_string()),
        _ => None,
    }
}

pub fn is_im_command(text: &str) -> bool {
    parse_im_command(text).is_some()
}

/// Shared by legacy-chat routing and command execution. Preserve the original
/// argument, including spaces, and strip a bot mention only from the verb.
pub fn parse_im_command(content: &str) -> Option<(&'static str, &str)> {
    let content = content.trim().strip_prefix('/')?;
    let (word, arg) = content
        .split_once(char::is_whitespace)
        .unwrap_or((content, ""));
    let word = word.split('@').next()?.to_ascii_lowercase();
    let name = match word.as_str() {
        "devices" | "device" => "devices",
        "models" | "model" => "models",
        "use" => "use",
        "new" => "new",
        "status" => "status",
        "help" => "help",
        "agents" => "agents",
        "bind" => "bind",
        "mode" => "mode",
        "chat" => "chat",
        "standin" | "stand-in" | "助理" => "standin",
        "notify" | "通知" => "notify",
        "task" => "task",
        "switch" => "switch",
        "cancel" => "cancel",
        _ => return None,
    };
    Some((name, arg.trim()))
}
