// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::smart_apps_marketplace::models::{PublishedSmartAppRow, string_list};
use base64::{Engine, engine::general_purpose::STANDARD};
use wegent_storage::plugin_package::Storage;

fn extension(mime: &str) -> Result<&'static str, FastApiError> {
    match mime {
        "image/png" => Ok("png"),
        "image/webp" => Ok("webp"),
        "image/jpeg" => Ok("jpg"),
        _ => Err(invalid("Unsupported Smart app image")),
    }
}

fn decode(url: &str, icon: bool) -> Result<(&str, Vec<u8>), FastApiError> {
    let (mime, encoded) = url
        .trim()
        .strip_prefix("data:")
        .and_then(|s| s.split_once(";base64,"))
        .ok_or_else(|| invalid("Unsupported Smart app image"))?;
    extension(mime)?;
    if icon && mime == "image/jpeg" {
        return Err(invalid("Smart app icon must be PNG or WebP"));
    }
    let max = if icon { 512 * 1024 } else { 2 * 1024 * 1024 };
    if encoded.len() > max * 2 {
        return Err(invalid("Smart app image is too large"));
    }
    let data = STANDARD
        .decode(encoded)
        .map_err(|_| invalid("Smart app image is invalid"))?;
    if data.is_empty() || data.len() > max {
        return Err(invalid("Smart app image is too large"));
    }
    Ok((mime, data))
}
async fn upload(
    prefix: &str,
    name: &str,
    data: &str,
    staged: &mut Vec<String>,
) -> Result<Value, FastApiError> {
    let (mime, bytes) = decode(data, name == "icon")?;
    let key = format!("{prefix}/{name}.{}", extension(mime)?);
    stage(&key, &bytes, mime).await?;
    staged.push(key.clone());
    Ok(json!({"key":key,"contentType":mime}))
}
pub(super) async fn prepare(
    prefix: &str,
    icon: Option<&str>,
    images: Option<&[String]>,
    meta: &mut Value,
    staged: &mut Vec<String>,
) -> Result<(), FastApiError> {
    if let Some(icon) = icon {
        meta["icon"] = upload(prefix, "icon", icon, staged).await?;
    }
    if let Some(images) = images {
        let mut assets = vec![];
        for (idx, image) in images.iter().enumerate() {
            assets.push(upload(prefix, &format!("screenshot-{}", idx + 1), image, staged).await?);
        }
        meta["screenshots"] = json!(assets);
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct Activated {
    pub icon: Option<String>,
    pub screenshots: Option<Vec<String>>,
}

/// Each submission owns a disjoint destination, even when two ZIPs or icons
/// have identical bytes. Only remember objects actually created by this attempt.
pub(super) struct ReleaseObjects<'a> {
    pub storage: &'a Storage,
    pub app_id: i64,
    pub submission_id: i64,
    pub created: Vec<String>,
}

impl ReleaseObjects<'_> {
    async fn put(&mut self, key: String, data: &[u8], mime: &str) -> Result<String, FastApiError> {
        if self
            .storage
            .put_immutable(&key, data, mime)
            .await
            .map_err(storage_error)?
        {
            self.created.push(key.clone());
        }
        Ok(key)
    }

    pub async fn package(
        &mut self,
        version: &str,
        sha256: &str,
        data: &[u8],
    ) -> Result<String, FastApiError> {
        let key = format!(
            "smart-apps/releases/{}/{version}/{}-{sha256}.zip",
            self.app_id, self.submission_id
        );
        self.put(key, data, "application/zip").await
    }

    async fn activate_one(
        &mut self,
        prefix: &str,
        name: &str,
        item: &Value,
        previous: Option<&str>,
    ) -> Result<String, FastApiError> {
        let key = item["key"]
            .as_str()
            .filter(|k| k.starts_with(prefix) && !k.contains(".."))
            .ok_or_else(|| invalid("Invalid staging key"))?;
        let mime = item["contentType"].as_str().unwrap_or("image/png");
        let data = self.storage.get(key).await.map_err(storage_error)?;
        let hash = format!("{:x}", Sha256::digest(&data));
        let filename = format!("{name}-{hash}.{}", extension(mime)?);
        let root = format!("smart-apps/assets/{}/", self.app_id);
        if let Some(previous) = previous
            && let Some(path) = previous.strip_prefix(&root)
            && path.rsplit('/').next() == Some(filename.as_str())
        {
            // The committed app owns this object, including legacy content-addressed keys.
            return Ok(previous.to_owned());
        }
        let dest = format!("{root}{}/{filename}", self.submission_id);
        self.put(dest, &data, mime).await
    }

    pub async fn activate(
        &mut self,
        key: &str,
        meta: &Value,
        app: &PublishedSmartAppRow,
    ) -> Result<Activated, FastApiError> {
        let prefix = key
            .rsplit_once('/')
            .map(|(prefix, _)| format!("{prefix}/"))
            .ok_or_else(FastApiError::internal)?;
        let mut assets = Activated::default();
        if let Some(icon) = meta.get("icon") {
            assets.icon = Some(
                self.activate_one(&prefix, "icon", icon, Some(&app.icon_storage_key))
                    .await?,
            );
        }
        if let Some(images) = meta["screenshots"].as_array() {
            let previous = string_list(&app.screenshots_json);
            let mut keys = vec![];
            for (idx, image) in images.iter().enumerate() {
                keys.push(
                    self.activate_one(
                        &prefix,
                        &format!("screenshot-{}", idx + 1),
                        image,
                        previous.get(idx).map(String::as_str),
                    )
                    .await?,
                );
            }
            assets.screenshots = Some(keys);
        }
        Ok(assets)
    }
}

#[test]
fn icon_formats_are_more_restricted_than_screenshots() {
    assert!(decode("data:image/jpeg;base64,YQ==", true).is_err());
    assert!(decode("data:image/jpeg;base64,YQ==", false).is_ok());
    assert!(decode("data:image/png;base64,!", true).is_err());
}
