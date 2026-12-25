// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! MinIO single-part and bounded multipart uploads with shared SigV4 headers.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use brz_http::{Method, Response};
use futures_util::{StreamExt, TryStreamExt, stream};
use md5::{Digest, Md5};
use std::fmt::Write;

use crate::minio_client::{MinioConfig, MinioHttp, StorageError, object_request};
use crate::{encode_object_path, s3_presign::uri_encode, s3_signing};

pub(crate) const PART_BYTES: usize = 5 * 1024 * 1024;
const CONCURRENT_PARTS: usize = 3;

pub(crate) async fn put(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
    body: &[u8],
    content_type: &str,
) -> Result<(), StorageError> {
    let path = format!("/{}/{}", config.bucket, encode_object_path(key));
    let started = send(
        client,
        config,
        Method::POST,
        &format!("{path}?uploads="),
        None,
        Some(content_type),
    )
    .await?;
    let xml = started
        .text()
        .await
        .map_err(|_| StorageError::Unavailable)?;
    let upload_id = upload_id(&xml)?;
    let query = format!("uploadId={}", uri_encode(upload_id, true));
    let mut abort = PendingUpload(Some(signed_request(
        client,
        config,
        Method::DELETE,
        &format!("{path}?{query}"),
        None,
        None,
    )?));
    let result = complete(client, config, &path, &query, body).await;
    if result.is_ok() {
        abort.0.take();
    } else if let Some(request) = abort.0.take() {
        let _ = request.send().await;
    }
    result
}

struct PendingUpload(Option<brz_http::RequestBuilder>);

impl Drop for PendingUpload {
    fn drop(&mut self) {
        if let Some(request) = self.0.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                let _ = request.send().await;
            });
        }
    }
}

pub(crate) async fn put_single(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
    body: &[u8],
    content_type: &str,
) -> Result<(), StorageError> {
    let path = format!("/{}/{}", config.bucket, encode_object_path(key));
    send(
        client,
        config,
        Method::PUT,
        &path,
        Some(body),
        Some(content_type),
    )
    .await?;
    Ok(())
}

fn upload_id(xml: &str) -> Result<&str, StorageError> {
    xml.split_once("<UploadId>")
        .and_then(|(_, tail)| tail.split_once("</UploadId>"))
        .map(|(id, _)| id)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 2048
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=_-.".contains(&b))
        })
        .ok_or(StorageError::Unavailable)
}

async fn complete(
    client: &impl MinioHttp,
    config: &MinioConfig,
    path: &str,
    query: &str,
    body: &[u8],
) -> Result<(), StorageError> {
    let parts: Vec<String> = stream::iter(0..body.len().div_ceil(PART_BYTES))
        .map(|index| async move {
            let offset = index * PART_BYTES;
            let part = &body[offset..(offset + PART_BYTES).min(body.len())];
            let uri = format!("{path}?partNumber={}&{query}", index + 1);
            let response = send(client, config, Method::PUT, &uri, Some(part), None).await?;
            response
                .headers()
                .get("etag")
                .and_then(|value| value.to_str().ok())
                .map(|value| value.trim_matches('"'))
                .filter(|value| {
                    !value.is_empty()
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                })
                .map(str::to_owned)
                .ok_or(StorageError::Unavailable)
        })
        .buffered(CONCURRENT_PARTS)
        .try_collect()
        .await?;
    let xml = completion_xml(&parts);
    let response = send(
        client,
        config,
        Method::POST,
        &format!("{path}?{query}"),
        Some(xml.as_bytes()),
        Some("application/xml"),
    )
    .await?;
    let xml = response
        .text()
        .await
        .map_err(|_| StorageError::Unavailable)?;
    if xml.contains("<CompleteMultipartUploadResult") {
        Ok(())
    } else {
        Err(StorageError::Unavailable)
    }
}

fn completion_xml(parts: &[String]) -> String {
    let mut xml = String::from(
        r#"<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">"#,
    );
    for (index, etag) in parts.iter().enumerate() {
        write!(
            &mut xml,
            r#"<Part><PartNumber>{}</PartNumber><ETag>"{etag}"</ETag></Part>"#,
            index + 1
        )
        .expect("writing to a String cannot fail");
    }
    xml.push_str("</CompleteMultipartUpload>");
    xml
}

async fn send(
    client: &impl MinioHttp,
    config: &MinioConfig,
    method: Method,
    uri: &str,
    body: Option<&[u8]>,
    content_type: Option<&str>,
) -> Result<Response, StorageError> {
    let response = signed_request(client, config, method, uri, body, content_type)?
        .send()
        .await
        .map_err(|_| StorageError::Unavailable)?;
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(StorageError::Unavailable)
    }
}

fn signed_request(
    client: &impl MinioHttp,
    config: &MinioConfig,
    method: Method,
    uri: &str,
    body: Option<&[u8]>,
    content_type: Option<&str>,
) -> Result<brz_http::RequestBuilder, StorageError> {
    signed_object_request(client, config, method, uri, body, content_type, None)
}

