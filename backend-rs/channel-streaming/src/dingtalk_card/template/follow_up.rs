// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authorize and durably enqueue a DingTalk Stream card follow-up before ACK.

use serde_json::Value;
use tokio_tungstenite::tungstenite::http::Uri;
use wegent_python_compat::json_compat::python_strip;

use super::TemplateCardConfig;
use crate::dingtalk_card_identity::verify_card_actor;
use crate::dingtalk_card_inbox::{
    CardActionInbox, CardActionRecord, CardActionState, CardBinding, CardTaskId,
};
use crate::dingtalk_gateway::CallbackTopic;
use crate::dingtalk_provider::CallbackOutcome;
use crate::dingtalk_socket::{CallbackResponse, StreamEvent};

/// Accept a card event on the authenticated channel. The loaded inbox binding
/// supplies the task address and the field keys that the issued card uses.
pub async fn accept_card_follow_up(
    inbox: &CardActionInbox,
    current: Option<&TemplateCardConfig>,
    event: StreamEvent,
) -> CallbackOutcome {
    match accept(inbox, current, &event).await {
        Ok(true) => CallbackOutcome::CardEnqueued(event.message_id),
        Ok(false) => acknowledge(200, "{}"),
        Err(Rejection::Invalid(reason)) => acknowledge(400, &reason),
        Err(Rejection::Unavailable) => acknowledge(500, "追问暂时无法提交，请稍后重试"),
    }
}

fn acknowledge(code: u16, message: &str) -> CallbackOutcome {
    CallbackOutcome::Acknowledge(CallbackResponse {
        code,
        response: message.to_owned(),
    })
}

#[derive(Debug)]
enum Rejection {
    Invalid(String),
    Unavailable,
}

impl From<&str> for Rejection {
    fn from(reason: &str) -> Self {
        Self::Invalid(reason.to_owned())
    }
}

