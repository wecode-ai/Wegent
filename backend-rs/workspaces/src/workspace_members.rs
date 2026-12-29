// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/workspaces/{workspace_id}/members` — list the approved human
//! members of a collaboration Workspace
//! (`app.api.endpoints.workspaces.list_workspace_members` ->
//! `workspace_service.list_members`, router prefix `/v1/workspaces` under the
//! app prefix `/api`).
//!
//! Source pipeline:
//!
//! 1. `security.get_current_user_jwt_apikey_tasktoken` — JWT session decode
//!    plus the labeled `users` lookup (the full twelve-column
//!    `users_<column>` projection);
//! 2. `require_workspace_role(db, workspace_id, user_id)` (default
//!    `Viewer`): `get_workspace_kind` reads the active
//!    `CollaborationWorkspace` `kinds` row, then the caller's approved
//!    `resource_members` membership row resolves the effective role. A missing
//!    kind or membership is `404 "Workspace not found"`, an unknown role
//!    string is `403 "Invalid Workspace role"`, and a role below `Reporter` is
//!    `403 "Insufficient permission"`;
//! 3. `list_members` reads the approved user members through the
//!    `resource_members INNER JOIN users` projection ordered by
//!    `resource_members.id`;
//! 4. when the Workspace creator is not among the members, the creator's
//!    `users` row is prepended as `{"id": 0, "role": "Owner"}`.
//!
//! The response is `WorkspaceMemberListResponse` (`{"items": [...]}`) with the
//! schema field order `id`, `user_id`, `user_name`, `email`, `role`.
use crate::runner_catalog::VALID_WORKSPACE_MEMBER_ROLES;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql};

use crate::WorkspaceState;
use crate::auth::{SessionUser, UserRow};
use crate::http_compat::FastApiError;
use crate::user_reader::USER_BY_ID_QUERY;

/// `kinds` projection rendered by the source `db.query(Kind)` (SQLAlchemy
/// labels every column `kinds_<name>`), matching the recorded
/// `get_workspace_kind` exchange.
pub(super) const KIND_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at";

/// `resource_members` projection rendered by the source `db.query(ResourceMember)`
/// (SQLAlchemy labels every column `resource_members_<name>`).
pub(super) const RESOURCE_MEMBER_COLUMNS: &str = "resource_members.id AS resource_members_id, \
     resource_members.resource_type AS resource_members_resource_type, \
     resource_members.resource_id AS resource_members_resource_id, \
     resource_members.entity_type AS resource_members_entity_type, \
     resource_members.entity_id AS resource_members_entity_id, \
     resource_members.entity_display_name AS resource_members_entity_display_name, \
     resource_members.user_id AS resource_members_user_id, \
     resource_members.`role` AS resource_members_role, \
     resource_members.status AS resource_members_status, \
     resource_members.invited_by_user_id AS resource_members_invited_by_user_id, \
     resource_members.share_link_id AS resource_members_share_link_id, \
     resource_members.reviewed_by_user_id AS resource_members_reviewed_by_user_id, \
     resource_members.reviewed_at AS resource_members_reviewed_at, \
     resource_members.copied_resource_id AS resource_members_copied_resource_id, \
     resource_members.requested_at AS resource_members_requested_at, \
     resource_members.created_at AS resource_members_created_at, \
     resource_members.updated_at AS resource_members_updated_at";

/// `users` projection rendered by the source `db.query(User)` (SQLAlchemy
/// labels every column `users_<name>`), used by the joined member listing.
const USER_COLUMNS: &str = "users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at";

/// The `CollaborationWorkspace` id plus the creator id the response prepend
/// branch compares against (`workspace_from_kind(...).created_by_user_id`).
#[derive(Debug, FromMysqlRow)]
struct WorkspaceKindRow {
    #[mysql(rename = "kinds_user_id")]
    created_by_user_id: i32,
}

/// The caller's approved membership row; only the effective role feeds
/// `BaseRole(role)` and `has_permission`.
#[derive(Debug, FromMysqlRow)]
struct MembershipRow {
    #[mysql(rename = "resource_members_role")]
    role: String,
}

