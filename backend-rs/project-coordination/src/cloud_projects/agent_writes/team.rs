// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Team binding authorization and member execution readiness.
use super::*;
use crate::loop_item_executions::runner_eligibility::resolve_shell;
use members::MEMBERSHIP_COLUMNS;
use std::collections::HashSet;
use wegent_capabilities::kind_store::KindStore;
use wegent_execution_preparation::{
    model_config::extract_model_config, resolution::resolve_model_name,
};

pub(super) fn approved(grant: &members::MembershipRow) -> bool {
    grant.status == "approved"
        && matches!(grant.role.as_str(), "Owner" | "Maintainer" | "Developer")
}
pub(super) async fn get(mysql: &impl Mysql, id: i64) -> Result<Option<KindRow>, FastApiError> {
    mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {id}"),
            (),
        )
        .await
        .map_err(internal_error)
}

pub(super) async fn get_supported(
    mysql: &impl Mysql,
    id: i64,
) -> Result<Option<KindRow>, FastApiError> {
    mysql
        .fetch_optional(
            crate::project_authority::collaboration_team_statement(),
            (id,),
        )
        .await
        .map_err(internal_error)
}

pub(super) async fn share(
    mysql: &impl Mysql,
    user: i32,
    project_id: i64,
    workspace: i64,
    team_id: i64,
    project_only: bool,
) -> Result<(), WriteError> {
    let (target, target_id) = if project_only {
        ("project", project_id)
    } else {
        ("workspace", workspace)
    };
    let lookup = format!(
        "SELECT {MEMBERSHIP_COLUMNS} FROM resource_members \
        WHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {team_id} \
        AND resource_members.entity_type = '{target}' AND resource_members.entity_id = '{target_id}'"
    );
    if mysql
        .fetch_optional::<_, _, members::MembershipRow>(
            format!("{lookup} AND resource_members.status = 'approved' LIMIT 1"),
            (),
        )
        .await
        .map_err(write_mysql_error)?
        .as_ref()
        .is_some_and(approved)
    {
        return Ok(());
    }
    if !project_only {
        let workspace_kind = active_kind(mysql, workspace, "CollaborationWorkspace")
            .await?
            .ok_or_else(|| FastApiError::not_found("Workspace not found"))?;
        if workspace_kind.user_id != i64::from(user)
            && !members::approved_membership(mysql, "Workspace", workspace, user)
                .await
                .map_err(write_mysql_error)?
                .as_ref()
                .is_some_and(approved)
        {
            return Err(FastApiError::forbidden("Insufficient permission").into());
        }
    }
    let unavailable = || unprocessable("Agent is not available to this user");
    let team = active_kind(mysql, team_id, "Team")
        .await?
        .ok_or_else(unavailable)?;
    // Membership management checks the resource independently of visibility.
    if team.user_id != 0 && team.user_id != i64::from(user) {
        let permission = members::approved_membership(mysql, "Team", team_id, user)
            .await
            .map_err(write_mysql_error)?;
        if !permission.is_some_and(|m| has_permission(&m.role, "Maintainer")) {
            return Err(FastApiError::forbidden("No permission to add members").into());
        }
    }
    mysql
        .execute(
            format!(
                "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
        entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
        reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, \
        updated_at) VALUES ('Team', {team_id}, '{target}', '{target_id}', '', 0, \
        'Developer', 'approved', {user}, 0, 0, '1970-01-01 00:00:00', 0, now(), now(), \
        now()) AS new ON DUPLICATE KEY UPDATE `role`='Developer', status='approved', \
        invited_by_user_id={user}, updated_at=now()"
            ),
            (),
        )
        .await
        .map_err(write_mysql_error)?;
    let locked: members::MembershipRow = mysql
        .fetch_one(format!("{lookup} FOR UPDATE"), ())
        .await
        .map_err(write_mysql_error)?;
    if !approved(&locked) {
        return Err(revoked().into());
    }
    Ok(())
}

async fn active_kind(
    mysql: &impl Mysql,
    id: i64,
    kind: &str,
) -> Result<Option<KindRow>, WriteError> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.kind = {} \
         AND kinds.is_active IS true LIMIT 1",
                quote(kind)
            ),
            (),
        )
        .await
        .map_err(write_mysql_error)
}

pub(super) async fn binding(
    mysql: &impl Mysql,
    project_id: i64,
    workspace_id: Option<i64>,
    team: KindRow,
    project_only: bool,
) -> Result<KindRow, FastApiError> {
    let id = team.id;
    let wk = workspace_id.ok_or_else(|| FastApiError::not_found("Project not found"))?;

    members::workspace_kind(mysql, Some(wk))
        .await
        .map_err(internal_error)?
        .filter(|w| w.kind == "CollaborationWorkspace" && w.is_active)
        .ok_or_else(|| FastApiError::not_found("Project not found"))?;
    let grant = if project_only {
        permissions::project_team_grant(mysql, id, &project_id.to_string()).await
    } else {
        permissions::team_grant(mysql, id, wk).await
    }
    .map_err(internal_error)?;
    if let Some(grant) = grant {
        if !approved(&grant) {
            return Err(revoked());
        }
    } else if project_only {
        return Err(revoked());
    } else {
        let bindings = permissions::team_bound_agents(mysql, &project_id.to_string(), id)
            .await
            .map_err(internal_error)?;
        if !bindings.iter().any(|agent| {
            !agent.bot_config().has_authorization_version()
                && (team.user_id == 0
                    || agent.created_by_user_id.map(i64::from) == Some(team.user_id))
        }) {
            return Err(revoked());
        }
    }
    Ok(team)
}

