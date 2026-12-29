// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/cloud-projects/files/{file_id}/access` — a presigned download
//! URL for one cloud workspace file.
//!
//! Mirrors `app.api.endpoints.cloud_projects.access_cloud_file`:
//! `cloud_file_service.access_url(db, file_id, user_id)`:
//!
//! 1. `get` — `db.get(CloudProjectFile, file_id)`, the polymorphic `file`
//!    entity read; a missing row is `404 "Cloud file not found"`;
//! 2. `require_cloud_project_role(db, file.cloud_project_id, user_id)` — the
//!    point form of `project_access_query`, the caller's permission sources,
//!    and the `db.get(CloudProject, str(project_id))` entity re-read; no
//!    permission source is `404 "Cloud project not found"`, a role below
//!    `Viewer` is `403 "Insufficient permission"`;
//! 3. `kind != "file"` or an absent `object_key` is
//!    `409 "Path is not a file"`;
//! 4. `delivery_storage.download_url(object_key)` — the MinIO/S3 SigV4
//!    presigned `GET` URL with the source's 900-second lifetime.
//!
//! The flexible JWT/API-key/task-token principal is the route's
//! `get_current_user_jwt_apikey_tasktoken` dependency.
mod operations;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql};
use chrono::NaiveDateTime;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_identity::flexible_auth::FlexibleUser;

use crate::ProjectState;
use crate::cloud_projects::members::{has_permission, project_entity};
use crate::cloud_projects::{
    AccessSession, LOOP_ITEMS_COLUMNS, cloud_project_not_found, internal_error, parse_project_id,
    project_access_details, role_for_priority,
};
use crate::delivery_storage;
use crate::http_compat::FastApiError;

/// `CloudFileAccessResponse` (`app.schemas.cloud_file`): field order `url`,
/// `expires_in_seconds`.
#[derive(Debug, serde::Serialize)]
struct CloudFileAccessResponse {
    url: String,
    expires_in_seconds: u64,
}

/// The fields `access_url` reads from the `db.get(CloudProjectFile, id)` row.
#[derive(Debug, FromMysqlRow)]
struct CloudFileRow {
    #[mysql(rename = "loop_items_cloud_project_id")]
    cloud_project_id: Option<String>,
    #[mysql(rename = "loop_items_kind")]
    kind: Option<String>,
    #[mysql(rename = "loop_items_object_key")]
    object_key: Option<String>,
}

/// `db.get(CloudProjectFile, file_id)`: the polymorphic `file` entity read.
/// SQLAlchemy inlines the integer primary key and renders the labeled
/// `loop_items.<column> AS loop_items_<column>` projection, matching the
/// recorded `COM_QUERY` for the access request.
fn file_lookup_sql(file_id: i64) -> String {
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {file_id} AND loop_items.resource_type IN ('file')"
    )
}

