// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError as Error;
use crate::permissions::EntityResolvers;
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use brz_redis::RedisService;
use serde_json::{Value, json};
use wegent_identity::flexible_auth::FlexibleUser;

struct Create {
    name: String,
    namespace: String,
    description: String,
    is_default: bool,
}

fn parse(body: &Value) -> Result<Create, Error> {
    let mut errors = vec![];
    let mut field = |key: &str, default: Option<&str>, min: usize, max: usize| {
        let loc = json!(["body", key]);
        let v = match body.get(key) {
            None => {
                if let Some(s) = default {
                    return s.to_owned();
                }
                errors
                    .push(json!({"type":"missing","loc":loc,"msg":"Field required","input":body}));
                return String::new();
            }
            Some(v) => v,
        };
        let Some(s) = v.as_str() else {
            errors.push(json!({"type":"string_type","loc":loc,"msg":"Input should be a valid string","input":v}));
            return String::new();
        };
        let len = s.chars().count();
        if len < min {
            errors.push(json!({"type":"string_too_short","loc":loc,"msg":"String should have at least 1 character","input":s,"ctx":{"min_length":1}}));
        }
        if len > max {
            errors.push(json!({"type":"string_too_long","loc":loc,"msg":format!("String should have at most {max} characters"),"input":s,"ctx":{"max_length":max}}));
        }
        s.to_owned()
    };
    let name = field("name", None, 1, 100);
    let description = field("description", Some(""), 0, 20000);
    let namespace = field("namespace", Some("default"), 1, 100);
    let is_default = match body.get("is_default") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(v) => match v
            .as_str()
            .map(str::to_lowercase)
            .unwrap_or_else(|| v.to_string())
            .as_str()
        {
            "yes" | "true" | "1" | "on" | "y" | "t" => true,
            "no" | "false" | "0" | "off" | "n" | "f" => false,
            _ => {
                errors.push(json!({"type":"bool_parsing","loc":["body","is_default"],"msg":"Input should be a valid boolean, unable to interpret input","input":v}));
                false
            }
        },
    };
    if !errors.is_empty() {
        return Err(Error::request_validation(errors));
    }
    Ok(Create {
        name,
        description,
        is_default: is_default && namespace == "default",
        namespace,
    })
}

#[derive(FromMysqlRow)]
struct Dates {
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
}

#[brz_http_server::post("/api/v1/workspaces")]
async fn create_workspace(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, Error> {
    let args = parse(&body)?;
    let owner = user.id;
    if args.namespace != "default"
        && !crate::permissions::check_group_permission_for_names(
            mysql,
            resolvers,
            redis.as_ref(),
            i64::from(owner),
            std::slice::from_ref(&args.namespace),
            "Developer",
        )
        .await
        .map_err(|_| Error::internal())?
        .get(&args.namespace)
        .copied()
        .unwrap_or(false)
    {
        return Err(Error::detail(
            StatusCode::FORBIDDEN,
            "Insufficient permission to create a Workspace in this Group",
        ));
    }
    let public_id = crate::socketio::project_chat_messages::uuid4();
    let doc = json!({
        "apiVersion":"agent.wecode.io/v1", "kind":"CollaborationWorkspace",
        "metadata":{"name":args.name,"namespace":args.namespace,"publicId":public_id,"createdByUserId":owner},
        "spec":{"description":args.description,"isDefault":args.is_default,"executionEnvironment":{}},
        "status":{"state":"active","version":1}
    });
    let (id, dates) = mysql
        .with_transaction(async |tx| {
            let id = tx.execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
             VALUES (?,'CollaborationWorkspace',?,?,?,TRUE,NOW(),NOW())",
            (owner,args.name.as_str(),args.namespace.as_str(),Json(doc))
        ).await?.last_insert_id;
            if args.is_default {
                tx.execute(
                    "UPDATE kinds SET json=JSON_SET(json,'$.spec.isDefault',CAST('false' AS JSON),
                    '$.status.version',COALESCE(JSON_EXTRACT(json,'$.status.version'),1)+1),
                    updated_at=NOW()
                 WHERE user_id=? AND namespace='default' AND kind='CollaborationWorkspace'
                    AND is_active=TRUE AND id<>? AND JSON_EXTRACT(json,'$.spec.isDefault')=TRUE",
                    (owner, id),
                )
                .await?;
            }
            tx.execute(
            "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,
                `role`,status,requested_at,created_at,updated_at)
             VALUES ('Workspace',?,'user',?,?,'Maintainer','approved',NOW(),NOW(),NOW())",
            (id,owner.to_string(),owner)
        ).await?;
            let dates: Dates = tx
                .fetch_one("SELECT created_at,updated_at FROM kinds WHERE id=?", (id,))
                .await?;
            Ok((id, dates))
        })
        .await
        .map_err(|e| {
            if matches!(e.database_code(), Some(1062 | 1452)) {
                Error::detail(StatusCode::CONFLICT, "Workspace could not be created")
            } else {
                tracing::error!(%e,"workspace creation failed");
                Error::internal()
            }
        })?;
    let result = json!({
        "id":id.to_string(),"public_id":public_id,"name":args.name,"description":args.description,
        "namespace":args.namespace,"created_by_user_id":owner,"owner_user_id":owner,
        "access_role":"Owner","member_count":1,"project_count":0,"agent_count":0,
        "execution_environment_count":0,
        "execution_environment":{"workspace_policy":"git_worktree","repositories":[],"setup_steps":[],"fingerprint":"","devices":{}},
        "is_default":args.is_default,"is_system_default":false,"status":"active","version":1,
        "created_at":dates.created_at,"updated_at":dates.updated_at
    });
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&result).map_err(|_| Error::internal())?,
    )
    .content_type("application/json"))
}

#[test]
fn validate_create_before_persisting() {
    let error = parse(&json!({})).err().unwrap().body_json();
    assert_eq!(error["errors"][0]["loc"], json!(["body", "name"]));
    assert!(
        !parse(&json!({"name":"team","namespace":"team","is_default":true}))
            .unwrap()
            .is_default
    );
    assert!(
        parse(&json!({"name":"home","is_default":true}))
            .unwrap()
            .is_default
    );
}