async fn accept(
    inbox: &CardActionInbox,
    current: Option<&TemplateCardConfig>,
    event: &StreamEvent,
) -> Result<bool, Rejection> {
    if event.channel_id() != inbox.channel_id() || event.topic != CallbackTopic::CardAction {
        return Err("不支持的卡片事件".into());
    }
    let track_id = event.data["outTrackId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.chars().count() <= 256)
        .ok_or("无效的卡片 ID")?;
    if !current.is_some_and(|config| config.follow_up_enabled) {
        return Err("该机器人未启用聊天卡片".into());
    }
    let binding = inbox
        .load_binding(track_id)
        .await
        .map_err(|_| Rejection::Unavailable)?
        .ok_or("卡片对话已过期，请重新 @机器人")?;
    let record = parse(inbox.channel_id(), binding, track_id, event)?;
    inbox
        .enqueue(&record)
        .await
        .map_err(|_| Rejection::Unavailable)
}

fn parse(
    channel_id: i64,
    binding: CardBinding,
    track_id: &str,
    event: &StreamEvent,
) -> Result<CardActionRecord, Rejection> {
    let actor = verify_card_actor(channel_id, &binding, &event.data)
        .map_err(|reason| Rejection::Invalid(reason.to_string()))?;
    let config = TemplateCardConfig::parse(Value::Object(binding.config.clone()))
        .map_err(|_| "无效的卡片配置")?;
    if !config.follow_up_enabled {
        return Err("此卡片未启用追问".into());
    }
    let content = &event.data["content"];
    let decoded;
    let content = if let Some(encoded) = content.as_str() {
        decoded = serde_json::from_str(encoded).map_err(|_| "无效的卡片事件")?;
        &decoded
    } else {
        content
    };
    let private = content["cardPrivateData"]
        .as_object()
        .ok_or("无效的卡片事件")?;
    if !private
        .get("actionIds")
        .and_then(Value::as_array)
        .is_some_and(|actions| {
            actions
                .iter()
                .any(|action| action.as_str() == Some(&config.follow_up_action))
        })
    {
        return Err("未知的追问动作".into());
    }
    let params = private
        .get("params")
        .and_then(Value::as_object)
        .ok_or("无效的追问参数")?;
    let text = params
        .get(&config.follow_up_text_key)
        .map_or(Some(""), Value::as_str)
        .ok_or("追问内容必须是文本")?;
    let image_urls = parse_images(params.get(&config.follow_up_images_key))?;
    let runtime = binding
        .runtime_task
        .as_ref()
        .is_some_and(|task| !task.is_empty());
    if !runtime && !matches!(binding.task_id, CardTaskId::Legacy(id) if id > 0) {
        return Err("原卡片任务地址无效。".into());
    }
    let trimmed = python_strip(text);
    if trimmed.is_empty() && image_urls.is_empty() {
        return Err("请输入追问内容或上传图片".into());
    }
    if text.chars().count() > 20_000 {
        return Err("追问内容不能超过 20000 字".into());
    }
    if !binding.ready {
        return Err("回答仍在生成，请完成后再追问".into());
    }
    if event.message_id.is_empty() {
        return Err("卡片事件缺少消息 ID".into());
    }
    let actor_staff_id = Some(actor.staff_id().to_owned());
    Ok(CardActionRecord {
        binding,
        track_id: track_id.to_owned(),
        event_id: event.message_id.clone(),
        text: trimmed,
        image_urls,
        actor_staff_id,
        state: CardActionState::Pending,
    })
}

fn parse_images(value: Option<&Value>) -> Result<Vec<String>, Rejection> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .filter(|items| items.len() <= 9)
        .ok_or("追问图片必须是数组，最多 9 张")?;
    let mut images = Vec::new();
    for item in items {
        let url = item
            .as_str()
            .filter(|url| url.chars().count() <= 4096)
            .ok_or("无效的追问图片地址")?;
        let uri: Uri = url.parse().map_err(|_| "无效的追问图片地址")?;
        let path = match uri.authority().map(|authority| authority.as_str()) {
            Some("static.dingtalk.com") => "/media/",
            Some("down.dingtalk.com") => "/ddmedia/",
            _ => "",
        };
        if path.is_empty()
            || !uri
                .scheme_str()
                .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https"))
            || !uri.path().starts_with(path)
            || url.contains('#')
        {
            return Err("追问图片必须来自钉钉图片上传组件".into());
        }
        if !images.iter().any(|image| image == url) {
            images.push(url.to_owned());
        }
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn binding() -> CardBinding {
        serde_json::from_value(json!({
            "channel_id": 12, "user_id": 13, "task_id": 14, "subtask_id": 15,
            "incoming_data": {
                "senderStaffId": "original", "senderCorpId": "company",
                "conversationType": "2", "conversationId": "group"
            },
            "config": {"template_id": "test", "follow_up_text_key": "answer"},
            "runtime_task": null, "ready": true
        }))
        .unwrap()
    }

    fn data() -> Value {
        json!({
            "type": "actionCallback", "corpId": "company", "userId": "collaborator",
            "userIdType": 1, "spaceType": "im", "spaceId": "group", "task_id": 99,
            "content": {"cardPrivateData": {
                "actionIds": ["follow_up"], "params": {"answer": "  continue  "}
            }}
        })
    }

    fn event(data: Value) -> StreamEvent {
        StreamEvent::for_test(12, CallbackTopic::CardAction, data)
    }

    #[test]
    fn follow_up_uses_the_trusted_task_and_decodes_string_content() {
        let mut callback = data();
        callback["content"] = Value::String(callback["content"].to_string());
        let record = parse(12, binding(), "track", &event(callback)).unwrap();
        assert!(matches!(
            record.binding.task_id,
            crate::dingtalk_card_inbox::CardTaskId::Legacy(14)
        ));
        assert_eq!(record.actor_staff_id.as_deref(), Some("collaborator"));
        assert_eq!(record.text, "continue");
        assert!(record.state == CardActionState::Pending);
    }

    #[test]
    fn follow_up_rejects_unready_cross_group_and_external_images() {
        let mut unready = binding();
        unready.ready = false;
        assert!(parse(12, unready, "track", &event(data())).is_err());
        let mut callback = data();
        callback["spaceId"] = json!("another-group");
        assert!(parse(12, binding(), "track", &event(callback)).is_err());
        let mut callback = data();
        callback["content"]["cardPrivateData"]["params"]["followUpImages"] =
            json!(["https://static.dingtalk.com@other.test/media/image"]);
        assert!(parse(12, binding(), "track", &event(callback)).is_err());

        let media = "https://down.dingtalk.com/ddmedia/image";
        let mut callback = data();
        callback["content"]["cardPrivateData"]["params"]["followUpImages"] = json!([media]);
        let accepted = parse(12, binding(), "track", &event(callback)).unwrap();
        assert_eq!(accepted.image_urls, [media]);

        let mut runtime = binding();
        runtime.task_id = CardTaskId::Runtime("runtime-task".into());
        assert!(parse(12, runtime, "track", &event(data())).is_err());

        assert_eq!(parse_images(Some(&json!([media, media]))).unwrap(), [media]);
    }
}
