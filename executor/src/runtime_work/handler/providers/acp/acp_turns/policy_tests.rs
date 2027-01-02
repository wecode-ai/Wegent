// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};

#[cfg(unix)]
#[tokio::test]
async fn replacing_an_acp_binding_terminates_a_turn_waiting_for_approval() {
    let root = tempfile::tempdir().unwrap();
    let (events, mut receiver) = broadcast::channel(32);
    let mut handler = {
        let _lock = crate::test_env::lock();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "device", "unused", events, None, None,
        )
    };
    handler.store = RuntimeWorkStore::new(root.path().join("tasks.json"));
    handler.turn_queue_path = Arc::new(root.path().join("queue.sqlite"));
    let batch = serde_json::from_value(json!({
        "id":"batch",
        "steps":[
            {"id":"first","mode":"normal","content":"approval fixture"},
            {"id":"second","mode":"normal","content":"Later"}
        ]
    }))
    .unwrap();
    handler
        .persist_initial_message_sequence("task", batch)
        .await
        .unwrap();
    handler
        .store
        .upsert_task(RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            root.path().display().to_string(),
            "ACP".into(),
            "acp",
        ));
    let (cancel, cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let generation = handler.start_local_task_execution("task".into(), cancel, stop);
    let request = ExecutionRequest {
        task_id: "task".into(),
        subtask_id: "turn".into(),
        prompt: json!("approval fixture"),
        extra: serde_json::from_value(json!({
            "user_id":0,
            "runtime_command_id":"batch",
            "runtime_command_input":{"message":"approval fixture"}
        }))
        .unwrap(),
        ..Default::default()
    };
    let command_turn = serde_json::from_value(json!({
        "localTaskId":"task","runtime":"acp","request":request
    }))
    .unwrap();
    let command = super::super::command_journal::RuntimeCommand::from_turn(
        &command_turn,
        super::super::command_journal::CommandState::Dispatching,
    )
    .unwrap()
    .unwrap();
    handler
        .command_journal
        .lock()
        .unwrap()
        .insert(command.key(), command);
    let builder = ResponsesEventBuilder::new("task", "turn", "model");
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "task".into(),
        generation,
        request.clone(),
    );
    let marker = root.path().join("approved");
    let metadata_received = root.path().join("metadata-received");
    let request_approval = root.path().join("request-approval");
    let script = r#"
        IFS= read -r init || exit 1
        case "$init" in *'"readTextFile":true'*) ;; *) exit 7 ;; esac
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        IFS= read -r new || exit 2
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"fixture"}}'
        IFS= read -r prompt || exit 3
        echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}'
        echo '{"jsonrpc":"2.0","id":"barrier","method":"fs/read_text_file","params":{"sessionId":"fixture","path":"unused"}}'
        IFS= read -r barrier || exit 5
        # An interactive client supports reads but must reject a relative path before approval.
        case "$barrier" in *'"code":-32602'*) ;; *) exit 6 ;; esac
        echo '{"jsonrpc":"2.0","id":"unknown","method":"_unknown","params":{"sessionId":"fixture"}}'
        IFS= read -r unknown || exit 8
        case "$unknown" in *'"code":-32601'*) ;; *) exit 9 ;; esac
        : > "$ACP_TEST_METADATA_RECEIVED"
        while [ ! -e "$ACP_TEST_REQUEST_APPROVAL" ]; do sleep 0.01; done
        echo '{"jsonrpc":"2.0","id":"action","method":"session/request_permission","params":{"sessionId":"fixture","toolCall":{"toolCallId":"tool","title":"Create fixture"},"options":[{"kind":"allow_once","optionId":"once","name":"Allow once"}]}}'
        IFS= read -r reply || exit 4
        case "$reply" in *'"optionId":"once"'*) : > "$ACP_TEST_APPROVED";; esac
        echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
    "#;
    let mut launch = Launch::stdio(
        "/bin/sh".into(),
        vec!["-c".into(), script.into()],
        root.path().into(),
    );
    launch
        .env
        .insert("ACP_TEST_APPROVED".into(), marker.display().to_string());
    launch.env.insert(
        "ACP_TEST_METADATA_RECEIVED".into(),
        metadata_received.display().to_string(),
    );
    launch.env.insert(
        "ACP_TEST_REQUEST_APPROVAL".into(),
        request_approval.display().to_string(),
    );
    let binding = ("provider".to_owned(), "revision".to_owned());
    let lease = handler.live_acp_sessions.acquire(&binding.0, &binding.1);
    let turn = with_current_acp_binding(
        &lease,
        None,
        handler.run_acp_turn(
            "task",
            generation,
            &request,
            launch,
            SessionStart::New,
            "",
            cancel_rx,
            &builder,
            &sink,
            &lease,
            &binding,
            false,
            None,
            None,
            None,
        ),
    );
    tokio::pin!(turn);
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut tick = tokio::time::interval(Duration::from_millis(10));
        loop {
            tokio::select! {
                outcome = &mut turn => panic!("ACP finished before processing metadata: {outcome:?}"),
                _ = tick.tick() => {
                    if metadata_received.exists() {
                        break;
                    }
                }
            }
        }
    }).await.expect("ACP must process metadata before requesting approval");
    let snapshot = handler.sequence_snapshot("task").await.unwrap();
    assert_eq!(snapshot["headAttempt"], "batch");
    assert_eq!(snapshot["headDelivered"], false);
    std::fs::write(request_approval, []).unwrap();

    let approval = tokio::time::timeout(Duration::from_secs(5), async {
        let mut approval = None;
        let mut delivered = false;
        loop {
            tokio::select! {
                outcome = &mut turn => panic!("ACP finished before approval: {outcome:?}"),
                event = receiver.recv() => {
                    let event = event.unwrap();
                    let data = &event["payload"]["data"];
                    let item = &data["block"]["render_payload"];
                    if item["interactionStatus"] == "pending" {
                        approval = Some(item.clone());
                    }
                    delivered |= event["event"] == "runtime.sequence.updated" && data["deliveredAttempt"] == "batch";
                    if delivered {
                        if let Some(approval) = approval.take() {
                            break approval;
                        }
                    }
                }
            }
        }
    })
    .await;
    let snapshot = handler.sequence_snapshot("task").await.unwrap();
    let approval = approval.unwrap_or_else(|error| {
        let commands = handler.command_journal.lock().unwrap();
        let command = &commands[&super::super::command_journal::key("task", "batch")];
        panic!(
            "ACP did not acknowledge delivery before revocation: {error}; state={:?}; delivered={}; queue_restore_failed={}",
            command.state, snapshot["headDelivered"], handler.queue_restore_failed,
        );
    });
    assert_eq!(snapshot["headDelivered"], true);
    assert_eq!(
        snapshot["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|step| step["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    assert!(!marker.exists());

    handler.live_acp_sessions.invalidate(&binding.0, &binding.1);
    let response = json!({
        "requestId":approval["requestId"],
        "interactionScope":approval["interactionScope"],
        "answers":{"__mcp_approval":{"answers":["Allow"]}}
    });
    // The turn has not yet polled its revocation future.
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap()["accepted"],
        false,
    );
    let outcome = tokio::time::timeout(Duration::from_secs(2), turn)
        .await
        .expect("The old provider turn must stop on revocation");
    assert!(matches!(outcome, ExecutionOutcome::Failed { message }
        if message.contains("configuration changed")));
    assert!(sink
        .finish_transcript()
        .iter()
        .any(|block| { block["render_payload"]["interactionStatus"] == "cancelled" }));
    let late = handler
        .respond_to_shell_approval("task", &response, true, None)
        .unwrap();
    assert_eq!(late["accepted"], false);
    assert!(!marker.exists());
}

