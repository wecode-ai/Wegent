// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Metadata and direct reads of `subtask_contexts` rows. Keep the full source
//! column projection for compatibility with recorded MySQL statements.

use brz_json::{JsonProjection, OpaqueJson};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use chrono::NaiveDateTime;

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
pub struct AttachmentMetadata {
    pub original_filename: Option<String>,
    pub file_extension: Option<String>,
    pub mime_type: Option<String>,
    pub file_size: Option<i64>,
    pub storage_key: Option<String>,
    pub storage_backend: Option<String>,
    pub is_encrypted: Option<bool>,
    pub video_metadata: Option<VideoMetadata>,
    pub source: Option<String>,
    pub external_media_type: Option<String>,
    pub site: Option<OpaqueJson>,
    pub external_source_url: Option<OpaqueJson>,
    pub cover_url: Option<OpaqueJson>,
    pub comment_count: Option<OpaqueJson>,
    pub fetched_comment_count: Option<OpaqueJson>,
    /// Media ids persisted by the external storage adapter.
    pub weibo_video_upload: Option<MediaUploadReference>,
    pub weibo_audio_upload: Option<MediaUploadReference>,
    /// Legacy file-platform id of a knowledge-base video
    /// (`weibo_media_service.get_download_url`).
    pub fid: Option<OpaqueJson>,
    /// `type_data.public_asset_type`: the admin-uploaded public team icon
    /// marker (`admin/public_teams.py` `TEAM_ICON_ASSET_TYPE`).
    pub public_asset_type: Option<String>,
}
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
pub struct VideoMetadata {
    pub video_url: Option<String>,
    pub media_id: Option<OpaqueJson>,
    pub cover_url: Option<OpaqueJson>,
}
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
pub struct MediaUploadReference {
    pub media_id: Option<OpaqueJson>,
}

/// One `subtask_contexts` row (`SubtaskContext`). Each field decodes from
/// the SQLAlchemy-labeled alias (`subtask_contexts_<column>`) the source
/// statement selects; the replay matcher requires that exact projection.
#[derive(Debug, FromMysqlRow)]
pub struct SubtaskContextRow {
    #[mysql(rename = "subtask_contexts_id")]
    pub id: i64,
    #[mysql(rename = "subtask_contexts_subtask_id")]
    pub subtask_id: i64,
    #[mysql(rename = "subtask_contexts_user_id")]
    pub user_id: i32,
    #[mysql(rename = "subtask_contexts_context_type")]
    pub context_type: String,
    #[mysql(rename = "subtask_contexts_name")]
    pub name: String,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_status")]
    pub status: String,
    #[mysql(rename = "subtask_contexts_error_message")]
    pub error_message: Option<String>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_binary_data")]
    pub binary_data: Vec<u8>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_image_base64")]
    pub image_base64: Option<String>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_extracted_text")]
    pub extracted_text: Option<String>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_text_length")]
    pub text_length: i32,
    #[mysql(rename = "subtask_contexts_type_data")]
    pub type_data: Option<Json<JsonProjection<AttachmentMetadata>>>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_created_at")]
    pub created_at: Option<NaiveDateTime>,
    #[allow(dead_code)]
    #[mysql(rename = "subtask_contexts_updated_at")]
    pub updated_at: Option<NaiveDateTime>,
}

