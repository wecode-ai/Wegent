// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Upload a diagnostic bundle to GitLab and mirror it in delivery storage.
use super::{
    base64_url_no_pad, decode_attachment_id, external_attachment_key, find_matches, item_number,
    match_legacy_at, match_wegent_at,
};
use crate::{
    ExternalIssueReads,
    board_snapshot::{
        external_provider::{self as provider, RequestError},
        repository::{BoardSnapshotRepository, has_permission},
    },
    delivery_storage,
    loop_item_pages::{get_issue, projection::issue_response_with},
    loop_tasks::{http_error::HttpError, loop_repository::LoopItemRepository},
};
use brz_http::{Method, RequestHttp};
use brz_http_server::{StatusCode, Upload};
use serde_json::{Value, json};
use wegent_http_compat::FastApiError;

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        "GitLab upload did not return an attachment link",
    )
}

fn upload_marker(upload: &Value, item_id: &str) -> Result<(String, String), FastApiError> {
    let markdown = upload["markdown"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(unavailable)?;
    let url = ["full_path", "url"]
        .into_iter()
        .filter_map(|k| upload[k].as_str())
        .find(|s| !s.is_empty())
        .or_else(|| markdown.split_once("](")?.1.split_once(')').map(|s| s.0))
        .unwrap_or_default();
    let id = format!("gitlab-{}", base64_url_no_pad(&format!("{item_id}\n{url}")));
    Ok((
        id.clone(),
        format!("{markdown}\n<!-- wegent-attachment:{id} -->"),
    ))
}

struct Previous {
    id: String,
    update: Option<String>,
    markdown: String,
    image: bool,
}

fn previous(
    description: &str,
    item_id: &str,
    name: &str,
) -> Result<Option<Previous>, FastApiError> {
    // Look up the known filename directly. An unrelated bracket in a large
    // report must not start another full Markdown scan.
    let prefix = format!("[{name}](");
    for (offset, _) in description.match_indices(&prefix) {
        let start = if description[..offset].ends_with('!') {
            offset - 1
        } else {
            offset
        };
        let Some((_, found)) =
            match_wegent_at(description, start).or_else(|| match_legacy_at(description, start))
        else {
            continue;
        };
        if found.name != name {
            continue;
        }
        let (owner, url) = decode_attachment_id(&found.id)?;
        if owner != item_id {
            continue;
        }
        let (update, markdown) = if found.text.contains("wegent://attachments/") {
            let native = format!("[{name}]({url})\n<!-- wegent-attachment:{} -->", found.id);
            (Some(description.replace(&found.text, &native)), native)
        } else {
            (None, found.text)
        };
        return Ok(Some(Previous {
            id: found.id,
            update,
            markdown,
            image: found.image,
        }));
    }
    Ok(None)
}

// Escape control characters and quotes in multipart filenames like httpx.
fn multipart_filename(name: &str) -> String {
    let mut escaped = String::new();
    for c in name.chars() {
        match c {
            '\u{0}'..='\u{1f}' | '"' => escaped.push_str(&format!("%{:02X}", c as u32)),
            '\\' => escaped.push_str("\\\\"),
            _ => escaped.push(c),
        }
    }
    escaped
}

async fn upload(
    http: &RequestHttp<'_>,
    token: &str,
    url: &str,
    name: &str,
    bundle: &Upload,
    default_mime: &str,
) -> Result<Value, FastApiError> {
    let name = multipart_filename(name);
    let mime = bundle
        .content_type
        .as_deref()
        .filter(|s| !s.is_empty() && !s.contains(['\r', '\n']))
        .unwrap_or(default_mime);
    let boundary = crate::project_store::new_uuid().replace('-', "");
    let header = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n"
    );
    let footer = format!("\r\n--{boundary}--\r\n");
    let length = header.len() + bundle.bytes.len() + footer.len();
    // Share the ZIP buffer with the subsequent storage mirror. Only the
    // multipart envelope needs allocation, even for a large diagnostic file.
    let frames = [header.into(), bundle.bytes.clone(), footer.into()]
        .into_iter()
        .map(|bytes| Ok::<_, std::convert::Infallible>(hyper::body::Frame::data(bytes)));
    let body = brz_http::Body::wrap(http_body_util::StreamBody::new(futures_util::stream::iter(
        frames,
    )));
    let request = http
        .post(url)
        .map_err(|_| unavailable())?
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("content-length", length)
        .body(body);
    provider::send_json(provider::authorize(request, token, "gitlab"))
        .await
        .map_err(RequestError::into_fastapi)
}

