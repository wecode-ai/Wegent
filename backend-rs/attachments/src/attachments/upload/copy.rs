// SPDX-License-Identifier: Apache-2.0
//! Copy an administrator-selected READY attachment without re-parsing it.
//! Each copy has its own commit, matching the source's partial-failure behavior.
use super::{
    ExternalAttachmentUploadRequest, FastApiError, StatusCode, StoreObjectRequest, UploadServices,
    Value, build_type_data,
    context_store::{self, SubtaskContextRow},
    encryption_enabled, generate_storage_key, refresh_context, statements, store, type_data_json,
};
use crate::{
    ExternalMediaReference, ExternalPlaybackResolver,
    attachments::detail_response::AttachmentDetailResponse,
};
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::json;
use wegent_backend_persistence::sql_support::StatementArg::{self, Int, Str};

fn ready_fields(
    image: &str,
    text: &str,
    length: i32,
    data: String,
    id: i64,
) -> (String, Vec<StatementArg>) {
    // The new row starts with empty content and zero length. Only flush changes.
    let mut columns = vec!["status='ready'"];
    let mut args = Vec::new();
    if !image.is_empty() {
        columns.push("image_base64=?");
        args.push(Str(image.into()));
    }
    if !text.is_empty() {
        columns.push("extracted_text=?");
        args.push(Str(text.into()));
    }
    if length != 0 {
        columns.push("text_length=?");
        args.push(Int(i64::from(length)));
    }
    columns.extend(["type_data=?", "updated_at=now()"]);
    args.extend([Str(data), Int(id)]);
    (
        format!(
            "UPDATE subtask_contexts SET {} WHERE subtask_contexts.id = ?",
            columns.join(", ")
        ),
        args,
    )
}

use wegent_backend_persistence::transaction_outcome::{self, Completion};