#[cfg(target_os = "macos")]
#[test]
fn protected_opencode_admits_an_owner_grant_with_an_explicit_cloud_model() {
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        "/private/workspace".into(),
        "OpenCode".into(),
        "acp",
    );
    let origin = json!({
        "type":"stand_in_task", "initiatedBy":"stand_in", "deviceId":"device",
        "userId":7, "sourceTaskId":"parent",
    });
    let permissions = StandInTaskPermissions::default();
    let revision = uuid::Uuid::new_v4();
    link.runtime_handle = json!({
        "origin": origin,
        "providerInstanceId": protected::OPENCODE,
        "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent"}},
        CLOUD_MODEL_KEY:{"name":"shared-model","type":"public","namespace":"default","resource_user_id":0}
    });
    crate::runtime_work::stand_in_task_permissions::save_task_permissions(
        &mut link,
        permissions,
        revision,
    );
    let mut request = ExecutionRequest {
        stand_in_task_permissions: Some(permissions),
        extra: serde_json::Map::from_iter([("origin".into(), origin)]),
        ..Default::default()
    };
    let accepted = protected_turn(&link, &request).expect("owner-scoped manual request");
    assert_eq!(accepted.revision, revision);
    assert_eq!(accepted.owner, 7);
    assert_eq!(accepted.cloud_reference["name"], "shared-model");
    request.extra.insert("standInAutomatic".into(), json!(true));
    assert!(protected_turn(&link, &request).is_none());
    let role = json!({"roles":["@primary","specialist"],"root":"root"});
    link.runtime_handle["origin"]["roleDelegation"] = role.clone();
    link.runtime_handle["executionRequest"]["standInDelegation"]["roleDelegation"] = role.clone();
    request.extra.get_mut("origin").unwrap()["roleDelegation"] = role.clone();
    request.extra.insert(
        "standInDelegation".into(),
        json!({
            "userId":7, "sourceTaskId":"parent", "roleDelegation":role
        }),
    );
    assert!(protected_turn(&link, &request).is_none());
    let account = json!({"controlUserId":7,"controlBackendUrl":"https://original.example"});
    link.runtime_handle["standInTaskPermissionsAccount"] = account.clone();
    request.extra.extend([
        ("useSavedStandInTaskPermissions".into(), json!(true)),
        ("savedRoleGrantAccount".into(), account),
        (
            "taskPermissionRevision".into(),
            json!(uuid::Uuid::nil().to_string()),
        ),
    ]);
    assert!(protected_turn(&link, &request).is_none());
    request
        .extra
        .insert("taskPermissionRevision".into(), json!(revision.to_string()));
    assert!(protected_turn(&link, &request).is_some());
    request.extra.get_mut("standInDelegation").unwrap()["sourceMessageId"] = json!("external");
    assert!(protected_turn(&link, &request).is_none());
    request.extra.get_mut("standInDelegation").unwrap()["sourceMessageId"] = Value::Null;
    request.extra.get_mut("standInDelegation").unwrap()["sourceTaskId"] = json!("other");
    assert!(protected_turn(&link, &request).is_none());
    request.extra.remove("standInAutomatic");
    link.runtime_handle["providerInstanceId"] = json!("other-acp");
    assert!(protected_turn(&link, &request).is_none());
}

