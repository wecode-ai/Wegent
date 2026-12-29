// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Immediate text replies over the authenticated chatbot session.
use super::ChatbotOutcome;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::ChatbotMessage;
mod binding;
pub(super) use binding::{bind, fence_unbound_delivery};

pub(super) struct Reply {
    webhook: Option<String>,
    staff_id: Option<String>,
}

fn trusted_webhook(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|url| {
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && matches!(
                url.host_str(),
                Some("oapi.dingtalk.com" | "api.dingtalk.com")
            )
            && url.path().starts_with("/robot/")
    })
}

impl Reply {
    pub(super) fn from_message(message: &ChatbotMessage) -> Self {
        Self {
            webhook: message.callback_data()["sessionWebhook"]
                .as_str()
                .map(str::to_owned),
            staff_id: message.sender_staff_id().map(str::to_owned),
        }
    }

    pub(super) async fn send(
        &self,
        attachment_http: &brz_http::Client,
        text: &str,
    ) -> Result<ChatbotOutcome> {
        if !text.is_empty() {
            let url = self
                .webhook
                .as_deref()
                .filter(|url| trusted_webhook(url))
                .context("No valid DingTalk session webhook")?;
            let response=attachment_http.post(url)?.json(&json!({"msgtype":"text","text":{"content":text},"at":{"atUserIds":[self.staff_id]}})).send().await?;
            ensure!(response.status().is_success(), "DingTalk reply rejected");
            let result: Value = response.json().await?;
            ensure!(result["errcode"] == 0, "DingTalk reply failed");
        }
        Ok(ChatbotOutcome::Handled)
    }
}

#[test]
fn reply_only_uses_the_provider_session_endpoint() {
    assert!(trusted_webhook(
        "https://oapi.dingtalk.com/robot/sendBySession?session=test"
    ));
    for url in [
        "http://oapi.dingtalk.com/robot/sendBySession",
        "https://oapi.dingtalk.com@example.org/robot/sendBySession",
        "https://oapi.dingtalk.com/not-robot",
    ] {
        assert!(!trusted_webhook(url));
    }
}
