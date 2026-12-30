// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `LoopItemAttachmentProviderRouter.list`'s external branch:
//! `external_loop_item_provider.list_attachments`
//! (`app.services.loop_items.external_provider`).
//!
//! For an external (`KEY-number`) item the source resolves the provider
//! project, rejects non-gitlab providers with a 409, re-checks access through
//! `self.get`, then projects the gitlab issue's inline attachments:
//!
//! ```text
//! project, number = self._resolve_project(db, item_id)
//! if project.task_provider != "gitlab": raise 409 "Attachments are not
//!     supported by this Issue provider"
//! self.get(db, item_id, user_id)                 # access + view gate
//! return self._gitlab_attachments(project, item_id, self._get_issue(...))
//! ```
//!
//! The `wegent-attachment` markers are carried in the issue description (the
//! `WEGENT_ATTACHMENT_PATTERN` / `LEGACY_WEGENT_ATTACHMENT_PATTERN` shapes);
//! the id is the urlsafe-base64 of `"{item_id}\n{url}"`.

use base64::Engine as _;
use brz_http_server::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::ProjectState;
use crate::auth::UserRow;
use crate::board_snapshot::external_provider::{
    PROVIDER_REQUEST_FAILED_PREFIX, ProviderConfig, provider_repository, python_httpx_error_text,
    resolve_provider_config,
};
use crate::board_snapshot::repository::{BoardSnapshotRepository, ProjectRow};
use crate::loop_item_pages::PageIssue;
use crate::loop_item_pages::projection::selected_issue_response;
use crate::loop_tasks::http_error::HttpError;
use crate::loop_tasks::loop_repository::{LoopItemRepository, has_permission};

use super::response::AttachmentResponse;

/// `CREATOR_PREFIX` (`app.services.loop_items.external_provider`).
const CREATOR_PREFIX: &str = "wegent:creator:";

/// `list_attachments` for an external (`KEY-number`) item.
pub async fn list_external_attachments(
    state: &ProjectState,
    item_id: &str,
    user: &UserRow,
) -> Result<Vec<AttachmentResponse>, HttpError> {
    // `list_attachments`'s own `_resolve_project`. The caller already ran
    // `is_external_item` (`_find_project`) before branching here, so the
    // source resolves the project a second time.
    let project = resolve_external_project(&state.mysql, item_id).await?;
    // `_resolve_project` re-derives the item number from the project key.
    let number = item_number(&project, item_id).ok_or_else(HttpError::todo_not_found)?;

    // `if project.task_provider != "gitlab": 409`.
    if project.task_provider() != "gitlab" {
        return Err(HttpError::new(
            StatusCode::CONFLICT,
            "Attachments are not supported by this Issue provider",
        ));
    }

    // `self.get(db, item_id, user_id)`.
    require_external_access(state, item_id, user).await?;

    // `_gitlab_attachments(project, item_id, self._get_issue(project, number))`.
    let issue = get_issue(state, &project, number).await?;
    gitlab_attachments(item_id, &issue)
}

/// `_resolve_project`: `_find_project`, mapping an unresolved id to the
/// source's `404 "TODO not found"`.
async fn resolve_external_project(
    mysql: &impl brz_mysql::Mysql,
    item_id: &str,
) -> Result<ProjectRow, HttpError> {
    LoopItemRepository::new(mysql)
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)
}

