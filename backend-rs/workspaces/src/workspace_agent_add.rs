// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/workspaces/{workspace_id}/agents` — authorize an Agent Team
//! for use in a collaboration Workspace
//! (`app.api.endpoints.workspaces.add_workspace_agent` ->
//! `WorkspaceAgentService.add_agent`, router prefix `/v1/workspaces` under the
//! app prefix `/api`).
//!
//! Source pipeline:
//!
//! 1. `require_workspace_role(db, workspace_id, user_id, Developer)`: the
//!    active `CollaborationWorkspace` kind and the caller's effective role;
//!    the Workspace owner short-circuits the membership read;
//! 2. `team_share_service.get_resource(db, team_id, user_id)`: the active Team
//!    row, then the owner short-circuit or the Reporter permission check. A
//!    missing or unreadable Team is `404 "Agent Team not found"`;
//! 3. `resource_grant(..., 'Team', team_id)`: the approved Workspace grant; an
//!    existing `Owner`/`Maintainer`/`Developer` grant is
//!    `409 "Agent is already available in this Workspace"`;
//! 4. for a Team with a non-zero owner, `_ensure_can_manage_members` re-reads
//!    the Team and requires the owner or a Maintainer capability
//!    (`403 "No permission to add members"` otherwise);
//! 5. `ensure_resource_grant`: the exact `on duplicate key update` insert and
//!    the unfiltered `FOR UPDATE` grant read run in one transaction (the pool
//!    fetch guard rejects locking reads outside a transaction);
//! 6. the post-commit render follows the source's expired ORM rows:
//!    `db.refresh(grant)` (the unlabeled 17-column projection), the Team
//!    reload by primary key, the owner `users` row, Device grants, readiness,
//!    and `can_edit_team`.
//!
//! The response is `WorkspaceAgentResponse` with the schema field order, 201.

use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use wegent_resource_readiness::{OwnedKindRow, ReadinessContext, ResourceReadinessState};

use crate::TeamAccess;
use crate::WorkspaceState;
use crate::auth::{SessionUser, UserRow};
use crate::http_compat::FastApiError;
use crate::workspace_agents::{Agent, Grant, agent_item, environment_ids, owner_identity};
use crate::workspace_members::{
    KIND_COLUMNS, RESOURCE_MEMBER_COLUMNS, internal_error, require_workspace_role,
};
use crate::workspace_request_body::{integer, require_object};

/// `RESOURCE_USE_ROLES` (`app.services.collaboration_permissions`): grant
/// roles that already make the Agent available to the Workspace.
const RESOURCE_USE_ROLES: [&str; 3] = ["Owner", "Maintainer", "Developer"];

/// The labeled `users_<column>` projection SQLAlchemy renders for
/// `db.get(User, id)`; the recorded owner read has no `LIMIT`.
const USER_COLUMNS: &str = "users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at";

/// The unlabeled 17-column `resource_members` projection SQLAlchemy renders
/// for `db.refresh(grant)`.
const REFRESHED_GRANT_COLUMNS: &str = "resource_members.id, resource_members.resource_type, \
     resource_members.resource_id, resource_members.entity_type, \
     resource_members.entity_id, resource_members.entity_display_name, \
     resource_members.user_id, resource_members.`role`, resource_members.status, \
     resource_members.invited_by_user_id, resource_members.share_link_id, \
     resource_members.reviewed_by_user_id, resource_members.reviewed_at, \
     resource_members.copied_resource_id, resource_members.requested_at, \
     resource_members.created_at, resource_members.updated_at";