#[allow(clippy::too_many_arguments)]
pub async fn upload_feedback(
    state: &ExternalIssueReads<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    name: &str,
    bundle: &Upload,
    max: usize,
    renew: impl AsyncFnOnce() -> Result<(), FastApiError> + Send,
) -> Result<(), FastApiError> {
    publish_gitlab(
        state, project_id, item_id, user_id, name, bundle, max, true, renew,
    )
    .await?
    .ok_or_else(unavailable)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn upload_gitlab(
    state: &ExternalIssueReads<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    name: &str,
    bundle: &Upload,
    max: usize,
    feedback: bool,
) -> Result<Option<super::AttachmentResponse>, FastApiError> {
    publish_gitlab(
        state,
        project_id,
        item_id,
        user_id,
        name,
        bundle,
        max,
        feedback,
        async || Ok(()),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn publish_gitlab(
    state: &ExternalIssueReads<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    name: &str,
    bundle: &Upload,
    max: usize,
    feedback: bool,
    renew: impl AsyncFnOnce() -> Result<(), FastApiError> + Send,
) -> Result<Option<super::AttachmentResponse>, FastApiError> {
    let (project, number, issue) =
        editable_issue(state, Some(project_id), item_id, user_id).await?;
    let http = state.attachment_http;
    let description = issue.raw_body("gitlab");
    let prior = previous(description, item_id, name)?;
    let existing = prior.is_some();
    if !feedback && !existing && description.contains(name) {
        return Ok(None);
    }
    let default_mime = if feedback {
        "application/zip"
    } else {
        "application/octet-stream"
    };
    let (mut mime, mut size, mut creator) = (
        Some(
            bundle
                .content_type
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(default_mime)
                .to_owned(),
        ),
        bundle.bytes.len() as i64,
        user_id,
    );
    let conflict = |s: String| FastApiError::detail(StatusCode::CONFLICT, s);
    let (config, token) =
        provider::resolve_provider_config(state.jwt_key, &project).map_err(conflict)?;
    let repo = provider::provider_repository(&config).map_err(conflict)?;
    let (id, update, markdown) = if let Some(found) = prior {
        mime = found.image.then(|| "image/*".to_owned());
        size = 0;
        creator = super::creator_id(&issue.labels());
        (found.id, found.update, found.markdown)
    } else {
        if bundle.bytes.len() > max {
            return Err(FastApiError::detail(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Feedback bundle is too large",
            ));
        }
        let url = format!(
            "{}/projects/{}/uploads",
            provider::api_base("gitlab", &config),
            provider::url_encode_path(&repo)
        );
        let uploaded = upload(http, &token, &url, name, bundle, default_mime).await?;
        let (id, marker) = upload_marker(&uploaded, item_id)?;
        (
            id,
            Some(
                format!("{}\n\n{marker}", description.trim_end())
                    .trim()
                    .to_owned(),
            ),
            marker,
        )
    };
    renew().await?;
    if let Some(text) = update {
        let url = provider::issue_get_url("gitlab", &config, &repo, number);
        let request = http
            .request(Method::PUT, &url)
            .map_err(|_| unavailable())?
            .json(&json!({"description":text}));
        let updated = provider::send_json(provider::authorize(request, &token, "gitlab"))
            .await
            .map_err(RequestError::into_fastapi)?;
        if feedback
            && (updated["iid"].as_i64() != Some(number)
                || !updated["description"]
                    .as_str()
                    .is_some_and(|s| s.contains(&markdown)))
        {
            return Err(unavailable());
        }
    }
    if bundle.bytes.len() > max {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "TODO attachment is too large",
        ));
    }
    delivery_storage::write_attachment(
        http,
        &external_attachment_key(&id),
        &bundle.bytes,
        "application/octet-stream",
    )
    .await
    .map_err(|_| {
        FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Delivery object storage is unavailable",
        )
    })?;
    let (_, url) = decode_attachment_id(&id)?;
    let created = issue
        .attachment_time(existing)
        .map(crate::loop_item_pages::projection::datetime_reformat)
        .unwrap_or_else(super::python_iso_now);
    Ok(Some(super::AttachmentResponse::build(
        id,
        item_id.to_owned(),
        name.to_owned(),
        mime,
        size,
        super::hex_sha256(&url),
        creator,
        Some(created),
        Some(markdown),
    )))
}

