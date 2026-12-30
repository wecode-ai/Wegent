// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/projects/{project_id}/tasks` — one page of an accessible
//! project's active tasks (`app.api.endpoints.projects.list_project_tasks_endpoint`
//! -> `project_task_queries.list_project_tasks`): the readable project, the
//! optional title-filtered total, the cursor/offset page ordered by
//! `(created_at, id)` descending, and the opaque next-page cursor.
use std::sync::Arc;

use base64::Engine as _;
use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlResult};
use chrono::{NaiveDateTime, Timelike};
use serde_json::json;
use wegent_backend_persistence::project_projection::PROJECT_COLUMNS;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_task_store::task_store::ProjectTaskSummary;

use super::delete::preview::{self, DeletionScope};
use super::{
    ProjectRow, ProjectTaskItem, parse_client_origin, parse_include_flag, pydantic_datetime,
};
use crate::ProjectsState;
use crate::http_compat::FastApiError;

/// `datetime.isoformat()`: seconds when the value has no microseconds,
/// otherwise exactly six fractional digits.
fn python_isoformat(value: NaiveDateTime) -> String {
    if value.nanosecond() / 1_000 == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

/// `ProjectTaskListResponse` (`app.schemas.project`), in the pydantic model's
/// field order. `total` is `null` when `include_total=false`.
#[derive(Debug, serde::Serialize)]
pub(crate) struct ProjectTaskListResponse {
    total: Option<i64>,
    items: Vec<ProjectTaskItem>,
    has_more: bool,
    next_cursor: Option<String>,
}

/// The immutable ordering key of the next page
/// (`{"created_at": <isoformat>, "id": <task id>}`).
#[derive(Debug, serde::Serialize)]
struct TaskCursorPayload {
    created_at: String,
    id: i64,
}

/// `_encode_task_cursor`: URL-safe base64 of the compact JSON payload without
/// padding.
pub(crate) fn encode_task_cursor(task: &ProjectTaskSummary) -> String {
    let payload = TaskCursorPayload {
        created_at: python_isoformat(task.created_at),
        id: task.id,
    };
    let bytes = serde_json::to_vec(&payload).expect("cursor payload serializes");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// `_decode_task_cursor`: a base64 URL-safe payload with exactly the
/// `created_at`/`id` keys, a canonical naive ISO timestamp, and a positive
/// signed-64-bit task id. Everything else is the source's
/// `400 {"detail": "Invalid task cursor"}`.
pub(crate) fn decode_task_cursor(cursor: &str) -> Result<(NaiveDateTime, i64), FastApiError> {
    let invalid = || FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid task cursor");
    let mut padded = cursor.to_string();
    let remainder = padded.len() % 4;
    if remainder != 0 {
        padded.push_str(&"=".repeat(4 - remainder));
    }
    let bytes = base64::engine::general_purpose::URL_SAFE
        .decode(padded)
        .map_err(|_| invalid())?;
    let payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let serde_json::Value::Object(object) = payload else {
        return Err(invalid());
    };
    if object.len() != 2 || !object.contains_key("created_at") || !object.contains_key("id") {
        return Err(invalid());
    }
    let created_text = object
        .get("created_at")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    // Python's `type(task_id) is not int`: JSON bools/floats/strings fail.
    let task_id = object
        .get("id")
        .and_then(serde_json::Value::as_i64)
        .filter(|task_id| *task_id > 0)
        .ok_or_else(invalid)?;
    let created_at = NaiveDateTime::parse_from_str(created_text, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(created_text, "%Y-%m-%dT%H:%M:%S%.f"))
        .ok()
        .filter(|value| {
            chrono::Datelike::year(value) >= 1000 && python_isoformat(*value) == created_text
        })
        .ok_or_else(invalid)?;
    Ok((created_at, task_id))
}

/// One FastAPI query int with its `ge`/`le` bounds.
fn parse_int_query(
    raw: Option<&str>,
    field: &str,
    default: i64,
    min: i64,
    max: Option<i64>,
) -> Result<i64, FastApiError> {
    let Some(raw) = raw else {
        return Ok(default);
    };
    let value: i64 = raw.trim().parse().map_err(|_| {
        FastApiError::validation(json!([{
            "type": "int_parsing",
            "loc": ["query", field],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": raw,
        }]))
    })?;
    if value < min {
        return Err(FastApiError::validation(json!([{
            "type": "greater_than_equal",
            "loc": ["query", field],
            "msg": format!("Input should be greater than or equal to {min}"),
            "input": value,
            "ctx": {"ge": min},
        }])));
    }
    if let Some(max) = max.filter(|max| value > *max) {
        return Err(FastApiError::validation(json!([{
            "type": "less_than_equal",
                "loc": ["query", field],
            "msg": format!("Input should be less than or equal to {max}"),
            "input": value,
            "ctx": {"le": max},
        }])));
    }
    Ok(value)
}

/// Validate one optional query string's length bounds (pydantic counts
/// characters, not bytes).
fn validate_query_string(
    raw: Option<String>,
    field: &str,
    min_length: Option<usize>,
    max_length: Option<usize>,
) -> Result<Option<String>, FastApiError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let length = value.chars().count();
    if let Some(max) = max_length.filter(|max| length > *max) {
        return Err(FastApiError::validation(json!([{
            "type": "string_too_long",
                "loc": ["query", field],
            "msg": format!("String should have at most {max} characters"),
            "input": value,
            "ctx": {"max_length": max},
        }])));
    }
    if let Some(min) = min_length.filter(|min| length < *min) {
        return Err(FastApiError::validation(json!([{
            "type": "string_too_short",
                "loc": ["query", field],
            "msg": format!("String should have at least {min} character"),
            "input": value,
            "ctx": {"min_length": min},
        }])));
    }
    Ok(Some(value))
}

/// The validated `list_project_tasks_endpoint` query parameters.
pub(crate) struct ListProjectTasksParams {
    pub(crate) page: i64,
    pub(crate) limit: i64,
    cursor: Option<String>,
    title: Option<String>,
    pub(crate) include_total: bool,
    pub(crate) include_pending_cleanup: bool,
    pub(crate) client_origin: String,
}

impl ListProjectTasksParams {
    pub(crate) fn parse(
        page: Option<String>,
        limit: Option<String>,
        cursor: Option<String>,
        title: Option<String>,
        include_total: Option<String>,
        include_pending_cleanup: Option<String>,
        client_origin: Option<String>,
    ) -> Result<Self, FastApiError> {
        Ok(Self {
            page: parse_int_query(page.as_deref(), "page", 1, 1, None)?,
            limit: parse_int_query(limit.as_deref(), "limit", 50, 1, Some(100))?,
            cursor: validate_query_string(cursor, "cursor", None, Some(512))?,
            title: validate_query_string(title, "title", Some(1), None)?,
            include_total: parse_include_flag(include_total.as_deref(), "include_total")?,
            include_pending_cleanup: parse_include_flag(
                Some(include_pending_cleanup.as_deref().unwrap_or("false")),
                "include_pending_cleanup",
            )?,
            client_origin: parse_client_origin(client_origin.as_deref())?,
        })
    }
}

/// `readable_projects_query(...).filter(Project.id == project_id).first()`:
/// the owner's or an approved shared-project reader's active project.
///
/// The Source driver renders this SELECT as text (`COM_QUERY`) with the owner,
/// reader, origin, and id inlined rather than bound, so the literals are
/// interpolated and the statement carries no parameters.
pub(crate) async fn query_readable_project<M: Mysql>(
    mysql: &M,
    project_id: i64,
    user_id: i64,
    client_origin: &str,
) -> MysqlResult<Option<ProjectRow>> {
    let user_id_literal = quote_sql_literal(&user_id.to_string());
    let client_origin_literal = quote_sql_literal(client_origin);
    let sql = format!(
        "SELECT {PROJECT_COLUMNS} \nFROM projects \n\
         WHERE (projects.user_id = {user_id} OR (EXISTS (SELECT * \nFROM resource_members \n\
         WHERE resource_members.resource_type = 'Project' \
         AND resource_members.resource_id = projects.id \
         AND resource_members.entity_type = 'user' \
         AND resource_members.entity_id = {user_id_literal} \
         AND resource_members.status = 'approved'))) \
         AND projects.is_active = true \
         AND projects.client_origin = {client_origin_literal} \
         AND projects.id = {project_id} \n LIMIT 1"
    );
    mysql.fetch_optional(sql, ()).await
}

/// The `project_task_response` projection over a summary row.
pub(crate) fn summary_task_item(task: &ProjectTaskSummary, project_id: i64) -> ProjectTaskItem {
    // `str(spec.get("title") or task.name or f"Task #{task.id}")`.
    let task_title = task
        .title
        .as_ref()
        .and_then(python_truthy_string)
        .or_else(|| (!task.name.is_empty()).then(|| task.name.clone()))
        .unwrap_or_else(|| format!("Task #{}", task.id));
    // `str(status.get("status") or "PENDING")`.
    let task_status = task
        .status
        .as_ref()
        .and_then(python_truthy_string)
        .unwrap_or_else(|| "PENDING".to_string());
    let workspace = |value: Option<&serde_json::Value>| {
        value
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    ProjectTaskItem {
        task_id: task.id,
        task_title,
        task_status,
        device_id: task
            .device_id
            .as_ref()
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        execution_workspace_source: workspace(task.workspace_source.as_ref()),
        execution_workspace_path: workspace(task.workspace_path.as_ref()),
        is_group_chat: task
            .is_group_chat
            .as_ref()
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        project_id,
        updated_at: pydantic_datetime(task.updated_at),
        pending_cleanup: task.pending_cleanup,
    }
}

/// Python truthiness of a present JSON leaf followed by `str()`: falsy values
/// (`""`, `0`, `false`, `null`) yield `None` so the caller's `or` fallback runs.
fn python_truthy_string(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(text) if !text.is_empty() => Some(text.clone()),
        serde_json::Value::Bool(true) => Some("True".to_string()),
        serde_json::Value::Number(number) if number.as_f64() != Some(0.0) => {
            Some(number.to_string())
        }
        _ => None,
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub(crate) enum ProjectTasksResponse {
    List(ProjectTaskListResponse),
    Count {
        count: i64,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        has_pending_cleanup: bool,
    },
    Ids {
        task_ids: Vec<String>,
        count: usize,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        has_more_tasks: bool,
    },
    Status {
        deleted_task_ids: Vec<String>,
    },
}

/// Readable projects support listing. Deletion previews are owner-only.
///
/// Dual authentication (JWT session or personal API key); both credentials
/// resolve the same user row for the readable-project lookup.
#[allow(clippy::too_many_arguments)]
#[brz_http_server::get("/api/projects/:project_id/tasks")]
pub(crate) async fn list_project_tasks(
    #[inject(state)] state: &Arc<ProjectsState>,
    #[auth] current_user: crate::flexible_auth::SessionOrApiKeyUser,
    project_id: i64,
    page: Option<String>,
    limit: Option<String>,
    cursor: Option<String>,
    title: Option<String>,
    include_total: Option<String>,
    include_pending_cleanup: Option<String>,
    deletion_scope: Option<String>,
    task_id: Vec<String>,
    client_origin: Option<String>,
) -> Result<ProjectTasksResponse, FastApiError> {
    // FastAPI validates the path/query parameters before the endpoint body.
    let params = ListProjectTasksParams::parse(
        page,
        limit,
        cursor,
        title,
        include_total,
        include_pending_cleanup,
        client_origin,
    )?;
    if let Some(scope) = DeletionScope::parse(deletion_scope.as_deref(), task_id)? {
        if scope == DeletionScope::Ids && params.cursor.is_some() {
            return Err(FastApiError::detail(
                StatusCode::GONE,
                "Task deletion scope expired",
            ));
        }
        return preview::read(
            state,
            project_id,
            i64::from(current_user.id),
            params.client_origin,
            scope,
        )
        .await;
    }
    list_project_tasks_inner(state, &current_user, project_id, &params)
        .await
        .map(ProjectTasksResponse::List)
}

/// Project and task reads propagate database failures to the application
/// exception handler in `list_project_tasks_endpoint`.
pub(super) fn task_list_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(
        mysql_code = error.database_code(),
        "project task list database dependency failure"
    );
    FastApiError::unhandled()
}

/// Handler body for `GET /api/projects/{project_id}/tasks`.
async fn list_project_tasks_inner(
    state: &Arc<ProjectsState>,
    user: &crate::flexible_auth::SessionOrApiKeyUser,
    project_id: i64,
    params: &ListProjectTasksParams,
) -> Result<ProjectTaskListResponse, FastApiError> {
    let user_id = i64::from(user.id);
    let before = params
        .cursor
        .as_deref()
        .map(decode_task_cursor)
        .transpose()?;
    let project = query_readable_project(&state.mysql, project_id, user_id, &params.client_origin)
        .await
        .map_err(task_list_error)?
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Project not found"))?;

    let include_pending_cleanup =
        params.include_pending_cleanup && project.projects_user_id == user_id;
    let total = if params.include_total {
        Some(
            state
                .task_store
                .count_active_project_tasks(
                    project.projects_id,
                    Some(project.projects_user_id),
                    Some(&params.client_origin),
                    params.title.as_deref(),
                    include_pending_cleanup,
                )
                .await
                .map_err(task_list_error)?,
        )
    } else {
        None
    };

    // `skip = 0 if before is not None else (page - 1) * limit`; Python ints
    // do not overflow, so compute in `i128` before the signed-range guard.
    let skip = if before.is_some() {
        0
    } else {
        (i128::from(params.page) - 1) * i128::from(params.limit)
    };
    if before.is_none()
        && (skip > i128::from(i64::MAX) || total.is_some_and(|total| skip >= i128::from(total)))
    {
        return Ok(ProjectTaskListResponse {
            total,
            items: Vec::new(),
            has_more: false,
            next_cursor: None,
        });
    }
    let skip = i64::try_from(skip).unwrap_or(i64::MAX);

    let summaries = state
        .task_store
        .list_active_project_task_summaries(
            project.projects_id,
            project.projects_user_id,
            Some(&params.client_origin),
            before,
            params.title.as_deref(),
            include_pending_cleanup,
            skip,
            Some(params.limit + 1),
        )
        .await
        .map_err(task_list_error)?;

    let limit = usize::try_from(params.limit).unwrap_or(usize::MAX);
    let has_more = summaries.len() > limit;
    let mut summaries = summaries;
    summaries.truncate(limit);
    let next_cursor = has_more
        .then(|| summaries.last().map(encode_task_cursor))
        .flatten();
    Ok(ProjectTaskListResponse {
        total,
        items: summaries
            .iter()
            .map(|task| summary_task_item(task, project.projects_id))
            .collect(),
        has_more,
        next_cursor,
    })
}
