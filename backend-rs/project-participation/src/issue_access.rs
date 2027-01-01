// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Issue read permissions shared by assignments, participation, and chat.
use crate::external_shadow::Projection;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlService};
use futures_util::future::BoxFuture;
use wegent_http_compat::FastApiError;
use wegent_project_coordination::{
    board_snapshot::repository::{ProjectAccess, ProjectRow},
    loop_item_pages::{
        PageIssue,
        projection::{LoopItemResponse, issue_response},
    },
    loop_tasks::{
        assignment_repository::LoopItemGetRow,
        http_error::HttpError,
        issue_invitation,
        item_access::{
            IssueReadScope, assignment_error as internal, item_number, require_cloud_project_role,
            todo_not_found,
        },
        loop_repository::{LoopItemRepository, TaskItemFullRow, has_permission},
    },
    project_issues::IssueStore,
};

/// Participation requires a visible Issue belonging to a project.
pub async fn require_project_issue_read(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
) -> Result<(), FastApiError> {
    let issue = require_issue_read_for_user(issues, http, item_id, user_id).await?;
    issue
        .project_id
        .map(|_| ())
        .ok_or_else(|| FastApiError::not_found("Project not found"))
}

/// Verify both local access and any external provider grants before projecting an Issue.
pub fn require_issue_read_for_user<'a>(
    issues: IssueStore<'a>,
    http: &'a brz_http::Client,
    item_id: &'a str,
    user_id: i32,
) -> BoxFuture<'a, Result<IssueReadScope, FastApiError>> {
    Box::pin(read_scope(issues, http, item_id, user_id))
}

async fn read_scope(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
) -> Result<IssueReadScope, FastApiError> {
    let item = load_issue_scope(issues, http, item_id, user_id)
        .await?
        .ok_or_else(|| FastApiError::not_found("Issue not found"))?;
    let Some(project_id) = item.project_id.as_deref() else {
        item.require(issues.mysql, item_id, user_id).await?;
        return Ok(item);
    };
    // Both the role and invitation queries already join the live project.
    // A numeric role lookup must still match the exact Issue parent.
    let access = match require_cloud_project_role(issues.mysql, project_id, user_id).await {
        Ok(access) if access.project.id == project_id => access,
        Ok(_) => return Err(FastApiError::not_found("Project not found")),
        Err(error) => {
            if error.status() == StatusCode::NOT_FOUND
                && issue_invitation::permits_read_in_project(
                    issues.mysql,
                    item_id,
                    project_id,
                    user_id,
                )
                .await
                .map_err(internal)?
            {
                return Ok(item);
            }
            return Err(error);
        }
    };
    // `_require_issue_project` re-reads the item through the session's identity
    // map, so it issues no statement.
    if is_external_provider(&access.project) {
        provider_get(issues, http, item_id, user_id).await?;
    } else if !can_view_item_with_level(
        issues.mysql,
        &access,
        item_id,
        item.security_level(),
        user_id,
    )
    .await?
    {
        return Err(FastApiError::not_found("Issue not found"));
    }

    Ok(item)
}

/// `can_view_item(db, access, item, user_id)`.
pub async fn can_view_item(
    mysql: &MysqlService,
    access: &ProjectAccess,
    item: &LoopItemGetRow,
    user_id: i32,
) -> Result<bool, FastApiError> {
    let level = item
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata| metadata.security_level.as_ref())
        .and_then(|value| value.as_str());
    can_view_item_with_level(mysql, access, &item.id, level, user_id).await
}

async fn can_view_item_with_level(
    mysql: &MysqlService,
    access: &ProjectAccess,
    item_id: &str,
    level: Option<&str>,
    user_id: i32,
) -> Result<bool, FastApiError> {
    let security = match level {
        Some("open") => "open",
        Some("related") => "related",
        _ => access.project.default_issue_security(),
    };
    if has_permission(&access.role, "Maintainer") || security == "open" {
        return Ok(true);
    }
    LoopItemRepository::new(mysql)
        .is_related_item(item_id, user_id)
        .await
        .map_err(internal)
}

