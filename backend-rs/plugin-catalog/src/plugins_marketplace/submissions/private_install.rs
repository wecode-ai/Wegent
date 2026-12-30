// SPDX-License-Identifier: Apache-2.0

//! First installation must not silently publish a version to other users.
use super::{FastApiError, StatusCode, db_error};
use crate::plugins_marketplace::db::PluginRow;
use brz_mysql::MysqlTransaction;
use serde_json::json;

fn cutoffs() -> (chrono::NaiveDateTime, chrono::NaiveDateTime) {
    let now = chrono::Local::now().naive_local();
    let timeout = |key, default| {
        let seconds = crate::config::env_or_dotenv(key)
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(default);
        now - chrono::Duration::seconds(i64::from(seconds))
    };
    (
        timeout("PLUGIN_PACKAGE_URL_EXPIRES_SECONDS", 600),
        timeout("PLUGIN_SUBMISSION_SCAN_TIMEOUT_SECONDS", 1200),
    )
}

const ABANDONED: &str = "s.plugin_id=r.plugin_id AND s.submitter_user_id=? \
    AND r.created_by_user_id=s.submitter_user_id AND s.purpose='restricted_share' \
    AND (s.status IN ('rejected','cancelled') \
    OR (s.status='uploading' AND s.submitted_at<=?) \
    OR (s.status='scanning' AND s.submitted_at<=?))";

// The release is locked by the initializing transaction. A retry may only
// replace its own abandoned staging upload, never a verified release.
pub(super) async fn reclaim<T: MysqlTransaction>(
    tx: &mut T,
    plugin_id: i64,
    release_id: i64,
    owner: i64,
) -> Result<bool, FastApiError> {
    let (upload, scan) = cutoffs();
    let result = tx
        .execute(
            format!(
                "DELETE s,r FROM plugin_submissions s JOIN plugin_releases r ON r.id=s.release_id \
             WHERE s.release_id=? AND r.plugin_id=? AND r.status IN ('processing','rejected') \
             AND {ABANDONED}"
            ),
            (release_id, plugin_id, owner, upload, scan),
        )
        .await
        .map_err(db_error)?;
    Ok(result.rows_affected == 2)
}

pub fn conflict() -> FastApiError {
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
    owner: i64,
) -> Result<Vec<String>, FastApiError> {
    let (shared,): (i64,) = tx.fetch_one(
        "SELECT EXISTS(SELECT 1 FROM resource_members WHERE resource_id=? \
         AND resource_type IN ('Plugin','PLUGIN') AND status IN ('approved','APPROVED') FOR UPDATE)",
        (plugin_id,),
    ).await.map_err(db_error)?;
    if shared != 0 {
        return Err(conflict());
    }
    let (upload, scan) = cutoffs();
    // Lock both sides of the unique release/submission pair. A missing,
    // active or foreign submission must never be treated as abandoned.
    let pending: Vec<(i64, String, i64)> = tx.fetch_all(
        format!("SELECT r.id,r.storage_key,IF({ABANDONED},1,0) FROM plugin_releases r \
        LEFT JOIN plugin_submissions s ON s.release_id=r.id WHERE r.plugin_id=? \
        AND r.status='processing' AND JSON_CONTAINS_PATH(r.scan_report_json,'one','$.pendingAccess') FOR UPDATE"),
        (owner,upload,scan,plugin_id),
    ).await.map_err(db_error)?;
    if pending.is_empty() {
        return Ok(Vec::new());
    }
    if pending.iter().any(|row| row.2 == 0) {
        return Err(conflict());
    }
    let ids = pending
        .iter()
        .map(|row| row.0.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let result = tx
        .execute(
            format!(
                "DELETE s,r FROM plugin_submissions s JOIN plugin_releases r ON r.id=s.release_id \
        WHERE r.plugin_id=? AND r.id IN ({ids}) AND r.status='processing' AND {ABANDONED}"
            ),
            (plugin_id, owner, upload, scan),
        )
        .await
        .map_err(db_error)?;
    if result.rows_affected != pending.len() as u64 * 2 {
        return Err(conflict());
    }
    Ok(pending
        .into_iter()
        .filter_map(|(id, key, _)| {
            key.starts_with(&format!("plugins/staging/{id}/"))
                .then_some(key)
        })
        .collect())
}

// The installation transaction owns this lock through the release checks
// and the installation write. Return staging keys only for post-commit cleanup.
pub async fn restore_private_install<T: MysqlTransaction>(
    tx: &mut T,
    plugin_id: i64,
    owner: i64,
) -> Result<Vec<String>, FastApiError> {
    let missing = || FastApiError::not_found("Owned private plugin not found");
    let row: Option<(String,i64)> = tx.fetch_optional(
        "SELECT p.status, EXISTS(SELECT 1 FROM plugin_releases r WHERE r.id=p.latest_release_id \
         AND r.plugin_id=p.id AND r.status='ready' AND r.scan_status='passed') FROM plugins p \
         WHERE p.id=? AND p.owner_user_id=? AND p.visibility='personal' FOR UPDATE",
        (plugin_id,owner),
    ).await.map_err(db_error)?;
    let (status, verified) = row.ok_or_else(missing)?;
    if status == "published" {
        return Ok(Vec::new());
    }
    if status != "deleted" || verified == 0 {
        return Err(missing());
    }
    let abandoned = check_access(tx, plugin_id, owner).await?;
    tx.execute(
        "UPDATE plugins SET status='published',allow_copy=false,updated_at=? WHERE id=?",
        (chrono::Local::now().naive_local(), plugin_id),
    )
    .await
    .map_err(db_error)?;
    Ok(abandoned)
}
