use super::*;

#[test]
fn explicit_activity_presentation_restores_the_exact_native_turn_without_changing_execution() {
    let internal = "Wework delegated task result: taskId=private-task. Read this exact task";
    let mut payload = json!({
        "message":internal,"clientUserMessageId":"activity-1",
        "executionRequest":{"prompt":internal,"origin":{"type":"stand_in_identity","userId":7}},
        "userMessagePresentation":{"content":"    每日简报已完成  \n","source":{"type":"stand_in_activity"}}
    });
    let execution = payload["executionRequest"].clone();
    normalize_user_message_presentation(&mut payload).unwrap();
    assert_eq!(payload["executionRequest"], execution);
    assert!(payload.get("userMessagePresentation").is_none());
    let request = ExecutionRequest::default();
    assert_eq!(
        cached_user_message("chat", &request, &payload).unwrap()["content"],
        "    每日简报已完成  \n"
    );
    let mut handle = json!({});
    append_runtime_handle_user_message_presentation(
        &mut handle,
        user_message_presentation(&payload).unwrap(),
    );
    bind_runtime_handle_user_message_presentation_to_turn(
        &mut handle,
        "activity-1",
        "turn-activity",
        None,
    );
    let mut link = RuntimeTaskLink::new_pending("chat".into(), "/work".into(), "Chat".into());
    link.runtime_handle = handle;
    let presentations = user_message_presentations(&link);
    let mut messages = vec![
        json!({"id":"old","role":"user","turnId":"turn-original","content":"请整理简报"}),
        json!({"id":"native","role":"user","turnId":"turn-activity","content":internal}),
        json!({"id":"answer","role":"assistant","turnId":"turn-activity","content":"今天最重要的三件事……"}),
    ];
    bind_native_user_presentations(&mut messages, &presentations);
    attach_user_message_presentations(&mut messages, presentations);
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[0]["content"], "请整理简报");
    assert_eq!(messages[1]["clientUserMessageId"], "activity-1");
    assert_eq!(messages[1]["content"], "    每日简报已完成  \n");
    assert_eq!(messages[1]["source"]["type"], "stand_in_activity");
    assert_eq!(messages[2]["content"], "今天最重要的三件事……");
    assert!(!serde_json::to_string(&messages).unwrap().contains(internal));
}

#[test]
fn native_refresh_preserves_explicit_ids_and_rejects_ambiguous_turn_bindings() {
    let presentations = [
        json!({"turnId":"many-inputs","clientUserMessageId":"one"}),
        json!({"turnId":"many-owners","clientUserMessageId":"two"}),
        json!({"turnId":"many-owners","clientUserMessageId":"three"}),
        json!({"turnId":"bound","clientUserMessageId":"four"}),
        json!({"clientUserMessageId":"pending"}),
    ];
    let mut users = [
        json!({"role":"user","turnId":"many-inputs"}),
        json!({"role":"user","turnId":"many-inputs"}),
        json!({"role":"user","turnId":"many-owners"}),
        json!({"role":"user","turnId":"bound","clientUserMessageId":"existing"}),
        json!({"role":"user"}),
    ];
    let expected = users.clone();
    bind_native_user_presentations(&mut users, &presentations);
    assert_eq!(users, expected);
}

#[test]
fn explicit_activity_presentation_rejects_unbound_or_empty_overrides() {
    for mut payload in [
        json!({"clientUserMessageId":"id","userMessagePresentation":null}),
        json!({"clientUserMessageId":"id","userMessagePresentation":{"content":" "}}),
        json!({"userMessagePresentation":{"content":"Visible preview"}}),
    ] {
        let error = normalize_user_message_presentation(&mut payload).unwrap_err();
        assert_eq!(error.code, "bad_request");
    }
}

