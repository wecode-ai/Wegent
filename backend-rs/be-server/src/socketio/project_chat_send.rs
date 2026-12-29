// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ProjectAccess, SendRequest, ack_error, reply, require_scope};
use crate::background_jobs::project::{notifications, store};
#[cfg(test)]
use crate::board_snapshot::repository::BoardSnapshotRepository;
use crate::config::AuthConfig;
use crate::socketio::{
    issue_discussion::publish_comment_on,
    project_chat_mentions::{self, Mention},
    project_chat_messages::{self as messages, InsertMessage, uuid4},
};
#[cfg(test)]
use crate::state::AppState;
use crate::transaction_outcome::run_mysql_with_deadlock_retry_options;
use brz_mysql::{MysqlIsolationLevel, MysqlTransaction, MysqlTransactionOptions};
use brz_redis::RedisService;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use wegent_project_notifications::IssueImRecipientResolver;

/// `ProjectChatService.send`: dedupe, reply context, insert, refresh, view.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn send_message(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    user_id: i64,
    user_name: &str,
    request: &SendRequest,
    access: &ProjectAccess,
) -> Result<(Value, bool), Value> {
    if request.mentions.iter().any(|mention| !mention.is_user()) {
        require_scope(
            mysql,
            auth_config,
            attachment_http,
            user_id,
            &request.project_id,
            request.task_id.as_deref(),
            true,
        )
        .await
        .map_err(|failure| failure.ack())?;
    }
    // A retry must still return its durable receipt when the original reply
    // target or mentioned users have since disappeared.
    if (request.reply_to_message_id.is_some() || !request.mentions.is_empty())
        && let Some(receipt) = mysql
            .with_transaction(async |tx| {
                previous_receipt(tx, user_id, request, access, false).await
            })
            .await
            .map_err(send_error)?
    {
        return receipt.map(|view| (view, false));
    }
    project_chat_mentions::validate_agents(mysql, &request.project_id, &request.mentions).await?;
    let reply = reply::resolve(mysql, request).await?;
    let mut mentions = request.mentions.clone();
    let mut metadata = Map::new();
    reply.apply_stand_in(&mut mentions, &mut metadata);
    let (recipients, mut target) = project_chat_mentions::recipients(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        access,
        request.task_id.as_deref(),
        &mentions,
    )
    .await?;
    metadata.insert("mentions".into(), json!(mentions));
    if !mentions.is_empty() && mentions.iter().all(Mention::is_user) {
        metadata.insert("execution_dispatch".into(), json!("comment_only"));
    }
    if let Some(model) = &request.model {
        metadata.insert("model".into(), Value::String(model.clone()));
    }
    let message_id = uuid4();
    let message = InsertMessage {
        message_id: &message_id,
        client_message_id: &request.client_message_id,
        project_id: &request.project_id,
        task_id: request.task_id.as_deref().unwrap_or_default(),
        sender_type: "user",
        sender_id: &user_id.to_string(),
        sender_name: user_name,
        message_type: "text",
        content: &request.content,
        metadata: Value::Object(metadata),
        trigger_message_id: "",
        reply_to_message_id: reply.reply_to.as_deref().unwrap_or_default(),
        thread_root_message_id: reply.root.as_deref().unwrap_or_default(),
        agent_id: "",
        runtime_device_id: "",
        runtime_task_id: "",
        runtime_activity_key: "",
        status: "completed",
    };
    if let Some(reply_preview) = reply.preview.filter(|preview| !preview.is_empty()) {
        target["replyPreview"] = json!(reply_preview);
    }
    let external = matches!(access.project.task_provider().as_str(), "github" | "gitlab");
    let mut mentioned_users = BTreeSet::new();
    if request.task_id.is_some() {
        mentioned_users.extend(mentions.iter().filter_map(Mention::user_id));
    }
    // Provider Issues can lack a local row. Avoid locking a missing Issue's
    // index range while taking the same Issue -> users locks as assignments.
    let mut options = MysqlTransactionOptions::default();
    if external && request.task_id.is_some() {
        options = options.with_isolation_level(MysqlIsolationLevel::ReadCommitted);
    }
    let (saved, created, pending) =
        run_mysql_with_deadlock_retry_options(mysql, options, async |tx| {
            let item = match request.task_id.as_deref() {
                Some(id) if external => store::locked(tx, "task", id).await?,
                Some(id) => Some(
                    tx.fetch_one(
                        format!(
                            "SELECT {} FROM loop_items WHERE id=? AND cloud_project_id=?
                            AND resource_type='task' AND {} FOR UPDATE",
                            store::COLUMNS,
                            store::LIVE
                        ),
                        (id, request.project_id.as_str()),
                    )
                    .await?,
                ),
                None => None,
            };
            lock_participants(tx, user_id, &mentioned_users).await?;
            if let Some(receipt) = previous_receipt(tx, user_id, request, access, true).await? {
                return Ok(receipt.map(|saved| (saved, false, Vec::new())));
            }
            let mut target = target.clone();
            if !external
                && !recipients.is_empty()
                && let Some(item) = item.as_ref()
            {
                target["itemTitle"] = json!(item.title);
                if !item.status.is_empty() {
                    target["itemStatus"] = json!(item.status);
                }
                if !item.priority.is_empty() && item.priority != "none" {
                    target["itemPriority"] = json!(item.priority);
                }
            }
            let (row_id, pending) =
                publish_comment_on(tx, &message, user_id, item.as_ref(), &recipients, target)
                    .await?;
            if let Some(item_id) = request.task_id.as_deref() {
                for &recipient in &mentioned_users {
                    crate::stand_in_issue_events::enqueue_mention_on(
                        tx,
                        recipient,
                        &request.project_id,
                        item_id,
                        &message_id,
                    )
                    .await?;
                }
            }
            let (_, saved) = messages::message_receipt_on(tx, user_id, row_id).await?;
            Ok(Ok((saved, true, pending)))
        })
        .await
        .map_err(send_error)??;
    for notification in pending {
        notifications::deliver(mysql, redis, issue_im_recipient, notification).await;
    }
    Ok((saved, created))
}

