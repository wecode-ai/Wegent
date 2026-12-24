use super::super::tests::{context, seed, EnvGuard};
use super::*;
use crate::runtime_work::handler::tests::install_native_history;
use crate::task_runtime::personal_stand_in::{DINGTALK_PROVIDER, EMAIL_PROVIDER};

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn project_granted_resource_sends_and_wakes_only_the_original_issue() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
    install_native_history(&mut handler, root.path(), vec![], None);
    std::fs::write(root.path().join("thread_goal_get.json"), r#"{"goal":null}"#).unwrap();
    let mut link = seed(&handler, "agent-task");
    // The native Goal API accepts Codex UUIDs, unlike the generic control test links.
    link.thread_id = Some("c0dd0000-0000-4000-8000-000000000042".into());
    link.workspace_path = root.path().to_string_lossy().into_owned();
    let origin = json!({"type":"board_task","dispatch_role":"executor","cloudProjectId":"42","loopItemId":"item","executionId":9,"projectConnectionSend":true});
    link.runtime_handle["origin"] = origin.clone();
    link.runtime_handle["executionRequest"]["origin"] = origin.clone();
    link.runtime_handle["executionRequest"]["user_id"] = json!(7);
    handler.store.upsert_task(link.clone());
    let mut request = context("agent-task").request;
    request.extra.insert("origin".into(), origin.clone());
    let caller = ControlContext::for_issue_events(&request).unwrap();
    let app = axum::Router::new()
        .route(
            "/api/v1/runtime-tasks/project-connections",
            axum::routing::get(grant_query),
        )
        .route(
            "/wework/connections/v1/rpc",
            axum::routing::post(connection_host),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    handler.configure_connection_host(json!({"url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)})).unwrap();
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: format!("http://{address}/api"),
        auth_token: "test-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    });
    let goal = handler
        .get_task_goal(json!({"taskId":"agent-task"}))
        .await
        .unwrap();
    assert_eq!(goal["accepted"], true, "{goal}");
    let catalog = handler
        .control_operation(&caller, "list_connection_event_providers", json!({}))
        .await
        .unwrap();
    assert_eq!(catalog["items"].as_array().unwrap().len(), 2);
    assert!(!catalog.to_string().contains("private/unrelated"));
    assert!(!catalog.to_string().contains("hidden"));
    let page = handler
        .control_operation(
            &caller,
            "list_connection_event_resources",
            json!({"provider_id":EMAIL_PROVIDER,"kind":"inbox","query":""}),
        )
        .await
        .unwrap();
    let mut args = json!({"wait_for_event":true,"subscription_key":"mail","source":page["items"][0],"match":{"/topicId":"expected"},"continuation":"Review the reply","timeout_seconds":345600});
    let mut wrong = args.clone();
    wrong["source"]["profile"] = json!("private");
    assert_eq!(
        handler
            .control_operation(&caller, "subscribe_connection_events", wrong)
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    let armed = handler
        .control_operation(&caller, "subscribe_connection_events", args.clone())
        .await
        .unwrap();
    assert_eq!(armed["subscription"]["timeout_seconds"], 345600);
    let message = json!({"source":args["source"],"message_key":"one","to":"person@example.com","subject":"Question","text":"Please respond"});
    let mut no_send = caller.clone();
    no_send.request.extra.get_mut("origin").unwrap()["projectConnectionSend"] = json!(false);
    assert!(handler
        .control_operation(&no_send, "send_project_message", message.clone())
        .await
        .is_err());
    let sent = handler
        .control_operation(&caller, "send_project_message", message)
        .await
        .unwrap();
    assert_eq!(sent["messageId"], "sent-1");
    verify_project_dingtalk_send(&handler, &caller).await;
    handler.preparing_turns.lock().unwrap().insert(
        "agent-task".into(),
        PreparingTurn {
            client_user_message_id: None,
            owner_request: None,
            quota_recheck: None,
            reservation_owner: None,
            issue_grant_owner: None,
            cancellation_requested: false,
        },
    );
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("agent-task".into(), RuntimeTaskKind::Personal.into());
    let id = handler.subscription_id("agent-task", "mail");
    let read = || {
        event_store::transact(&handler.event_subscription_path(), |state| {
            Ok(state["operations"][&id].clone())
        })
        .unwrap()
    };
    handler
        .read_event_observation(&read(), "first", true)
        .await
        .unwrap();
    handler
        .collect_conversation_subscription(&id, read())
        .await
        .unwrap();
    handler
        .collect_conversation_subscription(&id, read())
        .await
        .unwrap();
    let saved = read();
    assert_eq!(saved["status"], "delivered", "{saved}");
    let queued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .snapshot();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        queued[0].request.extra["resource_event_keys"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(queued[0].request.extra["origin"]["loopItemId"], "item");
    args["source"]["profile"] = json!("changed");
    assert!(handler
        .authorize_issue_subscription(&caller, &args["source"], false)
        .await
        .is_err());
    server.abort();
}

async fn connection_host(axum::Json(body): axum::Json<Value>) -> axum::Json<Value> {
    let input = &body["input"];
    let result = match body["method"].as_str().unwrap() {
        "catalog" if input["catalogSource"] == "temporary" => json!({"items":[]}),
        "catalog" => json!({"items":[{"id":"private/unrelated"},
            {"id":EMAIL_PROVIDER,"displayName":"Mail","resourceKinds":["inbox"],
             "availability":{"status":"ready","secret":"hidden"}}]}),
        "validate" => input.clone(),
        "initializeObservation" => {
            assert!(input.get("projectConnectionId").is_none());
            let mut source = input.clone();
            source["boundary"] = json!({"partition":"imap","sequence":10});
            json!({"checkpoint":source["boundary"],"source":source})
        }
        "executeAction" => {
            assert_eq!(input["source"]["profile"], "work");
            assert_eq!(input["from"], "owner@example.com");
            assert_eq!(input["authorization"], "one_time");
            json!({"status":"sent","messageId":"sent-1"})
        }
        "collectObservation" => {
            let event = |uid: u64, topic: &str| {
                json!({
                    "id":format!("imap:{uid}"), "position":{"partition":"imap","sequence":uid},
                    "topicId":topic,"eventType":"mail.received","text":topic,
                    "at":chrono::Utc::now().to_rfc3339()
                })
            };
            json!({"events":[event(11,"other"),event(12,"expected")],
                "nextCheckpoint":{"partition":"imap","sequence":12}})
        }
        _ => panic!("unexpected host request"),
    };
    axum::Json(json!({"ok":true,"result":result}))
}

fn chat_source() -> Value {
    json!({"providerId":DINGTALK_PROVIDER,"profile":"test-project-chat","accountId":"account-1",
        "kind":"direct","id":"peer","name":"Contact"})
}

async fn grant_query(
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> axum::Json<Value> {
    assert_eq!(query["connection_execution"], "9");
    let mut source = json!({"providerId":EMAIL_PROVIDER,"profile":"work","kind":"inbox",
        "id":"INBOX","name":"owner@example.com"});
    let result = if let Some(key) = query.get("connection_id") {
        match key.as_str() {
            "grant" => json!({"source":source,"id":key,"allowSend":true}),
            "chat" => json!({"source":chat_source(),"id":key,"allowSend":true}),
            _ => panic!("Unexpected resource"),
        }
    } else if let Some(provider) = query.get("connection_provider") {
        assert_eq!(provider, EMAIL_PROVIDER);
        source["projectConnectionId"] = json!("grant");
        source["allowSend"] = json!(true);
        json!({"items":[source],"hasMore":false})
    } else {
        json!({"providers":[EMAIL_PROVIDER]})
    };
    axum::Json(
        json!({"device_id":"control-test-device","task_id":"agent-task","task_user_id":7,
        "cloud_project_id":"42","loop_item_id":"item","project_connections":result}),
    )
}

async fn verify_project_dingtalk_send(handler: &RuntimeWorkRpcHandler, caller: &ControlContext) {
    let _transport = crate::runtime_work::dingtalk::inquiry_cli_fixture::install(
        "test-project-chat",
        std::sync::Arc::new(|args| {
            Box::pin(async move {
                assert!(args
                    .windows(2)
                    .any(|pair| pair == ["--open-dingtalk-id", "peer"]));
                Ok(json!({"success":true,"result":{"openTaskId":"receipt","sendStatus":"PENDING"}}))
            })
        }),
    );
    let mut chat = chat_source();
    chat["projectConnectionId"] = json!("chat");
    chat["allowSend"] = json!(true);
    let mut message =
        json!({"source":chat,"to":"other","message_key":"one","text":"Please respond"});
    assert!(handler
        .control_operation(caller, "send_project_message", message.clone())
        .await
        .is_err());
    message["to"] = json!("peer");
    let sent = handler
        .control_operation(caller, "send_project_message", message)
        .await
        .unwrap();
    assert_eq!(sent, json!({"status":"submitted","taskId":"receipt"}));
}
