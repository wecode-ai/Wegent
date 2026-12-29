// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Delivery object storage (`app/services/delivery/storage.py`).
//!
//! The source `delivery_storage` singleton lazily builds one MinIO/S3 client
//! — sharing the `ATTACHMENT_S3_*` endpoint, credentials, and region but the
//! dedicated `DELIVERY_S3_BUCKET` — and, on the first object access, probes
//! the bucket (`HEAD /{bucket}`) and creates it (`PUT /{bucket}`) when it is
//! absent. Later reads issue only the object fetch (`GET /{bucket}/{key}`).
//! The built client is retained for the process lifetime, so the bucket probe
//! runs once per process rather than once per request.
//!
//! Only the reads the Rust-owned routes need are ported: `get_bytes` and the
//! `download_url` presigned `GET`. A missing object (`NoSuchKey`) is retried
//! once and then reported as `DeliveryObjectNotFoundError`; an unconfigured or
//! otherwise failing store is `DeliveryStorageUnavailableError`. The callers
//! render both as their unhandled 500.
//!
//! The storage transport is the shared process-lifetime outbound client
//! (`AppState::attachment_http`); the source `Minio` client likewise reuses
//! its urllib3 pool.
use tokio::sync::OnceCell;

use brz_http::Client as HttpClient;

use wegent_storage::minio_client::{self, MinioConfig};
use wegent_storage::{encode_object_path, s3_presign, s3_signing};

/// `settings.DELIVERY_S3_BUCKET` default.
const DEFAULT_BUCKET: &str = "wegent-deliveries";

/// `DeliveryStorage.download_url`'s default lifetime (900 seconds).
pub const DOWNLOAD_URL_EXPIRES_SECONDS: u64 = 900;

/// Concurrent callers share initialization. A cancelled or failed probe
/// leaves the cell empty so that the next caller can try again.
static BUCKET_READY: OnceCell<()> = OnceCell::const_new();

/// The first attachment reader owns the process-wide bucket probe. Let the
/// session scheduler order cold readers before any of them enters OnceCell.
pub(crate) async fn bucket_init_checkpoint<S: ToString>(_stream: impl FnOnce() -> S) {}

/// One delivery object read's outcome.
pub enum DeliveryReadError {
    /// `DeliveryObjectNotFoundError` (the `NoSuchKey` branch).
    NotFound,
    /// The object exceeded the caller's byte budget while streaming.
    TooLarge,
    /// `DeliveryStorageUnavailableError` or an unconfigured store.
    Unavailable,
}

/// `DeliveryStorage.client`: the shared `ATTACHMENT_S3_*` endpoint and
/// credentials with the dedicated delivery bucket. `None` when the endpoint or
/// credentials are absent (the source raises `MinIO credentials are not
/// configured`).
fn config_from_env() -> Option<MinioConfig> {
    let mut config = MinioConfig::from_env()?;
    config.bucket = crate::config::env_or_dotenv("DELIVERY_S3_BUCKET")
        .filter(|bucket| !bucket.is_empty())
        .unwrap_or_else(|| DEFAULT_BUCKET.to_string());
    Some(config)
}

pub async fn write_attachment(
    client: &impl minio_client::MinioHttp,
    key: &str,
    bytes: &[u8],
    mime: &str,
) -> Result<(), DeliveryReadError> {
    let config = ready_config(client).await?;
    minio_client::put_object_with_content_type(client, &config, key, bytes, mime)
        .await
        .map_err(|_| DeliveryReadError::Unavailable)
}

/// Write a new object without overwriting an active delivery revision.
pub async fn write_object(
    client: &HttpClient,
    key: &str,
    bytes: &[u8],
) -> Result<(), DeliveryReadError> {
    let config = ready_config(client).await?;
    minio_client::put_object(client, &config, key, bytes)
        .await
        .map_err(|_| DeliveryReadError::Unavailable)
}

/// Remove abandoned staging objects or objects superseded by a committed save.
pub async fn delete_object(
    client: &impl minio_client::MinioHttp,
    key: &str,
) -> Result<(), DeliveryReadError> {
    let config = ready_config(client).await?;
    minio_client::delete_object(client, &config, key)
        .await
        .map_err(|_| DeliveryReadError::Unavailable)
}