#[test]
fn guidance_correction_updates_the_guidance_row_without_adding_a_prompt_row() {
    let mut handle = json!({});
    append_runtime_handle_user_message_presentation(
        &mut handle,
        user_message_presentation(&json!({
            "clientUserMessageId": "guidance-1",
            "message": "Original guidance"
        }))
        .expect("guidance presentation"),
    );
    bind_runtime_handle_user_message_presentation_to_turn(
        &mut handle,
        "guidance-1",
        "turn-1",
        None,
    );

    let payload = json!({
        "message": "Wrapped correction prompt",
        "clientUserMessageId": "correction-1",
        "guidanceCorrection": {"clientGuidanceId": "guidance-1", "content": "    Revised guidance  \n"}
    });
    apply_guidance_correction_presentation(&mut handle, &payload);
    let presentations = user_message_presentations(&RuntimeTaskLink {
        runtime_handle: handle.clone(),
        ..RuntimeTaskLink::default()
    });
    let guidance = presentations
        .iter()
        .find(|presentation| presentation["clientUserMessageId"] == "guidance-1")
        .expect("guidance presentation");
    assert_eq!(guidance["content"], "    Revised guidance  \n");
    assert_eq!(guidance["turnId"], "turn-1");
    assert_eq!(guidance["runtimeGuidance"], true);

    let mut correction = user_message_presentation(&payload).expect("correction presentation");
    assert_eq!(correction["suppressUserMessage"], true);
    correction["turnId"] = json!("turn-2");
    let mut messages = vec![
        json!({"id":"guidance-native","role":"user","turnId":"turn-1","content":"Original guidance"}),
        json!({"id":"correction-native","role":"user","turnId":"turn-2","content":"Wrapped correction prompt"}),
        json!({"id":"correction-answer","role":"assistant","turnId":"turn-2","content":"Done"}),
    ];
    attach_user_message_presentations_for_page(
        &mut messages,
        vec![correction],
        &[],
        &[],
        false,
        false,
    );
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[1]["suppressedUserMessage"], true);
    assert_eq!(
        messages[2]["suppressedUserMessage"],
        serde_json::Value::Null
    );
}

#[test]
fn suppressed_presentation_without_a_matching_prompt_adds_no_synthetic_row() {
    let presentation = user_message_presentation(&json!({
        "message": "Wrapped correction prompt",
        "clientUserMessageId": "correction-1",
        "guidanceCorrection": {"clientGuidanceId": "guidance-1", "content": ""}
    }))
    .expect("correction presentation");
    assert_eq!(presentation["suppressUserMessage"], true);
    let mut messages =
        vec![json!({"id":"answer","role":"assistant","turnId":"turn-2","content":"Done"})];
    attach_user_message_presentations_for_page(
        &mut messages,
        vec![presentation],
        &[],
        &[],
        false,
        false,
    );
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["role"], "assistant");
}

#[test]
fn explicit_activity_presentation_continuation_persists_and_binds_preview() {
    let root = tempfile::tempdir().unwrap();
    let (event_tx, mut event_rx) = broadcast::channel(32);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("mac", "unused", event_tx);
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    let mut link = RuntimeTaskLink::new_pending("chat".into(), "/work".into(), "Chat".into());
    link.thread_id = Some("thread".into());
    handler.upsert_local_task(link);
    let mut payload = json!({"message":"internal continuation","clientUserMessageId":"activity-next",
        "userMessagePresentation":{"content":"任务完成，开始汇总结果"}});
    normalize_user_message_presentation(&mut payload).unwrap();
    handler.mark_task_running_for_send(
        "chat",
        "thread",
        "/work",
        &ExecutionRequest::default(),
        &payload,
    );
    handler.record_runtime_turn_id("chat", "next", "turn-before", Some("activity-before"));
    start_test_execution(&handler, "chat");
    let request = ExecutionRequest {
        subtask_id: "next".into(),
        extra: serde_json::from_value(json!({"client_user_message_id":"activity-next"})).unwrap(),
        ..ExecutionRequest::default()
    };
    handler.register_thread_event_route("thread", "chat".into(), request, true);
    handler.route_codex_notification(json!({"method":"turn/started","params":{
        "threadId":"thread","turn":{"id":"turn-next","status":"inProgress"}
    }}));
    // Native user items can arrive before turn/start returns and binds the new send.
    for method in ["item/started", "item/completed"] {
        handler.route_codex_notification(json!({"method":method,"params":{
            "threadId":"thread","turnId":"turn-next","item":{
                "type":"userMessage","id":"native-user","clientId":"activity-next",
                "content":[{"type":"text","text":"internal continuation"}]
            }
        }}));
    }
    let mut events = Vec::new();
    while let Ok(event) = event_rx.try_recv() {
        events.push(event);
    }
    assert!(
        events
            .iter()
            .all(|event| event["event"] != "response.guidance.applied"),
        "{events:?}"
    );
    assert!(!serde_json::to_string(&events)
        .unwrap()
        .contains("internal continuation"));
    handler.record_runtime_turn_id("chat", "next", "turn-next", Some("activity-next"));
    handler.route_codex_notification(json!({"method":"item/completed","params":{
        "threadId":"thread","turnId":"turn-next","item":{
            "type":"userMessage","id":"native-guidance","clientId":"guidance-next",
            "content":[{"type":"text","text":"Owner guidance"}]
        }
    }}));
    let guidance = event_rx.try_recv().unwrap();
    assert_eq!(guidance["event"], "response.guidance.applied");
    assert_eq!(guidance["payload"]["data"]["message"], "Owner guidance");
    assert_eq!(
        guidance["payload"]["data"]["clientGuidanceId"],
        "guidance-next"
    );
    let persisted = handler.local_task_link("chat").unwrap();
    let presentations = user_message_presentations(&persisted);
    let presentation = presentations
        .iter()
        .find(|value| value["clientUserMessageId"] == "activity-next")
        .unwrap();
    assert_eq!(presentation["content"], "任务完成，开始汇总结果");
    assert_eq!(presentation["turnId"], "turn-next");
    assert_eq!(presentation["restoreContent"], true);
}