impl SubtaskContextRow {
    pub fn metadata(&self) -> Option<&AttachmentMetadata> {
        self.type_data.as_ref()?.0.value.as_ref()
    }
    pub fn original_filename(&self) -> String {
        self.metadata()
            .and_then(|data| data.original_filename.as_deref())
            .unwrap_or(&self.name)
            .to_owned()
    }
    pub fn file_extension(&self) -> String {
        self.metadata()
            .and_then(|data| data.file_extension.as_deref())
            .unwrap_or("")
            .to_owned()
    }
    pub fn mime_type(&self) -> String {
        self.metadata()
            .and_then(|data| data.mime_type.as_deref())
            .unwrap_or("")
            .to_owned()
    }
    pub fn file_size(&self) -> i64 {
        self.metadata().and_then(|data| data.file_size).unwrap_or(0)
    }
    pub fn storage_key(&self) -> String {
        self.metadata()
            .and_then(|data| data.storage_key.as_deref())
            .unwrap_or("")
            .to_owned()
    }
    pub fn storage_backend(&self) -> String {
        self.metadata()
            .and_then(|data| data.storage_backend.as_deref())
            .unwrap_or("mysql")
            .to_owned()
    }
    pub fn is_encrypted(&self) -> bool {
        self.metadata()
            .and_then(|data| data.is_encrypted)
            .unwrap_or(false)
    }
    #[allow(dead_code)]
    pub fn video_url(&self) -> Option<&str> {
        self.metadata()?
            .video_metadata
            .as_ref()?
            .video_url
            .as_deref()
            .filter(|url| !url.is_empty())
    }

    /// `_attachment_cover_url(context)`: the persisted cover URL from the
    /// decoded `type_data`, `None` for every other attachment.
    pub fn attachment_cover_url(&self) -> Option<String> {
        self.metadata()?.attachment_cover_url()
    }
}

impl AttachmentMetadata {
    /// The stored media reference: the persisted external upload reference as
    /// `(media_type, str(media_id))`, `None` when the attachment carries none.
    pub fn stored_media_reference(&self) -> Option<(&'static str, String)> {
        for (media_type, upload) in [
            ("video", &self.weibo_video_upload),
            ("audio", &self.weibo_audio_upload),
        ] {
            let media_id = upload
                .as_ref()
                .and_then(|upload| upload.media_id.as_ref())
                .and_then(truthy_str);
            if let Some(media_id) = media_id {
                return Some((media_type, media_id));
            }
        }
        let media_id = self
            .video_metadata
            .as_ref()
            .and_then(|video| video.media_id.as_ref())
            .and_then(truthy_str)?;
        Some(("video", media_id))
    }

    /// The legacy playback resolver's file-platform `fid` of a legacy video,
    /// `None` for every other attachment.
    pub fn legacy_weibo_fid(&self) -> Option<String> {
        if self.storage_backend.as_deref() != Some("weibo") {
            return None;
        }
        self.fid.as_ref().and_then(truthy_str)
    }

    /// `_attachment_cover_url`: the persisted cover URL, preferring the
    /// `video_metadata.cover_url` nested value over the top-level
    /// `type_data.cover_url`.
    pub fn attachment_cover_url(&self) -> Option<String> {
        if let Some(cover) = self
            .video_metadata
            .as_ref()
            .and_then(|video| video.cover_url.as_ref())
            .and_then(truthy_str)
        {
            return Some(cover);
        }
        self.cover_url.as_ref().and_then(truthy_str)
    }
}

/// `bool(value)` and `str(value)`: the Python truthiness and string form the
/// resolver applies to the `type_data` scalars it reads.
fn truthy_str(value: &OpaqueJson) -> Option<String> {
    let value = value.to_value();
    let truthy = match &value {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(value) => *value,
        serde_json::Value::Number(number) => number.as_f64() != Some(0.0),
        serde_json::Value::String(value) => !value.is_empty(),
        serde_json::Value::Array(values) => !values.is_empty(),
        serde_json::Value::Object(object) => !object.is_empty(),
    };
    truthy.then(|| python_str(&value))
}

