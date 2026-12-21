// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Inline picture sizing and package relationships for DOCX messages.
use super::repository::ContextRow;
use std::sync::Arc;
use wegent_storage::minio_client::{self, MinioConfig};

#[derive(Clone, PartialEq)]
pub(crate) struct Picture {
    pub bytes: Arc<[u8]>,
    pub extension: &'static str,
    pub height: u64,
}

pub(crate) async fn load(http: &brz_http::Client, context: &ContextRow) -> Option<Picture> {
    let meta = context.type_data.as_ref()?.0.to_value();
    if !matches!(
        meta["file_extension"]
            .as_str()?
            .to_ascii_lowercase()
            .as_str(),
        ".jpg" | ".jpeg" | ".png" | ".gif" | ".bmp" | ".webp"
    ) {
        return None;
    }
    let bytes = if meta["storage_backend"].as_str().unwrap_or("mysql") == "mysql" {
        context.binary_data.clone()?
    } else {
        let cfg = MinioConfig::from_env()?;
        let key = meta["storage_key"].as_str()?;
        minio_client::ensure_bucket_exists(http, &cfg).await.ok()?;
        minio_client::get_object(http, &cfg, key).await.ok()?
    };
    Picture::parse(bytes)
}

impl Picture {
    fn parse(bytes: Vec<u8>) -> Option<Self> {
        let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()
            .ok()?;
        let extension = match reader.format()? {
            image::ImageFormat::Png => "png",
            image::ImageFormat::Jpeg => "jpg",
            image::ImageFormat::Gif => "gif",
            image::ImageFormat::Bmp => "bmp",
            _ => return None,
        };
        let (w, h) = reader.into_dimensions().ok()?;
        if w == 0 || h == 0 {
            return None;
        }
        let height = (5486400.0 * f64::from(h) / f64::from(w)).round_ties_even() as u64;
        Some(Self {
            bytes: bytes.into(),
            extension,
            height,
        })
    }
    pub fn paragraph(&self, name: &str, id: usize, rel: usize) -> String {
        let caption = super::xml::text_element(name);
        let ext = self.extension;
        let height = self.height;
        format!(
            concat!(
                r#"<w:p><w:r><w:drawing><wp:inline xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">"#,
                r#"<wp:extent cx="5486400" cy="{height}"/><wp:docPr id="{id}" name="Picture {id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>"#,
                r#"<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="image.{ext}"/><pic:cNvPicPr/></pic:nvPicPr>"#,
                r#"<pic:blipFill><a:blip r:embed="rId{rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5486400" cy="{height}"/></a:xfrm>"#,
                r#"<a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"#,
                r#"<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:i/><w:color w:val="969696"/><w:sz w:val="16"/></w:rPr>{caption}</w:r></w:p>"#
            ),
            height = height,
            id = id,
            ext = ext,
            rel = rel,
            caption = caption
        )
    }
}

#[derive(PartialEq)]
pub(crate) enum Relationship {
    Link(String),
    Image(Picture),
}

pub(crate) fn register(links: &mut Vec<Relationship>, item: Relationship) -> usize {
    if let Some(index) = links.iter().position(|x| x == &item) {
        return 9 + index;
    }
    links.push(item);
    8 + links.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_sizing_caption_and_relationship_order() {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(3, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let pic = Picture::parse(png.into_inner()).unwrap();
        assert_eq!(pic.height, 3657600);
        let mut links = Vec::new();
        assert_eq!(register(&mut links, Relationship::Image(pic.clone())), 9);
        let link = || Relationship::Link("https://example.com".into());
        assert_eq!(register(&mut links, link()), 10);
        assert_eq!(register(&mut links, link()), 10);
        assert_eq!(register(&mut links, Relationship::Image(pic.clone())), 9);
        let xml = pic.paragraph("a&b", 2, 9);
        assert!(xml.contains(r#"r:embed="rId9""#));
        assert!(xml.contains("a&amp;b"));
        assert!(Picture::parse(vec![0; 32]).is_none());
    }
}
