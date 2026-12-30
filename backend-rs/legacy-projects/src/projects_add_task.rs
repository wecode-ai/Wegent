// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/projects/{project_id}/tasks` — add a task to one of the caller's
//! projects (`app.api.endpoints.projects.add_task_to_project_endpoint` ->
//! `app.services.project_service.add_task_to_project`).
//!
//! Adding locks the task before taking the shared project lock. Removal
//! verifies the project first, then checks membership under the task lock.
use std::sync::Arc;

use brz_http_server::{Response, StatusCode};
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use serde_json::json;
use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
use wegent_backend_persistence::{
    task_routing::ByTaskId,
    transaction_outcome::{self, Completion},
};
use wegent_task_store::{
    task_store::{task_by_id_refresh_statement, task_project_update_statement},
    task_store_statements::task_projection,
};

use crate::ProjectsState;
use crate::http_compat::FastApiError;
use crate::json_compat::python_json_value;

use super::{
    ProjectTaskItem, clear_project_label, decode_task_row, dependency_error, parse_client_origin,
    task_item,
};

/// `AddTaskToProjectResponse` (`app.schemas.project`): the fixed success
/// message and the added task's projection, in the source model's field order.
#[derive(Debug, serde::Serialize)]
struct AddTaskToProjectResponse {
    message: String,
    project_task: ProjectTaskItem,
}

/// `_with_task_project_label(task, project_id)`: set
/// `metadata.labels.projectId` to the decimal project id (`str(project_id)`),
/// or drop it for a falsy id, preserving the order of every surviving key.
pub(super) fn with_task_project_label(
    task_json: &serde_json::Value,
    project_id: i64,
) -> serde_json::Value {
    let mut root = match task_json {
        serde_json::Value::Object(map) => map.clone(),
        _ => serde_json::Map::new(),
    };
    let mut metadata = match root.get("metadata") {
        Some(serde_json::Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };
    let mut labels = match metadata.get("labels") {
        Some(serde_json::Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };
    if project_id != 0 {
        labels.insert(
            "projectId".to_string(),
            serde_json::Value::String(project_id.to_string()),
        );
    } else {
        labels.remove("projectId");
    }
    metadata.insert("labels".to_string(), serde_json::Value::Object(labels));
    root.insert("metadata".to_string(), serde_json::Value::Object(metadata));
    serde_json::Value::Object(root)
}

/// `ProjectTaskCreate` (`app.schemas.project`) body validation: the single
/// required field is `task_id`; pydantic ignores unknown keys. FastAPI
/// validates the body before the endpoint runs, so a missing or mistyped
/// `task_id` renders a 422 without dependency traffic.
pub(super) fn parse_project_task_create(body: &serde_json::Value) -> Result<i64, FastApiError> {
    let serde_json::Value::Object(object) = body else {
        return Err(FastApiError::validation(json!([
            {
                "type": "model_attributes_type",
                "loc": ["body"],
                "msg": "Input should be a valid dictionary or object to extract fields from",
                "input": body,
            }
        ])));
    };
    match object.get("task_id") {
        None => Err(body_int_error("missing", "Field required", body)),
        Some(value) => value
            .as_i64()
            .ok_or_else(|| body_int_error("int_parsing", "Input should be a valid integer", value)),
    }
}

/// One FastAPI body-validation error entry for `task_id`.
fn body_int_error(kind: &str, message: &str, input: &serde_json::Value) -> FastApiError {
    FastApiError::validation(json!([
        {
            "type": kind,
            "loc": ["body", "task_id"],
            "msg": message,
            "input": input,
        }
    ]))
}

/// `add_task_to_project_endpoint` (`POST /api/projects/{project_id}/tasks`).
///
/// Adds an owned active task to a project and labels it. The response is the fixed message plus the task projection.
///
/// Dual authentication (JWT session or personal API key); both credentials
/// resolve the same owner row for the project ownership check.
#[brz_http_server::post("/api/projects/:project_id/tasks")]
pub(super) async fn add_task_to_project(
    #[inject(state)] state: &Arc<ProjectsState>,
    #[auth] current_user: crate::flexible_auth::SessionOrApiKeyUser,
    project_id: i64,
    client_origin: Option<String>,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    // FastAPI validates the query parameter and the body before the endpoint
    // body runs; either failure surfaces as 422 without dependency traffic.
    let client_origin = parse_client_origin(client_origin.as_deref())?;
    let task_id = parse_project_task_create(&body)?;
    add_project_task(state, &current_user, project_id, task_id, &client_origin).await
}

/// Handler body for `POST /api/projects/{project_id}/tasks`.
async fn add_project_task(
    state: &Arc<ProjectsState>,
    user: &crate::flexible_auth::SessionOrApiKeyUser,
    project_id: i64,
    task_id: i64,
    client_origin: &str,
) -> Result<Response, FastApiError> {
    let user_id = i64::from(user.id);

    let table = change_link(
        state,
        user_id,
        project_id,
        task_id,
        client_origin,
        Link::Add,
    )
    .await?;
    let refreshed: MysqlRow = state
        .mysql
        .route(ByTaskId(task_id as u64))
        .fetch_optional(
            task_by_id_refresh_statement(&table).replacen('?', &task_id.to_string(), 1),
            (),
        )
        .await
        .map_err(add_task_error)?
        .ok_or_else(FastApiError::internal)?;
    let row = decode_task_row(&refreshed).map_err(add_task_error)?;
    let project_task = task_item(&row, project_id);

    let body = serde_json::to_vec(&AddTaskToProjectResponse {
        message: "Task added to project successfully".to_string(),
        project_task,
    })
    .map_err(|_| FastApiError::internal())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, body).content_type("application/json"))
}

