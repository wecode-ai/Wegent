use super::*;

fn member(id: u32) -> Value {
    json!({"kind":"assistant","groupId":"42","userId":id.to_string(),"address":format!("addr-{id}")})
}

fn reviewer(id: u32) -> Value {
    let mut target = member(id);
    target["capability"] = json!({"kind":"publishedReferences",
        "start":"2026-01-01T08:00:00+08:00","end":"2026-02-01T00:00:00Z",
        "source":{"repository":"org/repo"}});
    target
}

fn args() -> Value {
    json!({"requestId":"first-report","message":"Collect releases","contextId":"thread",
        "targets":[reviewer(8),reviewer(9)]})
}

fn results() -> Value {
    json!([
        {"kind":"assistant","name":"Alice","groupId":"42","userId":"8","address":"addr-8","items":[],"truncated":false},
        {"kind":"assistant","name":"Bob","groupId":"42","userId":"9","address":"addr-9","items":[{"id":"18"}],"truncated":false}
    ])
}

fn reply(request: &Value) -> Value {
    json!({"jsonrpc":"2.0","id":request["id"],"result":{"task":{
        "id":"report","contextId":"thread",
        "status":{"state":"TASK_STATE_COMPLETED","message":{"role":"ROLE_AGENT","parts":[{"text":"Done"}]}},
        "artifacts":[{"artifactId":"delivery","parts":[{"data":{"results":results()}}]}]
    }}})
}

#[test]
fn member_addresses_are_complete_without_a_capability() {
    let page = |args: Value, items: Value| {
        directory_cards(&args, json!({"items":items,"nextCursor":"9"})).unwrap()
    };
    let groups = page(json!({"groups":true}), json!([{"groupId":"42","name":"A"}]));
    let members = page(
        groups["items"][0]["actions"]["find_agents"].clone(),
        json!([{"userId":"8","name":"A","address":"addr-8"},
            {"userId":"9","name":"B","address":null}]),
    );
    assert_eq!(members["nextCursor"], "9");
    assert!(members["items"][1].get("target").is_none());
    let sources = page(
        members["directory"]["sharedKnowledgeBases"].clone(),
        json!([{"name":"Docs","knowledgeBaseId":11}]),
    );
    let mut target = members["items"][0]["target"].clone();
    assert_eq!(target, member(8));
    assert_eq!(
        target_identity(&target).unwrap().address.identity(),
        "assistant:8"
    );
    target["capability"] = reviewer(8)["capability"].clone();
    target["capability"]["source"] = sources["items"][0]["source"].clone();
    assert_eq!(target["groupId"], "42");
    assert_eq!(
        target_identity(&target).unwrap().address.identity(),
        "assistant:8"
    );
    let agents = page(
        json!({}),
        json!([{"kind":"agent","name":"A","description":"A","teamId":3,"instanceId":"agent-3"}]),
    );
    assert_eq!(
        target_identity(&agents["items"][0]["target"])
            .unwrap()
            .address
            .identity(),
        "team:3"
    );
}

#[test]
fn conversation_and_evidence_cannot_be_substituted_on_send_or_read() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut sent = args();
    sent["targets"] = json!([member(8)]);
    sent["message"] = json!([{"text":"Hello"},{"data":{"targets":[],"items":[]}}]);
    let (request, receipt) = send_request(&sent, "mac", "chat").unwrap();
    assert_eq!(
        request["params"]["message"]["parts"],
        json!([
            {"text":"Hello"},{"data":{"targets":[],"items":[]}},
            {"data":{"deviceId":"mac","targets":[member(8)]}}
        ])
    );
    let mut response = reply(&request);
    let result = json!({"kind":"assistant","name":"Alice","groupId":"42","userId":"8",
        "address":"addr-8","answer":[{"text":"Hello!"},{"data":{"items":[]}}]});
    let path = "/result/task/artifacts/0/parts/0/data/results";
    *response.pointer_mut(path).unwrap() = json!([result]);
    let task = task_response(&request, response.clone(), &receipt).unwrap();
    assert!(task.get("evidenceScope").is_none());
    scope::remember(&store, "chat", &task, &receipt).unwrap();
    let saved = scope::require_receipt(&store, "chat", &task["id"]).unwrap();
    let get = task_request("get_agent_task", &json!({"id":task["id"]})).unwrap();
    response["id"] = get["id"].clone();
    assert!(task_response(&get, response.clone(), &saved).is_ok());
    sent["targets"] = json!([reviewer(8)]);
    let evidence = validate_targets(&sent).unwrap();
    assert!(task_response(&get, response.clone(), &evidence).is_err());
    *response.pointer_mut(path).unwrap() = json!([results()[0]]);
    assert!(task_response(&get, response.clone(), &saved).is_err());
    assert!(task_response(&get, response, &evidence)
        .unwrap()
        .get("evidenceScope")
        .is_some());
}

