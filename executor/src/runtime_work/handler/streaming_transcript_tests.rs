use super::*;

fn run_native_transcript_test(test: impl std::future::Future<Output = ()>) {
    crate::test_env::run_with_executor_home(async {
        let home = crate::config::paths::executor_home();
        let _homes = [
            "HOME",
            "CODEX_HOME",
            "WEGENT_CODEX_HOME",
            "WEGENT_WORKBENCH_HOME",
            "WEGENT_CAPABILITIES_HOME",
            "CODEX_SQLITE_HOME",
        ]
        .map(|key| ScalarEnv::set(key, home.to_str().unwrap()));
        test.await;
    });
}

#[test]
fn native_transcript_keeps_live_process_text_open_for_buffered_deltas() {
    run_native_transcript_test(verify_live_process_text());
}

async fn verify_live_process_text() {
    let (mut handler, root) = isolated_runtime_work_handler("streaming-process-text");
    let (sender, mut events) = broadcast::channel(16);
    handler.event_tx = Some(sender);
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    install_native_history(
        &mut handler,
        &root,
        vec![json!({"id":"turn-1","status":"inProgress","items":[
            {"id":"saved","type":"agentMessage","phase":"commentary","text":"Ready"}
        ]})],
        None,
    );
    handler.register_thread_event_route_from_store("thread-1");
    handler.route_codex_notification(json!({"method":"turn/started","params":{
        "threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress"}
    }}));
    handler.route_codex_notification(json!({"method":"item/started","params":{
        "threadId":"thread-1","turnId":"turn-1",
        "item":{"id":"progress","type":"agentMessage","phase":"commentary","text":""}
    }}));
    let delta = |text: &str| {
        json!({"method":"item/agentMessage/delta","params":{
            "threadId":"thread-1","turnId":"turn-1","itemId":"progress","delta":text
        }})
    };
    handler.route_codex_notification(delta("Checking"));
    let response = handler
        .handle_runtime_rpc(json!({
            "method":"runtime.tasks.transcript",
            "payload":{"taskId":"task-1","transcriptProtocolVersion":2}
        }))
        .await
        .unwrap();
    handler.route_codex_notification(delta(" files"));
    handler.route_codex_notification(json!({"method":"item/completed","params":{
        "threadId":"thread-1","turnId":"turn-1",
        "item":{"id":"progress","type":"agentMessage","phase":"commentary","text":"Checking files"}
    }}));
    let updates = process_text_updates(&mut events);
    let completed = handler.active_codex_transcript_messages("task-1");
    handler.route_codex_notification(json!({"method":"item/agentMessage/delta","params":{
        "threadId":"thread-1","turnId":"turn-1","itemId":"unfinished","delta":"Partial"
    }}));
    handler.route_codex_notification(json!({"method":"turn/completed","params":{
        "threadId":"thread-1","turn":{"id":"turn-1","status":"interrupted","items":[]}
    }}));
    let interrupted = completed_transcript_messages(&handler.local_task_link("task-1").unwrap());
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    fs::remove_dir_all(root).unwrap();

    let page = crate::runtime_work::transcript_transport::TranscriptDecoder::default()
        .push(&response)
        .unwrap()
        .expect("short process text must fit in a single transcript chunk");
    assert_eq!(page["running"], true);
    let items = &page["turns"][0]["items"];
    assert_eq!(items[0]["block"]["status"], "done");
    let block = &items[1]["block"];
    assert_eq!(block["id"], "progress");
    assert_eq!(block["content"], "Checking");
    assert_eq!(updates.len(), 2);
    assert_eq!(updates[0]["block_id"], block["id"]);
    assert_eq!(updates[0]["updates"]["content_offset"], 8);
    assert_eq!(updates[0]["updates"]["content_delta"], " files");
    assert_eq!(updates[0]["updates"]["status"], "streaming");
    assert_eq!(updates[1]["block_id"], block["id"]);
    assert_eq!(updates[1]["updates"], json!({"status":"done"}));
    assert_eq!(block["status"], updates[0]["updates"]["status"]);
    assert_eq!(completed[0]["blocks"][0]["content"], "Checking files");
    assert_eq!(completed[0]["blocks"][0]["status"], "done");
    assert_eq!(interrupted[0]["status"], "cancelled");
    assert_eq!(interrupted[0]["blocks"][1]["content"], "Partial");
    assert_eq!(interrupted[0]["blocks"][1]["status"], "done");
}

