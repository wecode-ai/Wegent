//! A2A directory, request and task operations in the owner's private chat.
use super::*;
use crate::runtime_work::{
    git_connections::repository_parts,
    handler::{runtime_owner::same_credential, stand_in_conversations::conversation_task_id},
    util::private_stand_in_chat,
};
use chrono::{DateTime, TimeDelta};
use uuid::Uuid;

mod scope;

const ENDPOINT: &str = "/v1/collaboration-agents/a2a";
const DIRECTORY: &str = "/v1/collaboration-agents/a2a/cards";

impl RuntimeWorkRpcHandler {
    async fn require_agent_chat(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        connection: &ConnectionConfig,
    ) -> Result<(), AppIpcError> {
        if identity.work.is_some()
            || !same_credential(connection, &self.require_runtime_connection()?)
        {
            return Err(denied(
                "Agent collaboration requires the owner's current private conversation",
            ));
        }
        // Read the private chat binding and command together. Never copy the transcript
        // for each directory page or source in a group report.
        let base = conversation_task_id(identity.user, identity.role.as_deref());
        let read_link = || {
            self.store
                .read_task_with_conversation_bindings(&identity.task_id, |link, _, instance| {
                    let origin = &link.runtime_handle["origin"];
                    let request = &link.runtime_handle["executionRequest"];
                    if !private_stand_in_chat(origin)
                        || origin["deviceId"] != identity.device
                        || origin["standInId"].as_str() != identity.role.as_deref()
                        || request["standInDelegation"]["followupSourcePolicy"] == true
                        || (identity.task_id != base && instance != Some(base.as_str()))
                    {
                        return None;
                    }
                    Some(link.with_runtime_handle(json!({
                        "origin": origin,
                        "executionRequest": {
                            "user_id": request["user_id"],
                            "runtime_command_id": request["runtime_command_id"]
                        }
                    })))
                })
                .flatten()
        };
        self.validate_issue_follow_context(store, identity, command, read_link)
            .await?;
        Ok(())
    }
}

fn positive_id(value: &Value) -> Result<&str, AppIpcError> {
    value
        .as_str()
        .filter(|id| {
            id.parse::<i64>()
                .is_ok_and(|n| n > 0 && n.to_string() == *id)
        })
        .ok_or_else(|| invalid("Use the exact positive ID string from the directory"))
}

fn directory_path(args: &Value) -> Result<String, AppIpcError> {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in args
        .as_object()
        .ok_or_else(|| invalid("Invalid directory query"))?
    {
        let value = match key.as_str() {
            "groupId" | "after" => positive_id(value)?,
            "groups" if value == true && args.get("groupId").is_none() => "true",
            _ => {
                return Err(invalid(
                    "Choose groups=true, a groupId or neither, plus an optional cursor",
                ))
            }
        };
        query.append_pair(key, value);
    }
    let query = query.finish();
    Ok(if query.is_empty() {
        DIRECTORY.to_owned()
    } else {
        format!("{DIRECTORY}?{query}")
    })
}

fn valid_source(source: &Value) -> bool {
    source.as_object().is_some_and(|fields| fields.len() == 1)
        && (source["knowledgeBaseId"]
            .as_i64()
            .is_some_and(|id| (1..=i64::from(i32::MAX)).contains(&id))
            || source["repository"]
                .as_str()
                .and_then(repository_parts)
                .is_some_and(|(owner, repo)| {
                    owner.len() <= 128 && !owner.contains('.') && repo.len() <= 100
                }))
}

fn key(value: &Value) -> bool {
    value.as_str().is_some_and(receipts::valid_key)
}

fn text(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 16384)
}

fn target_id(target: &Value) -> Result<String, AppIpcError> {
    let number = |field: &str| {
        target[field]
            .as_i64()
            .filter(|n| *n > 0)
            .ok_or_else(|| invalid("Use an exact positive resource ID"))
    };
    let size = target.as_object().map(|fields| fields.len());
    match (target["kind"].as_str(), size) {
        (Some("agent"), Some(3)) if key(&target["instanceId"]) => {
            Ok(format!("team:{}", number("teamId")?))
        }
        (Some("external"), Some(4)) if key(&target["agentId"]) && text(&target["approvedText"]) => {
            Ok(format!(
                "external:{}:{}",
                positive_id(&target["projectId"])?,
                target["agentId"]
            ))
        }
        (Some("assistant"), _) => {
            if size != Some(7) || !key(&target["address"]) || !valid_source(&target["source"]) {
                return Err(invalid("An assistant needs exactly kind='assistant', groupId and userId (decimal strings), address, RFC3339 start and end, and source. Use source={knowledgeBaseId:42} with the actual positive integer ID or source={repository:'org/repo'}, never an empty source."));
            }
            positive_id(&target["groupId"])?;
            let user = positive_id(&target["userId"])?
                .parse::<i32>()
                .map_err(|_| invalid("Invalid assistant user ID"))?;
            let time = |field: &str| {
                target[field]
                    .as_str()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .ok_or_else(|| invalid("Specify RFC3339 start and end timestamps"))
            };
            let span = time("end")? - time("start")?;
            if span <= TimeDelta::zero() || span > TimeDelta::days(31) {
                return Err(invalid("Specify a nonempty window of at most 31 days"));
            }
            Ok(format!("assistant:{user}"))
        }
        (Some("agent"), _) => Err(invalid("An agent needs exactly kind, teamId (positive integer) and instanceId (directory string)")),
        (Some("external"), _) => Err(invalid("An external service needs exactly kind, projectId (positive decimal string), agentId and approvedText (approved strings)")),
        _ => Err(invalid("Set kind to agent, assistant or external on every target and peer")),
    }
}

