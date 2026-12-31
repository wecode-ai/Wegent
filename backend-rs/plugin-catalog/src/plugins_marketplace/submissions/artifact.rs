// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, StatusCode, invalid, owned, release, storage_error, ticket};
use crate::{
    CatalogState,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{Body, Response};
use sha2::{Digest, Sha256};
use wegent_storage::plugin_package::Storage;

pub(super) fn validate(bytes: &[u8], size: i64, digest: &str) -> Result<(), FastApiError> {
    if bytes.len() as i64 != size {
        return Err(invalid("Uploaded package size mismatch"));
    }
    if format!("{:x}", Sha256::digest(bytes)) != digest {
        return Err(invalid("Uploaded package checksum mismatch"));
    }
    Ok(())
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
            Storage::new()
                .map_err(storage_error)?
                .put_staging(&release.storage_key, bytes)
                .await
                .map_err(storage_error)?;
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
