// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use super::*;
use crate::runtime_work::supervisor_review;

#[test]
fn generic_acp_is_hard_rejected_while_claude_code_is_accepted_for_supervision() {
    let acp_selection = json!({
        "modelName": "acp:opencode:default",
        "modelType": "runtime",
        "options": { "providerInstanceId": "acp-inst-1" }
    });
    assert!(validate_supervisor_model_selection(&acp_selection).is_err());

    let acp_by_option = json!({
        "modelName": "some-model",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "acp" }
    });
    assert!(validate_supervisor_model_selection(&acp_by_option).is_err());

    let claude_selection = json!({
        "modelName": "claude_code:claude-sonnet-4-6",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "claude_code" }
    });
    assert!(validate_supervisor_model_selection(&claude_selection).is_ok());

    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-proto-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let _empty_claude_home = crate::test_env::ScalarEnv::set(
        "WEGENT_CLAUDE_HOME",
        home.path().join("no-claude").to_str().unwrap(),
    );
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "runtime": "acp",
            "providerInstanceId": "acp-inst-1"
        }))
        .is_err());
    // Claude Code without a resolvable upstream endpoint fails closed at configure time.
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "wework_model_kind": "claude-code",
            "model_id": "claude-sonnet-4-6"
        }))
        .is_err());
    // Claude Code with a configured model-interface API endpoint is accepted.
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "wework_model_kind": "model-interface",
            "runtime": "claude_code",
            "runnerModelRuntime": "claude_code",
            "upstream_api_format": "anthropic-messages",
            "base_url": "http://127.0.0.1:18080/v1",
            "api_key": "test-key",
            "model_id": "claude-sonnet-4-6"
        }))
        .is_ok());
}

#[test]
fn configured_supervisor_enforces_interval_floor_deep_restriction_and_breaker_bounds() {
    let base_selection = json!({
        "modelName": "claude_code:claude-sonnet-4-6",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "claude_code" }
    });

    // Interval + deep -> rejected.
    let err = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "deep",
            "triggerMode": "interval",
            "intervalSeconds": 60
        }),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "bad_request");

    // Explicit interval < 60s -> rejected.
    let err = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "fast",
            "triggerMode": "interval",
            "intervalSeconds": 30
        }),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "bad_request");

    // Breaker bounds 1..=10 enforced.
    assert!(configured_supervisor(
        &json!({
            "mode": "auto",
            "modelSelection": base_selection,
            "maxAutoCorrectionsPerUserTurn": 0
        }),
        None,
    )
    .is_err());
    assert!(configured_supervisor(
        &json!({
            "mode": "auto",
            "modelSelection": base_selection,
            "maxAutoCorrectionsPerUserTurn": 11
        }),
        None,
    )
    .is_err());

    let mut fast = json!({
        "modelSelection": base_selection,
        "reviewMode": "fast",
        "reviewTargets": { "commitRange": "HEAD~1..HEAD" }
    });
    assert_eq!(
        configured_supervisor(&fast, None).unwrap_err().code,
        "bad_request"
    );
    fast["dataEgressAcknowledged"] = json!(true);
    let saved = configured_supervisor(&fast, None).unwrap();
    assert!(configured_supervisor(
        &json!({"dataEgressAcknowledged": false}),
        Some(saved.clone())
    )
    .is_err());
    let chat_only = configured_supervisor(
        &json!({"dataEgressAcknowledged": false, "reviewTargets": null}),
        Some(saved),
    )
    .unwrap();
    assert!(chat_only.review_targets.is_none());
    assert!(!chat_only.data_egress_acknowledged);

    // Valid on_turn_complete + deep + targets + breaker succeeds.
    let ok = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "deep",
            "triggerMode": "on_turn_complete",
            "maxAutoCorrectionsPerUserTurn": 4,
            "dataEgressAcknowledged": true,
            "reviewTargets": { "filePaths": ["docs/spec.md"], "commitRange": "HEAD~1..HEAD" }
        }),
        None,
    )
    .unwrap();
    assert_eq!(ok.review_mode, "deep");
    assert_eq!(ok.trigger_mode, "on_turn_complete");
    assert_eq!(ok.max_auto_corrections_per_user_turn, 4);
    assert!(ok.data_egress_acknowledged);
}

