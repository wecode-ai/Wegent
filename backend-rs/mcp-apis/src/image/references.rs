// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve owner-scoped attachments, data URLs, and public reference URLs.
//! GPT Image multipart uploads are fetched here with SSRF validation on every
//! redirect and without provider credentials.
use base64::Engine;
use brz_mysql::Mysql;
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use url::Url;
use wegent_attachments::context_store::{SubtaskContextRow, is_image_context};
use wegent_task_store::task_store_listing::full_subtask_context_columns;

const MAX_REFERENCE_BYTES: usize = 50 * 1024 * 1024;
const MAX_TOTAL_REFERENCE_BYTES: usize = 128 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const REFERENCE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Input {
    Id(i64),
    Text(String),
}

enum Reference {
    Remote(String),
    Data(Vec<u8>, String),
    Attachment(i64, String),
}

pub(super) struct ResolvedReference {
    value: String,
    mime: String,
    bytes: Option<Vec<u8>>,
}

impl ResolvedReference {
    pub(super) fn remote(value: String) -> Self {
        Self {
            value,
            mime: String::new(),
            bytes: None,
        }
    }

    pub(super) fn into_value(self) -> Value {
        Value::String(self.value)
    }
}

pub(super) struct FilePart {
    pub(super) bytes: Vec<u8>,
    pub(super) mime: String,
}

fn extension(value: &str) -> String {
    let value = value.trim_start_matches('.').to_ascii_lowercase();
    if value == "jpg" { "jpeg".into() } else { value }
}

fn validate(config: &Value, refs: &[Reference]) -> Result<(), String> {
    if refs.is_empty() {
        return Ok(());
    }
    let caps = &config["capabilities"];
    if caps["supports_image_input"] == false {
        return Err("This model does not support reference images".into());
    }
    if let Some(limit) = caps["max_reference_images"]
        .as_i64()
        .or_else(|| config["max_reference_images"].as_i64())
        && limit >= 0
        && refs.len() as i64 > limit
    {
        return Err(format!(
            "Too many reference images: {} > {limit}",
            refs.len()
        ));
    }
    if let Some(formats) = caps["image_formats"]
        .as_array()
        .filter(|values| !values.is_empty())
    {
        for reference in refs {
            if let Reference::Attachment(_, ext) = reference
                && !ext.is_empty()
                && !formats
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|allowed| extension(allowed) == extension(ext))
            {
                return Err(format!(
                    "Unsupported reference image format: {}",
                    ext.trim_start_matches('.').to_ascii_lowercase()
                ));
            }
        }
    }
    Ok(())
}

