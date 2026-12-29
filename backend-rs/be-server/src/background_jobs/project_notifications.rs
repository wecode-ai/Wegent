// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::background_jobs::robot::QueueContext;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::Value;
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;
use wegent_project_notifications::LocalEmit;

pub(crate) use wegent_project_notifications::{
    Pending, active_dingtalk_channel_config, create_on, dingtalk_access_token, dingtalk_api_base,
    dingtalk_credentials, direct_human_on, execution_on, send_text, target, telegram_message, uuid,
};

pub(crate) struct GatewayEmit;

#[async_trait::async_trait]
impl LocalEmit for GatewayEmit {
    async fn emit(&self, event: &str, room: &str, frame: &Value) {
        crate::socketio::runtime::deliver_local_emit("/wework-runtime", event, room, None, frame)
            .await;
    }
}

pub(crate) fn spawn_delivery(queue: &Arc<QueueContext>, pending: Pending) {
    let queue = queue.clone();
    tokio::spawn(async move {
        deliver(
            &queue.mysql,
            queue.redis.as_ref(),
            queue.recipient.as_deref(),
            pending,
        )
        .await;
    });
}

pub(crate) async fn deliver(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    pending: Pending,
) {
    wegent_project_notifications::deliver_with_issue_im_recipient(
        mysql,
        redis,
        &GatewayEmit,
        issue_im_recipient,
        pending,
    )
    .await;
}
