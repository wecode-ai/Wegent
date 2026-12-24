// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use rusqlite::Connection;

fn sqlite_test_handler() -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let (event_tx, _) = tokio::sync::broadcast::channel(16);
    let mut handler =
        RuntimeWorkRpcHandler::with_event_sender("device-test", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::open_device(index_path, &db_path, true);
    (dir, handler)
}

#[tokio::test]
async fn stale_codex_window_cannot_resume_or_edit_a_previous_segment() {
    let (_dir, handler) = sqlite_test_handler();
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "switched".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("current".to_owned()),
        handoff_count: 2,
        status: "done".to_owned(),
        ..RuntimeTaskLink::default()
    });
    let payload = json!({"taskId":"switched","threadId":"original","message":"continue",
        "executionRequest":{"task_id":"switched","subtask_id":"followup","prompt":"continue"}});
    assert_eq!(
        handler
            .send_message_from_owner(payload.clone(), true)
            .await
            .unwrap_err()
            .code,
        "stale_handoff_session"
    );
    assert_eq!(
        handler.rollback_task(payload).await.unwrap_err().code,
        "stale_handoff_session"
    );
    assert_eq!(
        handler
            .store
            .get_task_summary("switched")
            .unwrap()
            .thread_id
            .as_deref(),
        Some("current")
    );
}

#[test]
fn split_history_projects_the_final_answer_without_superseded_turns() {
    let latest = json!({"turns":[{"id":"t","status":"completed","items":[
        {"id":"final","type":"agentMessage","phase":"final_answer","text":"Final result"}
    ]}]});
    let oldest = json!({"turns":[{"id":"edited","items":[{"id":"old","type":"agentMessage","text":"Obsolete"}]},
        {"id":"t","items":[{"id":"progress","type":"agentMessage","phase":"commentary","text":"Checking"}]}]});
    let thread =
        join_codex_history_pages(vec![latest, oldest], &HashSet::from(["edited".to_owned()]))
            .unwrap();
    let messages = transcript_messages(&thread, "test-device");
    assert!(messages.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .contains("Final result"));
    assert!(messages.iter().all(|message| message["turnId"] == "t"));
}

#[test]
fn untrusted_top_level_additional_context_and_handoff_keys_are_stripped() {
    let mut payload = json!({
        "taskId": "task-spoof",
        "handoffFirstTurn": true,
        "handoffSegmentId": "seg-999",
        "handoffLaunchToken": "fake:tok",
        "additionalContext": {
            "wework.portable.handoff": { "kind": "application", "value": "spoofed" },
            "safe.key": { "kind": "application", "value": "ok" }
        },
        "executionRequest": {
            "handoffFirstTurn": true,
            "handoffSegmentId": "seg-999",
            "handoffLaunchToken": "fake:tok",
            "additionalContext": {
                "wework.portable.handoff": { "kind": "application", "value": "spoofed-inner" }
            }
        }
    });
    if let Some(root) = payload.as_object_mut() {
        api_context::strip_untrusted_portable_handoff_context(root);
    }
    if let Some(req_obj) = payload["executionRequest"].as_object_mut() {
        api_context::strip_untrusted_portable_handoff_context(req_obj);
    }
    assert!(payload.get("handoffFirstTurn").is_none());
    assert!(payload.get("handoffSegmentId").is_none());
    assert!(payload["additionalContext"]
        .get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY)
        .is_none());
    assert!(payload["additionalContext"].get("safe.key").is_some());
    assert!(payload["executionRequest"]
        .get("handoffFirstTurn")
        .is_none());

    let raw_payload = json!({
        "additionalContext": {
            "wework.portable.handoff": { "kind": "application", "value": "bypass" },
            "safe.key": { "kind": "application", "value": "kept" }
        }
    });
    let mut req = ExecutionRequest::default();
    req.extra
        .insert(HANDOFF_FIRST_TURN_EXTRA.to_owned(), json!(true));
    req.extra
        .insert(HANDOFF_SEGMENT_ID_EXTRA.to_owned(), json!("seg-spoof"));
    apply_runtime_payload_metadata(&mut req, &raw_payload);
    assert!(req.extra.get(HANDOFF_FIRST_TURN_EXTRA).is_none());
    assert!(req.extra.get(HANDOFF_SEGMENT_ID_EXTRA).is_none());
    assert!(req.extra["additionalContext"]
        .get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY)
        .is_none());
    assert!(req.extra["additionalContext"].get("safe.key").is_some());
}