// Client IDs are scoped to a sender across discussions. Serialize before the
// first snapshot read without gap-locking a missing receipt. Lock the bounded
// set of Issue recipients in the same order to avoid cycles on mutual mentions.
async fn lock_participants(
    tx: &mut impl MysqlTransaction,
    sender: i64,
    recipients: &BTreeSet<i64>,
) -> brz_mysql::MysqlResult<()> {
    use crate::sql_support::{StatementArg, placeholders};

    let mut ids = recipients.clone();
    ids.insert(sender);
    let sql = format!(
        "SELECT id FROM users WHERE id IN ({}) ORDER BY id FOR UPDATE",
        placeholders(ids.len())
    );
    let args = ids.into_iter().map(StatementArg::Int).collect::<Vec<_>>();
    let locked: Vec<i64> = tx.fetch_all(sql, args).await?;
    if locked.binary_search(&sender).is_err() {
        return Err(brz_mysql::MysqlError::RowNotFound);
    }
    Ok(())
}

fn send_error(error: brz_mysql::MysqlError) -> Value {
    tracing::error!(%error, "project chat mention transaction failed");
    ack_error("INVALID_MESSAGE", "database query failed")
}

async fn previous_receipt(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    request: &SendRequest,
    access: &ProjectAccess,
    writing: bool,
) -> brz_mysql::MysqlResult<Option<Result<Value, Value>>> {
    let existing = messages::client_message_on(tx, user_id, &request.client_message_id).await?;
    if (writing || existing.is_some())
        && access.role == "IssueManager"
        && !crate::loop_tasks::issue_invitation::permits_read_on(
            &mut &mut *tx,
            request.task_id.as_deref().unwrap_or_default(),
            user_id as i32,
        )
        .await?
    {
        return Ok(Some(Err(ack_error(
            "SCOPE_NOT_FOUND",
            "Project task not found",
        ))));
    }
    let Some(row) = existing else {
        return Ok(None);
    };
    if row.project_id != request.project_id
        || row.task_id != request.task_id.as_deref().unwrap_or_default()
    {
        return Ok(Some(Err(ack_error(
            "MESSAGE_CONFLICT",
            "client_message_id already belongs to another discussion",
        ))));
    }
    let (_, saved) = messages::receipt_for_row_on(tx, user_id, row).await?;
    Ok(Some(Ok(saved)))
}

