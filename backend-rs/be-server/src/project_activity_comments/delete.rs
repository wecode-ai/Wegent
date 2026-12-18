// SPDX-License-Identifier: Apache-2.0

use super::{
    FastApiError, parse_project_id, read::authorize_and_check_maintainer,
    read_repository::DELETED_AT_UNSET, repository::mysql_literal, write,
};
use crate::state::AppState;
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use wegent_identity::flexible_auth::DeferredFlexibleUser;

#[brz_http_server::delete(
    "/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments/:message_id"
)]
async fn delete_activity_comment(
    #[inject(state)] state: &AppState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    message_id: &str,
    #[auth] principal: DeferredFlexibleUser,
) -> Result<Value, FastApiError> {
    let number = parse_project_id(project_id)?;
    write::persist!(&state.mysql, principal, async |tx, user| {
        let admin = authorize_and_check_maintainer(
            &mut &mut *tx, state, &http, number, project_id, item_id, user,
        ).await?;
        let permission = if admin {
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
        Ok(json!({"deleted": true}))
    }).await
}