#[test]
fn queued_connection_event_prompt_is_not_reported_as_guidance_before_route_rebind() {
    let (mut handler, root) = isolated_runtime_work_handler("queued-event-opening-item");
    let (event_tx, mut event_rx) = broadcast::channel(32);
    handler.event_tx = Some(event_tx);
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task-1".into(),
        "/work".into(),
        "Chat".into(),
    ));
    let mut previous = ExecutionRequest::default();
    previous
        .extra
        .insert("client_user_message_id".into(), json!("previous-message"));
    handler.register_thread_event_route("thread-1", "task-1".into(), previous, false);
    start_test_execution(&handler, "task-1");
    let mut submitted = ExecutionRequest::default();
    submitted
        .extra
        .insert("client_user_message_id".into(), json!("event-operation"));
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut("task-1")
        .unwrap()
        .request = Some(submitted);

    for id in ["event-operation", "actual-guidance"] {
        handler.route_codex_notification(json!({
            "method": "item/completed",
            "params": {"threadId": "thread-1", "turnId": "event-turn",
                "item": {"type": "userMessage", "id": id, "clientId": id,
                    "content": [{"type": "text", "text": "Input"}]}}
        }));
    }
    let mut guidance_ids = Vec::new();
    while let Ok(event) = event_rx.try_recv() {
        if event["event"] == "response.guidance.applied" {
            guidance_ids.push(event["payload"]["data"]["clientGuidanceId"].clone());
        }
    }
    assert_eq!(guidance_ids, [json!("actual-guidance")]);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn assistant_phase_resets_at_the_root_turn_boundary_only() {
    let (event_tx, mut event_rx) = broadcast::channel(16);
    let mut mapper = CodexNotificationEventMapper::default();
    mapper.observe_root_thread_id("root-thread");
    let request = ExecutionRequest::default();
    for (method, params) in [
        (
            "turn/started",
            json!({"threadId":"root-thread", "turn":{"id":"first"}}),
        ),
        (
            "item/started",
            json!({"threadId":"root-thread", "item":{
                "id":"answer", "type":"agentMessage", "phase":"final_answer", "text":""
            }}),
        ),
        (
            "turn/started",
            json!({"threadId":"child-thread", "turn":{"id":"child"}}),
        ),
        (
            "item/agentMessage/delta",
            json!({"threadId":"root-thread", "itemId":"answer", "delta":"First"}),
        ),
        (
            "turn/started",
            json!({"threadId":"root-thread", "turn":{"id":"second"}}),
        ),
        (
            "item/agentMessage/delta",
            json!({"threadId":"root-thread", "itemId":"answer", "delta":"Second"}),
        ),
    ] {
        mapper.map(
            &Some(event_tx.clone()),
            "device",
            "task",
            &request,
            json!({"method":method, "params":params}),
        );
    }
    let mut events = Vec::new();
    while let Ok(event) = event_rx.try_recv() {
        events.push(event);
    }
    assert_eq!(
        events
            .iter()
            .filter(|event| event["event"] == "response.output_text.delta")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event["event"] == "response.block.created")
            .count(),
        1
    );
}

