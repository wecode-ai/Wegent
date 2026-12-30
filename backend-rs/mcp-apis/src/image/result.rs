// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist provider images on the authenticated subtask. Return a stable
//! attachment address and a separately signed, short-lived download URL.
use super::generate::read_body;
use base64::Engine;
use serde_json::{Value, json};
use wegent_attachment_links::{
    attachment_block::build_attachment_download_url, random_nonce, sign_attachment_token,
};
use wegent_attachments::upload;
use wegent_backend_config::public_base_url;
use wegent_identity::task_token::TaskTokenIdentity;

fn unavailable<T>(_: T) -> String {
    "Could not save generated image".into()
}

fn extension(mime: &str) -> Result<&str, String> {
    match mime.trim() {
        "image/jpeg" => Ok("jpeg"),
        "image/jpg" => Ok("jpg"),
        "image/png" => Ok("png"),
        "image/gif" => Ok("gif"),
        "image/webp" => Ok("webp"),
        _ => Err("Unsupported generated image format".into()),
    }
}

pub(super) fn result_format(request: &Value, default_format: &str) -> String {
    match request["output_format"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some("jpg") => "jpeg".to_owned(),
        Some(value) => value.to_owned(),
        None => default_format.to_owned(),
    }
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn upload_one(
    mysql: &brz_mysql::MysqlService,
    image_http: &brz_http::Client,
    attachment_upload: &std::sync::Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
    auth: &TaskTokenIdentity,
    index: usize,
    item: &Value,
    format: &str,
    size: &Value,
) -> Result<i64, String> {
    let url = item["url"].as_str().filter(|s| !s.is_empty());
    let limit = usize::try_from(upload::max_file_size()).unwrap_or(0);
    let (bytes, ext, source) = if let Some(url) = url.filter(|u| !u.starts_with("data:")) {
        let response = image_http
            .get(url)
            .map_err(unavailable)?
            .timeout(std::time::Duration::from_secs(60))
            .send()
            .await
            .map_err(unavailable)?;
        if !response.status().is_success() {
            return Err("Could not download generated image".into());
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .unwrap_or("image/jpeg")
            .split(';')
            .next()
            .unwrap_or("");
        let ext = extension(mime)?.to_owned();
        (read_body(response, limit).await?, ext, Some(url))
    } else {
        let (encoded, ext) = if let Some(uri) = url {
            let (mime, encoded) = uri[5..]
                .split_once(";base64,")
                .ok_or("Invalid image data URL")?;
            (encoded, extension(mime)?.to_owned())
        } else {
            let mime = format!("image/{format}");
            (
                item["b64_json"].as_str().ok_or("Missing image data")?,
                extension(&mime)?.to_owned(),
            )
        };
        if encoded.len() > limit.saturating_add(2).saturating_mul(4) / 3 {
            return Err("Image exceeds the attachment limit".into());
        }
        (
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(unavailable)?,
            ext,
            None,
        )
    };
    let filename = format!("image_{}_{}_{index}.{ext}", auth.task_id, auth.subtask_id);
    let id = upload::upload_with_metadata(
        wegent_attachments::UploadServices {
            mysql,
            attachment_upload,
        },
        auth.user_id,
        &filename,
        &bytes,
        auth.subtask_id,
        None,
        Some(json!({"image_url":source,"image_size":size})),
    )
    .await
    .map_err(unavailable)?;
    Ok(id)
}

async fn public_url(auth_config: &crate::config::AuthConfig, id: i64) -> Result<String, String> {
    let issued = chrono::Utc::now();
    let nonce = random_nonce();
    let token = sign_attachment_token(auth_config, id, chrono::Duration::hours(1), issued, nonce)
        .map_err(unavailable)?;
    Ok(format!(
        "{}/api/attachments/download/shared?token={token}",
        public_base_url().trim().trim_end_matches('/')
    ))
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn persist(
    mysql: &brz_mysql::MysqlService,
    auth_config: &crate::config::AuthConfig,
    image_http: &brz_http::Client,
    attachment_upload: &std::sync::Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
    auth: &TaskTokenIdentity,
    request: &Value,
    response: &Value,
    default_format: &str,
) -> Result<Value, String> {
    let entries = response["data"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or("No images generated")?;
    let size = request.get("size").unwrap_or(&response["size"]);
    let format = result_format(request, default_format);
    let mut images = Vec::new();
    let mut urls = Vec::new();
    let mut downloads = Vec::new();
    let mut ids = Vec::new();
    for (index, item) in entries
        .iter()
        .filter(|v| v.is_object())
        .take(10)
        .enumerate()
    {
        if !crate::json_compat::python_truthy(&item["url"])
            && !crate::json_compat::python_truthy(&item["b64_json"])
        {
            continue;
        }
        let id = upload_one(
            mysql,
            image_http,
            attachment_upload,
            auth,
            index,
            item,
            &format,
            size,
        )
        .await?;
        let url = build_attachment_download_url(id);
        let download = public_url(auth_config, id).await?;
        images.push(json!({"url":download,"attachment_url":url,"size":size,"attachment_id":id,"expires_in_seconds":3600}));
        urls.push(url);
        downloads.push(download);
        ids.push(id);
    }
    if images.is_empty() {
        return Err("No valid images generated".into());
    }
    let block = format!("image-{}", &crate::socketio_emit::uuid4_hex()[..8]);
    let timestamp = chrono::Utc::now().timestamp_millis();
    let model = if crate::json_compat::python_truthy(&response["model"]) {
        &response["model"]
    } else {
        &request["model"]
    };
    let block = json!({"id":block,"type":"image","status":"done","is_placeholder":false,"image_urls":urls,"image_download_urls":downloads,"image_download_url_expires_in_seconds":3600,"image_attachment_ids":ids,"image_count":images.len(),"timestamp":timestamp});
    Ok(
        json!({"type":"images","succ":1,"status":"completed","message":"Image generation completed","model":model,"images":images,"persisted":true,"result_data":{"value":"Image generation completed","blocks":[block],"usage":response["usage"]}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filenames_only_use_image_extensions() {
        assert_eq!(extension("image/png").unwrap(), "png");
        assert!(extension("image/../../x").is_err());
    }

    #[test]
    fn result_format_uses_provider_default_and_allows_an_override() {
        assert_eq!(result_format(&json!({}), "png"), "png");
        assert_eq!(result_format(&json!({}), "jpeg"), "jpeg");
        assert_eq!(
            result_format(&json!({"output_format":"webp"}), "jpeg"),
            "webp"
        );
        assert_eq!(
            result_format(&json!({"output_format":"jpg"}), "png"),
            "jpeg"
        );
    }
}
