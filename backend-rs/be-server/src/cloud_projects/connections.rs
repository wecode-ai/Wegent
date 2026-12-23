// SPDX-License-Identifier: Apache-2.0
//! Project grants hold public resource identities only. Credentials stay on the owning device.
use super::{authorized_project, parse_project_id};
use crate::{
    auth::{RuntimeAccount, SessionUser},
    http_compat::FastApiError as Error,
    state::AppState,
};
use brz_http_server::StatusCode;
use brz_mysql::Json;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use wegent_project_coordination::project_store::id;

type Result<T> = std::result::Result<T, Error>;

fn invalid() -> Error {
    Error::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Select an exact connection resource",
    )
}

fn field<'a>(input: &'a Value, key: &str, limit: usize) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|v| {
            !v.trim().is_empty()
                && v.trim() == *v
                && v.len() <= limit
                && !v.chars().any(char::is_control)
        })
        .ok_or_else(invalid)
}

fn resource(input: &Value) -> Result<Value> {
    let provider = field(input, "providerId", 256)?;
    if provider == "wework/timer"
        || provider.starts_with("temporary-connection:")
        || !provider.contains('/')
        || input["id"] == "*"
        || !input["scope"].is_null()
    {
        return Err(invalid());
    }
    let mut result = json!({"providerId":provider,"profile":field(input,"profile",1024)?,
        "kind":field(input,"kind",128)?,"id":field(input,"id",2048)?,"name":field(input,"name",1024)?});
    for key in ["accountId", "collectionKey", "branch", "transport"] {
        if !input[key].is_null() {
            result[key] = json!(field(input, key, 512)?);
        }
    }
    // Preserve a connector's explicit object selection without persisting arbitrary
    // provider payloads. The connector verifies its canonical collection key.
    if let Some(selection) = input.get("monitoredObjects") {
        let objects = selection
            .as_array()
            .filter(|v| (1..=100).contains(&v.len()))
            .ok_or_else(invalid)?;
        for object in objects {
            if object.as_object().is_none_or(|row| row.len() != 2)
                || !object["number"]
                    .as_u64()
                    .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))
            {
                return Err(invalid());
            }
            field(object, "entityKind", 64)?;
        }
        field(&result, "collectionKey", 512)?;
        result["configurationSummary"] = json!(field(input, "configurationSummary", 4096)?);
        result["monitoredObjects"] = selection.clone();
    }
    Ok(result)
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/connections")]
async fn project_connections(
    #[inject(state)] state: &Arc<AppState>,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value> {
    manage(state, parse_project_id(project_id)?, user.id, body).await
}

pub(super) async fn manage(
    state: &AppState,
    project: i64,
    actor: i32,
    body: Value,
) -> Result<Value> {
    let Some((row, "Owner" | "Maintainer")) = authorized_project(&state.mysql, project, actor)
        .await
        .map_err(|_| Error::internal())?
    else {
        return Err(Error::forbidden("permission"));
    };
    if row.status == "archived" {
        return Err(Error::forbidden("permission"));
    }
    match body["action"].as_str() {
        Some("list") => {
            let after = body["after"].as_str().unwrap_or_default();
            let rows:Vec<(Json<Value>,)>=state.mysql.fetch_all(
                "SELECT JSON_OBJECT('id',id,'actor',actor,'device',device,'provider',provider,'name',resource->>'$.name','kind',resource->>'$.kind','allowSend',allow_send) FROM project_connections WHERE project_id=? AND id>? ORDER BY id LIMIT 51",
                (project,after)).await.map_err(|_|Error::internal())?;
            let more = rows.len() > 50;
            Ok(
                json!({"items":rows.into_iter().take(50).map(|(row,)|row.0).collect::<Vec<_>>(),"more":more}),
            )
        }
        Some("remove") => {
            state
                .mysql
                .execute(
                    "DELETE FROM project_connections WHERE project_id=? AND id=?",
                    (project, field(&body, "id", 64)?),
                )
                .await
                .map_err(|_| Error::internal())?;
            Ok(json!({"removed":true}))
        }
        Some("add") => add(state, project, actor, &body).await,
        _ => Err(invalid()),
    }
}

