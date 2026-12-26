// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Native delivery for explicitly configured ordinary DingTalk executor chats.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use brz_mysql::{MysqlService, MysqlTransactionService};
use brz_redis::RedisService;
use wegent_channel_streaming::dingtalk_card::{
    CardCredentials, TemplateCardConfig, accept_card_follow_up,
};
use wegent_channel_streaming::dingtalk_card_identity::{MappedStaff, VerifiedCardActor};
use wegent_channel_streaming::dingtalk_card_inbox::{CardActionInbox, native_delivery_id};
use wegent_channel_streaming::dingtalk_chatbot::ChatbotUserMapper;
use wegent_channel_streaming::dingtalk_gateway::{CallbackTopic, StreamGateway};
use wegent_channel_streaming::dingtalk_provider::{
    CallbackOutcome, DingTalkProviders, ProviderOwner,
};
use wegent_channel_streaming::dingtalk_socket::{CallbackResponse, StreamEvent};
use wegent_channel_streaming::messager_config::{
    ConfiguredDingTalkChannel, active_dingtalk_channel_config, active_dingtalk_streams,
    dingtalk_credentials,
};

use crate::AppState;
use crate::config::RedisConfig;
use crate::dingtalk_chatbot_owner::{
    ChatbotOutcome, DingTalkChatbotOwner, DingTalkDispatch, LegacyDingTalkDelivery,
};

mod dedup;
mod execution;
mod follow_up;
mod lifecycle;
mod restart;
pub(crate) use lifecycle::ChannelStatus;
pub use lifecycle::RunningNativeDingTalkChat;
mod startup;
pub use startup::{DefaultStaffMapper, serve_with_dingtalk};
mod store;
#[cfg(test)]
mod tests;

/// The trusted directory lookup for authenticated card actors.
pub trait CardStaffMapper: Sync {
    fn map_card_staff(
        &self,
        actor: &VerifiedCardActor<'_>,
    ) -> impl Future<Output = Result<Option<MappedStaff>>> + Send;
}

/// Application-owned DingTalk handler and its committed delivery worker.
pub struct NativeDingTalkChat<M> {
    channel_id: i64,
    state: Arc<AppState>,
    primary_mysql: MysqlService,
    redis: RedisService,
    mapper: Arc<M>,
    executor_http: brz_http::Client,
    executor_url: String,
}

