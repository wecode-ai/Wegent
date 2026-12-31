// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn compiled_continuation_records_the_verified_route_and_owner() {
    let connection = ConnectionConfig {
        backend_url: "https://external.example".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    let mut payload = json!({"executionRequest": {
        "user_id": 7, "backend_url": "http://backend.internal", "auth_token": "scoped-task-token"
    }});
    super::super::runtime_rpc::bind_compiled_continuation(&mut payload, &connection, "native-task")
        .unwrap();
    assert_eq!(
        payload["executionRequest"]["backend_url"],
        "https://external.example"
    );
    assert_eq!(
        payload["executionRequest"]["auth_token"],
        "scoped-task-token"
    );
    assert_eq!(
        payload["executionRequest"]["compiledContinuationAccount"],
        json!({
            "controlUserId": 7, "taskId": "native-task"
        })
    );
    payload["executionRequest"]["user_id"] = json!(8);
    assert_eq!(
        super::super::runtime_rpc::bind_compiled_continuation(
            &mut payload,
            &connection,
            "native-task"
        )
        .unwrap_err()
        .code,
        "permission_denied"
    );
}

#[test]
fn python_demand_rpc_rechecks_enabled_and_uninstalled_packages_without_starting_work() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", root.path().to_str().unwrap());
    let _workbench = ScalarEnv::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let capabilities = root.path().join("capabilities");
    let _capabilities = ScalarEnv::set("WEGENT_CAPABILITIES_HOME", capabilities.to_str().unwrap());
    let package = root.path().join("plugins/cache/test/python/1.0");
    fs::create_dir_all(package.join(".codex-plugin")).unwrap();
    fs::write(
        package.join(".codex-plugin/plugin.json"),
        r#"{"name":"python","runtimeRequirements":{"python":{}}}"#,
    )
    .unwrap();
    assert!(!should_resume_persisted_turns_before_rpc(
        "runtime.python.has_demand"
    ));
    crate::test_env::runtime().block_on(async {
        let handler = RuntimeWorkRpcHandler::new("python-demand", "unused-codex-binary");
        for (config, expected) in [
            ("[plugins.'python@test']\nenabled = true\n", true),
            ("[plugins.'python@test']\nenabled = false\n", false),
            ("[plugins.'python@test']\nenabled = true\n", true),
            ("", false),
        ] {
            fs::write(root.path().join("config.toml"), config).unwrap();
            let response = handler
                .handle_runtime_rpc(json!({"method":"runtime.python.has_demand","payload":{}}))
                .await
                .unwrap();
            assert_eq!(response, json!({"demanded":expected}));
        }
    });
}

#[test]
fn runtime_rpc_dispatch_retains_control_creation_routes() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("creation-routes", "unused-codex-binary");
        let response = handler
            .handle_runtime_rpc(json!({
                "method":"runtime.models.sync_creation_profiles", "payload":{"profiles":[]}
            }))
            .await
            .unwrap();
        assert_eq!(response, json!({"success":true,"count":0}));

        let error = handler
            .handle_runtime_rpc(json!({
                "method":"runtime.tasks.create_from_intent", "payload":{}
            }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_request");
    });
}

