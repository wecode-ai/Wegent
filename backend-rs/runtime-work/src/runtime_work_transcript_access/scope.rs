// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project and Issue visibility checks for transcript reads and project chat.

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use super::{ProjectScope, UNSET_DATETIME_FILTER, mysql_failure};
use crate::cloud_projects::members::{ProjectEntityRow, project_entity};
use crate::cloud_projects::{
    AccessSession, LOOP_ITEMS_COLUMNS, project_access_details, role_for_priority,
};
use crate::http_compat::FastApiError;
use crate::loop_tasks::loop_repository::has_permission;

/// `_require_scope`: permission check, entity read, Issue lookup and item
/// visibility. Returns the parsed numeric project id.
pub(super) async fn require_project_scope<M: Mysql>(
    mysql: &M,
    user_id: i64,
    scope: &ProjectScope<'_>,
    hidden_issue_detail: &'static str,
) -> Result<i64, FastApiError> {
    // A local project does not have a numeric cloud access key. Python's
    // _require_scope still resolves the Issue before returning the 404.
    if !scope.project_id.bytes().all(|b| b.is_ascii_digit()) {
        let item: Option<IssueProject> = mysql
            .fetch_optional(issue_lookup_statement(scope.issue_id), ())
            .await
            .map_err(mysql_failure)?;
        return Err(local_scope_error(scope.project_id, item));
    }
    let project_id = scope
        .project_id
        .parse::<i64>()
        .map_err(|_| FastApiError::unhandled())?;
    let numeric_user_id = i32::try_from(user_id).unwrap_or(i32::MAX);
    // `require_cloud_project_role`: the access statement plus its
    // permission-source reads. The transcript reauthorization opens a fresh
    // `get_db_session()` per packet, so the caller is not in the identity map
    // and `workspace_role`'s `db.get(User, user_id)` issues the entity read.
    let Some(access) =
        project_access_details(mysql, project_id, numeric_user_id, AccessSession::Fresh)
            .await
            .map_err(mysql_failure)?
    else {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Cloud project not found",
        ));
    };
    // `db.get(CloudProject, str(cloud_project_id))` — a request-owned read
    // whose entity supplies the projection used by the access helpers.
    let entity = project_entity(mysql, project_id)
        .await
        .map_err(mysql_failure)?;
    let Some(role) = role_for_priority(access.priority) else {
        return Err(FastApiError::unhandled());
    };
    if !has_permission(role, "Viewer") {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::FORBIDDEN,
            "Insufficient permission",
        ));
    }
    let task = task_item(mysql, scope.issue_id, project_id)
        .await
        .map_err(mysql_failure)?;
    let Some(task) = task else {
        // `project.task_provider` is read from the entity returned by the
        // permission check; a missing entity raises in the source.
        let Some(entity) = entity.as_ref() else {
            return Err(FastApiError::unhandled());
        };
        let provider = entity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.0.value.as_ref())
            .and_then(|metadata| metadata.task_provider.as_deref())
            .unwrap_or("local");
        if matches!(provider, "github" | "gitlab") {
            // External-provider issues are resolved by the external provider
            // in the source; the caller's role is the only local authority.
            return Ok(project_id);
        }
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Project task not found",
        ));
    };
    // `loop_item_service._require_item_access(db, task, user_id)` re-runs
    // `require_cloud_project_role(Viewer)`: the second point-access statement
    // and its permission-source reads. SQLAlchemy's identity map holds only
    // weak references, so when the first check returns, `workspace_role`'s
    // `db.get(User)` and `db.get(Kind)` objects are collected and the second
    // check issues both reads again. The project entity stays strongly
    // referenced by the outer `project = access.project`, so its `db.get`
    // inside the second check is an identity-map hit with no statement.
    let item_access =
        project_access_details(mysql, project_id, numeric_user_id, AccessSession::Fresh)
            .await
            .map_err(mysql_failure)?;
    // `require_item_access` returns the access unchanged for Developer and
    // above. Its Issue-invitation fallback for lower roles resolves the same
    // project and caller as the first check, so the second role is this
    // session's item-view and required-role authority.
    let item_role = item_access
        .as_ref()
        .and_then(|access| role_for_priority(access.priority))
        .unwrap_or(role);
    if !can_view_item(mysql, item_role, entity.as_ref(), &task, user_id)
        .await
        .map_err(mysql_failure)?
    {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            hidden_issue_detail,
        ));
    }
    if !has_permission(item_role, "Viewer") {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::FORBIDDEN,
            "Insufficient permission",
        ));
    }
    Ok(project_id)
}

