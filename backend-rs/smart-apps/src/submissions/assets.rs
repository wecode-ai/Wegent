// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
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
async fn activate_one(
    storage: &Storage,
    prefix: &str,
    id: i64,
    name: &str,
    item: &Value,
) -> Result<String, FastApiError> {
    let key = item["key"]
        .as_str()
        .filter(|k| k.starts_with(prefix) && !k.contains(".."))
        .ok_or_else(|| invalid("Invalid staging key"))?;
    let mime = item["contentType"].as_str().unwrap_or("image/png");
    let data = storage.get(key).await.map_err(storage_error)?;
    let hash = format!("{:x}", Sha256::digest(&data));
    let dest = format!("smart-apps/assets/{id}/{name}-{hash}.{}", extension(mime)?);
    storage
        .put_immutable(&dest, &data, mime)
        .await
        .map_err(storage_error)?;
    Ok(dest)
}
#[derive(Default)]
pub(super) struct Activated {
    pub icon: Option<String>,
    pub screenshots: Option<Vec<String>>,
}
pub(super) async fn activate<F, Fut>(
    storage: &Storage,
    key: &str,
    id: i64,
    meta: &Value,
    mut heartbeat: F,
) -> Result<Activated, FastApiError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), FastApiError>>,
{
    let prefix = key
        .rsplit_once('/')
        .map(|(prefix, _)| format!("{prefix}/"))
        .ok_or_else(FastApiError::internal)?;
    let mut assets = Activated::default();
    if let Some(icon) = meta.get("icon") {
        assets.icon = Some(activate_one(storage, &prefix, id, "icon", icon).await?);
        // Each asset's storage work is bounded by the 120s storage timeout, so
        // this heartbeat keeps the scanning lease fresh below the scan cutoff.
        heartbeat().await?;
    }
    if let Some(images) = meta["screenshots"].as_array() {
        let mut keys = vec![];
        for (idx, image) in images.iter().enumerate() {
            keys.push(
                activate_one(
                    storage,
                    &prefix,
                    id,
                    &format!("screenshot-{}", idx + 1),
                    image,
                )
                .await?,
            );
            heartbeat().await?;
        }
        assets.screenshots = Some(keys);
    }
    Ok(assets)
}

#[test]
fn icon_formats_are_more_restricted_than_screenshots() {
    assert!(decode("data:image/jpeg;base64,YQ==", true).is_err());
    assert!(decode("data:image/jpeg;base64,YQ==", false).is_ok());
    assert!(decode("data:image/png;base64,!", true).is_err());
}