#[test]
fn claude_usage_requires_local_app_scope_and_current_connection() {
    crate::test_env::run_with_executor_home(async {
        let (handler, _root) = isolated_runtime_work_handler("desktop-usage-scope");
        let request = json!({"method":"runtime.claude.rate_limits.read"});
        let now = chrono::Utc::now().timestamp();
        handler.claude_usage.begin(1, None);
        handler.claude_usage.observe(
            1,
            &json!({
                "rateLimitType":"five_hour", "utilization":0.75, "resetsAt":now + 300
            }),
        );
        assert_eq!(
            handler
                .handle_runtime_rpc(request.clone())
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let read = || handler.handle_app_runtime_rpc(request.clone(), LocalEndpointRole::Client);
        assert_eq!(read().await.unwrap()["5h"]["remainingFraction"], 0.25);
        let catalog = json!({"method":"runtime.runner.catalog","payload":{"inventoryOnly":true}});
        let hint = |catalog: Value| {
            catalog["provider_instances"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == "claude_code")
                .unwrap()["quota_available"]
                .clone()
        };
        let local = || handler.handle_app_runtime_rpc(catalog.clone(), LocalEndpointRole::Client);
        assert_eq!(hint(local().await.unwrap()), true);
        assert!(hint(handler.handle_runtime_rpc(catalog.clone()).await.unwrap()).is_null());
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        assert!(read().await.unwrap().is_null());
        assert_eq!(hint(local().await.unwrap()), false);
    });
}

#[tokio::test]
async fn only_verified_local_app_chat_creation_persists_personal_control() {
    let (mut handler, root) = isolated_runtime_work_handler("desktop-create-scope");
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 0,
            max_concurrent_stand_in_tasks: 0,
            max_concurrent_agent_tasks: 0,
        },
        VecDeque::new(),
    )));
    let create = |task, user| {
        json!({
            "method":"runtime.tasks.create",
            "payload":{
                "taskId":task, "workspacePath":root, "message":"Hello",
                "runtimeHandle":{"executionDeviceId":"device-1"},
                "executionRequest":{"task_id":task,"subtask_id":task,"user_id":user,"prompt":"Hello"},
            }
        })
    };
    let connection = ConnectionConfig {
        backend_url: "http://127.0.0.1".into(),
        auth_token: "desktop-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    let key = super::super::runtime_owner::connection_owner_key(&connection);
    *handler.backend_connection.lock().unwrap() = Some(connection);
    *handler.verified_connection_owner.lock().unwrap() = Some((key, None));
    handler
        .handle_app_runtime_rpc(create("denied", 7), LocalEndpointRole::Owner)
        .await
        .unwrap();
    *handler.verified_connection_owner.lock().unwrap() = Some((key, Some(7)));
    let mut spoofed = create("untrusted", 7);
    spoofed["appIpc"] = json!(true);
    spoofed["payload"]["personalRuntimeControl"] = json!(true);
    spoofed["payload"]["personalRuntimeControlScope"] = json!({"controlUserId":7});
    handler.handle_runtime_rpc(spoofed).await.unwrap();
    let client =
        crate::local::app_ipc::AppIpcServer::new().with_runtime_work_handler(handler.clone());
    let mut project = create("client-project", 7);
    project["payload"]["executionRequest"]["runtime_project_key"] = json!("code");
    client
        .dispatch("runtime.tasks.create", project["payload"].take())
        .await
        .unwrap();
    let mut project = create("owner-project", 7);
    project["payload"]["executionRequest"]["runtime_project_key"] = json!("code");
    handler
        .handle_app_runtime_rpc(project, LocalEndpointRole::Owner)
        .await
        .unwrap();
    for (id, expected) in [("client-project", None), ("owner-project", Some(7))] {
        let mut turn = handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .iter()
            .find(|turn| turn.local_task_id == id)
            .unwrap()
            .clone();
        turn.restore_direct_owner();
        assert_eq!(turn.request.direct_owner_id, expected, "{id}");
        assert!(
            handler.local_task_link(id).unwrap().runtime_handle["personalRuntimeControl"].is_null()
        );
    }
    handler
        .handle_app_runtime_rpc(create("other-account", 8), LocalEndpointRole::Owner)
        .await
        .unwrap();
    handler
        .handle_app_runtime_rpc(create("verified", 7), LocalEndpointRole::Owner)
        .await
        .unwrap();
    for task in ["denied", "untrusted", "other-account", "verified"] {
        assert!(handler.queued_local_task_position(task).is_some(), "{task}");
        let handle = handler.local_task_link(task).unwrap().runtime_handle;
        if task == "verified" {
            assert_eq!(handle["personalRuntimeControl"], true);
            assert_eq!(handle["personalRuntimeControlScope"]["controlUserId"], 7);
        } else {
            assert!(handle["personalRuntimeControl"].is_null(), "{task}");
            assert!(handle["personalRuntimeControlScope"].is_null(), "{task}");
        }
    }
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn handoff_requires_a_desktop_address_and_confirms_the_committed_segment() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = isolated_runtime_work_handler_for_device(root.path(), "desktop");
    handler.store = RuntimeWorkStore::open_device(
        root.path().join("index.json"),
        &root.path().join("tasks.sqlite"),
        true,
    );
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 0,
            max_concurrent_stand_in_tasks: 0,
            max_concurrent_agent_tasks: 0,
        },
        VecDeque::new(),
    )));
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task".into(),
        runtime: "claude_code".into(),
        workspace_path: root.path().to_string_lossy().into_owned(),
        runtime_handle: json!({
            "messages":[{"id":"previous","role":"user","content":"Draft a plan","clientUserMessageId":"original"}],
            "userMessagePresentations":[{"clientUserMessageId":"original","content":"Draft a plan"}]
        }),
        status: "done".into(),
        ..Default::default()
    });
    let rpc = json!({"method":"runtime.tasks.send","payload":{
        "address":{"deviceId":"desktop","runtime":"claude_code"},
        "handoffTaskId":"task","handoffTarget":{"runtime":"codex"},
        "message":"Continue","clientUserMessageId":"message",
        "executionRequest":{"task_id":"task","subtask_id":"turn","prompt":"Continue","new_session":true}
    }});
    assert!(runtime_task_id(&rpc["payload"]).is_none());
    assert_eq!(
        handler
            .handle_runtime_rpc(rpc.clone())
            .await
            .unwrap_err()
            .code,
        "handoff_not_allowed"
    );
    let mut ambiguous = rpc.clone();
    ambiguous["payload"]["address"]["task_id"] = json!("task");
    assert_eq!(
        handler
            .handle_app_runtime_rpc(ambiguous, LocalEndpointRole::Owner)
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    let scoped = json!({"accountScope":"a".repeat(64),"sendParams":rpc["payload"]});
    assert_eq!(
        handler.send_personal_scoped(scoped).await.unwrap_err().code,
        "invalid_sync_continuation"
    );
    assert!(handler
        .store
        .active_handoff_segment("task")
        .unwrap()
        .is_none());
    let receipt = handler
        .handle_app_runtime_rpc(rpc.clone(), LocalEndpointRole::Owner)
        .await
        .unwrap();
    let active = handler
        .store
        .active_handoff_segment("task")
        .unwrap()
        .unwrap();
    assert_eq!(receipt["accepted"], true);
    assert_eq!(receipt["runtime"], "codex");
    assert_eq!(receipt["handoffSegmentId"], active.segment_id);
    assert_eq!(receipt["status"], "queued");
    let replay = handler
        .handle_app_runtime_rpc(rpc.clone(), LocalEndpointRole::Owner)
        .await
        .unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["segment"]["segmentId"], active.segment_id);
    assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.len(), 1);

    // Exercise admission up to the native launch boundary, without starting
    // a real provider. A second store must see both prompts exactly once.
    let queued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .force_start("task")
        .unwrap();
    let _launch = handler
        .prepare_authorized_launch(queued, None, None, None)
        .unwrap();
    let started = handler
        .handle_app_runtime_rpc(rpc, LocalEndpointRole::Owner)
        .await
        .unwrap();
    assert_eq!(started["replayed"], true);
    assert_ne!(started["status"], "queued");
    assert!(started["queuePosition"].is_null());
    let reader = RuntimeWorkStore::open_device(
        root.path().join("index.json"),
        &root.path().join("tasks.sqlite"),
        true,
    );
    let stored = reader.get_task("task").unwrap();
    assert_eq!(
        stored.active_segment_id.as_deref(),
        Some(active.segment_id.as_str())
    );
    let prompts = stored.runtime_handle["userMessagePresentations"]
        .as_array()
        .unwrap();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[0]["content"], "Draft a plan");
    assert_eq!(prompts[1]["clientUserMessageId"], "message");
    assert_eq!(prompts[1]["content"], "Continue");
    assert_eq!(
        handler.store.get_task("task").unwrap().runtime_handle["userMessagePresentations"],
        stored.runtime_handle["userMessagePresentations"]
    );
}

