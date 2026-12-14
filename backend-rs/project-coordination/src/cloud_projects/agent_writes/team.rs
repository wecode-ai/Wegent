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

async fn share(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    workspace: i64,
    team_id: i64,
) -> Result<(), FastApiError> {
    let lookup = format!(
        "SELECT {MEMBERSHIP_COLUMNS} FROM resource_members \
        WHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {team_id} \
        AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace}'"
    );
    if mysql
        .fetch_optional::<_, _, members::MembershipRow>(
            format!("{lookup} AND resource_members.status = 'approved' LIMIT 1"),
            (),
        )
        .await
        .map_err(internal_error)?
        .as_ref()
        .is_some_and(approved)
    {
        return Ok(());
    }
    let user = scope.user.id;
    let workspace_kind = active_kind(mysql, workspace, "CollaborationWorkspace")
        .await?
        .ok_or_else(|| FastApiError::not_found("Workspace not found"))?;
    if workspace_kind.user_id != i64::from(user)
        && !members::approved_membership(mysql, "Workspace", workspace, user)
            .await
            .map_err(internal_error)?
            .as_ref()
            .is_some_and(approved)
    {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let unavailable = || unprocessable("Agent is not available to this user");
    let team = active_kind(mysql, team_id, "Team")
        .await?
        .ok_or_else(unavailable)?;
    if team.user_id != 0 {
        // Membership management checks the resource independently of visibility.
        let resource = active_kind(mysql, team_id, "Team")
            .await?
            .ok_or_else(unavailable)?;
        if resource.user_id != i64::from(user) {
            let permission = members::approved_membership(mysql, "Team", team_id, user)
                .await
                .map_err(internal_error)?;
            if !permission.is_some_and(|m| has_permission(&m.role, "Maintainer")) {
                return Err(FastApiError::forbidden("No permission to add members"));
            }
        }
    }
    mysql
        .execute(
            format!(
                "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
        entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
        reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, \
        updated_at) VALUES ('Team', {team_id}, 'workspace', '{workspace}', '', 0, \
        'Developer', 'approved', {user}, 0, 0, '1970-01-01 00:00:00', 0, now(), now(), \
        now()) AS new ON DUPLICATE KEY UPDATE `role`='Developer', status='approved', \
        invited_by_user_id={user}, updated_at=now()"
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    let locked: members::MembershipRow = mysql
        .fetch_one(format!("{lookup} FOR UPDATE"), ())
        .await
        .map_err(internal_error)?;
    if !approved(&locked) {
        return Err(revoked());
    }
    Ok(())
}

async fn active_kind(
    mysql: &impl Mysql,
    id: i64,
    kind: &str,
) -> Result<Option<KindRow>, FastApiError> {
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
        .map_err(internal_error)
}

pub(super) async fn binding(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    team: Option<i64>,
    loaded: Option<KindRow>,
    share_with_workspace: bool,
) -> Result<KindRow, FastApiError> {
    let id = team.ok_or_else(revoked)?;
    let wk = scope
        .workspace_id
        .ok_or_else(|| FastApiError::not_found("Project not found"))?;
    if share_with_workspace {
        share(mysql, scope, wk, id).await?;
    }
    members::workspace_kind(mysql, Some(wk))
        .await
        .map_err(internal_error)?
        .filter(|w| w.kind == "CollaborationWorkspace" && w.is_active)
        .ok_or_else(|| FastApiError::not_found("Project not found"))?;
    let grant = permissions::team_grant(mysql, id, wk)
        .await
        .map_err(internal_error)?;
    let team = match loaded {
        Some(row) if row.id == id => Some(row),
        _ => get(mysql, id).await?,
    }
    .filter(|k| k.kind == "Team" && k.is_active != 0)
    .ok_or_else(revoked)?;
    if let Some(grant) = grant {
        if !approved(&grant) {
            return Err(revoked());
        }
    } else {
        let bindings = permissions::team_bound_agents(mysql, &scope.project_id.to_string(), id)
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

pub(super) async fn authorize(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    meta: &Value,
    share_with_workspace: bool,
) -> Result<(), FastApiError> {
    let id = meta["wegent_team_id"].as_i64();
    binding(mysql, scope, id, None, share_with_workspace).await?;
    // Recheck authorization under execution scope after any grant mutations.
    let team = binding(mysql, scope, id, None, false).await?;
    let members = team.json.0["spec"]["members"]
        .as_array()
        .ok_or_else(|| invalid(format!("Team '{}' configuration is invalid", team.name)))?;
    if members.is_empty() {
        return Err(invalid(format!("Team '{}' has no members", team.name)));
    }
    let store = KindStore {
        mysql,
        redis: scope.state.redis.as_ref(),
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
            )));
        }
        let shell_row = resolve_shell(mysql, team.user_id, sn, shell)
            .await
            .map_err(internal_error)?
            .ok_or_else(|| invalid(format!("Bot '{label}' Shell '{sn}/{shell}' is unavailable")))?;
        if !shell_row["spec"].is_object() {
            return Err(invalid(format!(
                "Bot '{label}' Shell '{sn}/{shell}' configuration is invalid"
            )));
        }
        if spec["execution_policy"].is_null() {
            let unavailable =
                |message: String| invalid(format!("Bot '{label}' model is unavailable: {message}"));
            let model = resolve_model_name(spec, false, None)
                .ok_or_else(|| unavailable(format!("Bot {name} has no model configured")))?;
            let row = models::resolve(mysql, scope, &model)
                .await
                .map_err(internal_error)?
                .ok_or_else(|| unavailable(format!("Model {model} not found")))?;
            extract_model_config(&row.json.0["spec"]).map_err(|e| unavailable(e.to_string()))?;
        }
    }
    Ok(())
}