#[test]
fn manual_and_on_turn_complete_trigger_modes_respect_scheduling_boundaries() {
    let manual = RuntimeTaskLink {
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(&manual, false, 1_000_000));
    assert!(!supervisor_needs_scheduled_check(&manual, true, 1_000_000));

    let on_turn = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            review_mode: "deep".to_owned(),
            last_evaluated_at: Some(400),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    // Never fires while active; fires once completed_at > last_evaluated_at when idle.
    assert!(!supervisor_needs_scheduled_check(&on_turn, true, 1_000_000));
    assert!(supervisor_needs_scheduled_check(&on_turn, false, 1_000_000));

    for status in ["failed", "cancelled", "stopped"] {
        let mut interrupted = on_turn.clone();
        interrupted.status = status.to_owned();
        assert!(!supervisor_needs_scheduled_check(
            &interrupted,
            false,
            1_000_000
        ));
        assert!(!matching_supervisor_ref(&interrupted, &on_turn));
    }
    let mut advanced = on_turn.clone();
    advanced.runtime_handle = json!({"lastTurnId":"next"});
    assert!(!matching_supervisor_ref(&advanced, &on_turn));

    // Never fires on a brand-new task that has not completed a turn yet.
    let uncompleted = RuntimeTaskLink {
        thread_id: Some("thread-1".to_owned()),
        completed_at: None,
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            review_mode: "deep".to_owned(),
            last_evaluated_at: None,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &uncompleted,
        false,
        1_000_000
    ));

    // Transient error in `suggest` + `on_turn_complete` retries after 60s backoff up to 3 attempts,
    // then stops retrying instead of looping indefinitely.
    let transient_err = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "error".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(2_000),
            last_error: Some("transient timeout".to_owned()),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &transient_err,
        false,
        61_999
    ));
    assert!(supervisor_needs_scheduled_check(
        &transient_err,
        false,
        62_000
    ));

    let exhausted_err = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "error".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(182_000),
            completion_failures: Some(crate::runtime_work::response::CompletionFailures {
                id: "completed-at:1000".into(),
                count: 3,
            }),
            last_error: Some("persistent timeout".to_owned()),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &exhausted_err,
        false,
        500_000
    ));

    // Circuit-breaker notice (status = "active") must NEVER trigger error retries.
    let breaker_notice = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "active".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(2_000),
            last_error: Some(circuit_breaker_notice(3)),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &breaker_notice,
        false,
        500_000
    ));

    // Manual trigger never gates completion notifications.
    let manual_done = RuntimeTaskLink {
        status: "done".to_owned(),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(manual_done.supervisor_completion_id().is_none());
}