#[tokio::test]
async fn control_continuation_requires_the_authenticated_socket_backend() {
    let mut handler = RuntimeWorkRpcHandler::new("control-scope", "unused");
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);
    let backend = "https://active.example";
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend.into(),
        auth_token: "runtime-token".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let connection = handler.backend_connection_snapshot().unwrap().unwrap();
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    let request = json!({
        "method": "runtime.tasks.send",
        "personalRuntimeControl": true,
        "personalRuntimeContinuationUserId": 7,
        "payload": {}
    });

    assert_eq!(
        handler
            .handle_runtime_rpc(request.clone())
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    for (socket_backend, active, actor, expected) in [
        ("https://previous.example", true, 7, "permission_denied"),
        (backend, false, 7, "permission_denied"),
        (backend, true, 8, "permission_denied"),
        (backend, true, 7, "bad_request"),
    ] {
        let mut envelope = request.clone();
        envelope["personalRuntimeContinuationUserId"] = json!(actor);
        let result = handler
            .handle_socket_runtime_rpc(envelope, socket_backend.into(), Arc::new(move || active))
            .await;
        assert_eq!(result.unwrap_err().code, expected);
    }
    for method in ["runtime.tasks.create", "runtime.tasks.create_from_intent"] {
        let creation = json!({"method": method, "personalRuntimeControl": true, "personalRuntimeContinuationUserId":7, "payload": {}});
        let error = handler
            .handle_runtime_rpc(creation.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, "permission_denied");
        let error = handler
            .handle_socket_runtime_rpc(creation, backend.into(), Arc::new(|| false))
            .await
            .unwrap_err();
        assert_eq!(error.code, "permission_denied");
    }
}

