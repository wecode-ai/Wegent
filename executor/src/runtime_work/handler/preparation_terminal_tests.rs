use super::super::tests::isolated_runtime_work_handler;
use super::*;

fn assert_preparation_terminal_state(cancelled: bool) {
    let (handler, root) = isolated_runtime_work_handler("preparation-terminal-state");
    handler.store.upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/workspace".into(),
        "Task".into(),
    ));
    handler
        .store
        .update_task("task", crate::runtime_work::lifecycle::begin_native_request);
    if cancelled {
        handler.mark_deferred_worktree_cancelled("task");
    } else {
        let turn = SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: "task".into(),
            runtime: "codex".into(),
            request: ExecutionRequest {
                task_id: "task".into(),
                subtask_id: "prepare".into(),
                ..Default::default()
            },
            send_payload: None,
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: None,
            initial_thread_goal: None,
        };
        handler.mark_deferred_worktree_failed(
            &turn,
            &AppIpcError::new("preparation_failed", "Setup failed"),
        );
    }
    let task = handler.store.get_task("task").unwrap();
    let state = task.execution_state.as_ref().unwrap();
    let outcome = if cancelled { "cancelled" } else { "failed" };
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
    );
    assert_eq!(state.execution_outcome.as_deref(), Some(outcome));
    let wire = crate::runtime_work::response::local_task_json(task);
    assert_eq!(wire["running"], false);
    assert_eq!(wire["status"], outcome);
    if !cancelled {
        assert_eq!(wire["runtimeHandle"]["lastErrorCode"], "preparation_failed");
        assert_eq!(
            wire["runtimeHandle"]["startupFailure"]["failedAt"],
            wire["completedAt"],
        );
    }
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn failed_preparation_settles_committed_native_admission() {
    assert_preparation_terminal_state(false);

    let mut task = RuntimeTaskLink::new_pending("task".into(), "/workspace".into(), "Task".into());
    crate::runtime_work::lifecycle::begin_native_request(&mut task);
    let failed_at = 1_700_000_000_000_i64;
    apply_local_task_failure_at(
        &mut task,
        &AppIpcError::new("preparation_failed", "Setup failed"),
        failed_at,
    );

    let state = task.execution_state.as_ref().unwrap();
    assert_eq!(state.updated_at, failed_at);
    assert_eq!(state.completed_at, Some(failed_at));
    assert_eq!(task.updated_at, failed_at);
    assert_eq!(task.completed_at, Some(failed_at));
    let wire = crate::runtime_work::response::local_task_json(task);
    assert_eq!(wire["completedAt"], failed_at);
    assert_eq!(
        wire["runtimeHandle"]["startupFailure"]["failedAt"],
        failed_at
    );
}

#[tokio::test]
async fn cancelled_preparation_settles_committed_native_admission() {
    assert_preparation_terminal_state(true);
}