async fn add(state: &AppState, project: i64, actor: i32, body: &Value) -> Result<Value> {
    let device = field(body, "device", 128)?;
    let route = crate::device_identity::resolve_runtime_route_identity(
        &state.mysql,
        i64::from(actor),
        device,
    )
    .await
    .map_err(|_| Error::internal())?
    .ok_or_else(|| Error::forbidden("device"))?;
    let source = resource(&body["source"])?;
    let provider = field(&source, "providerId", 256)?;
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(
            json!([
                provider,
                source["profile"],
                source["kind"],
                source["id"],
                source["accountId"],
                source["collectionKey"]
            ])
            .to_string()
        )
    );
    let key = id();
    state.mysql.execute("INSERT INTO project_connections (id,project_id,actor,device,provider,fingerprint,resource,allow_send) VALUES(?,?,?,?,?,?,?,?)",
       (key.as_str(),project,actor,route.logical_device_id.as_str(),provider,fingerprint.as_str(),Json(&source),i32::from(body["allowSend"]==true)))
       .await.map_err(|e|if e.database_code()==Some(1062){Error::detail(StatusCode::CONFLICT,"Connection already granted")}else{Error::internal()})?;
    Ok(json!({"id":key}))
}

fn denied() -> Error {
    Error::forbidden("Connection unavailable for this task")
}

#[brz_http_server::get("/api/v1/runtime-tasks/project-connections")]
async fn runtime_connections(
    #[inject(state)] state: &Arc<AppState>,
    #[auth] user: RuntimeAccount,
    device_id: &str,
    task_id: &str,
    connection_execution: &str,
    connection_id: Option<&str>,
    connection_provider: Option<&str>,
    connection_after: Option<&str>,
    connection_only: Option<&str>,
) -> Result<Value> {
    let query = ConnectionQuery {
        id: connection_id,
        provider: connection_provider,
        after: connection_after,
        only: connection_only,
    };
    resolve(
        state,
        user.id,
        device_id,
        task_id,
        connection_execution,
        query,
    )
    .await
}

async fn resolve(
    state: &AppState,
    actor: i32,
    device: &str,
    task: &str,
    execution: &str,
    query: ConnectionQuery<'_>,
) -> Result<Value> {
    use crate::loop_tasks::loop_repository::task_binding_identity_statement;
    let route = crate::device_identity::resolve_runtime_route_identity(
        &state.mysql,
        i64::from(actor),
        device,
    )
    .await
    .map_err(|_| Error::internal())?
    .ok_or_else(denied)?;
    let (sql, args) = task_binding_identity_statement(
        actor,
        &[route.runtime_device_id, route.logical_device_id.clone()],
        task,
    );
    let (project_id, issue, user, bound_task): (String, Option<String>, i32, String) = state
        .mysql
        .fetch_optional(sql, args)
        .await
        .map_err(|_| Error::internal())?
        .ok_or_else(denied)?;
    let project = parse_project_id(&project_id)?;
    let issue = issue
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(denied)?;
    if bound_task != task || user != actor {
        return Err(denied());
    }
    let mut result = json!({"device_id":device,"task_id":task,"task_user_id":actor,
        "loop_item_id":issue,"cloud_project_id":project_id});
    if query.only == Some("task") {
        require_visible_issue(state, actor, project, issue).await?;
        result["loop_item"] = json!({"can_view_detail":true});
        return Ok(result);
    }
    let Some((row, role)) = authorized_project(&state.mysql, project, actor)
        .await
        .map_err(|_| Error::internal())?
    else {
        return Err(denied());
    };
    if row.status == "archived" {
        return Err(denied());
    }
    if !matches!(role, "Owner" | "Maintainer") {
        if query.id.is_none() && query.only.is_none() && query.provider.is_none() {
            result["project_connections"] = json!({"providers":[]});
            return Ok(result);
        }
        return Err(denied());
    }
    require_current_execution(state, issue, &project_id, actor, task, execution).await?;
    result["project_connections"] = query
        .fetch(state, project, actor, &route.logical_device_id)
        .await?;
    Ok(result)
}

async fn require_visible_issue(
    state: &AppState,
    actor: i32,
    project: i64,
    issue: &str,
) -> Result<()> {
    use crate::board_snapshot::repository::BoardSnapshotRepository;
    use crate::loop_tasks::{assignment_repository, assignments};
    let access = BoardSnapshotRepository::new(&state.mysql)
        .require_cloud_project_role(project, actor)
        .await
        .map_err(|_| Error::internal())?
        .ok_or_else(denied)?;
    let item = assignment_repository::loop_item_access(&state.mysql, issue)
        .await
        .map_err(|_| Error::internal())?
        .filter(|item| item.cloud_project_id == access.project.id)
        .ok_or_else(denied)?;
    if access.project.status == "archived"
        || !assignments::can_view_item(state, &access, &item, actor).await?
    {
        return Err(denied());
    }
    Ok(())
}