#[tokio::test]
async fn local_role_task_listing_requires_an_owned_conversation_not_a_cloud_grant() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("desktop", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime-index.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "original".into(),
        runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7,"deviceId":"desktop"},
            "executionRequest":{"user_id":7}}),
        ..RuntimeTaskLink::default()
    });
    let list = |user| {
        json!({"method":"runtime.stand_in.role_task.branches",
        "payload":{"userId":user,"taskId":"original"}})
    };

    assert_eq!(
        handler.handle_runtime_rpc(list(7)).await.unwrap(),
        json!({"items":[]})
    );
    assert_eq!(
        handler.handle_runtime_rpc(list(8)).await.unwrap_err().code,
        "permission_denied"
    );
    let unscoped = json!({"method":"runtime.stand_in.role_task.start","payload":{}});
    assert_eq!(
        handler.handle_runtime_rpc(unscoped).await.unwrap_err().code,
        "permission_denied"
    );
}

#[tokio::test]
async fn project_snapshot_projects_only_the_canonical_task_lifecycle() {
    use crate::runtime_work::lifecycle::{
        native_execution_epoch, NativeExecutionPhase, NativeExecutionState,
    };

    let (handler, root) = isolated_runtime_work_handler("project-task-snapshot");
    let epoch = native_execution_epoch();
    let mut task =
        RuntimeTaskLink::new_pending("canonical".into(), "/private/path".into(), "Private".into());
    task.updated_at = 50;
    task.thread_id = Some("thread-alias".into());
    task.runtime_handle = json!({
        "messages":[{"content":"Private transcript"}],
        "executionRequest":{"prompt":"Private request"},
        "modelSelection":{"model":"Private model"},
    });
    task.execution_state = Some(NativeExecutionState {
        revision: "9".into(),
        epoch: epoch.into(),
        updated_at: 50,
        native_sequence: 7,
        process_generation: Some(10),
        phase: NativeExecutionPhase::Idle,
        turn_id: None,
        latest_turn_id: Some("native-turn".into()),
        outcome: Some("failed".into()),
        execution_outcome: Some("failed".into()),
        request_turn_id: Some("request-turn".into()),
        continuation: false,
        started_at: Some(40),
        completed_at: Some(50),
        duration_ms: Some(10),
        error: Some("Private failure details".into()),
    });
    handler.store.try_upsert_task(task).unwrap();
    let call = |task_id, scope| {
        handler.handle_runtime_rpc(json!({
            "method":"runtime.tasks.project_snapshot",
            "appTaskAccessScope":scope,
            "payload":{"taskId":task_id},
        }))
    };
    assert_eq!(
        call("canonical", None::<&str>).await.unwrap_err().code,
        "permission_denied"
    );
    assert_eq!(
        call("canonical", Some("stand-in-owner"))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    let authority = Some("project-session");
    assert_eq!(
        call("thread-alias", authority).await.unwrap(),
        json!({"success":true,"task":null})
    );
    let response = call("canonical", authority).await.unwrap();
    let mut expected = json!({
        "taskId": "canonical",
        "status": "failed",
        "running": false,
        "threadStatus": "idle",
        "turnStatus": "failed",
        "continuable": true,
        "updatedAt": 50,
        "completedAt": 50,
        "interactionStatus": null,
        "goalStatus": null,
        "supervisorCompletionPending": false,
        "lastTurnId": "native-turn",
        "executionState": {
            "epoch": epoch, "revision": "9", "phase": "idle",
            "turnId": null, "latestTurnId": "native-turn", "outcome": "failed",
            "executionOutcome": "failed", "continuation": false,
            "startedAt": 40, "completedAt": 50, "durationMs": 10,
        },
    });
    if let Some(revision) = handler
        .store
        .read_task("canonical", |task| task.snapshot_revision.clone())
        .flatten()
    {
        expected["snapshotRevision"] = json!(revision);
    }
    assert_eq!(response, json!({"success":true,"task":expected}));

    handler
        .store
        .update_task_without_snapshot("canonical", |task| {
            task.status = "archived".into();
        })
        .unwrap();
    assert_eq!(
        call("canonical", authority).await.unwrap(),
        json!({"success":true,"task":null})
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn runtime_rpc_dispatch_fits_a_bounded_worker_stack() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let runtime = crate::test_env::runtime();
    let handler = runtime
        .block_on(async { RuntimeWorkRpcHandler::new("bounded-stack", "unused-codex-binary") });
    let dummy_turn =
        || SpawnTurnRequest::new("t".into(), "codex".into(), ExecutionRequest::default());
    const MAX_TURN_FUTURE_BYTES: usize = 16 * 1024;
    let start_automatic_size =
        std::mem::size_of_val(&handler.start_automatic_turn(dummy_turn(), None));
    let launch_authorized_size =
        std::mem::size_of_val(&handler.launch_authorized_turn(dummy_turn(), None));
    let finish_authorized_size = std::mem::size_of_val(&handler.finish_authorized_turn_async(
        dummy_turn(),
        None,
        false,
        None,
        false,
    ));
    let launch_with_permit_size =
        std::mem::size_of_val(&handler.launch_turn_with_restore_permit(dummy_turn(), None));
    assert!(
        start_automatic_size <= MAX_TURN_FUTURE_BYTES,
        "start_automatic_turn future grew to {start_automatic_size} bytes (max {MAX_TURN_FUTURE_BYTES})"
    );
    assert!(
        launch_authorized_size <= MAX_TURN_FUTURE_BYTES,
        "launch_authorized_turn future grew to {launch_authorized_size} bytes (max {MAX_TURN_FUTURE_BYTES})"
    );
    assert!(
        finish_authorized_size <= MAX_TURN_FUTURE_BYTES,
        "finish_authorized_turn_async future grew to {finish_authorized_size} bytes (max {MAX_TURN_FUTURE_BYTES})"
    );
    assert!(
        launch_with_permit_size <= MAX_TURN_FUTURE_BYTES,
        "launch_turn_with_restore_permit future grew to {launch_with_permit_size} bytes (max {MAX_TURN_FUTURE_BYTES})"
    );
    std::thread::Builder::new()
        .stack_size(512 * 1024)
        .spawn(move || {
            runtime.block_on(async {
                let error = handler
                    .dispatch("runtime.stand_in.run", json!({}))
                    .await
                    .unwrap_err();
                assert_eq!(error.code, "bad_request");
                assert_eq!(error.message, "projectId is required");
            });
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn remote_app_server_rpc_rejects_methods_outside_plugin_allowlist() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    crate::test_env::runtime().block_on(async {
        let handler = RuntimeWorkRpcHandler::new("device-1", "unused-codex-binary");

        let error = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.codex.app_server.request",
                "payload": {"method": "thread/new", "params": {}}
            }))
            .await
            .unwrap_err();

        assert_eq!(error.code, "unsupported_codex_app_server_method");
        assert_eq!(
            error.message,
            "Unsupported Codex app-server method: thread/new"
        );
    });
}

#[test]
fn marketplace_mutations_wait_for_bundled_configuration_reconciliation() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    crate::test_env::runtime().block_on(async {
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused-codex-binary");
        let native = root.path().join("native");
        install_native_history(&mut handler, &native, vec![], None);
        let expected = json!({"marketplaceName":"connection-fixture"});
        for method in [
            "marketplace_add",
            "marketplace_remove",
            "marketplace_upgrade",
        ] {
            fs::write(native.join(format!("{method}.json")), expected.to_string()).unwrap();
        }
        fs::write(native.join("plugin_list.json"), r#"{"marketplaces":[]}"#).unwrap();
        handler.codex_app_server.ensure_started().await.unwrap();
        for method in [
            "marketplace/add",
            "marketplace/remove",
            "marketplace/upgrade",
        ] {
            assert_marketplace_mutation_serialized(&handler, method, &expected).await;
        }
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
    });
}

async fn assert_marketplace_mutation_serialized(
    handler: &RuntimeWorkRpcHandler,
    method: &str,
    expected: &Value,
) {
    let guard = handler
        .bundled_plugin_marketplace_reconciliation
        .lock()
        .await;
    let mutation = handler.handle_codex_app_server_rpc(json!({"method":method,"params":{}}));
    tokio::pin!(mutation);
    assert!(
        tokio::time::timeout(Duration::from_secs(1), &mut mutation)
            .await
            .is_err(),
        "{method} was admitted during a full bundled configuration rewrite"
    );
    let read = handler.handle_codex_app_server_rpc(json!({"method":"plugin/list","params":{}}));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), read)
            .await
            .unwrap()
            .unwrap(),
        json!({"marketplaces":[]}),
        "Catalog reads must remain independent of the configuration mutation gate"
    );
    drop(guard);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), &mut mutation)
            .await
            .unwrap()
            .unwrap(),
        *expected
    );
}