#[tokio::test]
async fn a_restored_legacy_protected_opencode_turn_requires_explicit_retry() {
    let (handler, _root) =
        super::super::tests::isolated_runtime_work_handler("opencode-legacy-role");
    let origin = json!({
        "type":"stand_in_task","initiatedBy":"stand_in","deviceId":handler.device_id,
        "userId":7,"sourceTaskId":"parent","standInId":"writer",
        "roleDelegation":{"root":"root","ancestors":["parent"]},
    });
    let delegation =
        json!({"userId":7,"sourceTaskId":"parent","roleDelegation":origin["roleDelegation"]});
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        "/tmp".into(),
        "Role".into(),
        "acp",
    );
    link.runtime_handle = json!({
        "origin":origin, "providerInstanceId":protected::OPENCODE, "providerRevision":"revision",
        "executionRequest":{"user_id":7,"standInDelegation":delegation},
        CLOUD_MODEL_KEY:{"name":"model","type":"public","namespace":"default","resource_user_id":0},
    });
    crate::runtime_work::stand_in_task_permissions::save_task_permissions(
        &mut link,
        StandInTaskPermissions::default(),
        uuid::Uuid::new_v4(),
    );
    handler.store.upsert_task(link);
    let mut request = ExecutionRequest::default();
    request.extra.extend([
        ("origin".into(), origin),
        ("standInDelegation".into(), delegation),
        ("user_id".into(), json!(7)),
        ("standInAutomatic".into(), json!(true)),
        ("useSavedStandInTaskPermissions".into(), json!(true)),
        ("runtime_command_id".into(), json!("task:create")),
        ("runtime_command_input".into(), json!({"message":"Draft"})),
    ]);
    let turn = SpawnTurnRequest::new("task".into(), "acp".into(), request);
    handler
        .persist_turn_queue(std::collections::VecDeque::from([turn]), None, &[])
        .await
        .unwrap();
    let mut restored =
        super::super::turns::read_runtime_turn_state(handler.turn_queue_path.as_ref())
            .unwrap()
            .commands
            .remove(&super::super::command_journal::key("task", "task:create"))
            .expect("the queued role command must survive persistence")
            .turn;
    let error = handler
        .prepare_acp_shell(&mut restored, None, false, false)
        .err()
        .expect("a restored turn cannot inherit a new revision");
    assert_eq!(error.code, "protected_role_permission_refresh_required");
}

#[test]
fn acp_private_primary_acceptance_requires_trusted_owner_and_keeps_restrictions() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "origin".into(),
        json!({
            "type": "stand_in_identity",
            "initiatedBy": "stand_in_identity",
            "askBeforeAct": true,
            "userId": 7,
        }),
    );
    assert!(validate_acp_execution_policy(&request, true, false).is_err());
    request.stand_in_private_conversation = true;
    assert!(validate_acp_execution_policy(&request, false, false).is_err());
    assert!(validate_acp_execution_policy(&request, true, false).is_ok());
    assert!(validate_acp_execution_policy(&request, true, true).is_err());

    for (key, value) in [
        ("source", json!({"source": "im"})),
        ("standInSchedule", json!({"continuation": true})),
        ("standInAutomatic", json!(true)),
        ("standInDelegation", json!({"askBeforeAct": false})),
        ("runtime_permission_profile", json!(":workspace")),
        ("runtimePermissionProfile", json!(":read-only")),
        ("enable_tools", json!(false)),
    ] {
        let mut restricted = request.clone();
        restricted.extra.insert(key.into(), value);
        assert!(
            validate_acp_execution_policy(&restricted, true, false).is_err(),
            "{key}"
        );
    }
    for (key, value) in [
        ("standInId", json!("specialist")),
        ("conversationScope", json!("team:fixture")),
        ("sourceProvider", json!("@wegent/dsh-connection-git/gitlab")),
    ] {
        let mut source = request.clone();
        source.extra.get_mut("origin").unwrap()[key] = value;
        assert!(
            validate_acp_execution_policy(&source, true, false).is_err(),
            "{key}"
        );
    }
    request.stand_in_task_permissions = Some(StandInTaskPermissions {
        permission_mode: StandInPermissionMode::ReadOnly,
        ..Default::default()
    });
    assert!(validate_acp_execution_policy(&request, true, false).is_err());

    let mut event_wakeup = ExecutionRequest::default();
    event_wakeup
        .extra
        .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
    assert!(validate_acp_execution_policy(&event_wakeup, false, false).is_ok());

    let mut primary_event = ExecutionRequest {
        stand_in_private_conversation: true,
        ..Default::default()
    };
    primary_event.extra.insert(
        "origin".into(),
        json!({
            "type": "stand_in_identity",
            "initiatedBy": "stand_in_identity",
            "askBeforeAct": true,
            "userId": 7,
        }),
    );
    primary_event
        .extra
        .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
    assert!(validate_acp_execution_policy(&primary_event, false, false).is_ok());
    let mut automatic_event = primary_event.clone();
    automatic_event
        .extra
        .insert("standInAutomatic".into(), json!(true));
    assert!(validate_acp_execution_policy(&automatic_event, false, false).is_err());
    let mut specialist_event = primary_event.clone();
    specialist_event.extra.get_mut("origin").unwrap()["standInId"] = json!("specialist");
    assert!(validate_acp_execution_policy(&specialist_event, false, false).is_err());
}

#[test]
fn acp_approval_mode_routes_full_access_command_approval_choices() {
    use wegent_acp_harness::ApprovalMode;

    let mut request = ExecutionRequest::default();
    assert_eq!(acp_approval_mode(false, &request), ApprovalMode::Default);
    // Default full-access command approval is AI review.
    assert_eq!(acp_approval_mode(true, &request), ApprovalMode::AutoReview);

    request
        .extra
        .insert("runtime_command_approval".into(), json!("manual"));
    assert_eq!(
        acp_approval_mode(true, &request),
        ApprovalMode::WorkspaceEdits
    );

    request
        .extra
        .insert("runtime_command_approval".into(), json!("automatic"));
    assert_eq!(
        acp_approval_mode(true, &request),
        ApprovalMode::WorkspaceEdits
    );

    request
        .extra
        .insert("runtime_command_approval".into(), json!("ai"));
    assert_eq!(acp_approval_mode(true, &request), ApprovalMode::AutoReview);
}