/// `WorkspaceAgentCreate.team_id: int = Field(ge=1)`, rendered as the
/// application's request-validation envelope.
fn parse(body: &Value) -> Result<i64, FastApiError> {
    let object = require_object(body)?;
    let Some(input) = object.get("team_id") else {
        return Err(FastApiError::request_validation(json!([{
            "type": "missing",
            "loc": ["body", "team_id"],
            "msg": "Field required",
            "input": body,
        }])));
    };
    match integer(input) {
        Some(value) if value >= 1 => Ok(value),
        Some(_) => Err(FastApiError::request_validation(json!([{
            "type": "greater_than_equal",
            "loc": ["body", "team_id"],
            "msg": "Input should be greater than or equal to 1",
            "input": input,
            "ctx": {"ge": 1},
        }]))),
        None => {
            let (kind, message) = if input.is_string() {
                (
                    "int_parsing",
                    "Input should be a valid integer, unable to parse string as an integer",
                )
            } else if input.is_number() {
                (
                    "int_from_float",
                    "Input should be a valid integer, got a number with a fractional part",
                )
            } else {
                ("int_type", "Input should be a valid integer")
            };
            Err(FastApiError::request_validation(json!([{
                "type": kind,
                "loc": ["body", "team_id"],
                "msg": message,
                "input": input,
            }])))
        }
    }
}

/// `get_resource`'s active Team read.
fn active_team_sql(team_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {team_id} AND kinds.kind = 'Team' AND kinds.is_active IS true \n LIMIT 1"
    )
}

/// `resource_grant(..., 'Team', team_id)`: the approved Workspace grant.
fn existing_grant_sql(workspace_id: i64, team_id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {team_id} AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace_id}' AND resource_members.status = 'approved' \n LIMIT 1"
    )
}

/// `ensure_resource_grant`'s `mysql_insert(...).on_duplicate_key_update(...)`
/// statement, byte-for-byte as SQLAlchemy renders it.
fn insert_grant_sql(workspace_id: i64, team_id: i64, user_id: i64) -> String {
    format!(
        "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('Team', {team_id}, 'workspace', '{workspace_id}', '', 0, 'Developer', 'approved', {user_id}, 0, 0, '1970-01-01 00:00:00', 0, now(), now(), now()) AS new ON DUPLICATE KEY UPDATE `role` = 'Developer', status = 'approved', invited_by_user_id = {user_id}, updated_at = now()"
    )
}

/// The locking read `ensure_resource_grant` performs after the insert: no
/// status filter and no `LIMIT`.
fn lock_grant_sql(workspace_id: i64, team_id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {team_id} AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace_id}' FOR UPDATE"
    )
}

/// `db.refresh(grant)` by primary key.
fn refresh_grant_sql(grant_id: i64) -> String {
    format!(
        "SELECT {REFRESHED_GRANT_COLUMNS} \nFROM resource_members \nWHERE resource_members.id = {grant_id}"
    )
}

/// The expired Team row's primary-key reload (`owner_identity` reads
/// `team.json` after the commit).
fn reload_team_sql(team_id: i64) -> String {
    format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {team_id}")
}

/// `db.get(User, resource.user_id)` for the user owner.
fn owner_user_sql(user_id: i64) -> String {
    format!("SELECT {USER_COLUMNS} \nFROM users \nWHERE users.id = {user_id}")
}

/// `db.get(Kind, int(workspace_owner_id))` for a Workspace-owned Agent.
fn owner_workspace_sql(workspace_id: i64) -> String {
    format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {workspace_id}")
}

/// The approved grant role the source checks against `RESOURCE_USE_ROLES`.
#[derive(FromMysqlRow)]
struct ExistingGrant {
    #[mysql(rename = "resource_members_role")]
    role: String,
}

/// The locking read's identity; every value is re-read after the commit.
#[derive(FromMysqlRow)]
struct LockedGrant {
    #[mysql(rename = "resource_members_id")]
    id: i64,
}