/// FastAPI parses `file_id` as `int`; a non-integer segment is the standard
/// `int_parsing` validation error.
fn parse_file_id(value: &str) -> Result<i64, FastApiError> {
    value.parse::<i64>().map_err(|_| {
        FastApiError::validation(serde_json::json!([{
            "type": "int_parsing",
            "loc": ["path", "file_id"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": value,
        }]))
    })
}

/// `collaboration_permission_service.check`'s `str(resource_id).isdecimal()`
/// guard, followed by the `int(...)` conversion the access query applies. A
/// missing, empty, or non-decimal project id grants nothing and issues no
/// access statement.
fn project_number(cloud_project_id: Option<&str>) -> Option<i64> {
    let value = cloud_project_id?;
    if value.is_empty() || !value.chars().all(|character| character.is_ascii_digit()) {
        return None;
    }
    value.parse::<i64>().ok()
}

/// `404 "Cloud file not found"` raised when `db.get(CloudProjectFile, id)`
/// returns no row.
fn cloud_file_not_found() -> FastApiError {
    FastApiError::not_found("Cloud file not found")
}

/// GET /api/v1/cloud-projects/files/{file_id}/access: the route free
/// function, injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/cloud-projects/files/:file_id/access", group = project_coordination)]
async fn access_cloud_file(
    #[inject(state)] state: &ProjectState,
    file_id: &str,
    #[auth] current_user: FlexibleUser,
) -> Result<CloudFileAccessResponse, FastApiError> {
    cloud_file_access(
        &state.mysql,
        &state.attachment_http,
        file_id,
        current_user.id,
    )
    .await
}

#[brz_http_server::get("/api/v1/projects/files/:file_id/access", group = project_coordination)]
async fn access_cloud_file_alias(
    #[inject(state)] state: &ProjectState,
    file_id: &str,
    #[auth] current_user: FlexibleUser,
) -> Result<CloudFileAccessResponse, FastApiError> {
    access_cloud_file(state, file_id, current_user).await
}

/// Handler body for `GET /api/v1/cloud-projects/files/{file_id}/access`.
async fn cloud_file_access<M: Mysql>(
    mysql: &M,
    client: &brz_http::Client,
    file_id: &str,
    user_id: i32,
) -> Result<CloudFileAccessResponse, FastApiError> {
    let file_id = parse_file_id(file_id)?;

    // `CloudFileService.get`: `db.get(CloudProjectFile, file_id)`.
    let file: Option<CloudFileRow> = mysql
        .fetch_optional(file_lookup_sql(file_id), ())
        .await
        .map_err(internal_error)?;
    let Some(file) = file else {
        return Err(cloud_file_not_found());
    };

    // `require_cloud_project_role(db, file.cloud_project_id, user_id)` with
    // the default `Viewer` requirement.
    let project_number =
        project_number(file.cloud_project_id.as_deref()).ok_or_else(cloud_project_not_found)?;
    require_viewer(mysql, project_number, user_id).await?;

    // `if file.kind != "file" or not file.object_key`.
    if file.kind.as_deref() != Some("file")
        || !file
            .object_key
            .as_deref()
            .is_some_and(|key| !key.is_empty())
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Path is not a file",
        ));
    }

    let object_key = file.object_key.unwrap_or_default();
    let url = delivery_storage::download_url(client, &object_key)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(CloudFileAccessResponse {
        url,
        expires_in_seconds: delivery_storage::DOWNLOAD_URL_EXPIRES_SECONDS,
    })
}

/// `require_cloud_project_role(db, project_id, user_id)` with the default
/// `Viewer` requirement: the `check` access statement, the permission-source
/// reads, the `db.get(CloudProject, str(project_id))` entity re-read, and the
/// role comparison.
async fn require_viewer<M: Mysql>(
    mysql: &M,
    project_number: i64,
    user_id: i32,
) -> Result<(), FastApiError> {
    let access = project_access_details(mysql, project_number, user_id, AccessSession::Request)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    // `ROLES_BY_PRIORITY[priority]` raises for an unmapped priority; the
    // source surfaces that as an unhandled 500.
    let role = role_for_priority(access.priority).ok_or_else(|| {
        FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    })?;
    // `db.get(CloudProject, str(project_id))` runs before the role comparison;
    // its row is request-owned even though the file handlers do not use it.
    project_entity(mysql, project_number)
        .await
        .map_err(internal_error)?;
    if !has_permission(role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(())
}

/// `CloudFileListResponse` (`app.schemas.cloud_file`): the `items` envelope.
#[derive(Debug, serde::Serialize)]
pub struct CloudFileListResponse {
    items: Vec<CloudFileResponse>,
}

/// `CloudFileResponse` (`app.schemas.cloud_file`): field order matches the
/// Pydantic schema. `content_type` and `sha256` normalize an empty string to
/// `null` via `normalize_empty_optional_text`.
#[derive(Debug, serde::Serialize)]
struct CloudFileResponse {
    id: String,
    cloud_project_id: String,
    path: String,
    name: String,
    kind: String,
    content_type: Option<String>,
    size_bytes: i64,
    sha256: Option<String>,
    description: String,
    created_by_user_id: i32,
    updated_by_user_id: i32,
    version: i64,
    created_at: String,
    updated_at: String,
}

/// Query parameters for `GET /api/v1/cloud-projects/{project_id}/files`:
/// `prefix: str | None = Query(default=None)`.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct CloudFilesQuery {
    prefix: Option<String>,
}

