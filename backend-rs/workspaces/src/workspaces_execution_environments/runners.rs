// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Workspace machine identities. The clear secret is returned only at registration.
use super::{FastApiError, StatusCode, WorkspaceState, internal_error};
use crate::workspace_members::{check_locked_role, insert_grant_sql, workspace_not_found};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::Response;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::loop_item_executions::{
    recheck_workspace_device, workspace_project_ids,
};
use wegent_python_compat::json_compat::python_truthy;

pub(super) async fn lock(
    tx: &mut impl MysqlTransaction,
    workspace: i64,
    actor: i32,
    role: &str,
) -> Result<i32, FastApiError> {
    let owner:i32=tx.fetch_optional("SELECT user_id FROM kinds WHERE id=? AND kind='CollaborationWorkspace' AND is_active=1 FOR UPDATE",(workspace,)).await.map_err(internal_error)?.ok_or_else(workspace_not_found)?;
    check_locked_role(tx, workspace, owner, actor, role).await?;
    Ok(owner)
}

async fn machine(tx: &mut impl MysqlTransaction, workspace: i64) -> Result<i64, FastApiError> {
    let name = format!("workspace-runner-{workspace}");
    let principal: Option<(i64, Option<String>)> = tx
        .fetch_optional(
            "SELECT id,auth_source FROM users WHERE user_name=? LIMIT 1 FOR UPDATE",
            (name.as_str(),),
        )
        .await
        .map_err(internal_error)?;
    if let Some((id, source)) = principal {
        if source.as_deref() != Some("runner") {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Workspace machine identity conflicts with an existing account",
            ));
        }
        return Ok(id);
    }
    let sql = "INSERT INTO users (user_name,password_hash,email,git_info,is_active,`role`,auth_source,preferences,created_at,updated_at) VALUES (?,'!machine-identity','','[]',0,'runner','runner','{}',NOW(),NOW())";
    let result = tx.execute(sql, (name,)).await.map_err(internal_error)?;
    i64::try_from(result.last_insert_id).map_err(|_| FastApiError::internal())
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/runners")]
async fn register_runner(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let display = body["name"]
        .as_str()
        .filter(|v| (1..=100).contains(&v.chars().count()))
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid runner name")
        })?;
    let mut bytes = [0; 32];
    getrandom::getrandom(&mut bytes).map_err(|_| FastApiError::internal())?;
    let secret = URL_SAFE_NO_PAD.encode(bytes);
    let name = format!(
        "space-runner-{}",
        wegent_project_coordination::project_store::new_uuid().replace('-', "")
    );
    let spec = json!({
        "apiVersion":"agent.wecode.io/v1","kind":"Device","metadata":{"name":name,"namespace":"default"},
        "spec":{"deviceType":"local","deploymentLocation":"cloud","displayName":display,
            "workspaceOwnerId":workspace_id.to_string(),"runnerCredentialHash":format!("{:x}",Sha256::digest(secret.as_bytes()))},
        "status":{"state":"Offline"}
    });
    let id=transaction_outcome::run(
        &state.mysql,
        async |tx|{
            lock(tx,workspace_id,user.id,"Maintainer").await?;
            let principal=machine(tx,workspace_id).await?;
            let sql="INSERT INTO kinds (kind,name,namespace,user_id,is_active,json,created_at,updated_at) VALUES ('Device',?,'default',?,1,?,NOW(),NOW())";
            let row=tx.execute(sql,(name.as_str(),principal,spec.to_string())).await.map_err(internal_error)?;
            let device=i64::try_from(row.last_insert_id).map_err(|_|FastApiError::internal())?;
            tx.execute(insert_grant_sql("Device",workspace_id,device,user.id.into(),"Owner"),()).await.map_err(internal_error)?;
            Ok(Completion::Commit(device))
        },FastApiError::internal
    ).await?;
    let body = json!({"environment_id":id.to_string(),"device_id":name,"token":format!("wgr-{id}.{secret}")});
    Ok(
        Response::owned_bytes(StatusCode::CREATED, body.to_string().into_bytes())
            .content_type("application/json"),
    )
}