/// One row of the `resource_members INNER JOIN users` member listing.
#[derive(Debug, FromMysqlRow)]
struct MemberJoinRow {
    #[mysql(rename = "resource_members_id")]
    id: i64,
    #[mysql(rename = "resource_members_role")]
    role: String,
    #[mysql(rename = "users_id")]
    user_id: i32,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
}

/// `WorkspaceMemberResponse` (`app.schemas.workspace`): `id`, `user_id`,
/// `user_name`, `email`, `role`.
#[derive(Debug, serde::Serialize)]
struct WorkspaceMemberBody {
    id: i64,
    user_id: i32,
    user_name: String,
    email: Option<String>,
    role: String,
}

/// `WorkspaceMemberListResponse`.
#[derive(Debug, serde::Serialize)]
struct WorkspaceMemberListResponse {
    items: Vec<WorkspaceMemberBody>,
}

/// `get_workspace_kind`: the active `CollaborationWorkspace` row for the id.
pub(super) fn workspace_kind_sql(workspace_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {workspace_id} AND kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true \n LIMIT 1"
    )
}

/// `require_workspace_role`'s membership read: the caller's approved
/// `Workspace`/`user` row for the id.
pub(super) fn membership_sql(workspace_id: i64, user_id: i32) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{user_id}' AND resource_members.status = 'approved' AND resource_members.`role` IN {VALID_WORKSPACE_MEMBER_ROLES} \n LIMIT 1"
    )
}

/// `list_members`: the approved user members with their owning `users` row,
/// ordered by `resource_members.id`.
fn members_sql(workspace_id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS}, {USER_COLUMNS} \nFROM resource_members INNER JOIN users ON users.id = resource_members.user_id \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id} AND resource_members.entity_type = 'user' AND resource_members.status = 'approved' ORDER BY resource_members.id"
    )
}

pub(crate) use wegent_access::roles::role_level;

/// `has_permission(role, required_role)`: a known role whose hierarchy level
/// is at least as privileged as the required role.
fn has_role_permission(role: &str, required_role: &str) -> bool {
    match (role_level(role), role_level(required_role)) {
        (Some(level), Some(required)) => level <= required,
        _ => false,
    }
}

/// `require_workspace_role(...)` from `app.services.workspaces.access`: the
/// active Workspace kind, then the caller's effective role. The owner
/// short-circuits without a membership read (identity-map behaviour in the
/// source), and a missing kind or membership is `404 "Workspace not found"`.
pub(super) struct WorkspaceAccess {
    /// `workspace_from_kind(kind).created_by_user_id` (the `kinds.user_id`
    /// owner branch in the recorded flow).
    pub(super) created_by_user_id: i32,
    /// The caller's effective role string (`Owner` for the workspace owner).
    #[allow(dead_code, reason = "post-add handlers read only the owner id")]
    pub(super) role: String,
}

pub(super) async fn require_workspace_role<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
    required_role: &str,
) -> Result<WorkspaceAccess, FastApiError> {
    let kind: Option<WorkspaceKindRow> = mysql
        .fetch_optional(workspace_kind_sql(workspace_id), ())
        .await
        .map_err(internal_error)?;
    let kind = kind.ok_or_else(workspace_not_found)?;
    let role = if kind.created_by_user_id == user_id {
        "Owner".to_string()
    } else {
        let membership: Option<MembershipRow> = mysql
            .fetch_optional(membership_sql(workspace_id, user_id), ())
            .await
            .map_err(internal_error)?;
        // `collaboration_permission_service.workspace_role` interprets the
        // retained legacy grant before it builds the `BaseRole`.
        collaboration_role(&membership.ok_or_else(workspace_not_found)?.role).to_string()
    };
    if role_level(&role).is_none() {
        return Err(FastApiError::forbidden("Invalid Workspace role"));
    }
    if !has_role_permission(&role, required_role) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(WorkspaceAccess {
        created_by_user_id: kind.created_by_user_id,
        role,
    })
}