#[test]
fn directory_search_is_local_to_authorized_names_and_descriptions() {
    let query = json!({"query":" rust "});
    assert_eq!(directory_path(&query).unwrap(), DIRECTORY);
    let cards = json!({"items":[
        {"kind":"agent","name":"Review","description":"Rust","teamId":1,"instanceId":"a"},
        {"kind":"agent","name":"Review","description":"UI","teamId":2,"instanceId":"rust"}
    ],"nextCursor":"7","ownedGroups":{"items":[
        {"name":"Rust","groupId":"4"},{"name":"UI","groupId":"5"}
    ],"nextCursor":"9"}});
    let filtered = directory_cards(&query, cards).unwrap();
    assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["items"][0]["target"]["teamId"], 1);
    assert_eq!(
        filtered["ownedGroups"]["items"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        filtered["ownedGroups"]["items"][0]["actions"]["find_agents"],
        json!({"groupId":"4"})
    );
    assert_eq!(
        filtered["actions"]["find_agents"],
        json!({"groups":true,"after":"9","query":" rust "})
    );
    let groups = json!({"groups":true,"query":"设计","after":"7"});
    assert_eq!(
        directory_path(&groups).unwrap(),
        format!("{DIRECTORY}?groups=true&after=7")
    );
    let page = json!({"items":[{"name":"设计组","groupId":"4"}],"nextCursor":"8"});
    assert_eq!(
        directory_cards(&groups, page.clone()).unwrap()["items"][0]["groupId"],
        "4"
    );
    let empty = directory_cards(&json!({"groups":true,"query":"Ops"}), page).unwrap();
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["nextCursor"], "8");
    for args in [
        json!({"query":" "}),
        json!({"query":1}),
        json!({"query":"x","scope":"groups"}),
        json!({"query":"x","groups":true,"sources":true}),
    ] {
        assert!(directory_path(&args).is_err());
    }
}