fn validate_targets(args: &Value) -> Result<(), AppIpcError> {
    let targets = args["targets"]
        .as_array()
        .filter(|targets| (1..=24).contains(&targets.len()))
        .ok_or_else(|| invalid("Use 1 to 24 targets"))?;
    let peers = match args.get("peers") {
        None => &[][..],
        Some(Value::Array(peers)) if peers.len() <= 8 => peers.as_slice(),
        _ => return Err(invalid("Use at most 8 authorized peers")),
    };
    if !peers.is_empty() && (targets.len() != 1 || targets[0]["kind"] != "agent") {
        return Err(invalid(
            "Only one agent can receive a list of authorized peers",
        ));
    }
    let mut seen = BTreeSet::new();
    for target in targets.iter().chain(peers) {
        if !seen.insert(target_id(target)?) {
            return Err(invalid("Use distinct agent targets and peers"));
        }
    }
    Ok(())
}

fn rpc(method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":Uuid::new_v4(),"method":method,"params":params})
}

fn send_request(args: &Value, device: &str, scope: &str) -> Result<Value, AppIpcError> {
    if !args.as_object().is_some_and(|fields| {
        fields.keys().all(|field| {
            matches!(
                field.as_str(),
                "requestId" | "message" | "contextId" | "targets" | "peers"
            )
        })
    }) || !key(&args["requestId"])
        || !text(&args["message"])
        || args.get("contextId").is_some_and(|id| !key(id))
    {
        return Err(invalid(
            "Specify a unique requestId, message, targets and optional contextId and peers",
        ));
    }
    validate_targets(args)?;
    let mut route = json!({"deviceId":device,"targets":args["targets"]});
    if let Some(peers) = args.get("peers") {
        route["peers"] = peers.clone();
    }
    let mut message = json!({"role":"ROLE_USER","messageId":scope::message_id(scope,&args["requestId"]),
        "parts":[{"text":args["message"]},{"data":route}]});
    if let Some(id) = args.get("contextId") {
        message["contextId"] = id.clone();
    }
    Ok(rpc("SendMessage", json!({"message":message})))
}

fn task_request(name: &str, args: &Value) -> Result<Value, AppIpcError> {
    let method = match name {
        "get_agent_task" => "GetTask",
        "cancel_agent_task" => "CancelTask",
        _ => return Err(invalid("Unknown A2A operation")),
    };
    if !args.as_object().is_some_and(|fields| fields.len() == 1) || !key(&args["id"]) {
        return Err(invalid("Use only the returned task id"));
    }
    Ok(rpc(method, args.clone()))
}

fn valid_result(result: &Value, expected: Option<&Value>) -> bool {
    let exact = |field: &str| expected.is_none_or(|target| target[field] == result[field]);
    let Some(fields) = result.as_object() else {
        return false;
    };
    if !result["name"].is_string() || !exact("kind") {
        return false;
    }
    match result["kind"].as_str() {
        Some("assistant") => {
            fields.len() == 7
                && positive_id(&result["groupId"]).is_ok()
                && exact("groupId")
                && positive_id(&result["userId"]).is_ok()
                && exact("userId")
                && key(&result["address"])
                && exact("address")
                && result["items"].is_array()
                && result["truncated"].is_boolean()
        }
        Some("agent") => {
            fields.len() == 5 + usize::from(fields.contains_key("delegations"))
                && text(&result["answer"])
                && result["teamId"].as_i64().is_some_and(|id| id > 0)
                && exact("teamId")
                && key(&result["instanceId"])
                && exact("instanceId")
        }
        Some("external") => {
            fields.len() == 5
                && text(&result["answer"])
                && positive_id(&result["projectId"]).is_ok()
                && exact("projectId")
                && key(&result["agentId"])
                && exact("agentId")
        }
        _ => false,
    }
}

fn valid_delegations(result: &Value, sent: &Value) -> bool {
    let Some(delegations) = result.get("delegations") else {
        return true;
    };
    let Some(replies) = delegations
        .as_array()
        .filter(|list| (1..=8).contains(&list.len()))
    else {
        return false;
    };
    let mut seen = BTreeSet::new();
    replies.iter().all(|reply| {
        if reply.get("delegations").is_some() || !valid_result(reply, None) {
            return false;
        }
        let identity = match reply["kind"].as_str() {
            Some("assistant") => ("assistant", reply["userId"].as_str().unwrap(), "", 0),
            Some("agent") => ("agent", "", "", reply["teamId"].as_i64().unwrap()),
            _ => (
                "external",
                reply["agentId"].as_str().unwrap(),
                reply["projectId"].as_str().unwrap(),
                0,
            ),
        };
        seen.insert(identity)
            && (sent.get("targets").is_none()
                || sent["peers"]
                    .as_array()
                    .is_some_and(|peers| peers.iter().any(|peer| valid_result(reply, Some(peer)))))
    })
}