#[tokio::test]
async fn codex_cas_conflict_leaves_sqlite_untouched_and_blocks_awaiting_user_reply() {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let mut task = RuntimeTaskLink {
        local_task_id: "task-codex-cas".to_owned(),
        runtime: "codex".to_owned(),
        workspace_path: workspace,
        status: "done".to_owned(),
        interaction_status: Some("awaitingUserReply".to_owned()),
        runtime_handle: json!({
            "messages": [
                {"id": "u1", "role": "user", "content": "Draft plan"},
                {"id": "a1", "role": "assistant", "content": "Here is the plan"}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    let target = ParsedHandoffTarget {
        expected_segment_id: Some("seg-stale".to_owned()),
        runtime: "claude_code".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Claude Code".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-codex-cas",
        "clientUserMessageId": "msg-cas-1",
        "message": "Review plan"
    });
    let mut req = ExecutionRequest {
        task_id: "task-codex-cas".to_owned(),
        prompt: json!("Review plan"),
        ..ExecutionRequest::default()
    };

    let interaction_err = handler
        .prepare_and_commit_handoff(
            "task-codex-cas",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .err()
        .expect("awaitingUserReply must reject handoff");
    assert_eq!(interaction_err.code, "pending_interaction");

    task.interaction_status = None;
    handler.store.upsert_task(task.clone());
    let cas_err = handler
        .prepare_and_commit_handoff(
            "task-codex-cas",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .err()
        .expect("stale expected_segment_id must fail CAS");
    assert_eq!(cas_err.code, "segment_conflict");
    assert!(handler
        .store
        .handoff_segments_for_task("task-codex-cas")
        .unwrap()
        .is_empty());

    handler.store.update_task("task-codex-cas", |t| {
        t.title = "Updated title".to_owned();
    });
    assert_eq!(
        handler.store.get_task("task-codex-cas").unwrap().title,
        "Updated title"
    );
}

#[tokio::test]
async fn retry_handoff_segment_mints_fresh_first_turn_id_and_rebuilds_request() {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let task = RuntimeTaskLink {
        local_task_id: "task-retry-e2e".to_owned(),
        runtime: "claude_code".to_owned(),
        workspace_path: workspace,
        status: "done".to_owned(),
        runtime_handle: json!({
            "messages": [
                {"id": "u0", "role": "user", "turnId": "t0", "content": "Original goal"},
                {"id": "a0", "role": "assistant", "turnId": "t0", "content": "Initial draft"}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    let target = ParsedHandoffTarget {
        expected_segment_id: None,
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Codex".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-retry-e2e",
        "clientUserMessageId": "msg-handoff-1",
        "message": "Review draft"
    });
    let mut req = ExecutionRequest {
        task_id: "task-retry-e2e".to_owned(),
        subtask_id: "initial-attempt-turn".to_owned(),
        prompt: json!("Review draft"),
        ..ExecutionRequest::default()
    };
    let prep = handler
        .prepare_and_commit_handoff(
            "task-retry-e2e",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();
    let HandoffPreparation::Launch { segment_id, .. } = prep else {
        panic!("expected launch");
    };

    assert!(handler
        .store
        .finish_handoff_segment_first_turn(
            "task-retry-e2e",
            &segment_id,
            HandoffExecutionState::Failed,
            None,
        )
        .unwrap());

    let input = handler
        .store
        .handoff_retry_input("task-retry-e2e", &segment_id)
        .unwrap();
    assert_eq!(input["prompt"], "Review draft");
    assert_eq!(input["message"], "Review draft");
    let retry_result = handler
        .retry_handoff_segment(json!({
            "taskId": "task-retry-e2e",
            "segmentId": segment_id,
            "message": "Retry review draft"
        }))
        .await;
    if let Err(ref err) = retry_result {
        assert_ne!(
            err.message, "executionRequest is required",
            "retry must rebuild a valid executionRequest"
        );
    }
    let after = handler
        .store
        .active_handoff_segment("task-retry-e2e")
        .unwrap()
        .unwrap();
    assert_eq!(after.handoff_meta.as_ref().unwrap()["retryAttempt"], 1);
    // P0-1: retry MUST mint a fresh first_turn_id distinct from the failed attempt.
    assert_ne!(
        after.first_turn_id.as_deref(),
        Some("initial-attempt-turn"),
        "retry must mint a new first_turn_id to avoid message_operations dedup"
    );
    // Original source_client_message_id stays immutable for idempotent replay, while
    // `handoff_meta.retryClientMessageId` records the retried message's anchor ID.
    assert_eq!(
        after.source_client_message_id.as_deref(),
        Some("msg-handoff-1"),
        "retry must preserve original source_client_message_id"
    );
    assert!(
        after
            .handoff_meta
            .as_ref()
            .and_then(|meta| meta.get("retryClientMessageId"))
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty()),
        "retry must record retryClientMessageId in handoff_meta for divider anchoring"
    );
}

#[tokio::test]
async fn frozen_claude_messages_survive_codex_protocol_v2_projection_and_pagination() {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let task = RuntimeTaskLink {
        local_task_id: "task-stitch-v2".to_owned(),
        runtime: "claude_code".to_owned(),
        workspace_path: workspace.clone(),
        status: "done".to_owned(),
        runtime_handle: json!({
            "messages": [
                {"id": "claude-u1", "role": "user", "turnId": "claude-t1", "content": "Write spec", "createdAt": 100},
                {"id": "claude-a1", "role": "assistant", "turnId": "claude-t1", "content": "Spec v1 complete", "createdAt": 110}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    let target = ParsedHandoffTarget {
        expected_segment_id: None,
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Codex".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-stitch-v2",
        "clientUserMessageId": "msg-to-codex",
        "message": "Audit spec"
    });
    let mut req = ExecutionRequest {
        task_id: "task-stitch-v2".to_owned(),
        prompt: json!("Audit spec"),
        ..ExecutionRequest::default()
    };
    let _ = handler
        .prepare_and_commit_handoff(
            "task-stitch-v2",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();

    let summary_link = handler.store.get_task_summary("task-stitch-v2").unwrap();
    assert!(summary_link.runtime_handle["messages"].is_null());
    let active_codex_thread = json!({
        "id": "codex-thread-2",
        "timeline": true,
        "cwd": workspace,
        "turns": [{
            "id": "codex-t1",
            "status": "completed",
            "items": [
                {"id": "codex-u1", "type": "userMessage", "content": [{"type": "text", "text": "Audit spec"}]},
                {"id": "codex-a1", "type": "agentMessage", "text": "Found 2 P0 issues"}
            ]
        }]
    });
    let projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10}),
                thread: active_codex_thread,
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(summary_link),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: None,
                after_cursor: None,
                page_before_cursor: None,
                page_after_cursor: None,
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();

    assert_eq!(projected["turns"][0]["sessionOffset"], -1);
    assert_eq!(projected["turns"][0]["position"], 0);
    let msg_ids: Vec<&str> = projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(msg_ids.contains(&"claude-u1") && msg_ids.contains(&"claude-a1"));

    let oldest_page_projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10, "beforeCursor": "cursor-1"}),
                thread: json!({
                    "id": "codex-thread-2",
                    "timeline": true,
                    "cwd": workspace,
                    "turns": [{
                        "id": "codex-t1",
                        "status": "completed",
                        "items": [
                            {"id": "codex-u1", "type": "userMessage", "content": [{"type": "text", "text": "Audit spec"}]},
                            {"id": "codex-a1", "type": "agentMessage", "text": "Found 2 P0 issues"}
                        ]
                    }]
                }),
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(handler.store.get_task_summary("task-stitch-v2").unwrap()),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: Some("cursor-1".to_owned()),
                after_cursor: None,
                page_before_cursor: None,
                page_after_cursor: Some("after-1".to_owned()),
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();
    let oldest_ids: Vec<&str> = oldest_page_projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(oldest_ids.contains(&"claude-u1") && oldest_ids.contains(&"claude-a1"));

    let forward_projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10, "afterCursor": "cursor-1"}),
                thread: json!({
                    "id": "codex-thread-2",
                    "timeline": true,
                    "cwd": workspace,
                    "turns": [{
                        "id": "codex-t2",
                        "status": "completed",
                        "items": [
                            {"id": "codex-u2", "type": "userMessage", "content": [{"type": "text", "text": "Next"}]},
                            {"id": "codex-a2", "type": "agentMessage", "text": "Done"}
                        ]
                    }]
                }),
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(handler.store.get_task_summary("task-stitch-v2").unwrap()),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: None,
                after_cursor: Some("cursor-1".to_owned()),
                page_before_cursor: None,
                page_after_cursor: None,
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();
    let forward_ids: Vec<&str> = forward_projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(!forward_ids.contains(&"claude-u1"));
}

#[tokio::test]
async fn handoff_from_continuation_snapshot_reads_sqlite_context_redacts_secrets_and_keeps_metadata_clean(
) {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let mut messages = vec![
        json!({"id": "m-0", "role": "user", "turnId": "t-0", "content": "Original design requirement: build portable handoff", "createdAt": 10}),
        json!({"id": "m-1", "role": "assistant", "turnId": "t-0", "content": "Drafted initial plan", "createdAt": 20}),
    ];
    for i in 1..=18 {
        messages.push(json!({"id": format!("m-u-{i}"), "role": "user", "turnId": format!("t-{i}"), "content": format!("Follow-up {i}"), "createdAt": 20 + i * 10}));
        messages.push(json!({"id": format!("m-a-{i}"), "role": "assistant", "turnId": format!("t-{i}"), "content": format!("Reply {i}"), "createdAt": 25 + i * 10}));
    }
    let task = RuntimeTaskLink {
        local_task_id: "task-redact-ctx".to_owned(),
        runtime: "claude_code".to_owned(),
        workspace_path: workspace,
        status: "done".to_owned(),
        runtime_handle: json!({
            "messages": messages,
            "executorSession": {"sessionId": "claude-orig-1"}
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task);

    // Use continuation_snapshot() — exact production loader used in tasks.rs.
    let snapshot_link = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    assert!(snapshot_link.runtime_handle["messages"].is_null());

    let target = ParsedHandoffTarget {
        expected_segment_id: None,
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: Some(json!({"modelName": "gpt-5.4", "modelType": "runtime"})),
        model_options: None,
        permission_profile: None,
        model_label: "Codex · gpt-5.4".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-redact",
        "message": "Review the design"
    });
    let mut req = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Review the design"),
        auth_token: Some("secret-auth-token".to_owned()),
        runtime_auth_token: Some("secret-runtime-token".to_owned()),
        skill_identity_token: Some("secret-skill-token".to_owned()),
        new_session: true,
        bot: json!([{
            "shell_type": "Codex",
            "agent_config": {
                "env": {
                    "api_key": "sk-super-secret",
                    "model": "gpt-5.4"
                }
            }
        }]),
        ..ExecutionRequest::default()
    };
    let prep = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snapshot_link,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();
    let HandoffPreparation::Launch {
        segment_id: codex_seg_id,
        ..
    } = prep
    else {
        panic!("expected launch");
    };

    let ctx_block = req
        .extra
        .get("additionalContext")
        .and_then(|ctx| ctx.get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .expect("handoff context block must be injected even from continuation_snapshot");
    assert!(ctx_block.contains("Original design requirement: build portable handoff"));
    assert!(ctx_block.contains("Reply 18"));

    // P0-1: Persisted executionRequest must be redacted.
    let stored = handler.store.get_task("task-redact-ctx").unwrap();
    let stored_req = &stored.runtime_handle["executionRequest"];
    let serialized = serde_json::to_string(stored_req).unwrap();
    assert!(
        !serialized.contains("secret-auth-token")
            && !serialized.contains("secret-runtime-token")
            && !serialized.contains("secret-skill-token")
            && !serialized.contains("sk-super-secret"),
        "persisted executionRequest must not contain unredacted secrets"
    );
    assert_eq!(stored_req["new_session"], Value::Bool(false));

    // Attempting a second handoff while `codex_seg_id` is still `pending_launch` must fail closed.
    let snap_pending = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    let back_target = ParsedHandoffTarget {
        expected_segment_id: Some(codex_seg_id.clone()),
        runtime: "claude_code".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Claude Code".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut pending_payload = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-while-pending",
        "message": "Should fail while pending"
    });
    let mut pending_req = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Should fail while pending"),
        ..ExecutionRequest::default()
    };
    let pending_err = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snap_pending,
            &back_target,
            &mut pending_payload,
            &mut pending_req,
            false,
        )
        .await
        .err()
        .expect("handoff over unfinished pending_launch segment must fail closed");
    assert_eq!(pending_err.code, "segment_conflict");

    // Mark the Codex segment completed with a native session before handing off back.
    assert!(handler
        .store
        .finish_handoff_segment_first_turn(
            "task-redact-ctx",
            &codex_seg_id,
            HandoffExecutionState::Completed,
            Some("codex-sess-1"),
        )
        .unwrap());

    // P0-2 + P1-4 + P1-5: Handoff back to claude_code must:
    // (a) inject context via additionalContext (stdin path, NOT system_prompt argv),
    // (b) NEVER serialize "messages" into runtime_work_tasks.metadata on disk,
    // (c) NEVER duplicate m-0 in runtime_work_messages!
    let snap2 = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    let mut payload2 = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-back-claude",
        "message": "Apply review fixes"
    });
    let mut req2 = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Apply review fixes"),
        ..ExecutionRequest::default()
    };
    let _ = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snap2,
            &back_target,
            &mut payload2,
            &mut req2,
            false,
        )
        .await
        .unwrap();
    assert!(
        req2.system_prompt.is_empty(),
        "Claude Code handoff context must stream via additionalContext/stdin, not CLI system_prompt"
    );
    assert!(req2
        .extra
        .get("additionalContext")
        .and_then(|ctx| ctx.get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .is_some_and(|v| v.contains("Original design requirement")));

    let conn = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    let metadata_blob: Vec<u8> = conn
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id = 'task-redact-ctx'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let metadata_json: Value = serde_json::from_slice(&metadata_blob).unwrap();
    assert!(
        metadata_json["runtimeHandle"]["messages"].is_null(),
        "runtime_work_tasks.metadata must never embed runtimeHandle.messages blob"
    );
    let m0_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runtime_work_messages WHERE task_id = 'task-redact-ctx' AND CAST(payload AS TEXT) LIKE '%\"id\":\"m-0\"%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        m0_count, 1,
        "m-0 must not be duplicated on multi-hop handoff"
    );
    // P1-2: Switching to Claude Code with `model_selection: None` must clear the
    // outgoing Codex `modelSelection` (`gpt-5.4`) instead of leaking it.
    let after_back = handler.store.get_task("task-redact-ctx").unwrap();
    assert!(
        after_back.runtime_handle.get("modelSelection").is_none(),
        "omitting target modelSelection must clear outgoing modelSelection"
    );

    // P1-3: Cross-segment frozen pagination cursor must expose older frozen rows
    // beyond `frozen_limit` and serve them directly via `read_transcript`.
    let (page1, has_more_1) = handler
        .store
        .read_frozen_handoff_messages_before("task-redact-ctx", None, 10)
        .unwrap();
    assert_eq!(page1.len(), 10);
    assert!(
        has_more_1,
        "38 frozen messages must paginate beyond limit 10"
    );
    let cursor_1 = format!(
        "{}{}",
        crate::runtime_work::handler::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX,
        page1[0].0
    );
    let page2_resp = handler
        .read_transcript(json!({
            "taskId": "task-redact-ctx",
            "beforeCursor": cursor_1,
            "limit": 10
        }))
        .await
        .unwrap();
    let page2_msgs = page2_resp["messages"].as_array().unwrap();
    assert_eq!(page2_msgs.len(), 10);
    assert!(
        page2_resp["beforeCursor"]
            .as_str()
            .is_some_and(|c| c.starts_with(
                crate::runtime_work::handler::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX
            )),
        "older frozen page must emit next frozen cursor, got: {:?}",
        page2_resp["beforeCursor"]
    );
}
