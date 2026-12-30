// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wework transcript archive object storage.
//!
//! Mirrors `app.services.wework_transcript_storage`: the process-lifetime
//! `wework_transcript_storage` singleton lazily builds one MinIO/S3 client and
//! probes the configured bucket (`HEAD /{bucket}`) before its first object
//! operation, then reads (`GET /{bucket}/{key}`), inspects
//! (`HEAD /{bucket}/{key}`), writes (`PUT /{bucket}/{key}`), or removes
//! (`DELETE /{bucket}/{key}`) one archive object. A missing object
//! (`NoSuchKey`) is the download endpoint's 404 `archive_not_found`; an
//! unconfigured or otherwise failing store is its 503
//! `transcript_storage_unavailable`.
//!
//! The storage client itself is the shared process-lifetime outbound transport
//! (`TranscriptState::archive_http`); the source's `Minio` client is likewise built
//! once and retained on the singleton.
use tokio::sync::OnceCell;

use wegent_storage::minio_client::MinioHttp;

use wegent_storage::minio_client::{self, MinioConfig};

/// `settings.WEWORK_TRANSCRIPT_S3_BUCKET` default.
const DEFAULT_BUCKET: &str = "wework-transcripts";

/// Whether the process has already probed the archive bucket. The source
/// caches the built `Minio` client on the module singleton, so `bucket_exists`
/// runs once per process rather than once per request; a failed probe is not
/// cached and is retried on the next operation.
static BUCKET_READY: OnceCell<()> = OnceCell::const_new();

/// One archive operation's outcome, mapped by the endpoints to `_translate`:
/// `NotFound` -> 404 `archive_not_found`, `Unavailable` -> 503
/// `transcript_storage_unavailable`.
pub enum ArchiveReadError {
    NotFound,
    Unavailable,
}

/// `WeworkTranscriptStorage.client`: the shared `ATTACHMENT_S3_*` endpoint and
/// credentials with the transcript bucket. `None` when the endpoint or
/// credentials are absent, which the source reports as `Wework transcript
/// object storage is unavailable`.
pub fn config_from_env() -> Option<MinioConfig> {
    let mut config = MinioConfig::from_env()?;
    let secure = crate::config::env_or_dotenv("ATTACHMENT_S3_USE_SSL")
        .map(|value| value.eq_ignore_ascii_case("true"))
        .unwrap_or(true);
    config.endpoint = format!(
        "{}://{}",
        if secure { "https" } else { "http" },
        config.host()
    );
    config.bucket = crate::config::env_or_dotenv("WEWORK_TRANSCRIPT_S3_BUCKET")
        .filter(|bucket| !bucket.is_empty())
        .unwrap_or_else(|| DEFAULT_BUCKET.to_string());
    Some(config)
}

/// The source singleton's lazy `bucket_exists` probe, run once per process
/// before the first object operation.
async fn ensure_bucket(
    client: &impl MinioHttp,
    config: &MinioConfig,
) -> Result<(), ArchiveReadError> {
    BUCKET_READY
        .get_or_try_init(|| minio_client::ensure_or_create_bucket(client, config))
        .await
        .map(|_| ())
        .map_err(|_| ArchiveReadError::Unavailable)
}

/// `WeworkTranscriptStorage.stream(object_key)`: ensure the bucket once per
/// process, then read the object. A `404` from the object store is the
/// `NoSuchKey` branch the source maps to `WeworkTranscriptStorageNotFoundError`.
pub async fn read_object(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
) -> Result<Vec<u8>, ArchiveReadError> {
    ensure_bucket(client, config).await?;
    match minio_client::get_object(client, config, key).await {
        Ok(bytes) => Ok(bytes),
        Err(minio_client::StorageError::NotFound) => Err(ArchiveReadError::NotFound),
        Err(minio_client::StorageError::Unavailable | minio_client::StorageError::TooLarge) => {
            Err(ArchiveReadError::Unavailable)
        }
    }
}

/// `WeworkTranscriptStorage.exists(object_key)`: `stat_object` reports whether
/// the archive object is still stored. A missing object is `false`; a failed
/// inspection is the endpoint's 503.
pub async fn object_exists(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
) -> Result<bool, ArchiveReadError> {
    ensure_bucket(client, config).await?;
    match minio_client::stat_object(client, config, key).await {
        Ok(()) => Ok(true),
        Err(minio_client::StorageError::NotFound) => Ok(false),
        Err(minio_client::StorageError::Unavailable | minio_client::StorageError::TooLarge) => {
            Err(ArchiveReadError::Unavailable)
        }
    }
}

/// `WeworkTranscriptStorage.put_stream(object_key, stream, size)`: store one
/// uploaded segment object. Every failure is the endpoint's 503.
pub async fn put_object(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
    body: &[u8],
) -> Result<(), ArchiveReadError> {
    ensure_bucket(client, config).await?;
    minio_client::put_transcript_object(client, config, key, body)
        .await
        .map_err(|_| ArchiveReadError::Unavailable)
}

/// `WeworkTranscriptStorage.delete(object_key)`: remove one obsolete segment
/// object. Every failure is a storage error; the pruner logs and continues.
pub async fn delete_object(
    client: &impl MinioHttp,
    config: &MinioConfig,
    key: &str,
) -> Result<(), ArchiveReadError> {
    ensure_bucket(client, config).await?;
    minio_client::delete_object(client, config, key)
        .await
        .map_err(|_| ArchiveReadError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn first_segment_creates_only_a_missing_bucket_and_retries_failed_initialization() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = MinioConfig {
            endpoint: format!("http://{}", listener.local_addr().unwrap()),
            bucket: "transcripts".into(),
            region: "us-east-1".into(),
            access_key: "access".into(),
            secret_key: "secret".into(),
        };
        let server = tokio::spawn(async move {
            for (operation, status) in [
                ("HEAD /transcripts", 403),
                ("HEAD /transcripts", 404),
                ("PUT /transcripts", 500),
                ("HEAD /transcripts", 404),
                ("PUT /transcripts", 200),
                ("PUT /transcripts/first", 200),
                ("PUT /transcripts/second", 200),
            ] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut io = BufReader::new(socket);
                let mut line = String::new();
                io.read_line(&mut line).await.unwrap();
                assert_eq!(line, format!("{operation} HTTP/1.1\r\n"));
                let mut length = 0;
                let mut signed = false;
                loop {
                    line.clear();
                    assert!(io.read_line(&mut line).await.unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    let header = line.to_ascii_lowercase();
                    if let Some(n) = header.strip_prefix("content-length:") {
                        length = n.trim().parse().unwrap();
                    }
                    signed |= header.starts_with("authorization: aws4-hmac-sha256 ");
                }
                assert!(signed);
                let mut body = vec![0; length];
                io.read_exact(&mut body).await.unwrap();
                if operation.starts_with("PUT /transcripts/") {
                    assert_eq!(body, b"encrypted");
                } else {
                    assert!(body.is_empty());
                }
                let response = format!(
                    "HTTP/1.1 {status} Result\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                io.get_mut().write_all(response.as_bytes()).await.unwrap();
            }
        });
        let http = brz_http::Client::builder()
            .configure(|b| b.no_proxy())
            .build()
            .unwrap();
        for key in ["denied", "failed"] {
            assert!(matches!(
                put_object(&http, &config, key, b"encrypted").await,
                Err(ArchiveReadError::Unavailable)
            ));
        }
        for key in ["first", "second"] {
            assert!(put_object(&http, &config, key, b"encrypted").await.is_ok());
        }
        server.await.unwrap();
    }
}