#[test]
fn evaluate_task_supervisor_trips_circuit_breaker_and_reset_clears_notice() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            use axum::{routing::post, Json, Router};

            let output = json!({
                "correction": "Add missing boundary validation",
                "rationale": "Edge case was not checked"
            })
            .to_string();
            let reply = |output: String| {
                format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type": "response.output_text.delta", "delta": output}),
                    json!({"type": "response.completed", "response": {"status": "completed"}})
                )
            };
            let initial_reply = reply(output);
            let manual_reply = reply(json!({"correction":null,"rationale":"Done"}).to_string());
            let workspace = home.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            assert!(std::process::Command::new("git")
                .args(["init", "-q"])
                .current_dir(&workspace)
                .status()
                .unwrap()
                .success());
            std::fs::write(workspace.join("notes.txt"), "untracked-review-marker").unwrap();
            let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
            let app = Router::new().route(
                "/v1/responses",
                post(move |Json(body): Json<Value>| {
                    let request = body.to_string();
                    let reply = if request.contains("untracked-review-marker") {
                        initial_reply.clone()
                    } else {
                        manual_reply.clone()
                    };
                    sent.send(request).unwrap();
                    async move { ([("content-type", "text/event-stream")], reply) }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let (events, _) = broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "sup-eval-breaker",
                home.path().join("missing-codex").to_str().unwrap(),
                events,
                None,
                None,
            );
            let task = RuntimeTaskLink {
                local_task_id: "task-eval-breaker".to_owned(),
                workspace_path: workspace.to_str().unwrap().to_owned(),
                runtime: "claude_code".to_owned(),
                status: "done".to_owned(),
                completed_at: Some(now_ms()),
                supervisor_config_revision: 1,
                runtime_handle: json!({
                    "executorSession": {"sessionId": "sess-1"},
                    "messages": [{
                        "role": "assistant",
                        "content": "Implemented feature without bounds check",
                        "status": "done",
                        "turnId": "turn-1"
                    }],
                    "lastTurnId": "turn-1"
                }),
                supervisor: Some(RuntimeSupervisorState {
                    mode: "auto".to_owned(),
                    status: "active".to_owned(),
                    trigger_mode: "on_turn_complete".to_owned(),
                    review_mode: "fast".to_owned(),
                    data_egress_acknowledged: true,
                    review_targets: Some(json!({"includeUntracked":true})),
                    max_auto_corrections_per_user_turn: 2,
                    consecutive_auto_corrections: 2,
                    model_selection: Some(json!({
                        "modelType": "runtime",
                        "modelName": "local-model:review"
                    })),
                    ..RuntimeSupervisorState::default()
                }),
                ..RuntimeTaskLink::default()
            };
            handler.store.upsert_task(task.clone());
            assert_eq!(
                handler.scan_due_supervised_task_ids(now_ms()),
                vec![task.local_task_id.clone()]
            );
            handler
                .configure_supervisor_model_async(
                    &task.local_task_id,
                    task.supervisor.as_ref().unwrap(),
                    &json!({
                        "modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }
                    }),
                )
                .await
                .unwrap();

            let (_cancel_tx, cancel_rx) = watch::channel(false);
            let mut evaluated_link = None;
            handler
                .evaluate_task_supervisor(
                    &task.local_task_id,
                    Some("turn-1".to_owned()),
                    true,
                    SupervisorRunOverride::default(),
                    cancel_rx,
                    &mut evaluated_link,
                )
                .await
                .unwrap();
            assert!(evaluated_link.is_some());
            assert!(received
                .try_recv()
                .unwrap()
                .contains("untracked-review-marker"));

            let after = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let sup = after.supervisor.as_ref().unwrap();
            assert_eq!(sup.mode, "suggest");
            assert_eq!(sup.status, "active");
            assert_eq!(sup.suggestions.len(), 1);
            assert_eq!(sup.suggestions[0].status, "pending");
            assert!(sup
                .last_error
                .as_deref()
                .unwrap_or_default()
                .contains("limit (2)"));

            // Resetting counter on manual send clears BOTH counter AND stale circuit-breaker notice.
            handler.reset_supervisor_auto_corrections(&task.local_task_id);
            let reset = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let reset_sup = reset.supervisor.as_ref().unwrap();
            assert_eq!(reset_sup.consecutive_auto_corrections, 0);
            assert_eq!(reset_sup.last_error, None);
            assert_eq!(reset_sup.mode, "auto");

            let mut updates = handler.event_tx.as_ref().unwrap().subscribe();
            let response = handler
                .run_task_supervisor_now(json!({
                    "taskId": task.local_task_id,
                    "reviewTargets": {"includeUntracked": false}
                }))
                .await
                .unwrap();
            assert_eq!(response["accepted"], true);
            let request = tokio::time::timeout(std::time::Duration::from_secs(5), received.recv())
                .await
                .expect("manual review did not reach the model")
                .unwrap();
            assert!(request.contains("Implemented feature without bounds check"));
            assert!(!request.contains("untracked-review-marker"));
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    updates.recv().await.unwrap();
                    let state = handler
                        .store
                        .get_task_summary(&task.local_task_id)
                        .unwrap()
                        .supervisor
                        .unwrap();
                    if state.status != "checking" {
                        assert_eq!(state.status, "active");
                        assert_eq!(state.review_targets.unwrap()["includeUntracked"], true);
                        break;
                    }
                }
            })
            .await
            .expect("manual review did not finish");
            server.abort();
        });
}

