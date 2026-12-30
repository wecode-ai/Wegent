// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, StatusCode, invalid, owned, release, storage_error, ticket};
use crate::{
    CatalogState,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{Body, Response};
use sha2::{Digest, Sha256};
use wegent_storage::{minio_client, plugin_package::plugin_storage_config};

pub(super) fn validate(bytes: &[u8], size: i64, digest: &str) -> Result<(), FastApiError> {
    if bytes.len() as i64 != size {
        return Err(invalid("Uploaded package size mismatch"));
    }
    if format!("{:x}", Sha256::digest(bytes)) != digest {
        return Err(invalid("Uploaded package checksum mismatch"));
    }
    Ok(())
}

/// Staging objects are replaceable. Only the final release uses an immutable PUT.
async fn stage(key: &str, bytes: &[u8]) -> Result<(), FastApiError> {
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
    minio_client::put_object_with_content_type(&http, &config, key, bytes, "application/zip")
        .await
        .map_err(storage_error)
}

#[brz_http_server::put("/api/plugins/submissions/:submission_id/artifact",access=public)]
async fn upload_plugin_artifact(
    #[inject(state)] state: &CatalogState,
    submission_id: i64,
    token: String,
    body: Body<'_>,
) -> Result<Response, FastApiError> {
    let user = ticket::verify(&token, submission_id)?;
    let bytes = body.0;
    if bytes.len() > wegent_plugin_package::MAXIMUM {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Plugin package is too large",
        ));
    }
    if bytes.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Plugin package is empty",
        ));
    }
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = owned(tx, submission_id, user).await?;
            if row.status != "uploading" {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Submission is not uploading",
                ));
            }
            let release = release(tx, row.release_id).await?;
            validate(bytes, release.size_bytes, &release.sha256)?;
            stage(&release.storage_key, bytes).await?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upload_checks_size_before_digest() {
        let digest = format!("{:x}", Sha256::digest(b"abc"));
        assert!(validate(b"abc", 3, &digest).is_ok());
        assert_eq!(
            validate(b"abc", 2, "").unwrap_err().detail_message(),
            Some("Uploaded package size mismatch")
        );
        assert_eq!(
            validate(b"xyz", 3, &digest).unwrap_err().detail_message(),
            Some("Uploaded package checksum mismatch")
        );
    }
}
