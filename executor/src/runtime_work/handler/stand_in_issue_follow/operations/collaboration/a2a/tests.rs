use super::*;

fn member(id: u32) -> Value {
    json!({"kind":"assistant","groupId":"42","userId":id.to_string(),"address":format!("addr-{id}"),
        "start":"2026-01-01T08:00:00+08:00","end":"2026-02-01T00:00:00Z",
        "source":{"repository":"org/repo"}})
}

fn args() -> Value {
    json!({"requestId":"first-report","message":"Collect releases","contextId":"thread",
        "targets":[member(8),member(9)]})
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
fn directory_targets_preserve_membership_and_require_a_window_and_source() {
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
        groups["actions"]["find_agents"].clone(),
        json!([{"name":"Docs","knowledgeBaseId":11}]),
    );
    let mut target = members["items"][0]["target"].clone();
    assert!(target_id(&target).is_err());
    target["start"] = member(8)["start"].clone();
    target["end"] = member(8)["end"].clone();
    target["source"] = sources["items"][0]["source"].clone();
    assert_eq!(target["groupId"], "42");
    assert_eq!(target_id(&target).unwrap(), "assistant:8");
    let agents = page(
        json!({}),
        json!([{"kind":"agent","name":"A","description":"A","teamId":3,"instanceId":"agent-3"}]),
    );
    assert_eq!(target_id(&agents["items"][0]["target"]).unwrap(), "team:3");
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
    valid["targets"][0]["source"] = json!({"knowledgeBaseId":1});
    assert!(send_request(&valid, "mac", "chat").is_ok());
    let members: Vec<_> = (1..=24).map(member).collect();
    let mut batch = valid.clone();
    batch["targets"] = json!(members);
    assert!(send_request(&batch, "mac", "chat").is_ok());
    batch["targets"].as_array_mut().unwrap().push(member(25));
    assert!(send_request(&batch, "mac", "chat").is_err());
    for (key, value) in [
        ("requestId", json!("")),
        ("targets", json!([])),
        ("targets", json!([member(8), member(8)])),
        ("deviceId", json!("other")),
        ("peers", json!([member(8)])),
        ("text", json!("extra")),
        ("message", json!(" ")),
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
        ("end", json!("2026-02-01T00:00:00.001Z")),
        ("end", valid["targets"][0]["start"].clone()),
        ("start", json!("2026-01-02")),
        ("source", json!({"repository":"a/b","knowledgeBaseId":1})),
        ("source", json!({"knowledgeBaseId":0})),
        ("source", json!({})),
        ("source", json!({"knowledgeBaseId":"42"})),
        ("source", json!({"repository":"a/.."})),
        ("source", json!({"repository":"a/b","text":"extra"})),
    ] {
        let mut invalid = valid.clone();
        invalid["targets"][0][key] = value;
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
    args["message"] = external["approvedText"].clone();
    assert!(send_request(&args, "mac", "chat").is_ok());
    args["targets"] = json!([agent]);
    args["peers"] = json!([external, member(8)]);
    let sent = send_request(&args, "mac", "chat").unwrap();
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
    assert!(task_response(&sent, response.clone(), &args).is_ok());
    let mut required = args.clone();
    required["requireAllPeers"] = json!(true);
    let required_request = send_request(&required, "mac", "chat").unwrap();
    assert_eq!(
        required_request["params"]["message"]["parts"][1]["data"]["requireAllPeers"],
        true
    );
    assert!(task_response(&sent, response.clone(), &required).is_err());
    let peer_reply = json!({"kind":"external","name":"Release","projectId":"2555111228124673123","agentId":"release","answer":"Ready"});
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([peer_reply, results()[0]]);
    assert!(task_response(&sent, response.clone(), &required).is_ok());
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([peer_reply]);
    assert!(task_response(&sent, response.clone(), &args).is_ok());
    response.pointer_mut(path).unwrap()[0]["delegations"][0]["projectId"] =
        json!("2555111228124673124");
    assert!(task_response(&sent, response.clone(), &args).is_err());
    response.pointer_mut(path).unwrap()[0]["delegations"] = json!([results()[1]]);
    assert!(task_response(&sent, response, &args).is_err());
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
    let request = send_request(&args, "mac", "chat").unwrap();
    let valid = reply(&request);
    let original = &request["params"]["message"]["messageId"];
    let retry = send_request(&args, "mac", "chat").unwrap();
    assert_ne!(retry["id"], request["id"]);
    assert_ne!(
        send_request(&args, "mac", "different-chat").unwrap()["params"]["message"]["messageId"],
        *original
    );
    assert_eq!(retry["params"]["message"]["messageId"], *original);
    let mut next = args.clone();
    next["requestId"] = json!("second-report");
    assert_ne!(
        send_request(&next, "mac", "chat").unwrap()["params"]["message"]["messageId"],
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
        assert!(task_response(&request, response, &args).is_err(), "{key}");
    }
    let mut response = valid.clone();
    response["error"] = json!({});
    assert!(task_response(&request, response, &args).is_err());
    let mut response = valid;
    response["result"]["task"]["artifacts"][0]["parts"][0]["text"] = json!("extra");
    assert!(task_response(&request, response, &args).is_err());
    for name in ["get_agent_task", "cancel_agent_task"] {
        let get = task_request(name, &json!({"id":"other"})).unwrap();
        assert!(task_response(&get, reply(&get), &args).is_err());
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
    scope::remember(&store, &scope, &joint, &required).unwrap();
    let saved = scope::require_binding(&store, &scope, "id", &joint["id"]).unwrap();
    assert_eq!(saved["requireAllPeers"], true);
    assert_eq!(saved["contextId"], joint["contextId"]);
    assert_eq!(
        saved["peers"],
        json!([{"kind":"external","projectId":"4","agentId":"service"}])
    );
    assert!(scope::require_binding(&store, "unrelated", "id", &joint["id"]).is_err());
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
