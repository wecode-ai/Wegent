// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Receipt submission and crash recovery for durable DingTalk group card turns.

use anyhow::{Context, Result, bail, ensure};
use brz_mysql::{MysqlError, MysqlService};
use serde_json::Value;
use wegent_capabilities::task_skills::kinds::KindCacheStore;
use wegent_channel_streaming::dingtalk_card::CardStream;
use wegent_channel_streaming::dingtalk_card_identity::{
    CardAccount, CardAccountDirectory, CardIdentityRejection, CardUserMapping,
    resolve_card_account, verify_stored_card_actor,
};
use wegent_channel_streaming::dingtalk_card_inbox::{
    CardActionInbox, CardActionRecord, CardActionState,
};
use wegent_channel_streaming::messager_config::enabled_dingtalk_channel_spec;
use wegent_python_compat::json_compat::python_truthy;
use wegent_task_store::task_store::TaskStore;

use crate::dingtalk_legacy_card_turn::{
    LegacyCardSubmission, LegacyCardTurn, persist_legacy_card_turn_on, recover_legacy_card_turn_on,
};

/// Database and directory handles supplied by the application's provider owner.
pub struct LegacyCardActionServices<'a, D> {
    /// Use the primary service for receipt configuration and transactions.
    pub mysql: &'a MysqlService,
    pub tasks: &'a dyn TaskStore,
    pub kinds: &'a KindCacheStore<'a, MysqlService>,
    pub state: &'a crate::RuntimeResources,
    pub redis: &'a brz_redis::RedisService,
    pub accounts: &'a D,
}

/// The default Source deployment has no enterprise user mapper registered.
/// An owner can supply an alternate directory through `LegacyCardActionServices`.
pub struct PrimaryCardAccounts<'a>(pub &'a MysqlService);

impl CardAccountDirectory for PrimaryCardAccounts<'_> {
    async fn by_id(&self, user_id: i64) -> Result<Option<CardAccount>> {
        let row = self
            .0
            .fetch_optional(
                "SELECT id FROM users WHERE id = ? AND is_active = true LIMIT 1",
                (user_id,),
            )
            .await?;
        Ok(row.map(active_account))
    }

    async fn by_email(&self, email: &str) -> Result<Option<CardAccount>> {
        let row = self
            .0
            .fetch_optional(
                "SELECT id FROM users WHERE email = ? AND is_active = true LIMIT 1",
                (email,),
            )
            .await?;
        Ok(row.map(active_account))
    }

    async fn by_name(&self, user_name: &str) -> Result<Option<CardAccount>> {
        let row = self
            .0
            .fetch_optional(
                "SELECT id FROM users WHERE user_name = ? AND is_active = true LIMIT 1",
                (user_name,),
            )
            .await?;
        Ok(row.map(active_account))
    }
}

fn active_account(user_id: i64) -> CardAccount {
    CardAccount {
        user_id,
        active: true,
    }
}

pub enum CardActionOutcome {
    Contended,
    Missing,
    DispatchReady(Box<DispatchReadyCardAction>),
    Terminal(Box<TerminalCardAction>),
}

/// The persisted assistant is still pending. The owner must prepare the real
/// execution and then claim that assistant before dispatching; the receipt
/// remains outstanding until the assistant is no longer pending.
pub struct DispatchReadyCardAction {
    pub turn: LegacyCardTurn,
    pub record: CardActionRecord,
    pub joined: bool,
}

/// Evidence that a receipt has no pending assistant work to dispatch.
pub struct TerminalCardAction(CardActionRecord);

impl TerminalCardAction {
    #[must_use]
    pub fn record(&self) -> &CardActionRecord {
        &self.0
    }
}

/// Prepare or recover one durable legacy group text-card turn under the
/// submission lease. It never claims an assistant or sends externally.
pub async fn prepare_legacy_card_action<D: CardAccountDirectory>(
    services: &LegacyCardActionServices<'_, D>,
    inbox: &CardActionInbox,
    channel_id: i64,
    event_id: &str,
) -> Result<CardActionOutcome> {
    ensure!(
        inbox.channel_id() == channel_id,
        "DingTalk card inbox channel mismatch"
    );
    let result = inbox
        .with_claim(event_id, async || {
            prepare_claimed(services, inbox, channel_id, event_id).await
        })
        .await?;
    Ok(result.unwrap_or(CardActionOutcome::Contended))
}