#[test]
fn scan_due_supervised_task_ids_does_not_deadlock_on_idle_and_filters_busy_or_inflight() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-due-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-due".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t1".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "on_turn_complete".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-inflight".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t2".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "on_turn_complete".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-manual".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t3".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    // Mark `task-inflight` as already running a supervisor evaluation.
    let (tx, _rx) = watch::channel(false);
    handler
        .supervisor_cancels
        .lock()
        .unwrap()
        .insert("task-inflight".to_owned(), (1, tx));

    // Exercises the real lock-safe scheduler scan path on an idle task (would self-deadlock
    // if `is_busy_local_task` were invoked inside `store.index.lock()`).
    let due = handler.scan_due_supervised_task_ids(10_000);
    assert_eq!(due, vec!["task-due".to_owned()]);
    assert!(handler.scan_due_supervised_task_ids(10_001).is_empty());
    handler
        .supervisor_cancels
        .lock()
        .unwrap()
        .remove("task-inflight");
    assert_eq!(
        handler.scan_due_supervised_task_ids(15_000),
        ["task-due", "task-inflight"]
    );
}

#[test]
fn completed_turn_auto_correction_increments_counter_even_after_follow_up_starts() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(4);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-inc-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let evaluated = RuntimeTaskLink {
        local_task_id: "task-inc".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("thread-inc".to_owned()),
        status: "done".to_owned(),
        running: false,
        completed_at: Some(1_000),
        runtime_handle: json!({ "lastTurnId": "turn-1" }),
        supervisor_config_revision: 1,
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            max_auto_corrections_per_user_turn: 2,
            consecutive_auto_corrections: 0,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(evaluated.supervisor_completion_id().is_some());
    handler.store.upsert_task(evaluated.clone());

    // Simulate `send_supervisor_correction` starting the follow-up turn (`running = true`,
    // `status = "active"`), which clears live `task.supervisor_completion_id()` to `None`.
    let _ = handler.store.update_task_metadata("task-inc", |task| {
        task.running = true;
        task.status = "active".to_owned();
    });

    handler.record_supervisor_suggestion(
        &evaluated,
        SupervisorEvaluation {
            correction: Some("Fix edge case #1".to_owned()),
            rationale: "Missing validation".to_owned(),
        },
        "accepted",
        Some("turn-1".to_owned()),
    );
    let after1 = handler.store.get_task_summary("task-inc").unwrap();
    let sup1 = after1.supervisor.as_ref().unwrap();
    assert_eq!(sup1.consecutive_auto_corrections, 1);
    assert_eq!(sup1.suggestions.len(), 1);
    assert_eq!(sup1.suggestions[0].status, "accepted");

    // Second completed-turn auto-correction increments 1 -> 2.
    handler.record_supervisor_suggestion(
        &evaluated,
        SupervisorEvaluation {
            correction: Some("Fix edge case #2".to_owned()),
            rationale: "Still missing validation".to_owned(),
        },
        "accepted",
        Some("turn-2".to_owned()),
    );
    let after2 = handler.store.get_task_summary("task-inc").unwrap();
    assert_eq!(
        after2
            .supervisor
            .as_ref()
            .unwrap()
            .consecutive_auto_corrections,
        2
    );
}

