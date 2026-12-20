// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Normalize image attachments before resolving their vision data in input order.
use brz_mysql::Mysql;
use serde::Deserialize;
use serde_json::Value;
use wegent_attachments::context_store::{SubtaskContextRow, is_image_context};
use wegent_task_store::task_store_listing::full_subtask_context_columns;

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Input {
    Id(i64),
    Text(String),
}

enum Reference {
    Inline(String),
    Attachment(i64, String),
}

fn extension(value: &str) -> String {
    let value = value.trim_start_matches('.').to_ascii_lowercase();
    if value == "jpg" { "jpeg".into() } else { value }
}

fn validate(config: &Value, refs: &[Reference]) -> Result<(), String> {
    if refs.is_empty() {
        return Ok(());
    }
    let caps = &config["capabilities"];
    if caps["supports_image_input"] == false {
        return Err("This model does not support reference images".into());
    }
    if let Some(limit) = caps["max_reference_images"]
        .as_i64()
        .or_else(|| config["max_reference_images"].as_i64())
        && limit >= 0
        && refs.len() as i64 > limit
    {
        return Err(format!(
            "Too many reference images: {} > {limit}",
            refs.len()
        ));
    }
    if let Some(formats) = caps["image_formats"]
        .as_array()
        .filter(|values| !values.is_empty())
    {
        for reference in refs {
            if let Reference::Attachment(_, ext) = reference
                && !ext.is_empty()
                && !formats
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|allowed| extension(allowed) == extension(ext))
            {
                return Err(format!(
                    "Unsupported reference image format: {}",
                    ext.trim_start_matches('.').to_ascii_lowercase()
                ));
            }
        }
    }
    Ok(())
}

pub(super) async fn resolve(
    mysql: &impl Mysql,
    user: i64,
    config: &Value,
    inputs: Vec<Input>,
) -> Result<Vec<Value>, String> {
    // Image model configuration caps the number of reference images at 20.
    let mut refs = Vec::new();
    let columns = full_subtask_context_columns();
    for input in inputs {
        let value = match input {
            Input::Id(id) => id.to_string(),
            Input::Text(text) => text,
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if refs.len() == 20 {
            return Err("Too many reference images".into());
        }
        if value.starts_with("data:") {
            refs.push(Reference::Inline(value.to_owned()));
            continue;
        }
        let id = value
            .parse::<i64>()
            .ok()
            .filter(|_| value.bytes().all(|b| b.is_ascii_digit()))
            .ok_or("Invalid reference image: use an attachment ID or URL")?;
        let sql = format!(
            "SELECT {columns} FROM subtask_contexts WHERE subtask_contexts.id = {id} AND subtask_contexts.user_id = {user} AND subtask_contexts.context_type = 'attachment' LIMIT 1"
        );
        let row: SubtaskContextRow = mysql
            .fetch_optional(sql, ())
            .await
            .map_err(|_| "Image generation context unavailable")?
            .ok_or_else(|| format!("Reference attachment not found: {value}"))?;
        if !row.mime_type().starts_with("image/") {
            return Err(format!("Attachment {value} is not a image attachment"));
        }
        refs.push(Reference::Attachment(id, row.file_extension()));
    }
    validate(config, &refs)?;
    let mut images = Vec::with_capacity(refs.len());
    let mut remaining = 128 * 1024 * 1024;
    for reference in refs {
        let url = match reference {
            Reference::Inline(url) => url,
            Reference::Attachment(id, _) => {
                let sql = format!(
                    "SELECT {columns} FROM subtask_contexts WHERE subtask_contexts.id = {id}"
                );
                let row: SubtaskContextRow = mysql
                    .fetch_optional::<_, _, SubtaskContextRow>(sql, ())
                    .await
                    .map_err(|_| "Image generation context unavailable")?
                    .filter(|row| {
                        i64::from(row.user_id) == user
                            && is_image_context(row)
                            && row
                                .image_base64
                                .as_ref()
                                .is_some_and(|data| !data.is_empty())
                    })
                    .ok_or_else(|| {
                        format!("Reference attachment {id} has no readable image data")
                    })?;
                format!(
                    "data:{};base64,{}",
                    row.mime_type(),
                    row.image_base64.unwrap_or_default()
                )
            }
        };
        if url.len() > remaining {
            return Err("Reference images are too large".into());
        }
        remaining -= url.len();
        images.push(Value::String(url));
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn model_checks_precede_vision_reads() {
        let refs = [
            Reference::Attachment(3, ".JPG".into()),
            Reference::Attachment(4, ".png".into()),
        ];
        assert!(
            validate(
                &json!({"capabilities":{"image_formats":["jpeg",".PNG"]}}),
                &refs
            )
            .is_ok()
        );
        for config in [
            json!({"capabilities":{"supports_image_input":false}}),
            json!({"max_reference_images":1}),
            json!({"capabilities":{"image_formats":["jpg"]}}),
        ] {
            assert!(validate(&config, &refs).is_err());
        }
    }

    #[tokio::test]
    async fn all_ownership_checks_precede_ordered_image_resolution() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let db = MysqlRows::start(|sql| {
            let first = sql.contains("subtask_contexts.id = 3");
            let text = |s: &str| Cell::Text(s.to_owned());
            vec![
                ("subtask_contexts_id", Cell::I64(if first { 3 } else { 4 })),
                ("subtask_contexts_subtask_id", Cell::I64(1)),
                ("subtask_contexts_user_id", Cell::I32(7)),
                ("subtask_contexts_context_type", text("attachment")),
                ("subtask_contexts_name", text("test.png")),
                ("subtask_contexts_status", text("ready")),
                ("subtask_contexts_error_message", Cell::Null),
                ("subtask_contexts_binary_data", Cell::Bytes(vec![])),
                (
                    "subtask_contexts_image_base64",
                    text(if first { "YQ==" } else { "Yg==" }),
                ),
                ("subtask_contexts_extracted_text", Cell::Null),
                ("subtask_contexts_text_length", Cell::I32(0)),
                (
                    "subtask_contexts_type_data",
                    text(r#"{"mime_type":"image/png","file_extension":".png"}"#),
                ),
                ("subtask_contexts_created_at", Cell::Null),
                ("subtask_contexts_updated_at", Cell::Null),
            ]
        })
        .await;
        let images = resolve(
            &db.mysql,
            7,
            &json!({}),
            vec![Input::Text(" 3 ".into()), Input::Id(4)],
        )
        .await
        .unwrap();
        assert_eq!(
            images,
            [
                json!("data:image/png;base64,YQ=="),
                json!("data:image/png;base64,Yg==")
            ]
        );
        let queries = db.queries();
        assert_eq!(queries.len(), 4);
        assert!(queries[..2].iter().all(|q| {
            q.contains("user_id = 7 AND subtask_contexts.context_type = 'attachment' LIMIT 1")
        }));
        assert!(queries[2].ends_with("subtask_contexts.id = 3"));
        assert!(queries[3].ends_with("subtask_contexts.id = 4"));
        assert!(
            resolve(&db.mysql, 8, &json!({}), vec![Input::Id(3)])
                .await
                .is_err()
        );
    }
}
