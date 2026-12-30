// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Workspace Agent catalog. The grant order also determines the order of
//! readiness checks and of the environment IDs attached to each agent.

use brz_collections::BrzHashSet;
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;
use serde::Serialize;
use wegent_access::{group_membership::has_permission, permissions::effective_roles_for_names};
use wegent_python_compat::py_str_set_order::{PyStrPairSetOrder, PyStrSetOrder};
use wegent_resource_readiness::{
    OwnedKindRow, ReadinessContext, ResourcesQuery, agent_display_name, parse_include_readiness,
};

use crate::WorkspaceState;
use crate::auth::{SessionUser, UserRow};
use crate::http_compat::FastApiError;
use crate::runner_catalog::VALID_WORKSPACE_MEMBER_ROLES;
use crate::workspace_members::{
    KIND_COLUMNS, RESOURCE_MEMBER_COLUMNS, workspace_kind_sql, workspace_not_found,
};
use crate::workspaces_execution_environments::datetime_value;

#[derive(Serialize)]
struct AgentList {
    items: Vec<Agent>,
}

#[derive(Serialize)]
pub(super) struct Agent {
    id: String,
    workspace_id: String,
    team_id: i64,
    name: String,
    namespace: String,
    owner_type: &'static str,
    owner_id: String,
    owner_name: String,
    status: String,
    execution_environment_ids: Vec<String>,
    owner_user_id: Option<i64>,
    added_by_user_id: i64,
    can_edit: bool,
    created_at: String,
    updated_at: String,
}

/// The grant fields the response renders, shared by the catalog listing and
/// the post-add handler's post-commit refresh.
pub(super) struct Grant {
    pub(super) workspace_id: String,
    pub(super) role: String,
    pub(super) added_by: i64,
    pub(super) created_at: NaiveDateTime,
    pub(super) updated_at: NaiveDateTime,
}

struct GrantedTeam(Grant, OwnedKindRow);

impl FromMysqlRow for GrantedTeam {
    fn from_mysql_row(row: MysqlRow) -> MysqlResult<Self> {
        let grant = Grant {
            workspace_id: row.get_required("resource_members_entity_id")?,
            role: row.get_required("resource_members_role")?,
            added_by: row.get_required("resource_members_invited_by_user_id")?,
            created_at: row.get_required("resource_members_created_at")?,
            updated_at: row.get_required("resource_members_updated_at")?,
        };
        Ok(Self(grant, OwnedKindRow::from_mysql_row(row)?))
    }
}

#[derive(FromMysqlRow)]
struct DeviceGrant {
    resource_members_resource_id: i64,
}

fn dependency_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "workspace agent catalog dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

pub async fn require_viewer<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
    user: &UserRow,
) -> Result<(), FastApiError> {
    let workspace: Option<OwnedKindRow> = mysql
        .fetch_optional(workspace_kind_sql(workspace_id), ())
        .await
        .map_err(dependency_error)?;
    let workspace = workspace
        .filter(|_| user.is_active != 0)
        .ok_or_else(workspace_not_found)?;
    if workspace.user_id == i64::from(user.id) {
        return Ok(());
    }
    let sql = format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{}' AND resource_members.status = 'approved' AND resource_members.`role` IN {VALID_WORKSPACE_MEMBER_ROLES} \n LIMIT 1",
        user.id
    );
    let membership: Option<MysqlRow> = mysql
        .fetch_optional(sql, ())
        .await
        .map_err(dependency_error)?;
    membership.map(|_| ()).ok_or_else(workspace_not_found)
}

fn teams_sql(id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS}, {KIND_COLUMNS} \nFROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id \nWHERE resource_members.resource_type = 'Team' AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{id}' AND resource_members.status = 'approved' AND kinds.kind = 'Team' AND kinds.is_active IS true ORDER BY resource_members.created_at, resource_members.id"
    )
}

fn environments_sql(id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Device' AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{id}' AND resource_members.status = 'approved' ORDER BY resource_members.created_at, resource_members.id"
    )
}

/// `workspace_resource_grants(db, workspace_id, Device)`: the approved Device
/// grant ids in grant order, reused by the catalog and post-add responses.
pub(super) async fn environment_ids<M: Mysql>(
    mysql: &M,
    workspace_id: i64,
) -> Result<Vec<String>, FastApiError> {
    let devices: Vec<DeviceGrant> = mysql
        .fetch_all(environments_sql(workspace_id), ())
        .await
        .map_err(dependency_error)?;
    Ok(devices
        .into_iter()
        .map(|grant| grant.resource_members_resource_id.to_string())
        .collect())
}