pub(super) async fn resolve(
    mysql: &impl Mysql,
    user: i64,
    config: &Value,
    inputs: Vec<Input>,
) -> Result<Vec<ResolvedReference>, String> {
    // Image model configuration caps the number of reference images at 20.
    let mut refs = Vec::new();
    let columns = full_subtask_context_columns();
    for input in inputs {
        let value = match input {
            Input::Id(id) => id.to_string(),
            Input::Text(text) => text,
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if refs.len() == 20 {
            return Err("Too many reference images".into());
        }
        if value.starts_with("data:") {
            let (bytes, mime) = decode_data_url(value)?;
            refs.push(Reference::Data(bytes, mime));
            continue;
        }
        if value.starts_with("http://") || value.starts_with("https://") {
            parse_remote_url(value)?;
            refs.push(Reference::Remote(value.to_owned()));
            continue;
        }
        let id = value
            .parse::<i64>()
            .ok()
            .filter(|_| value.bytes().all(|byte| byte.is_ascii_digit()))
            .ok_or("Invalid reference image: use an attachment ID, HTTP/HTTPS URL, or data URL")?;
        let sql = format!(
            "SELECT {columns} FROM subtask_contexts WHERE subtask_contexts.id = {id} AND subtask_contexts.user_id = {user} AND subtask_contexts.context_type = 'attachment' LIMIT 1"
        );
        let row: SubtaskContextRow = mysql
            .fetch_optional(sql, ())
            .await
            .map_err(|_| "Image generation context unavailable")?
            .ok_or_else(|| format!("Reference attachment not found: {value}"))?;
        if !row.mime_type().starts_with("image/") {
            return Err(format!("Attachment {value} is not a image attachment"));
        }
        refs.push(Reference::Attachment(id, row.file_extension()));
    }
    validate(config, &refs)?;

    let mut images = Vec::with_capacity(refs.len());
    let mut remaining = MAX_TOTAL_REFERENCE_BYTES;
    for reference in refs {
        let image = match reference {
            Reference::Remote(value) => {
                let size = value.len();
                consume_budget(&mut remaining, size, "Reference images are too large")?;
                ResolvedReference::remote(value)
            }
            Reference::Data(bytes, mime) => {
                check_reference_size(bytes.len())?;
                consume_budget(
                    &mut remaining,
                    bytes.len(),
                    "Reference images are too large",
                )?;
                ResolvedReference {
                    value: data_url(&mime, &bytes),
                    mime,
                    bytes: Some(bytes),
                }
            }
            Reference::Attachment(id, _) => {
                let sql = format!(
                    "SELECT {columns} FROM subtask_contexts WHERE subtask_contexts.id = {id}"
                );
                let row: SubtaskContextRow = mysql
                    .fetch_optional::<_, _, SubtaskContextRow>(sql, ())
                    .await
                    .map_err(|_| "Image generation context unavailable")?
                    .filter(|row| {
                        i64::from(row.user_id) == user
                            && is_image_context(row)
                            && row
                                .image_base64
                                .as_ref()
                                .is_some_and(|data| !data.is_empty())
                    })
                    .ok_or_else(|| {
                        format!("Reference attachment {id} has no readable image data")
                    })?;
                let mime = row.mime_type();
                let encoded = row.image_base64.unwrap_or_default();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| format!("Reference attachment {id} has invalid image data"))?;
                check_reference_size(bytes.len())?;
                consume_budget(
                    &mut remaining,
                    bytes.len(),
                    "Reference images are too large",
                )?;
                ResolvedReference {
                    value: data_url(&mime, &bytes),
                    mime,
                    bytes: Some(bytes),
                }
            }
        };
        images.push(image);
    }
    Ok(images)
}

fn consume_budget(remaining: &mut usize, size: usize, message: &str) -> Result<(), String> {
    if size > *remaining {
        return Err(message.into());
    }
    *remaining -= size;
    Ok(())
}

fn check_reference_size(size: usize) -> Result<(), String> {
    if size > MAX_REFERENCE_BYTES {
        Err("Reference image is too large".into())
    } else {
        Ok(())
    }
}

pub(super) async fn files(
    client: &brz_http::Client,
    images: Vec<ResolvedReference>,
) -> Result<Vec<FilePart>, String> {
    let mut remaining = MAX_TOTAL_REFERENCE_BYTES;
    let mut files = Vec::with_capacity(images.len());
    for image in images {
        let (bytes, mime) = if let Some(bytes) = image.bytes {
            (bytes, image.mime)
        } else {
            fetch_remote_reference(client, &image.value).await?
        };
        check_reference_size(bytes.len())?;
        consume_budget(
            &mut remaining,
            bytes.len(),
            "Reference images are too large",
        )?;
        files.push(FilePart { bytes, mime });
    }
    Ok(files)
}