impl<M: ChatbotUserMapper + CardStaffMapper + Send + 'static> NativeDingTalkChat<M> {
    pub fn new(
        channel_id: i64,
        state: Arc<AppState>,
        primary_mysql: MysqlService,
        redis: RedisService,
        mapper: M,
        executor_http: brz_http::Client,
        executor_url: String,
    ) -> Self {
        Self {
            channel_id,
            state,
            primary_mysql,
            redis,
            mapper: Arc::new(mapper),
            executor_http,
            executor_url,
        }
    }

    /// Start the current system-owned DingTalk channels assigned to this
    /// application, using the active Messager settings for each.
    pub async fn start_enabled(
        state: Arc<AppState>,
        primary_mysql: MysqlService,
        redis_config: &RedisConfig,
        mapper: M,
        stream_http: brz_http::ClientBuilder,
        executor_http: brz_http::Client,
        executor_url: String,
    ) -> Result<RunningNativeDingTalkChat> {
        let redis = state
            .redis
            .clone()
            .context("DingTalk Stream requires Redis")?;
        lifecycle::Inventory {
            state,
            primary_mysql,
            redis_config: redis_config.clone(),
            redis,
            gateway: Arc::new(StreamGateway::new(stream_http)?),
            mapper: Arc::new(mapper),
            executor_http,
            executor_url,
        }
        .start()
        .await
    }

    /// Start the opted-in channel after assigning its Stream credentials
    /// exclusively to this native owner.
    pub async fn start(
        self: Arc<Self>,
        stream_http: brz_http::ClientBuilder,
    ) -> Result<RunningNativeDingTalkChat> {
        let config = active_dingtalk_channel_config(&self.primary_mysql, self.channel_id).await?;
        let (client_id, client_secret) =
            dingtalk_credentials(&config).context("Missing DingTalk credentials")?;
        let channel = ConfiguredDingTalkChannel {
            id: self.channel_id,
            credentials: CardCredentials {
                client_id: client_id.to_owned(),
                client_secret: client_secret.to_owned(),
            },
        };
        Ok(RunningNativeDingTalkChat::single(
            self.channel_id,
            self.start_configured(
                channel,
                &self.redis,
                Arc::new(StreamGateway::new(stream_http)?),
            ),
        ))
    }

    fn start_configured(
        self: &Arc<Self>,
        channel: ConfiguredDingTalkChannel,
        inbox_redis: &RedisService,
        gateway: Arc<StreamGateway>,
    ) -> DingTalkProviders {
        DingTalkProviders::start_on_gateway(vec![channel], inbox_redis, gateway, Arc::clone(self))
    }

    async fn active_policy(
        &self,
        channel_id: i64,
    ) -> Result<(String, Option<TemplateCardConfig>, bool)> {
        let config = active_dingtalk_channel_config(&self.primary_mysql, channel_id).await?;
        let template = template_policy(&config)?;
        let (client_id, _) =
            dingtalk_credentials(&config).context("Missing DingTalk credentials")?;
        Ok((
            client_id.to_owned(),
            template,
            config["use_ai_card"] == false,
        ))
    }

    async fn recover_delivery(&self, inbox: &CardActionInbox, id: i64) -> Result<()> {
        let remove = match store::indexed(&self.primary_mysql, inbox.channel_id(), id).await? {
            store::IndexedDelivery::Absent => true,
            store::IndexedDelivery::Uncertain => false,
            store::IndexedDelivery::Ready(mut delivery) => {
                self.advance(inbox, &mut delivery).await?
            }
        };
        if remove {
            inbox.remove_native_delivery(id).await?;
        }
        Ok(())
    }

    // Claim the failure before writing task state. If interrupted, recovery only
    // finishes settlement and cannot rebuild or dispatch this turn again.
    async fn finish_model_failure(
        &self,
        inbox: &CardActionInbox,
        intent: &mut store::Delivery,
    ) -> Result<bool> {
        use crate::internal_callback::{completion, tables};
        use wegent_execution_completion::collect::failure_details;
        use wegent_execution_preparation::resolution::MODEL_NOT_FOUND;

        // Keep the receipt until Redis owns the callback. Registration is
        // idempotent if interrupted before the phase CAS.
        if let Some(delivered) = intent.delivered() {
            delivered
                .register(&self.redis, intent.plan.task_id, intent.plan.assistant_id)
                .await?;
            if !intent
                .advance(&self.primary_mysql, store::Progress::ModelNotFound)
                .await?
            {
                return Ok(false);
            }
        }
        let plan = &intent.plan;
        let ctx = completion::Completion {
            app: Some(&self.state),
            mysql: &self.primary_mysql,
            redis: &self.redis,
            tables: tables(&self.state),
            executor_manager: &self.state.executor_manager,
        };
        let message = "Configured model is unavailable";
        let result = serde_json::Value::Object(failure_details(message, MODEL_NOT_FOUND));
        let committed = Box::pin(completion::settle_executor_failure(
            ctx.mysql,
            ctx.tables,
            Some(&ctx),
            plan.task_id,
            plan.assistant_id,
            (message, MODEL_NOT_FOUND),
            Some(result),
        ))
        .await?;
        if committed.is_none() {
            self.recover_model_failure_card(plan, message, MODEL_NOT_FOUND)
                .await?;
        }
        if let Some(event_id) = &plan.card_event_id
            && inbox
                .with_claim(event_id, async || {
                    if let Some(mut record) = inbox.load(event_id).await? {
                        record.state =
                            wegent_channel_streaming::dingtalk_card_inbox::CardActionState::Failed;
                        inbox.save(&record).await?;
                    }
                    Ok(())
                })
                .await?
                .is_none()
        {
            return Ok(false);
        }
        intent
            .advance(&self.primary_mysql, store::Progress::Failed)
            .await
    }

    // An earlier worker can commit FAILED and exit before event publication.
    // Never repeat the whole completion fan-out or publish for a cancelled turn.
    async fn recover_model_failure_card(
        &self,
        plan: &store::Plan,
        message: &str,
        code: &str,
    ) -> Result<()> {
        use crate::internal_callback::{completion, tables};

        let (_, subtasks) =
            completion::resolve_tables(Some(&self.state), tables(&self.state), plan.task_id)
                .await?;
        let saved: Option<(i64,)> = self.primary_mysql
            .route(crate::task_routing::ByTaskId(plan.task_id as u64))
            .fetch_optional(
                format!("SELECT id FROM {subtasks} WHERE id=? AND task_id=? AND status='FAILED' AND error_message=? AND result->>'$.error_type'=?"),
                (plan.assistant_id, plan.task_id, message, code),
            ).await?;
        if saved.is_some() {
            let transport =
                crate::internal_callback::dingtalk_card::from_process(&self.primary_mysql);
            plan.card
                .recover_failed_card(
                    &self.redis,
                    &transport,
                    plan.task_id,
                    plan.assistant_id,
                    message,
                )
                .await?;
        }
        Ok(())
    }

    async fn advance(&self, inbox: &CardActionInbox, intent: &mut store::Delivery) -> Result<bool> {
        if matches!(
            intent.phase(),
            store::Phase::RegisterRejectedCard | store::Phase::ModelNotFound
        ) {
            return self.finish_model_failure(inbox, intent).await;
        }
        let (client_id, _, text_only) = self.active_policy(intent.plan.channel_id).await?;
        anyhow::ensure!(
            client_id == intent.plan.client_id,
            "DingTalk app changed since acceptance"
        );
        let Some(request) =
            execution::build(&self.state, &self.primary_mysql, &intent.plan).await?
        else {
            let rejection = if intent.delivered().is_some() {
                store::Progress::RegisterRejectedCard
            } else {
                store::Progress::ModelNotFound
            };
            if !intent.advance(&self.primary_mysql, rejection).await? {
                return Ok(false);
            }
            tracing::warn!(
                channel_id = intent.plan.channel_id,
                task_id = intent.plan.task_id,
                subtask_id = intent.plan.assistant_id,
                reason = "model_not_found",
                "DingTalk delivery rejected before dispatch"
            );
            return self.finish_model_failure(inbox, intent).await;
        };
        if intent.phase() == store::Phase::Pending && text_only {
            intent
                .plan
                .card
                .register_text(
                    &self.redis,
                    &intent.plan.task_id.to_string(),
                    intent.plan.assistant_id,
                )
                .await?;
            if !intent
                .advance(&self.primary_mysql, store::Progress::Registered)
                .await?
            {
                return Ok(false);
            }
        } else if intent.phase() == store::Phase::Pending {
            if !intent
                .advance(&self.primary_mysql, store::Progress::OpeningCard)
                .await?
            {
                return Ok(false);
            }
            let card = crate::internal_callback::dingtalk_card::from_process(&self.primary_mysql);
            let delivery = card
                .deliver_prepared_card(&intent.plan.card, Some(&intent.plan.client_id))
                .await?;
            if !intent
                .advance(
                    &self.primary_mysql,
                    store::Progress::Delivered(Box::new(delivery)),
                )
                .await?
            {
                return Ok(false);
            }
        }
        if let Some(delivered) = intent.delivered() {
            delivered
                .register(&self.redis, intent.plan.task_id, intent.plan.assistant_id)
                .await?;
            execution::announce(&self.primary_mysql, &self.redis, &intent.plan, delivered).await;
            if !intent
                .advance(&self.primary_mysql, store::Progress::Registered)
                .await?
            {
                return Ok(false);
            }
        }
        if intent.phase() == store::Phase::Registered
            && intent
                .advance(&self.primary_mysql, store::Progress::SendingExecution)
                .await?
        {
            execution::submit(
                &self.state,
                &self.executor_http,
                &self.executor_url,
                request,
            )
            .await?;
            return intent
                .advance(&self.primary_mysql, store::Progress::Acknowledged)
                .await;
        }
        Ok(false)
    }
}

