// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/loop-items/{item_id}` — one loop item.
//!
//! Mirrors `app.api.endpoints.deliveries.get_loop_item`:
//! `external_loop_item_provider.is_external_item(db, item_id)` selects the
//! provider branch; otherwise `loop_item_service.get_detail_values` reads the
//! local task row (`_get_item_row` + `_require_item_access`) and projects it
//! through `loop_item_service.detail_values` (`response_values` plus the
//! related-issue projection).
//!
//! The provider branch runs `_visible_issue`: resolve the project again,
//! authorize `Viewer`, fetch the issue, project it, and map an invisible issue
//! to `404 "TODO not found"`.
use brz_http_server::StatusCode;

use super::auth::{FlexibleUser, TransactionFlexibleUser};
use super::http_error::HttpError;
use super::item_access::{
    default_issue_security, project_task_provider, project_visibility, require_item_access,
};
use super::item_response::{
    LoopItemDetailResponse, ProjectFacts, detail_values, response_values_for_invited_item,
};
use super::loop_repository::{LoopItemRepository, split_external_item_id};
use crate::ProjectState;
use crate::board_snapshot::external_provider::{
    issue_get_url, provider_repository, request_json, resolve_provider_config,
};
use crate::board_snapshot::repository::BoardSnapshotRepository;
use crate::http_compat::FastApiError;
use crate::loop_item_pages::PageIssue;
use crate::loop_item_pages::projection::visible_issue_response;

/// GET /api/v1/loop-items/{item_id}: the loop-item free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/v1/loop-items/:item_id", group = project_coordination)]
async fn get_loop_item(
    #[inject(state)] state: &ProjectState,
    item_id: &str,
    #[auth] principal: TransactionFlexibleUser,
) -> Result<LoopItemDetailResponse, FastApiError> {
    // Only a verified user session sets request.state.user_session_id.
    let (current_user, session) = match principal {
        TransactionFlexibleUser::Session(name) => (
            FlexibleUser(
                crate::auth::active_user_by_name(&state.mysql, &name)
                    .await
                    .map_err(crate::auth::session_auth_error)?,
            ),
            true,
        ),
        TransactionFlexibleUser::Resolved(user) => (FlexibleUser(user), false),
    };
    get_loop_item_body(state, item_id, &current_user, session).await
}

