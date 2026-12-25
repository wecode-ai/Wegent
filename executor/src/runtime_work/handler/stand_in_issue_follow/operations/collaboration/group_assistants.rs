//! Read-only group directory and structured evidence requests in the owner's private chat.
use super::*;
use crate::runtime_work::{
    git_connections::repository_parts,
    handler::{runtime_owner::same_credential, stand_in_conversations::conversation_task_id},
    util::private_stand_in_chat,
};
use chrono::{DateTime, TimeDelta};
use uuid::Uuid;

const DIRECTORY: &str = "/v1/collaboration-agents/group-assistants";

impl RuntimeWorkRpcHandler {
    pub(super) async fn require_group_owner_chat(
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
                "Group evidence requires the owner's current private conversation",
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
            "groupId" => positive_id(value)?,
            "after" => value
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("Use the returned cursor"))?,
            _ => return Err(invalid("Only groupId and after are accepted")),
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

fn validate_targets(value: &Value) -> Result<(), AppIpcError> {
    let targets = value
        .as_array()
        .filter(|targets| (1..=24).contains(&targets.len()))
        .ok_or_else(|| invalid("Use 1 to 24 members from one directory page"))?;
    let mut users = BTreeSet::new();
    for target in targets {
        let user = positive_id(&target["userId"])?;
        if target.as_object().is_none_or(|fields| fields.len() != 2)
            || user.parse::<i32>().is_err()
            || !users.insert(user)
            || target["address"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty() || s.len() > 256)
        {
            return Err(invalid(
                "Use distinct members and their exact directory addresses",
            ));
        }
    }
    Ok(())
}

fn evidence_request(args: &Value) -> Result<Value, AppIpcError> {
    positive_id(&args["groupId"])?;
    validate_targets(&args["targets"])?;
    let time = |field: &str| {
        args[field]
            .as_str()
            .and_then(|date| DateTime::parse_from_rfc3339(date).ok())
            .ok_or_else(|| invalid("Specify RFC3339 start and end timestamps"))
    };
    let span = time("end")? - time("start")?;
    if span <= TimeDelta::zero() || span > TimeDelta::days(31) {
        return Err(invalid("Specify a nonempty window of at most 31 days"));
    }
    if args.as_object().is_none_or(|fields| fields.len() != 5) || !valid_source(&args["source"]) {
        return Err(invalid(
            "Specify one knowledge base or GitHub repository and no additional arguments",
        ));
    }
    Ok(
        json!({"jsonrpc":"2.0","id":Uuid::new_v4(),"method":"SendMessage",
        "params":{"message":{"role":"ROLE_USER","messageId":Uuid::new_v4(),"parts":[{"data":args}]}}}),
    )
}

fn matches_batch(args: &Value, data: &Value) -> bool {
    let (Some(targets), Some(results)) = (args["targets"].as_array(), data["results"].as_array())
    else {
        return false;
    };
    data.as_object().is_some_and(|fields| fields.len() == 3)
        && data["groupId"] == args["groupId"]
        && data["truncated"].is_boolean()
        && results.len() == targets.len()
        && results.iter().zip(targets).all(|(result, target)| {
            result.as_object().is_some_and(|fields| fields.len() == 3)
                && result["userId"] == target["userId"]
                && result["address"] == target["address"]
                && result["items"].is_array()
        })
}

fn evidence_response(request: &Value, mut response: Value) -> Result<Value, AppIpcError> {
    let message = &response["result"]["message"];
    let sent = &request["params"]["message"];
    let part = &message["parts"][0];
    if response["jsonrpc"] != "2.0"
        || response["id"] != request["id"]
        || response.get("error").is_some()
        || response["result"].get("task").is_some()
        || message["role"] != "ROLE_AGENT"
        || message["contextId"] != sent["messageId"]
        || message["messageId"]
            .as_str()
            .is_none_or(|id| id.trim().is_empty())
        || message["messageId"] == sent["messageId"]
        || message["messageId"] == request["id"]
        || message["parts"]
            .as_array()
            .is_none_or(|parts| parts.len() != 1)
        || part.as_object().is_none_or(|fields| fields.len() != 1)
        || !matches_batch(&sent["parts"][0]["data"], &part["data"])
    {
        return Err(invalid("Missing or mismatched assistant evidence"));
    }
    Ok(response["result"]["message"]["parts"][0]["data"].take())
}

pub(super) async fn read(
    connection: &ConnectionConfig,
    name: &str,
    args: &Value,
) -> Result<Value, AppIpcError> {
    if name == "find_group_assistants" {
        let path = directory_path(args)?;
        return RuntimeWorkRpcHandler::runtime_http_on(connection, Method::GET, &path, None).await;
    }
    let path = format!("{DIRECTORY}/a2a");
    let request = evidence_request(args)?;
    let response = RuntimeWorkRpcHandler::runtime_request_builder(connection, Method::POST, &path)?
        .header("A2A-Version", "1.0")
        // Leave room for authorization on both sides of the provider's 10s read.
        .timeout(std::time::Duration::from_secs(15))
        .json(&request)
        .send()
        .await
        .map_err(|error| AppIpcError::new("cloud_unavailable", error.to_string()))?;
    let response =
        RuntimeWorkRpcHandler::read_runtime_response(Method::POST, &path, response).await?;
    evidence_response(&request, response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> Value {
        json!({"groupId":"42","targets":[{"userId":"8","address":"first"},{"userId":"9","address":"second"}],
            "start":"2026-01-01T08:00:00+08:00","end":"2026-02-01T00:00:00Z",
            "source":{"repository":"org/repo"}})
    }

    fn results() -> Value {
        json!({"groupId":"42","results":[{"userId":"8","address":"first","items":[]},
            {"userId":"9","address":"second","items":[{"id":"18"}]}],"truncated":false})
    }

    fn reply(request: &Value) -> Value {
        json!({"jsonrpc":"2.0","id":request["id"],"result":{"message":{
            "role":"ROLE_AGENT","messageId":Uuid::new_v4().simple().to_string(),
            "contextId":request["params"]["message"]["messageId"],
            "parts":[{"data":results()}]
        }}})
    }

    #[test]
    fn only_one_bounded_batch_of_distinct_members_and_one_source_are_allowed() {
        assert_eq!(directory_path(&json!({})).unwrap(), DIRECTORY);
        assert_eq!(
            directory_path(&json!({"groupId":"42","after":"9"})).unwrap(),
            format!("{DIRECTORY}?groupId=42&after=9")
        );
        assert!(directory_path(&json!({"groupId":"042"})).is_err());
        let mut valid = args();
        valid["source"] = json!({"knowledgeBaseId":1});
        assert!(evidence_request(&valid).is_ok());
        let mut members: Vec<_> = (1..=24)
            .map(|i| json!({"userId":i.to_string(),"address":format!("addr-{i}")}))
            .collect();
        assert!(validate_targets(&json!(members)).is_ok());
        members.push(json!({"userId":"25","address":"addr-25"}));
        for (key, value) in [
            ("groupId", json!(42)),
            ("targets", json!([])),
            ("targets", json!(members)),
            ("targets", json!([{"userId":"08","address":"first"}])),
            ("targets", json!([{"userId":"8","address":null}])),
            (
                "targets",
                json!([{"userId":"8","address":"first","text":"extra"}]),
            ),
            (
                "targets",
                json!([{"userId":"8","address":"first"},{"userId":"8","address":"second"}]),
            ),
            ("message", json!("extra")),
            ("end", json!("2026-02-01T00:00:00.001Z")),
            ("end", valid["start"].clone()),
            ("start", json!("2026-01-02")),
            ("source", json!({"repository":"a/b","knowledgeBaseId":1})),
            ("source", json!({"knowledgeBaseId":0})),
            ("source", json!({"repository":"a/.."})),
            ("source", json!({"repository":"a/b","text":"extra"})),
        ] {
            let mut invalid = valid.clone();
            invalid[key] = value;
            assert!(evidence_request(&invalid).is_err(), "{key}");
        }
    }

    #[test]
    fn evidence_is_bound_to_the_exact_request_and_ordered_members() {
        let args = args();
        let request = evidence_request(&args).unwrap();
        let valid = reply(&request);
        let original = &request["params"]["message"]["messageId"];
        let next = evidence_request(&args).unwrap();
        assert_ne!(next["id"], request["id"]);
        assert_ne!(next["params"]["message"]["messageId"], *original);
        for (key, value) in [
            ("/jsonrpc", json!("1.0")),
            ("/id", next["id"].clone()),
            ("/result/message/contextId", json!("other")),
            ("/result/message/messageId", original.clone()),
            ("/result/message/role", json!("ROLE_USER")),
            ("/result/message/parts/0/data/results", json!([])),
            (
                "/result/message/parts/0/data/results",
                json!([results()["results"][1], results()["results"][0]]),
            ),
            ("/result/message/parts/0/data/results/0/userId", json!("9")),
            ("/result/message/parts/0/data/groupId", json!("43")),
            (
                "/result/message/parts/0/data/results/1/address",
                json!("stale"),
            ),
            ("/result/message/parts/0/data/results/1/items", Value::Null),
            ("/result/message/parts/0/data/truncated", json!("true")),
        ] {
            let mut response = valid.clone();
            *response.pointer_mut(key).unwrap() = value;
            assert!(evidence_response(&request, response).is_err(), "{key}");
        }
        let mut response = valid.clone();
        response["error"] = json!({});
        assert!(evidence_response(&request, response).is_err());
        let mut response = valid;
        response["result"]["message"]["parts"][0]["text"] = json!("extra");
        assert!(evidence_response(&request, response).is_err());
    }

    #[tokio::test]
    async fn private_owner_can_read_under_review_until_the_assistant_is_disabled() {
        use axum::{
            http::HeaderMap,
            routing::{get, post},
            Json, Router,
        };
        let (_root, handler) = super::super::tests::handler();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["primary"] = json!({"enabled":true,"prompt":"","preferences":""});
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let origin = json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity","askBeforeAct":true,
            "deviceId":"mac","userId":7,"runtimeTaskId":"stand-in-chat-7-primary"});
        let identity = crate::task_runtime::mcp::stand_in_identity(
            &serde_json::from_value(json!({"origin":origin})).unwrap(),
        )
        .unwrap();
        let owner_chat = RuntimeTaskLink {
            local_task_id: identity.task_id.clone(),
            runtime_handle: json!({"origin":origin,"executionRequest":{"user_id":7,"runtime_command_id":"turn"}}),
            ..Default::default()
        };
        let mut scoped = owner_chat.clone();
        scoped.runtime_handle["origin"]["conversationScope"] = json!("collaboration");
        handler.upsert_local_task(scoped);
        let path = handler.task_store_path.clone();
        let router = Router::new().route(&format!("/api{DIRECTORY}/a2a"),
            post(|headers:HeaderMap, Json(body):Json<Value>| async move {
                assert_eq!(headers["a2a-version"], "1.0");
                assert_eq!(headers["authorization"], "Bearer test");
                let data = args();
                let message = &body["params"]["message"];
                assert!(Uuid::parse_str(body["id"].as_str().unwrap()).is_ok());
                assert!(Uuid::parse_str(message["messageId"].as_str().unwrap()).is_ok());
                assert_eq!(body, json!({"jsonrpc":"2.0","id":body["id"],"method":"SendMessage",
                    "params":{"message":{"messageId":message["messageId"],"role":"ROLE_USER","parts":[{"data":data}]}}}));
                Json(reply(&body))
            }))
            .route(&format!("/api{DIRECTORY}"), get(move || async move {
                let store = LocalTaskStore::open(path.as_ref()).unwrap();
                let mut settings = store.personal_stand_in(7,"mac").unwrap();
                settings["primary"]["enabled"] = json!(false);
                store.save_personal_stand_in(7,"mac",settings).unwrap();
                Json(json!({"items":[],"nextCursor":null}))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: format!("http://{}", listener.local_addr().unwrap()),
            auth_token: "test".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let call = |name, args| {
            handler.stand_in_task_operation_from_command(identity.clone(), name, args, Some("turn"))
        };
        assert_eq!(
            call("request_assistant_evidence", args())
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        handler.upsert_local_task(owner_chat);
        assert_eq!(
            call("collaborate", json!({})).await.unwrap_err().code,
            "permission_denied"
        );
        let reads = handler.store.full_task_read_count();
        assert_eq!(
            call("request_assistant_evidence", args()).await.unwrap(),
            results()
        );
        assert_eq!(
            call("find_group_assistants", json!({}))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            store.personal_stand_in(7, "mac").unwrap()["primary"]["enabled"],
            false
        );
        assert_eq!(handler.store.full_task_read_count(), reads);
        server.abort();
    }
}