fn completed_artifact(task: &Value, sent: &Value) -> bool {
    let Some([artifact]) = task["artifacts"].as_array().map(Vec::as_slice) else {
        return false;
    };
    let Some([part]) = artifact["parts"].as_array().map(Vec::as_slice) else {
        return false;
    };
    let Some(results) = part["data"]["results"].as_array() else {
        return false;
    };
    let targets = sent["targets"].as_array();
    key(&artifact["artifactId"])
        && part.as_object().is_some_and(|fields| fields.len() == 1)
        && part["data"]
            .as_object()
            .is_some_and(|fields| fields.len() == 1)
        && (1..=24).contains(&results.len())
        && targets.is_none_or(|list| list.len() == results.len())
        && results.iter().enumerate().all(|(i, result)| {
            valid_result(result, targets.map(|list| &list[i])) && valid_delegations(result, sent)
        })
}

fn task_response(request: &Value, mut response: Value, sent: &Value) -> Result<Value, AppIpcError> {
    let task = &response["result"]["task"];
    let status = &task["status"];
    let valid = match status["state"].as_str() {
        Some("TASK_STATE_COMPLETED") => completed_artifact(task, sent),
        Some(
            "TASK_STATE_SUBMITTED"
            | "TASK_STATE_WORKING"
            | "TASK_STATE_FAILED"
            | "TASK_STATE_CANCELED",
        ) => task
            .get("artifacts")
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty)),
        _ => false,
    };
    if !valid
        || response["jsonrpc"] != "2.0"
        || response["id"] != request["id"]
        || response.get("error").is_some()
        || !response["result"]
            .as_object()
            .is_some_and(|fields| fields.len() == 1)
        || !key(&task["id"])
        || !key(&task["contextId"])
        || request["params"]
            .get("id")
            .is_some_and(|id| *id != task["id"])
        || sent
            .get("contextId")
            .is_some_and(|id| *id != task["contextId"])
        || status.get("message").is_some_and(|message| {
            message["role"] != "ROLE_AGENT"
                || !message["parts"].as_array().is_some_and(
                    |parts| matches!(parts.as_slice(), [part] if part["text"].is_string()),
                )
        })
    {
        return Err(invalid("Missing or mismatched A2A task"));
    }
    Ok(response["result"]["task"].take())
}

async fn submit(
    connection: &ConnectionConfig,
    request: &Value,
    sent: &Value,
) -> Result<Value, AppIpcError> {
    let response =
        RuntimeWorkRpcHandler::runtime_request_builder(connection, Method::POST, ENDPOINT)?
            .header("A2A-Version", "1.0")
            .timeout(Duration::from_secs(15))
            .json(request)
            .send()
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "cloud_unavailable",
                    "A2A delivery uncertain. Retry only with the same requestId.",
                )
            })?;
    let response =
        RuntimeWorkRpcHandler::read_runtime_response(Method::POST, ENDPOINT, response).await?;
    task_response(request, response, sent)
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn agent_operation(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        connection: &ConnectionConfig,
        name: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let authorize = || self.require_agent_chat(store, identity, command, connection);
        authorize().await?;
        let result = if name == "find_agents" {
            Self::runtime_http_on(connection, Method::GET, &directory_path(args)?, None).await?
        } else if name == "send_agent_message" {
            let scope = self.agent_scope(identity, connection)?;
            let request = send_request(args, &self.device_id, &scope)?;
            if let Some(id) = args.get("contextId") {
                scope::require_binding(store, &scope, "contextId", id)?;
            }
            self.require_external_approval(identity, command, args)?;
            let mut task = submit(connection, &request, args).await?;
            scope::remember(store, &scope, &task)?;
            // Only refresh the accepted task. Never repeat delivery on a slow recipient.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            for delay in [500, 1000, 2000, 4000, 4000, 4000, 4000] {
                if !matches!(
                    task["status"]["state"].as_str(),
                    Some("TASK_STATE_SUBMITTED" | "TASK_STATE_WORKING")
                ) {
                    break;
                }
                let refresh = async {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    authorize().await?;
                    let request = rpc("GetTask", json!({"id":task["id"]}));
                    submit(connection, &request, args).await
                };
                let Ok(updated) = tokio::time::timeout_at(deadline, refresh).await else {
                    break;
                };
                let updated = updated?;
                if updated["contextId"] != task["contextId"] {
                    return Err(invalid("A2A task context changed"));
                }
                task = updated;
            }
            task
        } else {
            let request = task_request(name, args)?;
            let scope = self.agent_scope(identity, connection)?;
            scope::require_binding(store, &scope, "id", &args["id"])?;
            let task = submit(connection, &request, args).await?;
            scope::require_binding(store, &scope, "contextId", &task["contextId"])?;
            task
        };
        authorize().await?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
