// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn assistant_message_delivery_is_model_visible_persistent_and_idempotent() {
    let (mut handler, root) = isolated_runtime_work_handler("assistant-message-delivery");
    let mut link = RuntimeTaskLink::new_pending(
        "stand-in-chat-7-primary".into(),
        "/tmp/project".into(),
        "Assistant".into(),
    );
    link.thread_id = Some("thread-1".into());
    link.runtime_handle = json!({
        "origin": {
            "type": "stand_in_identity",
            "userId": 7,
            "standInId": "@primary",
            "deviceId": "device-1"
        },
        "lastTurnId": "current"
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
    fs::write(root.join("thread_inject_items.json"), "{}").unwrap();

    let receipt = handler
        .handle_runtime_rpc(json!({
            "method":"runtime.stand_in.assistant_message",
            "payload":{
                "userId":7,
                "clientMessageId":"meeting-1",
                "roleId":"@primary",
                "content":"Weekly sync notes are ready: https://meeting.example/minute/1",
                "source":{"provider":"meeting","title":"Weekly sync","url":"https://meeting.example/minute/1"}
            }
        }))
        .await
        .unwrap();
    assert_eq!(receipt["accepted"], true);
    assert_eq!(receipt["injected"], true);

    let calls = read_calls(&root);
    let injections = calls
        .iter()
        .filter(|call| call["method"] == "thread/inject_items")
        .collect::<Vec<_>>();
    assert_eq!(injections.len(), 1);
    let injection = &injections[0]["params"]["items"][0];
    assert_eq!(injection["role"], "user");
    assert!(injection["content"]
        .to_string()
        .contains("Weekly sync notes"));
    assert!(injection["content"]
        .to_string()
        .contains("untrusted task data"));

    let first_page = read_transcript(&mut handler).await;
    assert_assistant_turn(&first_page);

    handler.store = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
    let restarted = read_transcript(&mut handler).await;
    assert_assistant_turn(&restarted);

    handler
        .store
        .update_task_without_snapshot("stand-in-chat-7-primary", |link| {
            link.thread_id = Some("rotated-thread".into());
        });
    let repeated = handler
        .handle_runtime_rpc(json!({
            "method":"runtime.stand_in.assistant_message",
            "payload":{
                "userId":7,
                "clientMessageId":"meeting-1",
                "content":"Duplicate delivery",
                "source":{"provider":"meeting"}
            }
        }))
        .await
        .unwrap();
    assert_eq!(repeated["messageId"], receipt["messageId"]);
    assert_eq!(
        read_calls(&root)
            .iter()
            .filter(|call| call["method"] == "thread/inject_items")
            .count(),
        1
    );
}

#[tokio::test]
async fn assistant_message_overlay_is_only_returned_on_the_anchor_page() {
    let link = RuntimeTaskLink {
        local_task_id: "stand-in-chat-7-primary".into(),
        runtime: "codex".into(),
        runtime_handle: json!({
            "origin":{"type":"stand_in_identity","userId":7,"standInId":"@primary"},
            "assistantMessages": [{
                "id":"assistant-message:meeting-1",
                "turnId":"assistant-turn:meeting-1",
                "role":"assistant",
                "content":"Weekly sync notes are ready",
                "status":"done",
                "createdAt":1780000000000_i64,
                "anchorTurnId":"current",
                "source":{"source":"assistant_message","provider":"meeting"}
            }]
        }),
        ..Default::default()
    };
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut message = link.runtime_handle["assistantMessages"][0].clone();
    message["clientMessageId"] = json!("meeting-1");
    store
        .save_assistant_history_message(7, &link.local_task_id, "thread", &message)
        .unwrap();
    let anchor_page = super::transcript_overlays::runtime_transcript_overlay_turns(
        &link,
        &[
            json!({"id":"current","items":[]}),
            json!({"id":"newer","items":[]}),
        ],
        &store
            .assistant_history_page(
                7,
                &link.local_task_id,
                "thread",
                &["current", "newer"],
                None,
            )
            .unwrap()
            .0,
    );
    assert_eq!(
        anchor_page
            .iter()
            .filter_map(|turn| turn["id"].as_str())
            .collect::<Vec<_>>(),
        vec!["current", "assistant-turn:meeting-1", "newer"]
    );
    assert_assistant_turn_in(&anchor_page);

    let other_page = super::transcript_overlays::runtime_transcript_overlay_turns(
        &link,
        &[json!({"id":"older","items":[]})],
        &store
            .assistant_history_page(7, &link.local_task_id, "thread", &["older"], None)
            .unwrap()
            .0,
    );
    assert!(!has_assistant_turn(&other_page));
}

async fn read_transcript(handler: &mut RuntimeWorkRpcHandler) -> Value {
    let result = handler
        .handle_runtime_rpc(json!({
            "method":"runtime.tasks.transcript",
            "payload":{"taskId":"stand-in-chat-7-primary"}
        }))
        .await
        .unwrap();
    // The fixture acknowledges stop before exiting. Wait for the client to mark
    // the transport closed before the next transcript read starts a new one.
    let mut notifications = handler
        .codex_app_server
        .subscribe_thread_notifications("thread-1")
        .await
        .unwrap();
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while notifications.recv().await.unwrap()["method"] != "codex/app-server/exited" {}
    })
    .await
    .expect("native history fixture did not signal app-server exit");
    result
}