/// Handler body for `GET /api/v1/loop-items/{item_id}`.
async fn get_loop_item_body(
    state: &ProjectState,
    item_id: &str,
    current_user: &FlexibleUser,
    session: bool,
) -> Result<LoopItemDetailResponse, FastApiError> {
    let repository = LoopItemRepository::new(&state.mysql);

    // `external_loop_item_provider.is_external_item(db, item_id)`: ids shaped
    // `KEY-number` whose project is github/gitlab backed.
    if let Some(project) = repository
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?
    {
        let ctx = brz_http_server::Context::current();
        let http = state.attachment_http.with_context(&ctx);
        let item = external_item(
            &state.external_issue_reads(&http),
            &project,
            item_id,
            &current_user.0,
            true,
        )
        .await?;
        return Ok(LoopItemDetailResponse {
            item,
            edit_context: None,
            related_issues: Vec::new(),
        });
    }

    // `loop_item_service.get`: `_get_item_row` then `_require_item_access`.
    let item = repository
        .get_task_item_entity(item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    let reads = crate::LoopItemReads {
        mysql: &state.mysql,
        user_reader: state.user_reader.as_ref(),
    };
    if item.cloud_project_id.is_empty() {
        if !session {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        return super::item_response::unlinked_detail(&reads, &item, &current_user.0)
            .await
            .map_err(HttpError::into_fastapi);
    }
    let project_number: i64 = item
        .cloud_project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let access = require_item_access(&state.mysql, &item, current_user.id).await?;
    let project = access.project;

    // `detail_values` passes the access it already resolved into
    // `response_values`, so the projection must not read the access again.
    let role = access.role.as_deref().unwrap_or("Developer");
    let visibility = project_visibility(&project);
    let provider = project_task_provider(&project);
    let facts = ProjectFacts {
        number: project_number,
        visibility: &visibility,
        provider_is_local: provider == "local",
        // Not selected by the `db.get(CloudProject, ...)` entity read; the
        // projection does not consume it.
        default_issue_security: default_issue_security(&project),
    };
    if access.invited_only {
        let base = response_values_for_invited_item(&reads, &item, &current_user.0, &facts)
            .await
            .map_err(HttpError::into_fastapi)?;
        // `detail_values` still issues the related read, but an
        // `issue_invitation` access only allows the invited issue itself, so
        // every related row is filtered out of `related_issues`.
        if base.can_view_detail {
            LoopItemRepository::new(&state.mysql)
                .related_task_items(&item)
                .await
                .map_err(HttpError::internal)?;
        }
        return Ok(LoopItemDetailResponse {
            item: base,
            edit_context: None,
            related_issues: Vec::new(),
        });
    }
    // `LoopItemService.get_detail_values` -> `detail_values`: the full read
    // context plus the related-issue projection (`related_issues`) and the
    // unlinked-issue `edit_context` default.
    detail_values(&reads, item, &current_user.0, &facts, role)
        .await
        .map_err(HttpError::into_fastapi)
}

/// `external_loop_item_provider.get`: `_visible_issue` for one provider issue.
pub async fn external_item(
    state: &crate::ExternalIssueReads<'_>,
    project: &crate::board_snapshot::repository::ProjectRow,
    item_id: &str,
    current_user: &wegent_identity::auth::UserRow,
    with_detail: bool,
) -> Result<super::item_response::LoopItemResponse, FastApiError> {
    let (key, number) = split_external_item_id(item_id).ok_or_else(HttpError::todo_not_found)?;
    if project.project_key.as_deref() != Some(key) || item_id != format!("{key}-{number}") {
        return Err(HttpError::todo_not_found().into());
    }
    let project_number: i64 = project
        .id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;

    // `require_cloud_project_role(db, project.id, user_id, Viewer)`.
    let access = BoardSnapshotRepository::new(state.mysql)
        .require_cloud_project_role(project_number, current_user.id)
        .await
        .map_err(HttpError::internal)?;
    let invited = !access
        .as_ref()
        .is_some_and(|a| super::loop_repository::has_permission(&a.role, "Developer"))
        && super::issue_invitation::permits_read(state.mysql, item_id, current_user.id)
            .await
            .map_err(HttpError::internal)?;
    let role = if invited {
        "Developer"
    } else {
        &access
            .as_ref()
            .ok_or_else(HttpError::cloud_project_not_found)?
            .role
    };

    // `_get_issue(project, number)`.
    let task_provider = project.task_provider();
    let (config, token) =
        resolve_provider_config(state.jwt_key, project).map_err(provider_config_error)?;
    let repository_name = provider_repository(&config).map_err(provider_config_error)?;
    let url = issue_get_url(&task_provider, &config, &repository_name, number);
    let value = request_json(state.attachment_http, &token, &task_provider, &url)
        .await
        .map_err(|error| error.into_fastapi())?;
    let issue: PageIssue = serde_json::from_value(value).map_err(|error| {
        tracing::error!(%error, "provider issue body is not an object");
        FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    })?;

    if issue.number() != number {
        return Err(HttpError::todo_not_found().into());
    }
    let response = visible_issue_response(
        state.mysql,
        project,
        role,
        (current_user.id, &current_user.user_name),
        &issue,
        invited,
        with_detail,
    )
    .await
    .map_err(HttpError::internal)?;
    if !response.can_view_detail() {
        return Err(HttpError::todo_not_found().into());
    }
    let mut item = response.into_loop_items();
    if invited {
        item.invited_only = true;
        item.permissions = super::item_response::Permissions {
            edit_content: true,
            comment: true,
            assign: false,
            execute: false,
        };
    }
    Ok(item)
}

/// `_config`'s credential/repository failures: `409` with the source message.
fn provider_config_error(error: String) -> FastApiError {
    FastApiError::detail(brz_http_server::StatusCode::CONFLICT, error)
}

#[cfg(test)]
mod tests {
    use crate::{
        board_snapshot::repository::ProjectRow,
        cloud_projects::members::{approved_membership, workspace_kind},
        loop_item_pages::projection::issue_response_with_on,
        sql_test_support::KindQueryCapture,
    };

    #[tokio::test]
    async fn invited_detail_keeps_body_and_participant_check_skips_enrichment() {
        let mysql = KindQueryCapture::default();
        let project = ProjectRow::with_task_provider("gitlab");
        let issue = serde_json::from_value(serde_json::json!({
            "iid": 6, "description": "body", "labels": ["wegent:security:related"]
        }))
        .unwrap();
        let check = super::visible_issue_response(
            &mysql,
            &project,
            "Developer",
            (5, "guest"),
            &issue,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(check.can_view_detail());
        assert!(mysql.queries().is_empty());
        let detail = super::visible_issue_response(
            &mysql,
            &project,
            "Developer",
            (5, "guest"),
            &issue,
            true,
            true,
        )
        .await
        .unwrap();
        assert_eq!(detail.into_loop_items().description, "body");
    }

    #[tokio::test]
    async fn external_issue_access_and_execution_use_the_build_projection() {
        let mysql = KindQueryCapture::default();
        let project = ProjectRow::with_task_provider("gitlab");
        let issue = serde_json::from_value(serde_json::json!({
            "iid": 6, "title": "One", "description": "body", "labels": ["wegent:assignee:user:5"]
        }))
        .unwrap();
        async {
            workspace_kind(&mysql, Some(11)).await.unwrap();
            for (kind, id) in [("Workspace", 11), ("CloudProject", 1)] {
                approved_membership(&mysql, kind, id, 5).await.unwrap();
            }
            issue_response_with_on(
                &mut &mysql,
                &project,
                "Developer",
                5,
                &issue,
                true,
                true,
                Some((5, "owner")),
            )
            .await
            .unwrap();
        }
        .await;
        let queries = mysql.queries();
        assert_eq!(queries.len(), 5);
        for (query, field) in queries.iter().zip([
            "kinds.updated_at AS kinds_updated_at",
            "resource_members.updated_at AS resource_members_updated_at",
            "resource_members.updated_at AS resource_members_updated_at",
            "loop_item_executions.next_dispatch_at AS loop_item_executions_next_dispatch_at",
        ]) {
            assert!(!query.sql.contains(field), "{field}");
        }
        assert!(queries[4].sql.starts_with(
            "SELECT loop_items.id AS loop_items_id, loop_items.metadata AS loop_items_metadata FROM loop_items"
        ));
    }
}