fn invalid(message: impl std::fmt::Display) -> FastApiError {
    unprocessable(format!("Wegent Team is not runnable: {message}"))
}
fn reference(value: &Value) -> Option<(&str, &str)> {
    Some((
        value["namespace"].as_str().unwrap_or("default"),
        value["name"].as_str().filter(|v| !v.is_empty())?,
    ))
}

pub(super) async fn authorize_binding(
    mysql: &impl Mysql,
    user: i32,
    project_id: i64,
    workspace_id: Option<i64>,
    meta: &Value,
    input: &Input,
) -> Result<KindRow, WriteError> {
    let id = meta["wegent_team_id"].as_i64();
    let project_only = meta["authorization_version"] == 3;
    if input.share_with_workspace || input.share_with_project {
        share(
            mysql,
            user,
            project_id,
            workspace_id.ok_or_else(cloud_project_not_found)?,
            id.ok_or_else(revoked)?,
            project_only,
        )
        .await?;
    }
    // Recheck authorization under execution scope after any grant mutations.
    let team = get_supported(mysql, id.ok_or_else(revoked)?)
        .await?
        .ok_or_else(revoked)?;
    binding(mysql, project_id, workspace_id, team, project_only)
        .await
        .map_err(WriteError::from)
}

pub(super) async fn authorize(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    grantor: i32,
    meta: &Value,
    input: &Input,
    offered_model: Option<i64>,
) -> Result<(), WriteError> {
    let team = authorize_binding(
        mysql,
        grantor,
        scope.project_id,
        scope.workspace_id,
        meta,
        input,
    )
    .await?;
    let members = team.json.0["spec"]["members"]
        .as_array()
        .ok_or_else(|| invalid(format!("Team '{}' configuration is invalid", team.name)))?;
    if members.is_empty() {
        return Err(invalid(format!("Team '{}' has no members", team.name)).into());
    }
    let store = KindStore {
        mysql,
        redis: scope.state.redis.as_ref(),
    };
    let offered = match offered_model {
        Some(id) => Some(
            get(mysql, id)
                .await?
                .filter(|row| row.kind == "Model")
                .ok_or_else(revoked)?,
        ),
        None => None,
    };
    let mut checked = HashSet::new();
    for member in members {
        let (namespace, name) = reference(&member["botRef"])
            .ok_or_else(|| invalid(format!("Team '{}' configuration is invalid", team.name)))?;
        if !checked.insert((namespace, name)) {
            continue;
        }
        let label = format!("{namespace}/{name}");
        let bot = store
            .get_by_name_and_namespace(team.user_id, "Bot", namespace, name)
            .await
            .map_err(|_| FastApiError::internal())?
            .ok_or_else(|| invalid(format!("Team member Bot '{label}' is unavailable")))?;
        let spec = &bot.json.0["spec"];
        let bad_bot = || invalid(format!("Bot '{label}' configuration is invalid"));
        let (gn, ghost) = reference(&spec["ghostRef"]).ok_or_else(bad_bot)?;
        let (sn, shell) = reference(&spec["shellRef"]).ok_or_else(bad_bot)?;
        let ghost_row = store
            .get_by_name_and_namespace(team.user_id, "Ghost", gn, ghost)
            .await
            .map_err(|_| FastApiError::internal())?
            .ok_or_else(|| invalid(format!("Bot '{label}' Ghost '{gn}/{ghost}' is unavailable")))?;
        if !ghost_row.json.0["spec"].is_object() {
            return Err(invalid(format!(
                "Bot '{label}' Ghost '{gn}/{ghost}' configuration is invalid"
            ))
            .into());
        }
        let shell_row = resolve_shell(mysql, team.user_id, sn, shell)
            .await
            .map_err(write_mysql_error)?
            .ok_or_else(|| invalid(format!("Bot '{label}' Shell '{sn}/{shell}' is unavailable")))?;
        if !shell_row["spec"].is_object() {
            return Err(invalid(format!(
                "Bot '{label}' Shell '{sn}/{shell}' configuration is invalid"
            ))
            .into());
        }
        if input.changes_policy() {
            if members.len() != 1 || team.json.0["spec"]["collaborationModel"] != "solo" {
                return Err(invalid("Runner policies require a single native executor").into());
            }
            let runtime = match shell_row["spec"]["shellType"].as_str() {
                Some("Codex") => "codex",
                Some("ClaudeCode") => "claude_code",
                Some("ACP") => "acp",
                _ => return Err(invalid("Runner policies require a native executor").into()),
            };
            binding::validate_policies(mysql, scope, meta, &json!(runtime)).await?;
        }
        if spec["execution_policy"].is_null() && meta["execution_policy"].is_null() {
            let unavailable =
                |message: String| invalid(format!("Bot '{label}' model is unavailable: {message}"));
            let model = resolve_model_name(spec, false, None)
                .ok_or_else(|| unavailable(format!("Bot {name} has no model configured")))?;
            let row = if let Some(offered) = offered.as_ref().filter(|row| row.name == model) {
                offered.clone()
            } else {
                models::resolve(mysql, scope, &model)
                    .await
                    .map_err(write_mysql_error)?
                    .ok_or_else(|| unavailable(format!("Model {model} not found")))?
            };
            extract_model_config(&row.json.0["spec"]).map_err(|e| unavailable(e.to_string()))?;
        }
    }
    Ok(())
}
