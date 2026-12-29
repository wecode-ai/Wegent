// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn post_is_registered_once() {
    assert_eq!(
        crate::registered_routes()
            .iter()
            .filter(|(path, mask)| *path == "/api/web-content/crawl" && *mask & (1 << 5) != 0)
            .count(),
        1
    );
}

#[test]
fn only_absolute_http_pages_are_submitted() {
    for bad in [
        json!({}),
        json!({"url":false}),
        json!({"url":""}),
        json!({"url":"ftp://example.org"}),
        json!({"url":"//host/path"}),
    ] {
        assert_eq!(
            source_url(&bad).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    assert_eq!(
        source_url(&json!({"url":" https://example.org/?a=2 "}))
            .unwrap()
            .0,
        "https://example.org/?a=2"
    );
}

fn page(article: &Value, entries: Vec<Value>) -> Result<Page, Error> {
    Page::new(
        "https://example.org/article",
        "example.org",
        article,
        Comments {
            entries,
            rows: vec![],
            status: "ready",
            error: None,
        },
    )
}

#[test]
fn invalid_rows_and_empty_pages_have_the_same_media_error() {
    for rows in [
        vec![],
        vec![json!({})],
        vec![json!({"article":{},"comments":false})],
    ] {
        assert_eq!(
            article(&rows).unwrap_err().detail_message(),
            unsupported().detail_message()
        );
    }
    let empty = page(&json!({"title":"Title only"}), vec![]).err().unwrap();
    assert_eq!(empty.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(empty.detail_message(), unsupported().detail_message());
}

#[test]
fn images_prefer_s3_and_preserve_original_indexes() {
    let article = json!({"images":["https://example.org/original","https://example.org/a/format/heif","https://example.org/b"],"images_s3":["https://example.org/a/format/jpg",null,"file:///bad"]});
    let p = page(&article, vec![]).unwrap();
    assert_eq!(p.name, "example.org");
    assert_eq!(p.data["image_count"], 2);
    assert_eq!(p.data["image_urls"][1]["source_index"], 2);
    assert_eq!(p.data["cover_url"], "https://example.org/a/format/jpg");
}

#[test]
fn inline_comments_deduplicate_and_escape_markdown() {
    let rows = [
        json!({"article":{"title":"Example","comment_count":5},"comments":[{"comment_id":3,"content":"<ok>","user_name":"demo","target_id":8},{"comment_id":"3","content":"dup"},{"content":" "}]}),
    ];
    let (row, raw) = article(&rows).unwrap();
    let p = page(row, raw.unwrap().to_vec()).unwrap();
    assert_eq!(p.data["comment_count"], 5);
    assert_eq!(p.data["fetched_comment_count"], 1);
    let md = persist::markdown(&p);
    assert!(md.contains("@demo · reply_to=8"));
    assert!(md.contains("&lt;ok&gt;"));
}
#[test]
fn video_prefers_cached_url_and_keeps_a_fallback() {
    let p=page(&json!({"video_url_s3":"https://a/v","video_url":"https://b/v","cover":"https://a/c","desc":"1234567890 rest"}),vec![]).unwrap();
    assert_eq!(p.video.as_deref(), Some("https://a/v"));
    assert_eq!(p.fallback.as_deref(), Some("https://b/v"));
    assert_eq!(p.name, "1234567890");
    assert_eq!(media::filename("a / b", ".mp4"), "a _ b.mp4");
}
