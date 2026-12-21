// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/workspaces/{workspace_id}` — one collaboration Workspace
//! visible to the current user
//! (`app.api.endpoints.workspaces.get_workspace`, router prefix
//! `/v1/workspaces` under the app prefix `/api`).
//!
//! The endpoint reads the active Workspace twice, first to resolve the
//! resource and then to render the caller's current role. Owners need no
//! membership grant. Only active projects with a unique parent count.

use brz_mysql::{FromMysqlRow, Mysql};
use wegent_identity::flexible_auth::FlexibleUser;

use crate::WorkspaceState;
use crate::http_compat::FastApiError;
#[cfg(test)]
use crate::runner_catalog::VALID_WORKSPACE_MEMBER_ROLES;
use crate::workspace_members::{membership_sql, workspace_kind_sql, workspace_not_found};
use crate::workspaces::{WorkspaceBody, WorkspaceRow};

/// The caller's approved membership row; only the effective role feeds
/// `BaseRole(role)` and `has_permission`.
#[derive(Debug, FromMysqlRow)]
struct MembershipRow {
    #[mysql(rename = "resource_members_role")]
    role: String,
}

/// One `_grant_count` result.
#[derive(Debug, FromMysqlRow)]
struct CountRow {
    count_1: i64,
}

/// `_grant_count` with `resource_side` filters by the numeric
/// `resource_id`; otherwise by the string `entity_id`.
fn grant_count_sql(resource_type: &str, workspace_id: i64, resource_side: bool) -> String {
    let scope = if resource_side {
        format!("resource_members.resource_id = {workspace_id}")
    } else {
        format!("resource_members.entity_id = '{workspace_id}'")
    };
    format!(
        "SELECT count(resource_members.id) AS count_1 \nFROM resource_members \nWHERE resource_members.resource_type = '{resource_type}' AND resource_members.entity_type = '{}' AND resource_members.status = 'approved' AND {scope}",
        if resource_side { "user" } else { "workspace" }
    )
}

/// Legacy membership labels are aliases. Only the actual owner gets Owner.
fn member_role(role: &str) -> Result<String, FastApiError> {
    match role {
        "Owner" | "Maintainer" => Ok("Maintainer".into()),
        "Developer" => Ok("Developer".into()),
        "Reporter" | "Viewer" => Ok("Viewer".into()),
        _ => Err(workspace_not_found()),
    }
}

/// `WorkspaceAccess`: the `get_workspace_kind` row and the effective role
/// resolved from the caller's membership row.
struct WorkspaceAccess {
    kind: WorkspaceRow,
    role: String,
}

/// `require_workspace_role(db, workspace_id, user_id)`: reads the kind row and
/// the membership row, then applies the `Viewer` permission check.
async fn require_workspace_role<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
) -> Result<WorkspaceAccess, FastApiError> {
    let kind: Option<WorkspaceRow> = mysql
        .fetch_optional(workspace_kind_sql(workspace_id), ())
        .await
        .map_err(internal_error)?;
    let kind = kind.ok_or_else(workspace_not_found)?;
    if kind.user_id == user_id {
        return Ok(WorkspaceAccess {
            kind,
            role: "Owner".into(),
        });
    }
    let membership: Option<MembershipRow> = mysql
        .fetch_optional(membership_sql(workspace_id, user_id), ())
        .await
        .map_err(internal_error)?;
    let membership = membership.ok_or_else(workspace_not_found)?;
    Ok(WorkspaceAccess {
        kind,
        role: member_role(&membership.role)?,
    })
}

async fn grant_count(
    mysql: &impl Mysql,
    resource_type: &str,
    workspace_id: i64,
    resource_side: bool,
) -> Result<i64, FastApiError> {
    let row: CountRow = mysql
        .fetch_one(
            grant_count_sql(resource_type, workspace_id, resource_side),
            (),
        )
        .await
        .map_err(internal_error)?;
    Ok(row.count_1)
}