/// Caller has locked the workspace Kind. Lock the role before mutating grants.
pub(super) async fn check_locked_role(
    tx: &mut impl brz_mysql::MysqlTransaction,
    workspace: i64,
    owner: i32,
    caller: i32,
    required: &str,
) -> Result<(), FastApiError> {
    if owner == caller {
        return Ok(());
    }
    let membership: Option<MembershipRow> = tx
        .fetch_optional(
            format!("{} FOR UPDATE", membership_sql(workspace, caller)),
            (),
        )
        .await
        .map_err(internal_error)?;
    let membership = membership.ok_or_else(workspace_not_found)?;
    if !has_role_permission(collaboration_role(&membership.role), required) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(())
}

pub(super) fn workspace_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Workspace not found")
}

/// `collaboration_role`: interpret retained legacy grants on read
/// (`Owner -> Maintainer`, `Reporter -> Viewer`).
fn collaboration_role(role: &str) -> &str {
    match role {
        "Owner" => "Maintainer",
        "Reporter" => "Viewer",
        other => other,
    }
}

/// `_member_values` for every listed row, then the creator's own row rendered
/// as `Owner` (`list_members` overrides that membership's stored role).
fn member_bodies(rows: Vec<MemberJoinRow>, created_by_user_id: i32) -> Vec<WorkspaceMemberBody> {
    let mut members: Vec<WorkspaceMemberBody> = rows
        .into_iter()
        .map(|row| WorkspaceMemberBody {
            id: row.id,
            user_id: row.user_id,
            user_name: row.user_name,
            email: row.email,
            role: collaboration_role(&row.role).to_string(),
        })
        .collect();
    for member in &mut members {
        if member.user_id == created_by_user_id {
            member.role = "Owner".to_string();
        }
    }
    members
}

pub(super) fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "workspace members dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// GET /api/v1/workspaces/{workspace_id}/members: the free function,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/workspaces/:workspace_id/members")]
async fn list_workspace_members(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] current_user: SessionUser,
) -> Result<WorkspaceMemberListResponse, FastApiError> {
    members_list(&state.mysql, workspace_id, current_user.0.id).await
}

/// Handler body for `GET /api/v1/workspaces/{workspace_id}/members`.
async fn members_list<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
) -> Result<WorkspaceMemberListResponse, FastApiError> {
    let created_by_user_id = require_workspace_role(mysql, workspace_id, user_id, "Viewer")
        .await?
        .created_by_user_id;
    let rows: Vec<MemberJoinRow> = mysql
        .fetch_all(members_sql(workspace_id), ())
        .await
        .map_err(internal_error)?;
    let mut members = member_bodies(rows, created_by_user_id);
    if !members
        .iter()
        .any(|member| member.user_id == created_by_user_id)
    {
        let creator: Option<UserRow> = mysql
            .fetch_optional(USER_BY_ID_QUERY, (i64::from(created_by_user_id),))
            .await
            .map_err(internal_error)?;
        if let Some(creator) = creator {
            members.insert(
                0,
                WorkspaceMemberBody {
                    id: 0,
                    user_id: creator.id,
                    user_name: creator.user_name,
                    email: creator.email,
                    role: "Owner".to_string(),
                },
            );
        }
    }
    Ok(WorkspaceMemberListResponse { items: members })
}