#[test]
fn turn_start_response_preserves_an_already_started_assistant_phase() {
    let (mut handler, root) = isolated_runtime_work_handler("late-turn-start-response-phase");
    let (event_tx, mut event_rx) = broadcast::channel(32);
    handler.event_tx = Some(event_tx);
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    start_test_execution(&handler, "task-1");
    let request = ExecutionRequest {
        task_id: "task-1".into(),
        subtask_id: "turn-1".into(),
        ..ExecutionRequest::default()
    };
    handler.register_thread_event_route("thread-1", "task-1".into(), request.clone(), false);
    handler.route_codex_notification(json!({"method":"turn/started", "params":{
        "threadId":"thread-1", "turn":{"id":"turn-1", "status":"inProgress"}
    }}));
    handler.route_codex_notification(json!({"method":"item/started", "params":{
        "threadId":"thread-1", "turnId":"turn-1",
        "item":{"id":"answer-1", "type":"agentMessage", "phase":"final_answer", "text":""}
    }}));
    // The native reader may deliver item/started before turn/start returns.
    handler.register_thread_event_route("thread-1", "task-1".into(), request, true);
    handler.route_codex_notification(json!({"method":"item/agentMessage/delta", "params":{
        "threadId":"thread-1", "turnId":"turn-1", "itemId":"answer-1", "delta":"Live answer"
    }}));
    let mut output = Vec::new();
    while let Ok(event) = event_rx.try_recv() {
        output.push(event);
    }
    assert!(
        output
            .iter()
            .any(|event| event["event"] == "response.output_text.delta"),
        "{output:?}"
    );
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn stopped_active_goal_does_not_emit_a_terminal_result_or_discard_its_status() {
    for error in [
        crate::agents::CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
        crate::agents::CODEX_APP_SERVER_ACTIVE_GOAL_INTERRUPTED,
    ] {
        let (mut handler, root) = isolated_runtime_work_handler("stopped-goal-result");
        let (event_tx, mut event_rx) = broadcast::channel(32);
        handler.event_tx = Some(event_tx);
        let mut link = RuntimeTaskLink::new_pending(
            "task-1".into(),
            "/tmp/project".into(),
            "Active Goal".into(),
        );
        link.goal_status = Some("active".into());
        handler.upsert_local_task(link);
        let execution_id = start_test_execution(&handler, "task-1");
        let before = handler.local_task_link("task-1").unwrap();
        handler.handle_turn_result(
            "task-1",
            execution_id,
            &ExecutionRequest::default(),
            None,
            Err(error.into()),
        );
        let after = handler.local_task_link("task-1").unwrap();
        assert_eq!(after.goal_status.as_deref(), Some("active"));
        assert_eq!(after.status, before.status);
        assert_eq!(after.completed_at, before.completed_at);
        assert!(event_rx.try_recv().is_err());
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn active_codex_text_without_phase_stays_process_text_until_completion() {
    let (handler, root) = isolated_runtime_work_handler("unphased-live-text");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item("task-1", "turn-1", &json!({
        "method": "item/agentMessage/delta", "params": {"itemId": "message-1", "delta": "Live answer"}
    }));
    let live = handler.active_codex_transcript_messages("task-1");
    assert_eq!(live[0]["content"], "");
    assert_eq!(live[0]["blocks"][0]["content"], "Live answer");
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/completed", "params": {"item": {
                "id": "message-1", "type": "agentMessage", "text": "Live answer"
            }}
        }),
    );
    handler.persist_and_clear_active_codex_transcript("task-1", "completed", None);
    let completed = completed_transcript_messages(&handler.local_task_link("task-1").unwrap());
    assert_eq!(completed[0]["content"], "Live answer");
    assert!(completed[0]["blocks"].as_array().unwrap().is_empty());
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn recovered_goal_failure_before_active_turn_has_no_old_user_identity() {
    let (mut handler, root) = isolated_runtime_work_handler("goal-startup-terminal-identity");
    let (event_tx, mut event_rx) = broadcast::channel(32);
    handler.event_tx = Some(event_tx);
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    let execution_id = start_test_execution(&handler, "task-1");
    let request = ExecutionRequest {
        task_id: "task-1".into(),
        subtask_id: "original-subtask".into(),
        extra: serde_json::from_value(json!({
            "wegent_resume_goal_only": true,
            "client_user_message_id": "original-user",
            "clientUserMessageId": "original-user",
            "runtime_generated_user_message": true
        }))
        .unwrap(),
        ..ExecutionRequest::default()
    };
    handler.handle_turn_result(
        "task-1",
        execution_id,
        &request,
        None,
        Err("Agent Skills directory contains unmanaged entries".into()),
    );
    let mut terminal = None;
    while let Ok(event) = event_rx.try_recv() {
        if event["event"] == "response.failed" {
            terminal = Some(event);
        }
    }
    let event = terminal.expect("startup failure should emit its terminal event");
    assert_eq!(
        event["payload"]["data"]["error"]["code"],
        "skills_unmanaged_entries",
    );
    assert_eq!(event["payload"]["data"]["error_info"]["stage"], "prepare");
    let stored = handler.local_task_link("task-1").unwrap();
    assert_eq!(
        stored.runtime_handle["startupFailure"]["errorInfo"],
        event["payload"]["data"]["error_info"],
    );
    assert!(event["payload"].get("clientUserMessageId").is_none());
    assert!(event["payload"]
        .get("runtimeGeneratedUserMessage")
        .is_none());
    assert_eq!(request.extra["client_user_message_id"], "original-user");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn active_codex_text_deltas_survive_interruption() {
    let (handler, root) = isolated_runtime_work_handler("interrupted-text-deltas");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/started", "params": {"item": {
                "id": "message-1", "type": "agentMessage", "phase": "final_answer", "text": ""
            }}
        }),
    );
    for delta in ["Partial ", "answer"] {
        handler.record_active_codex_transcript_item("task-1", "turn-1", &json!({
            "method": "item/agentMessage/delta", "params": {"itemId": "message-1", "delta": delta}
        }));
    }
    let mut thread = json!({"turns": []});
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["items"][0]["text"], "Partial answer");
    assert_eq!(thread["turns"][0]["items"][0]["phase"], "final_answer");

    handler.persist_and_clear_active_codex_transcript("task-1", "cancelled", None);
    let link = handler.local_task_link("task-1").unwrap();
    let messages = completed_transcript_messages(&link);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["content"], "Partial answer");
    assert_eq!(messages[0]["runtimeItems"][0]["id"], "message-1");
    assert_eq!(messages[0]["runtimeItems"][0]["type"], "assistant_text");
    assert_eq!(messages[0]["runtimeItems"][0]["content"], "Partial answer");
    assert_eq!(messages[0]["status"], "cancelled");
    assert!(handler
        .active_codex_transcript_messages("task-1")
        .is_empty());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn active_codex_text_completion_does_not_duplicate_deltas() {
    let (handler, root) = isolated_runtime_work_handler("completed-text-deltas");
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item("task-1", "turn-1", &json!({
        "method": "item/agentMessage/delta", "params": {"itemId": "message-1", "delta": "Answer"}
    }));
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/completed", "params": {"item": {
                "id": "message-1", "type": "agentMessage", "phase": "final_answer", "text": "Answer"
            }}
        }),
    );
    let mut thread = json!({"turns": []});
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(thread["turns"][0]["items"][0]["text"], "Answer");
    handler.clear_active_codex_transcript("task-1");
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({
            "method": "item/agentMessage/delta", "params": {"itemId": "message-1", "delta": "Late"}
        }),
    );
    assert!(handler
        .active_codex_transcript_messages("task-1")
        .is_empty());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn overload_recovery_transcript_preserves_user_and_tools_without_terminal_failure() {
    let handle = json!({"overloadRecoveryTurnIds": ["overloaded-turn"]});
    let mut thread = json!({"turns": [
        {"id": "overloaded-turn", "status": "failed", "error": {
            "message": "Selected model is at capacity.",
            "codexErrorInfo": "serverOverloaded"
        }, "items": [
            {"id": "user-1", "type": "userMessage", "content": [
                {"type": "text", "text": "Original task"}
            ]},
            {"id": "tool-1", "type": "commandExecution", "command": "echo done",
                "status": "completed", "aggregatedOutput": "done"}
        ]},
        {"id": "unrelated-failure", "status": "failed", "error": {
            "message": "Permission denied"
        }, "items": []}
    ]});
    let items = thread["turns"][0]["items"].clone();
    normalize_overload_recovery_thread(&mut thread, &handle);
    assert_eq!(thread["turns"][0]["status"], "completed");
    assert!(thread["turns"][0].get("error").is_none());
    assert_eq!(thread["turns"][0]["items"], items);
    assert_eq!(thread["turns"][1]["status"], "failed");
    assert_eq!(thread["turns"][1]["error"]["message"], "Permission denied");
    let messages = transcript_messages(&thread, "device-1");
    assert!(messages.iter().any(|message| message["role"] == "user"));
    assert!(serde_json::to_string(&messages).unwrap().contains("tool-1"));
    assert!(!messages.iter().any(|message| {
        message["turnId"] == "overloaded-turn" && message["status"] == "failed"
    }));

    let mut cached = vec![
        json!({"turnId": "overloaded-turn", "role": "user", "content": "Original task"}),
        json!({"turnId": "overloaded-turn", "role": "assistant", "status": "failed",
        "error": "Selected model is at capacity.", "blocks": [
            {"type": "tool", "tool_output": "done"}
        ]}),
        json!({"turnId": "unrelated-failure", "role": "assistant", "status": "failed",
            "error": "Permission denied"}),
    ];
    normalize_overload_recovery_messages(&mut cached, &handle);
    assert_eq!(cached.len(), 3);
    assert_eq!(cached[0]["content"], "Original task");
    assert_eq!(cached[1]["status"], "done");
    assert_eq!(cached[1]["blocks"][0]["tool_output"], "done");
    assert!(cached[1].get("error").is_none());
    assert_eq!(cached[2]["status"], "failed");
}