/// `ExternalLoopItemProvider.get(db, item_id, user_id)`: `_visible_issue` —
/// `_resolve_project`, the Viewer role check, the provider issue fetch, the
/// full `_response` projection (execution overlay and badges), and the
/// `can_view_detail` 404 gate.
pub(super) async fn require_external_access(
    state: &ProjectState,
    item_id: &str,
    user: &UserRow,
) -> Result<(), HttpError> {
    // `_visible_issue`'s `_resolve_project`.
    let project = resolve_external_project(&state.mysql, item_id).await?;
    let number = item_number(&project, item_id).ok_or_else(HttpError::todo_not_found)?;
    let project_id: i64 = project
        .id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;

    // `require_cloud_project_role(db, project.id, user_id, Viewer)`.
    let access = BoardSnapshotRepository::new(&state.mysql)
        .require_cloud_project_role(project_id, user.id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    // A caller below `Viewer` (RestrictedAnalyst) is `403 "Insufficient
    // permission"`, exactly as the local item access path reports it.
    if !has_permission(&access.role, "Viewer") {
        return Err(HttpError::insufficient_permission());
    }

    // `_get_issue(project, number)` with the project resolved by
    // `_resolve_project`.
    let value = get_issue(state, &project, number).await?;
    let issue: PageIssue = serde_json::from_value(value).map_err(|error| {
        tracing::error!(%error, "provider issue body is not an object");
        HttpError::internal_detail()
    })?;

    // `_response(db, project, issue, access, user_id)` with the source
    // defaults: the base visibility projection (including `is_related_item`),
    // the newest run overlay, and the badge lookup.
    let response = selected_issue_response(
        &state.mysql,
        &project,
        &access.role,
        user.id,
        &user.user_name,
        &issue,
    )
    .await
    .map_err(HttpError::internal)?;
    if !response.can_view_detail() {
        return Err(HttpError::todo_not_found());
    }
    Ok(())
}

/// `LoopItemAttachmentProviderRouter.content`'s external branch:
/// `external_loop_item_provider.attachment_content`.
///
/// `_decode_attachment_id` -> `_resolve_project` -> `self.get` ->
/// `delivery_storage.get_bytes(self._external_attachment_key(attachment_id))`.
/// The source reports every storage failure as the 404 `Provider attachment
/// is not available in unified storage`; the filename is the resolved URL's
/// last path segment (`url.rstrip("/").rsplit("/", 1)[-1] or "attachment"`).
pub async fn attachment_content(
    state: &ProjectState,
    http: &brz_http::RequestHttp<'_>,
    attachment_id: &str,
    user: &UserRow,
) -> Result<(Vec<u8>, String, String), HttpError> {
    attachment_content_limited(state, http, attachment_id, user, usize::MAX).await
}
pub async fn attachment_content_limited(
    state: &ProjectState,
    http: &brz_http::RequestHttp<'_>,
    attachment_id: &str,
    user: &UserRow,
    limit: usize,
) -> Result<(Vec<u8>, String, String), HttpError> {
    let (item_id, url) = decode_attachment_id(attachment_id)?;
    // `attachment_content`'s `_resolve_project`. `self.get` below resolves the
    // same project again; the first result is only an existence check.
    resolve_external_project(&state.mysql, &item_id).await?;
    require_external_access(state, &item_id, user).await?;

    let key = external_attachment_key(attachment_id);
    crate::delivery_storage::bucket_init_checkpoint(|| key.as_str()).await;
    let content = crate::delivery_storage::read_object_limited(http, &key, limit)
        .await
        .map_err(|error| match error {
            crate::delivery_storage::DeliveryReadError::TooLarge => HttpError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Content exceeds the 1 MiB MCP inline read limit",
            ),
            _ => HttpError::new(
                StatusCode::NOT_FOUND,
                "Provider attachment is not available in unified storage",
            ),
        })?;
    Ok((
        content,
        "application/octet-stream".to_string(),
        filename_from_url(&url),
    ))
}

/// `_external_attachment_key`: `loop-items/external-attachments/{sha256(id)}`.
fn external_attachment_key(attachment_id: &str) -> String {
    format!(
        "loop-items/external-attachments/{}",
        hex_sha256(attachment_id)
    )
}

/// `url.rstrip("/").rsplit("/", 1)[-1] or "attachment"`.
fn filename_from_url(url: &str) -> String {
    let trimmed = url.trim_end_matches('/');
    match trimmed.rsplit('/').next() {
        Some(name) if !name.is_empty() => name.to_string(),
        _ => "attachment".to_string(),
    }
}

/// `_item_number`: the numeric suffix of `"{project_key}-{number}"`.
fn item_number(project: &ProjectRow, item_id: &str) -> Option<i64> {
    let prefix = format!("{}-", project.project_key.as_deref().unwrap_or_default());
    let raw = item_id.strip_prefix(&prefix)?;
    if raw.bytes().all(|byte| byte.is_ascii_digit()) {
        raw.parse().ok()
    } else {
        None
    }
}

