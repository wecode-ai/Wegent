// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Keep the executor manager's GET / Connect protocol order and normalization
//! without resolving a second runtime after Stat validated the workspace root.

use super::{ApiError, HttpClient, JsonScalar, TreeEntry};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use wegent_python_compat::json_compat::{python_str, python_truthy};

// Retain the manager's per-request cap in addition to the shared client's
// connect and idle-read limits.
const LIST_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) async fn tree(
    http: &HttpClient,
    base_url: &str,
    task_id: u64,
    path: Option<&str>,
) -> Result<(String, Vec<TreeEntry>), ApiError> {
    let root = super::resolve_executor_workspace_root(http, base_url, task_id)
        .await
        .map_err(super::workspace_root_api_error)?;
    let path = super::normalize_and_validate_workspace_path(path, &root)?;
    let entries = list(http, base_url, &path).await?;
    Ok((path, entries))
}

async fn list(http: &HttpClient, base_url: &str, path: &str) -> Result<Vec<TreeEntry>, ApiError> {
    let response = http
        .endpoint_named(
            format!("{base_url}/filesystem/list-dir"),
            "executor/filesystem/list-dir",
        )
        .map_err(unavailable)?
        .get()
        .query(&[("path", path)])
        .timeout(LIST_TIMEOUT)
        .send()
        .await
        .map_err(unavailable)?;
    if response.status().as_u16() < 400 {
        return entries(response).await;
    }

    // A missing legacy route is different from a missing directory.
    let missing_path = response.status().as_u16() == 404
        && !error_field(response, "detail")
            .await
            .eq_ignore_ascii_case("not found");
    let response = http
        .endpoint_named(
            format!("{base_url}/filesystem.Filesystem/ListDir"),
            "executor/filesystem.Filesystem/ListDir",
        )
        .map_err(unavailable)?
        .post()
        .json(&json!({"path": path, "depth": 1}))
        .timeout(LIST_TIMEOUT)
        .send()
        .await
        .map_err(unavailable)?;
    if response.status().as_u16() < 400 {
        return entries(response).await;
    }
    if missing_path
        || (response.status().as_u16() == 404 && error_field(response, "code").await == "not_found")
    {
        return Err(ApiError::not_found("Path not found"));
    }
    Err(ApiError::bad_gateway("Remote workspace list failed"))
}

fn unavailable(error: brz_http::Error) -> ApiError {
    tracing::warn!(error = %error.without_url(), "[remote_workspace] executor list request failed");
    ApiError::service_unavailable("Failed to query remote workspace")
}

async fn error_field(response: brz_http::Response, key: &str) -> String {
    response
        .json::<Value>()
        .await
        .ok()
        .and_then(|body| body.get(key)?.as_str().map(str::to_owned))
        .unwrap_or_default()
}

async fn entries(response: brz_http::Response) -> Result<Vec<TreeEntry>, ApiError> {
    let payload = response.json::<Value>().await.map_err(|error| {
        if error.is_decode() {
            ApiError::bad_gateway("Invalid remote workspace response")
        } else {
            ApiError::bad_gateway("Remote workspace list failed")
        }
    })?;
    let entries = match payload {
        Value::Array(entries) => entries,
        Value::Object(mut object) => ["entries", "items"]
            .into_iter()
            .find_map(|key| match object.remove(key) {
                Some(Value::Array(entries)) => Some(entries),
                _ => None,
            })
            .unwrap_or_default(),
        _ => return Ok(Vec::new()),
    };
    let mut result = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Value::Object(fields) = entry {
            result.push(normalize_entry(fields));
        }
    }
    Ok(result)
}

fn string_field(field: Option<Value>) -> String {
    match field {
        Some(Value::String(text)) => text,
        Some(value) => python_str(&value),
        None => String::new(),
    }
}

