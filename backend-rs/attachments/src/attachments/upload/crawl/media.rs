// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    AttachmentState, Duration, Error, Page, SessionUser, StatusCode, Value, absolute,
    import_failed, invalid, json,
};
use crate::{ExternalAttachmentUploadRequest, ImageUploadRequest};

pub(super) fn filename(name: &str, suffix: &str) -> String {
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = safe.trim();
    let base = if name.is_empty() {
        "external-web-video"
    } else {
        name
    };
    format!("{}{suffix}", base.chars().take(120).collect::<String>())
}

fn failure(message: &str) -> Error {
    Error::detail(StatusCode::BAD_GATEWAY, message)
}

pub(in crate::attachments::upload) async fn download(
    client: &brz_http::Client,
    raw: &str,
    video: bool,
) -> Result<(String, Vec<u8>), Error> {
    let mut url = absolute(raw)
        .ok_or_else(|| invalid("External web media URL must be an absolute HTTP(S) URL"))?;
    let limit = if video {
        crate::config::env_or_dotenv("MAX_UPLOAD_VIDEO_FILE_SIZE_MB")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(1024)
            .saturating_mul(1024 * 1024)
    } else {
        10 * 1024 * 1024 - 1
    };
    let allowed = crate::config::env_or_dotenv("WEB_CONTENT_ALLOWED_MEDIA_HOSTS")
        .filter(|s| !s.trim().is_empty())
        .map(|s| serde_json::from_str::<Vec<String>>(&s))
        .transpose()
        .map_err(|_| import_failed())?
        .unwrap_or_default();
    for _ in 0..=20 {
        if (video
            && !allowed.is_empty()
            && !allowed.iter().any(|s| Some(s.as_str()) == url.host_str()))
            || !wegent_network_policy::url_ssrf::validate_url_for_ssrf(url.as_str()).await
        {
            return Err(invalid("External web media host is not allowed"));
        }
        let mut response = client
            .get(url.as_str())
            .map_err(|_| import_failed())?
            .timeout(Duration::from_secs(if video { 180 } else { 15 }))
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    failure("External web video download timed out")
                } else {
                    failure("External web video download failed")
                }
            })?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(import_failed)?;
            url = url.join(location).map_err(|_| import_failed())?;
            continue;
        }
        if !response.status().is_success() {
            return Err(failure(&format!(
                "External web video download failed with status {}",
                response.status().as_u16()
            )));
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .unwrap_or_default()
            .to_owned();
        if !video && !matches!(mime.as_str(), "image/jpeg" | "image/png" | "image/gif") {
            return Err(invalid("unsupported_media_type"));
        }
        let too_large = || {
            invalid(if video {
                "External web video file size exceeds maximum limit"
            } else {
                "image_too_large"
            })
        };
        if response.content_length().is_some_and(|n| n > limit as u64) {
            return Err(too_large());
        }
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await.map_err(|_| import_failed())? {
            if chunk.len() > limit.saturating_sub(bytes.len()) {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err(failure("External web video download returned empty body"));
        }
        return Ok((mime, bytes));
    }
    Err(import_failed())
}

pub(super) async fn import(
    state: &AttachmentState,
    user: &SessionUser,
    page: &mut Page,
) -> Result<Option<(String, Value)>, Error> {
    if let Some(images) = page.data["image_urls"].as_array_mut() {
        for image in images {
            let url = image["url"].as_str().unwrap_or_default();
            let pid = match download(&state.generated_video_http, url, false).await {
                Ok((mime, content)) => {
                    state
                        .attachment_upload
                        .upload_image_pid(ImageUploadRequest {
                            filename: url
                                .split(['?', '#'])
                                .next()
                                .unwrap_or_default()
                                .trim_end_matches('/')
                                .rsplit('/')
                                .next()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("image.jpg"),
                            content: &content,
                            mime_type: &mime,
                            preferences: &user.preferences,
                        })
                        .await
                }
                Err(error) => {
                    let code = match error.detail_message() {
                        Some("image_too_large") => "image_too_large",
                        Some("unsupported_media_type") => "unsupported_media_type",
                        _ => "upload_failed",
                    };
                    image["pid_status"] = json!("failed");
                    image["pid_error"] = json!(code);
                    continue;
                }
            };
            if let Some(pid) = pid {
                image["pid"] = json!(pid.pid);
                image["pid_status"] = json!("ready")
            } else {
                image["pid_status"] = json!("failed");
                image["pid_error"] = json!("upload_failed")
            }
        }
    }
    let Some(video) = page.video.as_deref() else {
        return Ok(None);
    };
    let (_, content) = match download(&state.generated_video_http, video, true).await {
        Err(e) if e.status() == StatusCode::BAD_GATEWAY && page.fallback.is_some() => {
            download(
                &state.generated_video_http,
                page.fallback.as_deref().unwrap_or_default(),
                true,
            )
            .await?
        }
        result => result?,
    };
    let name = filename(&page.name, ".mp4");
    let upload = state
        .attachment_upload
        .store_external_attachment(ExternalAttachmentUploadRequest {
            filename: &name,
            content: &content,
            mime_type: "video/mp4",
            user_id: i64::from(user.id),
        })
        .await
        .map_err(|_| import_failed())?;
    let fid = upload
        .type_data
        .get("fid")
        .or_else(|| upload.type_data.get("weibo_video_upload")?.get("media_id"))
        .filter(|v| !v.is_null())
        .ok_or_else(import_failed)?;
    let metadata = json!({
        "original_filename":name,"file_extension":".mp4","file_size":content.len(),"mime_type":"video/mp4",
        "storage_backend":state.attachment_upload.video_metadata_storage_backend(),"fid":fid,
        "source":"external_web_content","external_media_type":"video",
        "external_source_url":page.data["external_source_url"],"site":page.data["site"],"cover_url":page.data["cover_url"]
    });
    Ok(Some((name, metadata)))
}
