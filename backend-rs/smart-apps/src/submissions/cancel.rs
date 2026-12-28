// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cancel an in-progress Smart app submission and discard its staging files.
use super::*;
use crate::smart_apps_marketplace::models::pydantic_datetime;
use wegent_storage::plugin_package::Storage;

#[brz_http_server::post("/api/smart-apps/submissions/:submission_id/cancel")]
async fn cancel(
    #[inject(state)] state: &SmartAppsState,
    submission_id: i64,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let uid = i64::from(user.id);
    let row = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = lock_owned_submission(tx, submission_id, uid).await?;
            let status: String = row.get_at(4).map_err(db)?;
            if status != "uploading" {
                return Err(conflict("Submission cannot be cancelled"));
            }
            let now = chrono::Local::now().naive_local();
            tx.execute(
                "UPDATE smart_app_submissions SET status='cancelled', updated_at=? WHERE smart_app_submissions.id = ?",
                (now, submission_id),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(row))
        },
        FastApiError::internal,
    )
    .await?;
    let key: String = row.get_at(5).map_err(db)?;
    let Json(metadata): Json<Value> = row.get_at(8).map_err(db)?;
    Storage::discard_staging_with_prefix(staging_keys(&key, &metadata), "smart-apps/staging/");
    cleanup::flush_deferred_cleanup(state, uid, row.get_at::<i64>(1).map_err(db)?).await;
    Ok(json!({
        "id": submission_id,
        "smartAppId": row.get_at::<i64>(1).map_err(db)?,
        "version": row.get_at::<String>(3).map_err(db)?,
        "status": "cancelled",
        "error": row.get_at::<String>(9).map_err(db)?,
        "createdAt": pydantic_datetime(row.get_at(10).map_err(db)?),
    }))
}

#[test]
fn cancel_route_is_registered() {
    assert_eq!(
        crate::registered_routes()
            .iter()
            .filter(|(path, methods)| {
                *path == "/api/smart-apps/submissions/:submission_id/cancel"
                    && *methods & (1 << 5) != 0
            })
            .count(),
        1
    );
}