fn parse_remote_url(value: &str) -> Result<Url, String> {
    let has_credentials = value
        .split_once("://")
        .and_then(|(_, rest)| rest.split('/').next())
        .is_some_and(|authority| authority.contains('@'));
    let url = Url::parse(value).map_err(|_| "Invalid reference image URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || has_credentials
    {
        return Err("Reference image URL must use HTTP or HTTPS without credentials".into());
    }
    Ok(url)
}

async fn fetch_remote_reference(
    client: &brz_http::Client,
    raw: &str,
) -> Result<(Vec<u8>, String), String> {
    let mut current = parse_remote_url(raw)?;
    for hop in 0..=MAX_REDIRECTS {
        if !wegent_network_policy::url_ssrf::validate_url_for_ssrf(current.as_str()).await {
            return Err("Reference image URL is not allowed".into());
        }
        let response = reference_request(client, &current)?
            .send()
            .await
            .map_err(|_| "Reference image request failed")?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECTS {
                return Err("Reference image has too many redirects".into());
            }
            let location = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
                .ok_or("Reference image redirect is missing location")?;
            current = current
                .join(location)
                .map_err(|_| "Invalid reference image redirect")?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("Reference image request failed ({status})"));
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        let mime = content_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !mime.starts_with("image/") {
            return Err("Reference URL did not return an image".into());
        }
        if let Some(length) = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
        {
            let length = length
                .parse::<usize>()
                .map_err(|_| "Reference image has an invalid Content-Length")?;
            check_reference_size(length)?;
        }
        return Ok((read_limited(response, MAX_REFERENCE_BYTES).await?, mime));
    }
    unreachable!("bounded reference redirects")
}

fn reference_request(
    client: &brz_http::Client,
    url: &Url,
) -> Result<brz_http::RequestBuilder, String> {
    client
        .get(url.clone())
        .map_err(|_| "Invalid reference image URL".into())
        .map(|request| request.timeout(REFERENCE_TIMEOUT))
}

async fn read_limited(mut response: brz_http::Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Reference image request failed")?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err("Reference image is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn decode_data_url(value: &str) -> Result<(Vec<u8>, String), String> {
    let body = value
        .strip_prefix("data:")
        .ok_or("Invalid reference image data URL")?;
    let (metadata, encoded) = body
        .split_once(',')
        .ok_or("Invalid reference image data URL")?;
    let mut parts = metadata.split(';');
    let mime = parts
        .next()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("image/png")
        .to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return Err("Reference image data URL must contain an image".into());
    }
    let is_base64 = parts.any(|part| part.eq_ignore_ascii_case("base64"));
    let bytes = if is_base64 {
        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "Invalid reference image data URL")?
    } else {
        percent_decode(encoded)?
    };
    check_reference_size(bytes.len())?;
    Ok((bytes, mime))
}

fn percent_decode(value: &str) -> Result<Vec<u8>, String> {
    let input = value.as_bytes();
    let mut output = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            let hex = input
                .get(index + 1..index + 3)
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .ok_or("Invalid reference image data URL")?;
            output
                .push(u8::from_str_radix(hex, 16).map_err(|_| "Invalid reference image data URL")?);
            index += 3;
        } else {
            output.push(input[index]);
            index += 1;
        }
    }
    Ok(output)
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