/// `db.refresh(grant)` result: the post-commit grant values the response
/// renders.
#[derive(FromMysqlRow)]
struct RefreshedGrant {
    entity_id: String,
    role: String,
    invited_by_user_id: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

#[derive(FromMysqlRow)]
struct OwnerUser {
    #[mysql(rename = "users_user_name")]
    user_name: String,
}

fn access_error(error: String) -> FastApiError {
    tracing::error!(%error, "workspace agent team access check failed");
    FastApiError::unhandled()
}

fn team_not_found() -> FastApiError {
    FastApiError::not_found("Agent Team not found")
}

/// `get_resource`'s owner short-circuit, then the Reporter check.
async fn ensure_can_read<A: TeamAccess + ?Sized>(
    access: &A,
    team: &OwnedKindRow,
    user_id: i64,
) -> Result<(), FastApiError> {
    if team.user_id == 0 || team.user_id == user_id {
        return Ok(());
    }
    let allowed = access
        .can_read_team(team.id, user_id)
        .await
        .map_err(access_error)?;
    if allowed {
        Ok(())
    } else {
        Err(team_not_found())
    }
}

/// `_ensure_can_manage_members`: the owner passes without a permission read;
/// another user needs `Maintainer`.
async fn ensure_can_manage<A: TeamAccess + ?Sized>(
    access: &A,
    team: &OwnedKindRow,
    user_id: i64,
) -> Result<(), FastApiError> {
    if team.user_id == 0 || team.user_id == user_id {
        return Ok(());
    }
    let allowed = access
        .can_manage_team(team.id, user_id)
        .await
        .map_err(access_error)?;
    if allowed {
        Ok(())
    } else {
        Err(FastApiError::forbidden("No permission to add members"))
    }
}

/// The 409 branch: an existing grant role that already grants use blocks the
/// write. Any other role is upgraded in place by the insert's duplicate key
/// update.
fn reject_existing_grant(existing: Option<&ExistingGrant>) -> Result<(), FastApiError> {
    if existing.is_some_and(|grant| RESOURCE_USE_ROLES.contains(&grant.role.as_str())) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Agent is already available in this Workspace",
        ));
    }
    Ok(())
}

async fn active_team<M: Mysql>(mysql: &M, team_id: i64) -> Result<OwnedKindRow, FastApiError> {
    mysql
        .fetch_optional(active_team_sql(team_id), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(team_not_found)
}

/// `ensure_resource_grant`: insert before locking on one connection, then
/// return the row id the transaction committed.
async fn write_grant<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    team_id: i64,
    user_id: i64,
) -> Result<i64, FastApiError> {
    mysql
        .with_transaction(async |transaction: &mut M::Transaction| {
            transaction
                .execute(insert_grant_sql(workspace_id, team_id, user_id), ())
                .await?;
            let locked: LockedGrant = transaction
                .fetch_one(lock_grant_sql(workspace_id, team_id), ())
                .await?;
            Ok(locked.id)
        })
        .await
        .map_err(internal_error)
}

/// `owner_values`: the Workspace name for a Workspace-owned Agent, or the
/// Team owner's `users.user_name`.
async fn resolve_owner_name<M: Mysql>(
    mysql: &M,
    owner_type: &'static str,
    owner_id: &str,
    team_user_id: i64,
) -> Result<String, FastApiError> {
    if owner_type == "user" {
        let owner: Option<OwnerUser> = mysql
            .fetch_optional(owner_user_sql(team_user_id), ())
            .await
            .map_err(internal_error)?;
        return Ok(owner.map(|owner| owner.user_name).unwrap_or_default());
    }
    let workspace_id: i64 = owner_id.parse().map_err(|_| FastApiError::unhandled())?;
    let workspace: Option<OwnedKindRow> = mysql
        .fetch_optional(owner_workspace_sql(workspace_id), ())
        .await
        .map_err(internal_error)?;
    Ok(workspace
        .map(|workspace| workspace.name)
        .unwrap_or_default())
}

/// `can_edit_team`: the default namespace is creator-only; other namespaces
/// use the group Developer role.
async fn can_edit_team<A: TeamAccess + ?Sized>(
    access: &A,
    team: &OwnedKindRow,
    user_id: i64,
) -> Result<bool, FastApiError> {
    if team.is_active == 0 || team.kind != "Team" {
        return Ok(false);
    }
    if team.namespace == "default" {
        return Ok(team.user_id == user_id);
    }
    access
        .can_edit_team(user_id, &team.namespace)
        .await
        .map_err(access_error)
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/agents")]
async fn add_workspace_agent(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] current_user: SessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let team_id = parse(&body)?;
    let agent = add_agent(
        &state.mysql,
        state.team_access.as_ref(),
        state.readiness.as_ref(),
        workspace_id,
        &current_user.0,
        team_id,
    )
    .await?;
    let bytes = serde_json::to_vec(&agent).map_err(|_| FastApiError::unhandled())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, bytes).content_type("application/json"))
}

