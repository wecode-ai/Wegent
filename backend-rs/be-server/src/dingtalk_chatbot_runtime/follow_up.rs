// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Dispatch the native executor turn for a verified, durable DingTalk card receipt.

use anyhow::{Context, Result, ensure};
use brz_mysql::Json;
use wegent_capabilities::task_skills::kinds::KindCacheStore;
use wegent_channel_streaming::dingtalk_card::TemplateCardDelivery;
use wegent_channel_streaming::dingtalk_card_identity::{
    CardAccount, CardAccountDirectory, MappedStaff, VerifiedCardActor,
};
use wegent_channel_streaming::dingtalk_card_inbox::{
    CardActionInbox, CardActionRecord, CardActionState,
};

use crate::dingtalk_card_action::{
    CardActionOutcome, LegacyCardActionServices, PrimaryCardAccounts, prepare_claimed,
};
use crate::dingtalk_legacy_card_turn::LegacyCardTurn;

use super::{NativeDingTalkChat, StaffMapper, execution, store};

pub(super) async fn recover(
    runtime: &NativeDingTalkChat,
    channel_id: i64,
    inbox: &CardActionInbox,
    event_id: &str,
) -> Result<()> {
    ensure!(
        channel_id == runtime.channel_id && channel_id == inbox.channel_id(),
        "DingTalk card recovery channel mismatch"
    );
    let delivery_id = inbox
        .with_claim(event_id, async || {
            if store::awaiting_ack(&runtime.primary_mysql, channel_id, event_id).await? {
                return Ok(None);
            }
            let resolvers = runtime
                .state
                .runtime
                .requests
                .entity_resolvers
                .for_execution();
            let directory = runtime
                .state
                .runtime
                .requests
                .entity_resolvers
                .execution_directory(runtime.state.runtime.requests.erp.as_ref());
            let kinds = KindCacheStore::new(
                &runtime.primary_mysql,
                Some(&runtime.redis),
                directory,
                &resolvers,
            );
            let accounts = Accounts {
                primary: PrimaryCardAccounts(&runtime.primary_mysql),
                mapper: &runtime.mapper,
            };
            let services = LegacyCardActionServices {
                mysql: &runtime.primary_mysql,
                tasks: runtime.state.runtime.requests.task_store.as_ref(),
                kinds: &kinds,
                accounts: &accounts,
                state: &runtime.state.runtime,
                redis: &runtime.redis,
            };
            match prepare_claimed(&services, inbox, channel_id, event_id).await? {
                CardActionOutcome::DispatchReady(ready) => {
                    let id = stage(runtime, inbox, &ready.turn, &ready.record).await?;
                    return Ok(Some(id));
                }
                CardActionOutcome::Terminal(terminal) => {
                    let record = terminal.record();
                    let status = if record.state == CardActionState::Completed {
                        "sent"
                    } else {
                        "failed"
                    };
                    crate::internal_callback::dingtalk_card::from_process(&runtime.primary_mysql)
                        .update_follow_up_status(record, status)
                        .await?;
                    inbox.settle(record).await?;
                }
                CardActionOutcome::Contended | CardActionOutcome::Missing => {}
            }
            Ok(None)
        })
        .await?
        .flatten();
    if let Some(id) = delivery_id {
        runtime.recover_delivery(inbox, id).await?;
    }
    Ok(())
}

async fn stage(
    runtime: &NativeDingTalkChat,
    inbox: &CardActionInbox,
    turn: &LegacyCardTurn,
    record: &CardActionRecord,
) -> Result<i64> {
    let channel_id = record.binding.channel_id;
    let (client_id, _, _) = runtime.active_policy(channel_id).await?;
    let mut mysql = &runtime.primary_mysql;
    let assistant = runtime
        .state
        .runtime
        .requests
        .task_store
        .refresh_subtask_on(&mut mysql, turn.task_id, turn.assistant_subtask_id)
        .await?
        .context("Missing DingTalk follow-up assistant")?;
    let team_id = execution::column(&assistant, "team_id")?;
    let Json(bot_ids) = execution::column::<Json<Vec<i64>>>(&assistant, "bot_ids")?;
    let plan = store::Plan {
        channel_id,
        client_id,
        user_id: turn.sender_user_id,
        owner_user_id: Some(turn.owner_user_id),
        task_id: turn.task_id,
        assistant_id: turn.assistant_subtask_id,
        user_subtask_id: turn.user_subtask_id,
        team_id,
        bot_ids,
        task_mode: false,
        image_turn: !record.image_urls.is_empty(),
        attachment_ids: if record.image_urls.is_empty() {
            Vec::new()
        } else {
            runtime.primary_mysql.fetch_all("SELECT id FROM subtask_contexts WHERE subtask_id=? AND user_id=? AND context_type='attachment' AND status='ready' ORDER BY id",(turn.user_subtask_id,turn.sender_user_id)).await?.into_iter().map(|row:(i64,)|row.0).collect()
        },
        device_id: None,
        new_session: false,
        request_id: format!("dingtalk-{}-{}", turn.task_id, turn.assistant_subtask_id),
        card: TemplateCardDelivery::from_group_follow_up(record, turn.sender_user_id)?,
        card_event_id: Some(record.event_id.clone()),
    };
    store::stage_follow_up(&runtime.primary_mysql, inbox, &plan).await
}

struct Accounts<'a> {
    primary: PrimaryCardAccounts<'a>,
    mapper: &'a StaffMapper,
}

impl CardAccountDirectory for Accounts<'_> {
    async fn map_staff(&self, actor: &VerifiedCardActor<'_>) -> Result<Option<MappedStaff>> {
        self.mapper.lookup(actor.staff_id()).await
    }

    async fn by_id(&self, user_id: i64) -> Result<Option<CardAccount>> {
        self.primary.by_id(user_id).await
    }

    async fn by_email(&self, email: &str) -> Result<Option<CardAccount>> {
        self.primary.by_email(email).await
    }

    async fn by_name(&self, user_name: &str) -> Result<Option<CardAccount>> {
        self.primary.by_name(user_name).await
    }
}
