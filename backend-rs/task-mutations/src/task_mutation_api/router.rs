// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Routes for the task mutation endpoints
//! (`app/api/endpoints/adapter/tasks.py`).

use brz_http_server::StatusCode;

use super::cancel_task;
use super::delete_task;
use super::models::{
    TaskArchiveBatchResponse, TaskBulkDeleteRequest, TaskCancelResponse, TaskDeleted,
    TaskInDbResponse, TaskUpdateBody,
};
use super::update_task;
use crate::TaskMutationsState;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;

/// `DELETE /api/tasks/bulk`: soft delete up to 50 owned tasks.
#[brz_http_server::delete("/api/tasks/bulk")]
async fn bulk_delete_tasks_route(
    #[inject(state)] state: &TaskMutationsState,
    body: TaskBulkDeleteRequest,
    client_origin: Option<String>,
    #[auth] current_user: SessionUser,
) -> Result<TaskArchiveBatchResponse, FastApiError> {
    let origin = validated_origin(client_origin.as_deref())?;
    body.validate()
        .map_err(|detail| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail))?;
    if let Some(project) = body.project_id {
        return Ok(super::project_delete::batch(
            state,
            i64::from(current_user.id),
            project,
            &origin,
            &body.task_ids,
            body.isolate_cleanup_budget,
        )
        .await);
    }
    let count =
        delete_task::bulk_delete_tasks(state, i64::from(current_user.id), &body.task_ids, &origin)
            .await?;
    Ok(TaskArchiveBatchResponse {
        message: "Tasks deleted successfully",
        count,
        project: None,
    })
}

/// Delete one batch. The history dialog repeats until the count reaches zero.
#[brz_http_server::delete("/api/tasks/all")]
async fn delete_all_personal_tasks_route(
    #[inject(state)] state: &TaskMutationsState,
    client_origin: Option<String>,
    #[auth] current_user: SessionUser,
) -> Result<TaskArchiveBatchResponse, FastApiError> {
    let origin = validated_origin(client_origin.as_deref())?;
    let count =
        delete_task::delete_all_personal_tasks(state, i64::from(current_user.id), &origin).await?;
    Ok(TaskArchiveBatchResponse {
        message: "All personal tasks deleted successfully",
        count,
        project: None,
    })
}

/// `DELETE /api/tasks/archived`: soft delete every archived chat owned by the
/// caller. Registered before the `{task_id}` route so the literal segment is
/// not captured as an integer path parameter.
#[brz_http_server::delete("/api/tasks/archived")]
async fn delete_archived_tasks_route(
    #[inject(state)] state: &TaskMutationsState,
    client_origin: Option<String>,
    #[auth] current_user: SessionUser,
) -> Result<TaskArchiveBatchResponse, FastApiError> {
    let origin = validated_origin(client_origin.as_deref())?;
    let count =
        delete_task::delete_archived_tasks(state, i64::from(current_user.id), &origin).await?;
    Ok(TaskArchiveBatchResponse {
        message: "Archived chats deleted successfully",
        count,
        project: None,
    })
}

/// `DELETE /api/tasks/{task_id}`: delete one owned or archived task.
#[brz_http_server::delete("/api/tasks/:task_id")]
async fn delete_task_route(
    #[inject(state)] state: &TaskMutationsState,
    task_id: i64,
    client_origin: Option<String>,
    #[auth] current_user: SessionUser,
) -> Result<TaskDeleted, FastApiError> {
    let origin = validated_origin(client_origin.as_deref())?;
    delete_task::delete_task(state, i64::from(current_user.id), task_id, Some(&origin)).await?;
    Ok(TaskDeleted::new())
}

/// `PUT /api/tasks/{task_id}`: update an owned active task.
#[brz_http_server::put("/api/tasks/:task_id")]
async fn update_task_route(
    #[inject(state)] state: &TaskMutationsState,
    task_id: i64,
    body: TaskUpdateBody,
    client_origin: Option<String>,
    #[auth] current_user: SessionUser,
) -> Result<TaskInDbResponse, FastApiError> {
    let origin = validated_origin(client_origin.as_deref())?;
    update_task::update_task(
        state,
        i64::from(current_user.id),
        task_id,
        Some(&origin),
        &body,
    )
    .await
}

/// `POST /api/tasks/{task_id}/cancel`: stop a running Chat Shell stream or
/// ask executor-manager to cancel an executor task.
#[brz_http_server::post("/api/tasks/:task_id/cancel")]
async fn cancel_task_route(
    #[inject(state)] state: &TaskMutationsState,
    task_id: i64,
    #[auth] current_user: SessionUser,
) -> Result<TaskCancelResponse, FastApiError> {
    cancel_task::cancel_task(state, i64::from(current_user.id), task_id).await
}

/// `ClientOriginQuery`: `^(frontend|wework)$`, defaulting to `frontend`.
fn validated_origin(client_origin: Option<&str>) -> Result<String, FastApiError> {
    match client_origin {
        None | Some("frontend") => Ok("frontend".to_owned()),
        Some("wework") => Ok("wework".to_owned()),
        Some(_) => Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Request parameter validation failed",
        )),
    }
}
