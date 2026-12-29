// SPDX-License-Identifier: Apache-2.0

use super::{
    FastApiError, parse_project_id,
    read::{CommentBadges, authorize_comments},
    read_repository::DELETED_AT_UNSET,
    repository::{lock_scope_task, mysql_literal, update_item},
    write,
};
use crate::config::AuthConfig;
use brz_mysql::MysqlService;

use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use wegent_identity::flexible_auth::DeferredFlexibleUser;

#[brz_http_server::delete(
    "/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments/:message_id"
)]
async fn delete_activity_comment(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    message_id: &str,
    #[auth] principal: DeferredFlexibleUser,
) -> Result<Value, FastApiError> {
    let number = parse_project_id(project_id)?;
    write::persist!(mysql, principal, async |tx, user| {
        let access = authorize_comments(
            &mut &mut *tx, auth_config, &http, number, project_id, item_id, user,
        ).await?;
        let source = format!("activity:{message_id}");
        let check_source = match access.badges {
            CommentBadges::Native(item) => item.metadata
                .is_some_and(|meta| meta.0["badge_sources"].get(&source).is_some()),
            CommentBadges::External { may_have_badges } => may_have_badges,
        };
        let permission = if access.maintainer {
            "sender_type = 'user' OR (sender_type = 'agent' AND \
             JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.execution_dispatch')) = 'comment_only')".to_owned()
        } else {
            format!("sender_type = 'user' AND sender_id = '{}'", user.id)
        };
        let sql = format!(
            "UPDATE project_chat_messages SET deleted_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() \
             WHERE message_id = {} AND project_id = {} AND task_id = {} \
             AND {DELETED_AT_UNSET} AND ({permission})",
            mysql_literal(message_id),
            mysql_literal(project_id),
            mysql_literal(item_id),
        );
        if tx.execute(sql, ()).await?.rows_affected == 0 {
            return Err(FastApiError::forbidden("Cannot delete this comment").into());
        }
        let mut badges_changed = false;
        if check_source
            && let Some(mut issue) = lock_scope_task(tx, item_id, project_id).await?
            && let Some(mut metadata) = issue.metadata.take()
            && metadata.0["badge_sources"].get(&source).is_some()
        {
            wegent_project_coordination::project_issues::update_change_request_source(
                &mut metadata.0, &source, "",
            );
            if let Some(fields) = metadata.0.as_object() {
                update_item(tx, &issue, item_id, fields, false, None, None).await?;
                badges_changed = true;
            }
        }
        Ok(json!({"deleted": true, "badges_changed": badges_changed}))
    }).await
}
