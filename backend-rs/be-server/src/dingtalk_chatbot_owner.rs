// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist ordinary DingTalk chat turns and hand them to their IM delivery owner.

use std::time::Duration;

use anyhow::Result;
use brz_mysql::{MysqlService, MysqlTransactionService};
use brz_redis::RedisService;
use wegent_channel_streaming::dingtalk_chatbot::{
    ChatbotMessage, ChatbotUserMapper, ResolvedChatbotMessage, resolve_account,
};
use wegent_channel_streaming::dingtalk_socket::StreamEvent;

use crate::RuntimeResources;
use crate::dingtalk_chatbot_task::{LegacyDingTalkSelection, LegacyDingTalkTurn};
use crate::responses::create::session::{self, ChatSessionSetup};
use crate::task_source_group::get_or_create_task_source_group_on;
use crate::transaction_outcome::{self, Completion};

mod commands;
mod conversation;
pub(crate) mod media;
mod notifications;
pub(crate) mod runtime;
mod selection;

use conversation::{Conversation, RecoveryLease};
use selection::Selection;

/// Delivery owns the durable work for a committed turn, including reply
/// registration before dispatch. Record the dispatch intent atomically with the
/// task and subtasks so a process exit between commit and wake is recoverable.
pub trait LegacyDingTalkDelivery: Sync {
    fn validate_selection(
        &self,
        team_owner_id: i64,
        bot_ids: &[i64],
    ) -> impl Future<Output = Result<bool>> + Send;

    fn stage_on(
        &self,
        tx: &mut MysqlTransactionService,
        turn: &DingTalkDispatch<'_>,
    ) -> impl Future<Output = Result<Option<i64>>> + Send;
}

/// Stable turn IDs and the authenticated reply address for one submission.
pub struct DingTalkDispatch<'a> {
    pub message: &'a ResolvedChatbotMessage,
    pub setup: &'a ChatSessionSetup,
    pub team_id: i64,
    pub task_mode: bool,
    pub image_turn: bool,
    pub attachment_ids: &'a [i64],
    pub device_id: Option<&'a str>,
    pub bot_ids: &'a [i64],
    pub model_id: Option<&'a str>,
    pub conversation_expired: bool,
}

pub enum ChatbotOutcome {
    Handled,
    RetryBinding,
    Submitted { delivery_id: i64 },
}

/// Own the ordinary text branch with the deployment's real mapper and durable
/// delivery implementation. The same primary services are used for recovery.
pub struct DingTalkChatbotOwner<'a, M, D> {
    pub state: &'a RuntimeResources,
    pub decision_http: &'a brz_http::Client,
    pub onboarding: &'a wegent_onboarding::OnboardingResources,
    /// Primary-only reader for current account and Messager authority.
    pub primary_mysql: &'a MysqlService,
    pub redis: &'a RedisService,
    pub mapper: &'a M,
    pub delivery: &'a D,
    pub conversation_timeout: Duration,
}