/// `str(value)` for the JSON scalars the resolver reads.
fn python_str(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Bool(flag) => if *flag { "True" } else { "False" }.to_string(),
        serde_json::Value::Number(number) => number.to_string(),
        serde_json::Value::Null => "None".to_string(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// The Python `str()` form of one stored media-reference scalar, shared by
/// the legacy playback resolver and the history reference resolver.
pub fn python_media_scalar(value: &serde_json::Value) -> String {
    python_str(value)
}

impl AttachmentMetadata {
    /// Decode the metadata projection from a raw `type_data` JSON value
    /// (`JsonProjection`'s tolerant decode: wrong-shape JSON is `None`).
    pub fn from_json_value(value: &serde_json::Value) -> Option<Self> {
        serde_json::from_value(value.clone()).ok()
    }
}

/// `ContextType.ATTACHMENT`.
pub const CONTEXT_TYPE_ATTACHMENT: &str = "attachment";
/// `ContextStatus.READY`.
pub const CONTEXT_STATUS_READY: &str = "ready";
/// Image extensions (`ContextService.IMAGE_EXTENSIONS`).
const IMAGE_EXTENSIONS: [&str; 6] = [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"];
/// Video extensions (`DocumentParser.VIDEO_EXTENSIONS`).
const VIDEO_EXTENSIONS: [&str; 6] = [".mp4", ".avi", ".mkv", ".mov", ".flv", ".wmv"];

/// `ContextService.is_video_context`: an attachment whose extension is a
/// supported video container.
pub fn is_video_context(context: &SubtaskContextRow) -> bool {
    let extension = context.file_extension().to_lowercase();
    context.context_type == CONTEXT_TYPE_ATTACHMENT
        && VIDEO_EXTENSIONS.contains(&extension.as_str())
}

/// `ContextService.is_image_context`: an attachment whose extension is a
/// supported image.
pub fn is_image_context(context: &SubtaskContextRow) -> bool {
    let extension = context.file_extension().to_lowercase();
    context.context_type == CONTEXT_TYPE_ATTACHMENT
        && IMAGE_EXTENSIONS.contains(&extension.as_str())
}

/// `context_service.get_context_optional`: the full source column list for
/// `SELECT ... FROM subtask_contexts WHERE id = ? LIMIT 1`.
pub const CONTEXT_BY_ID_QUERY: &str = "SELECT subtask_contexts.id AS subtask_contexts_id, \
     subtask_contexts.subtask_id AS subtask_contexts_subtask_id, \
     subtask_contexts.user_id AS subtask_contexts_user_id, \
     subtask_contexts.context_type AS subtask_contexts_context_type, \
     subtask_contexts.name AS subtask_contexts_name, \
     subtask_contexts.status AS subtask_contexts_status, \
     subtask_contexts.error_message AS subtask_contexts_error_message, \
     subtask_contexts.binary_data AS subtask_contexts_binary_data, \
     subtask_contexts.image_base64 AS subtask_contexts_image_base64, \
     subtask_contexts.extracted_text AS subtask_contexts_extracted_text, \
     subtask_contexts.text_length AS subtask_contexts_text_length, \
     subtask_contexts.type_data AS subtask_contexts_type_data, \
     subtask_contexts.created_at AS subtask_contexts_created_at, \
     subtask_contexts.updated_at AS subtask_contexts_updated_at \
     FROM subtask_contexts \
     WHERE subtask_contexts.id = ? \
     LIMIT 1";

pub async fn get_context_optional<M>(
    mysql: &M,
    context_id: i64,
) -> MysqlResult<Option<SubtaskContextRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(CONTEXT_BY_ID_QUERY, (context_id,))
        .await
}

/// `context_service.get_context_optional(context_id, user_id=...)`: the
/// same full column list with the ownership filter appended
/// (`executor_download_attachment`; the executor path resolves the row by
/// `id AND user_id` instead of the task/member access chain).
pub async fn get_context_optional_with_user<M>(
    mysql: &M,
    context_id: i64,
    user_id: i64,
) -> MysqlResult<Option<SubtaskContextRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            "SELECT subtask_contexts.id AS subtask_contexts_id, \
             subtask_contexts.subtask_id AS subtask_contexts_subtask_id, \
             subtask_contexts.user_id AS subtask_contexts_user_id, \
             subtask_contexts.context_type AS subtask_contexts_context_type, \
             subtask_contexts.name AS subtask_contexts_name, \
             subtask_contexts.status AS subtask_contexts_status, \
             subtask_contexts.error_message AS subtask_contexts_error_message, \
             subtask_contexts.binary_data AS subtask_contexts_binary_data, \
             subtask_contexts.image_base64 AS subtask_contexts_image_base64, \
             subtask_contexts.extracted_text AS subtask_contexts_extracted_text, \
             subtask_contexts.text_length AS subtask_contexts_text_length, \
             subtask_contexts.type_data AS subtask_contexts_type_data, \
             subtask_contexts.created_at AS subtask_contexts_created_at, \
             subtask_contexts.updated_at AS subtask_contexts_updated_at \
             FROM subtask_contexts \
             WHERE subtask_contexts.id = ? AND subtask_contexts.user_id = ? \
             LIMIT 1",
            (context_id, user_id),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metadata(value: serde_json::Value) -> AttachmentMetadata {
        serde_json::from_value(value).expect("type_data decodes")
    }

    #[test]
    fn attachment_cover_url_prefers_video_metadata_then_the_top_level() {
        assert_eq!(
            metadata(serde_json::json!({
                "video_metadata": {"cover_url": "https://media.example.test/c.jpg"},
                "cover_url": "https://media.example.test/top.jpg",
            }))
            .attachment_cover_url()
            .as_deref(),
            Some("https://media.example.test/c.jpg")
        );
        assert_eq!(
            metadata(serde_json::json!({"cover_url": "https://a.example/c.jpg"}))
                .attachment_cover_url()
                .as_deref(),
            Some("https://a.example/c.jpg")
        );
        // Falsy values fall through exactly like `_attachment_cover_url`.
        for value in [
            serde_json::json!({"video_metadata": {"cover_url": ""}}),
            serde_json::json!({"video_metadata": {}}),
            serde_json::json!({}),
        ] {
            assert_eq!(metadata(value).attachment_cover_url(), None);
        }
    }

    #[test]
    fn stored_media_references_report_the_python_string_form() {
        // The stored media reference: the three persisted upload shapes, as
        // `str(media_id)`.
        assert_eq!(
            metadata(serde_json::json!({
                "weibo_video_upload": {"media_id": 1000000000000001_u64}
            }))
            .stored_media_reference(),
            Some(("video", "1000000000000001".to_string()))
        );
        assert_eq!(
            metadata(serde_json::json!({"weibo_audio_upload": {"media_id": "42"}}))
                .stored_media_reference(),
            Some(("audio", "42".to_string()))
        );
        assert_eq!(
            metadata(serde_json::json!({"video_metadata": {"media_id": 7}}))
                .stored_media_reference(),
            Some(("video", "7".to_string()))
        );
        // `upload.get("media_id")` truthiness, and the local-storage case.
        for value in [
            serde_json::json!({"weibo_video_upload": {"media_id": ""}}),
            serde_json::json!({"weibo_video_upload": {"media_id": 0}}),
            serde_json::json!({"weibo_video_upload": {"upload_id": "E"}}),
            serde_json::json!({"video_metadata": {"video_url": "http://a"}}),
            serde_json::json!({
                "mime_type": "text/markdown",
                "storage_backend": "minio",
                "storage_key": "attachments/c4dc99e190f2_20260924074255_1731_1344271"
            }),
        ] {
            assert_eq!(metadata(value).stored_media_reference(), None);
        }
        assert_eq!(AttachmentMetadata::default().stored_media_reference(), None);
    }

    #[test]
    fn legacy_weibo_fids_need_the_weibo_backend() {
        let legacy = metadata(serde_json::json!({
            "mime_type": "video/mp4",
            "file_extension": ".mp4",
            "storage_backend": "weibo",
            "fid": 1000000000000002_u64
        }));
        assert_eq!(
            legacy.legacy_weibo_fid(),
            Some("1000000000000002".to_string())
        );
        assert_eq!(legacy.stored_media_reference(), None);
        // The legacy playback resolver needs the `weibo` backend and a truthy id.
        assert_eq!(
            metadata(serde_json::json!({"fid": 1000000000000002_u64})).legacy_weibo_fid(),
            None
        );
        assert_eq!(
            metadata(serde_json::json!({"storage_backend": "weibo", "fid": 0})).legacy_weibo_fid(),
            None
        );
        assert_eq!(AttachmentMetadata::default().legacy_weibo_fid(), None);
    }
}