/// `add_task_to_project_endpoint`'s dependency failure: the source wraps any
/// exception as `500 {"detail": "Failed to add task to project: <error>"}`.
fn add_task_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "add task to project dependency failure");
    FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("Failed to add task to project: {error}"),
    )
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Link {
    Add,
    Remove,
}

impl Link {
    fn missing(self) -> FastApiError {
        FastApiError::detail(
            StatusCode::NOT_FOUND,
            match self {
                Self::Add => "Task not found",
                Self::Remove => "Task not found in project",
            },
        )
    }

    fn accepts(
        self,
        kind: &str,
        active: i64,
        origin: &str,
        requested: &str,
        current: i64,
        project: i64,
    ) -> bool {
        kind == "Task"
            && active == 1
            && origin == requested
            && (self == Self::Add || current == project)
    }
}

async fn check_project(
    tx: &mut impl MysqlTransaction,
    project: i64,
    owner: i64,
    origin: &str,
    link: Link,
) -> Result<(), FastApiError> {
    let mut sql = super::active_project_sql(project, owner, origin);
    if link == Link::Add {
        sql.push_str(" LOCK IN SHARE MODE");
    }
    let row: Option<MysqlRow> = tx.fetch_optional(sql, ()).await.map_err(dependency_error)?;
    row.map(|_| ())
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Project not found"))
}

