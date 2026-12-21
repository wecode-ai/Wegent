//! Removing a project definition never deletes the shared Agent resource or execution history.
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlTransaction};
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_protocol::collaboration::{group_references_agent, is_managed_project_agent};

use crate::{ProjectState, http_compat::FastApiError};
use wegent_identity::flexible_auth::FlexibleUser;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteInput {
    version: i64,
}

#[derive(FromMysqlRow)]
struct AgentRow {
    name: String,
    version: i64,
    created_by_user_id: Option<i32>,
    metadata: Option<Json<Value>>,
}

#[derive(FromMysqlRow)]
struct GroupRow {
    definition: Json<Value>,
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Deleted(Option<i64>),
    Missing,
    Changed,
    Private,
    Managed,
    Leader,
    Referenced,
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/chat-agents/:agent_id", group = project_coordination)]
async fn delete_project_agent(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    agent_id: &str,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let input: DeleteInput = serde_json::from_value(body).map_err(|_| {
        FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid Agent version")
    })?;
    let number = authorize(&state.mysql, project_id, user.id, input.version).await?;
    let (outcome, pending) = state
        .mysql
        .with_transaction(async |tx| {
            let outcome = archive(tx, project_id, agent_id, user.id, input.version).await?;
            let pending = if let Outcome::Deleted(team) = outcome {
                Some(
                    crate::loop_item_executions::revocation::revoke_deleted_agent_work(
                        tx, state, number, user.id, agent_id, team,
                    )
                    .await?,
                )
            } else {
                None
            };
            Ok((outcome, pending))
        })
        .await
        .map_err(super::internal_error)?;
    if let Some(pending) = pending {
        pending
            .publish(state)
            .await
            .map_err(super::internal_error)?;
    }
    response(outcome)
}

#[cfg(test)]
pub(super) async fn remove<M: Mysql>(
    mysql: &M,
    project_id: &str,
    agent_id: &str,
    user_id: i32,
    version: i64,
) -> Result<Value, FastApiError> {
    authorize(mysql, project_id, user_id, version).await?;
    response(
        mysql
            .with_transaction(async |tx| archive(tx, project_id, agent_id, user_id, version).await)
            .await
            .map_err(super::internal_error)?,
    )
}

async fn authorize<M: Mysql>(
    mysql: &M,
    project_id: &str,
    user_id: i32,
    version: i64,
) -> Result<i64, FastApiError> {
    if version < 1 {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid Agent version",
        ));
    }
    let number = super::parse_project_id(project_id)?;
    let Some((_, role)) = super::authorized_project(mysql, number, user_id)
        .await
        .map_err(super::internal_error)?
    else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Cloud project not found",
        ));
    };
    if !super::members::has_permission(role, "Maintainer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(number)
}

async fn archive(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    agent_id: &str,
    user_id: i32,
    version: i64,
) -> MysqlResult<Outcome> {
    let project: Option<(i64,)> = tx.fetch_optional(
            "SELECT COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.leader_agent_id')) = ?, 0) FROM loop_items WHERE id=? AND resource_type='project' AND status='active' FOR UPDATE", (agent_id,project_id)
        ).await?;
    let Some((leader,)) = project else {
        return Ok(Outcome::Missing);
    };
    let agent: Option<AgentRow> = tx.fetch_optional(
            "SELECT name,version,created_by_user_id,metadata FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='chat_agent' AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) FOR UPDATE", (agent_id, project_id)
        ).await?;
    let Some(agent) = agent else {
        return Ok(Outcome::Missing);
    };
    if agent
        .metadata
        .as_ref()
        .is_some_and(|value| value.0["visibility"] == "private")
        && agent.created_by_user_id != Some(user_id)
    {
        return Ok(Outcome::Private);
    }
    if is_managed_project_agent(&agent.name) {
        return Ok(Outcome::Managed);
    }
    if agent.version != version {
        return Ok(Outcome::Changed);
    }
    if leader != 0 {
        return Ok(Outcome::Leader);
    }
    let groups: Vec<GroupRow> = tx.fetch_all(
            "SELECT kinds.json AS definition FROM kinds INNER JOIN resource_members ON resource_members.resource_id=kinds.id AND resource_members.resource_type='CollaborationGroup' WHERE kinds.kind='CollaborationGroup' AND kinds.is_active=1 AND resource_members.entity_type='project' AND resource_members.entity_id=? AND resource_members.status='approved' FOR UPDATE", (project_id,)
        ).await?;
    let team_id = agent
        .metadata
        .as_ref()
        .and_then(|metadata| crate::project_authority::integer(&metadata.0["wegent_team_id"]));
    if groups.iter().any(|group| {
        let definition = &group.definition.0;
        let spec = &definition["spec"];
        group_references_agent(spec, agent_id, team_id)
            || crate::project_group_access::participants(spec).is_ok_and(|members| {
                members.iter().any(|member| {
                    member["kind"] == "agent"
                        && member["id"]
                            .as_i64()
                            .is_some_and(|id| Some(id) == team_id || id.to_string() == agent_id)
                })
            })
            || definition["metadata"]["personalTeamSource"]["agents"]
                .as_object()
                .is_some_and(|bindings| {
                    bindings
                        .values()
                        .any(|binding| crate::project_group_access::member_id(binding) == agent_id)
                })
    }) {
        return Ok(Outcome::Referenced);
    }
    let changed = tx.execute(
            "UPDATE loop_items SET status='archived',deleted_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP(),version=version+1 WHERE id=? AND cloud_project_id=? AND resource_type='chat_agent' AND version=?", (agent_id, project_id, version)
        ).await?;
    if changed.rows_affected != 1 {
        return Ok(Outcome::Changed);
    }
    if let Some(team) = team_id {
        revoke_unbound_grant(tx, project_id, team).await?;
    }
    Ok(Outcome::Deleted(team_id))
}