#[cfg(test)]
pub(crate) async fn verify_concurrent_send(
    state: &AppState,
    writer: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let access = BoardSnapshotRepository::new(writer)
        .require_cloud_project_role(1001, 8)
        .await?
        .expect("direct developer");
    let mut request = SendRequest {
        client_message_id: "concurrent-comment".into(),
        project_id: "1001".into(),
        task_id: Some("root".into()),
        content: "One comment".into(),
        reply_to_message_id: None,
        model: None,
        mentions: vec![],
    };
    let send = || {
        send_message(
            &state.mysql,
            state.redis.as_ref(),
            &state.auth,
            &state.attachment_http,
            state.issue_im_recipient.as_deref(),
            8,
            "Member",
            &request,
            &access,
        )
    };
    let (first, second) = tokio::join!(send(), send());
    let (view, created) = first.expect("initial comment receipt");
    let (other, repeated) = second.expect("concurrent comment receipt");
    let count: i64 = writer
        .fetch_one(
            "SELECT COUNT(*) FROM project_chat_messages WHERE client_message_id=?",
            (request.client_message_id.as_str(),),
        )
        .await?;
    assert_eq!(count, 1, "one durable comment per client key");
    assert_ne!(created, repeated);
    assert_eq!(view["messageId"], other["messageId"]);
    assert_eq!(view["actorUserId"], "8");
    assert_eq!(other["actorUserId"], "8");
    request.reply_to_message_id = Some("removed-message".into());
    let (retry, created) = send_message(
        &state.mysql,
        state.redis.as_ref(),
        &state.auth,
        &state.attachment_http,
        state.issue_im_recipient.as_deref(),
        8,
        "Member",
        &request,
        &access,
    )
    .await
    .expect("saved receipt");
    assert!(!created);
    assert_eq!(retry["messageId"], view["messageId"]);
    request.task_id = None;
    let rejected = send_message(
        &state.mysql,
        state.redis.as_ref(),
        &state.auth,
        &state.attachment_http,
        state.issue_im_recipient.as_deref(),
        8,
        "Member",
        &request,
        &access,
    )
    .await
    .expect_err("different discussion");
    assert_eq!(rejected["error"]["code"], "MESSAGE_CONFLICT");
    verify_mention_notice(writer, &access, request).await
}

#[cfg(test)]
async fn verify_mention_notice(
    mysql: &brz_mysql::MysqlService,
    access: &ProjectAccess,
    mut request: SendRequest,
) -> anyhow::Result<()> {
    mysql
        .execute(
            "UPDATE loop_items SET title='Review draft',priority='high' WHERE id='root'",
            (),
        )
        .await?;
    mysql.execute(
        "UPDATE users SET preferences=? WHERE id=7",
        (json!({"wework_notification_preferences":{"collaboration":{"im":false,"system":false}}}).to_string(),)
    ).await?;
    let app = crate::app_test_support::app(mysql.clone());
    request.task_id = Some("root".into());
    request.client_message_id = "mention-comment".into();
    request.reply_to_message_id = None;
    request.mentions = vec![
        Mention::user(7, "Owner".into()),
        Mention::user(8, "Member".into()),
    ];
    let (_, created) = send_message(
        &app.mysql,
        app.redis.as_ref(),
        &app.auth,
        &app.attachment_http,
        app.issue_im_recipient.as_deref(),
        8,
        "Member",
        &request,
        access,
    )
    .await
    .expect("authorized mention");
    assert!(created);
    let notices: Vec<(i64, brz_mysql::Json<Value>)> = mysql.fetch_all(
        "SELECT user_id,payload FROM wework_notifications WHERE kind='mention' AND actor_user_id=8",
        (),
    ).await?;
    assert_eq!(notices.len(), 1);
    let (recipient, brz_mysql::Json(target)) = &notices[0];
    assert_eq!(*recipient, 7);
    assert_eq!(target["itemId"], "root");
    assert_eq!(target["itemTitle"], "Review draft");
    assert_eq!(target["itemPriority"], "high");
    assert_eq!(target["itemStatus"], "pending");
    Ok(())
}