fn process_text_updates(events: &mut broadcast::Receiver<Value>) -> Vec<Value> {
    let mut updates = Vec::new();
    loop {
        match events.try_recv() {
            Ok(mut event) if event["event"] == "response.block.updated" => {
                updates.push(event["payload"]["data"].take());
            }
            Ok(_) => {}
            Err(broadcast::error::TryRecvError::Empty) => return updates,
            Err(error) => panic!("reading process text events: {error}"),
        }
    }
}

#[test]
fn native_transcript_preserves_text_identity_and_order() {
    run_native_transcript_test(verify_text_identity_and_order());
}

async fn verify_text_identity_and_order() {
    let (mut handler, root) = isolated_runtime_work_handler("streaming-transcript-identity");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    );
    link.thread_id = Some("thread-1".to_owned());
    set_transcript_snapshot_messages(&mut link.runtime_handle, "thread-1", Vec::new(), None, None);
    handler.upsert_local_task(link);
    start_test_execution(&handler, "task-1");
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    for (id, phase, text) in [
        ("progress-1", "commentary", "Inspecting the code."),
        ("progress-2", "commentary", "The implementation is ready."),
    ] {
        handler.record_active_codex_transcript_item(
            "task-1",
            "turn-1",
            &json!({
                "method": "item/completed",
                "params": {"item": {"id": id, "type": "agentMessage", "phase": phase, "text": text}}
            }),
        );
    }
    handler.record_active_codex_transcript_item("task-1", "turn-1", &json!({
        "method": "item/started",
        "params": {"item": {"id": "final-1", "type": "agentMessage", "phase": "final_answer", "text": ""}}
    }));
    install_native_history(
        &mut handler,
        &root,
        vec![json!({"id":"turn-1","status":"inProgress","items":[
          {"id":"progress-1","type":"agentMessage","phase":"commentary","text":"Inspecting the code."},
          {"id":"progress-2","type":"agentMessage","phase":"commentary","text":"The implementation is ready."}
        ]})],
        None,
    );
    let mut expected_content = String::new();
    for delta in ["First paragraph.\n\n", "Second paragraph."] {
        expected_content.push_str(delta);
        handler.record_active_codex_transcript_item(
            "task-1",
            "turn-1",
            &json!({
                "method": "item/agentMessage/delta",
                "params": {"itemId": "final-1", "delta": delta}
            }),
        );
        let response = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.transcript", "payload": {"taskId": "task-1"}
            }))
            .await
            .expect("the running cache must serve the transcript");
        let items = response["turns"][0]["items"].as_array().unwrap();
        assert_eq!(response["running"], true);
        assert_eq!(
            items
                .iter()
                .map(|item| item["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["progress-1", "progress-2", "final-1"]
        );
        assert_eq!(items[0]["type"], "block");
        assert_eq!(items[2]["type"], "assistant_text");
        assert_eq!(items[2]["content"], expected_content);
        assert_eq!(
            items,
            response["messages"][0]["runtimeItems"].as_array().unwrap()
        );
    }
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    let _ = fs::remove_dir_all(root);
}

#[test]
fn cached_transcript_does_not_rebuild_empty_native_items_from_aggregate_content() {
    let turns = transcript_canonical_turns(
        &[json!({
            "id": "aggregate", "turnId": "turn-1", "role": "assistant",
            "content": "Presentation only", "runtimeItems": [],
            "blocks": [{"id": "presentation-block", "type": "text"}]
        })],
        TranscriptTurnItemSource::CachedMessages,
    );
    assert_eq!(turns[0]["items"], json!([]));
}

#[test]
fn retry_discards_provisional_agent_text_from_the_active_transcript() {
    let (handler, root) = isolated_runtime_work_handler("streaming-transcript-retry");
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item("task-1", "turn-1", &json!({
        "method": "item/completed",
        "params": {"item": {"id": "progress", "type": "agentMessage", "phase": "commentary", "text": "Checking."}}
    }));
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/agentMessage/delta",
            "params": {"itemId": "abandoned", "delta": "Unfinished"}
        }),
    );
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/started",
            "params": {"item": {"id": "plan", "type": "plan", "text": ""}}
        }),
    );
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "error",
            "params": {"willRetry": true, "error": {"codexErrorInfo": {
                "responseStreamDisconnected": {"httpStatusCode": null}
            }}}
        }),
    );

    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/plan/delta",
            "params": {"itemId": "plan", "delta": "Continue."}
        }),
    );

    let messages = handler.active_codex_transcript_messages("task-1");
    let items = messages[0]["runtimeItems"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], "progress");
    assert_eq!(items[1]["id"], "plan-plan");
    assert_eq!(messages[0]["blocks"][1]["content"], "Continue.");
    let _ = fs::remove_dir_all(root);
}