#[test]
fn only_one_bounded_batch_of_distinct_members_and_one_source_per_member_are_allowed() {
    assert_eq!(directory_path(&json!({})).unwrap(), DIRECTORY);
    assert_eq!(
        directory_path(&json!({"groups":true})).unwrap(),
        format!("{DIRECTORY}?groups=true")
    );
    assert_eq!(
        directory_path(&json!({"groupId":"42","after":"9"})).unwrap(),
        format!("{DIRECTORY}?groupId=42&after=9")
    );
    assert_eq!(
        directory_path(&json!({"sources":true,"after":"9"})).unwrap(),
        format!("{DIRECTORY}?sources=true&after=9")
    );
    assert!(directory_path(&json!({"sources":false})).is_err());
    assert!(directory_path(&json!({"sources":true,"groups":true})).is_err());
    assert!(directory_path(&json!({"sources":true,"groupId":"42"})).is_err());
    assert!(directory_path(&json!({"groupId":"042"})).is_err());
    assert!(directory_path(&json!({"groups":true,"groupId":"42"})).is_err());
    let mut valid = args();
    valid["targets"][0]["capability"]["source"] = json!({"knowledgeBaseId":1});
    let (_, small_receipt) = send_request(&valid, "mac", "chat").unwrap();
    let members: Vec<_> = (1..=24).map(reviewer).collect();
    let mut batch = valid.clone();
    batch["targets"] = json!(members);
    let (_, batch_receipt) = send_request(&batch, "mac", "chat").unwrap();
    assert_eq!(
        serde_json::to_vec(&batch_receipt).unwrap().len(),
        serde_json::to_vec(&small_receipt).unwrap().len(),
        "Direct receipt size must be independent of batch size"
    );
    batch["targets"].as_array_mut().unwrap().push(member(25));
    assert!(send_request(&batch, "mac", "chat").is_err());
    for (key, value) in [
        ("requestId", json!("")),
        ("targets", json!([])),
        ("targets", json!([member(8), member(8)])),
        ("targets", json!([member(8), reviewer(8)])),
        ("deviceId", json!("other")),
        ("peers", json!([member(8)])),
        ("text", json!("extra")),
        ("message", json!(" ")),
        ("message", json!([])),
    ] {
        let mut invalid = valid.clone();
        invalid[key] = value;
        assert!(send_request(&invalid, "mac", "chat").is_err(), "{key}");
    }
    for (key, value) in [
        ("groupId", json!(42)),
        ("userId", json!("08")),
        ("address", Value::Null),
        ("text", json!("extra")),
        ("deviceId", json!("other")),
        ("capability", Value::Null),
        ("capability", json!({})),
        ("source", json!({"knowledgeBaseId":1})),
    ] {
        let mut invalid = valid.clone();
        invalid["targets"][0][key] = value;
        assert!(send_request(&invalid, "mac", "chat").is_err(), "{key}");
    }
    for (key, value) in [
        ("kind", json!("other")),
        ("unrecognized", json!("extra")),
        ("end", json!("2026-02-01T00:00:00.001Z")),
        ("end", valid["targets"][0]["capability"]["start"].clone()),
        ("start", json!("2026-01-02")),
        ("source", json!({"repository":"a/b","knowledgeBaseId":1})),
        ("source", json!({"knowledgeBaseId":0})),
        ("source", json!({})),
        ("source", json!({"knowledgeBaseId":"42"})),
        ("source", json!({"repository":"a/.."})),
        ("source", json!({"repository":"a/b","text":"extra"})),
    ] {
        let mut invalid = valid.clone();
        invalid["targets"][0]["capability"][key] = value;
        assert!(send_request(&invalid, "mac", "chat").is_err(), "{key}");
    }
}

#[test]
fn one_agent_can_receive_only_distinct_authorized_peer_candidates() {
    let agent = json!({"kind":"agent","teamId":11,"instanceId":"current"});
    let external = json!({"kind":"external","projectId":"2555111228124673123","agentId":"release","approvedText":"Check release"});
    let mut args = args();
    args["targets"] = json!([external]);
    assert!(send_request(&args, "mac", "chat").is_err());
    args["message"] = json!([{"text":external["approvedText"]},{"data":{"secret":"unapproved"}}]);
    assert!(send_request(&args, "mac", "chat").is_err());
    args["message"] = external["approvedText"].clone();
    assert!(send_request(&args, "mac", "chat").is_ok());
    args["targets"] = json!([agent]);
    args["peers"] = json!([external, reviewer(8)]);
    let (sent, receipt) = send_request(&args, "mac", "chat").unwrap();
    assert_eq!(
        sent["params"]["message"]["parts"][1]["data"]["peers"],
        args["peers"]
    );
    let mut as_number = args.clone();
    as_number["peers"][0]["projectId"] = json!(2555111228124673123_i64);
    assert!(send_request(&as_number, "mac", "chat").is_err());
    let mut response = reply(&sent);
    let path = "/result/task/artifacts/0/parts/0/data/results";
    *response.pointer_mut(path).unwrap() = json!([{
        "kind":"agent","name":"Lead","teamId":11,"instanceId":"current",
        "answer":"Report","delegations":[results()[0]]
    }]);
    assert!(task_response(&sent, response.clone(), &receipt).is_ok());
    let mut conversation = args.clone();
    conversation["peers"][1] = member(8);
    assert!(task_response(
        &sent,
        response.clone(),
        &validate_targets(&conversation).unwrap()
    )
    .is_err());
    let mut required = args.clone();
    required["requireAllPeers"] = json!(true);
    let (required_request, required) = send_request(&required, "mac", "chat").unwrap();
    assert_eq!(
        required_request["params"]["message"]["parts"][1]["data"]["requireAllPeers"],
        true
    );
    assert!(task_response(&sent, response.clone(), &required).is_err());
    let peer_reply = json!({"kind":"external","name":"Release","projectId":"2555111228124673123","agentId":"release","answer":"Ready"});
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([peer_reply, results()[0]]);
    assert!(task_response(&sent, response.clone(), &required).is_ok());
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([peer_reply, peer_reply]);
    assert!(task_response(&sent, response.clone(), &required).is_err());
    assert!(task_response(&sent, response.clone(), &receipt).is_err());
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([peer_reply]);
    assert!(task_response(&sent, response.clone(), &receipt).is_ok());
    response.pointer_mut(path).unwrap()[0]["delegations"][0]["projectId"] =
        json!("2555111228124673124");
    assert!(task_response(&sent, response.clone(), &receipt).is_err());
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([results()[1]]);
    assert!(task_response(&sent, response, &receipt).is_err());
    for peers in [
        json!([agent]),
        json!([external, external]),
        json!([{"kind":"external","projectId":"2555111228124673123","agentId":"release","url":"unregistered"}]),
        json!((1..=9).map(member).collect::<Vec<_>>()),
    ] {
        args["peers"] = peers;
        assert!(send_request(&args, "mac", "chat").is_err());
    }
}

