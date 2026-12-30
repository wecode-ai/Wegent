// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError as Error, ProjectState, fields, provider, request};
use crate::{
    cloud_projects::{cloud_project_not_found, collaboration_access, internal_error},
    project_store::{insert, new_uuid},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{Json, MysqlError, MysqlTransaction};
use serde_json::{Value, json};
use wegent_identity::flexible_auth::FlexibleUser;

struct Create {
    name: String,
    key: Option<String>,
    workspace: Option<i64>,
    public_role: Option<String>,
    description: String,
    metadata: Value,
}

fn parse(body: &Value, jwt: &str) -> Result<Create, Error> {
    let name = body.get("name").ok_or_else(|| {
        Error::request_validation(
            json!([{"type":"missing","loc":["body","name"],"msg":"Field required","input":body}]),
        )
    })?;
    let name = request::required_string(&["name"], Some(name))?;
    if name.chars().count() > 100 {
        return Err(request::value_error(
            "String should have at most 100 characters",
        ));
    }
    let description =
        request::string_value("description", body.get("description").unwrap_or(&json!("")))?
            .to_owned();
    let key = if body["project_key"].is_null() {
        None
    } else {
        let key = request::string_value("project_key", &body["project_key"])?;
        if !(2..=16).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(request::value_error("Invalid project key"));
        }
        Some(key.to_ascii_uppercase())
    };
    let workspace = match &body["workspace_id"] {
        Value::Null => None,
        v => Some(
            v.as_i64()
                .or_else(|| v.as_str()?.parse().ok())
                .filter(|id| *id > 0)
                .ok_or_else(|| request::value_error("Invalid workspace ID"))?,
        ),
    };
    let choice = |key: &str, values: &[&str]| {
        request::literal(key, body.get(key).unwrap_or(&json!(values[0])), values)
    };
    let mode = choice("membership_mode", &["inherit", "restricted"])?;
    let task = choice(
        "task_provider",
        &["local", "github", "gitlab", "dingtalk_aitable"],
    )?;
    let security = choice("default_issue_security", &["open", "related"])?;
    if task == "dingtalk_aitable" && security != "open" {
        return Err(request::value_error(
            "DingTalk table records use DingTalk permissions",
        ));
    }
    let config = body.get("provider_config").cloned().unwrap_or(json!({}));
    let config = provider::normalize_provider_config(
        &task,
        config
            .as_object()
            .ok_or_else(|| request::value_error("Invalid provider config"))?,
    )
    .map_err(|e| request::value_error(&e))?;
    let config = provider::store_provider_config(&task, &config, None, jwt)
        .map_err(|e| Error::detail(StatusCode::UNPROCESSABLE_ENTITY, e))?;
    let access = &body["public_access"];
    let public_role = if choice("visibility", &["private", "public"])? == "public" {
        if access.is_null() {
            Some("Viewer".to_owned())
        } else {
            fields::public_access_value(access)?["role"]
                .as_str()
                .map(str::to_owned)
        }
    } else if !access.is_null() {
        return Err(request::value_error(
            "Private projects cannot grant public access",
        ));
    } else {
        None
    };
    let board = fields::board_config_value(&json!({}))?;
    Ok(Create {
        name,
        key,
        workspace,
        public_role,
        description,
        metadata: json!({"membership_mode":mode,"project_store":"backend","task_provider":task,"provider_config":config,"default_issue_security":security,"tags":[],"board_config":board}),
    })
}

fn invalid(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.into(),
    }
}