// The project row serializes removals. Grant writers lock a live binding
// before adding an offer, so an archive cannot leave a reusable grant.
pub(super) async fn revoke_unbound_grant(
    tx: &mut impl MysqlTransaction,
    project: &str,
    team: i64,
) -> MysqlResult<()> {
    tx.execute("DELETE g, r FROM resource_members g
        LEFT JOIN resource_members r ON r.entity_type='agent_grant'
            AND CAST(r.entity_type AS BINARY)='agent_grant'
            AND r.entity_id=CAST(g.id AS BINARY)
            AND g.resource_type='CollaborationAgent'
            AND CAST(r.resource_type AS BINARY) IN ('CollaborationAgentDevice','CollaborationAgentModel')
        LEFT JOIN loop_items a ON a.cloud_project_id=? AND a.resource_type='chat_agent'
            AND a.status='active' AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.visibility')),'public') <> 'private'
            AND JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id'))=?
            AND (g.resource_type='CollaborationAgent' OR JSON_EXTRACT(a.metadata,'$.authorization_version')=3)
        WHERE g.resource_type IN ('Team','CollaborationAgent') AND g.resource_id=?
            AND g.entity_type='project' AND g.entity_id=?
            AND CAST(g.resource_type AS BINARY) IN ('Team','CollaborationAgent')
            AND CAST(g.entity_type AS BINARY)='project' AND CAST(g.entity_id AS BINARY)=?
            AND a.id IS NULL", (project,team.to_string(),team,project,project)).await?;
    Ok(())
}

fn response(outcome: Outcome) -> Result<Value, FastApiError> {
    match outcome {
        Outcome::Deleted(_) => Ok(json!({})),
        Outcome::Missing => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Project Agent not found",
        )),
        Outcome::Private => Err(FastApiError::forbidden(
            "Private Agent is not shared with this member",
        )),
        Outcome::Managed => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "PROJECT_AGENT_MANAGED: the current-device Agent cannot be deleted",
        )),
        Outcome::Referenced => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "PROJECT_AGENT_IN_USE: replace or remove the Agent from its collaboration groups first",
        )),
        Outcome::Leader => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "PROJECT_AGENT_IN_USE: change the project leader before removing this Agent",
        )),
        Outcome::Changed => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Project Agent changed; refresh and try again",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_inaccessible_projects_before_reading_or_mutating_agents() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let error = remove(&mysql, "101", "agent", 7, 1).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(mysql.queries().len(), 1);
        assert!(
            !mysql.queries()[0]
                .sql
                .contains("resource_type='chat_agent'")
        );
    }

    #[tokio::test]
    async fn rejects_invalid_versions_without_database_access() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        assert_eq!(
            remove(&mysql, "101", "agent", 7, 0)
                .await
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert!(mysql.queries().is_empty());
    }
}