/// Mirrors authorize_execution_origin: Issue visibility does not confer
/// permission to execute. Re-read project membership after checking visibility.
pub async fn require_project_execution<M: Mysql>(
    mysql: &M,
    user_id: i64,
    project_id: &str,
    issue: Option<&str>,
) -> Result<(), FastApiError> {
    let id = if let Some(issue_id) = issue.filter(|v| !v.is_empty()) {
        require_project_scope(
            mysql,
            user_id,
            &ProjectScope {
                project_id,
                issue_id,
            },
            "Project task not found",
        )
        .await?
    } else {
        require_project_chat_scope(mysql, user_id, project_id, None, "Viewer")
            .await
            .map_err(|(code, message)| {
                FastApiError::detail(
                    brz_http_server::StatusCode::from_u16(code as u16)
                        .unwrap_or(brz_http_server::StatusCode::INTERNAL_SERVER_ERROR),
                    message,
                )
            })?;
        project_id
            .parse::<i64>()
            .map_err(|_| FastApiError::unhandled())?
    };
    let actor = i32::try_from(user_id).map_err(|_| FastApiError::unhandled())?;
    let access = project_access_details(mysql, id, actor, AccessSession::Request)
        .await
        .map_err(mysql_failure)?;
    execution_permission(access.map(|row| row.priority))
}

fn execution_permission(priority: Option<i64>) -> Result<(), FastApiError> {
    if priority
        .and_then(role_for_priority)
        .is_some_and(|role| has_permission(role, "Developer"))
    {
        Ok(())
    } else {
        Err(FastApiError::forbidden(
            "Insufficient permission to execute in this project",
        ))
    }
}

#[test]
fn issue_visibility_cannot_replace_the_live_project_execution_grant() {
    for priority in [0, 1, 2] {
        assert!(execution_permission(Some(priority)).is_ok());
    }
    for priority in [Some(3), Some(4), Some(5), None] {
        let denied = execution_permission(priority).unwrap_err();
        assert_eq!(denied.status(), brz_http_server::StatusCode::FORBIDDEN);
        assert_eq!(
            denied.body_json(),
            serde_json::json!({"detail":"Insufficient permission to execute in this project"})
        );
    }
}

/// `ProjectChatService._require_scope` with an explicit required role: the
/// snapshot reconcile re-checks `Developer` for every candidate activity.
/// Failures carry the source's status code and detail text.
pub async fn require_project_chat_scope<M: Mysql>(
    mysql: &M,
    user_id: i64,
    project_id: &str,
    task_id: Option<&str>,
    required_role: &str,
) -> Result<(), (i64, String)> {
    let internal = || (500, "Internal Server Error".to_string());
    let not_found = || (404, "Project task not found".to_string());
    let forbidden = || (403, "Insufficient permission".to_string());
    let numeric_project_id = project_id.parse::<i64>().map_err(|_| internal())?;
    let numeric_user_id = i32::try_from(user_id).unwrap_or(i32::MAX);
    // The snapshot reconcile (`_reconcile_execution_snapshot_sync`) also opens
    // a fresh `get_db_session()`, so the caller's `db.get(User)` is emitted.
    let Some(access) = project_access_details(
        mysql,
        numeric_project_id,
        numeric_user_id,
        AccessSession::Fresh,
    )
    .await
    .map_err(|_| internal())?
    else {
        return Err((404, "Cloud project not found".to_string()));
    };
    let Some(role) = role_for_priority(access.priority) else {
        return Err(internal());
    };
    let Some(task_id) = task_id.filter(|value| !value.is_empty()) else {
        return if has_permission(role, required_role) {
            Ok(())
        } else {
            Err(forbidden())
        };
    };
    let entity = project_entity(mysql, numeric_project_id)
        .await
        .map_err(|_| internal())?;
    let task = task_item(mysql, task_id, numeric_project_id)
        .await
        .map_err(|_| internal())?;
    let Some(task) = task else {
        let Some(entity) = entity.as_ref() else {
            return Err(internal());
        };
        let provider = entity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.0.value.as_ref())
            .and_then(|metadata| metadata.task_provider.as_deref())
            .unwrap_or("local");
        if matches!(provider, "github" | "gitlab") {
            return if has_permission(role, required_role) {
                Ok(())
            } else {
                Err(forbidden())
            };
        }
        return Err(not_found());
    };
    if !can_view_item(mysql, role, entity.as_ref(), &task, user_id)
        .await
        .map_err(|_| internal())?
    {
        return Err(not_found());
    }
    if !has_permission(role, required_role) {
        return Err(forbidden());
    }
    Ok(())
}

/// `can_view_item`: `Maintainer` and above see every Issue; lower roles need an
/// `open` Issue or a related-item grant.
async fn can_view_item<M: Mysql>(
    mysql: &M,
    role: &str,
    entity: Option<&ProjectEntityRow>,
    task: &TaskAccessRow,
    user_id: i64,
) -> MysqlResult<bool> {
    if has_permission(role, "Maintainer") {
        return Ok(true);
    }
    let default_security = entity
        .and_then(|entity| entity.metadata.as_ref())
        .and_then(|metadata| metadata.0.value.as_ref())
        .and_then(|metadata| metadata.default_issue_security.as_deref())
        .filter(|value| matches!(*value, "open" | "related"))
        .unwrap_or("open");
    let security = task
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0.get("security_level"))
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "open" | "related"))
        .unwrap_or(default_security);
    if security == "open" {
        return Ok(true);
    }
    is_related_item(mysql, &task.id, user_id).await
}