async fn require_current_execution(
    state: &AppState,
    issue: &str,
    project_id: &str,
    actor: i32,
    task: &str,
    execution: &str,
) -> Result<()> {
    // Bind the same pair on both indexed lookups. Legacy Issue and execution
    // tables can use different collations for their text identifiers.
    let latest: Option<(i64, i32, String, String)> = state.mysql.fetch_optional(
        "SELECT e.id,e.executor_owner_user_id,e.runtime_task_id,e.status FROM loop_item_executions e
         WHERE e.loop_item_id=? AND e.cloud_project_id=?
          AND EXISTS (SELECT 1 FROM loop_items i WHERE i.id=? AND i.cloud_project_id=?
           AND i.resource_type='task' AND (i.deleted_at IS NULL OR i.deleted_at IN
            ('1970-01-01 00:00:00','1970-01-01 00:00:01')))
         ORDER BY e.id DESC LIMIT 1", (issue,project_id,issue,project_id))
        .await.map_err(|_|Error::internal())?;
    let (run, owner, runtime_task, status) = latest.ok_or_else(denied)?;
    if run.to_string() != execution
        || owner != actor
        || task != runtime_task
        || matches!(status.as_str(), "cancelled" | "failed" | "rejected")
    {
        return Err(denied());
    }
    Ok(())
}

struct ConnectionQuery<'a> {
    only: Option<&'a str>,
    id: Option<&'a str>,
    provider: Option<&'a str>,
    after: Option<&'a str>,
}

impl ConnectionQuery<'_> {
    async fn fetch(
        &self,
        state: &AppState,
        project: i64,
        actor: i32,
        device: &str,
    ) -> Result<Value> {
        if let Some(key) = self.id {
            let row:Option<(Json<Value>,i32)>=state.mysql.fetch_optional(
                "SELECT resource,allow_send FROM project_connections WHERE id=? AND project_id=? AND actor=? AND device=?",
                (key,project,actor,device)).await.map_err(|_|Error::internal())?;
            let (source, send) = row.ok_or_else(denied)?;
            return Ok(json!({"id":key,"source":source.0,"allowSend":send==1}));
        }
        if let Some(provider) = self.provider {
            // sqlx decodes utf8mb4_bin projections as bytes. Keep comparison and
            // ordering binary, returning only the public identifier as text.
            let rows:Vec<(String,Json<Value>,i32)>=state.mysql.fetch_all(
                "SELECT CAST(id AS CHAR CHARACTER SET utf8mb4),resource,allow_send FROM project_connections WHERE project_id=? AND actor=? AND device=? AND provider=? AND id>? ORDER BY id LIMIT 51",
                (project,actor,device,provider,self.after.unwrap_or_default())).await.map_err(|_|Error::internal())?;
            let mut page = json!({"hasMore":rows.len()>50});
            if rows.len() > 50 {
                page["nextCursor"] = json!(rows[49].0);
            }
            page["items"] = Value::Array(
                rows.into_iter()
                    .take(50)
                    .map(|(id, source, send)| {
                        let mut source = source.0;
                        source["projectConnectionId"] = json!(id);
                        source["allowSend"] = json!(send == 1);
                        source
                    })
                    .collect(),
            );
            return Ok(page);
        }
        if let Some(only) = self.only {
            let granted: Option<(i32,)> = state.mysql.fetch_optional("SELECT 1 FROM project_connections WHERE project_id=? AND actor=? AND device=? AND provider=? LIMIT 1",(project,actor,device,only)).await.map_err(|_|Error::internal())?;
            granted.ok_or_else(denied)?;
            return Ok(json!({"providers":[only]}));
        }
        let providers:Vec<(String,)>=state.mysql.fetch_all(
            "SELECT CAST(provider AS CHAR CHARACTER SET utf8mb4) FROM project_connections WHERE project_id=? AND actor=? AND device=? GROUP BY provider",
            (project,actor,device)).await.map_err(|_|Error::internal())?;
        Ok(json!({"providers":providers.into_iter().map(|(id,)|id).collect::<Vec<_>>() }))
    }
}

