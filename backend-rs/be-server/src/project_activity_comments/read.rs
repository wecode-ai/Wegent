// SPDX-License-Identifier: Apache-2.0

//! Read comments after authorizing a specific Issue.

use crate::config::AuthConfig;
use brz_http_server::{Query, StatusCode};
use brz_mysql::MysqlExecutor;
use brz_mysql::MysqlService;
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_identity::flexible_auth::{
    DeferredFlexibleUser, DeferredUserError, deferred_user_in_transaction,
};
use wegent_project_coordination::cloud_projects::{
    cloud_project_not_found, members, role_for_priority,
};
use wegent_project_coordination::loop_item_pages::projection::issue_response_with_on;
use wegent_project_coordination::loop_tasks::{
    issue_invitation::permits_read_on,
    loop_repository::{find_external_project_on, is_related_item_on, split_external_item_id},
};

use super::read_repository::{CommentPage, issue_scope, load_messages, suppress_published_content};
use super::read_view::CommentViews;
use super::repository::{access_point_on, project_access_details_on, record_sources_on};
use super::{activity_comment_response, internal_error};
use crate::http_compat::FastApiError;

#[derive(Deserialize)]
struct ReadQuery {
    after_sequence: Option<String>,
    limit: Option<String>,
    message_id: Option<String>,
}

impl ReadQuery {
    fn page(&self) -> Result<CommentPage<'_>, FastApiError> {
        let after_sequence =
            parse_number("after_sequence", self.after_sequence.as_deref(), 0, 0, None)?;
        let limit = parse_number("limit", self.limit.as_deref(), 200, 1, Some(500))?;
        if let Some(message_id) = &self.message_id {
            let length = message_id.chars().count();
            if length == 0 {
                return Err(query_error(
                    "message_id",
                    "string_too_short",
                    "String should have at least 1 character",
                    message_id,
                    Some(json!({"min_length": 1})),
                ));
            }
            if length > 64 {
                return Err(query_error(
                    "message_id",
                    "string_too_long",
                    "String should have at most 64 characters",
                    message_id,
                    Some(json!({"max_length": 64})),
                ));
            }
            return Ok(CommentPage::ByMessage(message_id));
        }
        Ok(CommentPage::Window {
            after_sequence,
            limit,
        })
    }
}

fn parse_number(
    field: &str,
    input: Option<&str>,
    default: i64,
    min: i64,
    max: Option<i64>,
) -> Result<i64, FastApiError> {
    let Some(input) = input else {
        return Ok(default);
    };
    let value: i64 = input.trim().parse().map_err(|_| {
        query_error(
            field,
            "int_parsing",
            "Input should be a valid integer, unable to parse string as an integer",
            input,
            None,
        )
    })?;
    if value < min {
        return Err(query_error(
            field,
            "greater_than_equal",
            &format!("Input should be greater than or equal to {min}"),
            input,
            Some(json!({"ge": min})),
        ));
    }
    if let Some(max) = max.filter(|max| value > *max) {
        return Err(query_error(
            field,
            "less_than_equal",
            &format!("Input should be less than or equal to {max}"),
            input,
            Some(json!({"le": max})),
        ));
    }
    Ok(value)
}