/// CloudProject.workspace_id is defined only for one distinct approved parent.
/// Preserve the first read's order and convert the string IDs to integers as
/// project_ids_for_workspace does before passing them to the active query.
async fn active_project_count(mysql: &impl Mysql, workspace_id: i64) -> Result<i64, FastApiError> {
    use std::fmt::Write;
    let projects: Vec<(String,)> = mysql
        .fetch_all(
            format!(
                "SELECT loop_items.id AS loop_items_id \nFROM loop_items \n\
         WHERE (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) \
         THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END AS anon_1 \n\
         FROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' \
         AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) \
         AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved') \
         = {workspace_id} AND loop_items.resource_type IN ('project')"
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    if projects.is_empty() {
        return Ok(0);
    }
    let mut sql = String::from(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE loop_items.id IN (",
    );
    for (index, (value,)) in projects.into_iter().enumerate() {
        let id = value
            .parse::<i64>()
            .map_err(|_| FastApiError::unhandled())?;
        if index > 0 {
            sql.push_str(", ");
        }
        write!(sql, "{id}").expect("writing into a string");
    }
    sql.push_str(") AND loop_items.status = 'active' AND loop_items.resource_type IN ('project')");
    let active: Vec<(String,)> = mysql.fetch_all(sql, ()).await.map_err(internal_error)?;
    Ok(active.len() as i64)
}

fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "workspace point read dependency failure");
    FastApiError::unhandled()
}

/// GET /api/v1/workspaces/{workspace_id}: the single-workspace free
/// function, injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/workspaces/:workspace_id")]
async fn get_workspace(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: &str,
    #[auth] current_user: FlexibleUser,
) -> Result<WorkspaceBody, FastApiError> {
    // FastAPI parses `workspace_id` as `int`; any other text is a 422
    // `int_parsing` validation error.
    let workspace_id: i64 = workspace_id
        .parse()
        .map_err(|_| path_int_error(workspace_id))?;
    workspace_body(&state.mysql, workspace_id, current_user.0.id).await
}

/// FastAPI `422` body for a path parameter that is not an integer.
fn path_int_error(input: &str) -> FastApiError {
    FastApiError::validation(serde_json::json!([{
        "type": "int_parsing",
        "loc": ["path", "workspace_id"],
        "msg": "Input should be a valid integer, unable to parse string as an integer",
        "input": input,
    }]))
}

/// Handler body for `GET /api/v1/workspaces/{workspace_id}`.
///
/// `_response` runs `workspace_service.access` after `workspace_service.get`,
/// so the kind and membership rows are each read twice, exactly like the
/// recorded dependency sequence.
async fn workspace_body<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
) -> Result<WorkspaceBody, FastApiError> {
    let WorkspaceAccess { kind, .. } = require_workspace_role(mysql, workspace_id, user_id).await?;
    // `workspace_service.access(...).role` recomputes `require_workspace_role`,
    // so the kind and membership rows are each read again; only its role
    // reaches the response.
    let WorkspaceAccess { role, .. } = require_workspace_role(mysql, workspace_id, user_id).await?;
    let members = grant_count(mysql, "Workspace", workspace_id, true).await?;
    let projects = active_project_count(mysql, workspace_id).await?;
    let agents = grant_count(mysql, "Team", workspace_id, false).await?;
    let devices = grant_count(mysql, "Device", workspace_id, false).await?;
    kind.into_body(role, members, projects, agents, devices)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode;
    use wegent_backend_test_support::KindQueryCapture;

    fn normalize(sql: &str) -> String {
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn workspace_kind_sql_matches_recorded_shape() {
        let sql = workspace_kind_sql(1805582);
        assert!(sql.starts_with("SELECT kinds.id AS kinds_id, "));
        assert!(sql.contains("FROM kinds \nWHERE kinds.id = 1805582"));
        assert!(sql.contains("kinds.kind = 'CollaborationWorkspace'"));
        assert!(sql.contains("kinds.is_active IS true \n LIMIT 1"));
    }

    #[test]
    fn membership_sql_binds_string_user_number_workspace() {
        let sql = membership_sql(1805582, 6177);
        assert!(sql.contains("resource_members.resource_id = 1805582"));
        assert!(sql.contains("resource_members.entity_id = '6177'"));
        assert!(sql.ends_with(&format!("resource_members.status = 'approved' AND resource_members.`role` IN {VALID_WORKSPACE_MEMBER_ROLES} \n LIMIT 1")));
        assert!(sql.contains("resource_members.entity_display_name AS"));
    }

    #[test]
    fn grant_count_sql_matches_recorded_scopes() {
        let member = grant_count_sql("Workspace", 1805582, true);
        assert_eq!(
            normalize(&member),
            normalize(
                "SELECT count(resource_members.id) AS count_1 \nFROM resource_members \n\
                 WHERE resource_members.resource_type = 'Workspace' AND \
                 resource_members.entity_type = 'user' AND \
                 resource_members.status = 'approved' AND \
                 resource_members.resource_id = 1805582"
            )
        );
        let device = grant_count_sql("Device", 1805582, false);
        assert!(device.contains("resource_members.entity_type = 'workspace'"));
        assert!(device.contains("resource_members.entity_id = '1805582'"));
    }

    #[test]
    fn legacy_grants_do_not_confer_ownership() {
        assert_eq!(member_role("Owner").unwrap(), "Maintainer");
        assert_eq!(member_role("Reporter").unwrap(), "Viewer");
        assert_eq!(member_role("Viewer").unwrap(), "Viewer");
        assert_eq!(
            member_role("RestrictedAnalyst").unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn missing_workspace_kind_is_not_found_after_one_query() {
        let mysql = KindQueryCapture::default();
        let error = workspace_body(&mysql, 1805582, 6177).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Workspace not found"));
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.contains("FROM kinds"));
        assert!(queries[0].sql.contains("CollaborationWorkspace"));
    }

    #[test]
    fn path_int_error_renders_fastapi_validation_body() {
        let error = path_int_error("abc");
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = error.validation_detail();
        assert!(body.contains("int_parsing"), "body: {body}");
        assert!(body.contains("workspace_id"), "body: {body}");
    }
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};

    fn kind_row() -> Row {
        vec![
            ("kinds_id", Cell::I64(123)),
            ("kinds_user_id", Cell::I32(42)),
            ("kinds_kind", Cell::Text("CollaborationWorkspace".into())),
            ("kinds_name", Cell::Text("Lab".into())),
            ("kinds_namespace", Cell::Text("default".into())),
            (
                "kinds_json",
                Cell::Text(
                    r#"{"metadata":{"createdByUserId":7},"spec":{"isSystemDefault":true}}"#.into(),
                ),
            ),
            ("kinds_is_active", Cell::I8(1)),
            ("kinds_created_at", Cell::DateTime),
            ("kinds_updated_at", Cell::DateTime),
        ]
    }

    #[tokio::test]
    async fn detail_counts_only_active_projects_and_serializes_schema_order() {
        let db = MysqlRows::start_results(|sql| {
            let row = if sql.contains("FROM kinds") {
                kind_row()
            } else if sql.starts_with("SELECT resource_members.id") {
                vec![("resource_members_role", Cell::Text("Reporter".into()))]
            } else if sql.starts_with("SELECT loop_items.id") {
                let first = vec![("loop_items_id", Cell::Text("99".into()))];
                if !sql.contains("loop_items.status") {
                    return (
                        first.clone(),
                        vec![first, vec![("loop_items_id", Cell::Text("12".into()))]],
                    );
                }
                first
            } else {
                vec![("count_1", Cell::I64(2))]
            };
            (row.clone(), vec![row])
        })
        .await;
        let response = workspace_body(&db.mysql, 123, 18).await.unwrap();
        let rendered = wegent_backend_test_support::serialized(&response).unwrap();
        let keys: Vec<&str> = rendered
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            [
                "id",
                "public_id",
                "name",
                "description",
                "namespace",
                "created_by_user_id",
                "owner_user_id",
                "access_role",
                "member_count",
                "project_count",
                "agent_count",
                "execution_environment_count",
                "execution_environment",
                "is_default",
                "is_system_default",
                "status",
                "version",
                "created_at",
                "updated_at"
            ]
        );
        assert_eq!(rendered["id"], "123");
        assert_eq!(rendered["owner_user_id"], 42);
        assert_eq!(rendered["created_by_user_id"], 7);
        assert_eq!(rendered["is_system_default"], true);
        assert_eq!(rendered["access_role"], "Viewer");
        assert_eq!(rendered["project_count"], 1);
        assert_eq!(rendered["execution_environment_count"], 2);
        let q = db.queries();
        assert_eq!(q.len(), 9);
        assert_eq!(q[..2], q[2..4]);
        assert_eq!(q[4], grant_count_sql("Workspace", 123, true));
        assert!(q[5].contains("count(distinct(resource_members.entity_id)) = 1"));
        assert!(q[5].ends_with("= 123 AND loop_items.resource_type IN ('project')"));
        assert!(q[6].ends_with("loop_items.id IN (99, 12) AND loop_items.status = 'active' AND loop_items.resource_type IN ('project')"));
        assert_eq!(q[7], grant_count_sql("Team", 123, false));
        assert_eq!(q[8], grant_count_sql("Device", 123, false));
    }

    #[tokio::test]
    async fn owner_needs_no_grant_and_empty_projects_skip_the_second_read() {
        let db = MysqlRows::start_results(|sql| {
            if sql.contains("FROM kinds") {
                let row = kind_row();
                return (row.clone(), vec![row]);
            }
            (vec![("loop_items_id", Cell::Text(String::new()))], vec![])
        })
        .await;
        let access = require_workspace_role(&db.mysql, 123, 42).await.unwrap();
        assert_eq!(access.role, "Owner");
        assert_eq!(active_project_count(&db.mysql, 123).await.unwrap(), 0);
        assert_eq!(db.queries().len(), 2);
    }
}
