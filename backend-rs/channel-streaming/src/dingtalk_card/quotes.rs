// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Route quoted cards exclusively through previously delivered carrier IDs.
use anyhow::Result;
use brz_redis::{Redis, RedisService};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_python_compat::json_compat::{python_json_value, python_truthy};

use super::TemplateCardConfig;
use crate::dingtalk_card_inbox::CardActionInbox;
use crate::dingtalk_chatbot::is_im_command;
use crate::dingtalk_gateway::CallbackTopic;
use crate::dingtalk_socket::StreamEvent;

fn address(data: &Value) -> Option<(&str, &str, &str)> {
    let text = &data["text"];
    let quoted = &text["repliedMsg"];
    let content = text["content"].as_str()?;
    let media = &data["content"];
    if data["msgtype"] != "text"
        || !python_truthy(&text["isReplyMsg"])
        || quoted["msgType"] != "interactiveCard"
        || is_im_command(content)
        || !python_truthy(&data["chatbotUserId"])
        || quoted["senderId"] != data["chatbotUserId"]
        || !matches!(data["conversationType"].as_str(), Some("1" | "2"))
        || (data["conversationType"] == "2" && !python_truthy(&data["isInAtList"]))
        || python_truthy(&media["downloadCode"])
        || python_truthy(&media["pictureDownloadCode"])
        || media["richText"].as_array().is_some_and(|parts| {
            parts
                .iter()
                .any(|part| matches!(part["type"].as_str(), Some("picture" | "file")))
        })
    {
        return None;
    }
    Some((
        data["conversationId"].as_str().filter(|v| !v.is_empty())?,
        data["originalProcessQueryKey"]
            .as_str()
            .filter(|v| !v.is_empty())?,
        content,
    ))
}

/// Convert an authenticated quote to the same callback shape used for card clicks.
/// The normal callback verifier still checks the staff identity and group.
pub async fn route_quote(
    redis: &RedisService,
    inbox: &CardActionInbox,
    event: &mut StreamEvent,
) -> Result<bool> {
    let data = &event.data;
    let Some((conversation, carrier, text)) = address(data) else {
        return Ok(false);
    };
    let packed = python_json_value(&json!([conversation, carrier]));
    let key = format!(
        "dingtalk:card_quote:{}:{:x}",
        inbox.channel_id(),
        Sha256::digest(packed.as_bytes())
    );
    let Some(raw): Option<brz_redis::RedisBytes> = redis.get(key).await? else {
        return Ok(false);
    };
    let Ok(track) = serde_json::from_slice::<String>(raw.as_ref()) else {
        return Ok(false);
    };
    let Some(binding) = inbox.load_binding(&track).await? else {
        return Ok(false);
    };
    if data.get("senderCorpId") != binding.incoming_data.get("senderCorpId") {
        return Ok(false);
    }
    let config = TemplateCardConfig::parse(Value::Object(binding.config))?;
    event.topic = CallbackTopic::CardAction;
    event.message_id = data["msgId"].as_str().unwrap_or_default().to_owned();
    event.data = json!({"type":"actionCallback","outTrackId":track,"corpId":data["senderCorpId"],
        "userId":data["senderStaffId"],"userIdType":1,"spaceType":"im","spaceId":conversation,
        "content":{"cardPrivateData":{"actionIds":[config.follow_up_action],"params":{(config.follow_up_text_key):text}}}});
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_addressed_bot_quotes_without_media_or_commands_are_rerouted() {
        let original = json!({"msgtype":"text","text":{"isReplyMsg":true,"content":"continue","repliedMsg":{"msgType":"interactiveCard","senderId":"bot"}},
            "chatbotUserId":"bot","conversationType":"2","isInAtList":true,"conversationId":"group","originalProcessQueryKey":"carrier"});
        assert_eq!(address(&original), Some(("group", "carrier", "continue")));
        for (path, value) in [
            ("/isInAtList", json!(false)),
            ("/chatbotUserId", json!("other")),
            ("/text/content", json!("/help")),
            ("/msgtype", json!("file")),
        ] {
            let mut data = original.clone();
            *data.pointer_mut(path).unwrap() = value;
            assert!(address(&data).is_none());
        }
    }
}