#[test]
fn overload_recovery_turn_identity_survives_store_reload_without_duplicates() {
    let index_path = temp_runtime_work_index_path("overload-recovery-store");
    let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
    handler.store = RuntimeWorkStore::new(index_path.clone());
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    ));
    handler.record_overload_recovery_turn("task-1", "failed-turn");
    handler.record_overload_recovery_turn("task-1", "failed-turn");
    let reloaded = RuntimeWorkStore::new(index_path.clone());
    assert_eq!(
        reloaded.get_task("task-1").unwrap().runtime_handle["overloadRecoveryTurnIds"],
        json!(["failed-turn"])
    );
    let _ = fs::remove_file(index_path);
}

#[test]
fn transcript_restores_native_references_from_saved_user_content() {
    for (original, provider) in [
        (
            "[$GitHub](app://connector_account_specific_id) 查看项目列表",
            "$GitHub 查看项目列表",
        ),
        (
            "[$GitHub](plugin://github@openai-curated-remote) 查看项目列表",
            "GitHub (gh) 查看项目列表",
        ),
        (
            "[$甲乙.pdf](file://%2Ftmp%2F甲乙.pdf) 请阅读",
            "/tmp/甲乙.pdf 请阅读",
        ),
        (
            "查看 [$abc def](folder://%2Ftmp%2Fabc%20def)",
            "查看 \"/tmp/abc def\"",
        ),
        (
            "[$abc.md](file://%2Ftmp%2Fabc.md)[$abc.md](file://%2Ftmp%2Fabc.md)继续",
            "/tmp/abc.md/tmp/abc.md继续",
        ),
        (
            "[$xyz](/tmp/xyz/SKILL.md) 查看 [$甲乙.pdf](file://%2Ftmp%2F甲乙.pdf)",
            "$xyz 查看 /tmp/甲乙.pdf",
        ),
    ] {
        let mut presentation = user_message_presentation(&json!({
            "clientUserMessageId": "client-user",
            "message": original
        }))
        .expect("saved user presentation");
        // Previously saved messages may lack native reference descriptors.
        presentation["references"] = json!([]);
        let mut messages = vec![json!({
            "id": "provider-user",
            "clientUserMessageId": "client-user",
            "role": "user",
            "content": provider
        })];

        attach_user_message_presentations(&mut messages, vec![presentation]);

        assert_eq!(messages[0]["content"], original);
        assert!(messages[0].get("presentationReferences").is_none());
    }
}