/// `DeliveryStorage.get_bytes(object_key)`: ensure the bucket once per process,
/// then read the object, retrying once on a missing key.
pub async fn read_object(
    client: &impl minio_client::MinioHttp,
    key: &str,
) -> Result<Vec<u8>, DeliveryReadError> {
    read_object_limited(client, key, usize::MAX).await
}

/// Bound reads at the HTTP stream, including retries and chunked responses.
pub async fn read_object_limited(
    client: &impl minio_client::MinioHttp,
    key: &str,
    limit: usize,
) -> Result<Vec<u8>, DeliveryReadError> {
    let config = ready_config(client).await?;
    match minio_client::get_object_limited(client, &config, key, limit).await {
        Ok(bytes) => Ok(bytes),
        // `except S3Error as exc: if exc.code != "NoSuchKey": raise` — the
        // source retries the read once before `DeliveryObjectNotFoundError`.
        Err(minio_client::StorageError::NotFound) => {
            match minio_client::get_object_limited(client, &config, key, limit).await {
                Ok(bytes) => Ok(bytes),
                Err(minio_client::StorageError::TooLarge) => Err(DeliveryReadError::TooLarge),
                Err(_) => Err(DeliveryReadError::NotFound),
            }
        }
        Err(minio_client::StorageError::TooLarge) => Err(DeliveryReadError::TooLarge),
        Err(minio_client::StorageError::Unavailable) => Err(DeliveryReadError::Unavailable),
    }
}

/// `DeliveryStorage.download_url(object_key, expires_seconds=900)`: the
/// singleton's lazy `client` construction (bucket probe on first use), then a
/// MinIO SigV4 presigned `GET` URL.
pub async fn download_url(client: &HttpClient, key: &str) -> Result<String, DeliveryReadError> {
    let config = ready_config(client).await?;
    Ok(presigned_get_url(
        &config,
        key,
        &s3_signing::amz_timestamp_now(),
        DOWNLOAD_URL_EXPIRES_SECONDS,
    ))
}

/// `minio-py`'s `presigned_get_object` URL for `GET /{bucket}/{key}`: the
/// canonical path keeps a `/`-preserving object key and the SigV4 query
/// carries the 900-second lifetime.
pub(crate) fn presigned_get_url(
    config: &MinioConfig,
    object_key: &str,
    amz_date: &str,
    expires_seconds: u64,
) -> String {
    let uri = format!(
        "/{}/{}",
        s3_presign::uri_encode(&config.bucket, true),
        encode_object_path(object_key)
    );
    s3_presign::presign(
        config.scheme(),
        config.host(),
        "GET",
        &uri,
        &config.access_key,
        &config.secret_key,
        &config.region,
        amz_date,
        expires_seconds,
    )
}

async fn ready_config(
    client: &impl minio_client::MinioHttp,
) -> Result<MinioConfig, DeliveryReadError> {
    let config = config_from_env().ok_or(DeliveryReadError::Unavailable)?;
    ensure_bucket(&BUCKET_READY, client, &config).await?;
    Ok(config)
}

async fn ensure_bucket(
    ready: &OnceCell<()>,
    client: &impl minio_client::MinioHttp,
    config: &MinioConfig,
) -> Result<(), DeliveryReadError> {
    ready
        .get_or_try_init(|| minio_client::ensure_or_create_bucket(client, config))
        .await
        .map(|_| ())
        .map_err(|_| DeliveryReadError::Unavailable)
}

pub(crate) fn max_bytes() -> usize {
    crate::config::env_or_dotenv("DELIVERY_MAX_ASSET_SIZE_MB")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2048)
        .saturating_mul(1024 * 1024)
}

pub(crate) type DownloadStream = std::pin::Pin<
    Box<dyn futures_util::Stream<Item = std::io::Result<brz_http_server::Bytes>> + Send>,
>;

