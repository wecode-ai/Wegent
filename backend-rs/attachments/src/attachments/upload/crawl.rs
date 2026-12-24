// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Import one external page through Spider and persist its attachment group.
use crate::{AttachmentState, auth::SessionUser, http_compat::FastApiError as Error};
use brz_http::Url;
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
pub(super) mod media;
mod persist;
mod spider;

fn invalid(message: &str) -> Error {
    Error::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn unsupported() -> Error {
    invalid("No supported media found in external web content result")
}
fn import_failed() -> Error {
    Error::detail(
        StatusCode::BAD_GATEWAY,
        "External web content media import failed",
    )
}
fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}
fn identifier(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return (!s.trim().is_empty()).then(|| s.trim().to_owned());
    }
    (v.is_i64() || v.is_u64()).then(|| v.to_string())
}
fn absolute(raw: &str) -> Option<Url> {
    let (scheme, tail) = raw.split_once("://")?;
    if !matches!(scheme.to_ascii_lowercase().as_str(), "https" | "http") || tail.starts_with('/') {
        return None;
    }
    Url::parse(raw).ok().filter(|v| v.host_str().is_some())
}

fn source_url(body: &Value) -> Result<(&str, Url), Error> {
    let problem = |kind: &str, message: &str, value: &Value| {
        Error::request_validation([
            json!({"type":kind,"loc":["body","url"],"msg":message,"input":value}),
        ])
    };
    let value = body
        .get("url")
        .ok_or_else(|| problem("missing", "Field required", body))?;
    let original = value
        .as_str()
        .ok_or_else(|| problem("string_type", "Input should be a valid string", value))?;
    if original.is_empty() {
        return Err(Error::request_validation([
            json!({"type":"string_too_short","loc":["body","url"],"msg":"String should have at least 1 character","input":"","ctx":{"min_length":1}}),
        ]));
    }
    let source = original.trim();
    let parsed = absolute(source)
        .ok_or_else(|| invalid("External web content URL must be an absolute HTTP(S) URL"))?;
    Ok((source, parsed))
}

#[brz_http_server::post("/api/web-content/crawl")]
async fn crawl(
    #[inject(state)] state: &Arc<AttachmentState>,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    let (source, url) = source_url(&body)?;
    let host = url.host_str().unwrap_or_default();
    let site = spider::site(host);
    let rows = spider::job(&spider::page(source, site))
        .await
        .map_err(|_| unsupported())?;
    let (article, inline) = article(&rows)?;
    let comments = fetch_comments(source, text(article, "site").or(site), article, inline).await;
    let mut page = Page::new(source, host, article, comments)?;
    page.data["raw_result"]["page"] = Value::Array(rows);
    let video = media::import(state, &user, &mut page).await?;
    persist::save(state, user.id, page, video).await
}

fn article(rows: &[Value]) -> Result<(&Value, Option<&[Value]>), Error> {
    let row = rows.first().ok_or_else(unsupported)?;
    if row["article"].is_object() {
        return Ok((
            &row["article"],
            Some(row["comments"].as_array().ok_or_else(unsupported)?),
        ));
    }
    if !row["site"].is_string() && !crate::json_compat::python_truthy(&row["article_id"]) {
        return Err(unsupported());
    }
    Ok((row, None))
}

struct Comments {
    entries: Vec<Value>,
    rows: Vec<Value>,
    status: &'static str,
    error: Option<String>,
}

async fn fetch_comments(
    source: &str,
    site: Option<&str>,
    article: &Value,
    inline: Option<&[Value]>,
) -> Comments {
    let mut result = Comments {
        entries: vec![],
        rows: vec![],
        status: "skipped",
        error: None,
    };
    if let Some(inline) = inline {
        result.entries = inline.to_vec();
        result.status = "ready";
        return result;
    }
    let id = identifier(&article["article_id"]);
    let params = match site {
        Some("douyin") => vec![("type", "comment"), ("url", source), ("options", "")],
        Some("bilibili") => {
            let Some(id) = id.as_deref() else {
                result.error = Some("Bilibili article_id is missing".into());
                return result;
            };
            vec![
                ("type", "comment"),
                ("site", "bilibili"),
                ("id", id),
                ("options", ""),
            ]
        }
        _ => return result,
    };
    let fetched = tokio::time::timeout(Duration::from_secs(60), spider::job(&params))
        .await
        .unwrap_or_else(|_| Err("External web comment crawl timed out".into()));
    let rows = match fetched {
        Ok(rows) => rows,
        Err(message) => {
            result.status = "failed";
            result.error = Some(message);
            return result;
        }
    };
    result.rows = rows;
    if let Some(entries) = result.rows.first().and_then(|r| r["comments"].as_array()) {
        result.entries = entries.clone();
        result.status = "ready";
    } else {
        result.status = "failed";
        result.error = Some(
            if result.rows.is_empty() {
                "External web comment result rows are empty"
            } else {
                "External web content comments are invalid"
            }
            .into(),
        );
    }
    result
}