#[test]
fn transcript_does_not_apply_provider_ranges_after_restoring_attachment_content() {
    let original = "[$xyz](/tmp/xyz/SKILL.md) 查看附件";
    let presentation = user_message_presentation(&json!({
        "clientUserMessageId": "client-user",
        "message": original,
        "attachments": [{
            "id": -1,
            "filename": "abc.pdf",
            "local_path": "/tmp/abc.pdf"
        }]
    }))
    .expect("saved attachment message");
    let mut presentation = presentation;
    presentation["createdAt"] = json!(1234);
    presentation["attachments"][0]["created_at"] = json!(567);
    let mut messages = vec![json!({
        "id": "provider-user",
        "clientUserMessageId": "client-user",
        "role": "user",
        "content": "$xyz 查看附件"
    })];

    attach_user_message_presentations(&mut messages, vec![presentation]);

    assert_eq!(messages[0]["content"], original);
    assert!(messages[0].get("presentationReferences").is_none());
    let attachment = &messages[0]["attachments"][0];
    assert_eq!(attachment["filename"], "abc.pdf");
    assert_eq!(attachment["mime_type"], "application/octet-stream");
    assert_eq!(attachment["file_extension"], ".pdf");
    assert_eq!(attachment["created_at"], 567);
}

#[test]
fn a_legacy_attachment_without_a_timestamp_stays_after_dated_turns() {
    let presentation = json!({
        "clientUserMessageId": "legacy-user",
        "ensureVisible": true,
        "attachments": [{"filename": "notes.txt"}]
    });
    let mut messages = vec![json!({
        "id": "previous-message",
        "role": "assistant",
        "content": "Previous reply",
        "createdAt": 1000,
        "turnId": "previous-turn",
    })];

    attach_user_message_presentations(&mut messages, vec![presentation]);

    assert_eq!(messages[0]["id"], "previous-message");
    assert_eq!(messages[1]["id"], "legacy-user");
    assert!(messages[1].get("turnId").is_none());
    assert_eq!(messages[1]["attachments"][0]["created_at"], 0);
}