async fn workspace(
    tx: &mut impl MysqlTransaction,
    requested: Option<i64>,
    owner: i32,
) -> Result<i64, MysqlError> {
    let entity = owner.to_string();
    let (id, role, member) = if let Some(id) = requested {
        let access: Option<(String, Option<String>)> = tx
            .fetch_optional(
                "SELECT IF(k.user_id=?, 'Owner',m.`role`), m.status FROM kinds k
             LEFT JOIN resource_members m ON m.resource_type='Workspace' AND m.resource_id=k.id
                AND m.entity_type='user' AND m.entity_id=?
             WHERE k.kind='CollaborationWorkspace' AND k.is_active=TRUE AND k.id=?
               AND (k.user_id=? OR m.status='approved') LIMIT 1 FOR UPDATE",
                (owner, entity.as_str(), id, owner),
            )
            .await?;
        let (role, status) = access.ok_or_else(|| invalid("Workspace not found"))?;
        if !matches!(role.as_str(), "Owner" | "Maintainer" | "Developer") {
            return Err(invalid("Insufficient permission"));
        }
        (id, "Developer", status.map(|status| (status, role)))
    } else {
        let _: i64 = tx
            .fetch_one("SELECT id FROM users WHERE id=? FOR UPDATE", (owner,))
            .await?;
        let existing:Option<i64>=tx.fetch_optional("SELECT id FROM kinds WHERE user_id=? AND namespace='default' AND kind='CollaborationWorkspace' AND is_active=TRUE AND JSON_EXTRACT(json,'$.spec.isSystemDefault')=TRUE ORDER BY updated_at DESC LIMIT 1",(owner,)).await?;
        let id = if let Some(id) = existing {
            id
        } else {
            let doc = json!({"apiVersion":"agent.wecode.io/v1","kind":"CollaborationWorkspace","metadata":{"name":"默认空间","namespace":"default","publicId":new_uuid(),"createdByUserId":owner},"spec":{"description":"","isDefault":true,"isSystemDefault":true,"executionEnvironment":{}},"status":{"state":"active","version":1}});
            tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.isDefault',CAST('false' AS JSON),'$.status.version',COALESCE(JSON_EXTRACT(json,'$.status.version'),1)+1), updated_at=NOW() WHERE user_id=? AND namespace='default' AND kind='CollaborationWorkspace' AND is_active=TRUE AND JSON_EXTRACT(json,'$.spec.isDefault')=TRUE",(owner,)).await?;
            tx.execute("INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'CollaborationWorkspace','默认空间','default',?,TRUE,NOW(),NOW())",(owner,Json(doc))).await?.last_insert_id as i64
        };
        let member: Option<(String, String)> = tx
            .fetch_optional(
                "SELECT status, `role` FROM resource_members WHERE resource_type='Workspace'
             AND resource_id=? AND entity_type='user' AND entity_id=? FOR UPDATE",
                (id, entity.as_str()),
            )
            .await?;
        (id, "Maintainer", member)
    };
    // A duplicate-key upsert can lock the primary-key end gap before the
    // project grants are inserted. Use the membership locked above instead.
    if let Some((status, current_role)) = member {
        let promote = role == "Maintainer" && current_role != role;
        if status != "approved" || promote {
            tx.execute(
                "UPDATE resource_members SET status='approved', `role`=IF(?, 'Maintainer', `role`)
                 WHERE resource_type='Workspace' AND resource_id=? AND entity_type='user' AND entity_id=?",
                (promote, id, entity.as_str()),
            ).await?;
        }
    } else {
        tx.execute(
            "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,`role`,status,requested_at,created_at,updated_at)
             VALUES ('Workspace',?,'user',?,?,?,'approved',NOW(),NOW(),NOW())",
            (id, entity.as_str(), owner, role),
        ).await?;
    }
    Ok(id)
}

async fn project_key_exists(tx: &mut impl MysqlTransaction, key: &str) -> Result<bool, MysqlError> {
    let found: Option<i64> = tx
        .fetch_optional(
            "SELECT 1 FROM loop_items WHERE resource_type='project' AND project_key=? LIMIT 1",
            (key,),
        )
        .await?;
    Ok(found.is_some())
}

async fn key(tx: &mut impl MysqlTransaction, name: &str) -> Result<String, MysqlError> {
    let mut prefix = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect::<String>()
        .to_ascii_uppercase();
    if prefix.is_empty() {
        prefix = "PRJ".into()
    }
    for _ in 0..10 {
        let key = format!("{prefix}{}", new_uuid()[..6].to_ascii_uppercase());
        if !project_key_exists(tx, &key).await? {
            return Ok(key);
        }
    }
    Err(invalid("Could not generate project key"))
}

#[brz_http_server::post("/api/v1/projects",group=project_coordination)]
async fn create_project(
    #[inject(state)] state: &ProjectState,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, Error> {
    project_created(state, user, body).await
}

