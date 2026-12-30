// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::project_activity_comments as comments;
use brz_mysql::MysqlService;
use brz_redis::RedisService;

/// Keep the message and operation receipt in the caller's transaction.
/// Push only after both have committed.
pub(crate) struct BoardComment {
    view: Value,
    notifications: Vec<crate::issue_notification::Notification>,
    recipients: Option<comments::repository::ChangeRecipients>,
    item_id: String,
}

impl BoardComment {
    pub(crate) async fn publish(
        self,
        mysql: &MysqlService,
        redis: Option<&RedisService>,
        socketio_redis: Option<&RedisService>,
    ) {
        crate::issue_notification::deliver(mysql, redis, socketio_redis, self.notifications);
        if let Some(recipients) = self.recipients {
            comments::queue_item_changes(redis.cloned(), &self.item_id, recipients, "project_chat");
        }
        publish_created_message(socketio_redis.or(redis), &self.view).await;
    }
}

pub(crate) async fn stage_board_comment(
    tx: &mut brz_mysql::MysqlTransactionService,
    auth: &AuthConfig,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    project: i64,
    item_id: &str,
    body: Value,
) -> Result<(Value, BoardComment), FastApiError> {
    let mut input = comments::decode_body(body)?;
    input.validate()?;
    if let Some(source) = &input.automation_source {
        source.validate()?;
    }
    let client_id = input
        .client_message_id
        .as_deref()
        .ok_or_else(FastApiError::internal)?;
    let ctx = brz_http_server::Context::current();
    let http = attachment_http.with_context(&ctx);
    let scope = CommentScope {
        project_id: &project.to_string(),
        project_number: project,
        item_id,
    };
    let (view, notifications, recipients) =
        match write_on(tx, (auth, &http), &scope, user, &input, client_id)
            .await
            .map_err(comments::internal_error)??
        {
            Publication::Existing(view) => (view, Vec::new(), None),
            Publication::Inserted(saved, notifications) => {
                let recipients = if matches!(saved, Saved::Inserted { .. }) {
                    comments::change_recipients_on(&mut &mut *tx, item_id, 0)
                        .await
                        .map_err(comments::internal_error)?
                } else {
                    None
                };
                let id = match saved {
                    Saved::Inserted { id } | Saved::Existing { id } | Saved::RemoteOnly { id } => {
                        id
                    }
                };
                let row = comments::reload_message_on(&mut &mut *tx, id)
                    .await
                    .map_err(comments::internal_error)?
                    .ok_or_else(FastApiError::internal)?;
                let view = comments::comment_view_from(
                    &row,
                    Some(i64::from(user.id)),
                    Some(user.user_name.clone()),
                );
                (view, notifications, recipients)
            }
        };
    Ok((
        publication_response(&view),
        BoardComment {
            view,
            notifications,
            recipients,
            item_id: item_id.to_owned(),
        },
    ))
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn board_comment(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
    auth: &AuthConfig,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    project: i64,
    item_id: &str,
    body: Value,
) -> Result<Value, FastApiError> {
    let mut input = comments::decode_body(body)?;
    input.validate()?;
    let ctx = brz_http_server::Context::current();
    let http = attachment_http.with_context(&ctx);
    publish(
        mysql,
        redis,
        socketio_redis,
        auth,
        &http,
        &project.to_string(),
        item_id,
        DeferredFlexibleUser::Task(user.id),
        &input,
    )
    .await
}

pub(crate) fn valid_board_source(source: &Value) -> bool {
    serde_json::from_value::<AutomationPublicationSource>(source.clone())
        .is_ok_and(|v| v.validate().is_ok())
}