#[test]
fn project_update_normalizes_web_search_and_preserves_acp_tool_outputs() {
    let root = tempfile::tempdir().unwrap();
    let (events, mut receiver) = broadcast::channel(32);
    let handler = {
        let _lock = crate::test_env::lock();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "device", "unused", events, None, None,
        )
    };
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let generation = handler.start_local_task_execution("task".into(), cancel, stop);
    let request = ExecutionRequest {
        task_id: "task".into(),
        subtask_id: "turn".into(),
        ..Default::default()
    };
    let builder = ResponsesEventBuilder::new("task", "turn", "model");
    let sink = ShellRuntimeEventSink::new(handler, "acp", "task".into(), generation, request);
    let mut output = String::new();
    let mut output_offset = 0;
    let mut projection = Projection::default();

    // Exact Antigravity ACP frames for search_web (no rawOutput/content on completion).
    project_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "web-1",
            "name": "search_web",
            "kind": "search",
            "status": "in_progress",
            "title": "\"antigravity.google plans\" on Web",
            "rawInput": {"domain": "antigravity.google", "query": "antigravity.google plans"}
        }),
        &builder,
        &sink,
        &mut output,
        &mut output_offset,
        &mut projection,
    );
    project_update(
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "web-1",
            "name": "search_web",
            "kind": "search",
            "status": "completed",
            "title": "\"antigravity.google plans\" on Web",
            "rawInput": {"domain": "antigravity.google", "query": "antigravity.google plans"}
        }),
        &builder,
        &sink,
        &mut output,
        &mut output_offset,
        &mut projection,
    );

    // Local search must keep its title rather than being misclassified as web_search.
    project_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "local-search-1",
            "name": "search_files",
            "kind": "search",
            "status": "completed",
            "title": "Search workspace",
            "rawInput": {"Path": "/workspace", "query": "token"},
            "rawOutput": {"matches": ["a.rs", "b.rs"]}
        }),
        &builder,
        &sink,
        &mut output,
        &mut output_offset,
        &mut projection,
    );

    // Multi-block content extracted while in_progress must survive a bare completed frame.
    project_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "content-1",
            "name": "custom_tool",
            "status": "in_progress",
            "title": "Custom Tool",
            "rawInput": null,
            "args": {"key": "val"},
            "content": [
                {"type": "diff", "path": "x.txt"},
                {"type": "content", "content": {"type": "text", "text": "line 1"}},
                {"type": "text", "text": "line 2"}
            ]
        }),
        &builder,
        &sink,
        &mut output,
        &mut output_offset,
        &mut projection,
    );
    project_update(
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "content-1",
            "status": "completed"
        }),
        &builder,
        &sink,
        &mut output,
        &mut output_offset,
        &mut projection,
    );

    for event in [
        json!({"sessionUpdate":"plan_update","plan":{"type":"items","planId":"primary","entries":[{"content":"Check results","priority":"high","status":"in_progress"}]}}),
        json!({"sessionUpdate":"plan_removed","planId":"other"}),
        json!({"sessionUpdate":"subagent_update","sessionId":"worker","title":"Verifier","state":{"state":"running"}}),
        json!({"sessionUpdate":"_child_event","sender":"worker","event":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"child-only"}}}),
        json!({"sessionUpdate":"_child_event","sender":"worker","event":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"🙂"}}}),
        json!({"sessionUpdate":"_child_event","sender":"worker","event":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"current"}}}),
        json!({"sessionUpdate":"subagent_update","sessionId":"worker","state":{"state":"idle"}}),
        json!({"sessionUpdate":"session_message_chunk","messageId":"m","content":{"type":"text","text":"stale"}}),
        json!({"sessionUpdate":"session_message","messageId":"m","content":[{"type":"text","text":"corrected"}]}),
    ] {
        project_update(
            &event,
            &builder,
            &sink,
            &mut output,
            &mut output_offset,
            &mut projection,
        );
    }
    assert!(output.is_empty());
    let mut plans = Vec::new();
    let mut offsets = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        let updates = &event["payload"]["data"]["updates"];
        if updates["parent_tool_use_id"] == "acp:child:worker" {
            offsets.push(updates["content_offset"].as_u64().unwrap());
        }
        if event["event"] == "runtime.plan.updated" {
            plans.push(event);
        }
    }
    assert_eq!(plans.len(), 1);
    assert_eq!(offsets, [10, 11]);
    let blocks = sink.finish_transcript();
    assert!(blocks
        .iter()
        .any(|block| block["content"] == "child-only🙂current"
            && block["parent_tool_use_id"] == "acp:child:worker"));
    assert!(blocks.iter().any(|block| block["id"] == "acp:child:worker"
        && block["status"] == "done"
        && block["title"] == "Verifier"));
    assert!(blocks.iter().any(|block| block["content"] == "corrected"));
    assert!(!blocks.iter().any(|block| block["content"] == "stale"));
    let web = blocks
        .iter()
        .find(|block| block["id"] == "web-1")
        .expect("web search block");
    assert_eq!(web["tool_name"], "web_search");
    assert_eq!(web["status"], "done");
    assert_eq!(
        web["tool_input"],
        json!({"domain": "antigravity.google", "query": "antigravity.google plans"})
    );

    let local = blocks
        .iter()
        .find(|block| block["id"] == "local-search-1")
        .expect("local search block");
    assert_eq!(local["tool_name"], "Search workspace");
    assert_eq!(local["status"], "done");
    assert_eq!(
        serde_json::from_str::<Value>(local["tool_output"].as_str().unwrap()).unwrap(),
        json!({"matches": ["a.rs", "b.rs"]})
    );

    let custom = blocks
        .iter()
        .find(|block| block["id"] == "content-1")
        .expect("custom tool block");
    assert_eq!(custom["tool_name"], "Custom Tool");
    assert_eq!(custom["tool_input"], json!({"key": "val"}));
    assert_eq!(custom["tool_output"], "line 1\nline 2");
}