/// `is_related_item`: the related-item grant predicate over `loop_items`.
async fn is_related_item<M: Mysql>(mysql: &M, item_id: &str, user_id: i64) -> MysqlResult<bool> {
    let numeric_user_id = i32::try_from(user_id).unwrap_or(i32::MAX);
    let sql = format!(
        "SELECT loop_items.id FROM loop_items WHERE loop_items.id = {}{}",
        quote_sql_literal(item_id),
        related_item_filter_sql(numeric_user_id)
    );
    let row: Option<String> = mysql.fetch_optional(sql, ()).await?;
    Ok(row.is_some())
}

/// `related_item_filter(user_id)` (the OR groups of
/// `app.services.loop_items.access`), rendered as a trailing `AND (...)`.
pub(super) fn related_item_filter_sql(user_id: i32) -> String {
    let unlinked = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.unlinked_at");
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.deleted_at");
    format!(
        " AND (loop_items.created_by_user_id = {user_id} \
         OR loop_items.assignee_user_id = {user_id} \
         OR loop_items.id IN (SELECT loop_items.loop_item_id \n\
         FROM loop_items \n\
         WHERE loop_items.task_user_id = {user_id} AND {unlinked} \
         AND loop_items.resource_type IN ('execution')) \
         OR loop_items.id IN (SELECT loop_items.loop_item_id \n\
         FROM loop_items \n\
         WHERE loop_items.user_id = {user_id} \
         AND loop_items.resource_type IN ('collaborator')) \
         OR loop_items.assignee_agent_id IN (SELECT loop_items.id \n\
         FROM loop_items \n\
         WHERE loop_items.created_by_user_id = {user_id} \
         AND loop_items.status = 'active' AND {deleted} \
         AND loop_items.resource_type IN ('chat_agent')))"
    )
}

/// `db.query(LoopItem).filter(...).first()` for the addressed Issue.
async fn task_item<M: Mysql>(
    mysql: &M,
    issue_id: &str,
    project_id: i64,
) -> MysqlResult<Option<TaskAccessRow>> {
    mysql
        .fetch_optional(task_item_statement(issue_id, project_id), ())
        .await
}

pub(super) fn task_item_statement(issue_id: &str, project_id: i64) -> String {
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.deleted_at");
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
         AND loop_items.resource_type = 'task' AND {deleted} \
         AND loop_items.resource_type IN ('task') \n LIMIT 1",
        quote_sql_literal(issue_id),
        quote_sql_literal(&project_id.to_string()),
    )
}

/// The `loop_items` columns of the addressed Issue consumed by the access
/// checks.
#[derive(Debug, FromMysqlRow)]
struct TaskAccessRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<Value>>,
}

#[derive(FromMysqlRow)]
struct IssueProject {
    #[mysql(rename = "loop_items_cloud_project_id")]
    project_id: Option<String>,
}

fn issue_lookup_statement(issue_id: &str) -> String {
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.deleted_at");
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND {deleted} AND loop_items.resource_type IN ('task') \n LIMIT 1",
        quote_sql_literal(issue_id),
    )
}

fn local_scope_error(project_id: &str, item: Option<IssueProject>) -> FastApiError {
    let detail = match item {
        None => "TODO not found",
        Some(item) if item.project_id.as_deref() != Some(project_id) => "Project task not found",
        // A matching local ID alone does not authorize cloud transcript access.
        Some(_) => "Cloud project not found",
    };
    FastApiError::detail(brz_http_server::StatusCode::NOT_FOUND, detail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_scope_looks_up_the_issue_without_a_cloud_project_filter() {
        let sql = issue_lookup_statement("ISSUE-7");
        assert_eq!(
            sql,
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.id = 'ISSUE-7' AND (loop_items.deleted_at IS NULL OR \
                 loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
                 AND loop_items.resource_type IN ('task') \n LIMIT 1"
            )
        );
        assert!(issue_lookup_statement("a'b").contains(r"loop_items.id = 'a\'b'"));
    }

    #[test]
    fn local_scope_preserves_missing_issue_and_project_errors() {
        let item = |id: &str| {
            Some(IssueProject {
                project_id: Some(id.into()),
            })
        };
        for (row, detail) in [
            (None, "TODO not found"),
            (item("other"), "Project task not found"),
            (item("local"), "Cloud project not found"),
        ] {
            let error = local_scope_error("local", row);
            assert_eq!(error.status(), brz_http_server::StatusCode::NOT_FOUND);
            assert_eq!(error.detail_message(), Some(detail));
        }
    }
}