#[tokio::test]
async fn goal_continuation_events_do_not_reuse_initial_user_presentation() {
    let (event_tx, mut event_rx) = broadcast::channel(16);
    let index_path = temp_runtime_work_index_path("goal-continuation-event-presentation");
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("device-1", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::new(index_path.clone());
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    ));
    let execution_id = start_test_execution(&handler, "task-1");
    handler.record_runtime_turn_id("task-1", "subtask-1", "turn-initial", Some("client-1"));
    handler.record_runtime_turn_id("task-1", "turn-next", "turn-next", None);
    let request = ExecutionRequest {
        task_id: "task-1".to_owned(),
        subtask_id: "subtask-1".to_owned(),
        extra: serde_json::from_value(json!({
            "client_user_message_id": "client-1",
            "clientUserMessageId": "client-1",
            "runtime_generated_user_message": true,
        }))
        .unwrap(),
        ..ExecutionRequest::default()
    };
    let active = ActiveCodexTurn {
        execution_id,
        thread_id: "thread-1".to_owned(),
        turn_id: "turn-next".to_owned(),
    };
    handler
        .store
        .update_task("task-1", |link| link.thread_id = Some("thread-1".into()));
    handler.register_thread_event_route("thread-1", "task-1".into(), request.clone(), true);
    handler.route_codex_notification(json!({"method": "turn/started", "params": {
        "threadId": "thread-1", "turn": {"id": "turn-next", "status": "inProgress"}
    }}));
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-next");
    handler.deliver_native_notification_for_execution(
        "task-1", execution_id, &request, Some(active.clone()),
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-next",
            "item": {"id": "message-next", "type": "agentMessage", "phase": "final_answer", "text": ""},
        }}),
    ).await;
    handler
        .deliver_native_notification_for_execution(
            "task-1",
            execution_id,
            &request,
            Some(active.clone()),
            json!({"method": "item/agentMessage/delta", "params": {
                "threadId": "thread-1", "turnId": "turn-next", "itemId": "message-next",
                "delta": "Continuation output",
            }}),
        )
        .await;
    handler.route_codex_notification(json!({"method": "turn/completed", "params": {
        "threadId": "thread-1", "turn": {"id": "turn-next", "status": "completed", "items": []}
    }}));
    handler.handle_turn_result(
        "task-1",
        execution_id,
        &request,
        Some(&active),
        Ok(crate::agents::CodexAppServerTurn {
            quota_recovery: None,
            error_type: None,
            thread_id: "thread-1".to_owned(),
            outcome: ExecutionOutcome::Completed {
                content: "Continuation output".to_owned(),
            },
            response_item_id: Some("message-next".to_owned()),
            response_value_origin: crate::agents::CodexResponseValueOrigin::Final,
            goal_status: None,
            goal_status_observed: false,
            started_at_ms: None,
            completed_at_ms: None,
            duration_ms: None,
        }),
    );
    let mut events = Vec::new();
    while let Ok(event) = event_rx.try_recv() {
        events.push(event);
    }
    assert!(events
        .iter()
        .any(|event| event["event"] == "response.completed"));
    assert!(events
        .iter()
        .any(|event| event["event"] == "response.output_text.delta"));
    for event in events {
        assert_eq!(event["payload"]["subtaskId"], "turn-next");
        assert!(event["payload"].get("clientUserMessageId").is_none());
        assert!(event["payload"]
            .get("runtimeGeneratedUserMessage")
            .is_none());
    }
    let _ = fs::remove_file(index_path);
}

