//! Versioned collaboration tools share a schema and preserve individual authority.

use super::*;
use sha2::{Digest, Sha256};

mod queries;
mod reads;
#[cfg(test)]
mod tests;
mod writes;

const SCHEMA: &str = include_str!("../../../../shared/protocol/wework_space_tools_v2.json");

pub(super) fn tools() -> &'static [Value] {
    static TOOLS: std::sync::LazyLock<Vec<Value>> = std::sync::LazyLock::new(|| {
        #[derive(Deserialize)]
        struct Schema {
            tools: Vec<Value>,
        }
        serde_json::from_str::<Schema>(SCHEMA)
            .expect("checked-in board schema")
            .tools
    });
    &TOOLS
}

pub(super) fn definition(name: &str) -> Option<&'static Value> {
    static INDEX: std::sync::LazyLock<crate::tool_schema::Index> =
        std::sync::LazyLock::new(|| crate::tool_schema::index(tools()));
    INDEX.get(name).copied()
}

pub(super) async fn discovered_projects(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
) -> Result<Value, String> {
    queries::discovery(runtime, context, &json!({})).await
}

pub(super) fn hash(value: &Value) -> String {
    fn canonical(value: &Value) -> Value {
        match value {
            Value::Object(values) => {
                let sorted = values
                    .iter()
                    .map(|(key, value)| (key.clone(), canonical(value)))
                    .collect::<BTreeMap<_, _>>();
                serde_json::to_value(sorted).expect("JSON object")
            }
            Value::Array(values) => Value::Array(values.iter().map(canonical).collect()),
            _ => value.clone(),
        }
    }
    format!(
        "{:x}",
        Sha256::digest(canonical(value).to_string().as_bytes())
    )
}

pub(super) fn owner(runtime: &TaskRuntime, context: &SpaceMcpRequestContext) -> String {
    hash(&json!([
        runtime.stand_in_store().path(),
        context.backend_url,
        context
            .principal_id
            .as_ref()
            .or(context.auth_token.as_ref()),
        context.grant.as_ref().map(|grant| json!([
            grant.task_id,
            grant.space_id,
            grant.item_id,
            grant.role
        ]))
    ]))
}

pub(super) fn device(context: &SpaceMcpRequestContext) -> Result<String, String> {
    context
        .current_device_id
        .clone()
        .or_else(|| {
            context
                .control
                .as_ref()
                .map(|control| control.device_id.clone())
        })
        .or_else(|| {
            context
                .grant
                .as_ref()
                .and_then(|grant| grant.device_id.clone())
        })
        .or_else(|| non_empty_env("WEGENT_APP_IPC_DEVICE_ID"))
        .or_else(|| non_empty_env("DEVICE_ID"))
        .ok_or_else(|| "Current Executor device identity is unavailable".into())
}

pub(super) async fn authorize(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    target: &Value,
    action: &str,
) -> Result<(), String> {
    let space = target.get("space").unwrap_or(target);
    let project = space["space_id"].as_str().ok_or("space_id is required")?;
    if space["project_store"] == "local" {
        if space["device_id"].as_str() != Some(device(context)?.as_str()) {
            return Err("scope_violation: target belongs to another device".into());
        }
        if project_space_ref(runtime, context, project)?["project_store"] != "local" {
            return Err("Project reference does not match its store".into());
        }
    } else if space["project_store"] != "backend" {
        return Err("Invalid project store".into());
    }
    if let Some(category) = board_tool_category(action) {
        if !grant_allows(context.grant.as_ref(), category) {
            return Err("scope_violation: delegated tool category denied".into());
        }
    }
    if let Some(grant) = context.grant.as_ref() {
        if let Some(bound_project) = grant.space_id.as_deref().filter(|_| grant.role.is_some()) {
            let catalogued = runtime.stand_in_store().get_project(bound_project);
            let bound_store = match (context.bound_project_store.as_deref(), &catalogued) {
                (Some(store), _) => store,
                (None, Ok(project)) => project.metadata["project_store"]
                    .as_str()
                    .ok_or("Project storage identity is unavailable")?,
                (None, Err(super::super::TaskRuntimeError::ProjectNotFound)) => "backend",
                (None, Err(error)) => return Err(error.to_string()),
            };
            if space["project_store"] != bound_store {
                return Err("scope_violation: target belongs to another project store".into());
            }
        }
        let arguments = json!({"space_id":project,"item_id":target.get("item_id")});
        if let Some(error) = context_scope_error(grant, &arguments) {
            if !parent_issue::authorize_read(runtime, action, &arguments, context).await? {
                return Err(error);
            }
        }
    }
    Ok(())
}

async fn individual(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    arguments: Value,
) -> Result<Value, String> {
    call_individual_tool(runtime, name, arguments, context).await
}

fn shared_cloud_batch_http_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    static INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let _guard = INIT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

