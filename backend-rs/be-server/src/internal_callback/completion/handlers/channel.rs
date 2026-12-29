// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/services/channels/callback.py:805 handle_channel_task_completed`.
//!
//! Both executor callbacks and remote device callbacks finish here, once
//! the terminal subtask is committed. Local runtime turns use their own keys.
use brz_mysql::Mysql;
use brz_redis::{Redis, RedisBytes};

use crate::internal_callback::completion::Completion;
use crate::internal_callback::completion::TaskCompletedEvent;
use crate::internal_callback::{channel, dingtalk_card};

/// `handle_channel_task_completed`.
pub(crate) async fn handle_channel_task_completed<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    event: &TaskCompletedEvent<'_>,
) {
    if let Some(hooks) = ctx.hooks {
        let mysql = &hooks.mutations.views.mysql;
        let delivery = channel::RuntimeChannelDelivery {
            redis: ctx.redis,
            telegram: &dingtalk_card::ChannelCredentials(mysql),
            card: &dingtalk_card::from_process(mysql),
            source_message_id: None,
        };
        channel::handle_task_completed(
            ctx.redis,
            &delivery,
            &event.task_id.to_string(),
            event.subtask_id,
            event.status,
            event.result,
            event.error,
        )
        .await;
        return;
    }
    // Storage-only completions have no application credentials for IM.
    for prefix in channel::channel_key_prefixes() {
        let key = format!("{prefix}{}", event.task_id);
        match ctx.redis.get::<_, RedisBytes>(&key).await {
            Ok(Some(_)) => {
                tracing::debug!(channel_key = %key, "channel callback registered");
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%error, channel_key = %key, "channel callback probe failed");
            }
        }
    }
}
