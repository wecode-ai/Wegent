// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `DELETE /api/v1/workspaces/{workspace_id}/agents/{team_id}` — remove an
//! Agent Team grant from a collaboration Workspace
//! (`app.api.endpoints.workspaces.remove_workspace_agent` ->
//! `workspace_service.remove_agent`).
//!
//! Source pipeline:
//!
//! 1. `get_current_user_jwt_apikey_tasktoken` — the labeled `users` by-name
//!    lookup;
//! 2. `require_workspace_role(..., Developer)` — the active
//!    `CollaborationWorkspace` `kinds` row; the creator is `Owner` without a
//!    membership read, everyone else resolves their approved
//!    `Workspace`/`user` row. A missing kind or membership is
//!    `404 "Workspace not found"` and a role below `Developer` is
//!    `403 "Insufficient permission"`;
//! 3. `_get_agent_grant` — the approved `Team` grant joined with its `kinds`
//!    row, else `404 "Workspace Agent not found"`;
//! 4. the inviter or a Workspace `Owner`/`Maintainer` may remove the grant;
//! 5. stale project chat-agent bindings gain `authorization_version: 2`;
//! 6. the grant is deleted and the Workspace's projects re-read before the
//!    single commit.
//!
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow, MysqlTransaction};
use wegent_access::roles::role_level;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;
use wegent_python_compat::py_json::python_dumps;
use wegent_resource_readiness::OwnedKindRow;

use crate::WorkspaceState;
use crate::http_compat::FastApiError;
use crate::runner_catalog::VALID_WORKSPACE_MEMBER_ROLES;
use crate::workspace_members::{
    KIND_COLUMNS, RESOURCE_MEMBER_COLUMNS, workspace_kind_sql, workspace_not_found,
};
use wegent_identity::flexible_auth::FlexibleUser;

/// `BaseRole.Developer`'s `ROLE_HIERARCHY` level.
const DEVELOPER_LEVEL: u8 = 2;

/// `_get_agent_grant`'s joined projection of the grant and its Team `kinds`
/// row.
fn agent_grant_sql(workspace_id: i64, team_id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS}, {KIND_COLUMNS} \nFROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id \nWHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {team_id} AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace_id}' AND resource_members.status = 'approved' AND kinds.kind = 'Team' AND kinds.is_active IS true \n LIMIT 1"
    )
}

/// `collaboration_permission_service._membership("Workspace", ...)`.
fn membership_sql(workspace_id: i64, user_id: i32) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{user_id}' AND resource_members.status = 'approved' AND resource_members.`role` IN {VALID_WORKSPACE_MEMBER_ROLES} \n LIMIT 1"
    )
}

/// `db.query(ProjectChatAgent).filter(ProjectChatAgent.cloud_project_id.in_(
/// db.query(CloudProject.id).filter(CloudProject.workspace_id == ...)))`: the
/// `cloud_agent` rows of every project bound to the Workspace.
fn project_chat_agents_sql(workspace_id: i64) -> String {
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.cloud_project_id IN (SELECT loop_items.id \nFROM loop_items \nWHERE (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END AS anon_1 \nFROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved') = {workspace_id} AND loop_items.resource_type IN ('project')) AND loop_items.resource_type IN ('chat_agent')"
    )
}

/// `project_ids_for_workspace`.
fn project_ids_sql(workspace_id: i64) -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END AS anon_1 \nFROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved') = {workspace_id} AND loop_items.resource_type IN ('project')"
    )
}

fn dependency_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "workspace agent removal dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn agent_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Workspace Agent not found")
}

fn insufficient_permission() -> FastApiError {
    FastApiError::forbidden("Insufficient permission")
}

/// `require_workspace_role(..., Developer)`: the Workspace creator is `Owner`
/// without a membership read; every other caller resolves the approved
/// `Workspace`/`user` row.
async fn require_developer<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user_id: i32,
) -> Result<String, FastApiError> {
    let workspace: Option<OwnedKindRow> = mysql
        .fetch_optional(workspace_kind_sql(workspace_id), ())
        .await
        .map_err(dependency_error)?;
    let workspace = workspace.ok_or_else(workspace_not_found)?;
    if workspace.user_id == i64::from(user_id) {
        return Ok("Owner".to_string());
    }
    let membership: Option<MysqlRow> = mysql
        .fetch_optional(membership_sql(workspace_id, user_id), ())
        .await
        .map_err(dependency_error)?;
    let Some(membership) = membership else {
        return Err(workspace_not_found());
    };
    let role: String = membership
        .get_required("resource_members_role")
        .map_err(dependency_error)?;
    let level = role_level(&role).ok_or_else(insufficient_permission)?;
    if level > DEVELOPER_LEVEL {
        return Err(insufficient_permission());
    }
    Ok(role)
}

/// The columns the removal flow reads from the joined grant row.
#[derive(FromMysqlRow)]
struct AgentGrant {
    #[mysql(rename = "resource_members_id")]
    id: i64,
    #[mysql(rename = "resource_members_invited_by_user_id")]
    invited_by_user_id: Option<i64>,
}

