// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! User-owned Smart app uploads. Staging never alters a published release.
use crate::{
    SmartAppsState, auth::SessionUser, http_compat::FastApiError,
    smart_apps_marketplace::db::SMART_APP_SELECT,
};
use brz_http_server::{Body, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::marketplace_upload::{self, Marketplace};
use wegent_storage::{minio_client, plugin_package::plugin_storage_config};
mod access;
mod assets;
mod cancel;
mod complete;
mod init;
mod targets;

fn db<T>(_: T) -> FastApiError {
    FastApiError::internal()
}
fn invalid(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, msg.to_owned())
}
fn conflict(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, msg.to_owned())
}
fn storage_error<T>(_: T) -> FastApiError {
    // The endpoint's `_raise_storage_unavailable` body for a
    // `MarketplaceArtifactStorageError`.
    FastApiError::json_body(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({
            "code": "smart_app_storage_unavailable",
            "message": "Smart app file storage is unavailable",
        }),
    )
}

#[derive(FromMysqlRow)]
struct Artifact {
    staging_storage_key: String,
    sha256: String,
    size_bytes: i64,
}

fn staging_keys(uid: i64, key: &str, meta: &Value) -> Vec<String> {
    let Some((prefix, _)) = key.rsplit_once('/') else {
        return vec![];
    };
    if !prefix.starts_with(&format!("smart-apps/staging/{uid}/"))
        || key.split('/').any(|part| matches!(part, "." | ".."))
    {
        return vec![];
    }
    let mut keys = vec![key.to_owned()];
    for asset in meta
        .get("icon")
        .into_iter()
        .chain(meta["screenshots"].as_array().into_iter().flatten())
    {
        if let Some(key) = asset["key"].as_str().filter(|k| {
            !k.contains("..") && k.rsplit_once('/').is_some_and(|(dir, _)| dir == prefix)
        }) {
            keys.push(key.to_owned());
        }
    }
    keys
}

async fn lock_owned_submission(
    tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i64,
    fields: &'static str,
) -> Result<MysqlRow, FastApiError> {
    let sql = format!(
        "SELECT status, {fields} FROM smart_app_submissions \
         WHERE id = ? AND owner_user_id = ? FOR UPDATE"
    );
    tx.fetch_optional(sql, (id, uid))
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Smart app submission not found"))
}

async fn lock_submission<T: FromMysqlRow>(
    tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i64,
    fields: &'static str,
) -> Result<T, FastApiError> {
    let row = lock_owned_submission(tx, id, uid, fields).await?;
    if row.get_required::<String>("status").map_err(db)? != "uploading" {
        return Err(conflict("Submission is not uploading"));
    }
    T::from_mysql_row(row).map_err(db)
}

/// `read_marketplace_package(request, max_bytes=50 MiB, "Smart app")`.
fn check_upload_envelope(content_length: Option<&str>, bytes: &[u8]) -> Result<(), FastApiError> {
    const MAX_BYTES: usize = 50 * 1024 * 1024;
    if let Some(raw) = content_length.filter(|value| !value.is_empty()) {
        let length = raw
            .trim()
            .parse::<i64>()
            .map_err(|_| FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Content-Length"))?;
        if length > MAX_BYTES as i64 {
            return Err(FastApiError::detail(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Smart app package is too large",
            ));
        }
    }
    if bytes.len() > MAX_BYTES {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Smart app package is too large",
        ));
    }
    if bytes.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Smart app package is empty",
        ));
    }
    Ok(())
}

fn verify_package(bytes: &[u8], size: i64, digest: &str) -> Result<(), FastApiError> {
    if bytes.len() as i64 != size {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Uploaded Smart app size changed",
        ));
    }
    if bytes.len() > 50 * 1024 * 1024 {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Smart app package is too large",
        ));
    }
    if format!("{:x}", Sha256::digest(bytes)) != digest {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Uploaded Smart app hash changed",
        ));
    }
    Ok(())
}

async fn stage(key: &str, bytes: &[u8], mime: &str) -> Result<(), FastApiError> {
    let mut config = plugin_storage_config();
    if config.endpoint.is_empty() || config.access_key.is_empty() || config.secret_key.is_empty() {
        return Err(storage_error(()));
    }
    let secure = crate::config::env_or_dotenv("ATTACHMENT_S3_USE_SSL")
        .is_none_or(|v| v.eq_ignore_ascii_case("true"));
    config.endpoint = format!(
        "{}://{}",
        if secure { "https" } else { "http" },
        config.host()
    );
    let http = minio_client::build_client().map_err(storage_error)?;
    minio_client::ensure_or_create_bucket(&http, &config)
        .await
        .map_err(storage_error)?;
    minio_client::put_object_with_content_type(&http, &config, key, bytes, mime)
        .await
        .map_err(storage_error)
}

#[brz_http_server::put("/api/smart-apps/submissions/:submission_id/artifact",access=public)]
async fn upload(
    #[inject(state)] state: &SmartAppsState,
    submission_id: i64,
    token: Option<String>,
    #[header("content-length")] content_length: Option<&str>,
    body: Body<'_>,
) -> Result<Response, FastApiError> {
    // FastAPI binds the required `token` query parameter before the endpoint;
    // its `RequestValidationError` is reformatted by the app's handler.
    let Some(token) = token else {
        return Err(FastApiError::request_validation(json!([{
            "type": "missing",
            "loc": ["query", "token"],
            "msg": "Field required",
            "input": null,
        }])));
    };
    let uid = marketplace_upload::verify(Marketplace::SmartApp, &token, submission_id)?;
    // `read_marketplace_package` runs before `upload_submission_package`: the
    // declared length, the 50 MiB bound, and an empty body are endpoint
    // rejections, not submission-state checks.
    check_upload_envelope(content_length, body.0)?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row: Artifact = lock_submission(
                tx,
                submission_id,
                uid,
                "staging_storage_key, sha256, size_bytes",
            )
            .await?;
            verify_package(body.0, row.size_bytes, &row.sha256)?;
            stage(&row.staging_storage_key, body.0, "application/zip").await?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[test]
fn integrity_checks_precede_staging() {
    let hash = format!("{:x}", Sha256::digest(b"test"));
    assert!(verify_package(b"test", 4, &hash).is_ok());
    assert!(verify_package(b"text", 4, &hash).is_err());
    assert!(verify_package(b"test", 5, &hash).is_err());
}