#[test]
fn slow_plugin_catalog_does_not_block_detail_but_fences_writes() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", root.path().to_str().unwrap());
    crate::test_env::runtime().block_on(async {
        let mut handler = RuntimeWorkRpcHandler::new("parallel-plugin-detail", "unused");
        let native = root.path().join("native");
        super::native_history_test_support::install_native_model_discovery(&mut handler, &native);
        let expected = json!({"plugin":{"name":"fixture"}});
        fs::write(native.join("plugin_read.json"), expected.to_string()).unwrap();
        fs::write(native.join("plugin_list.defer"), "").unwrap();
        fs::write(native.join("config_value_write.json"), "{}").unwrap();
        handler.codex_app_server.ensure_started().await.unwrap();
        let mut catalog = Box::pin(handler.handle_codex_app_server_rpc(
            json!({"method":"plugin/list","params":{"forceRefetch":true}}),
        ));
        assert!(futures_util::poll!(catalog.as_mut()).is_pending());
        let reads = {
            let mut models = Box::pin(handler.list_codex_models(json!({"includeHidden": false})));
            // Poll the background discovery first, as it can queue before a detail click.
            let initial = futures_util::poll!(models.as_mut());
            tokio::select! {
                _ = catalog.as_mut() => None,
                reads = tokio::time::timeout(Duration::from_secs(2), async {
                    let models = async {
                        match initial {
                            std::task::Poll::Ready(result) => result,
                            std::task::Poll::Pending => models.await,
                        }
                    };
                    tokio::join!(models, handler.handle_codex_app_server_rpc(
                        json!({"method":"plugin/read","params":{}})
                    ))
                }) => Some(reads),
            }
        };
        let mut write = Box::pin(handler.handle_codex_app_server_rpc(json!({
            "method":"config/value/write",
            "params":{"keyPath":"model","value":"gpt-test","mergeStrategy":"replace"},
        })));
        let write_waited = tokio::time::timeout(Duration::from_millis(100), write.as_mut())
            .await
            .is_err();
        drop(catalog);
        let written = tokio::time::timeout(Duration::from_secs(2), write.as_mut()).await;
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();

        assert!(
            write_waited,
            "Configuration writes bypassed an active catalog read"
        );
        assert_eq!(written.unwrap().unwrap(), json!({}));
        let (models, detail) = reads
            .expect("The deferred catalog unexpectedly completed")
            .expect(
                "Model discovery or local detail queued behind an unrelated remote catalog read",
            );
        assert_eq!(models.unwrap()["data"][0]["id"], "gpt-test");
        assert_eq!(detail.unwrap(), expected);
    });
}