#[test]
fn acp_allows_personal_direct_human_issue_assignment_while_blocking_restricted_dispatches() {
    let personal_origin = json!({
        "type": "issue_dispatch",
        "cloudProjectId": "project-1",
        "loopItemId": "ISSUE-42",
        "projectStore": "backend",
        "dispatchId": "direct-human:1001",
        "roundId": "direct",
        "assignmentId": "1001",
        "humanAssignmentId": "human-assignment-1",
    });
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("origin".into(), personal_origin.clone());
    request.extra.insert(
        "runtime_permission_profile".into(),
        json!(CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE),
    );
    assert!(validate_acp_execution_policy(&request, false, false).is_ok());
    assert!(crate::agents::codex_has_full_access(&request));

    for (key, value) in [
        ("runtime_permission_profile", json!(":workspace")),
        ("runtimePermissionProfile", json!(":read-only")),
        ("enable_tools", json!(false)),
        ("standInDelegation", json!({"sourceTaskId": "primary"})),
        ("standInSchedule", json!({"continuation": true})),
        ("standInAutomatic", json!(true)),
        ("source", json!({"source": "im"})),
        ("automation_info", json!({"ruleId": "rule-1"})),
    ] {
        let mut restricted = request.clone();
        if key == "runtimePermissionProfile" {
            restricted.extra.remove("runtime_permission_profile");
        }
        restricted.extra.insert(key.into(), value);
        assert!(
            validate_acp_execution_policy(&restricted, false, false).is_err(),
            "{key}"
        );
    }

    for (key, value) in [
        ("initiatedBy", json!("stand_in")),
        ("standInId", json!("review")),
        ("dispatchRole", json!("executor")),
        ("projectStore", json!("independent")),
        ("publicConversation", json!(true)),
        ("askBeforeAct", json!(true)),
        ("project_coordination", json!({"batchId": "b1"})),
        ("humanAssignmentId", json!(" ")),
        ("loopItemId", Value::Null),
        ("cloudProjectId", Value::Null),
    ] {
        let mut restricted = request.clone();
        restricted.extra.get_mut("origin").unwrap()[key] = value;
        assert!(
            validate_acp_execution_policy(&restricted, false, false).is_err(),
            "{key}"
        );
    }

    let mut bare_dispatch = ExecutionRequest::default();
    bare_dispatch
        .extra
        .insert("origin".into(), json!({"type": "issue_dispatch"}));
    assert!(validate_acp_execution_policy(&bare_dispatch, false, false).is_err());
}

#[test]
fn acp_prompt_preserves_leading_slash_commands_with_system_prompt() {
    assert_eq!(
        compose_acp_prompt_text(
            "/swarm audit backend".into(),
            "Project instructions",
            true,
            &[],
            false
        ),
        "/swarm audit backend"
    );
    assert_eq!(
        compose_acp_prompt_text(
            "  /swarm audit backend".into(),
            "Project instructions",
            false,
            &[Some("Handoff summary"), Some("Skill context")],
            false,
        ),
        "/swarm audit backend\n\nProject instructions\n\nHandoff summary\n\nSkill context"
    );
    assert_eq!(
        compose_acp_prompt_text(
            "Fix bug".into(),
            "Project instructions",
            false,
            &[None, Some("Skill")],
            false
        ),
        "Project instructions\n\nSkill\n\nFix bug"
    );
    assert_eq!(
        compose_acp_prompt_text("Fix bug".into(), "Project instructions", true, &[], false),
        "Fix bug"
    );

    assert!(is_swarm_slash_prompt(&json!([
        {"type": "text", "text": "  /sw"},
        {"type": "text", "text": "arm audit"}
    ])));
    assert!(!is_swarm_slash_prompt(&json!([
        {"type": "text", "text": "/swarming"}
    ])));

    let with_swarm = acp_session_system_prompt_append(
        "Project instructions",
        &json!("/swarm audit backend"),
        true,
    )
    .unwrap();
    assert!(with_swarm.starts_with("Project instructions\n\n"));
    assert!(with_swarm.contains("narrator"));
    assert!(with_swarm.contains("monitor"));
    assert!(with_swarm.contains("/swarm board"));

    // When systemPrompt.append is unsupported, inline fallback must still keep /swarm at byte 0
    // while carrying the Wework swarm host instructions.
    let inline_swarm = compose_acp_prompt_text(
        "/swarm audit backend".into(),
        &with_swarm,
        false,
        &[],
        false,
    );
    assert!(inline_swarm.starts_with("/swarm audit backend\n\n"));
    assert!(inline_swarm.contains("narrator"));
    assert!(inline_swarm.contains("/swarm board"));

    assert_eq!(
        acp_session_system_prompt_append("Project instructions", &json!("/swarming"), true)
            .as_deref(),
        Some("Project instructions")
    );
    assert_eq!(
        acp_session_system_prompt_append(
            "Project instructions",
            &json!("/swarm audit backend"),
            false
        )
        .as_deref(),
        Some("Project instructions")
    );
    assert!(acp_session_system_prompt_append("", &json!("normal prompt"), true).is_none());
}

#[test]
fn acp_approval_mode_maps_plan_collaboration_mode_to_native_plan_mode() {
    let mut plan_request = ExecutionRequest::default();
    plan_request
        .extra
        .insert("collaborationMode".into(), json!("plan"));
    assert_eq!(
        acp_approval_mode(true, &plan_request),
        wegent_acp_harness::ApprovalMode::Plan
    );
    assert_eq!(
        acp_approval_mode(false, &plan_request),
        wegent_acp_harness::ApprovalMode::Plan
    );

    let mut default_request = ExecutionRequest::default();
    default_request
        .extra
        .insert("collaborationMode".into(), json!("default"));
    assert_eq!(
        acp_approval_mode(true, &default_request),
        wegent_acp_harness::ApprovalMode::AutoReview
    );
    default_request
        .extra
        .insert("runtime_command_approval".into(), json!("manual"));
    assert_eq!(
        acp_approval_mode(true, &default_request),
        wegent_acp_harness::ApprovalMode::WorkspaceEdits
    );
    assert_eq!(
        acp_approval_mode(false, &default_request),
        wegent_acp_harness::ApprovalMode::Default
    );
}

