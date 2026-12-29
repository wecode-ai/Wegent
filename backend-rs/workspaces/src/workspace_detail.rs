// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/workspaces/{workspace_id}` — one collaboration Workspace
//! visible to the current user
//! (`app.api.endpoints.workspaces.get_workspace`, router prefix
//! `/v1/workspaces` under the app prefix `/api`).
//!
//! Resolve the current role once. Owners need no
//! membership grant. Only active projects with a unique parent count.

use brz_mysql::{FromMysqlRow, Mysql};
use wegent_identity::flexible_auth::FlexibleUser;

use crate::WorkspaceState;
use crate::http_compat::FastApiError;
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

#[derive(FromMysqlRow)]
struct Counts {
    members: i64,
    projects: i64,
    agents: i64,
    devices: i64,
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

async fn counts(mysql: &impl Mysql, id: i64) -> Result<Counts, FastApiError> {
    let projects = wegent_project_coordination::loop_item_executions::workspace_project_ids(id);
    let members = grant_count_sql("Workspace", id, true);
    let agents = grant_count_sql("Team", id, false);
    let devices = grant_count_sql("Device", id, false);
    mysql
        .fetch_one(
            format!(
                "SELECT ({members}) AS members,
        (SELECT COUNT(*) FROM ({projects} AND p.status='active') AS active_projects) AS projects,
        ({agents}) AS agents, ({devices}) AS devices"
            ),
            (),
        )
        .await
        .map_err(internal_error)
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
pub(super) async fn workspace_body<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
) -> Result<WorkspaceBody, FastApiError> {
    let WorkspaceAccess { kind, role } =
        require_workspace_role(mysql, workspace_id, user_id).await?;
    let Counts {
        members,
        projects,
        agents,
        devices,
    } = counts(mysql, workspace_id).await?;
    kind.into_body(role, members, projects, agents, devices)
}

#[brz_http_server::get("/api/v1/workspaces/:workspace_id/navigation-context")]
async fn navigation_context(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<serde_json::Value, FastApiError> {
    let id: i64 = workspace_id
        .parse()
        .map_err(|_| path_int_error(workspace_id))?;
    let identity: Option<(String, Option<String>, i64)> = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT k.name, CAST(NULLIF(k.json->>'$.metadata.publicId','null') AS CHAR CHARACTER SET utf8mb4),
            (k.user_id=? OR EXISTS (SELECT 1 FROM resource_members WHERE resource_type='Workspace'
             AND resource_id=k.id AND entity_type='user' AND entity_id=? AND status='approved'
             AND `role` IN {VALID_WORKSPACE_MEMBER_ROLES}))
            FROM kinds k WHERE k.id=? AND k.kind='CollaborationWorkspace' AND k.is_active=1"
            ),
            (user.id, user.id.to_string(), id),
        )
        .await
        .map_err(internal_error)?;
    let (name, public_id, member) = identity.ok_or_else(workspace_not_found)?;
    if member == 0 {
        let readable:i64=state.mysql.fetch_one(
            wegent_project_coordination::cloud_projects::collaboration_access::readable_workspace_sql(user.id,id),()
        ).await.map_err(internal_error)?;
        if readable == 0 {
            return Err(workspace_not_found());
        }
    }
    Ok(
        serde_json::json!({"id":id.to_string(),"public_id":public_id.unwrap_or_else(||id.to_string()),"name":name}),
    )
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
            } else {
                vec![
                    ("members", Cell::I64(2)),
                    ("projects", Cell::I64(1)),
                    ("agents", Cell::I64(2)),
                    ("devices", Cell::I64(2)),
                ]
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
        assert_eq!(q.len(), 3);
        assert!(q[2].contains("other.entity_id<>link.entity_id"));
        assert!(q[2].contains("p.status='active'"));
        for (resource, side) in [("Workspace", true), ("Team", false), ("Device", false)] {
            assert!(q[2].contains(&grant_count_sql(resource, 123, side)));
        }
    }

    #[tokio::test]
    async fn owner_needs_no_grant_and_empty_projects_skip_the_second_read() {
        let db = MysqlRows::start_results(|sql| {
            if sql.contains("FROM kinds") {
                let row = kind_row();
                return (row.clone(), vec![row]);
            }
            {
                let row = vec![
                    ("members", Cell::I64(0)),
                    ("projects", Cell::I64(0)),
                    ("agents", Cell::I64(0)),
                    ("devices", Cell::I64(0)),
                ];
                (row.clone(), vec![row])
            }
        })
        .await;
        let access = require_workspace_role(&db.mysql, 123, 42).await.unwrap();
        assert_eq!(access.role, "Owner");
        assert_eq!(counts(&db.mysql, 123).await.unwrap().projects, 0);
        assert_eq!(db.queries().len(), 2);
    }
}
