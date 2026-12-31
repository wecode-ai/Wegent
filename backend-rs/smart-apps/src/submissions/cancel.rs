// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::smart_apps_marketplace::models::pydantic_datetime;
use wegent_storage::plugin_package::Storage;

#[derive(FromMysqlRow)]
struct PendingSubmission {
    smart_app_id: i64,
    version: String,
    staging_storage_key: String,
    assets: Json<Value>,
    error_message: String,
    created_at: chrono::NaiveDateTime,
}

#[brz_http_server::post("/api/smart-apps/submissions/:submission_id/cancel")]
pub(super) async fn cancel(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    submission_id: &str,
) -> Result<Value, FastApiError> {
    let (id, _) =
        crate::http_compat::validation::path_id_and_body("submission_id", submission_id, None)?;
    let uid = i64::from(user.id);
    let row = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = lock_owned_submission(
                tx,
                id,
                uid,
                "smart_app_id, version, staging_storage_key, error_message, created_at, \
                 JSON_OBJECT('icon', JSON_EXTRACT(metadata_json, '$.icon'), \
                             'screenshots', JSON_EXTRACT(metadata_json, '$.screenshots')) AS assets",
            )
            .await?;
            let status = row.get_required::<String>("status").map_err(db)?;
            if !matches!(status.as_str(), "uploading" | "scanning") {
                return Err(conflict("Submission cannot be cancelled"));
            }
            let pending = PendingSubmission::from_mysql_row(row).map_err(db)?;
            tx.execute(
                "UPDATE smart_app_submissions SET status='cancelled', updated_at=? WHERE id=?",
                (chrono::Local::now().naive_local(), id),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(pending))
        },
        FastApiError::unhandled,
    )
    .await?;

    // A failed cleanup must not undo a committed cancellation.
    let keys = staging_keys(uid, &row.staging_storage_key, &row.assets.0);
    if !keys.is_empty()
        && let Ok(storage) = Storage::new()
        && storage.delete_batch(keys).await.is_err()
    {
        tracing::warn!(
            submission_id = id,
            "Failed to clean up Smart app upload objects"
        );
    }
    Ok(json!({
        "id": id, "smartAppId": row.smart_app_id, "version": row.version,
        "status": "cancelled", "error": row.error_message,
        "createdAt": pydantic_datetime(row.created_at),
    }))
}