#[tokio::test]
async fn antigravity_acp_goal_lifecycle_succeeds_and_opencode_is_isolated() {
    let root = tempfile::tempdir().unwrap();
    let (events, mut receiver) = broadcast::channel(32);
    let mut handler = {
        let _lock = crate::test_env::lock();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "device", "unused", events, None, None,
        )
    };
    handler.store = RuntimeWorkStore::new(root.path().join("tasks.json"));

    let mut antigravity_task = RuntimeTaskLink::new_pending_with_runtime(
        "agy-goal-task".into(),
        root.path().display().to_string(),
        "Antigravity Goal".into(),
        "acp",
    );
    antigravity_task.runtime_handle = json!({"providerInstanceId": antigravity::ANTIGRAVITY_ID});
    assert!(is_antigravity_acp_task(&antigravity_task));
    handler.store.upsert_task(antigravity_task);

    let mut opencode_task = RuntimeTaskLink::new_pending_with_runtime(
        "opencode-task".into(),
        root.path().display().to_string(),
        "OpenCode".into(),
        "acp",
    );
    opencode_task.runtime_handle = json!({"providerInstanceId": protected::OPENCODE});
    assert!(!is_antigravity_acp_task(&opencode_task));
    handler.store.upsert_task(opencode_task);

    let mut request = ExecutionRequest {
        task_id: "agy-goal-task".into(),
        subtask_id: "turn-1".into(),
        prompt: json!("Finish all checks"),
        ..Default::default()
    };
    handler.prepare_claude_goal(
        "agy-goal-task",
        &mut request,
        &json!({"initialGoal": {"objective": "Finish all checks", "status": "active"}}),
    );
    assert_eq!(request.prompt, json!("/goal Finish all checks"));

    let fetched = handler
        .get_task_goal(json!({"taskId": "agy-goal-task"}))
        .await
        .unwrap();
    assert_eq!(fetched["goal"]["objective"], "Finish all checks");
    assert_eq!(fetched["goal"]["status"], "active");

    let paused = handler
        .set_task_goal(json!({"taskId": "agy-goal-task", "status": "paused"}))
        .await
        .unwrap();
    assert_eq!(paused["goal"]["status"], "paused");
    assert_eq!(paused["goal"]["objective"], "Finish all checks");

    let resumed = handler
        .set_task_goal(json!({"taskId": "agy-goal-task", "status": "active"}))
        .await
        .unwrap();
    assert_eq!(resumed["goal"]["status"], "active");

    let make_acp_turn = |req: &ExecutionRequest| SpawnTurnRequest {
        claude_edit: None,
        scoped_followup: None,
        platform_command: None,
        task_kind: None,
        local_task_id: "agy-goal-task".into(),
        runtime: "acp".into(),
        request: req.clone(),
        send_payload: None,
        direct_thread_id: None,
        fork_thread_id: None,
        fork_thread_path: None,
        resume_thread_id: None,
        initial_thread_goal: None,
    };
    let goal_turn = make_acp_turn(&request);
    assert!(
        handler.turn_runs_active_goal(&goal_turn),
        "Antigravity /goal turn must be recognized as running an active goal"
    );
    let plain_followup = make_acp_turn(&ExecutionRequest {
        task_id: "agy-goal-task".into(),
        subtask_id: "turn-plain".into(),
        prompt: json!("Just a plain follow-up"),
        ..Default::default()
    });
    assert!(
        !handler.turn_runs_active_goal(&plain_followup),
        "non-goal ACP follow-up must not claim or overwrite active_goal_turns"
    );
    handler
        .active_goal_turns
        .lock()
        .unwrap()
        .insert("agy-goal-task".into(), goal_turn);
    handler.set_goal_execution_status("agy-goal-task", Some("running"));

    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution_id = handler.start_local_task_execution("agy-goal-task".into(), cancel, stop);
    let builder = ResponsesEventBuilder::new("agy-goal-task", "turn-1", "gemini-4-neon-high");
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "agy-goal-task".into(),
        execution_id,
        request.clone(),
    );
    let completion = ScheduledTurnGuard::new(
        handler.clone(),
        "agy-goal-task".into(),
        execution_id,
        None,
        None,
    );
    handler
        .finish_shell_outcome(
            &sink,
            &builder,
            ExecutionOutcome::Completed {
                content: "Done".into(),
            },
            Vec::new(),
            &completion,
            None,
        )
        .await;

    let completed = handler
        .get_task_goal(json!({"taskId": "agy-goal-task"}))
        .await
        .unwrap();
    assert_eq!(completed["goal"]["status"], "complete");
    assert!(
        !handler
            .active_goal_turns
            .lock()
            .unwrap()
            .contains_key("agy-goal-task"),
        "completing an Antigravity ACP goal must retire active_goal_turns"
    );
    assert!(
        handler
            .store
            .get_task("agy-goal-task")
            .unwrap()
            .goal_execution_status
            .is_none(),
        "completing an Antigravity ACP goal must clear goal_execution_status"
    );

    let mut saw_goal_updated = false;
    while let Ok(event) = receiver.try_recv() {
        if event["event"] == "runtime.goal.updated"
            && event["payload"]["runtime"] == "acp"
            && event["payload"]["data"]["goal"]["status"] == "complete"
        {
            saw_goal_updated = true;
            break;
        }
    }
    assert!(
        saw_goal_updated,
        "expected runtime.goal.updated event for ACP goal completion"
    );

    // Replacing Goal A with active Goal B while turn A is running must never complete Goal B.
    let mut turn_a_request = ExecutionRequest {
        task_id: "agy-goal-task".into(),
        subtask_id: "turn-a".into(),
        prompt: json!("Goal A"),
        ..Default::default()
    };
    handler.prepare_claude_goal(
        "agy-goal-task",
        &mut turn_a_request,
        &json!({"initialGoal": {"objective": "Goal A", "status": "active"}}),
    );
    handler
        .set_task_goal(
            json!({"taskId": "agy-goal-task", "objective": "Goal B", "status": "active"}),
        )
        .await
        .unwrap();
    let goal_b_turn = make_acp_turn(&ExecutionRequest {
        task_id: "agy-goal-task".into(),
        subtask_id: "turn-b".into(),
        prompt: json!("/goal Goal B"),
        ..Default::default()
    });
    handler
        .active_goal_turns
        .lock()
        .unwrap()
        .insert("agy-goal-task".into(), goal_b_turn);
    let (cancel_a, _cancel_a_rx) = oneshot::channel();
    let (_stopped_a, stop_a) = oneshot::channel();
    let execution_a = handler.start_local_task_execution("agy-goal-task".into(), cancel_a, stop_a);
    let builder_a = ResponsesEventBuilder::new("agy-goal-task", "turn-a", "gemini-4-neon-high");
    let sink_a = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "agy-goal-task".into(),
        execution_a,
        turn_a_request.clone(),
    );
    let completion_a = ScheduledTurnGuard::new(
        handler.clone(),
        "agy-goal-task".into(),
        execution_a,
        None,
        None,
    );
    while receiver.try_recv().is_ok() {}
    handler
        .finish_shell_outcome(
            &sink_a,
            &builder_a,
            ExecutionOutcome::Completed {
                content: "Turn A done".into(),
            },
            Vec::new(),
            &completion_a,
            None,
        )
        .await;
    let goal_b = handler
        .get_task_goal(json!({"taskId": "agy-goal-task"}))
        .await
        .unwrap();
    assert_eq!(goal_b["goal"]["objective"], "Goal B");
    assert_eq!(goal_b["goal"]["status"], "active");
    assert!(
        handler
            .active_goal_turns
            .lock()
            .unwrap()
            .get("agy-goal-task")
            .is_some_and(|turn| turn.request.subtask_id == "turn-b"),
        "stale Goal A completion must not retire Goal B from active_goal_turns"
    );
    while let Ok(event) = receiver.try_recv() {
        assert_ne!(
            event["event"], "runtime.goal.updated",
            "stale Goal A completion must not emit runtime.goal.updated for Goal B"
        );
    }

    let cleared = handler
        .clear_task_goal(json!({"taskId": "agy-goal-task"}))
        .await
        .unwrap();
    assert_eq!(cleared["cleared"], true);

    let opencode_err = handler
        .set_task_goal(json!({"taskId": "opencode-task", "objective": "Nope"}))
        .await
        .unwrap_err();
    assert_eq!(opencode_err.code, "goal_unsupported");
}

