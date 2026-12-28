// SPDX-License-Identifier: Apache-2.0
use super::{WorkspaceBody, workspace_crd};
use crate::{
    WorkspaceState,
    http_compat::FastApiError as Error,
    workspace_detail::workspace_body,
    workspace_members::{check_locked_role, internal_error, workspace_not_found},
    workspace_request_body::resource_id,
};
use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::flexible_auth::FlexibleUser;

#[derive(serde::Deserialize)]
struct Version {
    version: Option<i64>,
}

#[derive(serde::Deserialize)]
struct Edit {
    name: Option<String>,
    description: Option<String>,
    is_default: Option<bool>,
    execution_environment: Option<Value>,
}

enum Mutation {
    Edit(Edit),
    Transfer(i64),
    Archive,
}

#[derive(FromMysqlRow)]
struct Locked {
    user_id: i32,
    name: String,
    namespace: String,
    json: Json<Value>,
}

fn invalid(message: &'static str) -> Error {
    Error::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn conflict(message: &'static str) -> Error {
    Error::detail(StatusCode::CONFLICT, message)
}

#[brz_http_server::patch("/api/v1/workspaces/:workspace_id")]
async fn edit_workspace(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<WorkspaceBody, Error> {
    let version = resource_id(&body, "version")?;
    let edit: Edit =
        serde_json::from_value(body).map_err(|_| invalid("Invalid Workspace update"))?;
    if edit.name.is_none()
        && edit.description.is_none()
        && edit.is_default.is_none()
        && edit.execution_environment.is_none()
    {
        return Err(invalid("Workspace update must change at least one field"));
    }
    if edit
        .name
        .as_ref()
        .is_some_and(|s| s.is_empty() || s.chars().count() > 100)
        || edit
            .description
            .as_ref()
            .is_some_and(|s| s.chars().count() > 20000)
    {
        return Err(invalid("Invalid Workspace name or description"));
    }
    mutate(state, workspace_id, user.id, version, Mutation::Edit(edit)).await?;
    workspace_body(&state.mysql, workspace_id, user.id).await
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/transfer-ownership")]
async fn transfer_workspace(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<WorkspaceBody, Error> {
    let target = resource_id(&body, "user_id")?;
    let version = resource_id(&body, "version")?;
    mutate(
        state,
        workspace_id,
        user.id,
        version,
        Mutation::Transfer(target),
    )
    .await?;
    workspace_body(&state.mysql, workspace_id, user.id).await
}

#[brz_http_server::delete("/api/v1/workspaces/:workspace_id")]
async fn archive_workspace(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    query: Query<Version>,
) -> Result<Response, Error> {
    let version = query
        .version
        .ok_or_else(|| invalid("Workspace version required"))?;
    mutate(state, workspace_id, user.id, version, Mutation::Archive).await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn mutate(
    state: &WorkspaceState,
    id: i64,
    caller: i32,
    version: i64,
    mutation: Mutation,
) -> Result<(), Error> {
    let required = if matches!(mutation, Mutation::Edit(_)) {
        "Maintainer"
    } else {
        "Owner"
    };

    transaction_outcome::run(&state.mysql,async |tx|{
        let mut row:Locked=tx.fetch_optional("SELECT user_id,name,namespace,json FROM kinds WHERE id=? AND kind='CollaborationWorkspace' AND is_active=1 FOR UPDATE",(id,)).await.map_err(internal_error)?.ok_or_else(workspace_not_found)?;
        check_locked_role(tx,id,row.user_id,caller,required).await?;
        let current=workspace_crd(&row.json.0);
        if current.version!=version{return Err(conflict("Workspace changed"));}
        let active=!matches!(mutation,Mutation::Archive);
        match mutation {
            Mutation::Edit(edit)=>apply_edit(tx,id,&mut row,edit,current.is_default).await?,
            Mutation::Transfer(target)=>transfer(tx,id,&mut row,target).await?,
            Mutation::Archive=>{
                ensure_empty(tx,id).await?;
                row.json.0["spec"]["isDefault"]=json!(false);
            }
        }
        row.json.0["status"]=json!({"version":version+1,"state":if active{"active"}else{"archived"}});
        tx.execute("UPDATE kinds SET user_id=?,name=?,json=?,is_active=?,updated_at=NOW() WHERE id=?",
            (row.user_id,row.name,row.json,active,id)).await.map_err(|e|if e.is_duplicate_key(){conflict("Workspace already exists")}else{internal_error(e)})?;
        Ok(Completion::Commit(()))
    },Error::internal).await
}

async fn ensure_empty(tx: &mut impl MysqlTransaction, id: i64) -> Result<(), Error> {
    let active:Option<i64>=tx.fetch_optional("SELECT 1 FROM resource_members m JOIN loop_items p ON p.id=CAST(m.resource_id AS CHAR CHARACTER SET ascii)
        WHERE m.resource_type='CloudProject' AND m.entity_type='workspace' AND m.entity_id=? AND m.status='approved'
        AND p.resource_type='project' AND p.status='active' LIMIT 1 FOR UPDATE",(id.to_string(),)).await.map_err(internal_error)?;
    if active.is_some() {
        return Err(conflict(
            "Archive or move active Projects before archiving the Workspace",
        ));
    }
    Ok(())
}

async fn apply_edit(
    tx: &mut impl MysqlTransaction,
    id: i64,
    row: &mut Locked,
    edit: Edit,
    was_default: bool,
) -> Result<(), Error> {
    let default = edit.is_default.unwrap_or(was_default);
    if default {
        if row.namespace != "default" {
            return Err(invalid(
                "A Group Workspace cannot be the personal default Workspace",
            ));
        }
        tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.isDefault',CAST('false' AS JSON),'$.status.version',COALESCE(CAST(json->>'$.status.version' AS UNSIGNED),1)+1),updated_at=NOW()
            WHERE user_id=? AND namespace='default' AND kind='CollaborationWorkspace' AND is_active=1 AND id<>? AND json->'$.spec.isDefault'=TRUE",(row.user_id,id)).await.map_err(internal_error)?;
    }
    let doc = &mut row.json.0;
    doc["spec"]["isDefault"] = json!(default);
    if let Some(name) = edit.name {
        doc["metadata"]["name"] = json!(name);
        row.name = name;
    }
    if let Some(description) = edit.description {
        doc["spec"]["description"] = json!(description);
    }
    if let Some(environment) = edit.execution_environment {
        doc["spec"]["executionEnvironment"] =
            wegent_project_coordination::cloud_projects::prepare_workspace_environment(
                &environment,
                doc.pointer("/spec/executionEnvironment"),
            )?;
    }
    Ok(())
}

async fn transfer(
    tx: &mut impl MysqlTransaction,
    id: i64,
    row: &mut Locked,
    target: i64,
) -> Result<(), Error> {
    let target: Option<i32> = tx
        .fetch_optional(
            "SELECT id FROM users WHERE id=? AND is_active=1 FOR UPDATE",
            (target,),
        )
        .await
        .map_err(internal_error)?;
    let target = target.ok_or_else(|| Error::detail(StatusCode::NOT_FOUND, "User not found"))?;
    if target == row.user_id {
        return Err(conflict("User already owns the Workspace"));
    }
    let existing:Option<i64>=tx.fetch_optional("SELECT id FROM kinds WHERE user_id=? AND namespace=? AND kind='CollaborationWorkspace' AND name=? LIMIT 1",(target,row.namespace.as_str(),row.name.as_str())).await.map_err(internal_error)?;
    if existing.is_some() {
        return Err(conflict(
            "The new owner already has a Workspace with this name",
        ));
    }
    tx.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,`role`,status,requested_at,created_at,updated_at)
        VALUES ('Workspace',?,'user',?,?,'Maintainer','approved',NOW(),NOW(),NOW()),('Workspace',?,'user',?,?,'Maintainer','approved',NOW(),NOW(),NOW())
        ON DUPLICATE KEY UPDATE `role`='Maintainer',status='approved',updated_at=NOW()",
        (id,row.user_id.to_string(),row.user_id,id,target.to_string(),target)).await.map_err(internal_error)?;
    let doc = &mut row.json.0;
    if doc.pointer("/metadata/createdByUserId").is_none() {
        doc["metadata"]["createdByUserId"] = json!(row.user_id);
    }
    doc["spec"]["isDefault"] = json!(false);
    doc["spec"]["isSystemDefault"] = json!(false);
    row.user_id = target;
    Ok(())
}

#[test]
fn workspace_mutations_and_navigation_are_registered() {
    let routes = crate::registered_routes();
    for (suffix, expected) in [
        ("", (1 << 4) | 1),
        ("/navigation-context", 1 << 1),
        ("/transfer-ownership", 1 << 5),
        ("/members/:member_user_id", (1 << 4) | 1),
    ] {
        let path = format!("/api/v1/workspaces/:workspace_id{suffix}");
        let methods = routes
            .iter()
            .filter(|(p, _)| *p == path)
            .fold(0, |bits, (_, m)| bits | m);
        assert_eq!(methods & expected, expected, "{path}");
    }
}
