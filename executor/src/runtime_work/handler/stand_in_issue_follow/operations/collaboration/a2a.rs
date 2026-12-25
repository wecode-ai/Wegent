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
    let fields = args
        .as_object()
        .ok_or_else(|| invalid("Invalid directory query"))?;
    let options =
        usize::from(fields.contains_key("after")) + usize::from(fields.contains_key("query"));
    if fields.len() > 1 + options {
        return Err(invalid("Choose only one directory scope per request"));
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in fields {
        let value = match key.as_str() {
            "query" if text(value) => continue,
            "query" => return Err(invalid("Use a nonempty directory search string")),
            "groupId" | "after" => positive_id(value)?,
            "groups" | "sources" if value == true => "true",
            _ => return Err(invalid(
                "Choose groups=true, groupId, sources=true or no scope, plus an optional cursor",
            )),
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

// Match only visible card text on the authorized page. A page with no hits
// can still have a continuation, so keep the server's cursor verbatim.
fn filter_directory_items(items: &mut Vec<Value>, query: &Value) {
    let Some(query) = query.as_str() else {
        return;
    };
    let query = query.trim().to_lowercase();
    items.retain(|item| {
        ["name", "description"].iter().any(|field| {
            item[*field]
                .as_str()
                .is_some_and(|text| text.to_lowercase().contains(&query))
        })
    });
}

// Include local calendar boundaries on report cards. Recompute the offset
// at each midnight so daylight-saving changes do not shift a reporting day.
fn report_calendar(now: DateTime<chrono::Local>) -> Option<Value> {
    use chrono::{Days, Local, TimeZone, Weekday};
    let monday = now.date_naive().week(Weekday::Mon).first_day();
    let boundary = |date: chrono::NaiveDate| {
        let start = date.and_hms_opt(0, 0, 0)?;
        Some(Local.from_local_datetime(&start).earliest()?.to_rfc3339())
    };
    let start = boundary(monday)?;
    Some(json!({
        "localTime":now.to_rfc3339(),
        "previousWeek":{"start":boundary(monday.checked_sub_days(Days::new(7))?)?,"end":start},
        "currentWeek":{"start":start,"end":boundary(monday.checked_add_days(Days::new(7))?)?}
    }))
}

fn group_action(item: &mut Value) -> Result<(), AppIpcError> {
    let group_id = positive_id(&item["groupId"])?;
    item["actions"] = json!({"find_agents":{"groupId":group_id}});
    Ok(())
}

// Project only delivery fields into targets. Names and descriptions are display
// data, and unavailable members never receive an addressable target.
fn directory_cards(args: &Value, mut page: Value) -> Result<Value, AppIpcError> {
    let items = page
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .filter(|items| items.len() <= 64)
        .ok_or_else(|| invalid("Invalid directory page"))?;
    filter_directory_items(items, &args["query"]);
    let groups = args["groups"] == true;
    let sources = args["sources"] == true;
    let group = args.get("groupId");
    for item in items {
        if groups {
            group_action(item)?;
        } else if sources {
            let source = json!({"knowledgeBaseId":item["knowledgeBaseId"]});
            if !valid_source(&source) {
                return Err(invalid("Invalid directory source"));
            }
            item["source"] = source;
        } else if let Some(group_id) = group {
            if key(&item["address"]) && positive_id(&item["userId"]).is_ok() {
                item["target"] = json!({"kind":"assistant","groupId":group_id,
                    "userId":item["userId"],"address":item["address"]});
            }
        } else if item["kind"] == "agent" {
            let target =
                json!({"kind":"agent","teamId":item["teamId"],"instanceId":item["instanceId"]});
            target_id(&target)?;
            item["target"] = target;
        }
    }
    let mut actions = json!({});
    if let Some(shared) = page.get("sharedSources") {
        if let Some(cursor) = shared["nextCursor"].as_str() {
            actions["find_agents"] = json!({"sources":true,"after":cursor});
        }
    } else if groups || group.is_some() {
        actions["find_agents"] = json!({"sources":true});
    }
    if !groups && !sources && group.is_none() {
        if let Some(owned) = page.get_mut("ownedGroups") {
            let items = owned["items"]
                .as_array_mut()
                .filter(|items| items.len() <= 64)
                .ok_or_else(|| invalid("Invalid group page"))?;
            filter_directory_items(items, &args["query"]);
            items.iter_mut().try_for_each(group_action)?;
            if let Some(cursor) = owned["nextCursor"].as_str() {
                actions["find_agents"] = json!({"groups":true,"after":cursor});
                if let Some(query) = args.get("query") {
                    actions["find_agents"]["query"] = query.clone();
                }
            }
        } else {
            actions["find_agents"] = json!({"groups":true});
        }
        page["scope"] = json!({
            "directory":"Roles in items. For a named group, open its ownedGroups entry to resolve member targets and sources before sending.",
            "direct":"Only the addressed agents can respond. They have no directory access.",
            "coordinated":{"targets":"One lead agent","peers":"Required for the lead to contact anyone else, including group members.","groups":{"find_agents":{"groups":true}}}
        });
    }
    if !groups {
        actions["send_agent_message"] = json!({"required":["requestId","message","targets"],
            "optional":["peers","requireAllPeers","contextId"],
            "targets":"Direct recipients of the message. For coordinated work, only the lead agent.",
            "peers":"Authorized contributors for the lead. Group contributors use member targets.",
            "requireAllPeers":"true for requested participants. Only optional advisors may be omitted."});
        if sources || group.is_some() {
            actions["send_agent_message"]["assistantTargetRequired"] = json!({
                "kind":"assistant","groupId":"decimal string","userId":"decimal string",
                "address":"from member target",
                "start":"RFC3339 inclusive","end":"RFC3339 exclusive, at most 31 days",
                "source":{"oneOf":[{"knowledgeBaseId":"integer"},{"repository":"org/repo"}]}
            });
        }
    }
    if let Some(calendar) = group.and_then(|_| report_calendar(chrono::Local::now())) {
        page["calendar"] = calendar;
    }
    page["directory"] = json!({"tool":"find_agents","byRole":{},"groups":{"groups":true},
        "sharedKnowledgeBases":{"sources":true},"optionalFilter":"query"});
    page["actions"] = actions;
    Ok(page)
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
    if args
        .get("requireAllPeers")
        .is_some_and(|flag| !flag.is_boolean() || (flag == true && peers.is_empty()))
    {
        return Err(invalid(
            "requireAllPeers must be a boolean and requires peers when true",
        ));
    }
    if !peers.is_empty() && (targets.len() != 1 || targets[0]["kind"] != "agent") {
        return Err(invalid(
            "Only one agent can receive a list of authorized peers",
        ));
    }
    if targets
        .iter()
        .any(|t| t["kind"] == "external" && t["approvedText"] != args["message"])
    {
        return Err(invalid(
            "Direct external delivery requires message identical to approvedText. For a colleague consulting the service, address the colleague as the sole target and include the approved service in peers.",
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
                "requestId" | "message" | "contextId" | "targets" | "peers" | "requireAllPeers"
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
        if args["requireAllPeers"] == true {
            route["requireAllPeers"] = json!(true);
        }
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
    let required = sent["requireAllPeers"] == true;
    let Some(delegations) = result.get("delegations") else {
        return !required;
    };
    let Some(replies) = delegations
        .as_array()
        .filter(|list| (1..=8).contains(&list.len()))
    else {
        return false;
    };
    if required
        && sent["peers"]
            .as_array()
            .is_none_or(|peers| peers.len() != replies.len())
    {
        return false;
    }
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
    // Annotate only the local tool result. The wire artifact remains unchanged.
    let mut task = response["result"]["task"].take();
    if task["artifacts"][0]["parts"][0]["data"]["results"]
        .as_array()
        .is_some_and(|results| {
            results.iter().any(|r| {
                r["kind"] == "assistant"
                    || r["delegations"].as_array().is_some_and(|replies| {
                        replies.iter().any(|reply| reply["kind"] == "assistant")
                    })
            })
        })
    {
        let scope = json!({
            "authority":"Only the published items are evidence. An agent answer is a synthesis. Facts missing from the items are unknown, even when a selection is nonempty.",
            "assistantItems":"Selected published references, not personal statements or confirmation of completeness.",
            "emptySelection":"No matching reference selected. Does not establish inactivity or the absence of other work.",
            "coverage":"Each member covers only their own published work within the requested source and dates. Unavailable members are unknown."
        });
        // Surface the limits before a potentially long summary, even if the
        // client clips the artifact. Keep the original references intact.
        if let Some(fields) = task.as_object_mut() {
            fields.shift_insert(0, "evidenceScope".into(), scope);
        }
    }
    Ok(task)
}

fn read_unavailable() -> AppIpcError {
    AppIpcError::new(
        "a2a_read_unavailable",
        "Read failed. Use get_agent_task with the same task id. Do not resend.",
    )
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
            .map_err(|_| match request["method"].as_str() {
                Some("GetTask") => read_unavailable(),
                Some("CancelTask") => AppIpcError::new(
                    "cloud_unavailable",
                    "Cancellation uncertain. Check the same task id.",
                ),
                _ => AppIpcError::new(
                    "cloud_unavailable",
                    "A2A delivery uncertain. Retry only with the same requestId.",
                ),
            })?;
    // A continuation is bound to the entire route. Preserve the server's
    // opaque 404: neither recipient existence nor the mismatch is disclosed.
    if response.status().as_u16() == 404
        && request["method"] == "SendMessage"
        && sent.get("contextId").is_some()
    {
        return Err(AppIpcError::new(
            "not_found",
            "Recipient or context unavailable. A context is valid only for unchanged targets and peers. A different authorized route requires a new requestId without contextId.",
        ));
    }
    if request["method"] == "GetTask" && matches!(response.status().as_u16(), 502..=504) {
        return Err(read_unavailable());
    }
    let response =
        RuntimeWorkRpcHandler::read_runtime_response(Method::POST, ENDPOINT, response).await?;
    task_response(request, response, sent)
}

fn pending(task: &Value) -> bool {
    matches!(
        task["status"]["state"].as_str(),
        Some("TASK_STATE_SUBMITTED" | "TASK_STATE_WORKING")
    )
}

impl RuntimeWorkRpcHandler {
    async fn refresh_accepted_task<F: std::future::Future<Output = Result<(), AppIpcError>>>(
        start: tokio::time::Instant,
        authorize: impl Fn() -> F,
        connection: &ConnectionConfig,
        name: &str,
        args: &Value,
        mut result: Value,
    ) -> Result<Value, AppIpcError> {
        // Only refresh the accepted task. Never repeat delivery on a slow recipient.
        // Coordinated requests can require a lead, parallel peer calls and a
        // synthesis. Await the shared task here: returning a working receipt
        // after one short read window can end the caller's turn before any
        // real replies arrive. Reauthorize on each bounded, spaced read.
        let coordinated = name == "send_agent_message"
            && args["peers"]
                .as_array()
                .is_some_and(|peers| !peers.is_empty());
        // The backend starts the coordination clock only after accepting
        // the message. Allow for the submission timeout, while bounding
        // the total even if local authorization was unusually slow.
        let start = if coordinated {
            tokio::time::Instant::now().min(start + Duration::from_secs(15))
        } else {
            start
        };
        let deadline = start
            + Duration::from_secs(if coordinated {
                crate::task_runtime::mcp::COORDINATED_REPLY_SECONDS
            } else {
                20
            });
        // Use absolute offsets so authorization and transport latency do
        // not accumulate between reads. Leave time to return a pending receipt.
        let offsets_ms: &[u64] = if name == "get_agent_task" {
            &[2000, 6000, 12000, 19000]
        } else if coordinated {
            &[
                1000, 3000, 7000, 13000, 21000, 31000, 44000, 59000, 76000, 95000, 116000, 139000,
                164000, 191000, 220000, 252000,
            ]
        } else {
            &[500, 1500, 3500, 7500, 11500, 15500, 19500]
        };
        for &offset in offsets_ms {
            if !pending(&result) {
                break;
            }
            let at = start + Duration::from_millis(offset);
            if at <= tokio::time::Instant::now() {
                continue;
            }
            let refresh = async {
                tokio::time::sleep_until(at).await;
                authorize().await?;
                let request = rpc("GetTask", json!({"id":result["id"]}));
                submit(connection, &request, args).await
            };
            let Ok(updated) = tokio::time::timeout_at(deadline, refresh).await else {
                break;
            };
            let updated = match updated {
                Err(error) if error.code == "a2a_read_unavailable" => break,
                other => other?,
            };
            if updated["contextId"] != result["contextId"] {
                return Err(invalid("A2A task context changed"));
            }
            result = updated;
        }

        Ok(result)
    }

    pub(super) async fn agent_operation(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        connection: &ConnectionConfig,
        name: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let start = tokio::time::Instant::now();
        let authorize = || self.require_agent_chat(store, identity, command, connection);
        authorize().await?;
        if name == "find_agents" {
            let page = Self::runtime_http_on(connection, Method::GET, &directory_path(args)?, None)
                .await?;
            authorize().await?;
            return directory_cards(args, page);
        }
        let scope = self.agent_scope(identity, connection)?;
        let receipt;
        let mut sent = args;
        let mut result = if name == "send_agent_message" {
            let request = send_request(args, &self.device_id, &scope)?;
            if let Some(id) = args.get("contextId") {
                scope::require_binding(store, &scope, "contextId", id)?;
            }
            self.require_external_approval(identity, command, args)?;
            let task = submit(connection, &request, args).await?;
            scope::remember(store, &scope, &task, args)?;
            task
        } else {
            let request = if name == "get_agent_task"
                && key(&args["requestId"])
                && args.as_object().is_some_and(|fields| fields.len() == 1)
            {
                let id = scope::pending_id(store, &scope, &args["requestId"])?;
                task_request(name, &json!({"id":id}))?
            } else {
                task_request(name, args)?
            };
            receipt = scope::require_binding(store, &scope, "id", &request["params"]["id"])?;
            if receipt.is_object() {
                sent = &receipt;
            }
            let task = submit(connection, &request, sent).await?;
            scope::require_binding(store, &scope, "contextId", &task["contextId"])?;
            task
        };
        if matches!(name, "send_agent_message" | "get_agent_task") {
            result = Self::refresh_accepted_task(start, authorize, connection, name, sent, result)
                .await?;
        }
        authorize().await?;
        if self.agent_scope(identity, connection)? != scope {
            return Err(denied("A2A conversation changed during the request"));
        }
        if name != "cancel_agent_task" {
            if pending(&result) {
                let read = if let Some(request_id) = args.get("requestId") {
                    if name == "send_agent_message" {
                        scope::remember_pending(store, &scope, request_id, &result["id"])?;
                    }
                    json!({"requestId":request_id})
                } else {
                    json!({"id":result["id"]})
                };
                result["next"] = json!({"get_agent_task":read,"delivery":"Already accepted. Read this task until terminal. Do not resend."});
            } else if result["status"]["state"] == "TASK_STATE_COMPLETED" {
                // Keep the continuation visible before large, possibly clipped artifacts.
                let results = &result["artifacts"][0]["parts"][0]["data"]["results"];
                let direct_only = results.as_array().is_some_and(|rows| {
                    matches!(rows.as_slice(), [row] if row["kind"] == "agent"
                        && row["delegations"].as_array().is_none_or(Vec::is_empty))
                });
                let mut follow_up = json!({
                    "contextId":result["contextId"],
                    "routing":"This context is bound to unchanged targets, peers and participation mode. A different authorized route has no contextId. Each new message needs a new requestId. External approvals do not carry over."
                });
                if sent["requireAllPeers"] == true {
                    follow_up["requireAllPeers"] = json!(true);
                }
                if direct_only {
                    follow_up["delivery"] = json!("Direct reply only. No other agent or group member was contacted. Coordinated requests require explicit peers from find_agents.");
                }
                if let Some(fields) = result.as_object_mut() {
                    fields.shift_insert(0, "followUp".into(), follow_up);
                }
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