// Poll the upstream only when the downstream is ready. Returning an error breaks
// a partial response rather than treating an oversized or failed download as EOF.
fn download_stream(response: brz_http::Response, limit: usize) -> DownloadStream {
    Box::pin(futures_util::stream::try_unfold(
        (response, limit),
        |(mut response, remaining)| async move {
            while let Some(chunk) = response.chunk().await.map_err(std::io::Error::other)? {
                if chunk.is_empty() {
                    continue;
                }
                let remaining = remaining.checked_sub(chunk.len()).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "Object exceeds download limit",
                    )
                })?;
                return Ok(Some((chunk, (response, remaining))));
            }
            Ok(None)
        },
    ))
}

pub(crate) async fn inline_content(
    http: &impl minio_client::MinioHttp,
    key: &str,
    name: &str,
    mime: Option<&str>,
) -> Result<brz_http_server::HttpResponse<DownloadStream>, crate::http_compat::FastApiError> {
    use crate::{http_compat::FastApiError, loop_item_attachments::content_disposition};
    use brz_http_server::HttpResponse;
    use wegent_http_compat::content_type::content_type_value;
    let limit = max_bytes();
    let config = ready_config(http)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let open = || minio_client::open_object(http, &config, key, limit);
    let response = match open().await {
        Err(minio_client::StorageError::NotFound) => open().await,
        result => result,
    }
    .map_err(|_| FastApiError::unhandled())?;
    let mime = content_type_value(
        mime.filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream"),
    );
    HttpResponse::new(download_stream(response, limit))
        .header("content-type", mime.as_ref())
        .and_then(|r| r.header("content-disposition", &content_disposition(name)))
        .map_err(|_| FastApiError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    async fn bucket_server(
        statuses: &'static [u16],
    ) -> (MinioConfig, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = MinioConfig {
            endpoint: format!("http://{}", listener.local_addr().unwrap()),
            access_key: "fixture".into(),
            secret_key: "fixture".into(),
            bucket: "delivery".into(),
            region: "us-east-1".into(),
        };
        let task = tokio::spawn(async move {
            let mut lines = Vec::new();
            for status in statuses {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                lines.push(line);
                loop {
                    let mut header = String::new();
                    if stream.read_line(&mut header).await.unwrap() == 0 || header == "\r\n" {
                        break;
                    }
                }
                stream.get_mut().write_all(format!("HTTP/1.1 {status} Reply\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            }
            lines
        });
        (config, task)
    }

    #[tokio::test]
    async fn download_yields_before_eof_and_fails_before_emitting_excess_bytes() {
        use futures_util::StreamExt;
        use tokio::time::{Duration, timeout};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let (send, next) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            let socket = reader.get_mut();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n")
                .await
                .unwrap();
            next.await.unwrap();
            socket.write_all(b"1\r\nd\r\n0\r\n\r\n").await.unwrap();
        });
        let reply = HttpClient::new().get(&url).unwrap().send().await.unwrap();
        let mut stream = download_stream(reply, 3);
        let first = timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("waiting for the first chunk")
            .unwrap()
            .unwrap();
        assert_eq!(&first[..], b"abc");
        send.send(()).unwrap();
        assert_eq!(
            stream.next().await.unwrap().unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn concurrent_first_operations_share_one_bucket_probe() {
        let (config, server) = bucket_server(&[200]).await;
        let ready = OnceCell::new();
        let client = HttpClient::new();
        let probe = || ensure_bucket(&ready, &client, &config);
        let (a, b, c) = tokio::join!(probe(), probe(), probe());
        assert!(a.is_ok() && b.is_ok() && c.is_ok() && probe().await.is_ok());
        assert_eq!(server.await.unwrap(), ["HEAD /delivery HTTP/1.1\r\n"]);
    }

    #[tokio::test]
    async fn failed_probe_is_retried_and_only_missing_buckets_are_created() {
        let (config, server) = bucket_server(&[403, 404, 200]).await;
        let ready = OnceCell::new();
        let client = HttpClient::new();
        assert!(ensure_bucket(&ready, &client, &config).await.is_err());
        assert!(!ready.initialized());
        assert!(ensure_bucket(&ready, &client, &config).await.is_ok());
        assert_eq!(
            server.await.unwrap(),
            [
                "HEAD /delivery HTTP/1.1\r\n",
                "HEAD /delivery HTTP/1.1\r\n",
                "PUT /delivery HTTP/1.1\r\n"
            ]
        );
    }
}