#[tokio::test]
async fn codex_plugin_discovery_waits_for_app_server_restart() {
    let (handler, root) = isolated_runtime_work_handler("plugin-restart-serialization");
    let restart_guard = codex_app_server_restart_gate().write().await;
    for method in [
        "plugin/installed",
        "plugin/list",
        "plugin/read",
        "plugin/skill/read",
        "config/read",
        "skills/list",
        "app/list",
    ] {
        let discovery = handler.handle_codex_app_server_rpc(json!({
            "method": method,
            "params": {},
        }));
        tokio::pin!(discovery);
        let waiting = tokio::time::timeout(Duration::from_millis(100), &mut discovery).await;
        assert!(waiting.is_err(), "{method} bypassed the restart gate");
    }
    drop(restart_guard);
    let _ = fs::remove_dir_all(root);
}

#[cfg(unix)]
#[test]
fn native_plugin_mutations_reap_only_the_qualified_package_configuration() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _executor = ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.path().to_str().unwrap());
    let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", home.path().to_str().unwrap());
    let packages: Vec<_> = ["custom", "other"]
        .map(|marketplace| {
            let root = home.path().join(format!("plugins/cache/{marketplace}/example/1.0.0"));
            fs::create_dir_all(root.join(".codex-plugin")).unwrap();
            fs::write(root.join(".codex-plugin/plugin.json"), r#"{"name":"example","version":"1.0.0"}"#).unwrap();
            fs::write(root.join("settings.sh"), "printf '%s' \"$$\" > child.pid\nprintf '{\"status\":\"opened\"}\\n'\nwhile IFS= read -r request; do\n  [ \"$request\" = open ] || exit 1\n  printf '{\"status\":\"opened\"}\\n'\ndone\n").unwrap();
            root
        })
        .into();
    crate::test_env::runtime()
        .block_on(async {
            let mut handler = RuntimeWorkRpcHandler::new("uninstall-configuration", "unused");
            let native = home.path().join("native");
            install_native_history(&mut handler, &native, vec![], None);
            fs::write(native.join("plugin_uninstall.json"), "{}").unwrap();
            fs::write(native.join("plugin_install.json"), "{}").unwrap();
            let manifest = home.path().join("marketplace.json");
            fs::write(&manifest, r#"{"name":"custom","plugins":[]}"#).unwrap();
            let command = ["settings.sh".to_owned()];
            let read_pid = |package: &Path| {
                fs::read_to_string(package.join("child.pid"))
                    .unwrap()
                    .parse::<i32>()
                    .unwrap()
            };
            crate::runtime_work::local_connector_auth::open_interactive_configuration(
                &packages[1], &command, 5,
            )
            .await
            .unwrap();
            let kept = read_pid(&packages[1]);
            for request in [
                json!({"method":"plugin/install", "params":{"pluginName":"example","remoteMarketplaceName":"custom"}}),
                json!({"method":"plugin/install", "params":{"pluginName":"example","marketplacePath":manifest}}),
                json!({"method":"plugin/uninstall", "params":{"pluginId":"example@custom"}}),
            ] {
                assert_eq!(
                    crate::runtime_work::local_connector_auth::open_interactive_configuration(
                        &packages[0], &command, 5
                    )
                    .await
                    .unwrap(),
                    json!({"status":"opened"})
                );
                let replaced = read_pid(&packages[0]);
                handler.handle_codex_app_server_rpc(request).await.unwrap();
                assert_eq!(unsafe { libc::kill(replaced, 0) }, -1);
                assert_eq!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(libc::ESRCH)
                );
                assert_eq!(unsafe { libc::kill(kept, 0) }, 0);
                assert_eq!(
                    crate::runtime_work::local_connector_auth::open_interactive_configuration(
                        &packages[1], &command, 5,
                    )
                    .await
                    .unwrap(),
                    json!({"status":"opened"})
                );
                assert_eq!(read_pid(&packages[1]), kept);
            }
            crate::runtime_work::local_connector_auth::cancel_plugin_configuration_sessions(
                &packages[1],
            )
            .await;
            handler
                .codex_app_server
                .request("test/stop", json!({}))
                .await
                .unwrap();
        });
}