impl<M: ChatbotUserMapper + CardStaffMapper + Send + 'static> ProviderOwner
    for NativeDingTalkChat<M>
{
    async fn handle_callback(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        mut event: StreamEvent,
    ) -> CallbackOutcome {
        let response = if channel_id != self.channel_id || event.channel_id() != self.channel_id {
            CallbackResponse {
                code: 400,
                response: "DingTalk callback channel mismatch".into(),
            }
        } else if let Ok((client_id, template, _)) = self.active_policy(channel_id).await {
            let message_id = if event.topic == CallbackTopic::ChatbotMessage {
                event.data["msgId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            } else {
                None
            };
            return dedup::accept(&self.redis, message_id.as_deref(), async move {
                if event.topic == CallbackTopic::ChatbotMessage
                    && wegent_channel_streaming::dingtalk_card::route_quote(
                        &self.redis,
                        inbox,
                        &mut event,
                    )
                    .await
                    .is_err()
                {
                    return CallbackOutcome::Acknowledge(CallbackResponse {
                        code: 500,
                        response: "卡片引用暂时无法解析".into(),
                    });
                }
                if event.topic == CallbackTopic::CardAction {
                    return accept_card_follow_up(inbox, template.as_ref(), event).await;
                }
                let delivery = NativeDelivery {
                    runtime: self,
                    inbox,
                    client_id,
                    template,
                };
                let owner = DingTalkChatbotOwner {
                    state: &self.state,
                    primary_mysql: &self.primary_mysql,
                    redis: &self.redis,
                    mapper: self.mapper.as_ref(),
                    delivery: &delivery,
                    conversation_timeout: Duration::from_secs(
                        crate::config::optional_env_or_dotenv(
                            "IM_CHANNEL_CONVERSATION_TIMEOUT_MINUTES",
                        )
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(720)
                        .saturating_mul(60),
                    ),
                };
                let response = match owner.handle(channel_id, event).await {
                    Ok(ChatbotOutcome::Submitted { delivery_id }) => {
                        return CallbackOutcome::DeliveryEnqueued {
                            id: delivery_id,
                            response: CallbackResponse {
                                code: 200,
                                response: "OK".into(),
                            },
                        };
                    }
                    Ok(ChatbotOutcome::Handled) => CallbackResponse {
                        code: 200,
                        response: "OK".into(),
                    },
                    Ok(ChatbotOutcome::RetryBinding) => CallbackResponse {
                        code: 503,
                        response: "DingTalk subscription confirmation temporarily unavailable"
                            .into(),
                    },
                    Err(error) => {
                        tracing::error!(channel_id, %error, "DingTalk chat could not be accepted");
                        CallbackResponse {
                            code: 500,
                            response: "DingTalk chat could not be accepted".into(),
                        }
                    }
                };
                CallbackOutcome::Acknowledge(response)
            })
            .await;
        } else {
            CallbackResponse {
                code: 404,
                response: "DingTalk native executor chat is unavailable".into(),
            }
        };
        CallbackOutcome::Acknowledge(response)
    }

    async fn run_card_action(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        event_id: &str,
    ) -> Result<()> {
        anyhow::ensure!(
            channel_id == self.channel_id && channel_id == inbox.channel_id(),
            "DingTalk recovery channel mismatch"
        );
        if let Some(id) = native_delivery_id(event_id)? {
            self.recover_delivery(inbox, id).await
        } else {
            follow_up::recover(self, channel_id, inbox, event_id).await
        }
    }
}

struct NativeDelivery<'a, M> {
    runtime: &'a NativeDingTalkChat<M>,
    inbox: &'a CardActionInbox,
    client_id: String,
    template: Option<TemplateCardConfig>,
}

impl<M: ChatbotUserMapper + CardStaffMapper + Send + 'static> LegacyDingTalkDelivery
    for NativeDelivery<'_, M>
{
    async fn validate_selection(&self, team_owner_id: i64, bot_ids: &[i64]) -> Result<bool> {
        Ok(execution::executor_bot(
            &self.runtime.state,
            &self.runtime.primary_mysql,
            team_owner_id,
            bot_ids.first().copied(),
        )
        .await?
        .is_some())
    }

    async fn stage_on(
        &self,
        tx: &mut MysqlTransactionService,
        turn: &DingTalkDispatch<'_>,
    ) -> Result<Option<i64>> {
        store::stage(tx, self.inbox, turn, &self.client_id, self.template.clone()).await
    }
}

pub(crate) fn template_policy(value: &serde_json::Value) -> Result<Option<TemplateCardConfig>> {
    if value.get("use_ai_card") == Some(&serde_json::Value::Bool(false)) {
        return Ok(None);
    }
    let data = &value["chat_card"];
    if data.is_null() {
        return Ok(None);
    }
    let template = TemplateCardConfig::parse(data.clone())?;
    Ok(Some(template))
}