fn query_error(
    field: &str,
    kind: &str,
    message: &str,
    input: &str,
    context: Option<Value>,
) -> FastApiError {
    let mut entry = json!({"type":kind,"loc":["query",field],"msg":message,"input":input});
    if let Some(context) = context {
        entry["ctx"] = context;
    }
    FastApiError::request_validation(json!([entry]))
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments")]
async fn list_activity_comments(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    #[auth] principal: DeferredFlexibleUser,
    query: Query<ReadQuery>,
) -> Result<Vec<Value>, FastApiError> {
    mysql
        .with_transaction(async |transaction| {
            let user = match deferred_user_in_transaction(&mut *transaction, principal).await {
                Ok(user) => user,
                Err(DeferredUserError::Unauthorized) => {
                    return Ok(Err(FastApiError::unauthorized(
                        "Could not validate credentials",
                    )));
                }
                Err(DeferredUserError::Mysql(error)) => return Err(error),
            };
            let page = match query.0.page() {
                Ok(page) => page,
                Err(error) => return Ok(Err(error)),
            };
            // Auth, Issue access and the comment read use the same request session.
            Ok(read_on(
                &mut &mut *transaction,
                auth_config,
                &http,
                project_id,
                item_id,
                &user,
                page,
            )
            .await)
        })
        .await
        .map_err(internal_error)?
}

async fn read_on(
    query: &mut impl MysqlExecutor,
    auth_config: &AuthConfig,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    user: &UserRow,
    page: CommentPage<'_>,
) -> Result<Vec<Value>, FastApiError> {
    let project_number = project_id.parse().map_err(|_| cloud_project_not_found())?;
    authorize_comments(
        query,
        auth_config,
        http,
        project_number,
        project_id,
        item_id,
        user,
    )
    .await?;
    let rows = load_messages(query, project_id, item_id, page)
        .await
        .map_err(internal_error)?;
    let mut views = CommentViews::new(user)
        .convert_page(query, project_id, item_id, &rows)
        .await
        .map_err(internal_error)?;
    suppress_published_content(query, project_id, item_id, &mut views)
        .await
        .map_err(internal_error)?;
    Ok(views.iter().map(activity_comment_response).collect())
}

pub(super) enum CommentBadges {
    Native(super::read_repository::IssueScope),
    External { may_have_badges: bool },
}

pub(super) struct CommentAccess {
    pub(super) maintainer: bool,
    pub(super) badges: CommentBadges,
}

pub(super) async fn authorize_comments(
    query: &mut impl MysqlExecutor,
    auth_config: &AuthConfig,
    http: &brz_http::RequestHttp<'_>,
    project_number: i64,
    project_id: &str,
    item_id: &str,
    user: &UserRow,
) -> Result<CommentAccess, FastApiError> {
    let point = access_point_on(query, project_number, user.id)
        .await
        .map_err(internal_error)?;
    let Some(point) = point else {
        let item = issue_scope(query, item_id, None)
            .await
            .map_err(internal_error)?
            .ok_or_else(todo_not_found)?;
        if item.project_id != project_id {
            return Err(project_task_not_found());
        }
        return if permits_read_on(query, item_id, user.id)
            .await
            .map_err(internal_error)?
        {
            Ok(CommentAccess {
                maintainer: false,
                badges: CommentBadges::Native(item),
            })
        } else {
            Err(cloud_project_not_found())
        };
    };

    record_sources_on(query, project_number, user.id, point.workspace_id)
        .await
        .map_err(internal_error)?;
    let project = members::project_entity_on(query, project_number)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let project_role = viewer_role(point.priority)?;
    let project_metadata = project
        .metadata
        .as_ref()
        .and_then(|value| value.0.value.as_ref());
    let provider = project_metadata.and_then(|meta| meta.task_provider.as_deref());
    if matches!(provider, Some("gitlab" | "github")) {
        return visible_external(
            query,
            auth_config,
            http,
            project_id,
            item_id,
            user.id,
            Some(&user.user_name),
        )
        .await
        .map(|issue| CommentAccess {
            maintainer: members::has_permission(project_role, "Maintainer"),
            badges: CommentBadges::External {
                // Invitation-only access can hide the stored badge list.
                may_have_badges: !issue.can_view_detail || !issue.badges.is_empty(),
            },
        });
    }

    let item = issue_scope(query, item_id, Some(project_id))
        .await
        .map_err(internal_error)?
        .ok_or_else(project_task_not_found)?;
    let access = project_access_details_on(query, project_number, user.id)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let role = viewer_role(access.priority)?;
    if !members::has_permission(role, "Developer")
        && user.is_active != 0
        && permits_read_on(query, item_id, user.id)
            .await
            .map_err(internal_error)?
    {
        return Ok(CommentAccess {
            maintainer: false,
            badges: CommentBadges::Native(item),
        });
    }
    let security = item
        .metadata
        .as_ref()
        .and_then(|meta| meta.0["security_level"].as_str())
        .filter(|level| matches!(*level, "open" | "related_only"))
        .or_else(|| project_metadata.and_then(|meta| meta.default_issue_security.as_deref()))
        .unwrap_or("open");
    if security == "related_only"
        && !members::has_permission(role, "Maintainer")
        && !is_related_item_on(query, item_id, user.id)
            .await
            .map_err(internal_error)?
    {
        return Err(todo_not_found());
    }
    Ok(CommentAccess {
        maintainer: members::has_permission(role, "Maintainer"),
        badges: CommentBadges::Native(item),
    })
}

pub(super) async fn visible_external(
    query: &mut impl MysqlExecutor,
    auth_config: &AuthConfig,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    user_name: Option<&str>,
) -> Result<wegent_project_coordination::loop_tasks::item_response::LoopItemResponse, FastApiError>
{
    visible_external_on(
        query,
        auth_config,
        http,
        project_id,
        item_id,
        user_id,
        user_name,
        &mut None,
    )
    .await
}

// A comment can have multiple recipients. Share the provider's raw response
// only within that comment and project it independently for every reader.
#[allow(clippy::too_many_arguments)]
pub(super) async fn visible_external_on(
    query: &mut impl MysqlExecutor,
    auth_config: &AuthConfig,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    user_name: Option<&str>,
    provider_issue: &mut Option<wegent_project_coordination::loop_item_pages::PageIssue>,
) -> Result<wegent_project_coordination::loop_tasks::item_response::LoopItemResponse, FastApiError>
{
    let (_, number) = split_external_item_id(item_id).ok_or_else(todo_not_found)?;
    let provider_project = find_external_project_on(query, item_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(todo_not_found)?;
    if provider_project.id != project_id {
        return Err(project_task_not_found());
    }
    let number_id = provider_project
        .id
        .parse()
        .map_err(|_| cloud_project_not_found())?;
    let access = project_access_details_on(query, number_id, user_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let role = viewer_role(access.priority)?;
    let issue = match provider_issue {
        Some(issue) => issue,
        None => provider_issue.insert(
            crate::loop_item_pages::get_issue(
                http,
                &auth_config.jwt_key,
                &provider_project,
                number,
            )
            .await?,
        ),
    };
    if issue.number() != number {
        return Err(todo_not_found());
    }
    let projected = issue_response_with_on(
        query,
        &provider_project,
        role,
        user_id,
        issue,
        true,
        true,
        user_name.map(|name| (user_id, name)),
    )
    .await
    .map_err(internal_error)?;
    if !projected.can_view_detail()
        && !permits_read_on(query, item_id, user_id)
            .await
            .map_err(internal_error)?
    {
        return Err(todo_not_found());
    }
    Ok(projected.into_loop_items())
}

fn viewer_role(priority: i64) -> Result<&'static str, FastApiError> {
    role_for_priority(priority)
        .filter(|role| members::has_permission(role, "Viewer"))
        .ok_or_else(|| FastApiError::forbidden("Insufficient permission"))
}

fn todo_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "TODO not found")
}