#[tokio::test]
async fn shell_preparation_failure_does_not_consume_an_undelivered_role_result() {
    let (handler, root) = isolated_runtime_work_handler("preparation-role-result-failure");
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/workspace".into(), "Task".into());
    let command = "stand-in-role-result:child";
    task.runtime_handle = json!({
        "origin": {"type": "stand_in_task", "roleDelegation": {"root": "root"}},
        "executionRequest": {"runtime_command_id": command, "standInRoleResultRoot": "root"},
    });
    handler.store.upsert_task(task);
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("runtime_command_id".into(), json!(command));

    handler.fail_session_shell_preparation(
        SpawnTurnRequest::new("task".into(), "codex".into(), request),
        AppIpcError::new("preparation_failed", "Setup failed"),
    );

    let saved = handler.store.get_task("task").unwrap();
    assert_eq!(saved.status, "failed");
    assert!(saved.runtime_handle["standInRoleConsumedResults"].is_null());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn control_launch_uses_the_connection_that_authorized_the_queued_turn() {
    let (handler, _) = isolated_runtime_work_handler("prepared-control-connection");
    let original = ConnectionConfig {
        backend_url: "https://original.example".into(),
        authenticated_user_id: Some(7),
        auth_token: "original-auth".into(),
        runtime_auth_token: "original-runtime".into(),
        ..Default::default()
    };
    *handler.backend_connection.lock().unwrap() = Some(original.clone());
    let scope = ControlAccountScope::from_connection(&original).unwrap();
    let mut request = ExecutionRequest {
        backend_url: Some("https://replacement.example".into()),
        auth_token: Some("replacement-auth".into()),
        runtime_auth_token: Some("replacement-runtime".into()),
        skill_identity_token: Some("replacement-skill".into()),
        ..Default::default()
    };
    request.extra.insert(
        USE_SAVED_STAND_IN_PERMISSIONS.into(),
        StandInPermissionSource::ControlSavedTask(scope)
            .queued_value()
            .unwrap(),
    );
    assert_eq!(
        handler
            .validate_saved_task_grant_account("task", &request)
            .unwrap_err()
            .code,
        CONTROL_ACCOUNT_PENDING,
    );
    let original_key = super::super::runtime_owner::connection_owner_key(&original);
    *handler.verified_connection_owner.lock().unwrap() = Some((original_key, None));
    assert_eq!(
        handler
            .validate_saved_task_grant_account("task", &request)
            .unwrap_err()
            .code,
        "permission_denied",
    );
    *handler.verified_connection_owner.lock().unwrap() = Some((original_key, Some(7)));
    let pinned = handler
        .validate_saved_task_grant_account("task", &request)
        .unwrap();
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .auth_token = "rotated-auth".into();
    assert_eq!(
        handler
            .validate_saved_task_grant_account("task", &request)
            .unwrap_err()
            .code,
        CONTROL_ACCOUNT_PENDING,
    );
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: "https://replacement.example".into(),
        authenticated_user_id: Some(7),
        auth_token: "replacement-auth".into(),
        runtime_auth_token: "replacement-runtime".into(),
        ..Default::default()
    });

    RuntimeWorkRpcHandler::apply_backend_connection_with_snapshot(&mut request, pinned, true);

    assert_eq!(
        request.backend_url.as_deref(),
        Some("https://original.example")
    );
    assert_eq!(
        request.runtime_auth_token.as_deref(),
        Some("original-runtime")
    );
    assert_eq!(request.auth_token.as_deref(), Some("original-auth"));
    assert!(request.skill_identity_token.is_none());
}