#[derive(FromMysqlRow)]
struct Target {
    name: String,
    user_id: i32,
    json: Json<Value>,
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id/runners/:environment_id")]
async fn revoke_runner(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    environment_id: i64,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    revoke(state, workspace_id, environment_id, user.id, false).await
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id/execution-environments/:device_id")]
async fn unshare(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    device_id: i64,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    revoke(state, workspace_id, device_id, user.id, true).await
}

async fn revoke(
    state: &WorkspaceState,
    workspace: i64,
    device: i64,
    actor: i32,
    remove: bool,
) -> Result<Response, FastApiError> {
    let (target,pending)=transaction_outcome::run(&state.mysql,async |tx|{
        let owner=lock(tx,workspace,actor,if remove{"Developer"}else{"Maintainer"}).await?;
        let msg=if remove{"Execution environment not found"}else{"Workspace runner not found"};
        let active=if remove{"AND is_active=1"}else{""};
        let sql=format!("SELECT user_id,name,json FROM kinds WHERE id=? AND kind='Device' AND namespace='default' {active} FOR UPDATE");
        let target:Target=tx.fetch_optional(sql,(device,)).await.map_err(internal_error)?.ok_or_else(||FastApiError::not_found(msg))?;
        let device_owner = target.user_id;
        let owned=&target.json.0["spec"]["workspaceOwnerId"];
        let aliases = device_aliases(tx,device,device_owner).await?;
        if remove{
            let grant:Option<(i64,Option<i32>)>=tx.fetch_optional("SELECT id,invited_by_user_id FROM resource_members WHERE resource_type='Device' AND resource_id=? AND entity_type='workspace' AND entity_id=? AND status='approved' FOR UPDATE",(device,workspace.to_string())).await.map_err(internal_error)?;
            let (id,inviter)=grant.ok_or_else(||FastApiError::not_found(msg))?;
            if inviter!=Some(actor)||python_truthy(owned){check_locked_role(tx,workspace,owner,actor,"Maintainer").await?;}
            legacy(tx,workspace,device,device_owner,&aliases).await?;
            tx.execute("DELETE FROM resource_members WHERE id=?",(id,)).await.map_err(internal_error)?;
        }
        let runner=if !remove||python_truthy(owned){
            if owned!=&json!(workspace.to_string()){return Err(FastApiError::not_found("Workspace runner not found"))}
            tx.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.runnerCredentialHash'),is_active=0,updated_at=NOW() WHERE id=?",(device,)).await.map_err(internal_error)?;
            Some(target)
        }else{None};
        let pending=recheck_workspace_device(tx,&state.project,workspace,actor,device_owner,&aliases).await.map_err(internal_error)?;
        Ok(Completion::Commit((runner,pending)))
    },FastApiError::internal).await?;
    let published = pending.publish(&state.project).await;
    if let Some(target) = target {
        state
            .device_presence
            .disconnect_runner(target.user_id, &target.name)
            .await
            .map_err(|_| FastApiError::internal())?;
    }
    published.map_err(internal_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn device_aliases(
    tx: &mut impl MysqlTransaction,
    device: i64,
    owner: i32,
) -> Result<Vec<String>, FastApiError> {
    use wegent_device_identity::{
        DeviceKindRow, KINDS_DEVICE_QUERY, device_identity_ids, resolve_device_alias,
    };
    let devices: Vec<DeviceKindRow> = tx
        .fetch_all(KINDS_DEVICE_QUERY, (owner,))
        .await
        .map_err(internal_error)?;
    let Some(row) = devices.iter().find(|row| row.id == device) else {
        return Ok(Vec::new());
    };
    Ok(device_identity_ids(row)
        .into_iter()
        .filter(|id| resolve_device_alias(&devices, id).is_some_and(|r| r.id == device))
        .collect())
}

async fn legacy(
    tx: &mut impl MysqlTransaction,
    workspace: i64,
    device: i64,
    owner: i32,
    aliases: &[String],
) -> Result<(), FastApiError> {
    use wegent_backend_persistence::sql_support::quote_sql_literal as quote;
    if aliases.is_empty() {
        return Ok(());
    }
    let projects = workspace_project_ids(workspace);
    let aliases = aliases
        .iter()
        .map(|id| quote(id))
        .collect::<Vec<_>>()
        .join(",");
    let sql=format!("UPDATE loop_items p JOIN (SELECT DISTINCT a.cloud_project_id AS id FROM loop_items a
      WHERE a.resource_type='chat_agent' AND a.status='active' AND a.created_by_user_id={owner}
      AND a.device_id IN ({aliases}) AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
      AND COALESCE(a.metadata->>'$.authorization_version','') IN ('','0','false','null')
      AND a.cloud_project_id IN ({projects})
      AND NOT EXISTS (SELECT 1 FROM resource_members g WHERE g.resource_type='Device' AND g.resource_id={device}
      AND ((g.entity_type='workspace' AND g.entity_id='{workspace}') OR (g.entity_type='project'
      AND g.entity_id=a.cloud_project_id COLLATE utf8mb4_unicode_ci
      AND CAST(g.entity_id AS BINARY)=CAST(a.cloud_project_id AS BINARY)))
      AND (g.status<>'approved' OR g.`role` NOT IN ('Owner','Maintainer','Developer')))) affected ON affected.id=p.id
      SET p.metadata=JSON_SET(COALESCE(p.metadata,JSON_OBJECT()),'$.legacy_device_revocations',JSON_ARRAY_APPEND(COALESCE(p.metadata->'$.legacy_device_revocations',JSON_ARRAY()),'$',{device})),
      p.version=p.version+1,p.updated_at=NOW()
      WHERE p.resource_type='project' AND p.status='active' AND COALESCE(JSON_CONTAINS(p.metadata,'{device}','$.legacy_device_revocations'),0)=0");
    tx.execute(sql, ()).await.map_err(internal_error)?;
    Ok(())
}

#[test]
fn workspace_runner_routes_registered() {
    let routes = crate::registered_routes();
    for (path, method) in [
        ("/api/v1/workspaces/:workspace_id/runners", 32),
        (
            "/api/v1/workspaces/:workspace_id/runners/:environment_id",
            1,
        ),
        (
            "/api/v1/workspaces/:workspace_id/execution-environments/:device_id",
            1,
        ),
    ] {
        assert!(
            routes.iter().any(|(p, m)| *p == path && m & method != 0),
            "{path}"
        );
    }
}
