// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlTransactionService;
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

const LIVE: &str =
    "(deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";

fn db(error: brz_mysql::MysqlError) -> FastApiError {
    listing_error("runtime profile write", error)
}
fn invalid(message: impl Into<String>) -> FastApiError {
    FastApiError::unprocessable_entity(message)
}
fn conflict(message: &str) -> FastApiError {
    FastApiError::conflict(message)
}

#[brz_http_server::post("/api/v1/runtime-profiles")]
async fn create(
    #[inject(state)] state: &DevicesState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let view = save(state, user.id, None, body).await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&view).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[brz_http_server::patch("/api/v1/runtime-profiles/:profile_id")]
async fn patch(
    #[inject(state)] state: &DevicesState,
    profile_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<RuntimeProfileView, FastApiError> {
    save(state, user.id, Some(profile_id), body).await
}

fn normalize(mut body: Value, creating: bool) -> Result<Value, FastApiError> {
    let fields = body
        .as_object_mut()
        .ok_or_else(|| invalid("Invalid runtime profile"))?;
    for (alias, key) in [
        ("executionEnvironment", "execution_environment"),
        ("executionDeviceId", "execution_device_id"),
        ("modelType", "model_type"),
        ("modelOptions", "model_options"),
        ("workspacePolicy", "workspace_policy"),
    ] {
        if let Some(value) = fields.remove(alias) {
            fields.insert(key.into(), value);
        }
    }
    for (key, max) in [("name", 100), ("execution_device_id", 100), ("model", 255)] {
        let Some(value) = fields.get(key).filter(|v| !v.is_null()) else {
            if creating && (key != "model" || fields.contains_key(key)) {
                return Err(invalid(format!("Invalid {key}")));
            }
            continue;
        };
        let text = value
            .as_str()
            .ok_or_else(|| invalid(format!("Invalid {key}")))?;
        if (text.is_empty() && !(creating && key == "model")) || text.chars().count() > max {
            return Err(invalid(format!("Invalid {key}")));
        }
    }
    if creating && body["execution_environment"].is_null() {
        return Err(invalid("Execution environment required"));
    }
    if !creating && body["version"].as_i64().is_none_or(|v| v < 1) {
        return Err(invalid("Invalid version"));
    }
    for (key, allowed) in [
        ("model_type", &["public", "user", "group", "runtime"][..]),
        ("workspace_policy", &["project", "git_worktree"]),
        ("execution_environment", &["local", "cloud"]),
        ("status", &["archived", "active"]),
    ] {
        if !body[key].is_null() && !body[key].as_str().is_some_and(|s| allowed.contains(&s)) {
            return Err(invalid(format!("Invalid {key}")));
        }
    }
    if let Some(options) = body
        .get("model_options")
        .filter(|v| creating || !v.is_null())
        && !options
            .as_object()
            .is_some_and(|map| map.values().all(Value::is_string))
    {
        return Err(invalid("Invalid model options"));
    }
    Ok(body)
}

async fn owned(
    tx: &mut MysqlTransactionService,
    id: &str,
    user: i32,
) -> Result<RuntimeProfileRow, FastApiError> {
    tx.fetch_optional(format!("SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE id=? AND user_id=? AND resource_type='runtime_profile' AND {LIVE} FOR UPDATE"),(id,user)).await.map_err(db)?.ok_or_else(||FastApiError::not_found("Runtime profile not found"))
}

async fn save(
    state: &DevicesState,
    user: i32,
    profile: Option<&str>,
    body: Value,
) -> Result<RuntimeProfileView, FastApiError> {
    let input = normalize(body, profile.is_none())?;
    let id = profile.map(str::to_owned).unwrap_or_else(numeric_id);
    transaction_outcome::run(&state.mysql,async |tx|{
        let old=if profile.is_some(){Some(owned(tx,&id,user).await?)}else{None};
        if old.as_ref().is_some_and(|row|Some(row.version)!=input["version"].as_i64()){return Err(conflict("Runtime profile changed"));}
        let mut metadata=old.as_ref().and_then(|row|row.metadata.as_ref()).map(|v|v.0.to_value()).filter(Value::is_object)
            .unwrap_or_else(||json!({"model":"","model_type":null,"model_options":{},"workspace_policy":"git_worktree"}));
        let environment=input["execution_environment"].as_str().or_else(||metadata["execution_environment"].as_str()).unwrap_or("local").to_owned();
        for key in ["execution_environment","model","model_type","model_options","workspace_policy"]{
            if let Some(value)=input.get(key){metadata[key]=value.clone();}
        }
        let device=input["execution_device_id"].as_str().or_else(||old.as_ref()?.device_id.as_deref()).unwrap_or_default();
        let device_name = wegent_device_identity::runtime_target::validate(tx,user,&environment,device,&metadata).await.map_err(db)?.map_err(invalid)?;
        if device_name.is_some() || old.as_ref().and_then(|row|row.device_id.as_deref()) != Some(device) {
            metadata["device_name"] = json!(device_name);
        }
        let name=input["name"].as_str().map(str::trim);
        if old.is_some(){
            tx.execute("UPDATE loop_items SET name=COALESCE(?,name),title=COALESCE(?,title),device_id=?,metadata=?,status=COALESCE(?,status),updated_by_user_id=?,version=version+1,updated_at=NOW() WHERE id=?",
                (name,name,device,Json(metadata),input["status"].as_str(),user,id.as_str())).await.map_err(db)?;
        }else{
            let name=name.ok_or_else(||invalid("Name required"))?;
            tx.execute("INSERT INTO loop_items (id,resource_type,name,title,description,user_id,created_by_user_id,updated_by_user_id,device_id,metadata,status,version,created_at,updated_at)
                VALUES (?,'runtime_profile',?,?,'',?,?,?,?,?,'active',1,NOW(),NOW())",(id.as_str(),name,name,user,user,user,device,Json(metadata))).await.map_err(db)?;
        }
        Ok(Completion::Commit(to_view(&owned(tx,&id,user).await?)))
    },FastApiError::internal).await
}

#[derive(serde::Deserialize)]
struct DeleteQuery {
    version: Option<i64>,
}

#[brz_http_server::delete("/api/v1/runtime-profiles/:profile_id")]
async fn delete(
    #[inject(state)] state: &DevicesState,
    profile_id: &str,
    query: brz_http_server::Query<DeleteQuery>,
    #[auth] user: SessionUser,
) -> Result<Response, FastApiError> {
    transaction_outcome::run(&state.mysql,async |tx|{
        let row = owned(tx,profile_id,user.id).await?;
        if query.version.is_some_and(|version| version != row.version) {
            return Err(conflict("Runtime profile changed"));
        }
        let bound:Option<i64>=tx.fetch_optional(format!("SELECT 1 FROM loop_items WHERE parent_id=? AND resource_type='runtime_binding' AND status='active' AND {LIVE} LIMIT 1"),(profile_id,)).await.map_err(db)?;
        if bound.is_some(){return Err(conflict("Runtime profile is still a project default"));}
        let used:Option<i64>=tx.fetch_optional(format!("SELECT 1 FROM loop_items WHERE created_by_user_id=? AND resource_type='chat_agent' AND metadata->>'$.default_runtime_profile_id'=? AND {LIVE} LIMIT 1"),(user.id,profile_id)).await.map_err(db)?;
        if used.is_some(){return Err(conflict("Runtime profile is still used by a robot"));}
        tx.execute("UPDATE loop_items SET status='archived',deleted_at=UTC_TIMESTAMP(),updated_at=NOW(),updated_by_user_id=?,version=version+1 WHERE id=?",(user.id,profile_id)).await.map_err(db)?;
        Ok(Completion::Commit(()))
    },FastApiError::internal).await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[test]
fn runtime_profile_mutation_routes() {
    let routes = crate::registered_routes();
    for (path, expected) in [
        ("/api/v1/runtime-profiles", 1 << 5),
        ("/api/v1/runtime-profiles/:profile_id", 1 | (1 << 4)),
    ] {
        let bits = routes
            .iter()
            .filter(|(p, _)| *p == path)
            .fold(0, |b, (_, m)| b | m);
        assert_eq!(bits & expected, expected, "{path}");
    }
}