struct Page {
    name: String,
    data: Value,
    comments: Vec<Value>,
    video: Option<String>,
    fallback: Option<String>,
}

fn images(article: &Value) -> Vec<Value> {
    let list = |key: &str| {
        article[key]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
    };
    let s3 = list("images_s3");
    let original = list("images");
    let mut images: Vec<Value> = vec![];
    let id = if crate::json_compat::python_truthy(&article["id"]) {
        &article["id"]
    } else {
        &article["article_id"]
    };
    for index in 0..s3.len().max(original.len()) {
        let Some(url) = [s3.get(index), original.get(index)]
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|s| s.trim().replace("/format/heif", "/format/jpg"))
            .find(|s| absolute(s).is_some())
        else {
            continue;
        };
        if images.iter().any(|v| v["url"] == url) {
            continue;
        }
        let n = images.len() + 1;
        images.push(json!({"asset_id":format!("web-image-{n}"),"role":if n==1{"primary"}else{"secondary"},"url":url,"source_item_id":id,"source_index":index}));
    }
    images
}

impl Page {
    fn new(source: &str, host: &str, article: &Value, raw: Comments) -> Result<Self, Error> {
        let images = images(article);
        let title = text(article, "title");
        let body = text(article, "content")
            .or_else(|| text(article, "desc"))
            .unwrap_or_default();
        let video = text(article, "video_url_s3").or_else(|| text(article, "video_url"));
        let fallback = text(article, "video_url").filter(|url| Some(*url) != video);
        let mut seen = std::collections::BTreeSet::new();
        let comments: Vec<_> = raw
            .entries
            .into_iter()
            .filter(|r| {
                text(r, "content").is_some()
                    && identifier(&r["comment_id"]).is_none_or(|id| seen.insert(id))
            })
            .collect();
        if body.is_empty() && video.is_none() && images.is_empty() && comments.is_empty() {
            return Err(unsupported());
        }
        let max = crate::config::env_or_dotenv("WEB_CONTENT_MAX_IMAGES_PER_CONTEXT")
            .and_then(|v| v.parse().ok())
            .unwrap_or(20usize);
        if images.len() > max {
            return Err(invalid(&format!(
                "External web content contains more than {max} images"
            )));
        }
        let name = title.map(str::to_owned).unwrap_or_else(|| {
            if body.is_empty() {
                host.into()
            } else {
                body.chars().take(10).collect()
            }
        });
        let cover = video
            .and_then(|_| text(article, "cover_s3").or_else(|| text(article, "cover")))
            .or_else(|| images.first().and_then(|v| text(v, "url")));
        let data = json!({
            "source":"external_web_content","external_media_type":"mixed","external_source_url":source,
            "site":text(article,"site"),"title":title,"body":body,"author_name":text(article,"user_name"),
            "author_id":identifier(&article["user_id"]),"publish_time":text(article,"pub_time"),
            "cover_url":cover,"video_count":usize::from(video.is_some()),"image_count":images.len(),
            "comment_count":article["comment_count"].as_i64().unwrap_or(comments.len() as i64),"fetched_comment_count":comments.len(),
            "comment_fetch":{"status":raw.status,"error":raw.error},"image_urls":images,
            "asset_context_ids":{"videos":[],"comments":[]},"raw_result":{"page":[],"comments":raw.rows}
        });
        Ok(Self {
            name,
            data,
            comments,
            video: video.map(str::to_owned),
            fallback: fallback.map(str::to_owned),
        })
    }
}

#[cfg(test)]
mod tests;