#[test]
fn interaction_history_keeps_replies_and_runtime_approval_overlays() {
    let user = json!({"id":"reply","role":"user","content":"Use the second option"});
    let question = json!({"id":"question","render_payload":{"kind":"request_user_input"}});
    let tool = json!({"id":"large-tool","tool_output":"unrelated command output"});
    let mut response = json!({
        "beforeCursor": "older",
        "hasMoreBefore": true,
        "messages": [
            {"id":"assistant","role":"assistant","blocks":[question,tool]},
            user,
        ],
        "turns": [{"id":"turn","items":[{"type":"block","block":tool}]}],
        "runtimeTurns": [{"id":"turn","items":[{"type":"block","block":question}]}],
    });

    project_interaction_history(&mut response);

    assert_eq!(response["beforeCursor"], "older");
    assert_eq!(response["hasMoreBefore"], true);
    assert_eq!(response["messages"][1], user);
    assert_eq!(response["messages"][0]["blocks"], json!([question]));
    assert_eq!(response["turns"][0]["items"], json!([]));
    assert_eq!(response["runtimeTurns"][0]["items"][0]["block"], question);
}

#[test]
fn codex_thread_presentation_filtering_preserves_mid_turn_guidance_and_isolates_other_threads() {
    let mut link = RuntimeTaskLink::new_pending("task-1".into(), "/work".into(), "Chat".into());
    link.thread_id = Some("thread-1".into());
    link.runtime_handle["userMessagePresentations"] = json!([
        {
            "clientUserMessageId": "prompt-1",
            "sessionThreadId": "thread-1",
            "turnId": "turn-1",
            "content": "Initial prompt",
            "ensureVisible": true
        },
        {
            "clientUserMessageId": "guidance-scoped",
            "sessionThreadId": "thread-1",
            "turnId": "turn-1",
            "content": "Scoped guidance",
            "attachments": [{"id": "att-1", "filename": "note.txt", "mime_type": "text/plain"}],
            "guidance": true,
            "ensureVisible": false
        },
        {
            "clientUserMessageId": "guidance-legacy",
            "turnId": "turn-1",
            "content": "Legacy reply",
            "questionReplies": [{"question": "Q1", "answer": "A1"}],
            "runtimeGuidance": true,
            "ensureVisible": false
        },
        {
            "clientUserMessageId": "prompt-other-thread",
            "sessionThreadId": "thread-2",
            "turnId": "turn-1",
            "content": "Other thread prompt",
            "ensureVisible": true
        }
    ]);

    let index = crate::runtime_work::store::PresentationIndex::build(&link);
    let matched: Vec<Value> = index
        .matching(Some("thread-1"), &["turn-1"].into(), &HashSet::new())
        .into_iter()
        .map(|i| link.runtime_handle["userMessagePresentations"][i].clone())
        .collect();
    let filtered = super::handoff::filter_presentations_for_codex_thread(matched, "thread-1");
    let ids: Vec<&str> = filtered
        .iter()
        .filter_map(|p| p["clientUserMessageId"].as_str())
        .collect();
    assert_eq!(ids, vec!["prompt-1", "guidance-scoped", "guidance-legacy"]);

    let mut messages = vec![
        json!({"id": "native-prompt", "role": "user", "turnId": "turn-1", "clientUserMessageId": "prompt-1", "content": "Initial prompt"}),
        json!({"id": "native-g1", "role": "user", "turnId": "turn-1", "clientUserMessageId": "guidance-scoped", "content": "Scoped guidance"}),
        json!({"id": "native-g2", "role": "user", "turnId": "turn-1", "clientUserMessageId": "guidance-legacy", "content": "Legacy reply"}),
    ];
    attach_user_message_presentations(&mut messages, filtered);
    assert_eq!(messages[1]["attachments"][0]["filename"], "note.txt");
    assert_eq!(messages[2]["questionReplies"][0]["answer"], "A1");
    assert_eq!(messages[2]["runtimeGuidance"], true);

    // On thread-2, a legacy untagged guidance from an earlier turn must not break
    // 1-to-1 opening-prompt binding for thread-2's sole user message on turn-1.
    let matched_t2: Vec<Value> = index
        .matching(Some("thread-2"), &["turn-1"].into(), &HashSet::new())
        .into_iter()
        .map(|i| link.runtime_handle["userMessagePresentations"][i].clone())
        .collect();
    let filtered_t2 = super::handoff::filter_presentations_for_codex_thread(matched_t2, "thread-2");
    let mut t2_messages =
        vec![json!({"id": "t2-user", "role": "user", "turnId": "turn-1", "content": "Other"})];
    bind_native_user_presentations(&mut t2_messages, &filtered_t2);
    assert_eq!(t2_messages[0]["clientUserMessageId"], "prompt-other-thread");
}