/// The `loop_items` columns `CloudFileResponse` reads, selected with the
/// shared labeled projection.
#[derive(Debug, FromMysqlRow)]
struct CloudFileListRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_cloud_project_id")]
    cloud_project_id: Option<String>,
    #[mysql(rename = "loop_items_path")]
    path: Option<String>,
    #[mysql(rename = "loop_items_name")]
    name: Option<String>,
    #[mysql(rename = "loop_items_kind")]
    kind: Option<String>,
    #[mysql(rename = "loop_items_content_type")]
    content_type: Option<String>,
    #[mysql(rename = "loop_items_size_bytes")]
    size_bytes: Option<i64>,
    #[mysql(rename = "loop_items_sha256")]
    sha256: Option<String>,
    #[mysql(rename = "loop_items_description")]
    description: Option<String>,
    #[mysql(rename = "loop_items_created_by_user_id")]
    created_by_user_id: Option<i32>,
    #[mysql(rename = "loop_items_updated_by_user_id")]
    updated_by_user_id: Option<i32>,
    #[mysql(rename = "loop_items_version")]
    version: i64,
    #[mysql(rename = "loop_items_created_at")]
    created_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_updated_at")]
    updated_at: Option<NaiveDateTime>,
}

/// GET /api/v1/cloud-projects/{project_id}/files: the route free function,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/files", group = project_coordination)]
async fn list_cloud_files(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] current_user: FlexibleUser,
    query: brz_http_server::Query<CloudFilesQuery>,
) -> Result<CloudFileListResponse, FastApiError> {
    cloud_files(
        &state.mysql,
        project_id,
        current_user.id,
        query.prefix.as_deref(),
    )
    .await
}

#[brz_http_server::get("/api/v1/projects/:project_id/files", group = project_coordination)]
async fn list_cloud_files_alias(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] current_user: FlexibleUser,
    query: brz_http_server::Query<CloudFilesQuery>,
) -> Result<CloudFileListResponse, FastApiError> {
    list_cloud_files(state, project_id, current_user, query).await
}

/// Handler body for `GET /api/v1/cloud-projects/{project_id}/files`.
///
/// Mirrors `app.api.endpoints.cloud_projects.list_cloud_files`:
/// `cloud_file_service.list(db, project_id, user_id, prefix)` authorizes the
/// caller with `require_cloud_project_role(Viewer)`, then reads the project's
/// `resource_type='file'` rows ordered by `kind DESC, path`. A non-empty
/// `prefix` is normalized by `normalize_cloud_path` and filters the rows to
/// that path or its descendants.
pub async fn cloud_files<M: Mysql>(
    mysql: &M,
    project_id: &str,
    user_id: i32,
    prefix: Option<&str>,
) -> Result<CloudFileListResponse, FastApiError> {
    // FastAPI parses `project_id` as `int` before the endpoint body runs.
    let project_number = parse_project_id(project_id)?;
    require_viewer(mysql, project_number, user_id).await?;

    let statement = list_files_sql(project_number, prefix)?;
    let rows: Vec<CloudFileListRow> = mysql
        .fetch_all(statement, ())
        .await
        .map_err(internal_error)?;
    Ok(CloudFileListResponse {
        items: rows.iter().map(cloud_file_response).collect(),
    })
}

/// `cloud_file_service.list`'s row statement. The project id is inlined as an
/// integer, exactly as the recorded `COM_QUERY` renders it, and the
/// single-table-inheritance discriminator is appended after the filters.
fn list_files_sql(project_number: i64, prefix: Option<&str>) -> Result<String, FastApiError> {
    let mut statement = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = {project_number}"
    );
    if let Some(safe_prefix) = prefix
        .filter(|value| !value.is_empty())
        .map(normalize_cloud_path)
        .transpose()?
    {
        let exact = quote_sql_literal(&safe_prefix);
        let descendants = quote_sql_literal(&format!("{safe_prefix}/%"));
        statement.push_str(&format!(
            " AND (loop_items.path = {exact} OR loop_items.path LIKE {descendants})"
        ));
    }
    statement.push_str(
        " AND loop_items.resource_type IN ('file') \
         ORDER BY loop_items.kind DESC, loop_items.path",
    );
    Ok(statement)
}