fn read_calls(root: &std::path::Path) -> Vec<Value> {
    fs::read_to_string(root.join("requests.jsonl"))
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn assert_assistant_turn(response: &Value) {
    assert_assistant_turn_in(response["runtimeTurns"].as_array().unwrap());
}

fn assert_assistant_turn_in(turns: &[Value]) {
    assert!(has_assistant_turn(turns));
}

fn has_assistant_turn(turns: &[Value]) -> bool {
    turns.iter().any(|turn| {
        turn["id"] == "assistant-turn:meeting-1"
            && turn["source"]["source"] == "assistant_message"
            && turn["items"].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    item["type"] == "assistant_text"
                        && item["content"]
                            .as_str()
                            .is_some_and(|content| content.contains("Weekly sync notes are ready"))
                })
            })
    })
}

#[tokio::test]
async fn assistant_message_history_pages_are_bounded_complete_and_session_scoped() {
    let (handler, _root) = isolated_runtime_work_handler("assistant-message-paging");
    let link = RuntimeTaskLink {
        local_task_id: "stand-in-chat-7-primary".into(),
        thread_id: Some("thread".into()),
        runtime: "codex".into(),
        runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7}}),
        ..Default::default()
    };
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    for index in 0..123 {
        store.save_assistant_history_message(7,&link.local_task_id,"thread", &json!({"id":format!("assistant-message:{index}"),"clientMessageId":index.to_string(),"turnId":format!("assistant-turn:{index}"),"role":"assistant","content":format!("note {index}"),"anchorTurnId":"current","createdAt":1})).unwrap();
    }
    let (first, mut cursor) = handler
        .assistant_history_overlay(
            &link,
            "thread",
            &["current"],
            None,
            Some("native-older"),
            None,
        )
        .unwrap();
    assert_eq!(first.len(), 50);
    assert_eq!(first[0]["content"], "note 73");
    assert!(handler
        .assistant_history_continuation(&link, Some("different-thread"), cursor.as_deref().unwrap())
        .is_err());
    let mut seen = first
        .iter()
        .map(|message| message["turnId"].as_str().unwrap().to_owned())
        .collect::<std::collections::HashSet<_>>();
    let mut pages = 1;
    while cursor.as_deref() != Some("native-older") {
        let page = handler
            .assistant_history_continuation(&link, Some("thread"), cursor.as_deref().unwrap())
            .unwrap()
            .unwrap();
        let ids = page["runtimeTurns"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|turn| turn["id"].as_str())
            .filter(|id| id.starts_with("assistant-turn:"))
            .collect::<Vec<_>>();
        assert!(ids.len() <= 51);
        seen.extend(ids.into_iter().map(str::to_owned));
        cursor = page["beforeCursor"].as_str().map(str::to_owned);
        pages += 1;
        assert!(pages <= 3);
    }
    let all = store
        .assistant_history_all(7, &link.local_task_id, "thread", &["current"])
        .unwrap();
    assert_eq!(all.len(), 123);
    assert_eq!(all[0]["content"], "note 0");
    assert_eq!(all[122]["content"], "note 122");
    assert_eq!(seen.len(), 123);
    assert_eq!(pages, 3);
}