async fn editable_issue(
    state: &ExternalIssueReads<'_>,
    project_id: Option<&str>,
    item_id: &str,
    user_id: i32,
) -> Result<
    (
        crate::board_snapshot::repository::ProjectRow,
        i64,
        crate::loop_item_pages::PageIssue,
    ),
    FastApiError,
> {
    let project = LoopItemRepository::new(state.mysql)
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    if project_id.is_some_and(|id| project.id != id) || project.task_provider() != "gitlab" {
        return Err(HttpError::todo_not_found().into());
    }
    let access = BoardSnapshotRepository::new(state.mysql)
        .require_cloud_project_role(
            project
                .id
                .parse()
                .map_err(|_| HttpError::cloud_project_not_found())?,
            user_id,
        )
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    if !has_permission(&access.role, "Developer") {
        return Err(HttpError::insufficient_permission().into());
    }
    let number = item_number(&project, item_id).ok_or_else(HttpError::todo_not_found)?;
    let http = state.attachment_http;
    let issue = get_issue(http, state.jwt_key, &project, number).await?;
    let view = issue_response_with(
        state.mysql,
        &project,
        &access.role,
        user_id,
        &issue,
        true,
        true,
        None,
    )
    .await
    .map_err(HttpError::internal)?;
    if !view.can_view_detail() {
        return Err(HttpError::todo_not_found().into());
    }
    Ok((project, number, issue))
}

pub async fn delete_gitlab(
    state: &ExternalIssueReads<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    attachment_id: &str,
) -> Result<(), FastApiError> {
    delete_by_id(state, Some((project_id, item_id)), user_id, attachment_id).await
}

pub(in crate::loop_item_attachments) async fn delete_by_id(
    state: &ExternalIssueReads<'_>,
    scope: Option<(&str, &str)>,
    user_id: i32,
    attachment_id: &str,
) -> Result<(), FastApiError> {
    let (item_id, _) = decode_attachment_id(attachment_id)?;
    if scope.is_some_and(|(_, expected)| expected != item_id) {
        return Err(HttpError::todo_not_found().into());
    }
    let (project, number, issue) =
        editable_issue(state, scope.map(|(project, _)| project), &item_id, user_id).await?;
    let http = state.attachment_http;
    let description = issue.raw_body("gitlab");

    let mut markers = find_matches(description, match_wegent_at);
    markers.extend(find_matches(description, match_legacy_at));
    let mut updated = description.to_owned();
    for marker in markers.into_iter().filter(|m| m.id == attachment_id) {
        updated = updated.replace(&marker.text, "");
    }
    if updated == description {
        return Err(HttpError::todo_not_found().into());
    }
    let conflict = |s: String| FastApiError::detail(StatusCode::CONFLICT, s);
    let (config, token) =
        provider::resolve_provider_config(state.jwt_key, &project).map_err(conflict)?;
    let repo = provider::provider_repository(&config).map_err(conflict)?;
    let url = provider::issue_get_url("gitlab", &config, &repo, number);
    let request = http
        .request(Method::PUT, &url)
        .map_err(|_| unavailable())?
        .json(&json!({"description":updated.trim()}));
    provider::send_json(provider::authorize(request, &token, "gitlab"))
        .await
        .map_err(RequestError::into_fastapi)?;
    delivery_storage::delete_object(http, &external_attachment_key(attachment_id))
        .await
        .map_err(|_| unavailable())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multipart_filenames_preserve_unicode_without_injecting_headers() {
        assert_eq!(multipart_filename("图 1\r\n\".jpg"), "图 1%0D%0A%22.jpg");
    }
    #[test]
    fn retries_reuse_an_existing_marker_and_repair_legacy_links() {
        let upload =
            json!({"markdown":"[test.zip](/uploads/test.zip)","full_path":"/org/uploads/test.zip"});
        let (id, markdown) = upload_marker(&upload, "A-1").unwrap();
        assert_eq!(
            previous(&markdown, "A-1", "test.zip")
                .unwrap()
                .map(|m| (m.id, m.update)),
            Some((id.clone(), None))
        );
        assert!(previous(&markdown, "A-2", "test.zip").unwrap().is_none());
        let legacy = format!("[test.zip](wegent://attachments/{id})");
        let rewrite = previous(&legacy, "A-1", "test.zip")
            .unwrap()
            .unwrap()
            .update;
        assert!(
            rewrite
                .unwrap()
                .contains("[test.zip](/org/uploads/test.zip)")
        );
        assert_eq!(
            upload_marker(&json!({}), "A-1").unwrap_err().status(),
            StatusCode::BAD_GATEWAY
        );
    }
}