/// `normalize_cloud_path`: normalize separators and collapse redundant
/// segments like `PurePosixPath`; reject `.`-only/`..` paths that escape the
/// project root with the source's `422 "Invalid path"`.
fn normalize_cloud_path(value: &str) -> Result<String, FastApiError> {
    let normalized = value.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    // `PurePosixPath` collapses empty and `.` segments; only literal `..`
    // survives and marks the path as escaping the project root.
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(invalid_path());
        }
        segments.push(segment);
    }
    if trimmed.is_empty() {
        return Err(invalid_path());
    }
    if segments.is_empty() {
        return Ok(".".to_string());
    }
    Ok(segments.join("/"))
}

fn invalid_path() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid path")
}

/// `CloudFileResponse.model_validate(file)`: project the row fields, turning
/// an empty optional text value into `null`.
fn cloud_file_response(row: &CloudFileListRow) -> CloudFileResponse {
    CloudFileResponse {
        id: row.id.clone(),
        cloud_project_id: row.cloud_project_id.clone().unwrap_or_default(),
        path: row.path.clone().unwrap_or_default(),
        name: row.name.clone().unwrap_or_default(),
        kind: row.kind.clone().unwrap_or_default(),
        content_type: row.content_type.clone().filter(|value| !value.is_empty()),
        size_bytes: row.size_bytes.unwrap_or(0),
        sha256: row.sha256.clone().filter(|value| !value.is_empty()),
        description: row.description.clone().unwrap_or_default(),
        created_by_user_id: row.created_by_user_id.unwrap_or(0),
        updated_by_user_id: row.updated_by_user_id.unwrap_or(0),
        version: row.version,
        created_at: row.created_at.map(isoformat).unwrap_or_default(),
        updated_at: row.updated_at.map(isoformat).unwrap_or_default(),
    }
}