/// `_get_issue` -> `_request`: fetch one provider issue. A provider `404`
/// maps to the source's `404 "TODO not found"`; any other failure maps to
/// `502 "Provider request failed: {e}"`; provider configuration failures map
/// to the source's `409`.
async fn get_issue(
    state: &ProjectState,
    project: &ProjectRow,
    number: i64,
) -> Result<Value, HttpError> {
    let task_provider = project.task_provider();
    let (config, token) = resolve_provider_config(&state.jwt_key, project)
        .map_err(|detail| HttpError::new(StatusCode::CONFLICT, detail))?;
    let repository = provider_repository(&config)
        .map_err(|detail| HttpError::new(StatusCode::CONFLICT, detail))?;

    let api_base = provider_api_base(&task_provider, &config);
    let path = if task_provider == "github" {
        format!("/repos/{repository}/issues/{number}")
    } else {
        format!("/projects/{}/issues/{number}", url_encode_path(&repository))
    };
    let url = format!("{api_base}{path}");

    let mut request = state
        .attachment_http
        .get(&url)
        .map_err(|error| provider_failed(&python_httpx_error_text(&error)))?;
    if task_provider == "github" {
        request = request
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json");
    } else {
        request = request.header("PRIVATE-TOKEN", token.as_str());
    }
    let response = request
        .send()
        .await
        .map_err(|error| provider_failed(&python_httpx_error_text(&error)))?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Err(HttpError::todo_not_found());
    }
    let body = response
        .bytes()
        .await
        .map_err(|error| provider_failed(&python_httpx_error_text(&error)))?;
    if !status.is_success() {
        return Err(provider_failed(&format!("HTTP status {status}")));
    }
    if body.is_empty() {
        return Ok(Value::Object(Default::default()));
    }
    serde_json::from_slice(&body).map_err(|error| provider_failed(&error.to_string()))
}

/// The 502 detail wrapped with the source's `Provider request failed: `
/// prefix.
fn provider_failed(message: &str) -> HttpError {
    HttpError::new(
        StatusCode::BAD_GATEWAY,
        format!("{PROVIDER_REQUEST_FAILED_PREFIX}{message}"),
    )
}

/// `_request`'s `{api_base}` resolution: the configured `api_base`, else the
/// provider default.
fn provider_api_base(task_provider: &str, config: &ProviderConfig) -> String {
    let default_domain = if task_provider == "github" {
        "github.com"
    } else {
        "gitlab.com"
    };
    let domain = config.domain.as_deref().unwrap_or(default_domain).trim();
    let default_api_base = if task_provider == "github" {
        "https://api.github.com".to_string()
    } else {
        format!("https://{domain}/api/v4")
    };
    config
        .api_base
        .as_deref()
        .unwrap_or(&default_api_base)
        .trim_end_matches('/')
        .to_string()
}

/// `urllib.parse.quote(repository, safe='')`: percent-encode every byte
/// except unreserved characters.
fn url_encode_path(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        let un_reserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if un_reserved {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0xF) as usize] as char);
        }
    }
    out
}

