// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn continuation_identity_rejects_archived_and_deleted_tasks() {
    let (handler, root) = isolated_runtime_work_handler("identity-ineligible");
    for (task, thread, archived, deleted) in [
        ("archived", "archived-thread", true, None),
        (
            "deleted-local",
            "local-thread",
            false,
            Some("deleted-local"),
        ),
        (
            "deleted-thread",
            "deleted-thread-id",
            false,
            Some("deleted-thread-id"),
        ),
    ] {
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: task.into(),
            thread_id: Some(thread.into()),
            status: if archived { "archived" } else { "completed" }.into(),
            ..RuntimeTaskLink::default()
        });
        if let Some(id) = deleted {
            handler
                .store
                .mark_deleted_archived_task_ids(vec![id.to_owned()])
                .unwrap();
        }
        let error = handler
            .dispatch(
                "runtime.tasks.transcript",
                json!({"taskId": task, "identityOnly": true}),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "not_found", "{task}");
    }
    assert!(!root.join("requests.jsonl").exists());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn continuation_identity_uses_metadata_while_history_workers_are_saturated() {
    for runtime in ["codex", "claude_code"] {
        let (handler, root) = isolated_runtime_work_handler(&format!("identity-{runtime}"));
        let origin = json!({"type":"project_task","cloudProjectId":"project","loopItemId":"issue"});
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "task-1".into(),
            runtime: runtime.into(),
            workspace_path: "/original/workspace".into(),
            runtime_handle: json!({
                "origin": origin,
                "executionRequest": {"system_prompt":"private profile"},
                "messages": [{"content":"private transcript"}]
            }),
            ..RuntimeTaskLink::default()
        });
        let workers = handler.transcript_test_workers.as_ref().unwrap().clone();
        let slots = (
            workers.clone().try_acquire_owned().unwrap(),
            workers.clone().try_acquire_owned().unwrap(),
        );

        let result = handler
            .dispatch(
                "runtime.tasks.transcript",
                json!({
                    "taskId":"task-1","identityOnly":true,"transcriptProtocolVersion":2,
                    "workspacePath":"/forged","threadId":"forged",
                    "runtimeHandle":{"origin":{"cloudProjectId":"forged"}}
                }),
            )
            .await
            .unwrap();

        assert_eq!(result["taskId"], "task-1");
        assert_eq!(result["workspacePath"], "/original/workspace");
        assert_eq!(result["runtime"], runtime);
        assert_eq!(result["origin"], origin);
        assert_eq!(result["turns"], json!([]));
        assert_eq!(result["messages"], json!([]));
        assert!(!result.to_string().contains("private"));
        assert!(!root.join("requests.jsonl").exists());
        assert_eq!(workers.available_permits(), 0);
        assert_eq!(
            handler
                .dispatch(
                    "runtime.tasks.transcript",
                    json!({
                        "taskId":"pending-task","transcriptProtocolVersion":2
                    })
                )
                .await
                .unwrap_err()
                .code,
            "runtime_read_busy"
        );
        assert_eq!(
            handler
                .dispatch(
                    "runtime.tasks.transcript",
                    json!({
                        "taskId":"missing","identityOnly":true
                    })
                )
                .await
                .unwrap_err()
                .code,
            "not_found"
        );
        drop(slots);
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn task_lookup_reports_missing_and_archived_without_device_offline_error() {
    let (handler, root) = isolated_runtime_work_handler("api-missing-task");
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "archived".into(),
        status: "archived".into(),
        ..RuntimeTaskLink::default()
    });
    for task_id in ["missing", "archived"] {
        let result = handler
            .dispatch("runtime.tasks.get", json!({"taskId": task_id}))
            .await
            .unwrap();
        assert_eq!(result["success"], false);
        assert_eq!(
            result["code"],
            if task_id == "archived" {
                "task_archived"
            } else {
                "task_not_found"
            }
        );
    }
    assert!(handler
        .dispatch("runtime.tasks.get", json!({}))
        .await
        .is_err());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn task_lookup_projects_only_the_current_owned_claude_edit() {
    let (handler, root) = isolated_runtime_work_handler("lookup-claude-edit");
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        root.to_string_lossy().into_owned(),
        "Review".into(),
        "claude_code",
    );
    link.runtime_handle["executorSession"] = json!({
        "agent":"ClaudeCode", "sessionId":"private-session", "runtimeTaskId":"task",
        "journalProject":"private-project",
        "lastUserInput":{"turnId":"current","userId":"private-user","journalEnd":123}
    });
    handler.upsert_local_task(link);
    let lookup = || handler.dispatch("runtime.tasks.get", json!({"taskId":"task"}));
    let current = lookup().await.unwrap();
    assert_eq!(
        current["task"]["runtimeHandle"]["executorSession"],
        json!({"runtimeTaskId":"task","lastUserInput":{"turnId":"current"}})
    );
    assert!(!current.to_string().contains("private-"));
    let notification = handler
        .dispatch(
            "runtime.tasks.get",
            json!({"taskId":"task","includeTaskPermissions":false}),
        )
        .await
        .unwrap();
    assert!(notification["task"]["runtimeHandle"]
        .get("executorSession")
        .is_none());

    for (owner, input) in [
        ("other", json!({"turnId":"unrelated"})),
        ("task", Value::Null),
    ] {
        handler
            .store
            .update_task("task", |link| {
                let session = &mut link.runtime_handle["executorSession"];
                session["runtimeTaskId"] = json!(owner);
                session["lastUserInput"] = input.clone();
            })
            .unwrap();
        let cleared = lookup().await.unwrap();
        assert_eq!(
            cleared["task"]["runtimeHandle"].get("executorSession"),
            Some(&Value::Null)
        );
    }
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn task_model_selection_survives_cold_lookup_and_transcript_read() {
    let (mut handler, root) = isolated_runtime_work_handler("api-cold-model-lookup");
    for model in ["model-a", "model-b"] {
        let mut link =
            RuntimeTaskLink::new_pending(model.into(), "/projects/shared".into(), model.into());
        link.runtime_handle = json!({
            "modelSelection": {"modelName": model, "modelType": "public"}
        });
        handler.upsert_local_task(link);
    }
    handler.store = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());

    for model in ["model-a", "model-b"] {
        let payload = json!({
            "taskId": model,
            "modelSelection": {"modelName": "unrelated-default", "modelType": "public"}
        });
        let response = handler
            .dispatch("runtime.tasks.get", payload.clone())
            .await
            .unwrap();
        assert_eq!(
            response["task"]["runtimeHandle"]["modelSelection"]["modelName"],
            model
        );
        let transcript = handler
            .dispatch("runtime.tasks.transcript", payload)
            .await
            .unwrap();
        assert_eq!(transcript["success"], true);
        let saved = handler.store.get_task_summary(model).unwrap();
        assert_eq!(saved.runtime_handle["modelSelection"]["modelName"], model);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn task_lookup_uses_same_live_execution_state_as_desktop() {
    let (handler, root) = isolated_runtime_work_handler("api-running-task");
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "task-1".into(),
        ..RuntimeTaskLink::default()
    });
    let execution_id = start_test_execution(&handler, "task-1");
    let result = handler.get_task(&json!({"taskId": "task-1"})).unwrap();
    assert_eq!(result["deviceId"], handler.device_id.as_str());
    assert_eq!(result["task"]["running"], true);
    handler.finish_local_task_execution("task-1", execution_id);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn task_lookup_preserves_sidebar_pin_during_and_after_execution() {
    // Sidebar state and its operation log use process-wide home directories.
    const CHILD: &str = "WEGENT_TEST_TASK_LOOKUP_PIN_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture_home = tempfile::tempdir().unwrap();
        let test_module = module_path!().split_once("::").unwrap().1;
        let test_name =
            format!("{test_module}::task_lookup_preserves_sidebar_pin_during_and_after_execution");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test_name])
            .env(CHILD, "1")
            .env("CODEX_HOME", fixture_home.path().join("codex"))
            .env("WEGENT_WORKBENCH_HOME", fixture_home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    let (handler, root) = isolated_runtime_work_handler("api-pinned-task");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".into(),
        root.to_string_lossy().into_owned(),
        "Pinned task".into(),
    );
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);

    for thread_id in ["first-thread", "thread-1"] {
        let result = handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({ "threadId": thread_id, "pinned": true }),
            )
            .await
            .unwrap();
        assert_eq!(result["accepted"], true);
    }
    let catalog = handler
        .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
        .await
        .unwrap();
    let listed = catalog["workspaces"][0]["tasks"][0].clone();
    assert_eq!(listed["taskId"], "task-1");
    assert_eq!(listed["pinned"], true);
    assert_eq!(listed["pinnedOrder"], 1);

    let execution_id = start_test_execution(&handler, "task-1");
    let address = json!({ "taskId": "task-1" });
    for running in [true, false] {
        let task = handler
            .dispatch("runtime.tasks.get", address.clone())
            .await
            .unwrap()["task"]
            .clone();
        assert_eq!(task["running"], running);
        assert_eq!(task["pinned"], listed["pinned"], "running={running}");
        assert_eq!(
            task["pinnedOrder"], listed["pinnedOrder"],
            "running={running}"
        );
        if running {
            finish_test_native_turn(&handler, "task-1", "thread-1");
            assert!(handler.finish_local_task_execution("task-1", execution_id));
        }
    }

    let result = handler
        .dispatch(
            "runtime.sidebar.tasks.pin",
            json!({ "threadId": "thread-1", "pinned": false }),
        )
        .await
        .unwrap();
    assert_eq!(result["accepted"], true);
    let task = handler
        .dispatch("runtime.tasks.get", address)
        .await
        .unwrap()["task"]
        .clone();
    assert_eq!(task["pinned"], false);
    assert!(task.get("pinnedOrder").is_none());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn non_codex_tasks_support_sidebar_pinning_and_manual_reordering() {
    // Sidebar state uses process-wide home directories, so run in an isolated child process.
    const CHILD: &str = "WEGENT_TEST_NON_CODEX_SIDEBAR_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture_home = tempfile::tempdir().unwrap();
        let test_module = module_path!().split_once("::").unwrap().1;
        let test_name =
            format!("{test_module}::non_codex_tasks_support_sidebar_pinning_and_manual_reordering");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test_name])
            .env(CHILD, "1")
            .env("CODEX_HOME", fixture_home.path().join("codex"))
            .env("WEGENT_CODEX_HOME", fixture_home.path().join("codex"))
            .env("WEGENT_EXECUTOR_HOME", fixture_home.path().join("executor"))
            .env("WEGENT_WORKBENCH_HOME", fixture_home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    let (handler, root) = isolated_runtime_work_handler("non-codex-sidebar-pin-reorder");
    fs::create_dir_all(&root).unwrap();
    let project_path = normalize_workspace_path(&root.to_string_lossy());
    let chat_path = normalize_workspace_path(
        &root
            .join("Documents")
            .join("Codex")
            .join("2026-12-30")
            .join("chat-task")
            .to_string_lossy(),
    );
    let project = handler
        .upsert_local_project(json!({
            "projectKey": "mixed-project",
            "name": "Mixed Project",
            "roots": [project_path]
        }))
        .await
        .unwrap();
    let project_key = project["projectKey"].as_str().unwrap().to_owned();

    let mut codex_link = RuntimeTaskLink::new_pending(
        "codex-local".into(),
        project_path.clone(),
        "Codex task".into(),
    );
    codex_link.thread_id = Some("codex-thread".into());
    codex_link.runtime_project_key = Some(project_key.clone());
    codex_link.updated_at = 300;
    codex_link.recency_at = 300;

    let mut acp_link = RuntimeTaskLink::new_pending_with_runtime(
        "acp-task".into(),
        project_path.clone(),
        "Antigravity task".into(),
        "acp",
    );
    acp_link.runtime_project_key = Some(project_key.clone());
    acp_link.updated_at = 200;
    acp_link.recency_at = 200;

    let mut claude_link = RuntimeTaskLink::new_pending_with_runtime(
        "claude-task".into(),
        project_path.clone(),
        "Claude task".into(),
        "claude_code",
    );
    claude_link.runtime_project_key = Some(project_key.clone());
    claude_link.updated_at = 100;
    claude_link.recency_at = 100;

    let mut acp_chat_older = RuntimeTaskLink::new_pending_with_runtime(
        "acp-chat-older".into(),
        chat_path.clone(),
        "Older ACP chat".into(),
        "acp",
    );
    acp_chat_older.updated_at = 100;
    acp_chat_older.recency_at = 100;

    let mut acp_chat_newer = RuntimeTaskLink::new_pending_with_runtime(
        "acp-chat-newer".into(),
        chat_path,
        "Newer ACP chat".into(),
        "acp",
    );
    acp_chat_newer.updated_at = 200;
    acp_chat_newer.recency_at = 200;

    for link in [
        codex_link,
        acp_link,
        claude_link,
        acp_chat_older,
        acp_chat_newer,
    ] {
        handler.upsert_local_task(link);
    }

    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({ "threadId": "codex-thread", "pinned": true }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({
                    "threadId": "acp-task",
                    "pinned": true,
                    "beforeThreadId": "codex-thread"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.reorder",
                json!({
                    "projectKey": project_key,
                    "threadId": "claude-task",
                    "beforeThreadId": "acp-task"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.reorder",
                json!({
                    "projectKey": project_key,
                    "threadId": "acp-task",
                    "beforeThreadId": "codex-thread"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.reorder",
                json!({
                    "projectKey": "chats",
                    "threadId": "acp-chat-older",
                    "beforeThreadId": "acp-chat-newer"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );

    let catalog = handler
        .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
        .await
        .unwrap();
    let workspaces = catalog["workspaces"].as_array().unwrap();
    let project_workspace = workspaces
        .iter()
        .find(|workspace| workspace["workspaceKind"] == "workspace")
        .unwrap();
    let project_tasks = project_workspace["tasks"].as_array().unwrap();
    assert_eq!(
        project_tasks
            .iter()
            .map(|task| task["taskId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["claude-task", "acp-task", "codex-local"]
    );
    assert_eq!(
        project_tasks
            .iter()
            .map(|task| task["sidebarOrder"].as_u64())
            .collect::<Vec<_>>(),
        vec![Some(0), Some(1), Some(2)]
    );
    assert_eq!(project_tasks[1]["pinned"], true);
    assert_eq!(project_tasks[1]["pinnedOrder"], 0);
    assert_eq!(project_tasks[2]["pinned"], true);
    assert_eq!(project_tasks[2]["pinnedOrder"], 1);

    let chat_workspace = workspaces
        .iter()
        .find(|workspace| workspace["workspaceKind"] == "chat")
        .unwrap();
    let chat_tasks = chat_workspace["tasks"].as_array().unwrap();
    assert_eq!(
        chat_tasks
            .iter()
            .map(|task| task["taskId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["acp-chat-older", "acp-chat-newer"]
    );
    assert_eq!(
        chat_tasks
            .iter()
            .map(|task| task["sidebarOrder"].as_u64())
            .collect::<Vec<_>>(),
        vec![Some(0), Some(1)]
    );

    let execution_id = start_test_execution(&handler, "acp-task");
    let running_task = handler
        .dispatch("runtime.tasks.get", json!({ "taskId": "acp-task" }))
        .await
        .unwrap()["task"]
        .clone();
    assert_eq!(running_task["running"], true);
    assert_eq!(running_task["pinned"], true);
    assert_eq!(running_task["pinnedOrder"], 0);
    assert!(handler.finish_local_task_execution("acp-task", execution_id));

    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({ "threadId": "acp-task", "pinned": false }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    let unpinned_task = handler
        .dispatch("runtime.tasks.get", json!({ "taskId": "acp-task" }))
        .await
        .unwrap()["task"]
        .clone();
    assert_eq!(unpinned_task["pinned"], false);
    assert!(unpinned_task.get("pinnedOrder").is_none());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn handoff_preserves_sidebar_pin_and_manual_order_across_runtime_switches() {
    // Sidebar state uses process-wide home directories, so run in an isolated child process.
    const CHILD: &str = "WEGENT_TEST_HANDOFF_SIDEBAR_MIGRATION_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture_home = tempfile::tempdir().unwrap();
        let test_module = module_path!().split_once("::").unwrap().1;
        let test_name = format!(
            "{test_module}::handoff_preserves_sidebar_pin_and_manual_order_across_runtime_switches"
        );
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test_name])
            .env(CHILD, "1")
            .env("CODEX_HOME", fixture_home.path().join("codex"))
            .env("WEGENT_CODEX_HOME", fixture_home.path().join("codex"))
            .env("WEGENT_EXECUTOR_HOME", fixture_home.path().join("executor"))
            .env("WEGENT_WORKBENCH_HOME", fixture_home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let project_path = normalize_workspace_path(&workspace.to_string_lossy());
    let (event_tx, _) = tokio::sync::broadcast::channel(32);
    let mut handler =
        RuntimeWorkRpcHandler::with_event_sender("handoff-sidebar-device", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::open_device(
        fixture.path().join("index.json"),
        &fixture.path().join("tasks.sqlite"),
        true,
    );

    let project = handler
        .upsert_local_project(json!({
            "projectKey": "handoff-project",
            "name": "Handoff Project",
            "roots": [project_path]
        }))
        .await
        .unwrap();
    let project_key = project["projectKey"].as_str().unwrap().to_owned();

    let mut codex_peer = RuntimeTaskLink::new_pending(
        "codex-peer-local".into(),
        project_path.clone(),
        "Codex peer".into(),
    );
    codex_peer.thread_id = Some("codex-peer-thread".into());
    codex_peer.runtime_project_key = Some(project_key.clone());
    codex_peer.updated_at = 300;
    codex_peer.recency_at = 300;
    handler.store.try_upsert_task(codex_peer).unwrap();

    let mut acp_source = RuntimeTaskLink::new_pending_with_runtime(
        "acp-handoff-task".into(),
        project_path.clone(),
        "ACP handoff task".into(),
        "acp",
    );
    acp_source.status = "done".into();
    acp_source.runtime_project_key = Some(project_key.clone());
    acp_source.updated_at = 100;
    acp_source.recency_at = 100;
    acp_source.runtime_handle = json!({
        "providerInstanceId": "antigravity",
        "executorSession": { "sessionId": "acp-session-1" },
        "messages": [
            { "id": "u1", "role": "user", "turnId": "t1", "content": "Hello" },
            { "id": "a1", "role": "assistant", "turnId": "t1", "content": "Hi there" }
        ]
    });
    let acp_source = handler.store.try_upsert_task(acp_source).unwrap();

    // Pin ACP task before Codex peer and place ACP task first in manual project order.
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({ "threadId": "codex-peer-thread", "pinned": true }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({
                    "threadId": "acp-handoff-task",
                    "pinned": true,
                    "beforeThreadId": "codex-peer-thread"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.reorder",
                json!({
                    "projectKey": project_key,
                    "threadId": "acp-handoff-task",
                    "beforeThreadId": "codex-peer-thread"
                }),
            )
            .await
            .unwrap()["accepted"],
        true
    );

    // 1) Handoff ACP -> Codex: thread_id is still None until the first Codex thread binds.
    let to_codex = super::handoff::parse_handoff_target(&json!({
        "handoffTarget": {
            "runtime": "codex",
            "modelSelection": { "modelName": "gpt-5.4" }
        }
    }))
    .unwrap()
    .expect("ACP -> Codex handoff target");
    let mut codex_payload = json!({
        "taskId": "acp-handoff-task",
        "clientUserMessageId": "msg-to-codex",
        "message": "Continue in Codex"
    });
    let mut codex_request = ExecutionRequest {
        task_id: "acp-handoff-task".into(),
        prompt: json!("Continue in Codex"),
        ..Default::default()
    };
    let super::handoff::HandoffPreparation::Launch {
        segment_id: codex_segment_id,
        ..
    } = handler
        .prepare_and_commit_handoff(
            "acp-handoff-task",
            &acp_source,
            &to_codex,
            &mut codex_payload,
            &mut codex_request,
            false,
        )
        .await
        .unwrap()
    else {
        panic!("Expected Codex handoff launch");
    };

    // During the unbound Codex handoff window, pin & manual order must remain intact.
    let assert_preserved = |catalog: &Value, expected_thread_id: Option<&str>| {
        let project_tasks = catalog["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|workspace| workspace["workspaceKind"] == "workspace")
            .unwrap()["tasks"]
            .as_array()
            .unwrap();
        assert_eq!(
            project_tasks
                .iter()
                .map(|task| task["taskId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["acp-handoff-task", "codex-peer-local"]
        );
        assert_eq!(project_tasks[0]["sidebarOrder"], 0);
        assert_eq!(project_tasks[1]["sidebarOrder"], 1);
        assert_eq!(project_tasks[0]["pinned"], true);
        assert_eq!(project_tasks[0]["pinnedOrder"], 0);
        assert_eq!(project_tasks[1]["pinned"], true);
        assert_eq!(project_tasks[1]["pinnedOrder"], 1);
        assert_eq!(project_tasks[0]["threadId"].as_str(), expected_thread_id);
    };

    let unbound_catalog = handler
        .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
        .await
        .unwrap();
    assert_preserved(&unbound_catalog, None);

    // 2) Bind new Codex thread (the exact notifications.rs bind_thread path).
    assert!(handler.register_thread_event_route(
        "handoff-codex-thread-1",
        "acp-handoff-task".into(),
        codex_request.clone(),
        true,
    ));
    assert!(handler
        .store
        .finish_handoff_segment_first_turn(
            "acp-handoff-task",
            &codex_segment_id,
            crate::runtime_work::store::HandoffExecutionState::Completed,
            Some("handoff-codex-thread-1"),
        )
        .unwrap());

    let bound_catalog = handler
        .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
        .await
        .unwrap();
    assert_preserved(&bound_catalog, Some("handoff-codex-thread-1"));

    let bound_get = handler
        .dispatch("runtime.tasks.get", json!({ "taskId": "acp-handoff-task" }))
        .await
        .unwrap()["task"]
        .clone();
    assert_eq!(bound_get["pinned"], true);
    assert_eq!(bound_get["pinnedOrder"], 0);
    assert_eq!(bound_get["threadId"], "handoff-codex-thread-1");

    // Key must be migrated without leaving a duplicate under the old local_task_id.
    let migrated_index = CodexGlobalProjectIndex::load();
    assert_eq!(
        migrated_index.pinned_thread_order("handoff-codex-thread-1"),
        Some(0)
    );
    assert_eq!(migrated_index.pinned_thread_order("acp-handoff-task"), None);
    assert_eq!(
        migrated_index.pinned_thread_order("codex-peer-thread"),
        Some(1)
    );

    // 3) Handoff back Codex -> non-Codex (Claude Code, clears thread_id back to None).
    install_native_history(
        &mut handler,
        fixture.path(),
        vec![json!({
            "id": "codex-turn-1",
            "status": "completed",
            "items": [
                { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "Continue in Codex" }] },
                { "id": "a2", "type": "agentMessage", "text": "Codex reply" }
            ]
        })],
        None,
    );
    let codex_source = handler.store.get_task("acp-handoff-task").unwrap();
    let to_claude = super::handoff::parse_handoff_target(&json!({
        "handoffTarget": {
            "runtime": "claude_code",
            "expectedSegmentId": codex_segment_id,
            "modelSelection": { "modelName": "claude-sonnet" }
        }
    }))
    .unwrap()
    .expect("Codex -> Claude handoff target");
    let mut claude_payload = json!({
        "taskId": "acp-handoff-task",
        "clientUserMessageId": "msg-to-claude",
        "message": "Switch back to Claude"
    });
    let mut claude_request = ExecutionRequest {
        task_id: "acp-handoff-task".into(),
        prompt: json!("Switch back to Claude"),
        ..Default::default()
    };
    let super::handoff::HandoffPreparation::Launch { .. } = handler
        .prepare_and_commit_handoff(
            "acp-handoff-task",
            &codex_source,
            &to_claude,
            &mut claude_payload,
            &mut claude_request,
            false,
        )
        .await
        .unwrap()
    else {
        panic!("Expected Claude handoff launch");
    };

    let returned_catalog = handler
        .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
        .await
        .unwrap();
    assert_preserved(&returned_catalog, None);

    // Unpinning after returning to a non-Codex runtime must cleanly remove the pin.
    assert_eq!(
        handler
            .dispatch(
                "runtime.sidebar.tasks.pin",
                json!({ "threadId": "acp-handoff-task", "pinned": false }),
            )
            .await
            .unwrap()["accepted"],
        true
    );
    let unpinned = handler
        .dispatch("runtime.tasks.get", json!({ "taskId": "acp-handoff-task" }))
        .await
        .unwrap()["task"]
        .clone();
    assert_eq!(unpinned["pinned"], false);
    assert!(unpinned.get("pinnedOrder").is_none());
    handler.codex_app_server.restart().await;
}