pub(super) async fn cloud(
    context: &SpaceMcpRequestContext,
    name: &str,
    arguments: Value,
) -> Result<Value, String> {
    let (Some(url), Some(token)) = (&context.backend_url, &context.auth_token) else {
        return Err("Backend connection is unavailable".into());
    };
    let endpoint = crate::agents::runtime_capabilities::api_url(url, "/api/mcp/wework-space/sse")?;
    let mut request = shared_cloud_batch_http_client()?
        .post(endpoint)
        .timeout(std::time::Duration::from_secs(45))
        .bearer_auth(token)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}}));
    if name == "batch_add_board_item_comments" && arguments["preview"] != true {
        if let Some((device, task)) =
            super::comments::cloud_automation_source(context.local_comment_origin.as_ref())
        {
            request = request
                .header("X-Wework-Automation-Device", device)
                .header("X-Wework-Automation-Task", task);
        }
    }
    let response = request.send().await.map_err(|_| UNKNOWN_OUTCOME)?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Backend MCP request failed ({status})"));
    }
    cloud_result(&response.text().await.map_err(|_| UNKNOWN_OUTCOME)?)
}

const UNKNOWN_OUTCOME: &str = "source_unavailable: no valid backend receipt. Check the operation or target state before repeating any write.";

fn cloud_result(body: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(body)
        .ok()
        .or_else(|| {
            body.lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|value| value.get("result").is_some() || value.get("error").is_some())
        })
        .ok_or(UNKNOWN_OUTCOME)?;
    // Raw protocol failures can include request data and provider details.
    if value["error"]["code"] == -32602 {
        return Err("Invalid backend arguments. Check the tool's inputSchema in tools/list, including required fields and types.".into());
    }
    if value.get("error").is_some() || value["result"]["isError"] == true {
        return Err("Backend MCP operation failed. Check the target state and access before repeating any write.".into());
    }
    let mut result: Value = serde_json::from_str(
        value["result"]["content"][0]["text"]
            .as_str()
            .ok_or(UNKNOWN_OUTCOME)?,
    )
    .map_err(|_| UNKNOWN_OUTCOME)?;
    if let Some(error) = result.get_mut("error") {
        return Err(match error.take() {
            Value::String(message) => message,
            data => data.to_string(),
        });
    }
    Ok(result)
}

pub(super) use crate::tool_schema::validate;

fn error(entry: &Value, message: String) -> Value {
    let code = if message.contains("version") || message.contains("changed") {
        "version_conflict"
    } else if message.contains("unsupported") {
        "unsupported_operation"
    } else if message.contains("scope") {
        "scope_violation"
    } else {
        "operation_failed"
    };
    json!({"request_id":entry["request_id"],"target":entry["target"],"state":"failed","committed":false,"error":{"code":code,"message":message,"retryable":false}})
}

fn counts(results: &[Value]) -> Value {
    let mut counts = json!({"total":results.len()});
    for state in ["succeeded", "failed", "not_executed", "unknown"] {
        counts[state] = json!(results
            .iter()
            .filter(|result| result["state"] == state)
            .count());
    }
    counts
}

pub(super) async fn invoke_batch(
    runtime: &TaskRuntime,
    name: &str,
    mut arguments: Value,
    context: &SpaceMcpRequestContext,
    schema: &Value,
) -> Result<Value, String> {
    validate(schema, &arguments)?;
    if let Some(items) = arguments.get_mut("items").and_then(Value::as_array_mut) {
        if name == "batch_create_board_items" {
            for entry in items.iter_mut() {
                let local = entry["space"]["project_store"] == "local";
                super::normalize_creation_arguments(entry, local)?;
            }
        }
        let ids = items
            .iter()
            .map(|item| item["request_id"].as_str())
            .collect::<HashSet<_>>();
        if ids.len() != items.len() {
            return Err("Duplicate request_id".into());
        }
    }
    match name {
        _ if board_tool_category(name) == Some(BoardToolCategory::ProjectMembership) => {
            let space = &arguments["space"];
            authorize(runtime, context, space, name).await?;
            if space["project_store"] != "backend" {
                return Err("Local projects do not support shared project members".into());
            }
            cloud(context, name, arguments).await
        }
        "list_spaces" => queries::discover(runtime, context, &arguments).await,
        "describe_space_board" => queries::describe(runtime, context, &arguments["space"]).await,
        "search_board_items" => queries::search(runtime, context, &arguments).await,
        "aggregate_board_items" => queries::aggregate(runtime, context, &arguments).await,
        "batch_get_board_items"
        | "batch_list_board_item_comments"
        | "batch_get_assignment_candidates" => {
            reads::call(runtime, context, name, &arguments).await
        }
        "get_board_operation" => writes::read(runtime, context, &arguments).await,
        _ => writes::call(runtime, context, name, &arguments).await,
    }
}