/// `_labels(issue)`: the provider label names.
fn labels(issue: &Value) -> Vec<String> {
    issue
        .get("labels")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| match item {
                    Value::Object(map) => map
                        .get("name")
                        .and_then(Value::as_str)
                        .or_else(|| map.get("title").and_then(Value::as_str))
                        .unwrap_or("")
                        .to_string(),
                    Value::String(value) => value.clone(),
                    Value::Number(value) => value.to_string(),
                    _ => String::new(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `_creator_id(labels)`: the `wegent:creator:` label's numeric id, else `0`.
fn creator_id(labels: &[String]) -> i32 {
    labels
        .iter()
        .find_map(|label| label.strip_prefix(CREATOR_PREFIX))
        .and_then(|rest| rest.split(':').next())
        .and_then(|raw| raw.parse::<i32>().ok())
        .unwrap_or(0)
}

/// `_gitlab_attachments`: project every attachment marker in the issue
/// description, in the source's pattern order (all `WEGENT_ATTACHMENT_PATTERN`
/// matches, then all `LEGACY_WEGENT_ATTACHMENT_PATTERN` matches).
fn gitlab_attachments(item_id: &str, issue: &Value) -> Result<Vec<AttachmentResponse>, HttpError> {
    let description = issue
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let labels = labels(issue);
    // LoopItemAttachmentResponse validates provider timestamps as datetime,
    // just like the parent issue. Preserve the offset and render microseconds.
    let created_at = ["updated_at", "created_at"]
        .into_iter()
        .filter_map(|key| issue.get(key)?.as_str())
        .find(|value| !value.is_empty())
        .map(crate::loop_item_pages::projection::datetime_reformat)
        .unwrap_or_else(python_iso_now);
    let creator = creator_id(&labels);

    let mut matches = find_matches(description, match_wegent_at);
    matches.extend(find_matches(description, match_legacy_at));

    let mut attachments = Vec::new();
    for found in matches {
        let (encoded_item_id, url) = decode_attachment_id(&found.id)?;
        if encoded_item_id != item_id {
            continue;
        }
        let raw_id = base64_url_no_pad(&format!("{item_id}\n{url}"));
        attachments.push(AttachmentResponse::build(
            format!("gitlab-{raw_id}"),
            item_id.to_string(),
            found.name,
            found.image.then(|| "image/*".to_string()),
            0,
            hex_sha256(&url),
            creator,
            Some(created_at.clone()),
            Some(found.text),
        ));
    }
    Ok(attachments)
}

/// One matched attachment marker.
struct RawMatch {
    name: String,
    id: String,
    image: bool,
    text: String,
}

/// Collect the non-overlapping matches of one marker pattern, in text order.
fn find_matches(
    text: &str,
    matcher: fn(&str, usize) -> Option<(usize, RawMatch)>,
) -> Vec<RawMatch> {
    let bytes = text.as_bytes();
    let mut matches = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        // Both markers start with an optional `!` then `[`, so a match can
        // only begin on those ASCII bytes (a safe char boundary).
        if (bytes[index] == b'!' || bytes[index] == b'[')
            && let Some((end, found)) = matcher(text, index)
        {
            matches.push(found);
            index = end.max(index + 1);
        } else {
            index += 1;
        }
    }
    matches
}

/// `WEGENT_ATTACHMENT_PATTERN` at one position:
/// `!?[name](url)\s*<!--\s*wegent-attachment:gitlab-ID\s*-->`.
fn match_wegent_at(text: &str, index: usize) -> Option<(usize, RawMatch)> {
    let bytes = text.as_bytes();
    let image = bytes.get(index) == Some(&b'!');
    let mut cursor = if image { index + 1 } else { index };
    if bytes.get(cursor) != Some(&b'[') {
        return None;
    }
    cursor += 1;
    let name_start = cursor;
    while cursor < bytes.len() && bytes[cursor] != b']' {
        cursor += 1;
    }
    if cursor == name_start || bytes.get(cursor) != Some(&b']') {
        return None;
    }
    let name = text[name_start..cursor].to_string();
    cursor += 1;
    if bytes.get(cursor) != Some(&b'(') {
        return None;
    }
    cursor += 1;
    let url_start = cursor;
    while cursor < bytes.len() && bytes[cursor] != b')' {
        cursor += 1;
    }
    if cursor == url_start || bytes.get(cursor) != Some(&b')') {
        return None;
    }
    cursor += 1;
    cursor = skip_whitespace(bytes, cursor);
    if !text[cursor..].starts_with("<!--") {
        return None;
    }
    cursor += 4;
    cursor = skip_whitespace(bytes, cursor);
    if !text[cursor..].starts_with("wegent-attachment:") {
        return None;
    }
    cursor += "wegent-attachment:".len();
    let id_start = cursor;
    if !text[cursor..].starts_with("gitlab-") {
        return None;
    }
    cursor += "gitlab-".len();
    let id_body = cursor;
    while cursor < bytes.len()
        && (bytes[cursor].is_ascii_alphanumeric() || matches!(bytes[cursor], b'_' | b'-'))
    {
        cursor += 1;
    }
    if cursor == id_body {
        return None;
    }
    let id = text[id_start..cursor].to_string();
    cursor = skip_whitespace(bytes, cursor);
    if !text[cursor..].starts_with("-->") {
        return None;
    }
    cursor += 3;
    Some((
        cursor,
        RawMatch {
            name,
            id,
            image,
            text: text[index..cursor].to_string(),
        },
    ))
}

/// `LEGACY_WEGENT_ATTACHMENT_PATTERN` at one position:
/// `!?[name](wegent://attachments/gitlab-ID)`.
fn match_legacy_at(text: &str, index: usize) -> Option<(usize, RawMatch)> {
    let bytes = text.as_bytes();
    let image = bytes.get(index) == Some(&b'!');
    let mut cursor = if image { index + 1 } else { index };
    if bytes.get(cursor) != Some(&b'[') {
        return None;
    }
    cursor += 1;
    let name_start = cursor;
    while cursor < bytes.len() && bytes[cursor] != b']' {
        cursor += 1;
    }
    if cursor == name_start || bytes.get(cursor) != Some(&b']') {
        return None;
    }
    let name = text[name_start..cursor].to_string();
    cursor += 1;
    if bytes.get(cursor) != Some(&b'(') {
        return None;
    }
    cursor += 1;
    if !text[cursor..].starts_with("wegent://attachments/") {
        return None;
    }
    cursor += "wegent://attachments/".len();
    let id_start = cursor;
    if !text[cursor..].starts_with("gitlab-") {
        return None;
    }
    cursor += "gitlab-".len();
    let id_body = cursor;
    while cursor < bytes.len() && bytes[cursor] != b')' {
        cursor += 1;
    }
    if cursor == id_body || bytes.get(cursor) != Some(&b')') {
        return None;
    }
    let id = text[id_start..cursor].to_string();
    cursor += 1;
    Some((
        cursor,
        RawMatch {
            name,
            id,
            image,
            text: text[index..cursor].to_string(),
        },
    ))
}

/// Python `\s`: ASCII whitespace.
fn skip_whitespace(bytes: &[u8], mut cursor: usize) -> usize {
    while cursor < bytes.len()
        && matches!(
            bytes[cursor],
            b' ' | b'\t' | b'\n' | b'\r' | b'\x0b' | b'\x0c'
        )
    {
        cursor += 1;
    }
    cursor
}

/// `_decode_attachment_id`: the urlsafe-base64 `"{item_id}\n{url}"` payload.
/// A non-`gitlab-` id or an undecodable payload maps to the source's
/// `404 "TODO attachment not found"`.
pub(super) fn decode_attachment_id(attachment_id: &str) -> Result<(String, String), HttpError> {
    let not_found = HttpError::new(StatusCode::NOT_FOUND, "TODO attachment not found");
    let encoded = attachment_id.strip_prefix("gitlab-").ok_or(not_found)?;
    let padding = (4 - encoded.len() % 4) % 4;
    let padded = format!("{encoded}{}", "=".repeat(padding));
    let decoded = base64::engine::general_purpose::URL_SAFE
        .decode(padded.as_bytes())
        .map_err(|_| HttpError::new(StatusCode::NOT_FOUND, "TODO attachment not found"))?;
    let value = String::from_utf8(decoded)
        .map_err(|_| HttpError::new(StatusCode::NOT_FOUND, "TODO attachment not found"))?;
    let (item_id, url) = value
        .split_once('\n')
        .ok_or_else(|| HttpError::new(StatusCode::NOT_FOUND, "TODO attachment not found"))?;
    Ok((item_id.to_string(), url.to_string()))
}

/// `base64.urlsafe_b64encode(...).decode().rstrip("=")`.
fn base64_url_no_pad(value: &str) -> String {
    base64::engine::general_purpose::URL_SAFE
        .encode(value.as_bytes())
        .trim_end_matches('=')
        .to_string()
}

/// `hashlib.sha256(url.encode()).hexdigest()`.
fn hex_sha256(value: &str) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `datetime.now(timezone.utc).isoformat()`.
fn python_iso_now() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.6f+00:00")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board_snapshot::repository::ProjectMetadata;
    use brz_mysql::Json;

    fn project(default_security: Option<&str>) -> ProjectRow {
        let value = serde_json::json!({
            "default_issue_security": default_security,
        });
        let metadata: ProjectMetadata = serde_json::from_value(value).expect("project metadata");
        ProjectRow {
            id: "6202125112230396586".to_string(),
            public_id: None,
            project_key: Some("WEWORKPROJ".to_string()),
            name: None,
            description: None,
            status: "active".to_string(),
            version: 1,
            created_at: None,
            updated_at: None,
            metadata: Some(Json(metadata)),
        }
    }

    #[test]
    fn gitlab_attachment_datetimes_follow_the_issue_response_format() {
        let id = format!("gitlab-{}", base64_url_no_pad("TEST-1\n/uploads/a.png"));
        let markdown = format!("![shot](/uploads/a.png)\n<!-- wegent-attachment:{id} -->");
        for (updated, expected) in [
            (
                "2026-09-04T07:23:14.123+08:00",
                "2026-09-04T07:23:14.123000+08:00",
            ),
            ("", "2026-08-01T10:00:00+08:00"),
        ] {
            let issue = serde_json::json!({
                "updated_at": updated,
                "created_at": "2026-08-01T10:00:00.000+08:00",
                "description": markdown,
                "labels": ["wegent:creator:7:user"],
            });
            let attachments = gitlab_attachments("TEST-1", &issue).unwrap();
            assert_eq!(
                serde_json::to_value(attachments).unwrap(),
                serde_json::json!([{
                    "id": id, "loop_item_id": "TEST-1", "display_name": "shot",
                    "content_type": "image/*", "size_bytes": 0,
                    "sha256": hex_sha256("/uploads/a.png"), "created_by_user_id": 7,
                    "created_at": expected, "markdown": markdown,
                    "markdown_url": format!("wegent://attachments/{id}"),
                }])
            );
        }
    }

    #[test]
    fn decodes_a_gitlab_attachment_id() {
        let id = format!(
            "gitlab-{}",
            base64_url_no_pad("WEWORKPROJ-7\n/uploads/a.png")
        );
        assert_eq!(
            decode_attachment_id(&id).unwrap(),
            ("WEWORKPROJ-7".to_string(), "/uploads/a.png".to_string())
        );
    }

    #[test]
    fn rejects_a_non_gitlab_attachment_id() {
        assert!(decode_attachment_id("abc").is_err());
    }

    #[test]
    fn matches_the_wegent_marker_and_captures_the_source_text() {
        let text = "![shot](/uploads/a.png)\n<!-- wegent-attachment:gitlab-QUJD -->";
        let found = find_matches(text, match_wegent_at);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "gitlab-QUJD");
        assert_eq!(found[0].name, "shot");
        assert_eq!(found[0].text, text);
        assert!(found[0].image);
    }

    #[test]
    fn matches_the_legacy_marker() {
        let text = "[file](wegent://attachments/gitlab-QUJD)";
        let found = find_matches(text, match_legacy_at);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "gitlab-QUJD");
        assert_eq!(found[0].name, "file");
        assert!(!found[0].image);
    }

    #[test]
    fn the_two_patterns_are_disjoint() {
        let text = "![shot](/uploads/a.png)<!-- wegent-attachment:gitlab-QUJD -->";
        assert!(find_matches(text, match_legacy_at).is_empty());
    }

    #[test]
    fn reads_project_default_issue_security() {
        assert_eq!(project(Some("related")).default_issue_security(), "related");
        assert_eq!(project(None).default_issue_security(), "open");
    }

    #[test]
    fn parses_the_creator_label() {
        let labels = vec!["wegent:creator:52:jiaqi".to_string()];
        assert_eq!(creator_id(&labels), 52);
    }

    /// `_resolve_project` issues one external project lookup and maps an
    /// unresolved id to the source's `404 "TODO not found"`.
    #[tokio::test]
    async fn resolve_external_project_maps_an_unresolved_id_to_404() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let error = resolve_external_project(&mysql, "WEWORK-7")
            .await
            .expect_err("unresolved project");
        assert!(format!("{error:?}").contains("TODO not found"));
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.contains(
            "FROM loop_items WHERE loop_items.project_key = 'WEWORK' \
                 AND loop_items.resource_type IN ('project')"
        ));
    }

    /// `_visible_issue`'s `_response` reads the newest run and then the badge
    /// rows after the project resolution, matching the recorded external
    /// attachment accesses (project → `loop_item_executions` → `loop_items`).
    #[tokio::test]
    async fn response_reads_the_execution_then_badges_after_the_project() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let project = ProjectRow::with_task_provider("gitlab");
        let issue: PageIssue = serde_json::from_value(serde_json::json!({
            "iid": 7, "title": "One", "description": "body",
            "labels": ["wegent:creator:5:owner"]
        }))
        .expect("issue");
        let _ = resolve_external_project(&mysql, "WEWORK-7").await;
        let view = selected_issue_response(&mysql, &project, "Viewer", 5, "owner", &issue)
            .await
            .expect("projection");
        assert!(view.can_view_detail());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 3);
        assert!(queries[0].sql.contains("loop_items.project_key = 'WEWORK'"));
        assert!(queries[1].sql.ends_with(
            "WHERE loop_item_executions.loop_item_id = 'WEWORK-7' \
             ORDER BY loop_item_executions.id DESC LIMIT 1"
        ));
        assert!(queries[2].sql.ends_with(
            "WHERE loop_items.id IN ('WEWORK-7') \
             AND loop_items.resource_type IN ('task')"
        ));
    }
}

pub(super) mod feedback;
