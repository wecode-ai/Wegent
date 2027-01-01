// SPDX-License-Identifier: Apache-2.0
use super::*;
use wegent_identity::flexible_auth::FlexibleUser;

#[brz_http_server::patch("/api/v1/workspaces/:workspace_id/members/:member_user_id")]
async fn update_member(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    member_user_id: i32,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<WorkspaceMemberBody, FastApiError> {
    let input = require_object(&body)?.get("role").ok_or_else(|| {
        FastApiError::request_validation(json!([{
            "type":"missing","loc":["body","role"],"msg":"Field required","input":body
        }]))
    })?;
    let role = parse_role(&body, Some(input), vec![])?;
    edit(state, workspace_id, member_user_id, user.id, Some(role)).await
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id/members/:member_user_id")]
async fn remove_member(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    member_user_id: i32,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    edit(state, workspace_id, member_user_id, user.id, None).await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn edit(
    state: &WorkspaceState,
    workspace: i64,
    target: i32,
    caller: i32,
    role: Option<CollaborationRole>,
) -> Result<WorkspaceMemberBody, FastApiError> {
    let (member,pending)=transaction_outcome::run(&state.mysql,async |tx|{
    let owner:i32=tx.fetch_optional("SELECT user_id FROM kinds WHERE id=? AND kind='CollaborationWorkspace' AND is_active=1 FOR UPDATE",(workspace,)).await.map_err(internal_error)?.ok_or_else(crate::workspace_members::workspace_not_found)?;
    crate::workspace_members::check_locked_role(tx,workspace,owner,caller,"Maintainer").await?;
    if owner == target {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            if role.is_some() {
                "Workspace owner is immutable"
            } else {
                "Workspace owner cannot be removed"
            },
        ));
    }
        let mut member:WorkspaceMemberBody=tx.fetch_optional("SELECT m.id,u.id AS user_id,u.user_name,u.email,m.`role` FROM resource_members m
            JOIN users u ON u.id=? WHERE m.resource_type='Workspace' AND m.resource_id=? AND m.entity_type='user'
            AND m.entity_id=? AND m.status='approved' FOR UPDATE",(target,workspace,target.to_string())).await.map_err(internal_error)?
            .ok_or_else(||FastApiError::detail(StatusCode::NOT_FOUND,"Workspace member not found"))?;
        match role {
            Some(next)=>{
                tx.execute("UPDATE resource_members SET `role`=?,updated_at=NOW() WHERE id=?",(next.stored(),member.id)).await.map_err(internal_error)?;
                member.role=collaboration_role(next.stored()).into();
            }
            None => remove_grants(tx, member.id, target, workspace).await?,
        };
        use wegent_project_coordination::loop_item_executions as executions;
        let pending = if role.is_none() {
            executions::recheck_removed_member(tx, &state.project, workspace, caller, target).await
        } else {
            executions::recheck_workspace_scope(tx,&state.project,workspace,caller,Some(target)).await
        }.map_err(internal_error)?;
        Ok(Completion::Commit((member,pending)))
    },internal_server_error).await?;
    pending
        .publish(&state.project)
        .await
        .map_err(internal_error)?;
    Ok(member)
}

async fn remove_grants(
    tx: &mut impl MysqlTransaction,
    member: i64,
    user: i32,
    workspace: i64,
) -> Result<(), FastApiError> {
    // Only incidental participation is derived from the workspace. A manual
    // invitation and a current human assignment are independent under CP14.
    let projects =
        wegent_project_coordination::loop_item_executions::workspace_project_ids(workspace);
    tx.execute(
        format!(
            "DELETE participant FROM loop_items participant
        JOIN loop_items issue ON issue.id=participant.loop_item_id AND issue.resource_type='task'
        JOIN ({projects}) parent ON parent.id=issue.cloud_project_id
        WHERE participant.resource_type='collaborator' AND participant.user_id=?
          AND participant.source IN ('task','delivery')"
        ),
        (user,),
    )
    .await
    .map_err(internal_error)?;
    // Keep a negative grant for legacy project installations. Sharing again
    // requires a new authorized action by the owner. Workspace runners stay.
    tx.execute(
        format!(
            "UPDATE (
                SELECT 'workspace' AS scope_type, ? AS scope_id
                UNION ALL
                SELECT 'project', child.id FROM ({projects}) child
            ) scopes
            JOIN resource_members g ON g.entity_type=scopes.scope_type COLLATE utf8mb4_unicode_ci
                AND g.entity_id=scopes.scope_id COLLATE utf8mb4_unicode_ci
            JOIN kinds d ON d.id=g.resource_id
            SET g.status='rejected',g.updated_at=NOW()
            WHERE g.resource_type='Device' AND g.status='approved'
              AND d.kind='Device' AND d.namespace='default' AND d.user_id=?
              AND COALESCE(d.json->>'$.spec.workspaceOwnerId','') IN ('','0','false','null')"
        ),
        (workspace.to_string(), user),
    )
    .await
    .map_err(internal_error)?;
    tx.execute("DELETE direct FROM resource_members direct
        JOIN resource_members link ON link.resource_type='CloudProject' AND link.resource_id=direct.resource_id
          AND link.entity_type='workspace' AND link.entity_id=? AND link.status='approved'
        JOIN loop_items p ON p.id=CAST(link.resource_id AS CHAR CHARACTER SET ascii) AND p.resource_type='project'
        LEFT JOIN resource_members other ON other.resource_type='CloudProject' AND other.resource_id=link.resource_id
          AND other.entity_type='workspace' AND other.status='approved' AND other.entity_id<>link.entity_id
        WHERE direct.resource_type='CloudProject' AND direct.entity_type='user' AND direct.entity_id=? AND other.id IS NULL",
        (workspace.to_string(),user.to_string())).await.map_err(internal_error)?;
    tx.execute("DELETE FROM resource_members WHERE id=?", (member,))
        .await
        .map_err(internal_error)?;
    Ok(())
}