fn project_task_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Project task not found")
}

/// MCP reads share the HTTP endpoint's Issue access and redaction policy.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn board_comments(
    mut mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    project_id: &str,
    item_id: &str,
    after_sequence: i64,
    limit: i64,
) -> Result<Vec<Value>, FastApiError> {
    let context = brz_http_server::Context::current();
    let http = attachment_http.with_context(&context);
    read_on(
        &mut mysql,
        auth_config,
        &http,
        project_id,
        item_id,
        user,
        CommentPage::Window {
            after_sequence,
            limit,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_lookup_and_pagination_use_source_defaults_and_limits() {
        let defaults: ReadQuery = serde_json::from_value(json!({})).unwrap();
        assert!(matches!(
            defaults.page().unwrap(),
            CommentPage::Window {
                after_sequence: 0,
                limit: 200
            }
        ));
        let by_id: ReadQuery = serde_json::from_value(
            json!({"message_id":"message","after_sequence":"15","limit":"500"}),
        )
        .unwrap();
        assert!(matches!(
            by_id.page().unwrap(),
            CommentPage::ByMessage("message")
        ));

        for (field, value) in [
            ("after_sequence", "-1"),
            ("limit", "501"),
            ("limit", "no"),
            ("message_id", ""),
        ] {
            let query: ReadQuery = serde_json::from_value(json!({(field):value})).unwrap();
            let Err(error) = query.page() else {
                panic!("invalid {field} must be rejected");
            };
            assert_eq!(error.body_json()["errors"][0]["loc"][1], field);
        }
    }
}