#[allow(clippy::too_many_arguments)]
async fn add_agent<M: Mysql, A: TeamAccess + ?Sized>(
    mysql: &M,
    access: &A,
    readiness: &ResourceReadinessState,
    workspace_id: i64,
    user: &UserRow,
    team_id: i64,
) -> Result<Agent, FastApiError> {
    let user_id = i64::from(user.id);
    require_workspace_role(mysql, workspace_id, user.id, "Developer").await?;
    let team = active_team(mysql, team_id).await?;
    ensure_can_read(access, &team, user_id).await?;
    let existing: Option<ExistingGrant> = mysql
        .fetch_optional(existing_grant_sql(workspace_id, team_id), ())
        .await
        .map_err(internal_error)?;
    reject_existing_grant(existing.as_ref())?;
    if team.user_id != 0 {
        // `_ensure_can_manage_members` re-reads the resource independently of
        // the visibility check, even when the caller owns it.
        let managed = mysql
            .fetch_optional(active_team_sql(team_id), ())
            .await
            .map_err(internal_error)?
            .ok_or_else(|| FastApiError::not_found("Resource not found"))?;
        ensure_can_manage(access, &managed, user_id).await?;
    }
    let grant_id = write_grant(mysql, workspace_id, team_id, user_id).await?;
    let refreshed: RefreshedGrant = mysql
        .fetch_optional(refresh_grant_sql(grant_id), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(FastApiError::unhandled)?;
    // ORM expiry after the commit reloads the Team by primary key.
    let team: OwnedKindRow = mysql
        .fetch_optional(reload_team_sql(team_id), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(FastApiError::unhandled)?;
    let grant = Grant {
        workspace_id: refreshed.entity_id,
        role: refreshed.role,
        added_by: refreshed.invited_by_user_id,
        created_at: refreshed.created_at,
        updated_at: refreshed.updated_at,
    };
    let (owner_type, owner_id) = owner_identity(&grant, &team);
    let owner_name = resolve_owner_name(mysql, owner_type, &owner_id, team.user_id).await?;
    let environments = environment_ids(mysql, workspace_id).await?;
    let status = ReadinessContext::single_agent_status(readiness, &team, user).await?;
    let editable = can_edit_team(access, &team, user_id).await?;
    Ok(agent_item(
        &grant,
        &team,
        owner_type,
        owner_id,
        owner_name,
        status,
        environments,
        editable,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn team(user_id: i64, namespace: &str) -> OwnedKindRow {
        OwnedKindRow {
            id: 2783123,
            user_id,
            kind: "Team".to_string(),
            name: "agent-mxslzzzw-4lxaur".to_string(),
            namespace: namespace.to_string(),
            json: brz_mysql::Json(serde_json::json!({
                "metadata": {"displayName": "明星商业助手"},
                "spec": {}
            })),
            is_active: 1,
            created_at: Default::default(),
            updated_at: Default::default(),
        }
    }

    fn grant(role: &str) -> Grant {
        Grant {
            workspace_id: "2769032".to_string(),
            role: role.to_string(),
            added_by: 2665,
            created_at: Default::default(),
            updated_at: Default::default(),
        }
    }

    #[derive(Default)]
    struct StubAccess {
        reads: AtomicUsize,
        manages: AtomicUsize,
        edits: AtomicUsize,
        allow: bool,
    }

    #[async_trait::async_trait]
    impl TeamAccess for StubAccess {
        async fn can_read_team(&self, _: i64, _: i64) -> Result<bool, String> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(self.allow)
        }

        async fn can_manage_team(&self, _: i64, _: i64) -> Result<bool, String> {
            self.manages.fetch_add(1, Ordering::SeqCst);
            Ok(self.allow)
        }

        async fn can_edit_team(&self, _: i64, _: &str) -> Result<bool, String> {
            self.edits.fetch_add(1, Ordering::SeqCst);
            Ok(self.allow)
        }
    }

    #[test]
    fn post_route_is_registered_once() {
        let routes = crate::registered_routes();
        assert_eq!(
            routes
                .iter()
                .filter(
                    |(path, methods)| *path == "/api/v1/workspaces/:workspace_id/agents"
                        && methods & (1 << 5) != 0
                )
                .count(),
            1
        );
        // The existing GET catalog keeps its own registration.
        assert_eq!(
            routes
                .iter()
                .filter(
                    |(path, methods)| *path == "/api/v1/workspaces/:workspace_id/agents"
                        && methods & (1 << 1) != 0
                )
                .count(),
            1
        );
    }

    #[test]
    fn body_validation_matches_the_pydantic_schema() {
        assert_eq!(parse(&json!({"team_id": 2783123})).unwrap(), 2783123);
        assert_eq!(parse(&json!({"team_id": "2783123"})).unwrap(), 2783123);
        assert_eq!(parse(&json!({"team_id": 2783123.0})).unwrap(), 2783123);
        assert_eq!(
            parse(&json!({"team_id": 2783123, "ignored": true})).unwrap(),
            2783123
        );

        let error = parse(&json!({})).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let detail = &error.body_json()["errors"][0];
        assert_eq!(detail["type"], "missing");
        assert_eq!(detail["loc"], json!(["body", "team_id"]));
        assert_eq!(detail["msg"], "Field required");

        let error = parse(&Value::Null).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["loc"], json!(["body"]));

        let error = parse(&json!([2783123])).unwrap_err();
        assert_eq!(
            error.body_json()["errors"][0]["type"],
            "model_attributes_type"
        );

        let error = parse(&json!({"team_id": 0})).unwrap_err();
        let detail = &error.body_json()["errors"][0];
        assert_eq!(detail["type"], "greater_than_equal");
        assert_eq!(detail["loc"], json!(["body", "team_id"]));
        assert_eq!(detail["ctx"]["ge"], 1);

        let error = parse(&json!({"team_id": "abc"})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "int_parsing");

        let error = parse(&json!({"team_id": 1.5})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "int_from_float");

        let error = parse(&json!({"team_id": null})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "int_type");
    }

    #[test]
    fn insert_matches_the_recorded_on_duplicate_statement() {
        let sql = insert_grant_sql(2769032, 2783123, 2665);
        assert_eq!(
            sql,
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('Team', 2783123, 'workspace', '2769032', '', 0, 'Developer', 'approved', 2665, 0, 0, '1970-01-01 00:00:00', 0, now(), now(), now()) AS new ON DUPLICATE KEY UPDATE `role` = 'Developer', status = 'approved', invited_by_user_id = 2665, updated_at = now()"
        );
    }

    #[test]
    fn locking_refresh_reload_and_owner_reads_match_the_recorded_shapes() {
        let lock = lock_grant_sql(2769032, 2783123);
        assert!(lock.contains("resource_members.entity_id = '2769032' FOR UPDATE"));
        assert!(!lock.contains("resource_members.status ="));
        assert!(!lock.contains("LIMIT"));

        let refresh = refresh_grant_sql(18455);
        assert!(
            refresh.starts_with("SELECT resource_members.id, resource_members.resource_type, ")
        );
        assert!(refresh.ends_with("WHERE resource_members.id = 18455"));
        assert!(!refresh.contains(" AS "));

        let reload = reload_team_sql(2783123);
        assert!(reload.starts_with("SELECT kinds.id AS kinds_id, "));
        assert!(reload.ends_with("WHERE kinds.id = 2783123"));
        assert!(!reload.contains("AND kinds.kind"));

        let owner = owner_user_sql(2665);
        assert!(owner.contains("users.id AS users_id"));
        assert!(owner.ends_with("WHERE users.id = 2665"));
        assert!(!owner.contains("LIMIT"));

        let existing = existing_grant_sql(2769032, 2783123);
        assert!(existing.contains("resource_members.status = 'approved' \n LIMIT 1"));

        let active = active_team_sql(2783123);
        assert!(active.contains("kinds.kind = 'Team' AND kinds.is_active IS true \n LIMIT 1"));
    }

    #[test]
    fn existing_usable_grant_is_a_conflict_but_other_roles_are_upgraded() {
        for role in RESOURCE_USE_ROLES {
            let error = reject_existing_grant(Some(&ExistingGrant {
                role: role.to_string(),
            }))
            .unwrap_err();
            assert_eq!(error.status(), StatusCode::CONFLICT);
            assert_eq!(
                error.detail_message(),
                Some("Agent is already available in this Workspace")
            );
        }
        assert!(reject_existing_grant(None).is_ok());
        assert!(
            reject_existing_grant(Some(&ExistingGrant {
                role: "Viewer".to_string()
            }))
            .is_ok()
        );
    }

    #[tokio::test]
    async fn owner_short_circuits_read_and_manage_checks() {
        let stub = StubAccess::default();
        let owned = team(2665, "default");
        ensure_can_read(&stub, &owned, 2665).await.unwrap();
        ensure_can_manage(&stub, &owned, 2665).await.unwrap();
        // A Team with a zero owner is public to every caller.
        let public = team(0, "default");
        ensure_can_read(&stub, &public, 2665).await.unwrap();
        ensure_can_manage(&stub, &public, 2665).await.unwrap();
        assert_eq!(stub.reads.load(Ordering::SeqCst), 0);
        assert_eq!(stub.manages.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn another_users_team_needs_the_access_port() {
        let stub = StubAccess::default();
        let owned = team(99, "default");
        let error = ensure_can_read(&stub, &owned, 2665).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Agent Team not found"));
        let error = ensure_can_manage(&stub, &owned, 2665).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::FORBIDDEN);
        assert_eq!(error.detail_message(), Some("No permission to add members"));
        assert_eq!(stub.reads.load(Ordering::SeqCst), 1);
        assert_eq!(stub.manages.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn owner_identity_uses_user_owner_and_explicit_workspace_owner() {
        let member = team(2665, "default");
        assert_eq!(
            owner_identity(&grant("Developer"), &member),
            ("user", "2665".into())
        );
        assert_eq!(
            owner_identity(&grant("Owner"), &member),
            ("workspace", "2769032".into())
        );
        let mut explicit = team(2665, "default");
        explicit.json.0["spec"] = serde_json::json!({"workspaceOwnerId": 88});
        assert_eq!(
            owner_identity(&grant("Developer"), &explicit),
            ("workspace", "88".into())
        );
    }

    #[test]
    fn response_serializes_schema_order_with_empty_environments() {
        let member = team(2665, "default");
        let item = agent_item(
            &grant("Developer"),
            &member,
            "user",
            "2665".to_string(),
            "jinhong6".to_string(),
            "available".to_string(),
            Vec::new(),
            true,
        );
        let rendered = serde_json::to_value(&item).unwrap();
        assert_eq!(
            rendered.as_object().unwrap().keys().collect::<Vec<_>>(),
            [
                "id",
                "workspace_id",
                "team_id",
                "name",
                "namespace",
                "owner_type",
                "owner_id",
                "owner_name",
                "status",
                "execution_environment_ids",
                "owner_user_id",
                "added_by_user_id",
                "can_edit",
                "created_at",
                "updated_at",
            ]
        );
        assert_eq!(rendered["id"], "2783123");
        assert_eq!(rendered["workspace_id"], "2769032");
        assert_eq!(rendered["team_id"], 2783123);
        assert_eq!(rendered["name"], "明星商业助手");
        assert_eq!(rendered["owner_id"], "2665");
        assert_eq!(rendered["owner_user_id"], 2665);
        assert_eq!(rendered["added_by_user_id"], 2665);
        assert_eq!(rendered["execution_environment_ids"], serde_json::json!([]));
        assert_eq!(rendered["created_at"], "1970-01-01T00:00:00");
    }
}