/// `agent_values`' response object, shared by the catalog listing and the
/// post-add handler so both render the same schema and field order.
#[allow(clippy::too_many_arguments)]
pub(super) fn agent_item(
    grant: &Grant,
    team: &OwnedKindRow,
    owner_type: &'static str,
    owner_id: String,
    owner_name: String,
    status: String,
    execution_environment_ids: Vec<String>,
    can_edit: bool,
) -> Agent {
    Agent {
        id: team.id.to_string(),
        workspace_id: grant.workspace_id.clone(),
        team_id: team.id,
        name: agent_display_name(team),
        namespace: team.namespace.clone(),
        owner_type,
        owner_id,
        owner_name,
        status,
        execution_environment_ids,
        owner_user_id: (owner_type == "user").then_some(team.user_id),
        added_by_user_id: grant.added_by,
        can_edit,
        created_at: datetime_value(grant.created_at),
        updated_at: datetime_value(grant.updated_at),
    }
}

pub(super) fn owner_identity(grant: &Grant, team: &OwnedKindRow) -> (&'static str, String) {
    let owner = &team.json.0["spec"]["workspaceOwnerId"];
    match owner {
        serde_json::Value::String(id) if !id.is_empty() => ("workspace", id.clone()),
        serde_json::Value::Number(id) if id.as_i64() != Some(0) => ("workspace", id.to_string()),
        _ if grant.role == "Owner" => ("workspace", grant.workspace_id.clone()),
        _ => ("user", team.user_id.to_string()),
    }
}

fn owner_query(
    kind: &str,
    identities: &[(String, String)],
) -> Result<Option<String>, FastApiError> {
    let ids = identities
        .iter()
        .filter(|(k, _)| k == kind)
        .map(|(_, id)| id.parse::<i64>())
        .collect::<Result<BrzHashSet<_>, _>>()
        .map_err(|_| FastApiError::unhandled())?;
    if ids.is_empty() {
        return Ok(None);
    }
    let ids = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let (table, name) = if kind == "user" {
        ("users", "user_name")
    } else {
        ("kinds", "name")
    };
    Ok(Some(format!(
        "SELECT {table}.id AS {table}_id, {table}.{name} AS {table}_{name} \nFROM {table} \nWHERE {table}.id IN ({ids})"
    )))
}

async fn owner_names<M: Mysql>(
    mysql: &M,
    owners: &[(&str, String)],
) -> Result<Vec<(&'static str, String, String)>, FastApiError> {
    let identities = PyStrPairSetOrder::from_values(owners.iter().cloned()).order();
    let mut names = Vec::new();
    for (kind, id, name) in [
        ("user", "users_id", "users_user_name"),
        ("workspace", "kinds_id", "kinds_name"),
    ] {
        if let Some(sql) = owner_query(kind, &identities)? {
            let rows: Vec<MysqlRow> = mysql.fetch_all(sql, ()).await.map_err(dependency_error)?;
            for row in rows {
                names.push((
                    kind,
                    row.get_required::<i64>(id)
                        .map_err(dependency_error)?
                        .to_string(),
                    row.get_required(name).map_err(dependency_error)?,
                ));
            }
        }
    }
    Ok(names)
}

