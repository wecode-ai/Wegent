// SPDX-License-Identifier: Apache-2.0

//! Legacy share tokens are resource locators, never authorization credentials.
use brz_mysql::{FromMysqlRow, MysqlResult};
use wegent_identity::share_token::{legacy_viewer, token_hash};

use wegent_http_compat::FastApiError;

#[derive(FromMysqlRow)]
pub struct TaskShareLink {
    pub resource_id: i64,
    pub created_by_user_id: i64,
    pub token_version: i32,
}

const TASK_SHARE_LINK_QUERY: &str = "SELECT share_links.resource_id AS resource_id, \
     share_links.created_by_user_id AS created_by_user_id, \
     share_links.token_version AS token_version FROM share_links \
     WHERE (share_links.token_hash = ? OR \
     (share_links.token_hash IS NULL AND share_links.token_version = 1 \
      AND SHA2(REPLACE(REPLACE(share_links.share_token, '%2B', '+'), '%3D', '='), 256) = ?)) AND \
     ((share_links.resource_type = 'TaskShare' AND share_links.token_version = 2) OR \
      (share_links.resource_type = 'Task' AND share_links.token_version = 1)) \
     AND share_links.is_active = true AND share_links.expires_at > UTC_TIMESTAMP() LIMIT 1";

/// Probe historical raw and URL-quoted locators with bound parameters. The
/// digest must also match because the unique token index can be case-insensitive.
pub(crate) fn legacy_token_params<'a>(
    token: &'a str,
    digest: &'a str,
) -> (&'a str, String, String, String, String, &'a str) {
    let raw = wegent_identity::share_token::decode_share_token(token).into_owned();
    let plus = raw.replace('+', "%2B");
    let equals = raw.replace('=', "%3D");
    let quoted = plus.replace('=', "%3D");
    (token, raw, plus, equals, quoted, digest)
}

#[derive(FromMysqlRow)]
pub(crate) struct ShareInfoLink {
    pub resource_id: i64,
    pub created_by_user_id: i64,
    pub token_version: i32,
    pub expired: i64,
    pub user_name: Option<String>,
}

pub(crate) async fn find_share_info_link(
    mysql: &brz_mysql::MysqlService,
    token: &str,
) -> MysqlResult<Option<ShareInfoLink>> {
    const SELECT: &str = "SELECT share_links.resource_id, share_links.created_by_user_id, share_links.token_version, \
         share_links.expires_at < UTC_TIMESTAMP(6) AS expired, users.user_name \
         FROM share_links LEFT JOIN users ON users.id = share_links.created_by_user_id \
         AND users.is_active = true WHERE share_links.is_active = true AND ";
    let digest = token_hash(token);
    if let Some(link) = mysql
        .fetch_optional(
            format!(
                "{SELECT}share_links.token_hash = ? AND \
                ((share_links.resource_type = 'TaskShare' AND share_links.token_version = 2) OR \
                 (share_links.resource_type = 'Task' AND share_links.token_version = 1)) LIMIT 1"
            ),
            (digest.as_str(),),
        )
        .await?
    {
        return Ok(Some(link));
    }
    mysql
        .fetch_optional(
            format!("{SELECT}share_links.share_token IN (?,?,?,?,?) AND share_links.token_hash IS NULL \
                AND share_links.resource_type = 'Task' AND share_links.token_version = 1 \
                AND SHA2(REPLACE(REPLACE(share_links.share_token, '%2B', '+'), '%3D', '='), 256) = ? LIMIT 1"),
            legacy_token_params(token, &digest),
        )
        .await
}

pub async fn find_task_share_link(
    mysql: &brz_mysql::MysqlService,
    token: &str,
) -> MysqlResult<Option<TaskShareLink>> {
    mysql
        .fetch_optional(
            TASK_SHARE_LINK_QUERY,
            (token_hash(token), token_hash(token)),
        )
        .await
}

pub async fn require_task_access(
    mysql: &brz_mysql::MysqlService,
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    version: i32,
    task_id: i64,
    viewer_id: Option<i64>,
) -> Result<(), FastApiError> {
    if let Some(viewer) = legacy_viewer(version, viewer_id)?
        && !crate::task_share_api::handler::is_member(mysql, task_store, task_id, viewer).await?
    {
        return Err(FastApiError::forbidden(
            "Legacy share link requires resource access",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashless_lookup_is_only_for_recorded_legacy_rows() {
        assert!(
            TASK_SHARE_LINK_QUERY
                .contains("share_links.token_hash IS NULL AND share_links.token_version = 1")
        );
        assert!(TASK_SHARE_LINK_QUERY.contains("SHA2(REPLACE(REPLACE("));
        assert!(!TASK_SHARE_LINK_QUERY.contains("share_links.share_token = ?"));
    }

    #[test]
    fn task_read_lookup_isolates_bearer_purposes_and_preserves_legacy_locators() {
        assert!(TASK_SHARE_LINK_QUERY.contains(
            "(share_links.resource_type = 'TaskShare' AND share_links.token_version = 2)"
        ));
        assert!(
            TASK_SHARE_LINK_QUERY
                .contains("(share_links.resource_type = 'Task' AND share_links.token_version = 1)")
        );
        assert!(!TASK_SHARE_LINK_QUERY.contains("TaskInvite"));
        assert!(TASK_SHARE_LINK_QUERY.contains("expires_at > UTC_TIMESTAMP()"));
    }
}
