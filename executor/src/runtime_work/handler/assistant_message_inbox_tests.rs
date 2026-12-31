// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use axum::{
    extract::Query,
    routing::{get, post},
    Json, Router,
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn durable_backend_assistant_message_is_delivered_once_and_acknowledged() {
    // Verifying the inbox owner clears process-wide connection manifests.
    crate::test_env::run_with_executor_home(verify_assistant_message_inbox());
}

async fn verify_assistant_message_inbox() {
    let reads = Arc::new(AtomicUsize::new(0));
    let observed_reads = reads.clone();
    let devices = Arc::new(Mutex::new(Vec::new()));
    let observed_devices = devices.clone();
    let acks = Arc::new(Mutex::new(Vec::new()));
    let observed_acks = acks.clone();
    let router = Router::new()
        .route(
            "/api/v1/assistant-messages",
            get(
                move |Query(query): Query<std::collections::HashMap<String, String>>| {
                    let observed_reads = observed_reads.clone();
                    let observed_devices = observed_devices.clone();
                    async move {
                        observed_reads.fetch_add(1, Ordering::SeqCst);
                        observed_devices
                            .lock()
                            .unwrap()
                            .push(query["deviceId"].clone());
                        let after = query["after"].parse::<i64>().unwrap();
                        Json(if after == 0 {
                            json!({
                                "events":[{ "sequence":1,"status":"pending","payload":{"userId":7,"roleId":"not-ready","clientMessageId":"blocked","content":"Unready role"}}, {
                                    "sequence":2,
                                    "status":"pending",
                                    "payload":{
                                        "userId":7,
                                        "roleId":null,
                                        "clientMessageId":"meeting-1",
                                        "content":"Weekly sync notes are ready",
                                        "source":{"provider":"meeting","title":"Weekly sync"}
                                    }
                                }],
                                "cursor":2,
                                "has_more":false
                            })
                        } else {
                            json!({"events":[],"cursor":after,"has_more":false})
                        })
                    }
                },
            ),
        )
        .route(
            "/api/devices/runtime-owner",
            get(|| async { Json(json!({"id":7,"user_name":"admin"})) }),
        )
        .route(
            "/api/v1/assistant-messages/ack",
            post(move |Json(body): Json<Value>| {
                let observed_acks = observed_acks.clone();
                async move {
                    observed_acks.lock().unwrap().push(body.clone());
                    Json(json!({"acknowledged":true,"sequence":body["sequence"]}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let (mut handler, root) = isolated_runtime_work_handler("assistant-message-inbox");
    handler = handler.with_backend_device_route(Arc::new(Mutex::new(Some("device-1".into()))));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend.clone(),
        auth_token: "wg-test".into(),
        authenticated_user_id: None,
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "device-1").unwrap();
    settings["primary"] = json!({
        "enabled":true,
        "prompt":"",
        "preferences":"",
        "connections":[]
    });
    store
        .save_personal_stand_in(7, "device-1", settings)
        .unwrap();
    let mut link = RuntimeTaskLink::new_pending(
        "stand-in-chat-7-primary".into(),
        "/tmp/project".into(),
        "Assistant".into(),
    );
    link.thread_id = Some("thread-1".into());
    link.runtime_handle = json!({
        "origin":{"type":"stand_in_identity","userId":7,"standInId":"@primary"},
        "lastTurnId":"current"
    });
    handler.upsert_local_task(link);
    install_native_history(
        &mut handler,
        &root,
        vec![json!({
            "id":"current",
            "status":"completed",
            "items":[{"id":"current-text","type":"agentMessage","phase":"final_answer","text":"Current"}]
        })],
        None,
    );
    fs::write(
        root.join("thread_read.json"),
        json!({"thread":{"id":"thread-1","status":{"type":"notLoaded"}}}).to_string(),
    )
    .unwrap();
    fs::write(root.join("thread_inject_items.json"), "{}").unwrap();

    handler.collect_assistant_message_inbox().await.unwrap();
    handler.collect_assistant_message_inbox().await.unwrap();

    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert_eq!(
        devices.lock().unwrap().as_slice(),
        &["device-1".to_owned(), "device-1".to_owned()]
    );
    assert_eq!(
        acks.lock().unwrap().as_slice(),
        &[json!({"sequence":2,"deviceId":"device-1"})]
    );
    assert_eq!(
        store
            .assistant_delivery_cursor(7, &backend, "device-1")
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .due_assistant_deliveries(7, &backend, "device-1", i64::MAX)
            .unwrap()
            .len(),
        1
    );
    let calls = fs::read_to_string(root.join("requests.jsonl")).unwrap();
    assert_eq!(calls.matches("thread/resume").count(), 1);
    assert_eq!(calls.matches("thread/inject_items").count(), 1);
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    drop(store);
    server.abort();
}
