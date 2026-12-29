// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::config::AuthConfig;
use crate::task_store::TaskStore;
use crate::{
    auth::RuntimeAccount,
    board_snapshot::repository::{BoardSnapshotRepository, has_permission},
};
use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_backend_persistence::transaction_view::TransactionView;
use wegent_project_coordination::loop_tasks::task_binding::{bind_project_on, unlink_on};

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/tasks")]
async fn bind_project_task(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    project_id: i64,
    #[auth] account: RuntimeAccount,
    body: LoopItemTaskBind,
) -> Result<Response, FastApiError> {
    body.validate()?;
    let user = account.id;
    let mut metadata = binding_metadata(&body);
    if let Some(fields) = metadata.as_object_mut() {
        fields.remove("workflow_node_id");
    }
    let input = TaskBindingInput {
        device_id: &body.device_id,
        task_id: &body.task_id,
        task_title: body.task_title.as_deref(),
        backend_task_id: body.backend_task_id,
        stand_in_conversation_id: None,
        metadata,
    };
    if let Some(id) = input.backend_task_id
        && task_store
            .get_active_states_task_owned(id, user)
            .await
            .map_err(internal)?
            .is_none()
    {
        return Err(FastApiError::not_found("Task not found"));
    }
    let row = run(
        mysql,
        async |tx| {
            let access = BoardSnapshotRepository::new(&TransactionView::new(tx, mysql))
                .require_cloud_project_role(project_id, user)
                .await
                .map_err(internal)?
                .ok_or_else(|| FastApiError::not_found("Cloud project not found"))?;
            if !has_permission(&access.role, "Viewer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            let id = bind_project_on(tx, &project_id.to_string(), user, &input)
                .await
                .map_err(internal)?;
            Ok(Completion::Commit(
                refresh(tx, &id).await.map_err(internal)?,
            ))
        },
        FastApiError::internal,
    )
    .await?;
    let bytes =
        serde_json::to_vec(&binding_response(&row)).map_err(|_| FastApiError::internal())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, bytes).content_type("application/json"))
}

#[brz_http_server::get("/api/v1/runtime-tasks/cloud-selection")]
async fn cloud_selection(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] account: RuntimeAccount,
    device_id: &str,
    task_id: &str,
    expected_binding_id: Option<String>,
) -> Result<Value, FastApiError> {
    let receipt = wegent_project_coordination::loop_tasks::task_binding::selection_after_unlink(
        mysql,
        account.id,
        device_id,
        task_id,
        expected_binding_id.as_deref(),
    )
    .await
    .map_err(internal)?
    .ok_or_else(binding_changed)?;
    Ok(json!({"current":receipt.next}))
}

#[brz_http_server::delete("/api/v1/runtime-tasks/cloud-context")]
async fn unbind_cloud_context(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(auth_config)] auth: &AuthConfig,
    #[auth] account: RuntimeAccount,
    body: LoopItemTaskBind,
) -> Result<Response, FastApiError> {
    unlink(
        IssueStore {
            mysql,
            credential_key: &auth.jwt_key,
        },
        http,
        None,
        account.id,
        &body,
    )
    .await
}

#[brz_http_server::delete("/api/v1/loop-items/:item_id/tasks")]
async fn unbind_item_task(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(auth_config)] auth: &AuthConfig,
    item_id: &str,
    #[auth] account: RuntimeAccount,
    body: LoopItemTaskBind,
) -> Result<Response, FastApiError> {
    unlink(
        IssueStore {
            mysql,
            credential_key: &auth.jwt_key,
        },
        http,
        Some(item_id),
        account.id,
        &body,
    )
    .await
}

async fn unlink(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item: Option<&str>,
    user: i32,
    body: &LoopItemTaskBind,
) -> Result<Response, FastApiError> {
    body.validate()?;
    if let Some(id) = item {
        ensure_binding_shadow(issues, http, id, user).await?
    }
    let return_selection = if item.is_some() {
        body.expected_project_id.is_some()
    } else {
        body.return_selection
    };
    let receipt = run(
        issues.mysql,
        async |tx| {
            if let Some(id) = item {
                let issue = item_on(&mut &mut *tx, id, true)
                    .await
                    .map_err(internal)?
                    .ok_or_else(todo_not_found)?;
                if body
                    .expected_project_id
                    .as_deref()
                    .is_some_and(|project| project != issue.entity.cloud_project_id)
                {
                    return Err(todo_not_found());
                }
                if issue.entity.cloud_project_id.is_empty() {
                    let participant: Option<brz_mysql::MysqlRow> = tx
                        .fetch_optional(participation_sql(id, user), ())
                        .await
                        .map_err(internal)?;
                    participant.ok_or_else(todo_not_found)?;
                } else {
                    require_access(&mut &mut *tx, &issue, user, None)
                        .await
                        .map_err(HttpError::into_fastapi)?;
                }
            }
            let removed = unlink_on(
                tx,
                user,
                &body.device_id,
                &body.task_id,
                item,
                body.expected_binding_id.as_deref(),
                return_selection,
            )
            .await
            .map_err(internal)?;
            Ok(Completion::Commit(removed.ok_or_else(binding_changed)?))
        },
        FastApiError::internal,
    )
    .await?;
    if return_selection {
        let bytes = serde_json::to_vec(&json!({"current": receipt.next}))
            .map_err(|_| FastApiError::internal())?;
        return Ok(Response::owned_bytes(StatusCode::OK, bytes).content_type("application/json"));
    }
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[test]
fn binding_context_routes_registered() {
    for (path, method) in [
        ("/api/v1/cloud-projects/:project_id/tasks", 32),
        ("/api/v1/runtime-tasks/cloud-context", 1),
        ("/api/v1/runtime-tasks/cloud-selection", 2),
        ("/api/v1/loop-items/:item_id/tasks", 1),
    ] {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|r| r.path == path && r.methods & method != 0),
            "{path}"
        );
    }
}
