// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::{self as upload, store};
use super::{
    AttachmentState, Error, Page, Value, identifier, import_failed, json, media::filename, text,
};
use brz_mysql::{MysqlError, MysqlTransaction};

pub(super) fn markdown(page: &Page) -> String {
    let data = &page.data;
    let mut lines = vec![
        "# External Web First-Screen Comments".into(),
        String::new(),
        format!(
            "- Source: {}",
            text(data, "external_source_url").unwrap_or_default()
        ),
        format!("- Site: {}", text(data, "site").unwrap_or_default()),
        format!("- Title: {}", text(data, "title").unwrap_or(&page.name)),
        format!("- Platform comment count: {}", data["comment_count"]),
        format!("- Fetched comment count: {}", page.comments.len()),
        String::new(),
        "## Comments".into(),
        String::new(),
    ];
    for (index, entry) in page.comments.iter().enumerate() {
        let mut metadata = vec![format!(
            "@{}",
            text(entry, "user_name").unwrap_or("Unknown")
        )];
        if let Some(t) = text(entry, "pub_time") {
            metadata.push(t.into())
        }
        if !entry["like_count"].is_null() {
            metadata.push(format!(
                "{} likes",
                crate::json_compat::python_str(&entry["like_count"])
            ))
        }
        let parent = if entry["parent_id"].is_null() {
            &entry["target_id"]
        } else {
            &entry["parent_id"]
        };
        if let Some(id) = identifier(parent).filter(|v| v != "0") {
            metadata.push(format!("reply_to={id}"))
        }
        lines.push(format!("{}. {}", index + 1, metadata.join(" · ")));
        let escaped = text(entry, "content")
            .unwrap_or_default()
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#x27;");
        lines.push(format!("   {escaped}"));
        lines.push(String::new());
    }
    lines.join("\n")
}

const INSERT: &str = "INSERT INTO subtask_contexts (subtask_id, user_id, context_type, name, status, error_message, \
    binary_data, image_base64, extracted_text, text_length, type_data, created_at, updated_at) VALUES \
    (0, ?, ?, ?, 'ready', '', X'', '', '', 0, ?, now(), now())";

pub(super) async fn save(
    state: &AttachmentState,
    user: i32,
    mut page: Page,
    video: Option<(String, Value)>,
) -> Result<Value, Error> {
    let backend = state.attachment_upload.as_ref();
    let comments = if page.comments.is_empty() {
        None
    } else {
        let name = filename(&format!("{} comments", page.name), ".md");
        let content = markdown(&page);
        let mime = upload::document::mime_type(".md");
        let storage = upload::external_storage::prepare_backend(backend, mime, "default")
            .await
            .map_err(|_| import_failed())?;
        let mut data =
            store::build_type_data(&name, ".md", content.len() as i64, mime, &storage, "");
        for key in [
            "source",
            "external_source_url",
            "site",
            "comment_count",
            "fetched_comment_count",
        ] {
            data.insert(key.into(), page.data[key].clone());
        }
        data.insert("external_media_type".into(), json!("comments"));
        let parsed =
            upload::prepare_upload_parse(backend, mime, "default", content.as_bytes(), ".md").await;
        Some((name, content, data, parsed))
    };
    let id = state
        .mysql
        .with_transaction(async |tx| {
            if let Some((name, metadata)) = video {
                let payload = crate::json_compat::python_json_value(&metadata);
                let id = tx
                    .execute(
                        INSERT,
                        (user, "attachment", name.as_str(), payload.as_str()),
                    )
                    .await?
                    .last_insert_id;
                page.data["asset_context_ids"]["videos"] = json!([id]);
            }
            if let Some((name, content, mut data, parsed)) = comments {
                let payload = store::type_data_json(&data);
                let id = tx
                    .execute(
                        store::INSERT_CONTEXT_QUERY,
                        (0i64, user, name.as_str(), payload.as_str()),
                    )
                    .await?
                    .last_insert_id as i64;
                let storage_key = upload::generate_storage_key(id, i64::from(user));
                data.insert("storage_key".into(), json!(storage_key));
                let outcome = upload::store_and_parse(
                    tx,
                    backend,
                    id,
                    user.into(),
                    &name,
                    ".md",
                    content.as_bytes(),
                    storage_key,
                    data,
                    parsed,
                    &mut None,
                )
                .await?;
                if matches!(outcome, upload::UploadOutcome::ParseFailed { .. }) {
                    return Err(MysqlError::InvalidQuery {
                        reason: "external comments import failed".into(),
                    });
                }
                page.data["asset_context_ids"]["comments"] = json!([id]);
            }
            let payload = crate::json_compat::python_json_value(&page.data);
            let result = tx
                .execute(
                    INSERT,
                    (
                        user,
                        "external_web_content",
                        page.name.as_str(),
                        payload.as_str(),
                    ),
                )
                .await?;
            Ok(result.last_insert_id as i64)
        })
        .await
        .map_err(|_| import_failed())?;
    let row = store::refresh_context(&state.mysql, id)
        .await
        .map_err(|_| import_failed())?
        .ok_or_else(import_failed)?;
    let mut response = upload::AttachmentResponse::from_context(&row, None);
    response.external_media_type = Some(json!("mixed"));
    response.video_count = page.data["video_count"].as_i64();
    response.image_count = Some(page.data["image_count"].clone());
    response.comment_count = Some(page.data["comment_count"].clone());
    response.fetched_comment_count = Some(page.data["fetched_comment_count"].clone());
    response.site = Some(page.data["site"].clone());
    response.source_url = Some(page.data["external_source_url"].clone());
    response.cover_url = Some(page.data["cover_url"].clone());
    Ok(json!({"attachments":[response]}))
}