#[cfg(test)]
pub(super) async fn verify_runtime_grant(state: &AppState, key: &str) {
    state.mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,loop_item_id,status,device_id,task_id,task_user_id,linked_by_user_id,linked_at,description,created_at,updated_at) VALUES ('grant-binding','execution','1001','issue-1','active','test-executor','test-task',7,7,NOW(),'',NOW(),NOW())",()).await.unwrap();
    state.mysql.execute("INSERT INTO loop_item_executions(id,loop_item_id,cloud_project_id,executor_owner_user_id,runtime_device_id,runtime_task_id,status,error_message,execution_payload) VALUES (991,'issue-1','1001',7,'test-executor','test-task','running','','{}')",()).await.unwrap();
    let query = || ConnectionQuery {
        id: Some(key),
        provider: None,
        after: None,
        only: None,
    };
    let access = resolve(state, 7, "test-executor", "test-task", "991", query())
        .await
        .unwrap();
    assert_eq!(access["project_connections"]["source"]["id"], "42");
    assert_eq!(access["project_connections"]["allowSend"], false);
    assert!(
        resolve(state, 7, "test-executor", "test-task", "992", query())
            .await
            .is_err()
    );
    assert!(
        resolve(state, 8, "test-executor", "test-task", "991", query())
            .await
            .is_err()
    );
    let task = ConnectionQuery {
        only: Some("task"),
        id: None,
        provider: None,
        after: None,
    };
    let bound = resolve(state, 7, "test-executor", "test-task", "991", task)
        .await
        .unwrap();
    assert_eq!(bound["loop_item"], json!({"can_view_detail":true}));
    assert!(bound.get("project_connections").is_none());
    for only in [None, Some("example/chat")] {
        let query = ConnectionQuery {
            only,
            id: None,
            provider: None,
            after: None,
        };
        let catalog = resolve(state, 7, "test-executor", "test-task", "991", query)
            .await
            .unwrap();
        assert_eq!(
            catalog["project_connections"]["providers"],
            json!(["example/chat"])
        );
    }
    let page = resolve(
        state,
        7,
        "test-executor",
        "test-task",
        "991",
        ConnectionQuery {
            id: None,
            provider: Some("example/chat"),
            after: None,
            only: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        page["project_connections"]["items"][0]["projectConnectionId"],
        key
    );
    use wegent_project_coordination::project_profile::allows_project_send;
    assert!(
        !allows_project_send(&state.mysql, "1001", 7, "test-executor")
            .await
            .unwrap()
    );
    state
        .mysql
        .execute(
            "UPDATE project_connections SET allow_send=1 WHERE id=?",
            (key,),
        )
        .await
        .unwrap();
    assert!(
        allows_project_send(&state.mysql, "1001", 7, "test-executor")
            .await
            .unwrap()
    );
    assert!(
        !allows_project_send(&state.mysql, "1001", 7, "other-device")
            .await
            .unwrap()
    );
    let updated = resolve(state, 7, "test-executor", "test-task", "991", query())
        .await
        .unwrap();
    assert_eq!(updated["project_connections"]["allowSend"], true);
    manage(state, 1001, 7, json!({"action":"remove","id":key}))
        .await
        .unwrap();
    assert!(
        resolve(state, 7, "test-executor", "test-task", "991", query())
            .await
            .is_err()
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn connections_route() {
        assert_eq!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(
                    |route| route.path == "/api/v1/runtime-tasks/project-connections"
                        && route.methods & (1 << 1) != 0
                )
                .count(),
            1
        );
        assert_eq!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(
                    |route| route.path == "/api/v1/cloud-projects/:project_id/connections"
                        && route.methods & (1 << 5) != 0
                )
                .count(),
            1
        );
    }
    #[test]
    fn grants_only_store_exact_public_resource_fields() {
        let mut input = json!({"providerId":"example/chat","profile":"p","kind":"room","id":"abc","name":"Room","accountId":"a"});
        let expected = input.clone();
        input["policy"] = json!({"automatic":true});
        input["credentials"] = json!({"test":1});
        input["boundary"] = json!(1);
        assert_eq!(resource(&input).unwrap(), expected);
        let mut selected = expected.clone();
        selected["monitoredObjects"] = json!([{"entityKind":"change_request","number":7}]);
        selected["collectionKey"] = json!("selected-7");
        selected["configurationSummary"] = json!("Change request #7");
        assert_eq!(resource(&selected).unwrap(), selected);
        selected["monitoredObjects"][0]["credentials"] = json!("hidden");
        assert!(resource(&selected).is_err());
        input["id"] = json!("*");
        assert!(resource(&input).is_err());
        input["id"] = json!("abc");
        input["providerId"] = json!("temporary-connection:x/test");
        assert!(resource(&input).is_err());
    }
}