/// Pydantic naive-`datetime` serialization: `isoformat()` without an offset,
/// with microseconds only when nonzero.
fn isoformat(value: NaiveDateTime) -> String {
    let base = value.format("%Y-%m-%dT%H:%M:%S").to_string();
    let micros = value.and_utc().timestamp_subsec_micros();
    if micros == 0 {
        base
    } else {
        format!("{base}.{micros:06}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode as HttpStatus;
    use wegent_backend_test_support::KindQueryCapture;
    use wegent_storage::minio_client::MinioConfig;

    fn client() -> brz_http::Client {
        brz_http::Client::builder().build().expect("HTTP client")
    }

    #[test]
    fn file_lookup_is_the_recorded_inline_text_statement() {
        let sql = file_lookup_sql(7479007882930164384);
        assert_eq!(
            sql,
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.id = 7479007882930164384 \
                 AND loop_items.resource_type IN ('file')"
            )
        );
        // The recorded `db.get(CloudProjectFile, ...)` renders the labeled
        // entity projection, unlike the unlabeled `db.get` reads used by the
        // loop-task assignment path.
        assert!(sql.starts_with("SELECT loop_items.id AS loop_items_id"));
        assert!(!sql.contains('?'));
        assert!(sql.ends_with("resource_type IN ('file')"));
    }

    #[test]
    fn non_integer_file_id_is_a_path_validation_error() {
        let error = parse_file_id("not-a-number").unwrap_err();
        assert_eq!(error.status(), HttpStatus::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn project_number_rejects_missing_and_non_decimal_ids() {
        assert_eq!(
            project_number(Some("5049883596412196850")),
            Some(5049883596412196850)
        );
        assert_eq!(project_number(None), None);
        assert_eq!(project_number(Some("")), None);
        assert_eq!(project_number(Some("-1")), None);
        assert_eq!(project_number(Some("abc")), None);
    }

    #[tokio::test]
    async fn missing_file_is_not_found_and_issues_only_the_lookup() {
        let mysql = KindQueryCapture::default();
        let error = cloud_file_access(&mysql, &client(), "7479007882930164384", 86)
            .await
            .unwrap_err();
        assert_eq!(error.status(), HttpStatus::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Cloud file not found"));

        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 0);
        assert!(queries[0].sql.contains(
            "WHERE loop_items.id = 7479007882930164384 AND loop_items.resource_type IN ('file')"
        ));
    }

    #[test]
    fn presigned_download_url_matches_the_recorded_shape() {
        let config = MinioConfig {
            endpoint: "http://s3.example.invalid:9100".into(),
            access_key: "ak".into(),
            secret_key: "sk".into(),
            bucket: "wegent-deliveries".into(),
            region: "us-east-1".into(),
        };
        let url = delivery_storage::presigned_get_url(
            &config,
            "projects/0c2e5c76-4421-4920-b51c-c02e0d923f37/shared/pmo-daily/daily-2026-12-03-v0001.md",
            "20261204T034449Z",
            900,
        );
        assert!(url.starts_with(
            "http://s3.example.invalid:9100/wegent-deliveries/projects/0c2e5c76-4421-4920-b51c-c02e0d923f37/shared/pmo-daily/daily-2026-12-03-v0001.md?"
        ));
        assert!(url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(url.contains("X-Amz-Credential=ak%2F20261204%2Fus-east-1%2Fs3%2Faws4_request"));
        assert!(url.contains("X-Amz-Date=20261204T034449Z"));
        assert!(url.contains("X-Amz-Expires=900"));
        assert!(url.contains("X-Amz-SignedHeaders=host"));
        assert!(url.contains("&X-Amz-Signature="));
    }

    #[test]
    fn files_list_statement_is_the_recorded_text_statement() {
        let sql = list_files_sql(6687891055838534019, None).unwrap();
        assert_eq!(
            sql,
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.cloud_project_id = 6687891055838534019 \
                 AND loop_items.resource_type IN ('file') \
                 ORDER BY loop_items.kind DESC, loop_items.path"
            )
        );
        assert!(sql.starts_with("SELECT loop_items.id AS loop_items_id"));
        assert!(!sql.contains('?'));
    }

    #[test]
    fn files_list_prefix_filters_the_path_and_its_descendants() {
        let sql = list_files_sql(1, Some("shared/pmo-daily")).unwrap();
        assert!(sql.contains(
            "AND (loop_items.path = 'shared/pmo-daily' \
             OR loop_items.path LIKE 'shared/pmo-daily/%') \
             AND loop_items.resource_type IN ('file')"
        ));
    }

    #[test]
    fn empty_prefix_does_not_filter() {
        assert_eq!(
            list_files_sql(1, Some("")).unwrap(),
            list_files_sql(1, None).unwrap()
        );
    }

    #[test]
    fn normalize_cloud_path_matches_pure_posix_path() {
        assert_eq!(normalize_cloud_path("a\\b/").unwrap(), "a/b");
        assert_eq!(normalize_cloud_path("/a//b/./c/").unwrap(), "a/b/c");
        assert_eq!(normalize_cloud_path(".").unwrap(), ".");
        assert_eq!(normalize_cloud_path("/././").unwrap(), ".");

        for invalid in ["", "/", "../etc", "a/../b"] {
            let error = normalize_cloud_path(invalid).unwrap_err();
            assert_eq!(error.status(), HttpStatus::UNPROCESSABLE_ENTITY);
            assert_eq!(error.detail_message(), Some("Invalid path"));
        }
    }

    #[test]
    fn cloud_file_response_matches_the_python_schema() {
        let created_at = chrono::NaiveDate::from_ymd_opt(2026, 12, 4)
            .unwrap()
            .and_hms_micro_opt(3, 40, 24, 123456)
            .unwrap();
        let updated_at = chrono::NaiveDate::from_ymd_opt(2026, 12, 4)
            .unwrap()
            .and_hms_opt(3, 40, 24)
            .unwrap();
        let row = CloudFileListRow {
            id: "6421".into(),
            cloud_project_id: Some("6687891055838534019".into()),
            path: Some("shared/report.md".into()),
            name: Some("report.md".into()),
            kind: Some("file".into()),
            content_type: Some(String::new()),
            size_bytes: Some(1234),
            sha256: Some("abc".into()),
            description: Some(String::new()),
            created_by_user_id: Some(210),
            updated_by_user_id: Some(211),
            version: 2,
            created_at: Some(created_at),
            updated_at: Some(updated_at),
        };
        let value = serde_json::to_value(cloud_file_response(&row)).unwrap();
        // `normalize_empty_optional_text`: an empty string becomes `null`.
        assert_eq!(value["content_type"], serde_json::Value::Null);
        assert_eq!(value["sha256"], "abc");
        assert_eq!(value["size_bytes"], 1234);
        assert_eq!(value["version"], 2);
        assert_eq!(value["created_at"], "2026-12-04T03:40:24.123456");
        assert_eq!(value["updated_at"], "2026-12-04T03:40:24");
    }
}