#[brz_http_server::get("/api/v1/workspaces/:workspace_id/agents")]
async fn list_workspace_agents(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] current_user: SessionUser,
    query: Query<ResourcesQuery>,
) -> Result<AgentList, FastApiError> {
    let include_readiness = parse_include_readiness(query.include_readiness.as_deref())?;
    let user = &current_user.0;
    let mysql = &state.mysql;
    require_viewer(mysql, workspace_id, user).await?;
    let rows: Vec<GrantedTeam> = mysql
        .fetch_all(teams_sql(workspace_id), ())
        .await
        .map_err(dependency_error)?;
    if rows.is_empty() {
        return Ok(AgentList { items: Vec::new() });
    }
    let owners = rows
        .iter()
        .map(|GrantedTeam(g, t)| owner_identity(g, t))
        .collect::<Vec<_>>();
    let names = owner_names(mysql, &owners).await?;
    let (grants, teams): (Vec<_>, Vec<_>) =
        rows.into_iter().map(|GrantedTeam(g, t)| (g, t)).unzip();
    let namespaces = PyStrSetOrder::from_values(
        teams
            .iter()
            .map(|t| t.namespace.as_str())
            .filter(|n| *n != "default"),
    )
    .order();
    let resources = &state.readiness;
    let user_id = i64::from(user.id);
    let roles = effective_roles_for_names(
        mysql,
        &resources.entity_resolvers,
        resources.redis.as_ref(),
        user_id,
        &namespaces,
        true,
    )
    .await
    .map_err(dependency_error)?;
    let environments = environment_ids(mysql, workspace_id).await?;
    let mut readiness = if include_readiness {
        Some(ReadinessContext::build(resources, &teams, user_id).await?)
    } else {
        None
    };
    let mut items = Vec::with_capacity(teams.len());
    for ((grant, team), (owner_type, owner_id)) in grants.into_iter().zip(teams).zip(owners) {
        let status = match &mut readiness {
            Some(ctx) => ctx.agent_status(&team, user).await?,
            None => "unchecked".to_owned(),
        };
        let can_edit = if team.namespace == "default" {
            team.user_id == user_id
        } else {
            roles
                .iter()
                .any(|(ns, role)| *ns == team.namespace && has_permission(role, "Developer"))
        };
        let owner_name = names
            .iter()
            .find(|(kind, id, _)| *kind == owner_type && *id == owner_id)
            .map(|(_, _, name)| name.clone())
            .unwrap_or_default();
        items.push(agent_item(
            &grant,
            &team,
            owner_type,
            owner_id,
            owner_name,
            status,
            environments.clone(),
            can_edit,
        ));
    }
    Ok(AgentList { items })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_agents_is_registered_and_query_is_validated() {
        assert!(crate::registered_routes().iter().any(|(path, methods)| {
            *path == "/api/v1/workspaces/:workspace_id/agents" && methods & (1 << 1) != 0
        }));
        assert!(parse_include_readiness(None).unwrap());
        assert!(!parse_include_readiness(Some("false")).unwrap());
        assert!(parse_include_readiness(Some("invalid")).is_err());
    }

    #[test]
    fn catalog_preserves_grant_order_and_filters_active_teams_only() {
        for sql in [teams_sql(71), environments_sql(71)] {
            assert!(sql.contains(
                "resource_members.entity_id = '71' AND resource_members.status = 'approved'"
            ));
            assert!(sql.ends_with("ORDER BY resource_members.created_at, resource_members.id"));
        }
        assert!(teams_sql(71).contains("kinds.kind = 'Team' AND kinds.is_active IS true"));
        assert!(!environments_sql(71).contains("JOIN"));
    }

    #[test]
    fn owner_queries_batch_by_kind_and_deduplicate_ids() {
        let identities = vec![
            ("user".to_owned(), "8".to_owned()),
            ("user".to_owned(), "1".to_owned()),
            ("user".to_owned(), "8".to_owned()),
            ("workspace".to_owned(), "90".to_owned()),
        ];
        assert!(
            owner_query("user", &identities)
                .unwrap()
                .unwrap()
                .ends_with("WHERE users.id IN (8, 1)")
        );
        assert!(
            owner_query("workspace", &identities)
                .unwrap()
                .unwrap()
                .ends_with("WHERE kinds.id IN (90)")
        );
        assert!(owner_query("workspace", &[]).unwrap().is_none());
    }

    #[test]
    fn explicit_workspace_owner_precedes_grant_role_and_team_user() {
        let mut grant = Grant {
            workspace_id: "90".into(),
            role: "Developer".into(),
            added_by: 1,
            created_at: Default::default(),
            updated_at: Default::default(),
        };
        let mut team = OwnedKindRow {
            id: 42,
            user_id: 7,
            kind: "Team".into(),
            name: "internal".into(),
            namespace: "default".into(),
            json: brz_mysql::Json(serde_json::json!({"metadata":{"displayName":"Friendly"}})),
            is_active: 1,
            created_at: Default::default(),
            updated_at: Default::default(),
        };
        assert_eq!(agent_display_name(&team), "Friendly");
        assert_eq!(owner_identity(&grant, &team), ("user", "7".into()));
        grant.role = "Owner".into();
        assert_eq!(owner_identity(&grant, &team), ("workspace", "90".into()));
        team.json.0["spec"] = serde_json::json!({"workspaceOwnerId":81});
        assert_eq!(owner_identity(&grant, &team), ("workspace", "81".into()));
    }
}
