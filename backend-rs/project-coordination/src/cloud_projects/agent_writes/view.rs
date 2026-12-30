// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Resolve creator and execution authority against the newly committed state.
use super::*;

pub(super) async fn require_grant(
    mysql: &impl Mysql,
    row: &AgentRow,
    workspace: Option<i64>,
) -> Result<(), FastApiError> {
    let wk = members::workspace_kind(mysql, workspace)
        .await
        .map_err(internal_error)?
        .filter(|w| w.kind == "CollaborationWorkspace" && w.is_active)
        .ok_or_else(|| FastApiError::not_found("Project not found"))?;
    let grant = permissions::project_agent_grant(mysql, wk.id, &row.id)
        .await
        .map_err(internal_error)?;
    if grant.as_ref().map_or_else(
        || !row.bot_config().has_authorization_version(),
        team::approved,
    ) {
        Ok(())
    } else {
        Err(revoked())
    }
}

pub(super) async fn render(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    agent: &AgentRow,
    create: bool,
) -> Result<agents::AgentView, FastApiError> {
    let repository = BoardSnapshotRepository::new(mysql);
    let user = scope.user;
    let config = agent.bot_config();
    let team_id = config.wegent_team_id();
    let active = agent.status.as_deref() == Some("active");
    let loaded = match team_id {
        Some(id) if !active => team::get(mysql, id).await?,
        Some(id) => team::get_supported(mysql, id).await?,
        None => None,
    };
    let can_edit = if team_id.is_some() {
        match loaded.as_ref() {
            Some(team) if team.kind == "Team" && team.is_active != 0 => {
                if team.namespace == "default" {
                    team.user_id == i64::from(user.id)
                } else {
                    scope
                        .state
                        .team_group_roles
                        .effective_role(i64::from(user.id), &team.namespace)
                        .await
                        .map_err(internal_error)?
                        .is_some_and(|r| has_permission(&r, "Developer"))
                }
            }
            _ => false,
        }
    } else {
        agents::agent_visible_to_user(agent, user.id)
            && repository
                .require_cloud_project_role_fresh(scope.project_id, user.id)
                .await
                .map_err(internal_error)?
                .is_some_and(|a| has_permission(&a.role, "Maintainer"))
    };
    let name = match agent.created_by_user_id {
        Some(id) if id == user.id && team_id.is_none() => Some(user.user_name.clone()),
        Some(id) => repository
            .creator_user_name(id)
            .await
            .map_err(internal_error)?,
        None => None,
    };
    let access = repository
        .require_cloud_project_role(scope.project_id, user.id)
        .await
        .map_err(internal_error)?;
    let mut can_use = active
        && access
            .as_ref()
            .is_some_and(|a| has_permission(&a.role, "Developer"));
    let mut reason = config.permission_migration_reason();
    if active {
        let workspace = if create {
            access.and_then(|a| a.workspace_id)
        } else {
            repository
                .project_entity(scope.project_id)
                .await
                .map_err(internal_error)?
                .and_then(|p| p.workspace_id)
        };
        let result = if let Some(id) = team_id {
            async {
                team::binding(
                    mysql,
                    scope.project_id,
                    workspace,
                    loaded.ok_or_else(revoked)?,
                    config.project_only(),
                )
                .await?;
                if !config.project_only()
                    && !permissions::team_binding_exists(mysql, &scope.project_id.to_string(), id)
                        .await
                        .map_err(internal_error)?
                {
                    return Err(revoked());
                }
                Ok(())
            }
            .await
        } else {
            require_grant(mysql, agent, workspace).await
        };
        if let Err(e) = result {
            if e.status().as_u16() >= 500 {
                return Err(e);
            }
            reason = Some("resource_authorization_revoked".into());
            can_use = false;
        }
    }
    Ok(agents::agent_view_from_row(
        agent, user.id, name, can_edit, can_use, reason,
    ))
}
