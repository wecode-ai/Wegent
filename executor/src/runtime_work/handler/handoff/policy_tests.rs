// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn handoff_preserves_restricted_permission_mode_and_rejects_unknown_profiles() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let (event_tx, _) = broadcast::channel(16);
    let mut handler =
        RuntimeWorkRpcHandler::with_event_sender("device-test", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::open_device(index_path.clone(), &db_path, true);
    let task = RuntimeTaskLink {
        local_task_id: "task-perm-guard".to_owned(),
        runtime: "claude_code".to_owned(),
        workspace_path: workspace.to_string_lossy().to_string(),
        status: "done".to_owned(),
        runtime_handle: json!({
            "runtime": "claude_code",
            "executorSession": {"sessionId": "claude-sess-perm"}
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task);

    // 1. Unknown permissionMode/permissionProfile must fail closed with `bad_request`
    //    across both `modelSelection.options` and native-fallback `modelOptions`.
    let bad_payload = json!({
        "taskId": "task-perm-guard",
        "handoffTarget": {
            "runtime": "codex",
            "modelSelection": {
                "modelName": "gpt-5.4",
                "options": { "permissionMode": "root-unrestricted" }
            }
        }
    });
    assert_eq!(
        parse_handoff_target(&bad_payload).unwrap_err().code,
        "bad_request"
    );
    let bad_native_fallback_payload = json!({
        "taskId": "task-perm-guard",
        "handoffTarget": {
            "runtime": "claude_code",
            "modelSelection": null,
            "modelOptions": { "permissionMode": "root-unrestricted" }
        }
    });
    assert_eq!(
        parse_handoff_target(&bad_native_fallback_payload)
            .unwrap_err()
            .code,
        "bad_request"
    );

    // 2. User selecting `read-only` via `modelSelection.options.permissionMode` (even
    //    without top-level `permissionProfile`) must preserve `:read-only` on BOTH the
    //    live ExecutionRequest and persisted task metadata (never widened to full-access).
    let mut payload = json!({
        "taskId": "task-perm-guard",
        "message": "Audit the repo strictly read-only",
        "clientUserMessageId": "msg-perm-1",
        "handoffTarget": {
            "runtime": "codex",
            "modelSelection": {
                "modelName": "gpt-5.4",
                "options": { "permissionMode": "read-only" }
            }
        }
    });
    let target = parse_handoff_target(&payload).unwrap().unwrap();
    assert_eq!(
        target.permission_profile.as_ref().and_then(Value::as_str),
        Some(CODEX_READ_ONLY_PERMISSION_PROFILE)
    );
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "runtimePermissionProfile".to_owned(),
        json!(CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE),
    );
    let existing_link = handler.store.get_task("task-perm-guard").unwrap();
    let _outcome = handler
        .prepare_and_commit_handoff(
            "task-perm-guard",
            &existing_link,
            &target,
            &mut payload,
            &mut request,
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        request
            .extra
            .get("runtime_permission_profile")
            .and_then(Value::as_str),
        Some(CODEX_READ_ONLY_PERMISSION_PROFILE)
    );
    assert!(request.extra.get("runtimePermissionProfile").is_none());
    let persisted = handler.store.get_task("task-perm-guard").unwrap();
    assert_eq!(
        persisted.runtime_handle["runtimePermissionProfile"].as_str(),
        Some(CODEX_READ_ONLY_PERMISSION_PROFILE)
    );
    let hop1_turn_id = request.subtask_id.clone();
    assert!(!hop1_turn_id.is_empty());

    // 3. Retrying a failed `:read-only` segment must enforce `:read-only` even if a
    //    client supplies a wider `:danger-full-access` profile on the retry request.
    let active_seg = handler
        .store
        .active_handoff_segment("task-perm-guard")
        .unwrap()
        .unwrap();
    let retry_ctx = crate::runtime_work::handler::handoff::retry::HandoffRetryContext {
        segment_id: active_seg.segment_id.clone(),
        runtime: active_seg.runtime.clone(),
        launch_token: "boot:retry-perm".to_owned(),
        first_turn_id: "turn-retry-perm".to_owned(),
        context_block: "ctx".to_owned(),
        provider_instance_id: None,
        provider_revision: None,
        permission_profile: active_seg
            .handoff_meta
            .as_ref()
            .and_then(|m| m.get("permissionProfile"))
            .cloned(),
        model_selection: active_seg
            .handoff_meta
            .as_ref()
            .and_then(|m| m.get("modelSelection"))
            .cloned(),
        model_options: active_seg
            .handoff_meta
            .as_ref()
            .and_then(|m| m.get("modelOptions"))
            .and_then(Value::as_object)
            .cloned(),
    };
    let mut retry_req = ExecutionRequest::default();
    retry_req.extra.insert(
        "runtime_permission_profile".to_owned(),
        json!(CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE),
    );
    retry_req
        .extra
        .insert("runtime_command_approval".to_owned(), json!("auto"));
    retry_req
        .extra
        .insert("collaborationMode".to_owned(), json!("plan"));
    retry_req
        .extra
        .insert("modelSelection".to_owned(), json!({"name": "spoofed"}));
    let mut retry_payload = json!({});
    crate::runtime_work::handler::handoff::retry::apply_handoff_retry_to_request(
        &retry_ctx,
        &mut retry_payload,
        &mut retry_req,
    );
    assert_eq!(
        retry_req
            .extra
            .get("runtime_permission_profile")
            .and_then(Value::as_str),
        Some(CODEX_READ_ONLY_PERMISSION_PROFILE)
    );
    assert!(retry_req.extra.get("runtime_command_approval").is_none());
    assert!(retry_req.extra.get("collaborationMode").is_none());
    assert_eq!(
        retry_req
            .extra
            .get("modelSelection")
            .and_then(|v| v.get("modelName"))
            .and_then(Value::as_str),
        Some("gpt-5.4")
    );
    assert!(retry_req
        .extra
        .get("modelSelection")
        .and_then(|v| v.get("name"))
        .is_none());

    // 4. Switching a `:read-only` task to Claude Code without explicit full-access MUST
    //    fail closed with `unsupported_execution_policy`; explicit full-access succeeds.
    handler
        .store
        .finish_handoff_segment_first_turn(
            "task-perm-guard",
            &active_seg.segment_id,
            HandoffExecutionState::Completed,
            Some("codex-thread-perm"),
        )
        .unwrap();
    let link_for_hop2 = handler.store.get_task("task-perm-guard").unwrap();
    let mut restricted_claude_payload = json!({
        "taskId": "task-perm-guard",
        "message": "Switch back to Claude without lifting read-only",
        "clientUserMessageId": "msg-perm-2-blocked",
        "handoffTarget": {
            "expectedSegmentId": active_seg.segment_id,
            "runtime": "claude_code"
        }
    });
    let restricted_claude_target = parse_handoff_target(&restricted_claude_payload)
        .unwrap()
        .unwrap();
    let mut blocked_req = ExecutionRequest::default();
    let blocked_err = handler
        .prepare_and_commit_handoff(
            "task-perm-guard",
            &link_for_hop2,
            &restricted_claude_target,
            &mut restricted_claude_payload,
            &mut blocked_req,
            false,
        )
        .await
        .expect_err("Claude Code handoff must reject inherited :read-only permission profile");
    assert_eq!(blocked_err.code, "unsupported_execution_policy");

    let mut payload2 = json!({
        "taskId": "task-perm-guard",
        "message": "Switch back to Claude",
        "clientUserMessageId": "msg-perm-2",
        "handoffTarget": {
            "expectedSegmentId": active_seg.segment_id,
            "runtime": "claude_code",
            "permissionProfile": CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE
        }
    });
    let target2 = parse_handoff_target(&payload2).unwrap().unwrap();
    let mut req2 = ExecutionRequest {
        subtask_id: hop1_turn_id.clone(),
        ..ExecutionRequest::default()
    };
    req2.extra
        .insert("runtime_executable_path".into(), json!("custom-claude"));
    req2.extra
        .insert("claude_permission_mode".into(), json!("plan"));
    handler
        .prepare_and_commit_handoff(
            "task-perm-guard",
            &link_for_hop2,
            &target2,
            &mut payload2,
            &mut req2,
            false,
        )
        .await
        .unwrap();
    handler.store.update_task("task-perm-guard", |task| {
        task.title = "Updated after handoff".to_owned();
    });
    let reopened = RuntimeWorkStore::open_device(index_path, &db_path, true);
    let restored = reopened.get_task("task-perm-guard").unwrap();
    assert_eq!(restored.title, "Updated after handoff");
    assert_eq!(
        restored.runtime_handle["runtimePermissionProfile"],
        CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE
    );
    assert_eq!(
        restored.runtime_handle["runtimeExecutablePath"],
        "custom-claude"
    );
    assert_eq!(restored.runtime_handle["claudePermissionMode"], "plan");
    assert_ne!(
        req2.subtask_id, hop1_turn_id,
        "multi-hop handoff must never reuse a prior segment's subtask_id"
    );
}

#[test]
fn restricted_task_guard_blocks_protected_acp_external_work_and_child_tasks() {
    let mut base = RuntimeTaskLink::default();
    base.local_task_id = "task-ordinary".to_owned();
    base.runtime = "acp".to_owned();
    assert!(is_handoff_restricted_task(&base).is_none());

    for handle in [
        json!({"protectedAcpCloudModel": {"name": "team-model"}}),
        json!({"protectedAcpSession": "sess-1"}),
        json!({"origin": {"type": "dingtalk_work"}}),
        json!({"origin": {"type": "connection_work"}}),
        json!({"origin": {"type": "project_automation"}}),
        json!({"origin": {"type": "project_coordinator"}}),
        json!({"origin": {"type": "project_chat"}}),
    ] {
        let mut restricted = base.clone();
        restricted.runtime_handle = handle;
        assert!(is_handoff_restricted_task(&restricted).is_some());
    }
    let mut ephemeral = base.clone();
    ephemeral.ephemeral = true;
    assert!(is_handoff_restricted_task(&ephemeral).is_some());
    let mut child = base;
    child.parent = Some(json!({"taskId": "parent-1"}));
    assert!(is_handoff_restricted_task(&child).is_some());
}