#[test]
fn repeat_suppressed_on_turn_complete_auto_correction_unblocks_completion_pending() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            use axum::{routing::post, Json, Router};

            let output = json!({
                "correction": "Repeat instruction",
                "rationale": "Still not addressed"
            })
            .to_string();
            let reply = format!(
                "data: {}\n\ndata: {}\n\n",
                json!({"type": "response.output_text.delta", "delta": output}),
                json!({"type": "response.completed", "response": {"status": "completed"}})
            );
            let app = Router::new().route(
                "/v1/responses",
                post(move |Json(_body): Json<Value>| {
                    let reply = reply.clone();
                    async move { ([("content-type", "text/event-stream")], reply) }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let (events, _) = broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "sup-repeat-unblock",
                home.path().join("missing-codex").to_str().unwrap(),
                events,
                None,
                None,
            );
            let now = now_ms();
            let task = RuntimeTaskLink {
                local_task_id: "task-repeat-unblock".to_owned(),
                runtime: "claude_code".to_owned(),
                thread_id: Some("sess-repeat".to_owned()),
                status: "done".to_owned(),
                completed_at: Some(now),
                supervisor_config_revision: 1,
                runtime_handle: json!({
                    "messages": [{
                        "role": "assistant",
                        "content": "Still ignoring instruction",
                        "status": "done",
                        "turnId": "turn-r1"
                    }],
                    "lastTurnId": "turn-r1"
                }),
                supervisor: Some(RuntimeSupervisorState {
                    mode: "auto".to_owned(),
                    status: "active".to_owned(),
                    trigger_mode: "on_turn_complete".to_owned(),
                    review_mode: "fast".to_owned(),
                    model_selection: Some(json!({
                        "modelType": "runtime",
                        "modelName": "local-model:review"
                    })),
                    suggestions: vec![RuntimeSupervisorSuggestion {
                        id: "prev-1".to_owned(),
                        message: "Repeat instruction".to_owned(),
                        rationale: "Prior".to_owned(),
                        status: "accepted".to_owned(),
                        created_at: now - 1_000,
                        resolved_at: Some(now - 1_000),
                        source_turn_id: None,
                        segment_id: None,
                        target_turn_id: None,
                        target_request_id: None,
                        config_revision: Some(1),
                        accepted_client_message_id: None,
                        accepted_receipt: None,
                    }],
                    ..RuntimeSupervisorState::default()
                }),
                ..RuntimeTaskLink::default()
            };
            handler.store.upsert_task(task.clone());
            handler
                .configure_supervisor_model_async(
                    &task.local_task_id,
                    task.supervisor.as_ref().unwrap(),
                    &json!({
                        "modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }
                    }),
                )
                .await
                .unwrap();

            let (_cancel_tx, cancel_rx) = watch::channel(false);
            let mut evaluated_link = None;
            handler
                .evaluate_task_supervisor(
                    &task.local_task_id,
                    Some("turn-r1".to_owned()),
                    true,
                    SupervisorRunOverride::default(),
                    cancel_rx,
                    &mut evaluated_link,
                )
                .await
                .unwrap();
            server.abort();

            let after = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let sup = after.supervisor.as_ref().unwrap();
            assert_eq!(sup.mode, "suggest");
            assert!(after.supervisor_completion_id().is_none());
            assert_eq!(sup.suggestions.last().unwrap().status, "pending");
        });
}