#[derive(FromMysqlRow)]
struct ChatAgentBinding {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_metadata")]
    metadata: brz_mysql::Json<serde_json::Value>,
    #[mysql(rename = "loop_items_version")]
    version: i64,
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id/agents/:team_id")]
async fn remove_workspace_agent(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    team_id: i64,
    #[auth] current_user: FlexibleUser,
) -> Result<brz_http_server::Response, FastApiError> {
    let user_id = current_user.0.id;
    let role = require_developer(&state.mysql, workspace_id, user_id).await?;
    let grant: Option<AgentGrant> = state
        .mysql
        .fetch_optional(agent_grant_sql(workspace_id, team_id), ())
        .await
        .map_err(dependency_error)?;
    let grant = grant.ok_or_else(agent_not_found)?;
    let invited_by = grant.invited_by_user_id.unwrap_or_default();
    if invited_by != i64::from(user_id) && !matches!(role.as_str(), "Owner" | "Maintainer") {
        return Err(insufficient_permission());
    }
    let pending = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            detach_stale_bindings(tx, workspace_id, team_id).await?;
            tx.execute(
                format!(
                    "DELETE FROM resource_members WHERE resource_members.id = {}",
                    grant.id
                ),
                (),
            )
            .await
            .map_err(dependency_error)?;
            let rows: Vec<MysqlRow> = tx
                .fetch_all(project_ids_sql(workspace_id), ())
                .await
                .map_err(dependency_error)?;
            let projects = rows
                .into_iter()
                .map(|r| r.get_required::<String>("loop_items_id"))
                .collect::<Result<Vec<_>, _>>()
                .map_err(dependency_error)?;
            let pending = wegent_project_coordination::loop_item_executions::revoke_workspace_work(
                tx,
                &state.project,
                projects,
                user_id,
                None,
            )
            .await
            .map_err(dependency_error)?;
            Ok(Completion::Commit(pending))
        },
        FastApiError::internal,
    )
    .await?;
    pending
        .publish(&state.project)
        .await
        .map_err(dependency_error)?;
    Ok(brz_http_server::Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

fn has_authorization_version(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

#[test]
fn stale_versions_include_present_falsy_values() {
    use serde_json::json;
    for value in [
        json!(0),
        json!(null),
        json!(false),
        json!(""),
        json!([]),
        json!({}),
    ] {
        assert!(!has_authorization_version(&value));
    }
    assert!(has_authorization_version(&json!("0")));
    assert!(has_authorization_version(&json!(3)));
}

/// `for binding in ProjectChatAgent...`: a binding without an
/// `authorization_version` still targeting the removed Team is invalidated by
/// writing version `2` and bumping its row version.
async fn detach_stale_bindings(
    tx: &mut impl MysqlTransaction,
    workspace_id: i64,
    team_id: i64,
) -> Result<(), FastApiError> {
    let bindings: Vec<ChatAgentBinding> = tx
        .fetch_all(project_chat_agents_sql(workspace_id), ())
        .await
        .map_err(dependency_error)?;
    for binding in bindings {
        let brz_mysql::Json(metadata) = binding.metadata;
        let Some(object) = metadata.as_object() else {
            continue;
        };
        if object
            .get("wegent_team_id")
            .and_then(serde_json::Value::as_i64)
            != Some(team_id)
            || object
                .get("authorization_version")
                .is_some_and(has_authorization_version)
        {
            continue;
        }
        let mut updated = object.clone();
        updated.insert(
            "authorization_version".to_string(),
            serde_json::Value::Number(2.into()),
        );
        let next_version = binding.version + 1;
        let sql = format!(
            "UPDATE loop_items SET metadata={}, version={next_version}, updated_at=now() WHERE loop_items.id = {}",
            quote_sql_literal(&python_dumps(&serde_json::Value::Object(updated))),
            quote_sql_literal(&binding.id),
        );
        tx.execute(sql, ()).await.map_err(dependency_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_access::group_membership::has_permission;

    #[test]
    fn delete_agent_is_registered() {
        assert!(crate::registered_routes().iter().any(|(path, methods)| {
            *path == "/api/v1/workspaces/:workspace_id/agents/:team_id" && methods & (1 << 0) != 0
        }));
    }

    #[test]
    fn agent_grant_lookup_matches_the_recorded_join_and_filters() {
        let sql = agent_grant_sql(2769032, 2727151);
        assert!(sql.contains(
            "FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id"
        ));
        assert!(sql.contains("resource_members.resource_id = 2727151"));
        assert!(sql.contains("resource_members.entity_type = 'workspace'"));
        assert!(sql.contains("resource_members.entity_id = '2769032'"));
        assert!(sql.contains("kinds.kind = 'Team' AND kinds.is_active IS true"));
    }

    #[test]
    fn project_queries_match_the_recorded_subquery_shape() {
        let chat_agents = project_chat_agents_sql(2769032);
        assert!(chat_agents.contains("loop_items.resource_type IN ('chat_agent')"));
        assert!(chat_agents.contains("loop_items.resource_type IN ('project')"));
        assert!(chat_agents.contains("resource_members.resource_type = 'CloudProject'"));
        let projects = project_ids_sql(2769032);
        assert!(projects.starts_with("SELECT loop_items.id AS loop_items_id"));
        assert!(!projects.contains("chat_agent"));
    }

    #[test]
    fn developer_requires_the_workspace_role_level() {
        assert_eq!(role_level("Developer"), Some(DEVELOPER_LEVEL));
        assert!(has_permission("Owner", "Developer"));
        assert!(has_permission("Developer", "Developer"));
        assert!(!has_permission("Reporter", "Developer"));
    }
}