#[tokio::test]
async fn preparation_failure_survives_refresh_and_replaces_a_previous_success() {
    let (mut handler, root) = isolated_runtime_work_handler("preparation-failure-refresh");
    handler.store.upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/workspace".into(),
        "Task".into(),
    ));
    let request = ExecutionRequest {
        task_id: "task".into(),
        subtask_id: "prepare".into(),
        ..Default::default()
    };
    handler.store.update_task("task", |link| {
        link.runtime_handle["startupFailure"] = json!({"detail":"keep"});
        link.status = "failed".into();
    });
    let error = "Agent Skills directory contains unmanaged entries";
    handler.persist_failed_assistant_message("task", &request, error);
    handler.store = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
    let mut response = handler.transcript(json!({"taskId":"task"})).await.unwrap();
    assert_eq!(response["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        response["turns"][0]["errorType"],
        "skills_unmanaged_entries"
    );
    assert_eq!(
        response["turns"][0]["errorInfo"]["retry_policy"],
        "after_change"
    );
    let restored = handler.store.get_task("task").unwrap();
    assert!(restored.runtime_handle["messages"].is_null());
    assert_eq!(restored.runtime_handle["startupFailure"]["detail"], "keep");
    append_preparation_failure(&mut response, &restored);
    assert_eq!(response["messages"].as_array().unwrap().len(), 1);
    let context = handler
        .transcript(json!({"taskId":"task","conversationContextOnly":true}))
        .await
        .unwrap();
    assert!(context["messages"].as_array().unwrap().is_empty());

    handler
        .store
        .update_task("task", |link| link.thread_id = Some("thread".into()));
    for method in ["turn/started", "turn/completed"] {
        handler.apply_native_lifecycle(
            "task",
            &request,
            &json!({"method":method,"params":{"threadId":"thread",
                "turn":{"id":"native-success","status":"completed"}}})
            .into(),
        );
        assert!(handler.store.get_task("task").unwrap().runtime_handle["startupFailure"].is_null());
    }
    let retry = ExecutionRequest {
        subtask_id: "prepare-again".into(),
        ..request
    };
    handler
        .store
        .update_task("task", |link| link.status = "failed".into());
    handler.persist_failed_assistant_message("task", &retry, error);
    let restored = RuntimeWorkStore::new(handler.store.index_path().to_path_buf())
        .get_task("task")
        .unwrap();
    assert_eq!(restored.runtime_handle["lastTurnId"], "native-success");
    assert_eq!(
        restored.runtime_handle["startupFailure"]["subtaskId"],
        "prepare-again"
    );
    let history = json!({"id":"native-success","status":"done",
        "items":[{"id":"native-answer","type":"assistant_text","content":"Actual history"}]});
    let mut response =
        json!({"threadId":"thread","messages":[],"turns":[history.clone()],"hasMoreAfter":false});
    append_preparation_failure(&mut response, &restored);
    assert_eq!(response["turns"][0], history);
    assert_eq!(response["turns"][1]["id"], "prepare-again");
    assert_eq!(response["turns"][1]["errorInfo"]["stage"], "prepare");
    let mut older_page = json!({"threadId":"thread","messages":[],"turns":[],"hasMoreAfter":true});
    append_preparation_failure(&mut older_page, &restored);
    assert!(older_page["messages"].as_array().unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn non_codex_preparation_failure_surfaces_in_transcript_and_clears_on_next_launch() {
    let (handler, root) = isolated_runtime_work_handler("non-codex-preparation-failure");
    for runtime in ["acp", "claude_code"] {
        let task_id = format!("task-{runtime}");
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task_id.clone(),
            "/workspace".into(),
            "Task".into(),
            runtime,
        );
        link.runtime_handle["messages"] = json!([{
            "id": format!("{task_id}:user:turn-1"),
            "role": "user",
            "content": "Check this issue",
            "status": "done",
            "turnId": "turn-1",
            "createdAt": 1_700_000_000_000_i64,
        }]);
        handler.store.upsert_task(link);
        let request = ExecutionRequest {
            task_id: task_id.clone(),
            subtask_id: "turn-1".into(),
            ..Default::default()
        };
        handler.fail_session_shell_preparation(
            SpawnTurnRequest::new(task_id.clone(), runtime.into(), request),
            AppIpcError::new(
                "unsupported_execution_policy",
                "This ACP agent cannot enforce the selected workspace restrictions",
            ),
        );

        let response = handler
            .transcript(json!({"taskId": task_id}))
            .await
            .unwrap();
        let messages = response["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2, "{runtime}");
        assert_eq!(messages[1]["role"], "assistant", "{runtime}");
        assert_eq!(messages[1]["status"], "failed", "{runtime}");
        assert_eq!(
            messages[1]["error"],
            "This ACP agent cannot enforce the selected workspace restrictions",
            "{runtime}"
        );
        let turns = response["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1, "{runtime}");
        assert_eq!(turns[0]["id"], "turn-1", "{runtime}");
        assert_eq!(turns[0]["status"], "failed", "{runtime}");
        assert_eq!(
            turns[0]["error"], "This ACP agent cannot enforce the selected workspace restrictions",
            "{runtime}"
        );
        assert_eq!(turns[0]["items"][0]["type"], "user_message", "{runtime}");
        assert_eq!(turns[0]["messageIndex"], 0, "{runtime}");

        let context = handler
            .transcript(json!({"taskId": task_id, "conversationContextOnly": true}))
            .await
            .unwrap();
        assert_eq!(
            context["messages"].as_array().unwrap().len(),
            1,
            "{runtime}"
        );

        let (cancel_tx, _cancel_rx) = oneshot::channel();
        let (_stop_tx, stop_rx) = oneshot::channel();
        let execution_id = handler.start_local_task_execution(task_id.clone(), cancel_tx, stop_rx);
        let launched = handler.store.get_task(&task_id).unwrap();
        assert!(
            launched.runtime_handle["startupFailure"].is_null(),
            "{runtime}"
        );
        assert!(handler.finish_local_task_execution(&task_id, execution_id));
    }
    fs::remove_dir_all(root).unwrap();
}