#[brz_http_server::post("/api/v1/cloud-projects",group=project_coordination)]
async fn create_cloud_project(
    #[inject(state)] state: &ProjectState,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, Error> {
    project_created(state, user, body).await
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/projects", group = project_coordination)]
async fn create_workspace_project(
    #[inject(state)] state: &ProjectState,
    #[auth] user: FlexibleUser,
    workspace_id: &str,
    body: Value,
) -> Result<Response, Error> {
    let workspace_id = crate::cloud_projects::read::parse_path_id("workspace_id", workspace_id)?;
    let mut input = body;
    let fields = input
        .as_object_mut()
        .ok_or_else(|| request::value_error("Invalid project"))?;
    fields.insert("workspace_id".into(), json!(workspace_id));
    project_created(state, user, input).await
}

async fn project_created(
    state: &ProjectState,
    user: FlexibleUser,
    body: Value,
) -> Result<Response, Error> {
    let result = create_for_user(state, &user.0, &body).await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&result).map_err(|_| Error::internal())?,
    )
    .content_type("application/json"))
}
pub async fn create_for_user(
    state: &ProjectState,
    user: &wegent_identity::auth::UserRow,
    body: &Value,
) -> Result<Value, Error> {
    let args = parse(body, &state.jwt_key)?;
    let owner = user.id;
    let id = create_in_db(&state.mysql, owner, args).await.map_err(|e| {
        if let MysqlError::InvalidQuery { reason } = &e {
            match reason.as_str() {
                "Workspace not found" => return Error::detail(StatusCode::NOT_FOUND, reason),
                "Insufficient permission" => return Error::detail(StatusCode::FORBIDDEN, reason),
                "Could not generate project key" => {
                    return Error::detail(StatusCode::SERVICE_UNAVAILABLE, reason);
                }
                _ => {}
            }
        }
        if matches!(e.database_code(), Some(1062 | 1452)) {
            return Error::detail(StatusCode::CONFLICT, "Cloud project could not be created");
        }
        internal_error(e)
    })?;
    let project = collaboration_access::authorized_project_on(&mut &state.mysql, owner, id)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let result = project.response(owner, &user.user_name);
    serde_json::to_value(result).map_err(|_| Error::internal())
}

async fn create_in_db(
    mysql: &brz_mysql::MysqlService,
    owner: i32,
    args: Create,
) -> Result<i64, MysqlError> {
    mysql.with_transaction(async |tx| {
        let parent=workspace(tx,args.workspace,owner).await?;
        let key=match args.key{Some(k)=>k,None=>key(tx,&args.name).await?};
        let uuid=new_uuid();
        let project=insert(tx,"project",json!({"public_id":uuid,"project_key":key,"name":args.name,"description":args.description,"created_by_user_id":owner,"storage_prefix":format!("projects/{uuid}"),"status":"active","metadata":args.metadata})).await?;
        let id=project.parse::<i64>().map_err(|_|invalid("Invalid project ID"))?;
        let mut grants=vec![("workspace",parent.to_string(),0,"Owner",owner),("user",owner.to_string(),owner,"Maintainer",0)];
        if let Some(role)=args.public_role.as_deref(){grants.push(("authenticated_users","*".into(),0,role,owner))}
        for (entity,entity_id,user_id,role,inviter) in grants{
            tx.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at) VALUES ('CloudProject',?,?,?,?,?,'approved',?,NOW(),NOW(),NOW())",(id,entity,entity_id,user_id,role,inviter)).await?;
        }
        Ok(id)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_projects_routes_are_registered() {
        let routes = crate::registered_routes();
        for method in [1 << 1, 1 << 5] {
            assert!(routes.iter().any(|(path, methods)| *path
                == "/api/v1/workspaces/:workspace_id/projects"
                && methods & method != 0));
        }
    }

    #[test]
    fn validate_project_create() {
        assert!(parse(&json!({}), "").is_err());
        assert!(parse(&json!({"name":"A","public_access":{}}), "").is_err());
        let args = parse(
            &json!({"name":"A","visibility":"public","project_key":"aa"}),
            "",
        )
        .unwrap();
        assert_eq!(args.public_role.as_deref(), Some("Viewer"));
        assert_eq!(args.key.as_deref(), Some("AA"));
        assert_eq!(args.metadata["membership_mode"], "inherit");
    }
}

#[cfg(test)]
#[path = "create_mysql_tests.rs"]
mod mysql_tests;
