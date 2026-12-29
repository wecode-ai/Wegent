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
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        IFS= read -r new || exit 2
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"fixture"}}'
        IFS= read -r prompt || exit 3
        echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}'
        echo '{"jsonrpc":"2.0","id":"barrier","method":"fs/read_text_file","params":{"sessionId":"fixture","path":"unused"}}'
        IFS= read -r barrier || exit 5
        case "$barrier" in *'"code":-32601'*) ;; *) exit 6 ;; esac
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
    let (events, _receiver) = broadcast::channel(32);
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
    let mut tool_calls = BTreeMap::new();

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
        &mut tool_calls,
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
        &mut tool_calls,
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
        &mut tool_calls,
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
        &mut tool_calls,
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
        &mut tool_calls,
    );

    let blocks = sink.finish_transcript();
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