fn normalize_entry(mut fields: serde_json::Map<String, Value>) -> TreeEntry {
    let is_directory = fields.get("is_directory").map_or_else(
        || {
            fields
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind.to_ascii_uppercase().contains("DIRECTORY"))
        },
        python_truthy,
    );
    let size = match fields.remove("size") {
        Some(Value::String(size)) => size.trim().parse().unwrap_or_default(),
        Some(Value::Bool(size)) => i64::from(size),
        Some(value) => JsonScalar::deserialize(value).map_or(0, |size| size.size()),
        None => 0,
    };
    let modified_at = fields
        .remove("modified_at")
        .filter(python_truthy)
        .or_else(|| fields.remove("modified_time"))
        .and_then(|value| JsonScalar::deserialize(value).ok())
        .and_then(JsonScalar::modified_at);
    TreeEntry {
        name: string_field(fields.remove("name")),
        path: string_field(fields.remove("path")),
        is_directory,
        size,
        modified_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_workspace_tree::workspace_root::test_support::server;
    use brz_http_server::StatusCode;

    const ROOT: &str = r#"{"entry":{"path":"/repo","type":"FILE_TYPE_DIRECTORY"}}"#;
    const NO_ROUTE: &str = r#"{"detail":"Not Found"}"#;

    #[tokio::test]
    async fn lists_on_the_executor_that_resolved_the_root() {
        let (base, requests) = server([
            (200, ROOT),
            (200, r#"[{"name":"dir","path":"/repo/dir","is_directory":true,"size":42,"modified_at":1788506419}]"#),
        ]).await;
        let http = HttpClient::builder().build().unwrap();
        let (path, entries) = tree(&http, &base, 42, None).await.unwrap();
        let requests = requests.await.unwrap();
        assert!(requests[0].starts_with("POST /filesystem.Filesystem/Stat "));
        assert!(requests[1].starts_with("GET /filesystem/list-dir?path=%2Frepo "));
        assert_eq!(path, "/repo");
        assert_eq!(
            json!(entries),
            json!([{"name":"dir","path":"/repo/dir","is_directory":true,"size":42,"modified_at":"2026-09-04T07:20:19Z"}])
        );
    }

    #[tokio::test]
    async fn validates_the_requested_path_before_listing() {
        let (base, requests) = server([(200, ROOT)]).await;
        let http = HttpClient::builder().build().unwrap();
        let error = tree(&http, &base, 42, Some("/repo-other"))
            .await
            .err()
            .unwrap();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert_eq!(requests.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn connects_when_the_legacy_route_is_missing() {
        let (base, requests) = server([
            (404, NO_ROUTE),
            (200, r#"{"entries":[{"name":"dir","path":"/repo/dir","type":"FILE_TYPE_DIRECTORY","size":"42","modified_time":"2026-09-04T07:20:19Z"}]}"#),
        ]).await;
        let http = HttpClient::builder().build().unwrap();
        let entries = list(&http, &base, "/repo").await.unwrap();
        let requests = requests.await.unwrap();
        assert!(requests[1].starts_with("POST /filesystem.Filesystem/ListDir "));
        assert_eq!(
            serde_json::from_str::<Value>(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap(),
            json!({"path":"/repo","depth":1})
        );
        assert_eq!(
            json!(entries),
            json!([{"name":"dir","path":"/repo/dir","is_directory":true,"size":42,"modified_at":"2026-09-04T07:20:19Z"}])
        );
    }

    #[tokio::test]
    async fn accepts_items_and_preserves_explicit_directory_flags() {
        let (base, requests) = server([(200, r#"{"items":[null,{"name":"file","path":"/repo/file","type":"DIRECTORY","is_directory":false,"size":"invalid","modified_at":0,"modified_time":"2026-09-04T07:20:19Z"}]}"#)]).await;
        let http = HttpClient::builder().build().unwrap();
        let entries = list(&http, &base, "/repo").await.unwrap();
        requests.await.unwrap();
        assert_eq!(
            json!(entries),
            json!([{"name":"file","path":"/repo/file","is_directory":false,"size":0,"modified_at":"2026-09-04T07:20:19Z"}])
        );
    }

    #[tokio::test]
    async fn distinguishes_missing_paths_from_missing_routes() {
        let http = HttpClient::builder().build().unwrap();
        for (legacy, connect, status) in [
            (NO_ROUTE, NO_ROUTE, StatusCode::BAD_GATEWAY),
            (NO_ROUTE, r#"{"code":"not_found"}"#, StatusCode::NOT_FOUND),
            (
                r#"{"detail":"Path not found"}"#,
                NO_ROUTE,
                StatusCode::NOT_FOUND,
            ),
        ] {
            let (base, requests) = server([(404, legacy), (404, connect)]).await;
            let error = list(&http, &base, "/repo/missing").await.err().unwrap();
            assert_eq!(error.status(), status);
            requests.await.unwrap();
        }
    }
}
