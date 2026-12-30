// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::cloud_projects::collaboration_groups::group_values;
use crate::loop_item_executions::recheck_workspace_scope;
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_resource_store::kind_rows::KIND_COLUMNS;

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/collaboration-groups",group=project_coordination)]
async fn create(
    #[inject(state)] state: &ProjectState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    save(state, workspace_id, user.id, None, body).await
}

#[brz_http_server::patch("/api/v1/workspaces/:workspace_id/collaboration-groups/:group_id",group=project_coordination)]
async fn edit(
    #[inject(state)] state: &ProjectState,
    workspace_id: i64,
    group_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    save(state, workspace_id, user.id, Some(group_id), body).await
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id/collaboration-groups/:group_id",group=project_coordination)]
async fn remove(
    #[inject(state)] state: &ProjectState,
    workspace_id: i64,
    group_id: i64,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    let pending=transaction_outcome::run(&state.mysql,async |tx|{
        lock_workspace(tx,workspace_id,user.id).await?;
        load(tx,workspace_id,group_id).await?;
        tx.execute("UPDATE kinds SET is_active=0,updated_at=NOW() WHERE id=?",(group_id,)).await.map_err(internal_error)?;
        tx.execute("DELETE FROM resource_members WHERE resource_type='CollaborationGroup' AND resource_id=?",(group_id,)).await.map_err(internal_error)?;
        Ok(Completion::Commit(recheck_workspace_scope(tx,state,workspace_id,user.id,None).await.map_err(internal_error)?))
    },FastApiError::internal).await?;
    pending.publish(state).await.map_err(internal_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn lock_workspace(
    tx: &mut MysqlTransactionService,
    id: i64,
    user: i32,
) -> Result<i32, FastApiError> {
    let owner:i32=tx.fetch_optional("SELECT user_id FROM kinds WHERE kind='CollaborationWorkspace' AND id=? AND is_active=1 FOR UPDATE",(id,)).await.map_err(internal_error)?.ok_or_else(||FastApiError::not_found("Workspace not found"))?;
    if owner != user {
        let role:Option<String>=tx.fetch_optional("SELECT `role` FROM resource_members WHERE resource_type='Workspace' AND resource_id=? AND entity_type='user' AND entity_id=? AND status='approved' FOR UPDATE",(id,user.to_string())).await.map_err(internal_error)?;
        match role.as_deref() {
            Some("Owner" | "Maintainer" | "Developer") => (),
            Some("Viewer" | "Reporter") => {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            _ => return Err(FastApiError::not_found("Workspace not found")),
        }
    }
    Ok(owner)
}

async fn load(
    tx: &mut MysqlTransactionService,
    id: i64,
    group: i64,
) -> Result<CollaborationGroupRow, FastApiError> {
    tx.fetch_optional(format!("SELECT {KIND_COLUMNS} {JOIN_GRANT} WHERE kinds.id=? AND kinds.kind='CollaborationGroup'
        AND kinds.is_active=1 AND resource_members.entity_type='workspace' AND resource_members.entity_id=?
        AND resource_members.status='approved' FOR UPDATE"),(group,id.to_string())).await.map_err(internal_error)?
        .ok_or_else(||FastApiError::not_found("Collaboration group not found"))
}

async fn save(
    state: &ProjectState,
    workspace: i64,
    user: i32,
    id: Option<i64>,
    body: Value,
) -> Result<Response, FastApiError> {
    let (input, version) = Input::parse(body, id.is_some())?;
    let (item,pending)=transaction_outcome::run(&state.mysql,async |tx|{
        let owner=lock_workspace(tx,workspace,user).await?;
        let current=match id{Some(key)=>Some(load(tx,workspace,key).await?),None=>None};
        let item=current.as_ref().map(|r|group_values(r,workspace,"workspace",workspace)).transpose()?;
        if item.as_ref().is_some_and(|it|it.version!=version){
            return Err(FastApiError::detail(StatusCode::CONFLICT,"Collaboration group was updated by another request"));
        }
        let previous=current.as_ref().and_then(|r|r.json.as_ref()).map(|v|v.0.to_value()).unwrap_or_default();
        let doc=input.merge(item.as_ref(),&previous,version)?;
        let rename=item.as_ref().is_none_or(|it|it.name!=doc.name);
        if rename{
            let conflict:Option<i64>=tx.fetch_optional(format!("SELECT kinds.id {JOIN_GRANT} WHERE kinds.kind='CollaborationGroup' AND kinds.is_active=1 AND kinds.name=? AND kinds.id<>? AND resource_members.entity_type='workspace' AND resource_members.entity_id=? AND resource_members.status='approved' LIMIT 1"),(doc.name.as_str(),id.unwrap_or(0),workspace.to_string())).await.map_err(internal_error)?;
            if conflict.is_some(){return Err(FastApiError::detail(StatusCode::CONFLICT,"Collaboration group name already exists in this owner scope"));}
        }
        if doc.validate_roster{validate(tx,workspace,owner,&doc).await?;}
        let (key,pending)=if let Some(key)=id{
            update(tx,key,rename,&doc).await.map_err(internal_error)?;
            (key,recheck_workspace_scope(tx,state,workspace,user,None).await.map_err(internal_error)?)
        }else{
            (insert(tx,"workspace",workspace,user,&doc).await.map_err(internal_error)?,PendingCancellations::default())
        };
        let row=load(tx,workspace,key).await?;
        Ok(Completion::Commit((group_values(&row,workspace,"workspace",workspace)?,pending)))
    },FastApiError::internal).await?;
    pending.publish(state).await.map_err(internal_error)?;
    let status = if id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(Response::owned_bytes(
        status,
        serde_json::to_vec(&item).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

async fn validate(
    tx: &mut MysqlTransactionService,
    workspace: i64,
    owner: i32,
    doc: &Document,
) -> Result<(), FastApiError> {
    let members = identities(doc)?;
    let payload = serde_json::to_string(&members).map_err(|_| FastApiError::internal())?;
    let invalid_kind:Option<String>=tx.fetch_optional("SELECT x.kind FROM JSON_TABLE(?, '$[*]' COLUMNS(
        kind VARCHAR(16) PATH '$[0]', ident VARCHAR(255) PATH '$[1]')) x
        WHERE (x.kind='agent' AND NOT EXISTS(SELECT 1 FROM resource_members a WHERE a.resource_type='Team'
        AND a.resource_id=CAST(x.ident AS UNSIGNED) AND x.ident REGEXP '^[0-9]+$' AND a.entity_type='workspace'
        AND a.entity_id=? AND a.status='approved')) OR (x.kind='human' AND NOT EXISTS(SELECT 1 FROM users u
        WHERE u.id=CAST(x.ident AS UNSIGNED) AND x.ident REGEXP '^[0-9]+$' AND u.is_active=1 AND (u.id=? OR EXISTS(
        SELECT 1 FROM resource_members h WHERE h.resource_type='Workspace' AND h.resource_id=? AND h.entity_type='user'
        AND h.entity_id=CAST(u.id AS CHAR CHARACTER SET ascii) AND h.status='approved' AND h.`role` IN ('Owner','Maintainer','Developer'))))) LIMIT 1",
        (payload,workspace.to_string(),owner,workspace)).await.map_err(internal_error)?;
    match invalid_kind.as_deref() {
        Some("agent") => Err(invalid("Agent is not available in this Workspace")),
        Some(_) => Err(invalid("Human is not available in this Workspace")),
        None => Ok(()),
    }
}
