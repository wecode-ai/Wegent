// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Complete a staged revision under the same request lock used by uploads.
mod persist;

use super::{
    CODE_REVIEW_STATUSES, detail, inspect,
    upload::{LockedRevision, owned_current_revision, storage_error},
};
use crate::plugin_release_publish::personal as release;
use crate::{
    CatalogState,
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::StatusCode;
use brz_mysql::{Json, MysqlTransaction};
use serde_json::Value;
use tokio::sync::{Semaphore, SemaphorePermit};
use wegent_storage::{plugin_package::Storage, s3_signing::hex_sha256};

#[derive(Clone, Copy)]
struct Target {
    request_id: i64,
    revision: i64,
    user_id: i32,
}

#[derive(Default)]
struct Objects {
    storage: Option<Storage>,
    staging: Option<String>,
    snapshot: Option<String>,
    personal: Option<release::PersonalRelease>,
}

impl Objects {
    async fn finish(self, state: &CatalogState, committed: bool) {
        let mut keys = Vec::new();
        if committed {
            keys.extend(self.staging);
        } else {
            keys.extend(self.snapshot);
            if let Some(personal) = &self.personal
                && personal.created
            {
                keys.extend(personal.storage_key.clone());
            }
        }
        keys.retain(|key| !key.is_empty() && key != "pending");
        if !keys.is_empty()
            && let Some(storage) = self.storage
        {
            let cleanup = async move {
                if storage.delete_batch(keys).await.is_err() {
                    tracing::warn!("plugin publication object cleanup failed");
                }
            };
            // Bound deferred staging deletes. Rollback always completes cleanup inline.
            static DELETES: Semaphore = Semaphore::const_new(4);
            if committed && let Ok(slot) = DELETES.try_acquire() {
                tokio::spawn(async move {
                    let _slot = slot;
                    cleanup.await;
                });
            } else {
                cleanup.await;
            }
        }
        if committed && let Some(personal) = self.personal {
            personal.notify(state).await;
        }
    }
}

pub(super) async fn complete(
    state: &CatalogState,
    user_id: i32,
    request_id: i64,
    revision: i64,
) -> Result<Value, FastApiError> {
    let target = Target {
        request_id,
        revision,
        user_id,
    };
    // One scan can retain a 50 MiB ZIP and 200 MiB of entries. Acquire
    // before taking a writer connection and move the permit into CPU work
    // so cancellation cannot release it while the blocking task still runs.
    static SCANS: Semaphore = Semaphore::const_new(2);
    let slot = SCANS.acquire().await.map_err(db_error)?;
    let mut objects = Objects::default();
    let result = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = owned_current_revision(tx, user_id.into(), request_id, revision).await?;
            if row.status == "uploading" {
                submit(tx, target, row, &mut objects, slot).await?;
            } else if !can_replay(&row.status) {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Revision cannot be completed",
                ));
            }
            // Read generated check/event IDs from the writer, before a concurrent
            // revision can become current or replica lag can hide the submission.
            let response = detail::completed(tx, user_id.into(), request_id).await?;
            Ok(Completion::Commit(response))
        },
        FastApiError::unhandled,
    )
    .await;
    objects.finish(state, result.is_ok()).await;
    result
}

fn can_replay(status: &str) -> bool {
    matches!(
        status,
        "automatic_check_failed"
            | "awaiting_admin"
            | "admin_review"
            | "changes_requested"
            | "publishing"
            | "published"
            | "publish_failed"
    ) || CODE_REVIEW_STATUSES.contains(&status)
}

fn db_error(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error,"plugin publication completion failed");
    FastApiError::unhandled()
}

async fn submit(
    tx: &mut impl MysqlTransaction,
    target: Target,
    row: LockedRevision,
    objects: &mut Objects,
    slot: SemaphorePermit<'static>,
) -> Result<(), FastApiError> {
    let storage = Storage::new().map_err(storage_error)?;
    let bytes = storage
        .get(&row.staging_storage_key)
        .await
        .map_err(storage_error)?;
    if bytes.len() as i64 != row.size_bytes {
        return persist::failure(
            tx,
            target,
            row.id,
            "package.size_mismatch",
            "Uploaded snapshot size does not match sizeBytes",
        )
        .await;
    }
    let (bytes, actual, slot) = tokio::task::spawn_blocking(move || {
        let digest = hex_sha256(&bytes);
        (bytes, digest, slot)
    })
    .await
    .map_err(db_error)?;
    if actual != row.snapshot_sha256 {
        return persist::failure(
            tx,
            target,
            row.id,
            "package.sha256_mismatch",
            "Uploaded snapshot SHA256 does not match snapshotSha256",
        )
        .await;
    }
    let (slug,): (String,) = tx
        .fetch_optional(
            "SELECT slug FROM plugins WHERE id=?",
            (row.source_plugin_id,),
        )
        .await
        .map_err(db_error)?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Source personal plugin not found")
        })?;
    let (bytes, result, row) = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let report = inspect::inspect(
            &bytes,
            &slug,
            &row.requested_version,
            &row.risk_declaration.0,
            &row.test_notes,
        );
        (bytes, report, row)
    })
    .await
    .map_err(db_error)?;
    let report = match result {
        Ok(report) => report,
        Err(message) => {
            return persist::failure(tx, target, row.id, "package.inspection_failed", &message)
                .await;
        }
    };
    save(tx, target, objects, row, report, bytes, storage).await
}

async fn save(
    tx: &mut impl MysqlTransaction,
    target: Target,
    objects: &mut Objects,
    row: LockedRevision,
    mut report: inspect::Inspection,
    bytes: Vec<u8>,
    storage: Storage,
) -> Result<(), FastApiError> {
    let digest = row.snapshot_sha256;
    let mut release_id = row.source_release_id;
    let key = format!(
        "plugins/publications/{}/{}/{}.zip",
        target.request_id, target.revision, digest
    );
    if storage.put(&key, &bytes).await.map_err(storage_error)? {
        objects.snapshot = Some(key.clone());
    }
    objects.storage = Some(storage);
    if row.staging_storage_key != key {
        objects.staging = Some(row.staging_storage_key);
    }
    if report.status == "awaiting_admin"
        && release_id == 0
        && uses_slug(tx, target.request_id).await?
    {
        std::mem::replace(&mut report.release_tree_validation, Ok(()))?;
        let personal = release::publish(
            tx,
            row.source_plugin_id,
            target.user_id,
            target.request_id,
            target.revision,
            &digest,
            &bytes,
            &report.parsed,
            &report.security_report,
        )
        .await?;
        release_id = personal.release_id;
        objects.personal = Some(personal);
    }
    persist::submission(tx, target, row.id, &digest, &key, release_id, &report).await
}

async fn uses_slug(tx: &mut impl MysqlTransaction, request_id: i64) -> Result<bool, FastApiError> {
    let payload: Option<(Json<Value>,)> = tx.fetch_optional(
        "SELECT e.payload_json FROM plugin_publication_revisions r JOIN plugin_publication_events e \
         ON e.revision_id=r.id WHERE r.request_id=? AND e.event_type='request.created' LIMIT 1",
        (request_id,),
    ).await.map_err(db_error)?;
    Ok(payload.is_some_and(|(payload,)| payload.0["sourceMode"] == "slug"))
}

#[test]
fn retries_preserve_review_outcomes_but_cannot_reopen_closed_requests() {
    assert!(can_replay("automatic_check_failed"));
    assert!(can_replay("code_changes_requested"));
    assert!(can_replay("published"));
    assert!(!can_replay("withdrawn"));
    assert!(!can_replay("closed"));
}
