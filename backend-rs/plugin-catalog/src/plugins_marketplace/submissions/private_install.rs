// SPDX-License-Identifier: Apache-2.0

//! First installation must not silently publish a version to other users.
use super::{FastApiError, StatusCode, db_error};
use crate::plugins_marketplace::db::PluginRow;
use brz_mysql::MysqlTransaction;
use serde_json::json;

// The release is locked by the initializing transaction. A retry may only
// replace its own abandoned staging upload, never a verified release.
pub(super) async fn reclaim<T: MysqlTransaction>(
    tx: &mut T,
    plugin_id: i64,
    release_id: i64,
    owner: i64,
) -> Result<bool, FastApiError> {
    let timeout = |key, default| {
        crate::config::env_or_dotenv(key)
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(default)
    };
    let upload = timeout("PLUGIN_PACKAGE_URL_EXPIRES_SECONDS", 600);
    let scan = timeout("PLUGIN_SUBMISSION_SCAN_TIMEOUT_SECONDS", 1200);
    let result = tx
        .execute(
            "DELETE s,r FROM plugin_submissions s JOIN plugin_releases r ON r.id=s.release_id \
         WHERE s.release_id=? AND s.plugin_id=? AND r.plugin_id=s.plugin_id \
         AND s.submitter_user_id=? AND r.created_by_user_id=s.submitter_user_id \
         AND s.purpose='restricted_share' AND r.status IN ('processing','rejected') \
         AND (s.status IN ('rejected','cancelled') \
         OR (s.status='uploading' AND s.submitted_at<=NOW()-INTERVAL ? SECOND) \
         OR (s.status='scanning' AND s.submitted_at<=NOW()-INTERVAL ? SECOND))",
            (release_id, plugin_id, owner, upload, scan),
        )
        .await
        .map_err(db_error)?;
    Ok(result.rows_affected == 2)
}

pub(super) fn conflict() -> FastApiError {
    FastApiError::json_body(
        StatusCode::CONFLICT,
        json!({"detail": {
            "code":"PRIVATE_FIRST_INSTALL_CONFLICT",
            "message":"This plugin already has a release or sharing in progress"
        }}),
    )
}

pub(super) fn check_identity(plugin: &PluginRow) -> Result<(), FastApiError> {
    if plugin.visibility != "personal"
        || (plugin.status != "deleted"
            && (matches!(plugin.status.as_str(), "published" | "unpublished")
                || plugin.latest_release_id != 0))
    {
        return Err(conflict());
    }
    Ok(())
}

// Recheck under the same catalog row lock as publication. The upload takes
// place outside the transaction and a share may have been created meanwhile.
pub(super) async fn check_access<T: MysqlTransaction>(
    tx: &mut T,
    plugin_id: i64,
) -> Result<(), FastApiError> {
    let (sharing,): (i64,) = tx
        .fetch_one(
            "SELECT EXISTS(SELECT 1 FROM resource_members WHERE resource_id=? \
         AND resource_type IN ('Plugin','PLUGIN') AND status IN ('approved','APPROVED') \
         FOR UPDATE) OR EXISTS(SELECT 1 FROM plugin_releases WHERE plugin_id=? \
         AND status='processing' AND JSON_CONTAINS_PATH(scan_report_json,'one','$.pendingAccess') \
         FOR UPDATE) AS active",
            (plugin_id, plugin_id),
        )
        .await
        .map_err(db_error)?;
    if sharing != 0 {
        return Err(conflict());
    }
    Ok(())
}