/// Return the physical table for the refresh after commit.
pub(super) async fn change_link(
    state: &ProjectsState,
    owner: i64,
    project: i64,
    task: i64,
    origin: &str,
    link: Link,
) -> Result<String, FastApiError> {
    let lookup = state.task_store.task_lookup(task);
    let direct = if lookup.is_none() {
        Some(
            state
                .task_store
                .message_edit_tables(task)
                .await
                .map_err(dependency_error)?
                .tasks,
        )
    } else {
        None
    };
    let mysql = state.mysql.route(ByTaskId(task as u64));
    transaction_outcome::run(
        &mysql,
        async |tx| {
            if link == Link::Remove {
                check_project(tx, project, owner, origin, link).await?;
            }
            // Resolve a legacy task on the same snapshot, after validating
            // the project on removal. An owner mismatch must stop the write.
            let table = if let Some(lookup) = lookup {
                lookup(task, owner, true).resolve(tx).await.map_err(dependency_error)?
                    .ok_or_else(|| link.missing())?.0
            } else {
                direct.ok_or_else(FastApiError::internal)?
            };
            let sql = format!(
                "SELECT {} FROM {table} WHERE {table}.id = {task} AND {table}.user_id = {owner} FOR UPDATE",
                task_projection(&table)
            );
            let row: MysqlRow = tx
                .fetch_optional(sql, ())
                .await
                .map_err(dependency_error)?
                .ok_or_else(|| link.missing())?;
            let field = |key: &str| format!("{table}_{key}");
            if !link.accepts(
                &row.get_required::<String>(&field("kind"))
                    .map_err(dependency_error)?,
                row.get_required(&field("is_active"))
                    .map_err(dependency_error)?,
                &row.get_required::<String>(&field("client_origin"))
                    .map_err(dependency_error)?,
                origin,
                row.get_required(&field("project_id"))
                    .map_err(dependency_error)?,
                project,
            ) {
                return Err(link.missing());
            }
            let Json(doc) = row
                .get_required::<Json<serde_json::Value>>(&field("json"))
                .map_err(dependency_error)?;
            let (next, payload) = match link {
                Link::Add => {
                    check_project(tx, project, owner, origin, link).await?;
                    (project, with_task_project_label(&doc, project))
                }
                Link::Remove => (0, clear_project_label(&doc)),
            };
            let updated = chrono::Local::now()
                .naive_local();
            let update=render_source_text(&task_project_update_statement(&table), &[
                StatementArg::Str(python_json_value(&payload)),
                StatementArg::DateTime(updated),
                StatementArg::Int(next),
                StatementArg::Int(task),
            ]).map_err(dependency_error)?;
            tx.execute(update, ())
            .await
            .map_err(dependency_error)?;
            Ok(Completion::Commit(table))
        },
        FastApiError::internal,
    )
    .await
}

#[cfg(test)]
mod link_tests {
    use super::*;
    #[test]
    fn add_accepts_unlinked_task_but_remove_requires_active_member() {
        assert!(Link::Add.accepts("Task", 1, "frontend", "frontend", 0, 3));
        assert!(!Link::Remove.accepts("Task", 0, "frontend", "frontend", 3, 3));
        assert!(!Link::Remove.accepts("Task", 1, "frontend", "frontend", 2, 3));
        assert!(Link::Remove.accepts("Task", 1, "frontend", "frontend", 3, 3));
        assert!(!Link::Add.accepts("Task", 1, "wework", "frontend", 0, 3));
    }

    #[tokio::test]
    async fn lock_order_and_inactive_task_rejection() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        for action in [Link::Add, Link::Remove] {
            let server = MysqlRows::start_results_with_text_updates(move |sql| {
                let row = if sql.starts_with("UPDATE") {
                    vec![]
                } else if sql.contains("FROM projects") {
                    vec![("projects_id", Cell::I64(3))]
                } else {
                    vec![
                        ("tasks_kind", Cell::Text("Task".into())),
                        ("tasks_is_active", Cell::I8(i8::from(action == Link::Add))),
                        ("tasks_client_origin", Cell::Text("frontend".into())),
                        ("tasks_project_id", Cell::I64(3)),
                        ("tasks_json", Cell::Text("{}".into())),
                    ]
                };
                (row.clone(), vec![row])
            })
            .await;
            let state = ProjectsState {
                mysql: server.mysql.clone(),
                task_store: Arc::new(crate::task_store::DefaultTaskStore::new(
                    server.mysql.clone(),
                )),
            };
            let result = change_link(&state, 7, 3, 12, "frontend", action).await;
            let reads = server.queries();
            if action == Link::Add {
                result.unwrap();
                assert!(reads[0].ends_with("FOR UPDATE"));
                assert!(reads[1].ends_with("LOCK IN SHARE MODE"));
                assert!(
                    server
                        .requests()
                        .iter()
                        .any(|r| r.sql.starts_with("UPDATE tasks") && r.sql.contains("projectId"))
                );
            } else {
                assert!(result.is_err());
                assert!(reads[0].contains("FROM projects"));
                assert!(reads[1].ends_with("FOR UPDATE"));
                assert!(
                    !server
                        .requests()
                        .iter()
                        .any(|r| r.sql.starts_with("UPDATE"))
                );
            }
        }
    }
}
