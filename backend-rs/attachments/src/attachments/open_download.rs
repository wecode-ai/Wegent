// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! External API-key attachment downloads (attachments_open.py).

use std::{sync::Arc, time::Duration};

use brz_http_server::{HttpResponse, StatusCode};

use super::context_store::SubtaskContextRow;
use super::download_token::DownloadPurpose;
use super::handler;
use super::upload::ApiKeyAuthUser;
use crate::{AttachmentDownload, AttachmentState, FastApiError, MediaStream};

type DownloadUser = ApiKeyAuthUser<true>;

#[brz_http_server::get("/api/v1/attachments/:attachment_id/download")]
pub(super) async fn download_attachment_open(
    #[inject(state)] state: &Arc<AttachmentState>,
    attachment_id: i64,
    #[auth] user: DownloadUser,
    #[header("range")] range: Option<&str>,
) -> Result<AttachmentDownload, FastApiError> {
    let user_id = i32::try_from(user.id).map_err(|_| handler::internal_error())?;
    let context = handler::authorized_context(state, attachment_id, user_id, || {
        FastApiError::detail(StatusCode::FORBIDDEN, "Access denied")
    })
    .await?;
    handler::stream_attachment(state, &context, DownloadPurpose::Open, range).await
}

const MEDIA_TIMEOUT: Duration = Duration::from_secs(120);

/// Generated video URLs are remote user content. Keep redirects disabled so
/// a response cannot move the request away from the validated destination.
pub fn generated_video_client() -> anyhow::Result<brz_http::Client> {
    Ok(brz_http::Client::builder()
        .connect_timeout(MEDIA_TIMEOUT)
        .read_timeout(MEDIA_TIMEOUT)
        .pool_max_idle_per_host(4)
        .configure(|builder| builder.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()?)
}

pub(super) async fn generated_video(
    state: &AttachmentState,
    url: &str,
    context: &SubtaskContextRow,
    range: Option<&str>,
) -> Result<AttachmentDownload, FastApiError> {
    if !wegent_network_policy::url_ssrf::validate_url_for_ssrf(url).await {
        return Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Invalid remote media URL",
        ));
    }
    let mut request = state
        .generated_video_http
        .get(url)
        .map_err(|_| FastApiError::unhandled())?;
    if let Some(range) = range.filter(|value| !value.is_empty()) {
        request = request.header("range", range);
    }
    let response = request
        .timeout(MEDIA_TIMEOUT)
        .send()
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let status = response.status();
    if !status.is_success() {
        return Err(FastApiError::unhandled());
    }
    let headers = response.headers().clone();
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|s| !s.is_empty())
    };
    let content_type = header("content-type")
        .or_else(|| {
            context
                .metadata()?
                .mime_type
                .as_deref()
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("video/mp4");
    let body: MediaStream = Box::pin(futures_util::stream::try_unfold(
        response,
        |mut response| async move {
            let chunk = response
                .chunk()
                .await
                .map_err(|error| std::io::Error::other(error.without_url()))?;
            Ok(chunk.map(|bytes| (bytes, response)))
        },
    ));
    let mut reply = HttpResponse::new(body).status(status);
    let disposition =
        handler::build_content_disposition("attachment", &context.original_filename());
    for (name, value) in [
        ("content-type", content_type),
        ("content-disposition", &disposition),
        ("referrer-policy", "no-referrer"),
        ("x-accel-buffering", "no"),
        ("accept-ranges", header("accept-ranges").unwrap_or("bytes")),
    ] {
        reply = reply
            .header(name, value)
            .map_err(|_| FastApiError::unhandled())?;
    }
    if let Some(length) = header("content-length").and_then(|value| value.parse::<u64>().ok()) {
        reply = reply.content_length(length);
    }
    if let Some(range) = header("content-range") {
        reply = reply
            .header("content-range", range)
            .map_err(|_| FastApiError::unhandled())?;
    }
    Ok(AttachmentDownload::Stream(reply))
}