#[test]
fn evidence_is_bound_to_the_exact_request_and_ordered_members() {
    let args = args();
    let (request, receipt) = send_request(&args, "mac", "chat").unwrap();
    let valid = reply(&request);
    let original = &request["params"]["message"]["messageId"];
    let (retry, _) = send_request(&args, "mac", "chat").unwrap();
    assert_ne!(retry["id"], request["id"]);
    assert_ne!(
        send_request(&args, "mac", "different-chat").unwrap().0["params"]["message"]["messageId"],
        *original
    );
    assert_eq!(retry["params"]["message"]["messageId"], *original);
    let mut next = args.clone();
    next["requestId"] = json!("second-report");
    assert_ne!(
        send_request(&next, "mac", "chat").unwrap().0["params"]["message"]["messageId"],
        *original
    );
    for (key, value) in [
        ("/jsonrpc", json!("1.0")),
        ("/id", retry["id"].clone()),
        ("/result/task/contextId", json!("other")),
        ("/result/task/id", json!("")),
        ("/result/task/status/message/role", json!("ROLE_USER")),
        ("/result/task/artifacts/0/parts/0/data/results", json!([])),
        (
            "/result/task/artifacts/0/parts/0/data/results",
            json!([results()[1], results()[0]]),
        ),
        (
            "/result/task/artifacts/0/parts/0/data/results/0/userId",
            json!("9"),
        ),
        (
            "/result/task/artifacts/0/parts/0/data/results/0/groupId",
            json!("43"),
        ),
        (
            "/result/task/artifacts/0/parts/0/data/results/1/address",
            json!("stale"),
        ),
        (
            "/result/task/artifacts/0/parts/0/data/results/1/items",
            Value::Null,
        ),
        (
            "/result/task/artifacts/0/parts/0/data/results/1/truncated",
            json!("true"),
        ),
    ] {
        let mut response = valid.clone();
        *response.pointer_mut(key).unwrap() = value;
        assert!(
            task_response(&request, response, &receipt).is_err(),
            "{key}"
        );
    }
    let mut response = valid.clone();
    response["error"] = json!({});
    assert!(task_response(&request, response, &receipt).is_err());
    let mut response = valid;
    response["result"]["task"]["artifacts"][0]["parts"][0]["text"] = json!("extra");
    assert!(task_response(&request, response, &receipt).is_err());
    for name in ["get_agent_task", "cancel_agent_task"] {
        let get = task_request(name, &json!({"id":"other"})).unwrap();
        assert!(task_response(&get, reply(&get), &receipt).is_err());
        assert!(task_request(name, &json!({"id":"report","deviceId":"other"})).is_err());
    }
}