#[test]
fn circuit_breaker_downgrades_auto_to_suggest_and_manual_send_resets_counter() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(4);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-breaker-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let mut task = RuntimeTaskLink {
        local_task_id: "task-breaker".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        supervisor_config_revision: 1,
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            max_auto_corrections_per_user_turn: 3,
            consecutive_auto_corrections: 3,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    handler.downgrade_supervisor_circuit_breaker(
        &task,
        SupervisorEvaluation {
            correction: Some("Fix edge case".to_owned()),
            rationale: "Edge case missed".to_owned(),
        },
        None,
        3,
    );

    let after = handler.store.get_task_summary("task-breaker").unwrap();
    let sup = after.supervisor.as_ref().unwrap();
    assert_eq!(sup.mode, "suggest");
    assert_eq!(sup.suggestions.len(), 1);
    assert_eq!(sup.suggestions[0].status, "pending");
    assert!(sup
        .last_error
        .as_deref()
        .unwrap_or_default()
        .contains("limit (3)"));

    // Resetting counter on manual user send brings consecutive_auto_corrections back to 0.
    handler.reset_supervisor_auto_corrections("task-breaker");
    let reset = handler.store.get_task_summary("task-breaker").unwrap();
    assert_eq!(
        reset
            .supervisor
            .as_ref()
            .unwrap()
            .consecutive_auto_corrections,
        0
    );

    // Clause #2 live snapshot mismatch immediately detects model config change.
    task.supervisor = reset.supervisor;
    let initial_cfg = json!({ "wework_model_kind": "codex-official", "model": "gpt-5" });
    handler
        .supervisor_model_configs
        .lock()
        .unwrap()
        .insert("task-breaker".to_owned(), initial_cfg.clone());
    assert!(handler.supervisor_snapshot_matches_live(&task, Some(&initial_cfg)));
    handler.supervisor_model_configs.lock().unwrap().insert(
        "task-breaker".to_owned(),
        json!({ "wework_model_kind": "claude-code", "model_id": "claude-sonnet-4-6" }),
    );
    assert!(!handler.supervisor_snapshot_matches_live(&task, Some(&initial_cfg)));
}

#[test]
fn global_cli_supervisor_semaphore_caps_six_concurrent_tasks_to_peak_two() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-sem-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            // A manual evaluation must wait before even attempting a task read.
            let held = handler.supervisor_preparation.clone().try_acquire_many_owned(2).unwrap();
            let (cancel, receiver) = watch::channel(false);
            let mut evaluated = None;
            {
                let manual = handler.evaluate_task_supervisor("missing-task", None, true, SupervisorRunOverride::default(), receiver, &mut evaluated);
                tokio::pin!(manual);
                tokio::select! {
                    biased;
                    result = &mut manual => panic!("manual preparation bypassed admission: {result:?}"),
                    () = std::future::ready(()) => {}
                }
                cancel.send(true).unwrap();
                tokio::time::timeout(Duration::from_secs(1), manual).await.unwrap().unwrap();
            }
            assert!(evaluated.is_none());
            drop(held);
            assert_eq!(handler.supervisor_preparation.available_permits(), 2);
            let active = Arc::new(AtomicUsize::new(0));
            let peak = Arc::new(AtomicUsize::new(0));
            let pair = Arc::new(tokio::sync::Barrier::new(2));
            let mut handles = Vec::new();
            for _ in 0..6 {
                let pair = pair.clone();
                let sem = Arc::clone(&handler.supervisor_cli_semaphore);
                let active = Arc::clone(&active);
                let peak = Arc::clone(&peak);
                handles.push(tokio::spawn(async move {
                    let _permit = sem.acquire_owned().await.unwrap();
                    let now_active = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now_active, Ordering::SeqCst);
                    tokio::time::timeout(Duration::from_secs(2), pair.wait())
                        .await
                        .expect("two simultaneous reviews");
                    active.fetch_sub(1, Ordering::SeqCst);
                }));
            }
            for h in handles {
                h.await.unwrap();
            }
            assert!(
                peak.load(Ordering::SeqCst) <= supervisor_review::MAX_CLI_SUPERVISOR_CONCURRENCY
            );
            assert_eq!(peak.load(Ordering::SeqCst), 2);
        });
}