impl<M: ChatbotUserMapper, D: LegacyDingTalkDelivery> DingTalkChatbotOwner<'_, M, D> {
    pub fn handle(
        &self,
        channel_id: i64,
        event: StreamEvent,
    ) -> impl Future<Output = Result<ChatbotOutcome>> + Send {
        self.handle_legacy_chat(channel_id, event)
    }

    async fn handle_legacy_chat(
        &self,
        channel_id: i64,
        event: StreamEvent,
    ) -> Result<ChatbotOutcome> {
        let message = ChatbotMessage::decode(event, channel_id)?;
        let address = notifications::Reply::from_message(&message);
        let Some(message) = resolve_account(self.primary_mysql, self.mapper, message, true).await?
        else {
            return address
                .send(
                    &self.state.attachment_http,
                    "用户未注册，请先登录 Wegent 系统",
                )
                .await;
        };
        if message.created() {
            wegent_onboarding::new_user_resources::apply(self.onboarding, message.user_id()).await;
        }
        if let Err(error) = notifications::bind(self.primary_mysql, self.redis, &message).await {
            tracing::warn!(channel_id, %error, "DingTalk notification binding update failed");
            return Ok(ChatbotOutcome::RetryBinding);
        }
        let result = self.dispatch_chat(&message, &address).await;
        if result.is_err() {
            notifications::fence_unbound_delivery(self.redis, &message).await;
        }
        result
    }

    async fn dispatch_chat(
        &self,
        message: &ResolvedChatbotMessage,
        address: &notifications::Reply,
    ) -> Result<ChatbotOutcome> {
        let media =
            media::Media::download(self.decision_http, self.primary_mysql, message.message()).await;
        if media.prompt().is_empty() {
            return address
                .send(&self.state.attachment_http, "消息内容为空，请重新发送")
                .await;
        }
        if !message.message().is_group() {
            commands::touch(self.redis, message).await?;
            if let Some(reply) = runtime::answer_quoted(self.state, self.redis, message).await? {
                return address.send(&self.state.attachment_http, &reply).await;
            }
        }
        if let Some(reply) =
            commands::handle(self.state, self.primary_mysql, self.redis, message).await?
        {
            return address.send(&self.state.attachment_http, &reply).await;
        }
        if !message.message().is_group()
            && let Some(reply) = runtime::route(self.state, self.redis, message, &media).await?
        {
            return address.send(&self.state.attachment_http, &reply).await;
        }
        let device = runtime::device(&self.state.requests.mysql, self.redis, message).await?;
        let device_id = match &device {
            Some(runtime::Device::Reject(reason)) => {
                return address.send(&self.state.attachment_http, reason).await;
            }
            Some(runtime::Device::Local(id)) => Some(id.as_str()),
            _ => None,
        };
        let Some(turn) = LegacyDingTalkTurn::from_message(message, media.prompt()) else {
            return address
                .send(&self.state.attachment_http, "消息内容为空，请重新发送")
                .await;
        };
        let conversation = Conversation::new(message);
        let selection = selection::resolve(
            self.state,
            self.primary_mysql,
            self.redis,
            message,
            device_id,
            device.is_some(),
        )
        .await?;
        if let Some(warning) = selection.cloud_model_warning.as_deref() {
            return address.send(&self.state.attachment_http, warning).await;
        }
        if !self
            .delivery
            .validate_selection(selection.team.user_id, &selection.bot_ids)
            .await?
        {
            tracing::warn!(
                team_id = selection.team.id,
                "DingTalk Shell unavailable or unsupported"
            );
            return address
                .send(
                    &self.state.attachment_http,
                    "当前智能体的 Shell 配置不可用，请联系管理员检查配置。",
                )
                .await;
        }
        let now = chrono::Local::now().naive_local();
        let snapshot = conversation.snapshot(self.redis).await?;
        let ids = media
            .persist(
                &self.state.requests.mysql,
                &self.state.attachment_upload,
                message.user_id(),
                0,
            )
            .await;
        let options = TurnOptions {
            snapshot: &snapshot,
            now,
            image_turn: media.is_image_turn(),
            task_mode: device.is_some(),
            device_id,
            attachment_ids: &ids,
        };
        let mut recovery = None;
        let result = self
            .persist(
                message,
                &turn,
                &conversation,
                &selection,
                options,
                &mut recovery,
            )
            .await;
        if let Ok(Some((task_id, _, _))) = result
            && let Err(error) = conversation
                .remember(self.redis, task_id, now, &snapshot, recovery.as_ref())
                .await
        {
            tracing::warn!(task_id, %error, "DingTalk conversation address update failed");
        }
        if let Some(lease) = recovery {
            lease.release().await;
        }
        if !matches!(result, Ok(Some(_))) {
            media::discard(
                &self.state.requests.mysql,
                &self.state.attachment_upload,
                message.user_id(),
                &ids,
            )
            .await;
        }
        let Some((task_id, expired, delivery_id)) = result? else {
            return Ok(ChatbotOutcome::Handled);
        };
        if expired
            && address
                .send(
                    &self.state.attachment_http,
                    &selection::expired_notice(self.conversation_timeout),
                )
                .await
                .is_err()
        {
            tracing::warn!(task_id, "DingTalk conversation expiration notice failed");
        }
        tracing::debug!(task_id, expired, "DingTalk legacy chat committed");
        Ok(ChatbotOutcome::Submitted { delivery_id })
    }

    async fn persist(
        &self,
        message: &ResolvedChatbotMessage,
        turn: &LegacyDingTalkTurn<'_>,
        conversation: &Conversation<'_>,
        selection: &Selection,
        options: TurnOptions<'_>,
        recovery: &mut Option<RecoveryLease>,
    ) -> Result<Option<(i64, bool, i64)>> {
        let now = options.now;
        let timestamp = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
        let candidate = options.snapshot.candidate;
        transaction_outcome::run(
            &self.state.requests.mysql,
            async |tx| {
                let mut resumed = conversation::resume(
                    self.state.requests.task_store.as_ref(),
                    tx,
                    candidate,
                    message.user_id(),
                    self.conversation_timeout,
                    now,
                    &timestamp,
                )
                .await?;
                if let Some(old_task_id) = resumed.stale_mapping {
                    let lease = conversation
                        .claim_recovery(self.redis, options.snapshot)
                        .await?;
                    if let Some(replacement) = lease.committed_task(tx, conversation).await? {
                        resumed = conversation::resume(
                            self.state.requests.task_store.as_ref(),
                            tx,
                            conversation::Candidate::Cached(replacement),
                            message.user_id(),
                            self.conversation_timeout,
                            now,
                            &timestamp,
                        )
                        .await?;
                    }
                    *recovery = Some(lease);
                    tracing::info!(
                        channel_id = message.message().channel_id(),
                        task_id = old_task_id,
                        "Recovering unavailable DingTalk conversation task"
                    );
                }
                let creating = resumed.continuation.is_none();
                let project_id = if !creating {
                    0
                } else {
                    get_or_create_task_source_group_on(
                        tx,
                        Some(self.redis),
                        message.user_id(),
                        "frontend",
                        "dingtalk",
                    )
                    .await
                    .map_err(|error| anyhow::anyhow!("DingTalk source group failed: {error:?}"))?
                };
                let input = turn.session_input(LegacyDingTalkSelection {
                    model_type: selection.model_type.as_deref(),
                    task_mode: options.task_mode,
                    device_id: options.device_id,
                    team: &selection.team,
                    bot_ids: &selection.bot_ids,
                    model_id: selection.model_id.as_deref(),
                    continuation: resumed.continuation,
                    project_id,
                    timestamp: &timestamp,
                })?;
                let setup = session::setup_chat_session(
                    self.state.requests.task_store.as_ref(),
                    tx,
                    &input,
                )
                .await
                .map_err(|error| anyhow::anyhow!("DingTalk task preparation failed: {error:?}"))?;
                media::link(
                    &self.state.requests.task_store,
                    tx,
                    message.user_id(),
                    &setup,
                    options.attachment_ids,
                )
                .await?;
                let Some(delivery_id) = self
                    .delivery
                    .stage_on(
                        tx,
                        &DingTalkDispatch {
                            message,
                            task_mode: options.task_mode,
                            image_turn: options.image_turn,
                            attachment_ids: options.attachment_ids,
                            device_id: options.device_id,
                            setup: &setup,
                            team_id: selection.team.id,
                            bot_ids: &selection.bot_ids,
                            model_id: selection.model_id.as_deref(),
                            conversation_expired: resumed.expired,
                        },
                    )
                    .await?
                else {
                    // A concurrent delivery already committed. Discard this entire turn.
                    return Ok(Completion::Rollback(None));
                };
                if let Some(lease) = recovery.as_mut()
                    && creating
                {
                    lease.stage(delivery_id).await?;
                }
                Ok(Completion::Commit(Some((
                    setup.task_id,
                    resumed.expired,
                    delivery_id,
                ))))
            },
            || anyhow::anyhow!("DingTalk task transaction failed"),
        )
        .await
    }
}

struct TurnOptions<'a> {
    snapshot: &'a conversation::Snapshot,
    now: chrono::NaiveDateTime,
    image_turn: bool,
    task_mode: bool,
    device_id: Option<&'a str>,
    attachment_ids: &'a [i64],
}