pub(super) fn file_name(index: usize, mime: &str) -> String {
    let extension = match mime.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    };
    format!("reference-{}.{extension}", index + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_checks_precede_vision_reads() {
        let refs = [
            Reference::Attachment(3, ".JPG".into()),
            Reference::Attachment(4, ".png".into()),
        ];
        assert!(
            validate(
                &json!({"capabilities":{"image_formats":["jpeg",".PNG"]}}),
                &refs
            )
            .is_ok()
        );
        for config in [
            json!({"capabilities":{"supports_image_input":false}}),
            json!({"max_reference_images":1}),
            json!({"capabilities":{"image_formats":["jpg"]}}),
        ] {
            assert!(validate(&config, &refs).is_err());
        }
    }

    #[test]
    fn data_urls_decode_base64_and_percent_encoded_images() {
        assert_eq!(
            decode_data_url("data:image/png;base64,YQ==").unwrap(),
            (b"a".to_vec(), "image/png".into())
        );
        assert_eq!(
            decode_data_url("data:image/svg+xml,%3Csvg%3E").unwrap(),
            (b"<svg>".to_vec(), "image/svg+xml".into())
        );
        assert!(decode_data_url("data:text/plain,a").is_err());
    }

    #[test]
    fn reference_urls_accept_http_and_https_but_reject_credentials() {
        assert!(parse_remote_url("http://example.com/image.png").is_ok());
        assert!(parse_remote_url("https://example.com/image.png").is_ok());
        assert!(parse_remote_url("https://user@example.com/image.png").is_err());
        assert!(parse_remote_url("file:///tmp/image.png").is_err());
    }

    #[test]
    fn public_reference_requests_do_not_carry_provider_credentials() {
        let client = super::super::generate::client().unwrap();
        let url = parse_remote_url("https://example.com/image.png").unwrap();
        let request = reference_request(&client, &url).unwrap().build().unwrap();
        assert!(request.headers().is_empty());
        assert_eq!(request.url().host_str(), Some("example.com"));
    }

    #[tokio::test]
    async fn remote_reference_ssrf_is_rejected_before_fetch() {
        let error = fetch_remote_reference(
            &super::super::generate::client().unwrap(),
            "http://127.0.0.1/image.png",
        )
        .await
        .unwrap_err();
        assert_eq!(error, "Reference image URL is not allowed");
    }

    #[tokio::test]
    async fn all_ownership_checks_precede_ordered_image_resolution() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let db = MysqlRows::start(|sql| {
            let first = sql.contains("subtask_contexts.id = 3");
            let text = |value: &str| Cell::Text(value.to_owned());
            vec![
                ("subtask_contexts_id", Cell::I64(if first { 3 } else { 4 })),
                ("subtask_contexts_subtask_id", Cell::I64(1)),
                ("subtask_contexts_user_id", Cell::I32(7)),
                ("subtask_contexts_context_type", text("attachment")),
                ("subtask_contexts_name", text("test.png")),
                ("subtask_contexts_status", text("ready")),
                ("subtask_contexts_error_message", Cell::Null),
                ("subtask_contexts_binary_data", Cell::Bytes(vec![])),
                (
                    "subtask_contexts_image_base64",
                    text(if first { "YQ==" } else { "Yg==" }),
                ),
                ("subtask_contexts_extracted_text", Cell::Null),
                ("subtask_contexts_text_length", Cell::I32(0)),
                (
                    "subtask_contexts_type_data",
                    text(r#"{"mime_type":"image/png","file_extension":".png"}"#),
                ),
                ("subtask_contexts_created_at", Cell::Null),
                ("subtask_contexts_updated_at", Cell::Null),
            ]
        })
        .await;
        let images = resolve(
            &db.mysql,
            7,
            &json!({}),
            vec![Input::Text(" 3 ".into()), Input::Id(4)],
        )
        .await
        .unwrap();
        assert_eq!(
            images
                .into_iter()
                .map(ResolvedReference::into_value)
                .collect::<Vec<_>>(),
            [
                json!("data:image/png;base64,YQ=="),
                json!("data:image/png;base64,Yg==")
            ]
        );
        let queries = db.queries();
        assert_eq!(queries.len(), 4);
        assert!(queries[..2].iter().all(|query| {
            query.contains("user_id = 7 AND subtask_contexts.context_type = 'attachment' LIMIT 1")
        }));
        assert!(queries[2].ends_with("subtask_contexts.id = 3"));
        assert!(queries[3].ends_with("subtask_contexts.id = 4"));
        assert!(
            resolve(&db.mysql, 8, &json!({}), vec![Input::Id(3)])
                .await
                .is_err()
        );
    }

    #[test]
    fn multipart_file_names_follow_the_detected_image_type() {
        assert_eq!(file_name(0, "image/png"), "reference-1.png");
        assert_eq!(file_name(1, "image/jpeg"), "reference-2.jpg");
        assert_eq!(file_name(2, "image/webp"), "reference-3.webp");
    }

    #[tokio::test]
    async fn decoded_references_become_ordered_multipart_files() {
        let client = super::super::generate::client().unwrap();
        let files = files(
            &client,
            vec![
                ResolvedReference {
                    value: "data:image/png;base64,YQ==".into(),
                    mime: "image/png".into(),
                    bytes: Some(b"a".to_vec()),
                },
                ResolvedReference {
                    value: "data:image/jpeg;base64,Yg==".into(),
                    mime: "image/jpeg".into(),
                    bytes: Some(b"b".to_vec()),
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].bytes, b"a");
        assert_eq!(files[0].mime, "image/png");
        assert_eq!(files[1].bytes, b"b");
        assert_eq!(files[1].mime, "image/jpeg");
    }
}