#[test]
fn external_approval_is_bound_to_the_exact_direct_owner_message() {
    use crate::runtime_work::handler::{
        command_journal::{CommandState, RuntimeCommand},
        stand_in_proposal_continuations::OWNER,
        ExecutionRequest, SpawnTurnRequest,
    };
    let (_root, handler) = super::super::tests::handler();
    let origin = json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity","askBeforeAct":true,
        "deviceId":"mac","userId":7,"runtimeTaskId":"stand-in-chat-7-primary"});
    let identity = crate::task_runtime::mcp::stand_in_identity(
        &serde_json::from_value(json!({"origin":origin})).unwrap(),
    )
    .unwrap();
    let target = json!({"kind":"external","projectId":"2555111228124673123","agentId":"service","approvedText":"staging v1"});
    let mut request = ExecutionRequest::default();
    request.extra.insert("user_id".into(), json!(7));
    request.extra.insert("origin".into(), origin.clone());
    request
        .extra
        .insert("runtime_command_id".into(), json!("turn"));
    request.extra.insert(
        "runtime_command_input".into(),
        json!({"message":format!("Approved\n{target}")}),
    );
    handler
        .stamp_stand_in_owner_request(&identity.task_id, &mut request, false, true)
        .unwrap();
    let owner = request.extra[OWNER].clone();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: identity.task_id.clone(),
        runtime_handle: json!({"origin":origin,(OWNER):owner,"executionRequest":request}),
        ..Default::default()
    });
    let turn: SpawnTurnRequest =
        serde_json::from_value(json!({"localTaskId":identity.task_id,"request":request})).unwrap();
    let command = RuntimeCommand::from_turn(&turn, CommandState::Started)
        .unwrap()
        .unwrap();
    let check = |args: &Value| handler.require_external_approval(&identity, Some("turn"), args);
    let direct = json!({"targets":[target]});
    let peer = json!({"targets":[{"kind":"agent"}],"peers":[target]});
    assert!(check(&direct).is_err());
    handler
        .command_journal
        .lock()
        .unwrap()
        .insert(command.key(), command);
    check(&direct).unwrap();
    check(&peer).unwrap();
    for (field, value) in [
        ("projectId", json!("2555111228124673124")),
        ("projectId", json!(2555111228124673123_i64)),
        ("agentId", json!("other")),
        ("approvedText", json!("staging v1 plus note")),
    ] {
        let mut changed = peer.clone();
        changed["peers"][0][field] = value;
        assert!(check(&changed).is_err());
    }
    handler.store.update_task(&identity.task_id, |link| {
        link.runtime_handle[OWNER]["cancelled"] = json!(true)
    });
    assert!(check(&direct).is_err());
    assert!(check(&peer).is_err());
    check(&args()).unwrap();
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
    use axum::response::IntoResponse;
    let interrupt = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let router = Router::new().route(&format!("/api{ENDPOINT}"),
            post(move |headers:HeaderMap, Json(body):Json<Value>| { let interrupt=interrupt.clone(); async move {
                assert_eq!(headers["a2a-version"], "1.0");
                assert_eq!(headers["authorization"], "Bearer test");
                assert!(Uuid::parse_str(body["id"].as_str().unwrap()).is_ok());
                if body["method"] == "SendMessage" {
                    let args=args();
                    let message_id=&body["params"]["message"]["messageId"];
                    assert_ne!(*message_id,args["requestId"]);
                    assert!(key(message_id));
                    assert_eq!(body, json!({"jsonrpc":"2.0","id":body["id"],"method":"SendMessage",
                        "params":{"message":{"messageId":message_id,"role":"ROLE_USER",
                            "parts":[{"text":args["message"]},{"data":{"deviceId":"mac","targets":args["targets"]}}]}}}));
                    return Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"task":{
                        "id":"report","contextId":"thread","status":{"state":"TASK_STATE_SUBMITTED"}}}})).into_response();
                }
                assert_eq!(body["method"],"GetTask");
                assert_eq!(body["params"],json!({"id":"report"}));
                if interrupt.swap(false,std::sync::atomic::Ordering::Relaxed) {
                    return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
                Json(reply(&body)).into_response()
            }}))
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
        call("send_agent_message", args()).await.unwrap_err().code,
        "permission_denied"
    );
    handler.upsert_local_task(owner_chat);
    assert_eq!(
        call("collaborate", json!({})).await.unwrap_err().code,
        "permission_denied"
    );
    let reads = handler.store.full_task_read_count();
    assert_eq!(
        call("send_agent_message", args()).await.unwrap_err().code,
        "permission_denied"
    );
    let mut first = args();
    first.as_object_mut().unwrap().remove("contextId");
    let pending = call("send_agent_message", first).await.unwrap();
    let resume = &pending["next"]["get_agent_task"];
    assert_eq!(*resume, json!({"requestId":"first-report"}));
    assert_eq!(
        call("get_agent_task", resume.clone()).await.unwrap()["artifacts"][0]["parts"][0]["data"]
            ["results"],
        results()
    );
    let scope = handler
        .agent_scope(
            &identity,
            handler.backend_connection.lock().unwrap().as_ref().unwrap(),
        )
        .unwrap();
    let saved = scope::require_receipt(&store, &scope, &pending["id"]).unwrap();
    assert_eq!(saved.targets, validate_targets(&args()).unwrap().targets);
    let mut changed = args();
    changed["targets"][0] = member(8);
    assert_ne!(saved.targets, validate_targets(&changed).unwrap().targets);
    let encoded = json!(saved).to_string();
    assert!(!encoded.contains("addr-8") && !encoded.contains("org/repo"));
    assert!(scope::pending_id(&store, "unrelated", &json!("first-report")).is_err());
    assert!(
        scope::remember_pending(&store, &scope, &json!("first-report"), &json!("other")).is_err()
    );
    assert_eq!(
        call("get_agent_task", json!({"requestId":"first-report"}))
            .await
            .unwrap()["id"],
        "report"
    );
    let joint = json!({"id":"joint","contextId":"discussion"});
    let required = json!({"targets":[{"kind":"agent","teamId":11,"instanceId":"current"}],
        "peers":[{"kind":"external","projectId":"4","agentId":"service","approvedText":"this turn only"}],
        "requireAllPeers":true});
    let expected = validate_targets(&required).unwrap();
    scope::remember(&store, &scope, &joint, &expected).unwrap();
    let saved = scope::require_receipt(&store, &scope, &joint["id"]).unwrap();
    assert!(saved.require_all_peers);
    assert_eq!(saved.context_id.as_deref(), joint["contextId"].as_str());
    assert_eq!(saved.peers, expected.peers);
    assert_eq!(saved.peers.len(), 1);
    let encoded = json!(saved).to_string();
    assert!(!encoded.contains("this turn only") && !encoded.contains("service"));
    let mut changed = required;
    changed["peers"][0]["agentId"] = json!("unapproved");
    assert_ne!(saved.peers, validate_targets(&changed).unwrap().peers);
    assert!(scope::require_receipt(&store, "unrelated", &joint["id"]).is_err());
    let get = json!({"id":"report"});
    assert_eq!(
        call("get_agent_task", get.clone()).await.unwrap()["contextId"],
        "thread"
    );
    handler
        .store
        .update_task(&identity.task_id, |link| link.created_at += 1);
    for name in ["get_agent_task", "cancel_agent_task"] {
        assert_eq!(
            call(name, get.clone()).await.unwrap_err().code,
            "permission_denied"
        );
    }
    assert_eq!(
        call("send_agent_message", args()).await.unwrap_err().code,
        "permission_denied"
    );
    assert_eq!(
        call("find_agents", json!({})).await.unwrap_err().code,
        "permission_denied"
    );
    assert_eq!(
        store.personal_stand_in(7, "mac").unwrap()["primary"]["enabled"],
        false
    );
    assert_eq!(handler.store.full_task_read_count(), reads);
    server.abort();
}
