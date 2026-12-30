// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Card URLs are user-controlled. Revalidate them when reading durable work
//! and never follow redirects or send channel credentials to the image host.
use std::{io::Cursor, sync::OnceLock, time::Duration};

use anyhow::{Context, Result, ensure};
use image::{ImageFormat, ImageReader};
use url::Url;

use super::{Attachment, Media, content_type, image_filename, read_limited};

const SINGLE_LIMIT: usize = 10 * 1024 * 1024;
const TOTAL_LIMIT: usize = 30 * 1024 * 1024;
const INVALID_URL: &str = "追问图片必须来自钉钉图片上传组件";
const HTTP_ERROR: &str = "图片下载失败，请重新上传后重试";
const INVALID_CONTENT: &str = "图片内容无效，请重新上传";
const TOO_LARGE: &str = "图片过大：单张最多 10 MB，总计最多 30 MB";

impl Media {
    pub(crate) async fn card_images(text: &str, urls: &[String]) -> Result<Self> {
        let urls = checked_urls(urls)?;
        let mut media = Self {
            prompt: text.to_owned(),
            ..Default::default()
        };
        if urls.is_empty() {
            return Ok(media);
        }
        media.image_turn = true;
        if media.prompt.is_empty() {
            media.prompt = "请查看图片".to_owned();
        }
        static CLIENT: OnceLock<Option<brz_http::Client>> = OnceLock::new();
        let client = CLIENT
            .get_or_init(|| {
                brz_http::Client::builder()
                    .timeout(Duration::from_secs(30))
                    .configure(|http| http.redirect(brz_http::reqwest::redirect::Policy::none()))
                    .build()
                    .ok()
            })
            .as_ref()
            .context(HTTP_ERROR)?;
        let mut remaining = TOTAL_LIMIT;
        for url in urls {
            let mut response = client
                .get(url)
                .map_err(|_| anyhow::anyhow!(HTTP_ERROR))?
                .send()
                .await
                .map_err(|_| anyhow::anyhow!(HTTP_ERROR))?;
            ensure!(response.status().is_success(), HTTP_ERROR);
            ensure!(
                matches!(
                    content_type(&response).as_str(),
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                ),
                "图片格式不支持，请上传 PNG、JPEG、GIF 或 WebP"
            );
            let data = read_limited(&mut response, remaining.min(SINGLE_LIMIT))
                .await
                .map_err(|err| {
                    if err.downcast_ref::<brz_http::Error>().is_some() {
                        anyhow::anyhow!(HTTP_ERROR)
                    } else {
                        anyhow::anyhow!(TOO_LARGE)
                    }
                })?;
            ensure!(!data.is_empty(), "图片内容为空，请重新上传");
            remaining -= data.len();
            let index = media.attachments.len() + 1;
            let attachment = tokio::task::spawn_blocking(move || verified_image(index, data))
                .await
                .context(INVALID_CONTENT)??;
            media.attachments.push(attachment);
        }
        Ok(media)
    }
}

fn checked_urls(urls: &[String]) -> Result<Vec<&str>> {
    ensure!(urls.len() <= 9, "追问图片必须是数组，最多 9 张");
    let mut checked = Vec::with_capacity(urls.len());
    for value in urls {
        ensure!(value.chars().count() <= 4096, "无效的追问图片地址");
        let url = Url::parse(value).context(INVALID_URL)?;
        let (authority, path) = match url.host_str() {
            Some("static.dingtalk.com") => ("static.dingtalk.com", "/media/"),
            Some("down.dingtalk.com") => ("down.dingtalk.com", "/ddmedia/"),
            _ => anyhow::bail!(INVALID_URL),
        };
        let raw = value
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'));
        ensure!(
            url.scheme() == "https"
                && raw.is_some_and(
                    |(host, suffix)| host == authority && suffix.starts_with(&path[1..])
                )
                && !value.contains('\\')
                && url.fragment().is_none()
                && url.path().starts_with(path),
            INVALID_URL
        );
        if !checked.contains(&value.as_str()) {
            checked.push(value.as_str());
        }
    }
    Ok(checked)
}

fn verified_image(index: usize, data: Vec<u8>) -> Result<Attachment> {
    let format = image::guess_format(&data).context(INVALID_CONTENT)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        _ => anyhow::bail!(INVALID_CONTENT),
    };
    ImageReader::with_format(Cursor::new(&data), format)
        .decode()
        .context(INVALID_CONTENT)?;
    Ok(Attachment {
        filename: image_filename(index, mime),
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_every_url_before_downloading_and_deduplicates() {
        let a = "https://static.dingtalk.com/media/1".to_owned();
        let b = "https://down.dingtalk.com/ddmedia/2?token=a".to_owned();
        let urls = [a.clone(), b.clone(), a.clone()];
        assert_eq!(checked_urls(&urls).unwrap(), [a.as_str(), b.as_str()]);
        assert!(checked_urls(&vec![a; 10]).is_err());
        for invalid in [
            "http://static.dingtalk.com/media/a",
            "https://static.dingtalk.com:443/media/a",
            "https://user@static.dingtalk.com/media/a",
            "https://static.dingtalk.com@other.example/media/a",
            "https://static.dingtalk.com/media/a#frag",
            "https://down.dingtalk.com/media/a",
            "https://static.dingtalk.com/media/../private/a",
        ] {
            assert!(checked_urls(&[invalid.into()]).is_err(), "{invalid}");
        }
    }

    #[test]
    fn image_extension_uses_verified_content_and_truncation_fails() {
        let mut buffer = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1, 1)
            .write_to(&mut buffer, ImageFormat::Png)
            .unwrap();
        let png = buffer.into_inner();
        let image = verified_image(2, png.clone()).unwrap();
        assert_eq!(image.filename, "im_image_2.png");
        assert_eq!(image.data, png);
        assert!(verified_image(1, png[..10].to_vec()).is_err());
        assert!(verified_image(1, b"not an image".to_vec()).is_err());
    }
}
