// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[path = "goal_recovery_tests.rs"]
mod goal_recovery_tests;

#[path = "native_capacity_tests.rs"]
mod native_capacity_tests;

#[path = "retry_routing_tests.rs"]
mod retry_routing_tests;

#[test]
fn recoverable_failure_keeps_execution_owned_until_native_retry_or_process_exit() {
    use crate::runtime_work::lifecycle::NativeExecutionPhase;
    let (handler, root, _) = setup("native-owned-retry");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let mut failed = notification("turn/completed", "turn-1");
    failed["params"]["turn"]["status"] = json!("failed");
    handler.route_codex_notification(failed);
    handler.route_codex_notification(json!({"method": "error", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "willRetry": true,
        "error": {"codexErrorInfo": "serverOverloaded"}
    }}));
    let state = handler
        .local_task_link("task-1")
        .unwrap()
        .execution_state
        .unwrap();
    assert_eq!(state.phase, NativeExecutionPhase::Recovering);
    assert_eq!(state.outcome.as_deref(), Some("failed"));
    assert_eq!(state.execution_outcome, None);
    assert!(!state.awaits_admission());
    assert_eq!(state.turn_id, None);
    handler.settle_native_transport_exit(0);
    let state = handler
        .local_task_link("task-1")
        .unwrap()
        .execution_state
        .unwrap();
    assert_eq!(state.phase, NativeExecutionPhase::Idle);
    assert_eq!(state.execution_outcome.as_deref(), Some("cancelled"));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn admitted_turn_history_cannot_synthesize_interruption_before_native_start() {
    let (handler, root, _) = setup("native-admission-history-boundary");
    let execution_id = start_test_execution(&handler, "task-1");
    handler.record_active_codex_turn("task-1", execution_id, "thread-1".into(), "turn-1".into());
    let before = handler.local_task_link("task-1").unwrap().execution_state;
    let mut thread = json!({"id": "thread-1", "turns": [{
        "id": "turn-1", "status": "interrupted", "items": []
    }]});
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["status"], "inProgress");
    assert_eq!(
        handler.local_task_link("task-1").unwrap().execution_state,
        before
    );
    assert!(handler
        .active_codex_transcript_items
        .lock()
        .unwrap()
        .is_empty());
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    thread["turns"][0]["status"] = json!("completed");
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["status"], "completed");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn notification_before_callback_keeps_the_interrupted_continuation_binding() {
    let (handler, root, mut request) = setup("interrupted-continuation-notification-first");
    request
        .extra
        .insert("runtime_command_id".into(), json!("command"));
    request.extra.insert(
        command_journal::INTERRUPTED_TURN.into(),
        json!("prior-turn"),
    );
    handler.store.update_task("task-1", |link| {
        link.goal_status = None;
        store_runtime_execution_request(&mut link.runtime_handle, &request);
    });
    let execution = start_test_execution(&handler, "task-1");
    handler.apply_native_lifecycle("task-1", &request, &notification("turn/started", "turn-1"));
    handler.bind_native_turn_start("task-1", &request, execution, "thread-1", "turn-1");
    handler.bind_native_turn_start("task-1", &request, execution, "thread-1", "stale-turn");
    let restored = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
    assert_eq!(
        restored.read_task("task-1", |link| {
            link.runtime_handle["executionRequest"][command_journal::CONTINUATION_BINDING].clone()
        }),
        Some(json!({"threadId": "thread-1", "turnId": "turn-1"}))
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn started_turn_history_stays_running_before_its_transcript_buffer_is_created() {
    let (handler, root, request) = setup("native-start-history-publication");
    handler.apply_native_lifecycle("task-1", &request, &notification("turn/started", "turn-1"));
    let before = handler.local_task_link("task-1").unwrap().execution_state;
    let mut thread = json!({"id": "thread-1", "timeline": true, "turns": [{
        "id": "turn-1", "status": "interrupted", "items": []
    }]});

    handler.merge_active_codex_transcript("task-1", &mut thread);

    assert_eq!(thread["turns"][0]["status"], "inProgress");
    assert_eq!(
        handler.local_task_link("task-1").unwrap().execution_state,
        before
    );
    assert!(handler
        .active_codex_transcript_items
        .lock()
        .unwrap()
        .is_empty());
    thread["turns"][0]["status"] = json!("interrupted");
    thread["turns"][0]["timelineCompleted"] = json!(true);
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["status"], "interrupted");
    handler.apply_native_lifecycle(
        "task-1",
        &request,
        &notification("turn/completed", "turn-1"),
    );
    thread["turns"][0]["status"] = json!("completed");
    thread["turns"][0]["timelineCompleted"] = json!(false);
    handler.merge_active_codex_transcript("task-1", &mut thread);
    assert_eq!(thread["turns"][0]["status"], "completed");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn recovery_exit_settles_only_its_own_failed_turn() {
    use crate::runtime_work::response::{RuntimeSupervisorState, RuntimeSupervisorSuggestion};

    for next_turn in [false, true] {
        let (mut handler, root, _) = setup("native-recovery-exit");
        handler.route_codex_notification(notification("turn/started", "turn-1"));
        let (sender, mut events) = broadcast::channel(32);
        handler.event_tx = Some(sender);
        handler.store.update_task("task-1", |link| {
            let pending: RuntimeSupervisorSuggestion = serde_json::from_value(json!({
                "id":"review", "message":"Check requirements", "rationale":"Review",
                "status":"pending", "createdAt":now_ms(), "targetTurnId":"turn-1"
            }))
            .unwrap();
            let reserved = RuntimeSupervisorSuggestion {
                id: "reserved".into(),
                accepted_client_message_id: Some("delivery".into()),
                ..pending.clone()
            };
            link.supervisor = Some(RuntimeSupervisorState {
                mode: "suggest".into(),
                trigger_mode: "manual".into(),
                suggestions: vec![pending, reserved],
                ..Default::default()
            });
        });
        handler.route_codex_notification(notification("turn/started", "turn-1"));
        let mut failed = notification("turn/completed", "turn-1");
        failed["params"]["turn"]["status"] = json!("failed");
        handler.route_codex_notification(failed);
        handler.route_codex_notification(json!({"method": "error", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "willRetry": true,
            "error": {"codexErrorInfo": "serverOverloaded"}
        }}));
        if next_turn {
            handler.route_codex_notification(notification("turn/started", "turn-2"));
        }
        let before = handler.local_task_link("task-1").unwrap().execution_state;
        handler.route_codex_notification(
            json!({"method": "runtime/overloadRecoverySettled", "params": {
                "threadId": "thread-1", "turnId": "turn-1"
            }}),
        );
        let after = handler
            .local_task_link("task-1")
            .unwrap()
            .execution_state
            .unwrap();
        let update = std::iter::from_fn(|| events.try_recv().ok())
            .filter(|event| event["event"] == "runtime.turn.updated")
            .last()
            .unwrap();
        let suggestions = &update["payload"]["data"]["task"]["supervisor"]["suggestions"];
        let expected = if next_turn { "superseded" } else { "pending" };
        assert_eq!(suggestions[0]["status"], expected);
        assert_eq!(suggestions[1]["status"], "pending");
        let restored = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
        let supervisor = restored.get_task("task-1").unwrap().supervisor.unwrap();
        assert_eq!(supervisor.suggestions[0].status, expected);
        assert_eq!(
            supervisor.suggestions[1]
                .accepted_client_message_id
                .as_deref(),
            Some("delivery")
        );
        if next_turn {
            assert_eq!(Some(after), before);
        } else {
            assert_eq!(
                after.phase,
                crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
            );
            assert_eq!(after.outcome.as_deref(), Some("failed"));
            assert_eq!(after.execution_outcome.as_deref(), Some("cancelled"));
        }
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn native_parent_completion_persists_paired_child_confirmation_before_rpc_settlement() {
    let (handler, root, _) = setup("native-child-terminal-confirmation");
    handler.store.update_task("task-1", |link| {
        link.goal_status = None;
        link.runtime_handle[crate::runtime_work::handler::NATIVE_CHILD_RESULTS] = json!({
            "child": {"completion": {"thread": "thread-1", "parent_turn": "turn-1"}},
            "unrelated": {"completion": {"thread": "thread-1", "parent_turn": "turn-2"}},
        });
    });
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));

    let reopened = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
    let link = reopened.get_task("task-1").unwrap();
    assert_eq!(link.runtime_handle["lastTurnId"], "turn-1");
    assert_eq!(
        link.runtime_handle[crate::runtime_work::handler::NATIVE_CHILD_PARENT_OUTCOME],
        json!({"threadId": "thread-1", "turnId": "turn-1", "succeeded": true})
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn rpc_results_do_not_repeat_native_terminal_events() {
    for (status, next_turn) in [
        ("completed", false),
        ("interrupted", false),
        ("failed", false),
        ("completed", true),
        ("interrupted", true),
        ("failed", true),
    ] {
        let (mut handler, root, request) = setup("native-terminal-single-owner");
        let (sender, mut events) = broadcast::channel(32);
        handler.event_tx = Some(sender);
        let execution_id = start_test_execution(&handler, "task-1");
        handler.route_codex_notification(notification("turn/started", "turn-1"));
        let mut completed = notification("turn/completed", "turn-1");
        completed["params"]["turn"]["status"] = json!(status);
        if status == "failed" {
            completed["params"]["turn"]["error"] = json!({
                "message":"server overloaded","codexErrorInfo":"serverOverloaded"
            });
        }
        handler.route_codex_notification(completed);
        if next_turn {
            handler.route_codex_notification(notification("turn/started", "turn-2"));
        }
        let before = handler.local_task_link("task-1").unwrap().execution_state;
        let outcome = match status {
            "completed" => ExecutionOutcome::Completed {
                content: String::new(),
            },
            "interrupted" => ExecutionOutcome::Cancelled {
                message: "cancelled".into(),
            },
            _ => ExecutionOutcome::Failed {
                message: "failed".into(),
            },
        };
        handler.handle_turn_result(
            "task-1",
            execution_id,
            &request,
            Some(&ActiveCodexTurn {
                execution_id,
                thread_id: "thread-1".into(),
                turn_id: "turn-1".into(),
            }),
            Ok(crate::agents::CodexAppServerTurn {
                quota_recovery: None,
                error_type: None,
                thread_id: "thread-1".into(),
                outcome,
                response_item_id: None,
                response_value_origin: crate::agents::CodexResponseValueOrigin::Final,
                goal_status: None,
                goal_status_observed: false,
                started_at_ms: None,
                completed_at_ms: None,
                duration_ms: None,
            }),
        );
        assert_eq!(
            handler.local_task_link("task-1").unwrap().execution_state,
            before
        );
        let mut terminal = Vec::new();
        while let Ok(event) = events.try_recv() {
            if [
                "response.completed",
                "response.incomplete",
                "response.failed",
            ]
            .contains(&event["event"].as_str().unwrap_or_default())
            {
                terminal.push(event);
            }
        }
        assert_eq!(terminal.len(), 1, "{status}: {terminal:?}");
        assert_eq!(terminal[0]["payload"]["subtaskId"], "turn-1");
        if status == "failed" {
            let data = &terminal[0]["payload"]["data"];
            assert_eq!(data["type"], "server_overloaded");
            assert_eq!(data["error"]["code"], data["type"]);
            assert_eq!(data["error_info"]["category"], "model");
            assert_eq!(data["error_info"]["retry_policy"], "after_backoff");
        }
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn native_completion_publishes_full_result_once_without_an_rpc_callback() {
    let (mut handler, root, _) = setup("native-full-result");
    let (sender, mut events) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(json!({"method": "item/completed", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "text-1", "type": "agentMessage", "phase": "final_answer",
            "text": "Ready-to-send task text"
        }
    }}));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    let mut completed = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["event"] == "response.completed" {
            completed.push(event["payload"].clone());
        }
    }
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0]["data"]["value"], "Ready-to-send task text");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn native_issue_completion_preserves_the_latest_explicit_message_phase() {
    let (mut handler, root, mut request) = setup("native-issue-message-phase");
    request
        .extra
        .insert("origin".into(), json!({"type":"board_task"}));
    handler.register_thread_event_route("thread-1", "task-1".into(), request, false);
    let (sender, mut events) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    let progress = Some("commentary");
    let answer = Some("final_answer");
    for (turn, start, update, completion, expected) in [
        ("turn-1", progress, None, None, "process_fallback"),
        ("turn-2", None, None, None, "final"),
        ("turn-3", answer, progress, None, "process_fallback"),
        ("turn-4", progress, answer, None, "final"),
        ("turn-5", None, answer, None, "final"),
        ("turn-6", None, progress, None, "process_fallback"),
        ("turn-7", None, answer, progress, "process_fallback"),
    ] {
        handler.route_codex_notification(notification("turn/started", turn));
        handler.route_codex_notification(json!({"method":"item/started","params":{
            "threadId":"thread-1","turnId":turn,
            "item":{"type":"agentMessage","id":"item","phase":start,"text":""}
        }}));
        for (delta, phase) in [("Check", update), ("ing", None)] {
            let mut params = json!({
                "threadId":"thread-1","turnId":turn,"itemId":"item","delta":delta
            });
            if let Some(phase) = phase {
                params["phase"] = json!(phase);
            }
            handler.route_codex_notification(
                json!({"method":"item/agentMessage/delta","params":params}),
            );
        }
        let item = json!({"type":"agentMessage","id":"item","text":"Checking"});
        let mut snapshot = item.clone();
        if let Some(phase) = completion {
            snapshot["phase"] = json!(phase);
        }
        handler.route_codex_notification(json!({"method":"item/completed","params":{
            "threadId":"thread-1","turnId":turn,"item":snapshot
        }}));
        let mut completed = notification("turn/completed", turn);
        completed["params"]["turn"]["items"] = json!([item]);
        handler.route_codex_notification(completed);
        let terminal = std::iter::from_fn(|| events.try_recv().ok())
            .find(|event| event["event"] == "response.completed")
            .unwrap();
        assert_eq!(terminal["payload"]["data"]["value"], "Checking");
        assert_eq!(
            terminal["payload"]["data"]["valueOrigin"], expected,
            "{turn}"
        );
    }
    let _ = fs::remove_dir_all(root);
}

#[test]
fn native_child_output_uses_its_parent_turn_before_rpc_binding() {
    let (mut handler, root, _) = setup("native-child-before-rpc-binding");
    let (sender, mut events) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(json!({"method": "item/completed", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "spawn", "type": "collabAgentToolCall", "tool": "spawnAgent",
            "receiverThreadIds": ["child"], "status": "completed",
            "agentsStates": {"child": {"status": "running"}}
        }
    }}));
    handler.route_codex_notification(json!({"method": "item/started", "params": {
        "threadId": "child", "turnId": "child-turn", "item": {
            "id": "child-tool", "type": "commandExecution", "command": "echo child",
            "status": "inProgress"
        }
    }}));
    let mut child_blocks = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["payload"]["data"]["block"]["id"] == "child-tool" {
            child_blocks.push(event);
        }
    }
    assert_eq!(child_blocks.len(), 1);
    assert_eq!(child_blocks[0]["payload"]["subtaskId"], "turn-1");
    assert_eq!(
        child_blocks[0]["payload"]["data"]["block"]["parent_tool_use_id"],
        "subagent-child"
    );
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.route_codex_notification(notification("turn/started", "turn-2"));
    while events.try_recv().is_ok() {}
    handler.route_codex_notification(json!({"method": "item/completed", "params": {
        "threadId": "child", "turnId": "child-turn", "item": {
            "id": "child-tool", "type": "commandExecution", "command": "echo child",
            "status": "completed", "aggregatedOutput": "child output"
        }
    }}));
    let completion = events.try_recv().unwrap();
    assert_eq!(completion["event"], "response.block.updated");
    assert_eq!(completion["payload"]["subtaskId"], "turn-1");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn automatic_compaction_does_not_reuse_a_previous_manual_request_identity() {
    let (mut handler, root, mut request) = setup("native-compaction-after-manual");
    let (sender, mut events) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    request.subtask_id = "task-1-context-compact".into();
    handler.register_thread_event_route("thread-1", "task-1".into(), request, true);
    handler.route_codex_notification(notification("turn/started", "manual-turn"));
    handler.route_codex_notification(notification("turn/completed", "manual-turn"));
    handler.route_codex_notification(notification("turn/started", "ordinary-turn"));
    while events.try_recv().is_ok() {}
    handler.route_codex_notification(json!({"method": "item/started", "params": {
        "threadId": "thread-1", "turnId": "ordinary-turn", "item": {
            "id": "auto-compaction", "type": "contextCompaction"
        }
    }}));
    let event = events.try_recv().unwrap();
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["subtaskId"], "ordinary-turn");
    assert_eq!(
        event["payload"]["data"]["block"]["tool_name"],
        "context_compaction"
    );
    assert_eq!(event["payload"]["data"]["block"]["status"], "pending");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn native_text_chunks_do_not_copy_the_tasks_completed_history() {
    let (mut handler, root, _) = setup("native-text-history-read-budget");
    let (sender, mut events) = broadcast::channel(64);
    handler.event_tx = Some(sender);
    handler.store.update_task("task-1", |link| {
        link.runtime_handle["completedTranscriptMessages"] = json!([{
            "id": "history", "role": "assistant", "content": "history".repeat(100_000)
        }]);
    });
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(json!({"method": "item/started", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "current", "type": "agentMessage", "text": "", "phase": "final_answer"
        }
    }}));
    while events.try_recv().is_ok() {}
    let before = handler.store.full_task_read_count();
    for _ in 0..16 {
        handler.route_codex_notification(json!({"method": "item/agentMessage/delta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "current", "delta": "chunk"
        }}));
    }
    handler.route_codex_notification(json!({"method": "item/completed", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "current", "type": "agentMessage", "text": "chunk".repeat(16),
            "phase": "final_answer"
        }
    }}));
    assert_eq!(handler.store.full_task_read_count(), before);
    let mut text_events = 0;
    while let Ok(event) = events.try_recv() {
        if event["event"] == "response.output_text.delta" {
            assert_eq!(event["payload"]["subtaskId"], "turn-1");
            assert_eq!(event["payload"]["data"]["delta"], "chunk");
            text_events += 1;
        }
    }
    assert_eq!(text_events, 16);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn late_text_delta_cannot_reassign_the_open_native_transcript() {
    let (handler, root, _) = setup("native-text-cache-turn-owner");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.route_codex_notification(notification("turn/started", "turn-2"));
    for (turn, text) in [("turn-2", "current"), ("turn-1", "late")] {
        handler.route_codex_notification(json!({"method": "item/agentMessage/delta", "params": {
            "threadId": "thread-1", "turnId": turn, "itemId": turn, "delta": text
        }}));
    }
    let active = handler.active_codex_transcript_items.lock().unwrap();
    let transcript = active.get("task-1").unwrap();
    assert_eq!(transcript.turn_id, "turn-2");
    assert_eq!(transcript.items.len(), 1);
    assert_eq!(transcript.items[&0]["text"], "current");
    drop(active);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn rpc_success_cannot_consume_a_native_turn_before_its_answer_settlement() {
    let (handler, root, _) = setup("native-answer-after-rpc");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let question = json!({"id": 2, "method": "mcpServer/elicitation/request", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "serverName": "business", "mode": "form",
        "message": "Choose scope", "requestedSchema": {"type": "object", "properties": {
            "scope": {"type": "string", "enum": ["private", "public"]}
        }}
    }});
    handler.route_codex_notification(question.clone());
    handler.persist_and_clear_active_codex_transcript("task-1", "completed", Some("turn-1"));
    assert!(handler
        .active_codex_transcript_items
        .lock()
        .unwrap()
        .contains_key("task-1"));
    let response = json!({"requestId": 2, "interactionScope": "turn-1", "answers": {"scope": {"answers": ["private"]}}});
    let mut answered = question;
    answered["method"] = json!("wegent/mcpElicitation/settled");
    answered["params"]["interactionStatus"] = json!("answered");
    answered["params"]["response"] = response.clone();
    handler.route_codex_notification(answered);
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    assert!(!handler
        .active_codex_transcript_items
        .lock()
        .unwrap()
        .contains_key("task-1"));
    let link = handler.local_task_link("task-1").unwrap();
    let block = &link.runtime_handle["completedTranscriptMessages"][0]["blocks"][0];
    assert_eq!(block["render_payload"]["interactionStatus"], "answered");
    assert_eq!(block["render_payload"]["response"], response);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn request_observer_does_not_wait_for_native_publication() {
    use futures_util::task::noop_waker;
    use std::{future::Future, task::Context};

    let (handler, root, request) = setup("independent-request-publication");
    let mut observation = Box::pin(handler.observe_execution_codex_notification(
        "task-1",
        0,
        &request,
        None,
        notification("turn/completed", "turn-1"),
    ));
    let waker = noop_waker();
    let mut context = Context::from_waker(&waker);
    assert!(observation.as_mut().poll(&mut context).is_ready());
    drop(observation);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn interrupted_terminal_result_settles_only_its_current_execution() {
    for replaced in [false, true] {
        let (handler, root, mut request) = setup(&format!("interrupted-terminal-owner-{replaced}"));
        request.extra.insert(
            command_journal::INTERRUPTED_TURN.into(),
            json!("prior-turn"),
        );
        let old = start_test_execution(&handler, "task-1");
        let current = if replaced {
            start_test_execution(&handler, "task-1")
        } else {
            old
        };
        handler.store.update_task("task-1", |link| {
            link.goal_status = None;
            link.runtime_handle["messages"] = json!([{"role":"user","content":"current input"}]);
        });
        let before = handler.local_task_link("task-1").unwrap();
        handler.handle_turn_result(
            "task-1",
            old,
            &request,
            None,
            Ok(crate::agents::completed_native_codex_turn(
                "thread-1",
                &json!({"id":"prior-turn","status":"completed","items":[]}),
            )),
        );
        let after = handler.local_task_link("task-1").unwrap();
        if replaced {
            assert_eq!(after.execution_state, before.execution_state);
            assert_eq!(after.runtime_handle, before.runtime_handle);
            assert_eq!(after.status, before.status);
            assert_eq!(after.running, before.running);
            assert!(handler.is_current_local_task_execution("task-1", current));
        } else {
            assert_eq!(after.status, "done");
            assert!(!after.running);
            assert_eq!(
                after.execution_state.unwrap().phase,
                crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
            );
            assert!(!handler.is_active_local_task("task-1"));
            assert!(after.runtime_handle.get("messages").is_none());
        }
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn rpc_success_does_not_settle_admission_before_native_delivery() {
    let (handler, root, request) = setup("rpc-before-native-start");
    let execution = start_test_execution(&handler, "task-1");
    let admitted = handler
        .local_task_link("task-1")
        .unwrap()
        .execution_state
        .unwrap();
    assert_eq!(
        admitted.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
    );
    assert!(handler.finish_local_task("task-1", execution, Some("thread-1".into()), "done"));
    assert_eq!(
        handler
            .local_task_link("task-1")
            .unwrap()
            .execution_state
            .as_ref(),
        Some(&admitted)
    );
    handler.apply_native_lifecycle("task-1", &request, &notification("turn/started", "turn-1"));
    let started = handler
        .local_task_link("task-1")
        .unwrap()
        .execution_state
        .unwrap();
    assert_eq!(started.turn_id.as_deref(), Some("turn-1"));
    assert_eq!(
        started.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Running
    );
    let _ = std::fs::remove_dir_all(root);
}

fn notification(method: &str, turn: &str) -> CodexNotification {
    json!({"method": method, "params": {"threadId": "thread-1", "turn": {
        "id": turn, "status": "completed", "agent_path": "/root"
    }}})
    .into()
}

fn setup(label: &str) -> (RuntimeWorkRpcHandler, PathBuf, ExecutionRequest) {
    let (handler, root) = isolated_runtime_work_handler(label);
    let mut link = RuntimeTaskLink::new_pending("task-1".into(), "/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    link.goal_status = Some("active".into());
    let mut request = ExecutionRequest {
        task_id: "task-1".into(),
        subtask_id: "request-1".into(),
        ..Default::default()
    };
    request.new_session = true;
    handler.upsert_local_task(link);
    handler.register_thread_event_route("thread-1", "task-1".into(), request.clone(), false);
    (handler, root, request)
}

#[tokio::test]
async fn saved_backend_fallback_resumes_on_the_next_local_send() {
    let (handler, root, mut request) = setup("saved-backend-fallback");
    request.legacy_session_fallback = true;
    handler.store.update_task("task-1", |link| {
        link.goal_status = None;
        store_runtime_execution_request(&mut link.runtime_handle, &request);
    });
    let execution = start_test_execution(&handler, "task-1");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("task-1".into(), RuntimeTaskKind::Personal.into());
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    let saved = runtime_event_request_from_link(&handler.local_task_link("task-1").unwrap());

    let continuation = handler
        .send_message(json!({
            "taskId": "task-1", "message": "continue", "executionRequest": saved
        }))
        .await
        .unwrap();
    assert_eq!(continuation["accepted"], true);
    assert_eq!(continuation["status"], "queued");
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        let queued_turn = scheduler.queued_turns.front().unwrap();
        assert!(!queued_turn.request.new_session);
        assert!(!queued_turn.request.legacy_session_fallback);
        assert_eq!(queued_turn.resume_thread_id.as_deref(), Some("thread-1"));
    }
    assert!(handler.remove_queued_turn("task-1").await.unwrap());
    assert!(handler.finish_local_task_execution("task-1", execution));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn native_completed_send_waits_in_scheduler_for_old_process_cleanup() {
    assert_completed_send_session_routing(false).await;
}

#[tokio::test]
async fn native_completed_backend_fallback_waits_in_scheduler_for_old_process_cleanup() {
    assert_completed_send_session_routing(true).await;
}

#[tokio::test]
async fn backend_fallback_admits_an_existing_task_without_a_native_thread() {
    let (mut handler, root, mut request) = setup("backend-fallback-without-thread");
    native_history_test_support::install_native_model_discovery(&mut handler, &root);
    request.legacy_session_fallback = true;
    handler.store.update_task("task-1", |link| {
        link.thread_id = None;
        link.goal_status = None;
    });
    let execution = start_test_execution(&handler, "task-1");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("task-1".into(), RuntimeTaskKind::Personal.into());

    let result = handler
        .send_message(json!({
            "taskId": "task-1", "message": "continue", "executionRequest": request,
            "queueIfBusy": true
        }))
        .await
        .unwrap();
    assert_eq!(result["accepted"], true);
    assert_eq!(result["status"], "queued");
    assert!(handler.remove_queued_turn("task-1").await.unwrap());
    assert!(handler.finish_local_task_execution("task-1", execution));
    handler.codex_app_server.restart().await;
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn starting_a_backend_fallback_does_not_rebind_an_identity_thread() {
    let (handler, root, mut request) = setup("backend-fallback-identity");
    request.new_session = true;
    request.legacy_session_fallback = true;
    handler.store.update_task("task-1", |link| {
        link.goal_status = None;
        link.runtime_handle["origin"] =
            json!({"type":"stand_in_identity","userId":7,"deviceId":"mac"});
        link.runtime_handle["completedTranscriptMessages"] = json!([{"id":"old-message"}]);
    });
    assert!(
        crate::runtime_work::conversation_sessions::is_identity_conversation(
            &handler.local_task_link("task-1").unwrap()
        )
    );
    handler.start_authorized_turn(
        SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: "task-1".into(),
            runtime: "codex".into(),
            request,
            send_payload: Some(json!({"taskId":"task-1","message":"continue"})),
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: None,
            initial_thread_goal: None,
        },
        None,
    );
    let link = handler.local_task_link("task-1").unwrap();
    assert!(link
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());
    assert_eq!(link.thread_id.as_deref(), Some("thread-1"));
    handler.record_local_task_thread("task-1", "thread-2");
    let link = handler.local_task_link("task-1").unwrap();
    assert_eq!(
        crate::runtime_work::conversation_sessions::thread_ids(&link).unwrap(),
        ["thread-1", "thread-2"]
    );
    let _ = fs::remove_dir_all(root);
}

async fn assert_completed_send_session_routing(backend_fallback: bool) {
    let (mut handler, root, mut request) = setup("native-completed-send-cleanup");
    if backend_fallback {
        native_history_test_support::install_native_model_discovery(&mut handler, &root);
    }
    request.legacy_session_fallback = backend_fallback;
    handler
        .store
        .update_task("task-1", |link| link.goal_status = None);
    let execution = start_test_execution(&handler, "task-1");
    {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        scheduler
            .active_task_ids
            .insert("task-1".into(), RuntimeTaskKind::Personal.into());
    }
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let payload = json!({
        "taskId": "task-1",
        "message": "continue",
        "executionRequest": request,
    });
    let running = handler.send_message(payload.clone()).await.unwrap();
    assert_eq!(running["success"], false);
    assert_eq!(running["error"], "runtime task is already running");

    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    assert!(!handler.local_task_link("task-1").unwrap().running);
    assert!(handler.is_current_local_task_execution("task-1", execution));
    let continuation = handler.send_message(payload.clone()).await.unwrap();
    assert_eq!(continuation["accepted"], true);
    assert_eq!(continuation["status"], "queued");
    assert_eq!(handler.queued_local_task_position("task-1"), Some(0));
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        let queued_turn = scheduler.queued_turns.front().unwrap();
        assert_eq!(queued_turn.request.new_session, backend_fallback);
        assert_eq!(
            queued_turn.request.legacy_session_fallback,
            backend_fallback
        );
        assert!(queued_turn.direct_thread_id.is_none());
        assert_eq!(
            queued_turn.resume_thread_id.as_deref(),
            if backend_fallback {
                None
            } else {
                Some("thread-1")
            }
        );
    }
    assert!(handler.is_current_local_task_execution("task-1", execution));
    assert_eq!(
        handler.turn_scheduler.lock().unwrap().active_task_ids.len(),
        1
    );

    let duplicate = handler.send_message(payload).await.unwrap();
    assert_eq!(duplicate["success"], false);
    assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.len(), 1);
    assert!(handler.remove_queued_turn("task-1").await.unwrap());
    assert!(handler.finish_local_task_execution("task-1", execution));
    handler.codex_app_server.restart().await;
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn continuation_admission_observes_a_turn_that_settled_during_preparation() {
    let (handler, root, request) = setup("continuation-admission-after-drain");
    handler
        .store
        .update_task("task-1", |link| link.goal_status = None);
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("task-1".into(), RuntimeTaskKind::Personal.into());
    let execution = start_test_execution(&handler, "task-1");
    assert!(handler.is_busy_local_task("task-1"));

    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let mut terminal = notification("turn/completed", "turn-1");
    terminal["params"]["turn"]["status"] = json!("failed");
    handler.route_codex_notification(terminal);
    assert!(handler.finish_local_task_execution("task-1", execution));
    handler.finish_scheduled_turn("task-1").await;
    assert!(!handler.is_busy_local_task("task-1"));

    handler
        .submit_continuation(
            SpawnTurnRequest {
                claude_edit: None,
                scoped_followup: None,
                platform_command: None,
                task_kind: None,
                local_task_id: "task-1".into(),
                runtime: "codex".into(),
                request,
                send_payload: None,
                direct_thread_id: None,
                fork_thread_id: None,
                fork_thread_path: None,
                resume_thread_id: Some("thread-1".into()),
                initial_thread_goal: None,
            },
            super::turns::StandInPermissionSource::SourcePolicy,
        )
        .await
        .unwrap();
    assert_eq!(handler.queued_local_task_position("task-1"), None);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn native_goal_continuation_and_failed_turn_do_not_admit_unrequested_sends() {
    for goal_active in [false, true] {
        let (handler, root, request) = setup("native-send-still-owned");
        if !goal_active {
            handler
                .store
                .update_task("task-1", |link| link.goal_status = None);
        }
        let execution = start_test_execution(&handler, "task-1");
        handler.route_codex_notification(notification("turn/started", "turn-1"));
        let mut terminal = notification("turn/completed", "turn-1");
        if !goal_active {
            terminal["params"]["turn"]["status"] = json!("failed");
        }
        handler.route_codex_notification(terminal);
        let result = handler
            .send_message(json!({
                "taskId": "task-1", "message": "continue", "executionRequest": request,
            }))
            .await
            .unwrap();
        assert_eq!(result["success"], false);
        assert_eq!(result["error"], "runtime task is already running");
        assert_eq!(handler.queued_local_task_position("task-1"), None);
        assert!(handler.finish_local_task_execution("task-1", execution));
        let _ = fs::remove_dir_all(root);
    }
}

#[tokio::test]
async fn queued_goal_recovery_preserves_owned_recovery_without_claiming_a_model_slot() {
    let (handler, root, mut request) = setup("native-goal-recovering-admission");
    request
        .extra
        .insert(RESUME_GOAL_ONLY_MARKER.into(), json!(true));
    handler
        .queue_turn(SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: "task-1".into(),
            runtime: "codex".into(),
            request,
            send_payload: None,
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: Some("thread-1".into()),
            initial_thread_goal: None,
        })
        .await
        .unwrap();
    let task = handler.get_task(&json!({"taskId":"task-1"})).unwrap();
    assert_eq!(task["task"]["executionState"]["phase"], "recovering");
    assert_eq!(task["task"]["executionState"]["turnId"], Value::Null);
    assert_eq!(task["task"]["goalExecutionStatus"], "recovering");
    assert_eq!(task["task"]["running"], false);
    assert_eq!(task["task"]["status"], "queued");
    assert_eq!(task["task"]["queuePosition"], 1);
    assert!(handler.remove_queued_turn("task-1").await.unwrap());
    assert_eq!(
        json!(handler.local_task_link("task-1").unwrap().execution_state)["phase"],
        "idle"
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn queue_admission_and_cancellation_publish_new_versions_without_rewriting_the_last_turn() {
    let (handler, root, request) = setup("native-queue-admission");
    handler.store.update_task("task-1", |link| {
        link.runtime_handle["origin"] =
            json!({"type":"stand_in_identity","userId":7,"standInId":"review"});
    });
    handler.route_codex_notification(notification("turn/started", "old-turn"));
    handler.route_codex_notification(notification("turn/completed", "old-turn"));
    handler.route_codex_notification(
        json!({"method":"thread/goal/cleared", "params":{"threadId":"thread-1"}}),
    );
    let before = handler
        .local_task_link("task-1")
        .unwrap()
        .execution_state
        .unwrap();
    handler
        .queue_turn(SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: "task-1".into(),
            runtime: "codex".into(),
            request,
            send_payload: None,
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: Some("thread-1".into()),
            initial_thread_goal: None,
        })
        .await
        .unwrap();
    assert_eq!(
        handler.store.active_assistant_tasks(7, "review").unwrap(),
        vec!["task-1".to_owned()],
        "Admission must index an idle assistant continuation before any task read"
    );
    assert!(handler
        .store
        .active_assistant_tasks(7, "@primary")
        .unwrap()
        .is_empty());
    let queued = handler.get_task(&json!({"taskId":"task-1"})).unwrap();
    assert_eq!(queued["task"]["executionState"]["phase"], "queued");
    assert_eq!(queued["task"]["status"], "queued");
    assert_eq!(queued["task"]["running"], false);
    assert_eq!(queued["task"]["completedAt"], Value::Null);
    assert_eq!(queued["task"]["queuePosition"], 1);
    let queued_version = queued["task"]["executionState"]["revision"]
        .as_str()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    assert!(queued_version > before.revision.parse::<u64>().unwrap());
    assert!(handler.remove_queued_turn("task-1").await.unwrap());
    let cancelled = handler.local_task_link("task-1").unwrap();
    let state = cancelled.execution_state.unwrap();
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
    );
    assert_eq!(state.latest_turn_id.as_deref(), Some("old-turn"));
    assert_eq!(state.outcome.as_deref(), Some("succeeded"));
    assert_eq!(state.execution_outcome.as_deref(), Some("cancelled"));
    assert!(state.revision.parse::<u64>().unwrap() > queued_version);
    assert!(cancelled.runtime_handle.get("queuePosition").is_none());
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn recovered_content_uses_native_turn_identity_before_request_callback_registration() {
    let (mut handler, root, mut request) = setup("native-recovery-content-identity");
    let (sender, mut receiver) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    request.subtask_id = "task-1-context-compact".into();
    handler.register_thread_event_route("thread-1", "task-1".into(), request, false);
    handler.route_codex_notification(notification("turn/started", "recovered-turn"));
    handler.route_codex_notification(json!({"method":"item/started", "params": {
        "threadId":"thread-1", "turnId":"recovered-turn", "item": {
            "id":"recovered-text", "type":"agentMessage", "phase":"final_answer", "text":""
        }
    }}));
    handler.route_codex_notification(json!({"method":"item/agentMessage/delta", "params": {
        "threadId":"thread-1", "turnId":"recovered-turn", "itemId":"recovered-text", "delta":"recovered output"
    }}));
    let delta = std::iter::from_fn(|| receiver.try_recv().ok())
        .find(|event| event["event"] == "response.output_text.delta")
        .unwrap();
    assert_eq!(delta["payload"]["subtaskId"], "recovered-turn");
    assert_eq!(delta["payload"]["data"]["delta"], "recovered output");
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn passive_goal_updates_cannot_replace_the_admitted_recovery_request() {
    let (handler, root, request) = setup("native-goal-recovery-request");
    let (cancel, _cancelled) = oneshot::channel();
    let (_stopped, stopped) = oneshot::channel();
    handler.start_local_task_execution("task-1".into(), cancel, stopped);
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut("task-1")
        .unwrap()
        .request = Some(request.clone());
    let mut passive_request = request.clone();
    passive_request.subtask_id = "task-1-context-compact".into();
    handler.register_thread_event_route("thread-1", "task-1".into(), passive_request, false);
    handler.route_codex_notification(json!({"method":"thread/goal/updated", "params": {
        "threadId":"thread-1", "goal":{"status":"active", "tokensUsed":10}
    }}));
    let journal = handler.active_goal_turns.lock().unwrap();
    assert_eq!(journal["task-1"].request.subtask_id, request.subtask_id);
    assert_eq!(
        journal["task-1"].resume_thread_id.as_deref(),
        Some("thread-1")
    );
    drop(journal);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn native_execution_survives_summary_projection_but_is_not_restored_from_disk() {
    let (handler, root, _) = setup("native-summary-projection");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let full = handler.local_task_link("task-1").unwrap();
    let summary = handler.store.get_task_summary("task-1").unwrap();
    assert_eq!(full.execution_state, summary.execution_state);
    let response = handler.get_task(&json!({"taskId":"task-1"})).unwrap();
    assert_eq!(
        response["task"]["executionState"],
        json!(full.execution_state)
    );
    assert!(response["task"]["runtimeHandle"]
        .get("executionState")
        .is_none());
    let restored = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
    assert!(restored
        .get_task("task-1")
        .unwrap()
        .execution_state
        .is_none());
    handler.route_codex_notification(json!({"method":"thread/goal/cleared", "params": {
        "threadId":"thread-1"
    }}));
    let cleared = handler.get_task(&json!({"taskId":"task-1"})).unwrap();
    assert_eq!(cleared["task"].get("goalStatus"), Some(&Value::Null));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn transport_exit_stops_execution_without_rewriting_the_completed_turn_or_goal() {
    let (handler, root, _) = setup("native-transport-exit");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.settle_native_transport_exit(0);
    let task = handler.local_task_link("task-1").unwrap();
    let state = task.execution_state.unwrap();
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
    );
    assert_eq!(state.outcome.as_deref(), Some("succeeded"));
    assert_eq!(state.execution_outcome.as_deref(), Some("cancelled"));
    assert_eq!(task.goal_status.as_deref(), Some("active"));
    assert!(!task.running);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn old_process_exit_cannot_cancel_replacement_or_unbound_admission() {
    let (handler, root, _) = setup("native-process-replacement");
    let (sender, receiver) = tokio::sync::mpsc::channel(4);
    for message in [
        notification("turn/started", "turn-old").with_process_generation(1),
        CodexNotification::from(json!({"method":"codex/app-server/exited"}))
            .with_process_generation(1),
        notification("turn/started", "turn-new").with_process_generation(2),
        CodexNotification::from(json!({"method":"codex/app-server/exited"}))
            .with_process_generation(1),
    ] {
        sender.send(message).await.unwrap();
    }
    drop(sender);
    handler.run_notification_router(receiver).await;
    let task = handler.local_task_link("task-1").unwrap();
    assert!(task.running);
    assert_eq!(
        task.execution_state.unwrap().turn_id.as_deref(),
        Some("turn-new")
    );
    handler.settle_native_transport_exit(2);
    assert!(!handler.local_task_link("task-1").unwrap().running);

    handler.store.update_task("task-1", |link| {
        crate::runtime_work::lifecycle::begin_native_request(link);
    });
    handler.settle_native_transport_exit(2);
    let task = handler.local_task_link("task-1").unwrap();
    assert!(task.running);
    assert_eq!(
        task.execution_state.unwrap().phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn old_request_cleanup_cannot_remove_a_newer_native_transcript() {
    let (handler, root, _) = setup("native-transcript-cleanup");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.route_codex_notification(notification("turn/started", "turn-2"));
    handler.persist_and_clear_active_codex_transcript("task-1", "completed", Some("turn-1"));
    let active = handler.active_codex_transcript_items.lock().unwrap();
    assert_eq!(active["task-1"].turn_id, "turn-2");
    drop(active);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn native_goal_continuation_survives_rpc_settlement_without_a_goal_updated_event() {
    let (mut handler, root, _request) = setup("native-goal-rpc-handoff");
    let (sender, mut receiver) = broadcast::channel(32);
    handler.event_tx = Some(sender);
    let (cancel, _cancelled) = oneshot::channel();
    let (_stopped, stopped) = oneshot::channel();
    let execution = handler.start_local_task_execution("task-1".into(), cancel, stopped);
    for message in [
        notification("turn/started", "turn-1"),
        notification("turn/completed", "turn-1"),
    ] {
        handler
            .deliver_native_notification_for_execution(
                "task-1", execution, &_request, None, message,
            )
            .await;
    }
    let between = handler.local_task_link("task-1").unwrap();
    assert!(between.running);
    assert_eq!(json!(between.execution_state)["phase"], "continuing");
    assert!(handler.finish_local_task("task-1", execution, Some("thread-1".into()), "done"));
    assert!(handler.local_task_link("task-1").unwrap().running);
    handler.route_codex_notification(notification("turn/started", "turn-2"));
    let task = handler.local_task_link("task-1").unwrap();
    assert!(task.running);
    assert_eq!(task.completed_at, None);
    assert_eq!(json!(task.execution_state)["turnId"], "turn-2");
    let events = std::iter::from_fn(|| receiver.try_recv().ok()).collect::<Vec<_>>();
    let started = events
        .iter()
        .find(|event| {
            event["event"] == "runtime.turn.updated"
                && event["payload"]["data"]["turnId"] == "turn-2"
        })
        .unwrap();
    assert_eq!(started["payload"]["data"]["task"]["running"], true);
    assert_eq!(
        started["payload"]["data"]["task"]["executionState"],
        json!(task.execution_state)
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn old_native_completion_and_replay_cannot_settle_a_newer_turn() {
    let (handler, root, _) = setup("native-goal-old-completion");
    let first = notification("turn/started", "turn-1");
    let completion = notification("turn/completed", "turn-1");
    let second = notification("turn/started", "turn-2");
    handler.route_codex_notification(first.clone());
    handler.route_codex_notification(second);
    let before = json!(handler.local_task_link("task-1").unwrap().execution_state).clone();
    handler.route_codex_notification(completion);
    handler.route_codex_notification(first);
    assert_eq!(
        json!(handler.local_task_link("task-1").unwrap().execution_state),
        before
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn replacing_a_content_route_for_compaction_preserves_native_lifecycle() {
    let (handler, root, mut request) = setup("native-goal-compaction-route");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    request.subtask_id = "task-1-context-compact".into();
    handler.register_thread_event_route("thread-1", "task-1".into(), request, false);
    handler.route_codex_notification(notification("turn/completed", "turn-1"));
    handler.route_codex_notification(notification("turn/started", "turn-2"));
    let task = handler.local_task_link("task-1").unwrap();
    assert!(task.running);
    assert_eq!(json!(task.execution_state)["turnId"], "turn-2");
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn child_turns_and_background_output_do_not_change_root_execution() {
    let (handler, root, _) = setup("native-goal-child-isolation");
    handler.route_codex_notification(notification("turn/started", "turn-1"));
    let before = json!(handler.local_task_link("task-1").unwrap().execution_state).clone();
    handler.route_codex_notification(json!({"method":"turn/started", "params": {
        "threadId":"thread-1", "turn":{"id":"child", "agent_path":"/root/child"}
    }}));
    handler.route_codex_notification(
        json!({"method":"item/commandExecution/outputDelta", "params": {
            "threadId":"thread-1", "turnId":"old", "itemId":"shell", "delta":"late output"
        }}),
    );
    assert_eq!(
        json!(handler.local_task_link("task-1").unwrap().execution_state),
        before
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn completing_goal_between_turns_settles_execution_but_not_an_open_turn() {
    for open in [false, true] {
        let (handler, root, _) = setup(if open {
            "native-goal-open-complete"
        } else {
            "native-goal-gap-complete"
        });
        handler.route_codex_notification(notification("turn/started", "turn-1"));
        if !open {
            handler.route_codex_notification(notification("turn/completed", "turn-1"));
        }
        handler.route_codex_notification(json!({"method":"thread/goal/updated", "params": {
            "threadId":"thread-1", "goal":{"status":"complete"}
        }}));
        let task = handler.local_task_link("task-1").unwrap();
        assert_eq!(task.running, open);
        assert_eq!(task.goal_status.as_deref(), Some("complete"));
        assert_eq!(
            json!(task.execution_state)["phase"],
            if open { "running" } else { "idle" }
        );
        let _ = fs::remove_dir_all(root);
    }
}

#[path = "guidance_tests.rs"]
mod guidance_tests;

#[test]
fn first_codex_completion_records_only_the_verified_portable_turn_once() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
    handler.store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let account = "a".repeat(64);
    for (task, invalidate) in [("verified", false), ("guided", true)] {
        let mut link = RuntimeTaskLink::new_pending(task.into(), "/tmp".into(), "Personal".into());
        link.thread_id = Some("thread-1".into());
        link.runtime_handle["portableInitialCodexTurn"] = json!({"requestTurnId":"request-1"});
        set_runtime_handle_messages(
            &mut link.runtime_handle,
            vec![json!({
                "id":"opening","role":"user","turnId":"request-1","content":"Original question",
                "status":"done",
            })],
        );
        handler
            .store
            .try_create_scoped_task(link, &account, "request-1")
            .unwrap();
        let request = ExecutionRequest {
            task_id: task.into(),
            subtask_id: "request-1".into(),
            ..Default::default()
        };
        handler.apply_native_lifecycle(task, &request, &notification("turn/started", "turn-1"));
        handler.record_runtime_turn_id(task, "request-1", "turn-1", Some("client"));
        let mut late = notification("turn/completed", "other-turn");
        late["params"]["turn"]["items"] = json!([{"id":"unrelated","type":"agentMessage","text":"Other reply","phase":"final_answer"}]);
        handler.apply_native_lifecycle(task, &request, &late);
        if invalidate {
            handler
                .invalidate_portable_codex_provenance(task, Some("turn-1"))
                .unwrap();
        }
        let mut done = notification("turn/completed", "turn-1");
        done["params"]["turn"]["items"] = json!([{"id":"final","type":"agentMessage","text":"Exact reply","phase":"final_answer"}]);
        handler.apply_native_lifecycle(task, &request, &done);
        handler.apply_native_lifecycle(task, &request, &done);
    }
    handler.store = RuntimeWorkStore::open_device(legacy, &database, false);
    let page = handler
        .read_scoped_portable_feed(json!({"accountScope":account}))
        .unwrap();
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["taskId"], "verified");
    assert_eq!(items[0]["turnId"], "request-1");
    let receipt = &items[0]["receiptId"];
    let turn = handler
        .read_scoped_portable_feed(json!({"accountScope":account,"receiptId":receipt}))
        .unwrap();
    assert_eq!(
        turn,
        json!({"userText":"Original question","assistantText":"Exact reply","status":"completed"})
    );
    assert_eq!(
        handler
            .read_scoped_portable_feed(json!({"accountScope":"b".repeat(64),"receiptId":receipt}))
            .unwrap(),
        Value::Null
    );
}

#[tokio::test]
async fn codex_portable_continuation_preserves_prior_receipts_after_an_account_switch() {
    verify_portable_suggestion(AcceptanceMoment::Idle).await;
}

#[tokio::test]
async fn codex_portable_suggestion_queues_without_steering_a_running_turn() {
    verify_portable_suggestion(AcceptanceMoment::Running).await;
    verify_portable_suggestion(AcceptanceMoment::Settling).await;
}

enum AcceptanceMoment {
    Idle,
    Running,
    Settling,
}

async fn verify_portable_suggestion(moment: AcceptanceMoment) {
    use sha2::{Digest, Sha256};

    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let mut handler = isolated_runtime_work_handler_for_device(home.path(), "device-1");
    handler.store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let task = "codex";
    let thread = "thread-1";
    let account = |owner| {
        let identity = json!(["wework-sync-account-v1", "https://backend.test/api", owner]);
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&identity).unwrap())
        )
    };
    let original = account(7);
    let other = account(8);
    let connect = |handler: &RuntimeWorkRpcHandler, owner| {
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "https://backend.test".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(owner),
            ..Default::default()
        });
        handler.set_portable_scope(Some(&account(owner))).unwrap()
    };
    let start = |handler: &RuntimeWorkRpcHandler, request: &ExecutionRequest, turn| {
        handler.apply_native_lifecycle(task, request, &notification("turn/started", turn));
        handler.record_runtime_turn_id(task, &request.subtask_id, turn, None);
    };
    let finish = |handler: &RuntimeWorkRpcHandler, request: &ExecutionRequest, turn, reply| {
        let mut done = notification("turn/completed", turn);
        done["params"]["turn"]["items"] =
            json!([{"id":"final","type":"agentMessage","text":reply,"phase":"final_answer"}]);
        handler.apply_native_lifecycle(task, request, &done);
    };
    let native_turn = |handler: &RuntimeWorkRpcHandler, request: &ExecutionRequest, turn, reply| {
        start(handler, request, turn);
        finish(handler, request, turn, reply);
    };
    async fn deliver_input(
        handler: &RuntimeWorkRpcHandler,
        request: &ExecutionRequest,
        thread: &str,
        continuation: bool,
    ) {
        let mut request = request.clone();
        let candidate = super::transcript_sync::codex_portable_candidate_input(&request);
        let task = request.task_id.clone();
        crate::runtime_work::api_context::inject_current_session(&mut request, "device-1", &task);
        let deliver = handler
            .prepare_codex_turn_input_delivery(
                &task,
                &mut request,
                continuation.then_some(thread),
                candidate,
            )
            .await
            .unwrap()
            .unwrap();
        if continuation {
            assert_eq!(
                request.extra["additionalContext"]["wework.connection-events.waiting"]["value"],
                "[]"
            );
        }
        deliver(thread, request.prompt.as_str()).unwrap();
    }
    let mut link = RuntimeTaskLink::new_pending(
        task.into(),
        home.path().display().to_string(),
        "Personal".into(),
    );
    link.thread_id = Some(thread.into());
    link.runtime_handle["portableInitialCodexTurn"] = json!({"requestTurnId":"first"});
    set_runtime_handle_messages(
        &mut link.runtime_handle,
        vec![
            json!({"id":"opening","role":"user","turnId":"first","content":"First","status":"done"}),
        ],
    );
    handler
        .store
        .try_create_scoped_task(link, &original, "first")
        .unwrap();
    let mut request = ExecutionRequest {
        task_id: task.into(),
        subtask_id: "first".into(),
        prompt: json!("First"),
        ..Default::default()
    };
    for key in ["wework.session.current", "wework.connection-events.waiting"] {
        let mut supplied_context = request.clone();
        supplied_context.extra.insert(
            "additionalContext".into(),
            json!({(key): {"kind": "application", "value": "[]"}}),
        );
        assert!(
            super::transcript_sync::codex_portable_candidate_input(&supplied_context).is_none()
        );
    }
    deliver_input(&handler, &request, thread, false).await;
    native_turn(&handler, &request, "turn-1", "First reply");

    handler.store = RuntimeWorkStore::open_device(legacy, &database, false);
    let generation = connect(&handler, 7);
    request.subtask_id = "second".into();
    request.prompt = json!("Second");
    handler
        .store
        .enroll_portable_continuation(task, "second", &original, &generation)
        .unwrap();
    let execution =
        (!matches!(moment, AcceptanceMoment::Idle)).then(|| start_test_execution(&handler, task));
    deliver_input(&handler, &request, thread, true).await;
    start(&handler, &request, "turn-2");
    if matches!(moment, AcceptanceMoment::Idle) {
        finish(&handler, &request, "turn-2", "Second reply");
    }

    // Accept a persisted suggestion on the same thread. Only the authenticated
    // owner can register a continuation, and replay must return the same receipt.
    handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
    handler.store.update_task_metadata(task, |link| {
        link.supervisor = Some(serde_json::from_value(json!({
            "mode":"suggest","status":"active","instructions":"",
            "suggestions":[{
                "id":"suggestion","message":"Check again","rationale":"Verify","status":"pending",
                "createdAt":1,"targetTurnId":"turn-2",
                "targetRequestId":link.runtime_handle["executionRequest"]["subtask_id"]
            }]
        })).unwrap());
    });
    let mut approval = json!({
        "accountScope":original,
        "sendParams":{"supervisorResolution":{
            "address":{"deviceId":"device-1","taskId":task,"runtime":"codex"},
            "suggestionId":"suggestion","status":"accept_and_send",
            "verifiedScopeGeneration":"untrusted"
        }}
    });
    assert_eq!(
        handler
            .send_personal_scoped(approval.clone())
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    approval["verifiedScopeGeneration"] =
        json!(handler.capture_portable_send_scope(&approval).unwrap());
    if matches!(moment, AcceptanceMoment::Idle) {
        let db = rusqlite::Connection::open(&database).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_proof BEFORE INSERT ON runtime_work_portable_continuation
            BEGIN SELECT RAISE(ABORT,'write failed'); END;",
        )
        .unwrap();
        assert_eq!(
            handler
                .send_personal_scoped(approval.clone())
                .await
                .unwrap_err()
                .code,
            "transcript_write_failed"
        );
        assert!(!handler.is_queued_local_task(task));
        db.execute_batch("DROP TRIGGER reject_proof").unwrap();
    } else {
        assert_eq!(
            handler.wait_for_guidance_turn(task).await,
            Some((thread.into(), "turn-2".into()))
        );
        if matches!(moment, AcceptanceMoment::Settling) {
            finish(&handler, &request, "turn-2", "Second reply");
            assert!(handler.wait_for_guidance_turn(task).await.is_none());
        }
        assert!(handler.is_active_local_task(task));
    }
    let accepted = handler
        .send_personal_scoped(approval.clone())
        .await
        .unwrap();
    assert_eq!(accepted["sendReceipt"]["accepted"], true);
    assert_eq!(accepted["sendReceipt"]["status"], "queued");
    let replay = handler.send_personal_scoped(approval).await.unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["sendReceipt"], accepted["sendReceipt"]);
    if matches!(moment, AcceptanceMoment::Running) {
        finish(&handler, &request, "turn-2", "Second reply");
    }
    if let Some(id) = execution {
        assert!(handler.finish_local_task_execution(task, id));
    }
    let turn = {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        assert_eq!(scheduler.queued_turns.len(), 1);
        scheduler.remove_queued_at(0).unwrap()
    };
    assert_eq!(turn.resume_thread_id.as_deref(), Some(thread));
    assert_eq!(turn.request.prompt, "Check again");
    deliver_input(&handler, &turn.request, thread, true).await;
    native_turn(&handler, &turn.request, "turn-approved", "Checked");

    let follow_up = handler
        .send_personal_scoped(json!({
            "accountScope":original,"verifiedScopeGeneration":generation,
            "sendParams":{"taskId":task,"message":"Continue","clientUserMessageId":"after",
                "executionRequest":{"task_id":task,"subtask_id":"after","prompt":"Continue"}}
        }))
        .await
        .unwrap();
    assert_eq!(follow_up["status"], "queued");
    let next = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .remove_queued_at(0)
        .unwrap();
    deliver_input(&handler, &next.request, thread, true).await;
    native_turn(&handler, &next.request, "turn-after", "Continued");

    // The proof was valid when queued. The original session receives local-only
    // input after the account changes, including when the original owner returns.
    request.subtask_id = "queued".into();
    request.prompt = json!("Queued");
    handler
        .store
        .enroll_portable_continuation(task, "queued", &original, &generation)
        .unwrap();
    connect(&handler, 8);
    deliver_input(&handler, &request, thread, true).await;
    native_turn(&handler, &request, "turn-3", "Local reply");

    let generation = connect(&handler, 7);
    request.subtask_id = "returned".into();
    request.prompt = json!("Returned");
    handler
        .store
        .enroll_portable_continuation(task, "returned", &original, &generation)
        .unwrap();
    deliver_input(&handler, &request, thread, true).await;
    native_turn(&handler, &request, "turn-4", "Another local reply");

    let page = handler
        .read_scoped_portable_feed(json!({"accountScope":original}))
        .unwrap();
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);
    assert_eq!(items[3]["turnId"], next.request.subtask_id);
    assert_eq!(
        handler
            .read_scoped_portable_feed(json!({
                "accountScope": original, "receiptId":items[3]["receiptId"]
            }))
            .unwrap(),
        json!({"userText":"Continue","assistantText":"Continued","status":"completed"})
    );
    assert_eq!(items[2]["turnId"], turn.request.subtask_id);
    let approved = handler
        .read_scoped_portable_feed(json!({
            "accountScope":original,"receiptId":items[2]["receiptId"]
        }))
        .unwrap();
    assert_eq!(
        approved,
        json!({"userText":"Check again","assistantText":"Checked","status":"completed"})
    );
    assert_eq!(items[1]["turnId"], "second");
    assert_eq!(items[1]["turnSequence"], 2);
    let turn = handler
        .read_scoped_portable_feed(json!({
            "accountScope": original, "receiptId": items[1]["receiptId"],
        }))
        .unwrap();
    assert_eq!(
        turn,
        json!({"userText":"Second","assistantText":"Second reply","status":"completed"})
    );
    let foreign = handler
        .read_scoped_portable_feed(json!({"accountScope":other}))
        .unwrap();
    assert_eq!(foreign["items"], json!([]));
    handler
        .invalidate_portable_codex_provenance(task, None)
        .unwrap();
    assert_eq!(
        handler
            .read_scoped_portable_feed(json!({"accountScope":original}))
            .unwrap()["items"],
        page["items"]
    );
}