fn db(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::unhandled()
}
fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Quick launch preset attachment is unavailable",
    )
}
fn refreshed(row: store::SubtaskContextRefreshRow) -> SubtaskContextRow {
    SubtaskContextRow {
        id: row.id,
        subtask_id: row.subtask_id,
        user_id: row.user_id,
        context_type: row.context_type,
        name: row.name,
        status: row.status,
        error_message: row.error_message,
        binary_data: row.binary_data,
        image_base64: row.image_base64,
        extracted_text: row.extracted_text,
        text_length: row.text_length,
        type_data: row.type_data,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}
async fn promote(
    services: &UploadServices<'_>,
    resolver: &dyn ExternalPlaybackResolver,
    source: &SubtaskContextRow,
    raw: &mut Value,
) -> Result<bool, FastApiError> {
    let mime = source.mime_type();
    let reference = ExternalMediaReference::from_metadata(source.metadata(), &mime);
    let backend = services.attachment_upload;
    if reference.media_reference.is_some()
        || reference.legacy_fid.is_none()
        || backend
            .external_storage_backend(&mime, "video_reference")
            .is_none()
    {
        return Ok(false);
    }
    let owner = i64::from(source.user_id);
    let playback = resolver
        .resolve_playback_url(&reference, owner)
        .await?
        .ok_or_else(FastApiError::unhandled)?;
    let client = crate::generated_video_client().map_err(|_| FastApiError::unhandled())?;
    let (_, content) = super::crawl::media::download(&client, &playback.url, true)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let stored = backend
        .store_external_attachment(ExternalAttachmentUploadRequest {
            filename: &source.original_filename(),
            content: &content,
            mime_type: &mime,
            user_id: owner,
        })
        .await
        .map_err(|_| FastApiError::unhandled())?;
    raw["storage_backend"] = json!(stored.backend_type);
    raw["storage_key"] = json!(stored.storage_key);
    raw["is_encrypted"] = json!(false);
    raw["encryption_version"] = json!(0);
    raw.as_object_mut()
        .ok_or_else(FastApiError::unhandled)?
        .extend(stored.type_data);
    if ExternalMediaReference::from_type_data(Some(raw), &mime)
        .media_reference
        .is_none()
    {
        return Err(FastApiError::unhandled());
    }
    Ok(true)
}
pub async fn copy_preset_attachment(
    services: UploadServices<'_>,
    http: &brz_http::Client,
    resolver: &dyn ExternalPlaybackResolver,
    source_id: i64,
    user: i32,
    metadata: &Value,
) -> Result<Value, FastApiError> {
    let mysql = services.mysql;
    let raw: MysqlRow = mysql
        .fetch_optional(context_store::CONTEXT_BY_ID_QUERY, (source_id,))
        .await
        .map_err(db)?
        .ok_or_else(unavailable)?;
    let mut data = raw
        .get::<Json<Value>>("subtask_contexts_type_data")
        .map_err(db)?
        .map(|v| v.0)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let source = SubtaskContextRow::from_mysql_row(raw).map_err(db)?;
    if source.context_type != "attachment" || source.status != "ready" {
        return Err(unavailable());
    }
    if user <= 0 {
        return Err(FastApiError::unhandled());
    }
    let video = context_store::is_video_context(&source);
    let promoted = video && promote(&services, resolver, &source, &mut data).await?;
    let backend = services.attachment_upload;
    let name = source.original_filename();
    let mime = source.mime_type();
    let ext = source.file_extension();
    let bytes = if video {
        vec![]
    } else {
        let content = crate::get_attachment_binary_data(
            mysql,
            http,
            crate::minio_client::MinioConfig::from_env().as_ref(),
            &source,
        )
        .await
        .map_err(|_| FastApiError::unhandled())?
        .ok_or_else(FastApiError::unhandled)?;
        backend
            .ensure_ready()
            .await
            .map_err(|_| FastApiError::unhandled())?;
        content
    };
    let target = i64::from(user);
    let id = transaction_outcome::run(
        mysql,
        async |tx| {
            let image = source.image_base64.as_deref().unwrap_or("");
            let text = source.extracted_text.as_deref().unwrap_or("");
            let mut fields = build_type_data(
                &name,
                &ext,
                source.file_size(),
                &mime,
                backend.backend_type(),
                "",
            );
            if video {
                let mut saved = data.as_object().unwrap().clone();
                if promoted {
                    tx.execute(
                        store::UPDATE_TYPE_DATA_QUERY,
                        (type_data_json(&saved), source_id),
                    )
                    .await
                    .map_err(db)?;
                }
                saved.remove("storage_key");
                fields.remove("storage_key");
                fields.insert(
                    "storage_backend".into(),
                    saved
                        .get("storage_backend")
                        .cloned()
                        .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                        .unwrap_or_else(|| json!(backend.video_metadata_storage_backend())),
                );
                saved.extend(fields);
                saved.insert("source_attachment_id".into(), json!(source_id));
                saved.extend(
                    metadata
                        .as_object()
                        .ok_or_else(FastApiError::unhandled)?
                        .clone(),
                );
                let result = tx
                    .execute(
                        "INSERT INTO subtask_contexts (subtask_id, user_id, context_type, name, \
                 status, error_message, binary_data, image_base64, extracted_text, text_length, \
                 type_data, created_at, updated_at) VALUES (0, ?, 'attachment', ?, 'ready', '', \
                 X'', ?, ?, ?, ?, now(), now())",
                        (
                            target,
                            name.as_str(),
                            image,
                            text,
                            source.text_length,
                            type_data_json(&saved),
                        ),
                    )
                    .await
                    .map_err(db)?;
                return Ok(Completion::Commit(result.last_insert_id as i64));
            }
            let id = statements::insert(tx, 0, target, &name, &type_data_json(&fields))
                .await
                .map_err(db)?
                .last_insert_id as i64;
            let key = generate_storage_key(id, target);
            fields.insert("storage_key".into(), json!(key));
            fields.insert("source_attachment_id".into(), json!(source_id));
            fields.insert("is_truncated".into(), data["is_truncated"].clone());
            if data["knowledge_extraction_complete"] == true {
                fields.insert("knowledge_extraction_complete".into(), json!(true));
            }
            fields.extend(
                metadata
                    .as_object()
                    .ok_or_else(FastApiError::unhandled)?
                    .clone(),
            );
            let encrypt = encryption_enabled();
            let stored = if encrypt {
                crate::attachments::crypto::encrypt_attachment(&bytes)
                    .map_err(|_| FastApiError::unhandled())?
            } else {
                bytes
            };
            let external = backend
                .store_object(StoreObjectRequest {
                    key: &key,
                    data: &stored,
                    filename: &name,
                    mime_type: &mime,
                    user_id: target,
                })
                .await
                .map_err(|_| FastApiError::unhandled())?;
            let _: Option<SubtaskContextRow> = tx
                .fetch_optional(context_store::CONTEXT_BY_ID_QUERY, (id,))
                .await
                .map_err(db)?;
            if external {
                tx.execute(store::UPDATE_TYPE_DATA_QUERY, (type_data_json(&fields), id))
                    .await
                    .map_err(db)?;
            } else {
                tx.execute(
                    store::UPDATE_BINARY_DATA_QUERY,
                    (stored, type_data_json(&fields), id),
                )
                .await
                .map_err(db)?;
            }
            fields.insert("is_encrypted".into(), json!(encrypt));
            fields.insert("encryption_version".into(), json!(i32::from(encrypt)));
            let (sql, args) =
                ready_fields(image, text, source.text_length, type_data_json(&fields), id);
            statements::write(tx, &sql, args).await.map_err(db)?;
            Ok(Completion::Commit(id))
        },
        FastApiError::unhandled,
    )
    .await?;
    let row = refresh_context(mysql, id)
        .await
        .map_err(db)?
        .ok_or_else(FastApiError::unhandled)?;
    if !video {
        // The copy commit expires the source entity. Re-read its identity for the audit log.
        let query = context_store::CONTEXT_BY_ID_QUERY.trim_end_matches(" LIMIT 1");
        let original: MysqlRow = mysql.fetch_one(query, (source_id,)).await.map_err(db)?;
        let original_id: i64 = original.get_required("subtask_contexts_id").map_err(db)?;
        tracing::info!(
            source_id = original_id,
            user,
            id,
            "Copied preset attachment"
        );
    }
    serde_json::to_value(AttachmentDetailResponse::from_context(&refreshed(row)))
        .map_err(|_| FastApiError::unhandled())
}

#[test]
fn preset_copy_flushes_only_changed_content() {
    let (text, args) = ready_fields("", "abc", 3, String::new(), 7);
    assert_eq!(text, store::UPDATE_READY_QUERY);
    assert_eq!(args.len(), 4);
    let (image, args) = ready_fields("img", "", 0, String::new(), 7);
    assert!(image.contains("image_base64=?"));
    assert!(!image.contains("extracted_text") && !image.contains("text_length"));
    assert_eq!(args.len(), 3);
}
