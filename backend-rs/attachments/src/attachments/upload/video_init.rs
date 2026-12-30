// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Initialize a browser's chunked video upload.
use std::sync::Arc;

use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};

use crate::{AttachmentState, auth::SessionUser, http_compat::FastApiError};

#[derive(Deserialize)]
pub struct VideoInitRequest {
    pub filename: String,
    #[serde(deserialize_with = "brz_json::adapters::integer")]
    pub file_size: i64,
    pub file_check: String,
}

#[derive(Serialize)]
pub struct VideoInitResponse {
    pub file_token: String,
    pub chunk_size: i64,
    pub auth: String,
    pub request_id: String,
}

#[brz_http_server::post("/api/attachments/weibo-init")]
async fn init_weibo_upload(
    #[inject(state)] state: &Arc<AttachmentState>,
    #[auth] user: SessionUser,
    request: VideoInitRequest,
) -> Result<VideoInitResponse, FastApiError> {
    state
        .attachment_upload
        .init_video_upload(&request, &user.preferences)
        .await
        .map_err(|error| {
            FastApiError::detail(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Weibo init failed: {error}"),
            )
        })
}

#[cfg(test)]
mod tests {
    #[test]
    fn upload_init_registered_once() {
        assert_eq!(
            crate::registered_routes()
                .iter()
                .filter(|(path, _)| *path == "/api/attachments/weibo-init")
                .count(),
            1
        );
    }
}
