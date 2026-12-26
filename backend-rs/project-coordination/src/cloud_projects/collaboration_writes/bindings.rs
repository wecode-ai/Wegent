// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::auth::SessionUser;

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/collaboration-groups/:group_id",group=project_coordination)]
async fn attach_group(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    group_id: i64,
    #[auth] user: SessionUser,
) -> Result<Response, FastApiError> {
    let item=transaction_outcome::run(&state.mysql,async |tx|{
        let db=TransactionView::new(tx,&state.mysql);
        let workspace=authorize_and_lock(&db,project_id,user.id).await?;
        drop(db);
        let source:Option<i64>=tx.fetch_optional("SELECT k.id FROM kinds k JOIN resource_members g ON k.id=g.resource_id
            WHERE k.kind='CollaborationGroup' AND k.id=? AND k.is_active=1 AND g.resource_type='CollaborationGroup'
            AND g.entity_type='workspace' AND g.entity_id=? AND g.status='approved' FOR UPDATE",
            (group_id,workspace.to_string())).await.map_err(internal_error)?;
        source.ok_or_else(||FastApiError::not_found("Collaboration group not found"))?;
        grant_group(tx,group_id,"project",project_id,user.id).await.map_err(|err|if err.is_duplicate_key(){
            FastApiError::detail(StatusCode::CONFLICT,"Collaboration group is already added to this Project")
        }else{internal_error(err)})?;
        Ok(Completion::Commit(refresh(tx,group_id,workspace,project_id).await?))
    },FastApiError::internal).await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&item).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/collaboration-groups/:group_id",group=project_coordination)]
async fn detach_group(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    group_id: i64,
    #[auth] user: SessionUser,
) -> Result<Response, FastApiError> {
    let pending=transaction_outcome::run(&state.mysql,async |tx|{
        let db=TransactionView::new(tx,&state.mysql);
        authorize_and_lock(&db,project_id,user.id).await?;
        drop(db);
        let grant:Option<(i64,Option<String>,Option<String>)>=tx.fetch_optional(
            "SELECT g.id,k.namespace,k.json->>'$.metadata.personalTeamSource.publicationId' FROM resource_members g
             LEFT JOIN kinds k ON k.id=g.resource_id AND k.kind='CollaborationGroup'
             WHERE g.resource_type='CollaborationGroup' AND g.resource_id=? AND g.entity_type='project'
             AND g.entity_id=? AND g.status='approved' FOR UPDATE",(group_id,project_id.to_string())).await.map_err(internal_error)?;
        let (grant,namespace,publication)=grant.ok_or_else(||FastApiError::not_found("Project collaboration group not found"))?;
        if namespace.as_deref()==Some(format!("projects/{project_id}").as_str()){
            tx.execute("UPDATE kinds SET is_active=0,updated_at=NOW() WHERE id=?",(group_id,)).await.map_err(internal_error)?;
            tx.execute("DELETE FROM resource_members WHERE resource_type='CollaborationGroup' AND resource_id=?",(group_id,)).await.map_err(internal_error)?;
            if let Some(id)=publication.and_then(|v|v.parse::<i64>().ok()){
                tx.execute("DELETE FROM resource_members WHERE resource_type='PersonalTeamProjectBinding' AND resource_id=? AND entity_type='collaboration_group' AND entity_id=?",(id,group_id.to_string())).await.map_err(internal_error)?;
            }
        }else{
            tx.execute("DELETE FROM resource_members WHERE id=?",(grant,)).await.map_err(internal_error)?;
        }
        let pending=revoke_unauthorized_project_work(tx,state,project_id,user.id,None,None).await.map_err(internal_error)?;
        Ok(Completion::Commit(pending))
    },FastApiError::internal).await?;
    pending.publish(state).await.map_err(internal_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}