/// CopyObject may report an error inside a successful HTTP response.
pub async fn copy_object(
    client: &impl MinioHttp,
    config: &MinioConfig,
    source: &str,
    target: &str,
) -> Result<(), StorageError> {
    let source = format!("/{}/{}", config.bucket, encode_object_path(source));
    let target = format!("/{}/{}", config.bucket, encode_object_path(target));
    let response = signed_object_request(
        client,
        config,
        Method::PUT,
        &target,
        None,
        None,
        Some(&source),
    )?
    .send()
    .await
    .map_err(|_| StorageError::Unavailable)?;
    if !response.status().is_success() {
        return Err(StorageError::Unavailable);
    }
    let xml = response
        .text()
        .await
        .map_err(|_| StorageError::Unavailable)?;
    if !xml.contains("<CopyObjectResult") || !xml.contains("<ETag>") {
        return Err(StorageError::Unavailable);
    }
    Ok(())
}

fn signed_object_request(
    client: &impl MinioHttp,
    config: &MinioConfig,
    method: Method,
    uri: &str,
    body: Option<&[u8]>,
    content_type: Option<&str>,
    copy_source: Option<&str>,
) -> Result<brz_http::RequestBuilder, StorageError> {
    let host = config.host();
    let url = format!("{}://{host}{uri}", config.scheme());
    let date = s3_signing::amz_timestamp_now();
    let bytes = body.unwrap_or_default();
    let over_tls = config.scheme() == "https";
    let hash = if over_tls {
        "UNSIGNED-PAYLOAD".to_owned()
    } else {
        s3_signing::hex_sha256(bytes)
    };
    let length = (!bytes.is_empty()).then(|| bytes.len().to_string());
    let md5 = (body.is_some()
        && (over_tls || (method == Method::POST && content_type == Some("application/xml"))))
    .then(|| STANDARD.encode(Md5::digest(bytes)));
    let mut signed_headers = vec![
        ("host", host),
        ("x-amz-content-sha256", hash.as_str()),
        ("x-amz-date", date.as_str()),
    ];
    signed_headers.extend(copy_source.map(|value| ("x-amz-copy-source", value)));
    signed_headers.extend(content_type.map(|value| ("content-type", value)));
    signed_headers.extend(length.as_deref().map(|value| ("content-length", value)));
    signed_headers.extend(md5.as_deref().map(|value| ("content-md5", value)));
    let signed = s3_signing::sign_headers(
        &config.access_key,
        &config.secret_key,
        &config.region,
        method.as_str(),
        uri,
        &date,
        &hash,
        &signed_headers,
    );
    let mut request = object_request(client, method.clone(), url, &config.bucket)
        .map_err(|_| StorageError::Unavailable)?
        .header("authorization", signed.authorization)
        .header("user-agent", "MinIO (Linux; x86_64) minio-py/7.2.20")
        .header("accept-encoding", "identity");
    for (name, value) in signed_headers {
        if name != "host" {
            request = request.header(name, value);
        }
    }
    if let Some(bytes) = body {
        request = request.body(bytes.to_vec());
    }
    if method == Method::POST && body.is_none() {
        request = request.header("content-length", "0");
    }
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn typed_put_signs_nonempty_length_and_keeps_the_original_media_type() {
        let config = MinioConfig {
            endpoint: "http://localhost:9000".into(),
            access_key: "test".into(),
            secret_key: "secret".into(),
            bucket: "files".into(),
            region: "us-east-1".into(),
        };
        let client = brz_http::Client::builder().build().unwrap();
        for (body, mime) in [
            (b"content".as_slice(), "image/png"),
            (b"<a/>".as_slice(), "application/xml"),
            (b"".as_slice(), "text/plain"),
        ] {
            let request = signed_request(
                &client,
                &config,
                Method::PUT,
                "/files/object",
                Some(body),
                Some(mime),
            )
            .ok()
            .expect("signed upload request")
            .build()
            .unwrap()
            .into_reqwest();
            let headers = request.headers();
            assert_eq!(headers["content-type"], mime);
            assert_eq!(headers["accept-encoding"], "identity");
            assert_eq!(
                headers["x-amz-content-sha256"],
                s3_signing::hex_sha256(body)
            );
            assert!(!headers.contains_key("content-md5"));
            let signed = if body.is_empty() {
                assert!(!headers.contains_key("content-length"));
                "content-type;host;x-amz-content-sha256;x-amz-date"
            } else {
                assert_eq!(headers["content-length"], body.len().to_string());
                "content-length;content-type;host;x-amz-content-sha256;x-amz-date"
            };
            assert!(
                headers["authorization"]
                    .to_str()
                    .unwrap()
                    .contains(&format!("SignedHeaders={signed},"))
            );
        }
        let tls = MinioConfig {
            endpoint: "https://localhost:9000".into(),
            ..config
        };
        for body in [b"".as_slice(), b"data".as_slice()] {
            let request = signed_request(
                &client,
                &tls,
                Method::PUT,
                "/files/object",
                Some(body),
                Some("image/png"),
            )
            .ok()
            .expect("signed TLS upload")
            .build()
            .unwrap()
            .into_reqwest();
            let headers = request.headers();
            assert_eq!(headers["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
            assert_eq!(headers["content-md5"], STANDARD.encode(Md5::digest(body)));
            assert_eq!(headers.contains_key("content-length"), !body.is_empty());
        }
    }

    #[test]
    fn parses_only_a_safe_upload_id_and_serializes_ordered_parts() {
        assert_eq!(
            upload_id("<UploadId>AZ+001/=</UploadId>").ok(),
            Some("AZ+001/=")
        );
        assert!(upload_id("<UploadId>&lt;</UploadId>").is_err());
        let xml = completion_xml(&["a1".into(), "b2".into()]);
        assert!(xml.contains(r#"<Part><PartNumber>1</PartNumber><ETag>"a1"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"b2"</ETag></Part>"#));
    }
}
