// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A publication ticket authorizes one submitter's current revision only.

use crate::{
    CatalogState,
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{Body, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_identity::marketplace_upload;
use wegent_storage::plugin_package::Storage;

#[derive(FromMysqlRow)]
struct Artifact {
    status: String,
    staging_storage_key: String,
    size_bytes: i64,
    snapshot_sha256: String,
}

#[derive(FromMysqlRow)]
pub(super) struct LockedRevision {
    pub(super) id: i64,
    pub(super) source_plugin_id: i64,
    pub(super) source_release_id: i64,
    pub(super) status: String,
    pub(super) staging_storage_key: String,
    pub(super) size_bytes: i64,
    pub(super) snapshot_sha256: String,
    pub(super) requested_version: String,
    pub(super) risk_declaration: Json<Value>,
    pub(super) test_notes: String,
}

fn database_error(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::unhandled()
}

/// Lock the aggregate and its pointer target together. A stale path takes
/// precedence over a missing target. Uploads do not need review metadata.
pub(super) async fn lock<R: FromMysqlRow>(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    request_id: i64,
    revision: Option<i64>,
    extra_fields: &'static str,
) -> Result<R, FastApiError> {
    let sql = format!(
        "SELECT p.current_revision, r.id, r.status{extra_fields} \
         FROM plugin_publication_requests p LEFT JOIN plugin_publication_revisions r \
         ON r.id = p.current_revision_id AND r.request_id = p.id \
         WHERE p.id = ? AND p.submitter_user_id = ? FOR UPDATE"
    );
    let row: MysqlRow = tx
        .fetch_optional(sql, (request_id, user_id))
        .await
        .map_err(database_error)?
        .ok_or_else(|| FastApiError::not_found("Publication request not found"))?;
    if let Some(revision) = revision
        && row
            .get_required::<i64>("current_revision")
            .map_err(database_error)?
            != revision
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Publication revision is stale",
        ));
    }
    if row.get::<i64>("id").map_err(database_error)?.is_none() {
        return Err(FastApiError::not_found("Publication revision not found"));
    }
    R::from_mysql_row(row).map_err(database_error)
}

pub(super) async fn owned_current_revision(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    request_id: i64,
    revision: i64,
) -> Result<LockedRevision, FastApiError> {
    lock(tx, user_id, request_id, Some(revision),
        ", r.staging_storage_key, r.size_bytes, r.snapshot_sha256, p.source_plugin_id, r.source_release_id, r.requested_version, r.risk_declaration, r.test_notes",
    ).await
}

fn check_envelope(length: Option<&str>, body: &[u8]) -> Result<(), FastApiError> {
    let declared = length
        .filter(|v| !v.is_empty())
        .map(|v| v.trim().parse::<i64>())
        .transpose()
        .map_err(|_| FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Content-Length"))?;
    if declared.is_some_and(|n| n > wegent_plugin_package::MAXIMUM as i64)
        || body.len() > wegent_plugin_package::MAXIMUM
    {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Plugin package is too large",
        ));
    }
    if body.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Plugin package is empty",
        ));
    }
    Ok(())
}

async fn validate(row: &Artifact, bytes: &[u8]) -> Result<(), FastApiError> {
    if row.status != "uploading" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Publication revision is not uploading",
        ));
    }
    if row.size_bytes != bytes.len() as i64 {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Uploaded snapshot size mismatch",
        ));
    }
    // Keep the borrowed body in place and share the executor on large uploads.
    let mut hash = Sha256::new();
    for (index, chunk) in bytes.chunks(1024 * 1024).enumerate() {
        if index != 0 {
            tokio::task::yield_now().await;
        }
        hash.update(chunk);
    }
    if format!("{:x}", hash.finalize()) != row.snapshot_sha256 {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Uploaded snapshot checksum mismatch",
        ));
    }
    Ok(())
}

pub(super) fn storage_error(_: anyhow::Error) -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Plugin package storage unavailable",
    )
}

#[brz_http_server::put("/api/plugins/publication-requests/:request_id/revisions/:revision/artifact", access=public)]
async fn upload_plugin_publication_revision(
    #[inject(state)] state: &CatalogState,
    request_id: i64,
    revision: i64,
    token: Option<String>,
    #[header("content-length")] content_length: Option<&str>,
    body: Body<'_>,
) -> Result<Response, FastApiError> {
    let token = token.ok_or_else(|| {
        FastApiError::request_validation(json!([{
            "type": "missing", "loc": ["query", "token"], "msg": "Field required", "input": null
        }]))
    })?;
    let user_id = marketplace_upload::verify_publication(&token, request_id, revision)?;
    let bytes = body.0;
    check_envelope(content_length, bytes)?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row: Artifact = lock(
                tx,
                user_id,
                request_id,
                Some(revision),
                ", r.staging_storage_key, r.size_bytes, r.snapshot_sha256",
            )
            .await?;
            validate(&row, bytes).await?;
            Storage::new()
                .map_err(storage_error)?
                .put_staging(&row.staging_storage_key, bytes)
                .await
                .map_err(storage_error)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}
