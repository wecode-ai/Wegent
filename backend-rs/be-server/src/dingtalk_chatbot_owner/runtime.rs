// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Private IM routing. An assistant and an ordinary chat retain separate
//! working conversations even when they share the same DingTalk recipient.

use anyhow::{Context, Result, ensure};
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_card_inbox::CardActionRecord;
use wegent_channel_streaming::dingtalk_chatbot::ResolvedChatbotMessage;
use wegent_device_identity::resolve_runtime_route_identity;
use wegent_runtime_work::{call_owned_runtime, private_session_key};

use super::{
    commands,
    conversation::{Conversation, cache_value, pending_question},
    media::Media,
};
use crate::AppState;

mod cards;
mod questions;
pub(crate) use questions::interpreted;
mod stand_in;

pub(super) enum Device {
    Local(String),
    Cloud,
    Reject(String),
}

pub(super) async fn device(
    state: &AppState,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
) -> Result<Option<Device>> {
    let user = message.user_id();
    let selected = commands::device_selection(&state.mysql, redis, user).await?;
    match selected["device_type"].as_str() {
        Some("cloud") => return Ok(Some(Device::Cloud)),
        Some("local") => {}
        _ => return Ok(None),
    }
    if selected["device_id"].as_str().is_none_or(str::is_empty) {
        return Ok(Some(Device::Reject(
            "❌ 设备选择无效，请使用 `/use <设备名>` 重新选择".into(),
        )));
    };
    let offline = || {
        Device::Reject(format!(
            "❌ 设备 **{}** 已离线\n\n请使用 `/devices` 查看在线设备或 `/use` 切换回对话模式",
            selected["device_name"].as_str().unwrap_or("None")
        ))
    };
    Ok(Some(
        match commands::online_route(&state.mysql, redis, user, &selected).await? {
            Some((id, _)) => Device::Local(id),
            None => offline(),
        },
    ))
}

struct Session<'a, M = &'a ResolvedChatbotMessage> {
    state: &'a AppState,
    redis: &'a RedisService,
    message: M,
    user: i64,
    key: String,
}

impl<'a> Session<'a> {
    fn new(
        state: &'a AppState,
        redis: &'a RedisService,
        message: &'a ResolvedChatbotMessage,
    ) -> Option<Self> {
        let key = Conversation::new(message).session_key()?;
        Some(Self {
            state,
            redis,
            message,
            user: message.user_id(),
            key,
        })
    }

    async fn assistant(&self) -> Result<bool> {
        let mode = cache_value(
            self.redis,
            &format!("channel:private_session_mode:{}:{}", self.user, self.key),
        )
        .await?;
        ensure!(
            mode.is_null() || mode == "chat" || mode == "stand_in",
            "Invalid stored private IM mode"
        );
        Ok(mode == "stand_in")
    }
}
impl<M: Sync> Session<'_, M> {
    async fn transcript(
        &self,
        address: &Value,
        identity_only: bool,
    ) -> Result<wegent_runtime_work::OwnedTranscript> {
        let state = wegent_runtime_work::RuntimeWorkState {
            compiler: None,
            devices: std::sync::Arc::new(self.state.devices_state()),
            issue_http: self.state.attachment_http.clone(),
            auth: self.state.auth.clone(),
            proxy: std::sync::Arc::new(crate::runtime_work::AccountProxy),
        };
        let device = address["deviceId"]
            .as_str()
            .context("Missing owner device")?;
        let task = address["taskId"]
            .as_str()
            .context("Missing local task id")?;
        wegent_runtime_work::owned_transcript(
            &state,
            self.user.try_into()?,
            device,
            task,
            identity_only,
        )
        .await
        .map_err(|_| anyhow::anyhow!("Runtime transcript unavailable"))
    }

    async fn rpc(&self, device: &str, method: &str, payload: Value, seconds: i64) -> Result<Value> {
        call_owned_runtime(
            &crate::runtime_work::request_services(self.state),
            self.user,
            device,
            method,
            payload,
            seconds,
            false,
            None,
        )
        .await
        .map_err(|_| anyhow::anyhow!("IM runtime request failed: {method}"))
    }
}
impl Session<'_> {
    fn source(&self) -> Value {
        let message = self.message.message();
        json!({
            "source":"im",
            "external_id":self.key,
            "channel_type":"dingtalk",
            "channel_id":message.channel_id(),
            "conversation_id":message.conversation_id(),
            "sender_id":message.sender_id(),
            "message_id":message.message_id()
        })
    }

    fn client_id(&self) -> String {
        let source = self.message.message();
        let id = source
            .message_id()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| source.stream_message_id().into());
        format!("im:dingtalk:{}:{}", source.channel_id(), id.trim())
    }
}

pub(super) async fn answer_quoted(
    state: &AppState,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
) -> Result<Option<String>> {
    let Some(quote) = message.message().reply_to_message_id() else {
        return Ok(None);
    };
    let Some(session) = Session::new(state, redis, message) else {
        return Ok(None);
    };
    questions::answer(&session, &quote).await
}

pub(super) async fn route(
    state: &AppState,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    media: &Media,
) -> Result<Option<String>> {
    let Some(session) = Session::new(state, redis, message) else {
        return Ok(None);
    };
    if !session.assistant().await?
        && !pending_question(
            &cache_value(
                redis,
                &format!("channel:runtime_questions:{}", session.user),
            )
            .await?,
            &session.key,
        )
    {
        return Ok(None);
    }
    Ok(Some(stand_in::send(&session, media, None).await))
}

pub(crate) async fn follow_up(
    state: &AppState,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    media: &Media,
    record: &CardActionRecord,
) -> Result<String> {
    ensure!(
        record.binding.channel_id == message.message().channel_id()
            && record.binding.user_id == message.user_id(),
        "DingTalk follow-up owner mismatch"
    );
    if let Some(session) = Session::new(state, redis, message) {
        if !session.assistant().await? {
            return Ok("Wework 任务私聊已改为助理模式，请先发送 /standin。".into());
        }
        commands::touch(redis, message).await?;
        return Ok(stand_in::send(&session, media, Some(record)).await);
    }
    cards::continue_group(state, redis, message, media, record).await
}

pub(crate) async fn uses_stand_in(
    state: &AppState,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
) -> Result<bool> {
    match Session::new(state, redis, message) {
        Some(session) => session.assistant().await,
        None => Ok(false),
    }
}