pub(super) fn insert_grant_sql(
    resource_type: &'static str,
    workspace_id: i64,
    resource_id: i64,
    user_id: i64,
    role: &'static str,
) -> String {
    format!(
        "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('{resource_type}', {resource_id}, 'workspace', '{workspace_id}', '', 0, '{role}', 'approved', {user_id}, 0, 0, '1970-01-01 00:00:00', 0, now(), now(), now()) AS new ON DUPLICATE KEY UPDATE `role` = '{role}', status = 'approved', invited_by_user_id = {user_id}, updated_at = now()"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::KindQueryCapture;

    #[test]
    fn workspace_kind_sql_matches_recorded_shape() {
        let sql = workspace_kind_sql(353932);
        assert!(sql.starts_with("SELECT kinds.id AS kinds_id, "));
        assert!(sql.contains("FROM kinds \nWHERE kinds.id = 353932"));
        assert!(sql.contains("kinds.kind = 'CollaborationWorkspace'"));
        assert!(sql.contains("kinds.is_active IS true \n LIMIT 1"));
    }

    #[test]
    fn membership_sql_binds_string_user_number_workspace() {
        let sql = membership_sql(353932, 157);
        assert!(sql.contains("resource_members.resource_id = 353932"));
        assert!(sql.contains("resource_members.entity_id = '157'"));
        assert!(sql.ends_with(&format!("resource_members.status = 'approved' AND resource_members.`role` IN {VALID_WORKSPACE_MEMBER_ROLES} \n LIMIT 1")));
    }

    #[test]
    fn members_sql_joins_users_and_orders_by_member_id() {
        let sql = members_sql(353932);
        assert!(sql.contains(
            "FROM resource_members INNER JOIN users ON users.id = resource_members.user_id"
        ));
        assert!(sql.contains("ORDER BY resource_members.id"));
        assert!(sql.contains("resource_members.entity_display_name AS"));
        assert!(sql.contains("users.password_hash AS users_password_hash"));
    }

    #[test]
    fn role_level_and_permission_thresholds() {
        assert_eq!(role_level("Owner"), Some(0));
        assert_eq!(role_level("RestrictedAnalyst"), Some(5));
        assert_eq!(role_level("Nonsense"), None);
        assert!(has_role_permission("Owner", "Reporter"));
        assert!(has_role_permission("Reporter", "Reporter"));
        assert!(!has_role_permission("Viewer", "Reporter"));
        assert!(!has_role_permission("RestrictedAnalyst", "Reporter"));
        assert!(has_role_permission("Owner", "Maintainer"));
        assert!(has_role_permission("Developer", "Developer"));
        assert!(!has_role_permission("Viewer", "Developer"));
        assert!(!has_role_permission("Nonsense", "Reporter"));
    }

    #[test]
    fn list_members_gate_matches_viewer_default() {
        // `list_members` calls `require_workspace_role` without an explicit
        // role, so the source threshold is `Viewer` (not `Reporter`): a
        // retained `Viewer` grant may list the roster.
        assert!(has_role_permission("Viewer", "Viewer"));
        assert!(has_role_permission("Reporter", "Viewer"));
        assert!(!has_role_permission("RestrictedAnalyst", "Viewer"));
    }

    #[test]
    fn member_bodies_map_legacy_roles_and_render_creator_owner() {
        let rows = vec![
            MemberJoinRow {
                id: 1,
                role: "Reporter".to_string(),
                user_id: 7,
                user_name: "reporter".to_string(),
                email: Some("reporter@example.com".to_string()),
            },
            MemberJoinRow {
                id: 2,
                role: "Owner".to_string(),
                user_id: 8,
                user_name: "legacy-owner".to_string(),
                email: None,
            },
        ];
        let members = member_bodies(rows, 8);
        assert_eq!(members[0].role, "Viewer");
        assert_eq!(members[1].role, "Owner");
    }

    #[tokio::test]
    async fn missing_workspace_kind_is_not_found() {
        let mysql = KindQueryCapture::default();
        let error = members_list(&mysql, 353932, 157).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Workspace not found"));
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.contains("FROM kinds"));
        assert!(queries[0].sql.contains("CollaborationWorkspace"));
    }

    #[test]
    fn response_serializes_schema_order_with_nullable_email() {
        let response = WorkspaceMemberListResponse {
            items: vec![WorkspaceMemberBody {
                id: 12492,
                user_id: 86,
                user_name: "hongyu9".to_string(),
                email: None,
                role: "Owner".to_string(),
            }],
        };
        let rendered = serde_json::to_value(&response).unwrap();
        let item = &rendered["items"][0];
        assert_eq!(
            item.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["id", "user_id", "user_name", "email", "role"]
        );
        assert_eq!(item["id"], 12492);
        assert_eq!(item["user_id"], 86);
        assert!(item["email"].is_null());
    }
}