pub async fn load_issue_scope(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
) -> Result<Option<IssueReadScope>, FastApiError> {
    let scope = IssueReadScope::load(issues.mysql, item_id, user_id)
        .await
        .map_err(HttpError::internal)?;
    if scope.is_some()
        || crate::external_shadow::ensure(issues, http, item_id, user_id, Projection::Active)
            .await?
            .is_none()
    {
        return Ok(scope);
    }
    IssueReadScope::load(issues.mysql, item_id, user_id)
        .await
        .map_err(|error| HttpError::internal(error).into_fastapi())
}

pub fn ensure_shadow<'a>(
    issues: IssueStore<'a>,
    http: &'a brz_http::Client,
    item_id: &'a str,
    user_id: i32,
) -> BoxFuture<'a, Result<(), FastApiError>> {
    Box::pin(async move {
        crate::external_shadow::ensure(issues, http, item_id, user_id, Projection::Active)
            .await?
            .map(|_| ())
            .ok_or_else(todo_not_found)
    })
}

pub fn load_shadow<'a>(
    issues: IssueStore<'a>,
    http: &'a brz_http::Client,
    item_id: &'a str,
    user_id: i32,
) -> BoxFuture<'a, Result<TaskItemFullRow, FastApiError>> {
    Box::pin(async move {
        crate::external_shadow::ensure(issues, http, item_id, user_id, Projection::Item)
            .await?
            .map(TaskItemFullRow::from_mysql_row)
            .transpose()
            .map_err(internal)?
            .ok_or_else(todo_not_found)
    })
}

/// `is_external_provider(project)`: `task_provider in {"github", "gitlab"}`.
fn is_external_provider(project: &ProjectRow) -> bool {
    matches!(project.task_provider().as_str(), "github" | "gitlab")
}

/// `external_loop_item_provider.get(db, item_id, user_id)`. The source discards
/// the returned mapping, so only its dependencies and error mapping are
/// observable.
async fn provider_get(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
) -> Result<(), FastApiError> {
    let repository = LoopItemRepository::new(issues.mysql);
    // `_resolve_project` -> `_find_project`; `None` maps to 404 "TODO not found".
    let project = repository
        .find_external_project(item_id)
        .await
        .map_err(internal)?
        .ok_or_else(todo_not_found)?;
    let access = require_cloud_project_role(issues.mysql, &project.id, user_id).await?;
    require_provider_issue_view(issues, http, &access, item_id, user_id)
        .await
        .map(|_| ())
}

/// Read an external issue through the provider's normal detail permission check.
pub async fn require_provider_issue_view(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    access: &ProjectAccess,
    item_id: &str,
    user_id: i32,
) -> Result<PageIssue, FastApiError> {
    visible_provider_issue(issues, http, access, item_id, user_id)
        .await
        .map(|(issue, _)| issue)
}

/// Share the authorized provider response with local shadow creation.
pub(crate) async fn visible_provider_issue(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    access: &ProjectAccess,
    item_id: &str,
    user_id: i32,
) -> Result<(PageIssue, LoopItemResponse), FastApiError> {
    let project = &access.project;
    let number = item_number(item_id).ok_or_else(todo_not_found)?;
    let issue = get_issue(http, issues.credential_key, project, number).await?;
    let response = issue_response(issues.mysql, project, &access.role, user_id, &issue)
        .await
        .map_err(internal)?;
    if !response.can_view_detail() {
        return Err(todo_not_found());
    }
    Ok((issue, response))
}

/// `_get_issue` -> `_request`: one provider issue by number.
pub async fn get_issue(
    http: &brz_http::Client,
    credential_key: &str,
    project: &ProjectRow,
    number: i64,
) -> Result<PageIssue, FastApiError> {
    wegent_project_coordination::loop_item_pages::get_issue(
        &http.with_context(&brz_http_server::Context::current()),
        credential_key,
        project,
        number,
    )
    .await
}