pub(crate) async fn prepare_claimed<D: CardAccountDirectory>(
    services: &LegacyCardActionServices<'_, D>,
    inbox: &CardActionInbox,
    channel_id: i64,
    event_id: &str,
) -> Result<CardActionOutcome> {
    let Some(stored) = inbox.load_for_worker(event_id).await? else {
        return Ok(CardActionOutcome::Missing);
    };
    let mut record = stored.record().clone();
    ensure!(
        record.binding.channel_id == channel_id,
        "DingTalk card action channel mismatch"
    );
    if matches!(
        record.state,
        CardActionState::Failed | CardActionState::Uncertain
    ) {
        return Ok(terminal(record));
    }
    let actor = verify_stored_card_actor(channel_id, &stored)?;
    let spec = enabled_dingtalk_channel_spec(services.mysql, channel_id).await?;
    if record.state == CardActionState::Pending && !spec.as_ref().is_some_and(follow_ups_enabled) {
        record.state = CardActionState::Failed;
        inbox.save(&record).await?;
        return Ok(terminal(record));
    }
    let spec = spec.context("DingTalk channel disabled while recovering its receipt")?;
    let account = match resolve_card_account(services.accounts, card_mapping(&spec), &actor).await {
        Ok(account) => account,
        Err(error) => {
            if record.state == CardActionState::Pending
                && matches!(error.downcast_ref::<CardIdentityRejection>(), Some(reason) if *reason != CardIdentityRejection::AccountNotFound)
            {
                record.state = CardActionState::Failed;
                inbox.save(&record).await?;
                return Ok(terminal(record));
            }
            return Err(error);
        }
    };
    use crate::dingtalk_chatbot_owner::{media, runtime};
    if !account.can_join_bound_group() {
        let message =
            wegent_channel_streaming::dingtalk_chatbot::ResolvedChatbotMessage::from_card(
                services.mysql,
                &account,
                &record,
            )
            .await?;
        if account.legacy_task_id().is_none()
            || runtime::uses_stand_in(services.state, services.redis, &message).await?
        {
            if record.state == CardActionState::Pending {
                let images = media::Media::card_images(&record.text, &record.image_urls).await;
                record.state = CardActionState::Running;
                inbox.save(&record).await?;
                let result = match images {
                    Ok(images) => {
                        runtime::follow_up(
                            services.state,
                            services.redis,
                            &message,
                            &images,
                            &record,
                        )
                        .await
                    }
                    Err(_) => Ok("卡片图片下载失败，请重新发送。".into()),
                };
                record.state = match result {
                    Ok(text) if text.is_empty() => CardActionState::Completed,
                    failure => {
                        let notice =
                            failure.unwrap_or_else(|_| "卡片追问失败，请稍后重试。".to_string());
                        let address = serde_json::json!({"conversationType":"1","senderStaffId":actor.staff_id()});
                        if let Err(error) =
                            crate::internal_callback::dingtalk_card::from_process(services.mysql)
                                .send_text(channel_id, &address, &notice)
                                .await
                        {
                            tracing::warn!(%error,channel_id,"DingTalk follow-up notice failed");
                        }
                        CardActionState::Failed
                    }
                };
            } else if record.state == CardActionState::Running {
                record.state = CardActionState::Uncertain;
            }
            inbox.save(&record).await?;
            return Ok(terminal(record));
        }
    }
    if record.state != CardActionState::Pending {
        let turn = services
            .mysql
            .with_transaction(async |tx| {
                recover_legacy_card_turn_on(tx, services.tasks, &account, &record)
                    .await
                    .map_err(transaction_error)
            })
            .await?;
        return finish_preparation(inbox, record, turn, false).await;
    }
    let Ok(media) = media::Media::card_images(&record.text, &record.image_urls).await else {
        record.state = CardActionState::Failed;
        inbox.save(&record).await?;
        return Ok(terminal(record));
    };
    let ids = media
        .persist(
            &services.state.requests.mysql,
            &services.state.attachment_upload,
            account.user_id(),
            0,
        )
        .await;
    if ids.len() != record.image_urls.len() {
        media::discard(
            &services.state.requests.mysql,
            &services.state.attachment_upload,
            account.user_id(),
            &ids,
        )
        .await;
        record.state = CardActionState::Failed;
        inbox.save(&record).await?;
        return Ok(terminal(record));
    }
    record.text = media.prompt().to_owned();
    record.state = CardActionState::Running;
    inbox.save(&record).await?;
    let result = services
        .mysql
        .with_transaction(async |tx| {
            let submission =
                persist_legacy_card_turn_on(tx, services.tasks, services.kinds, &account, &record)
                    .await
                    .map_err(transaction_error)?;
            if let LegacyCardSubmission::Inserted { turn, .. } = &submission
                && !ids.is_empty()
            {
                let invalid = wegent_execution_request::contexts::link_chat_attachments(
                    tx,
                    account.user_id(),
                    turn.user_subtask_id,
                    ids.clone(),
                    turn.task_id,
                    services.tasks.table_templates().subtasks,
                )
                .await?;
                if !invalid.is_empty() {
                    return Err(transaction_error(anyhow::anyhow!(
                        "Invalid card attachments"
                    )));
                }
            }
            Ok(submission)
        })
        .await;
    if !matches!(&result, Ok(LegacyCardSubmission::Inserted { .. })) {
        media::discard(
            &services.state.requests.mysql,
            &services.state.attachment_upload,
            account.user_id(),
            &ids,
        )
        .await;
    }
    let submitted = result?;
    let (turn, joined) = match submitted {
        LegacyCardSubmission::Inserted { turn, joined } => (turn, joined),
        LegacyCardSubmission::AlreadyStored(turn) => (turn, false),
    };
    finish_preparation(inbox, record, Some(turn), joined).await
}