#[cfg(unix)]
#[test]
fn antigravity_acp_event_wakeup_activates_blocked_goal_and_defers_on_human_input() {
    use crate::runtime_work::handler::control::connection_events::goal_identity;

    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
    let (events, _receiver) = broadcast::channel(32);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "device", "unused", events, None, None,
    );
    handler.store = RuntimeWorkStore::new(root.path().join("tasks.json"));
    handler.turn_queue_path = Arc::new(root.path().join("queue.sqlite"));

    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "agy-event-task".into(),
        root.path().display().to_string(),
        "Antigravity Event Goal".into(),
        "acp",
    );
    task.runtime_handle = json!({
        "providerInstanceId": antigravity::ANTIGRAVITY_ID,
        "providerRevision": "rev-1",
        "executorSession": {"sessionId": "agy-session-1"},
    });
    handler.store.upsert_task(task.clone());
    let goal = handler
        .set_claude_goal(
            &task,
            &json!({"objective": "Wait for CI", "status": "blocked", "tokenBudget": 500}),
        )
        .unwrap();
    let operation = "event-op-1";
    let record = json!({
        "task_id": "agy-event-task",
        "status": "resuming_goal",
        "subscription_key": "ci-check",
        "operation_id": operation,
        "session": {"engine": "Acp", "id": "agy-session-1"},
        "waiting_goal": goal_identity(&goal),
        "continuation": "Process CI completion",
        "resource_event_keys": ["a".repeat(64)],
        "source": {"name": "CI"},
    });
    handler
        .save_event_subscription_for_test("ci-check", &record)
        .unwrap();

    let mut request = ExecutionRequest {
        task_id: "agy-event-task".into(),
        subtask_id: "turn-event".into(),
        prompt: json!("Process CI completion"),
        ..Default::default()
    };
    request
        .extra
        .insert("client_user_message_id".into(), json!(operation));
    apply_runtime_payload_metadata(
        &mut request,
        &json!({
            "commandId": operation,
            "message": "CI · Process CI completion",
            "resourceEventKeys": record["resource_event_keys"],
        }),
    );

    let prompt_seen = root.path().join("prompt-seen");
    let script = r#"
        IFS= read -r init || exit 1
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}'
        IFS= read -r load || exit 2
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"agy-session-1"}}'
        IFS= read -r prompt || exit 3
        : > "$ACP_TEST_PROMPT_SEEN"
        echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
    "#;
    let make_launch = || {
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            root.path().into(),
        );
        launch.env.insert(
            "ACP_TEST_PROMPT_SEEN".into(),
            prompt_seen.display().to_string(),
        );
        launch
    };

    let binding = (antigravity::ANTIGRAVITY_ID.to_owned(), "rev-1".to_owned());
    let lease = handler.live_acp_sessions.acquire(&binding.0, &binding.1);
    let (cancel, cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let generation = handler.start_local_task_execution("agy-event-task".into(), cancel, stop);
    let builder = ResponsesEventBuilder::new("agy-event-task", "turn-event", "model");
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "agy-event-task".into(),
        generation,
        request.clone(),
    );

    let outcome = handler
        .run_acp_turn(
            "agy-event-task",
            generation,
            &request,
            make_launch(),
            SessionStart::Resume("agy-session-1"),
            "",
            cancel_rx,
            &builder,
            &sink,
            &lease,
            &binding,
            false,
            None,
            None,
            None,
        )
        .await;
    assert!(
        matches!(outcome, ExecutionOutcome::Completed { .. }),
        "{outcome:?}"
    );
    assert!(
        prompt_seen.exists(),
        "ACP prompt should run after Goal activation"
    );

    let active_goal = handler
        .get_task_goal(json!({"taskId": "agy-event-task"}))
        .await
        .unwrap();
    assert_eq!(active_goal["goal"]["status"], "active");
    let saved_state = handler
        .read_event_subscription_for_test("ci-check")
        .unwrap();
    assert_eq!(saved_state["status"], "delivered");
    assert_eq!(saved_state["native_event_phase"], "activated");

    // When a human input is pending, ACP event admission must return AUTOMATIC_INPUT_WAITING_FOR_HUMAN
    // without executing session/prompt so prepare_acp_shell defers the wakeup.
    let _ = std::fs::remove_file(&prompt_seen);
    let task_now = handler.store.get_task("agy-event-task").unwrap();
    let blocked_goal = handler
        .set_claude_goal(&task_now, &json!({"status": "blocked"}))
        .unwrap();
    let defer_op = "event-op-2";
    let defer_record = json!({
        "task_id": "agy-event-task",
        "status": "resuming_goal",
        "subscription_key": "ci-defer",
        "operation_id": defer_op,
        "session": {"engine": "Acp", "id": "agy-session-1"},
        "waiting_goal": goal_identity(&blocked_goal),
        "continuation": "Process deferred event",
        "resource_event_keys": ["b".repeat(64)],
        "source": {"name": "CI"},
    });
    handler
        .save_event_subscription_for_test("ci-defer", &defer_record)
        .unwrap();
    let mut defer_request = ExecutionRequest {
        task_id: "agy-event-task".into(),
        subtask_id: "turn-defer".into(),
        prompt: json!("Process deferred event"),
        ..Default::default()
    };
    defer_request
        .extra
        .insert("client_user_message_id".into(), json!(defer_op));
    apply_runtime_payload_metadata(
        &mut defer_request,
        &json!({
            "commandId": defer_op,
            "message": "CI · Process deferred event",
            "resourceEventKeys": defer_record["resource_event_keys"],
        }),
    );
    handler
        .store
        .update_task_without_snapshot("agy-event-task", |link| {
            link.interaction_status = Some("awaiting_user_reply".into());
        });
    let (cancel2, cancel2_rx) = oneshot::channel();
    let (_stopped2, stop2) = oneshot::channel();
    let gen2 = handler.start_local_task_execution("agy-event-task".into(), cancel2, stop2);
    let builder2 = ResponsesEventBuilder::new("agy-event-task", "turn-defer", "model");
    let sink2 = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "agy-event-task".into(),
        gen2,
        defer_request.clone(),
    );
    let deferred_outcome = handler
        .run_acp_turn(
            "agy-event-task",
            gen2,
            &defer_request,
            make_launch(),
            SessionStart::Resume("agy-session-1"),
            "",
            cancel2_rx,
            &builder2,
            &sink2,
            &lease,
            &binding,
            false,
            None,
            None,
            None,
        )
        .await;
    assert!(
        matches!(
            &deferred_outcome,
            ExecutionOutcome::Failed { message } if message == crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN
        ),
        "expected AUTOMATIC_INPUT_WAITING_FOR_HUMAN, got {deferred_outcome:?}"
    );
    assert!(
        !prompt_seen.exists(),
        "deferred event wakeup must not send session/prompt"
    );
    let deferred_state = handler
        .read_event_subscription_for_test("ci-defer")
        .unwrap();
    assert_eq!(
        deferred_state["status"], "resuming_goal",
        "human-waiting deferral must leave resuming_goal intact for outer defer_automatic_input"
    );

    // When admission fails with a non-deferrable error (e.g. waiting Goal changed after claim),
    // ACP must settle the resuming_goal subscription to needs_attention instead of leaving it stuck.
    handler
        .store
        .update_task_without_snapshot("agy-event-task", |link| {
            link.interaction_status = None;
        });
    let fail_op = "event-op-3";
    let fail_record = json!({
        "task_id": "agy-event-task",
        "status": "resuming_goal",
        "subscription_key": "ci-fail",
        "operation_id": fail_op,
        "session": {"engine": "Acp", "id": "agy-session-1"},
        "waiting_goal": {"objective": "Different goal", "createdAt": 999, "tokenBudget": 500},
        "continuation": "Process stale goal event",
        "resource_event_keys": ["c".repeat(64)],
        "source": {"name": "CI"},
    });
    handler
        .save_event_subscription_for_test("ci-fail", &fail_record)
        .unwrap();
    let mut fail_request = ExecutionRequest {
        task_id: "agy-event-task".into(),
        subtask_id: "turn-fail".into(),
        prompt: json!("Process stale session event"),
        ..Default::default()
    };
    fail_request
        .extra
        .insert("client_user_message_id".into(), json!(fail_op));
    apply_runtime_payload_metadata(
        &mut fail_request,
        &json!({
            "commandId": fail_op,
            "message": "CI · Process stale session event",
            "resourceEventKeys": fail_record["resource_event_keys"],
        }),
    );
    let (cancel3, cancel3_rx) = oneshot::channel();
    let (_stopped3, stop3) = oneshot::channel();
    let gen3 = handler.start_local_task_execution("agy-event-task".into(), cancel3, stop3);
    let builder3 = ResponsesEventBuilder::new("agy-event-task", "turn-fail", "model");
    let sink3 = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "agy-event-task".into(),
        gen3,
        fail_request.clone(),
    );
    let failed_outcome = handler
        .run_acp_turn(
            "agy-event-task",
            gen3,
            &fail_request,
            make_launch(),
            SessionStart::Resume("agy-session-1"),
            "",
            cancel3_rx,
            &builder3,
            &sink3,
            &lease,
            &binding,
            false,
            None,
            None,
            None,
        )
        .await;
    assert!(
        matches!(
            &failed_outcome,
            ExecutionOutcome::Failed { message } if message != crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN
        ),
        "expected hard admission failure, got {failed_outcome:?}"
    );
    assert!(
        !prompt_seen.exists(),
        "failed event admission must not send session/prompt"
    );
    let failed_state = handler
        .read_event_subscription_for_test("ci-fail")
        .unwrap();
    assert_eq!(failed_state["status"], "needs_attention");
    assert_eq!(failed_state["error_code"], "event_admission_failed");
    });
}
