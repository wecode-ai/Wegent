// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Immutable packages use the existing private plugin bucket and object keys.

use crate::minio_client::{self, MinioConfig, StorageError};
use anyhow::{Result, bail};
use wegent_backend_config::env_or_dotenv;

/// `settings.PLUGIN_STORAGE_BUCKET` default.
const DEFAULT_BUCKET: &str = "plugins";
/// `settings.ATTACHMENT_S3_REGION` default.
const DEFAULT_REGION: &str = "us-east-1";

/// `PluginPackageStorage.bucket`: the shared `ATTACHMENT_S3_*` endpoint and
/// credentials with the plugin storage bucket.
pub fn plugin_storage_config() -> MinioConfig {
    let mut config = MinioConfig::from_env().unwrap_or(MinioConfig {
        endpoint: String::new(),
        access_key: String::new(),
        secret_key: String::new(),
        bucket: String::new(),
        region: DEFAULT_REGION.to_string(),
    });
    config.bucket = env_or_dotenv("PLUGIN_STORAGE_BUCKET")
        .filter(|bucket| !bucket.is_empty())
        .unwrap_or_else(|| DEFAULT_BUCKET.to_string());
    config
}

pub struct Storage {
    config: MinioConfig,
    http: brz_http::Client,
}
impl Storage {
    pub fn new() -> Result<Self> {
        let mut config = plugin_storage_config();
        if config.endpoint.is_empty()
            || config.access_key.is_empty()
            || config.secret_key.is_empty()
        {
            bail!("Plugin object storage is not configured")
        }
        let secure = env_or_dotenv("ATTACHMENT_S3_USE_SSL")
            .map(|value| value.eq_ignore_ascii_case("true"))
            .unwrap_or(true);
        config.endpoint = format!(
            "{}://{}",
            if secure { "https" } else { "http" },
            config.host()
        );
        Ok(Self {
            config,
            http: minio_client::build_client()?,
        })
    }
    /// Remove only superseded staging objects, after the catalog transaction commits.
    /// Slow storage must not hold up an approved release or delay the upload ticket.
    pub fn discard_staging(keys: Vec<String>) {
        if keys.is_empty() {
            return;
        }
        tokio::spawn(async move {
            let Ok(store) = Self::new() else { return };
            let staging = keys
                .into_iter()
                .filter(|key| key.starts_with("plugins/staging/"));
            let _ = store.delete_batch(staging).await;
        });
    }

    /// Try every caller-owned key within a single deadline, even after a failed DELETE.
    pub async fn delete_batch(&self, keys: impl IntoIterator<Item = String>) -> Result<()> {
        use futures_util::{StreamExt, stream};
        let remove = stream::iter(keys)
            .map(|key| async move { self.delete(&key).await })
            .buffer_unordered(4)
            .fold(Ok(()), |result, next| async move { result.and(next) });
        tokio::time::timeout(std::time::Duration::from_secs(10), remove).await?
    }

    pub async fn get(&self, key: &str) -> Result<Vec<u8>> {
        minio_client::get_object(&self.http, &self.config, key)
            .await
            .map_err(|_| anyhow::anyhow!("Plugin package could not be read"))
    }
    pub async fn delete(&self, key: &str) -> Result<()> {
        minio_client::delete_object(&self.http, &self.config, key)
            .await
            .map_err(|_| anyhow::anyhow!("Plugin package rollback could not be completed"))
    }
    /// Ticketed uploads can replace staging objects, unlike published snapshots.
    pub async fn put_staging(&self, key: &str, bytes: &[u8]) -> Result<()> {
        minio_client::ensure_or_create_bucket(&self.http, &self.config)
            .await
            .map_err(|_| anyhow::anyhow!("Plugin bucket unavailable"))?;
        minio_client::put_object_with_content_type(
            &self.http,
            &self.config,
            key,
            bytes,
            "application/zip",
        )
        .await
        .map_err(|_| anyhow::anyhow!("Plugin package upload failed"))
    }

    pub async fn put(&self, key: &str, bytes: &[u8]) -> Result<bool> {
        self.put_immutable(key, bytes, "application/zip").await
    }

    pub async fn put_immutable(&self, key: &str, bytes: &[u8], content_type: &str) -> Result<bool> {
        match minio_client::stat_object(&self.http, &self.config, key).await {
            Ok(()) => {
                if self.get(key).await? != bytes {
                    bail!("Immutable plugin object already exists with different content")
                }
                return Ok(false);
            }
            Err(StorageError::NotFound) => {}
            Err(_) => bail!("Plugin package store is unavailable"),
        }
        minio_client::ensure_or_create_bucket(&self.http, &self.config)
            .await
            .map_err(|_| anyhow::anyhow!("Plugin bucket could not be prepared"))?;
        minio_client::put_object_with_content_type(
            &self.http,
            &self.config,
            key,
            bytes,
            content_type,
        )
        .await
        .map_err(|_| anyhow::anyhow!("Plugin package could not be stored"))?;
        Ok(true)
    }
}