async fn finish_preparation(
    inbox: &CardActionInbox,
    mut record: CardActionRecord,
    turn: Option<LegacyCardTurn>,
    joined: bool,
) -> Result<CardActionOutcome> {
    let next = if turn.is_some() || record.state == CardActionState::Completed {
        CardActionState::Completed
    } else {
        CardActionState::Uncertain
    };
    if record.state != next {
        record.state = next;
        inbox.save(&record).await?;
    }
    if let Some(turn) = turn.filter(|turn| turn.assistant_status == "PENDING") {
        return Ok(CardActionOutcome::DispatchReady(Box::new(
            DispatchReadyCardAction {
                turn,
                record,
                joined,
            },
        )));
    }
    Ok(terminal(record))
}

fn terminal(record: CardActionRecord) -> CardActionOutcome {
    CardActionOutcome::Terminal(Box::new(TerminalCardAction(record)))
}

/// Settle after the provider has handled the terminal card status. Repeated
/// finalization is safe, and a contended receipt remains available to retry.
pub async fn settle_terminal_card_action(
    inbox: &CardActionInbox,
    terminal: &TerminalCardAction,
) -> Result<bool> {
    let expected = terminal.record();
    ensure!(
        inbox.channel_id() == expected.binding.channel_id,
        "DingTalk card inbox channel mismatch"
    );
    let result = inbox
        .with_claim(&expected.event_id, async || {
            let Some(current) = inbox.load(&expected.event_id).await? else {
                return Ok(true);
            };
            if &current != expected {
                bail!("DingTalk card receipt changed before settlement");
            }
            inbox.settle(&current).await?;
            Ok(true)
        })
        .await?;
    Ok(result.unwrap_or(false))
}

fn follow_ups_enabled(spec: &Value) -> bool {
    let config = &spec["config"];
    let card = &config["chat_card"];
    config.get("use_ai_card").is_none_or(python_truthy)
        && card["template_id"].as_str().is_some_and(|id| {
            let id = id.trim();
            !id.is_empty() && id.chars().count() <= 128
        })
        && card
            .get("follow_up_enabled")
            .is_none_or(|enabled| enabled == &Value::Bool(true))
}

fn card_mapping(spec: &Value) -> CardUserMapping {
    let config = &spec["config"];
    match config.get("user_mapping_mode") {
        Some(Value::String(mode)) if mode == "email" => CardUserMapping::Email,
        None => CardUserMapping::default(),
        Some(Value::String(mode)) if mode == "select_user" => CardUserMapping::SelectUser {
            target_user_id: config["user_mapping_config"]["target_user_id"].as_i64(),
        },
        _ => CardUserMapping::StaffId,
    }
}

fn transaction_error(error: anyhow::Error) -> MysqlError {
    match error.downcast::<MysqlError>() {
        Ok(mysql) => mysql,
        Err(error) => MysqlError::InvalidQuery {
            reason: error.to_string(),
        },
    }
}

#[cfg(test)]
mod tests;
