// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;

pub(super) async fn unbound(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
) -> Result<(), FastApiError> {
    let found:Option<(String,)>=tx.fetch_optional(format!("SELECT a.id FROM loop_items a WHERE {BOUND} AND a.cloud_project_id=? LIMIT 1 FOR UPDATE"),(team.to_string(),project.to_string())).await.map_err(internal_error)?;
    if found.is_some() {
        return Err(stale());
    }
    Ok(())
}

async fn clear_offers(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
) -> Result<(), FastApiError> {
    tx.execute("DELETE r FROM resource_members g JOIN resource_members r ON r.entity_type='agent_grant' AND r.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
 AND r.resource_type IN ('CollaborationAgentDevice','CollaborationAgentModel')
 WHERE g.resource_type='CollaborationAgent' AND g.resource_id=? AND g.entity_type='project' AND g.entity_id=?",(team,project.to_string())).await.map_err(internal_error)?;
    Ok(())
}

async fn offers(
    tx: &mut MysqlTransactionService,
    team: i64,
    owner: i32,
    r: &Request,
) -> Result<(), FastApiError> {
    clear_offers(tx, team, r.project_id).await?;
    let project = r.project_id.to_string();
    tx.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at)
 VALUES ('CollaborationAgent',?,'project',?,'',0,'Developer','approved',?,NOW(),NOW(),NOW())
 ON DUPLICATE KEY UPDATE status='approved',`role`='Developer',invited_by_user_id=VALUES(invited_by_user_id),updated_at=NOW()",
 (team,project.as_str(),owner)).await.map_err(internal_error)?;
    if r.device_id.is_some() || r.model_id.is_some() {
        tx.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at)
 SELECT c.kind,c.resource_id,'agent_grant',CAST(g.id AS CHAR),'',0,'Developer','approved',?,NOW(),NOW(),NOW() FROM resource_members g
 JOIN (SELECT 'CollaborationAgentDevice' kind,? resource_id UNION ALL SELECT 'CollaborationAgentModel',?) c ON c.resource_id IS NOT NULL
 WHERE g.resource_type='CollaborationAgent' AND g.resource_id=? AND g.entity_type='project' AND g.entity_id=? AND g.invited_by_user_id=?",
 (owner,r.device_id,r.model_id,team,project,owner)).await.map_err(internal_error)?;
    }
    Ok(())
}
pub(super) async fn accept(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    user: &UserRow,
    agent: Agent,
    workspace: i64,
    r: Request,
) -> Outcome {
    let Agent { owner, team, name } = agent;
    let input = Input::parse(
        json!({"name":name,"runtime":"wegent","wegentTeamId":team,"shareWithProject":true}),
        true,
    )?;
    let meta = input.metadata(json!({}), true)?;
    let project = r.project_id;
    // Resolve project-supplied models as the requester on both acceptance paths.
    let requester;
    let user = if user.id == r.requester_id {
        user
    } else {
        let (login,): (String,) = tx
            .fetch_optional(
                "SELECT user_name FROM users WHERE id=? AND is_active=1 FOR SHARE",
                (r.requester_id,),
            )
            .await
            .map_err(internal_error)?
            .ok_or_else(denied)?;
        requester = wegent_identity::auth::user_by_name_in_transaction(tx, &login)
            .await
            .map_err(session_auth_error)?;
        if requester.id != r.requester_id {
            return Err(denied());
        }
        &requester
    };
    let mut agent = persistence::new_agent(project, r.requester_id, &input);
    {
        let query = TransactionView::new(tx, &state.mysql);
        let scope = Scope {
            state,
            user,
            project_id: project,
            workspace_id: Some(workspace),
        };
        team::authorize(&query, &scope, owner, &meta, &input, r.model_id).await?;
    }
    agent.metadata = Some(Json(meta));
    persistence::insert(tx, &agent, r.requester_id)
        .await
        .map_err(internal_error)?;
    offers(tx, team, owner, &r).await?;
    records::decide(tx, r.id, "approved", owner, Some(&agent.id)).await?;
    Ok((json!({"status":"accepted","binding":agent.id}), None))
}

pub(super) async fn leave(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    team: i64,
    owner: i32,
    project: i64,
    binding: String,
) -> Outcome {
    // Match the project-before-binding lock order used for leader changes.
    let found: Option<(String,)> = tx.fetch_optional(
        format!("SELECT a.id FROM loop_items p STRAIGHT_JOIN loop_items a ON a.cloud_project_id=p.id
            WHERE p.id=? AND p.resource_type='project' AND {BOUND} AND a.id=? FOR UPDATE"),
        (project.to_string(),team.to_string(),binding.as_str()),
    ).await.map_err(internal_error)?;
    if found.is_none() {
        return Err(stale());
    }
    tx.execute("UPDATE loop_items p JOIN loop_items a ON a.id=p.metadata->>'$.leader_agent_id'
        SET p.metadata=JSON_REMOVE(p.metadata,'$.leader_agent_id'),p.version=p.version+1,p.updated_at=NOW()
        WHERE p.id=? AND p.resource_type='project' AND a.cloud_project_id=p.id AND a.resource_type='chat_agent'
        AND CAST(a.metadata->>'$.wegent_team_id' AS CHAR(24))=?",(project.to_string(),team.to_string())).await.map_err(internal_error)?;
    tx.execute("UPDATE loop_items SET status='archived',deleted_at=NOW(),updated_at=NOW(),version=version+1 WHERE resource_type='chat_agent' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS CHAR(24))=? AND cloud_project_id=? AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",(team.to_string(),project.to_string())).await.map_err(internal_error)?;
    crate::cloud_projects::agent_deletion::revoke_unbound_grant(tx, &project.to_string(), team)
        .await
        .map_err(internal_error)?;
    records::start(
        tx,
        team,
        project,
        owner,
        owner,
        json!({"binding":binding,"review":1}),
        true,
    )
    .await?;
    let pending = revoke_deleted_agent_work(tx, state, project, owner, &binding, Some(team))
        .await
        .map_err(internal_error)?;
    Ok((json!({"status":"left"}), Some(pending)))
}
