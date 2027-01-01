// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;

use super::*;

#[test]
fn codex_discovery_and_launch_follow_a_moved_installation() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("first");
        let second = root.path().join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        let _paths = crate::test_env::ScalarEnv::set(
            "WEGENT_EXTRA_PATHS",
            env::join_paths([&first, &second]).unwrap(),
        );
        let name = "wegent-codex-discovery-test.exe";
        let original = first.join(name);
        let moved = second.join(name);
        crate::test_env::install_codex_script(&original, "#!/bin/sh\nexit 1\n");
        let client = CodexAppServerClient::new(name);
        let pinned = CodexAppServerClient::new(original.to_string_lossy());
        assert_eq!(
            client.startup_client().await.unwrap().binary,
            original.to_string_lossy()
        );
        fs::rename(&original, &moved).unwrap();
        assert_eq!(client.installed_binary().as_ref(), Some(&moved));
        assert_eq!(
            client.startup_client().await.unwrap().binary,
            moved.to_string_lossy()
        );
        assert_eq!(
            codex_launch_binary(&client.binary).await.unwrap(),
            moved.to_string_lossy()
        );
        assert!(pinned.startup_client().await.is_none());
        assert_eq!(
            codex_launch_binary(&pinned.binary).await.unwrap(),
            original.to_string_lossy()
        );
    });
}

#[tokio::test]
async fn guidance_input_delivers_file_only_and_rejects_missing_files() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("notes.txt");
    fs::write(&path, "guidance fixture contents").unwrap();
    let mut request = ExecutionRequest {
        prompt: json!(""),
        ..Default::default()
    };
    request.extra.insert(
        "attachments".to_owned(),
        json!([{"id": -1, "filename": "notes.txt", "mime_type": "text/plain", "local_path": path}]),
    );

    let input = codex_guidance_input(&request).await.unwrap();
    assert_eq!(input.len(), 1);
    assert!(input[0]["text"]
        .as_str()
        .is_some_and(|text| text.contains("guidance fixture contents")));

    fs::remove_file(path).unwrap();
    assert_eq!(
        codex_guidance_input(&request).await.unwrap_err(),
        "Attachment unavailable: notes.txt"
    );
}

#[test]
fn global_mcps_without_backend_context_do_not_enter_native_configuration() {
    let _environment = environment::LaunchEnvironment::new();
    let path = crate::local::capabilities::default_manifest_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        json!({"version": 2, "mcps": {
            "connector": {"server": {"url": "${{backend_api_url}}/mcp/connectors/sse"}},
            "web": {"server": {"url": "https://example.test/mcp"}}
        }})
        .to_string(),
    )
    .unwrap();
    for backend_url in [None, Some(""), Some(" \t\n")] {
        let request = ExecutionRequest {
            backend_url: backend_url.map(str::to_owned),
            mcp_servers: vec![json!({
                "name": "web", "url": "${{backend_api_url}}/mcp/connectors/sse"
            })],
            ..Default::default()
        };
        let mut launch = CodexLaunchConfig::default();
        super::mcp_config::configure_task_mcp(&request, &mut launch).unwrap();
        assert!(!launch.thread_config.contains_key("mcp_servers.web"));
        assert!(!launch.thread_config.contains_key("mcp_servers.connector"));
        assert!(launch.mcp_unavailable);
        for params in [
            thread_start_params(&request, &launch),
            thread_resume_params("thread", &request, &launch),
            thread_fork_params("thread", None, &request, &launch),
        ] {
            assert!(params["developerInstructions"]
                .as_str()
                .unwrap()
                .contains(effective_instructions::OMITTED_MCP_CONTEXT));
        }
        let request = ExecutionRequest {
            mcp_servers: Vec::new(),
            ..request
        };
        let mut runtime = Map::new();
        assert!(configure_global_mcps(&request, &mut runtime).unwrap());
        assert_eq!(
            runtime["mcp_servers.web"]["url"],
            "https://example.test/mcp"
        );
        assert!(!runtime.contains_key("mcp_servers.connector"));
        assert!(!serde_json::to_string(&runtime).unwrap().contains("${{"));
    }
}

#[test]
fn global_mcp_backend_context_rebinds_without_argv_credentials() {
    let _environment = environment::LaunchEnvironment::new();
    let path = crate::local::capabilities::default_manifest_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        json!({"version": 2, "mcps": {
            "connector": {"server": {
                "type": "${{task_data.transport}}",
                "command": "unused",
                "url": "${{backend_api_url}}/mcp/connectors/sse",
                "headers": {"Authorization": "Bearer ${{task_token}}"}
            }}
        }})
        .to_string(),
    )
    .unwrap();
    for (backend, token) in [
        ("https://first.example/api/", "synthetic-first-token"),
        (
            "https://second.example/deployment/api/",
            "synthetic-next-token",
        ),
    ] {
        let request = ExecutionRequest {
            backend_url: Some(backend.into()),
            auth_token: Some(token.into()),
            extra: Map::from_iter([("task_data".into(), json!({"transport":"http"}))]),
            ..Default::default()
        };
        let mut launch = CodexLaunchConfig::default();
        super::mcp_config::configure_task_mcp(&request, &mut launch).unwrap();
        let runtime = &launch.thread_config;
        assert_eq!(
            runtime["mcp_servers.connector"]["url"],
            format!("{}/mcp/connectors/sse", backend.trim_end_matches('/'))
        );
        assert_eq!(
            runtime["mcp_servers.connector"]["http_headers"]["Authorization"],
            format!("Bearer {token}")
        );
        assert!(!launch
            .config_overrides
            .iter()
            .any(|value| value.contains(token)));
        assert!(!fs::read_to_string(&path).unwrap().contains(token));
    }
    let request = ExecutionRequest {
        backend_url: Some("https://backend.example/api".into()),
        extra: Map::from_iter([("task_data".into(), json!({"transport":"http"}))]),
        ..Default::default()
    };
    let mut runtime = Map::new();
    configure_global_mcps(&request, &mut runtime).unwrap();
    assert!(!runtime.contains_key("mcp_servers.connector"));
}

#[test]
fn coordinate_manual_team_keeps_explicit_mcp_without_loading_device_registry() {
    let _environment = environment::LaunchEnvironment::new();
    let path = crate::local::capabilities::default_manifest_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        path,
        json!({"version": 2, "mcps": {
            "device-only": {"server": {"url": "https://example.test/device"}}
        }})
        .to_string(),
    )
    .unwrap();
    let root_grant = json!({
        "name": "team", "url": "https://example.test/team",
        "headers": {"X-Grant": "lead"}, "default_tools_approval_mode": "prompt"
    });
    let member_grant = json!({
        "name": "team", "url": "https://example.test/member",
        "defaultToolsApprovalMode": "writes"
    });
    let mut request = ExecutionRequest {
        bot: json!([
            {"native_capability_scope": "bot", "capability_mode": "manual", "mcp_servers": [root_grant.clone()]},
            {"name":"planner","capability_mode": "manual", "mcp_servers": [member_grant]},
            {"name":"reviewer","capability_mode": "manual", "mcp_servers": [root_grant]}
        ]),
        mcp_servers: vec![json!({"name":"ambient","url":"https://example.test/ambient"})],
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));

    let mut launch = CodexLaunchConfig::default();
    super::mcp_config::configure_task_mcp(&request, &mut launch).unwrap();

    assert!(launch.thread_config.contains_key("mcp_servers.team"));
    assert!(!launch.thread_config.contains_key("mcp_servers.device-only"));
    assert!(!launch.thread_config.contains_key("mcp_servers.ambient"));
    let mut config = launch.thread_config.clone();
    super::mcp_config::consolidate_thread_config(&mut config);
    let servers = config["mcp_servers"].as_object().unwrap();
    let alias = servers.keys().find(|name| name.as_str() != "team").unwrap();
    assert_eq!(servers.len(), 2);
    assert_eq!(servers["team"]["http_headers"]["X-Grant"], "lead");
    assert_eq!(servers["team"]["default_tools_approval_mode"], "prompt");
    assert_eq!(servers[alias]["url"], "https://example.test/member");
    assert!(servers[alias].get("http_headers").is_none());
    assert_eq!(servers[alias]["default_tools_approval_mode"], "writes");
    let roles = tempfile::tempdir().unwrap();
    coordinate_role_overrides(&request, roles.path()).unwrap();
    let planner = fs::read_dir(roles.path().join("wegent-team-roles"))
        .unwrap()
        .map(|entry| fs::read_to_string(entry.unwrap().path()).unwrap())
        .find(|text| text.contains(alias));
    assert!(planner.is_some());

    // A fresh admission compiles the remaining grants and replaces the whole
    // native table rather than retaining the removed alias.
    request.bot[1]["mcp_servers"] = json!([]);
    let mut resumed = CodexLaunchConfig::default();
    super::mcp_config::configure_task_mcp(&request, &mut resumed).unwrap();
    super::mcp_config::consolidate_thread_config(&mut resumed.thread_config);
    assert_eq!(
        resumed.thread_config["mcp_servers"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
    assert!(resumed.thread_config["mcp_servers"].get(alias).is_none());
}

#[test]
fn provider_switch_boundary_uses_a_trusted_developer_item() {
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("wework_model_provider_switched".to_owned(), json!(true));

    assert!(request_model_provider_switched(&request));
    let params = provider_switch_boundary_inject_params("thread-1");
    assert_eq!(params["threadId"], "thread-1");
    assert_eq!(
        params["items"][0],
        local_model_proxy::provider_switch_boundary_item()
    );
    assert_eq!(params["items"][0]["role"], "developer");
    assert_eq!(
        params["items"][0]["content"][0]["text"],
        local_model_proxy::PROVIDER_SWITCH_BOUNDARY_TEXT
    );
}

#[test]
fn effective_git_credentials_are_pinned_in_app_server_and_tool_shells() {
    let environment = HashMap::from([
        ("GH_CONFIG_DIR".into(), "/device/git-auth/current/gh".into()),
        (
            "GLAB_CONFIG_DIR".into(),
            "/device/git-auth/current/glab".into(),
        ),
        (
            "GIT_CONFIG_GLOBAL".into(),
            "/device/git-auth/current/gitconfig".into(),
        ),
    ]);
    let mut config = CodexLaunchConfig::default();
    apply_git_cli_environment(&mut config, &environment);
    for (key, value) in &environment {
        assert_eq!(config.env.get(key), Some(value));
        assert!(config.config_overrides.contains(&format!(
            "shell_environment_policy.set.{key}={}",
            toml_value(value)
        )));
    }
    let request: ExecutionRequest = serde_json::from_value(json!({})).unwrap();
    let params = thread_start_params(&request, &config);
    assert_eq!(
        params["config"]["shell_environment_policy.set.GH_CONFIG_DIR"],
        "/device/git-auth/current/gh"
    );
}

#[test]
fn cloud_config_bundle_failures_are_detected() {
    assert!(is_codex_cloud_config_error(
        "failed to load configuration: timed out refreshing cloud config bundle"
    ));
    assert!(is_codex_cloud_config_error(
        "failed to reload config: timed out waiting for cloud config bundle after 20s"
    ));
    assert!(is_codex_cloud_config_error("failed to read configuration layers: Your authentication session could not be refreshed automatically. Please log out and sign in again."));
    assert!(is_codex_cloud_config_error("failed to load configuration: Your authentication session could not be refreshed automatically. Please log out and sign in again."));
    assert!(!is_codex_cloud_config_error("Your authentication session could not be refreshed automatically. Please log out and sign in again."));
    assert!(!is_codex_cloud_config_error("model not found"));
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // The shared env lock serializes process-global test env changes.
async fn cloud_config_fallback_does_not_disrupt_other_active_threads() {
    let _lock = crate::test_env::lock();
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "true");
    let client = CodexAppServerClient::new("codex-cloud-config-active-thread-test");
    client.mark_thread_active("thread-1").await;

    let degraded = client
        .degrade_auth_after_cloud_config_failure(
            "model/list",
            "failed to load configuration: timed out refreshing cloud config bundle",
            None,
            None,
            false,
        )
        .await
        .expect("fallback decision should not fail");

    assert!(!degraded);
    assert_eq!(
        client.state.lock().await.auth_mode,
        CodexAuthMode::LocalSubscription
    );
    client.mark_thread_idle("thread-1", false).await;
}

#[test]
fn stand_in_approvals_never_grant_session_or_command_rule_permissions() {
    let mut message = json!({"id":1,"method":"item/commandExecution/requestApproval","params":{"availableDecisions":["accept","acceptForSession",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch"]}}]}});
    restrict_stand_in_approval(&mut message);
    for answer in [
        "allow_session",
        "allow_execpolicy:2",
        "apply_network_policy:0",
    ] {
        let result = codex_approval_result(
            &message,
            &json!({"answers":{"__codex_approval":{"answers":[answer]}}}),
        )
        .unwrap();
        assert_eq!(result["decision"], "decline");
    }
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({"answers":{"__codex_approval":{"answers":["allow_once"]}}})
        )
        .unwrap()["decision"],
        "accept"
    );
}

#[test]
fn runtime_notification_preparation_preserves_stand_in_approval_limits() {
    let request = serde_json::from_value(json!({"origin": {
        "type": "dingtalk_work", "initiatedBy": "stand_in", "askBeforeAct": true
    }}))
    .unwrap();
    let mut message = json!({"id": 1, "method": "item/commandExecution/requestApproval", "params": {
        "availableDecisions": ["accept", "acceptForSession", {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["touch"]}}]
    }});
    assert!(prepare_codex_runtime_notification(&request, &mut message));
    assert_eq!(message["params"]["standInSingleApproval"], true);
    let result = codex_approval_result(
        &message,
        &json!({"answers": {
            "__codex_approval": {"answers": ["allow_session"]}
        }}),
    )
    .unwrap();
    assert_eq!(result["decision"], "decline");
}

#[tokio::test]
async fn prediction_fork_events_reach_observers_without_entering_runtime_task_routing() {
    let hub = CodexNotificationHub::new();
    let mut runtime = hub.subscribe_runtime();
    let mut observer = hub.subscribe_all();
    for message in [
        json!({"method":"thread/started","params":{"thread":{"id":"fork","threadSource":"composer_predictions"}}}),
        json!({"method":"turn/completed","params":{"threadId":"fork"}}),
        json!({"method":"thread/closed","params":{"threadId":"fork"}}),
    ] {
        hub.send(message.clone()).await;
        assert_eq!(observer.recv().await.unwrap()["method"], message["method"]);
    }
    hub.send(json!({"method":"turn/completed","params":{"threadId":"parent"}}))
        .await;
    assert_eq!(
        runtime.recv().await.unwrap()["params"]["threadId"],
        "parent"
    );
    assert!(hub.prediction_threads.lock().unwrap().is_empty());
}

#[tokio::test]
async fn runtime_interaction_settlement_joins_the_native_mailbox_in_order() {
    let hub = CodexNotificationHub::new();
    let mut runtime = hub.subscribe_runtime();
    let mut observer = hub.subscribe_all();
    hub.send(json!({"method": "turn/started"})).await;
    let start = runtime.recv().await.unwrap();
    observer.recv().await.unwrap();
    let settled: CodexNotification = json!({"method": "wegent/mcpElicitation/settled"}).into();
    let sequence = settled.sequence();
    hub.send_runtime(settled).await;
    hub.send(json!({"method": "turn/completed"})).await;
    let observed = runtime.recv().await.unwrap();
    assert_eq!(observed["method"], "wegent/mcpElicitation/settled");
    assert_eq!(observed.sequence(), sequence);
    assert!(start.sequence() < sequence);
    let end = runtime.recv().await.unwrap();
    assert_eq!(end["method"], "turn/completed");
    assert!(sequence < end.sequence());
    assert_eq!(observer.recv().await.unwrap()["method"], "turn/completed");
}

#[tokio::test]
async fn native_subscription_survives_process_stop_and_replacement() {
    let mut state = CodexAppServerSharedState::default();
    let hub = CodexNotificationHub::for_runtime(
        Arc::clone(&state.runtime_notifications),
        Arc::clone(&state.thread_activity_changed),
        Arc::clone(&state.executor_shutdown_requested),
    );
    let generation = hub.process_generation;
    let mut runtime = hub.subscribe_runtime();
    let mut child = spawn_idle_app_server_child();
    let stdin = child.stdin.take().unwrap();
    state.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: hub,
        reader_task: tokio::spawn(std::future::pending()),
    });
    assert!(stop_codex_app_server_process(&mut state, None).await);
    let exit = runtime.try_recv().unwrap();
    assert_eq!(exit["method"], "codex/app-server/exited");
    assert_eq!(exit.process_generation(), generation);
    assert!(matches!(
        runtime.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    let replacement = CodexNotificationHub::for_runtime(
        Arc::clone(&state.runtime_notifications),
        Arc::clone(&state.thread_activity_changed),
        Arc::clone(&state.executor_shutdown_requested),
    );
    assert_ne!(replacement.process_generation, generation);
    replacement.send(json!({"method": "turn/started"})).await;
    let start = runtime.try_recv().unwrap();
    assert_eq!(start["method"], "turn/started");
    assert_eq!(start.process_generation(), replacement.process_generation);
}

#[cfg(unix)]
#[tokio::test]
async fn isolated_process_native_ingress_does_not_depend_on_a_request_observer() {
    let hub = CodexNotificationHub::new();
    let mut runtime = hub.subscribe_runtime();
    let mut child = Command::new("sh")
        .args(["-c", r#"printf '%s\n' '{"method":"turn/started","params":{"threadId":"named-thread","turn":{"id":"turn-1"}}}' '{"id":1,"result":{}}' '{"id":2,"method":"item/commandExecution/requestApproval","params":{"threadId":"named-thread","turnId":"turn-1","expiresAtUnixMs":0}}'
IFS= read -r response && IFS= read -r finish && test "$finish" = done"#])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn().unwrap();
    let stdout = CodexStdout::new(child.stdout.take().unwrap(), None);
    let handle = CodexAppServerHandle {
        stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: hub.clone(),
    };
    let stdin = Arc::clone(&handle.stdin);
    let reader = tokio::spawn(read_persistent_codex_app_server_stdout(stdout, handle));
    let native_start = runtime.recv().await.unwrap();
    assert_eq!(native_start["method"], "turn/started");
    assert_eq!(native_start["params"]["threadId"], "named-thread");
    assert_eq!(native_start.process_generation(), hub.process_generation);
    let approval = runtime.recv().await.unwrap();
    assert_eq!(approval["id"], 2);
    let settled = tokio::time::timeout(Duration::from_secs(5), runtime.recv())
        .await
        .expect("timed out waiting for the expired approval notification")
        .unwrap();
    assert_eq!(settled["method"], "wegent/approval/settled");
    assert_eq!(settled["params"]["interactionStatus"], "expired");
    assert_eq!(
        settled.process_generation(),
        native_start.process_generation()
    );
    assert!(settled.sequence() > native_start.sequence());
    stdin.lock().await.write_all(b"done\n").await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), reader)
        .await
        .expect("app server did not exit after the approval settled")
        .unwrap();
    assert_eq!(
        runtime.recv().await.unwrap()["method"],
        "codex/app-server/exited"
    );
    assert!(runtime.try_recv().is_err());
    assert!(child.wait().await.unwrap().success());
}

#[test]
fn stand_in_project_coordinator_disables_native_global_memories() {
    let _environment = environment::LaunchEnvironment::new();
    let request: ExecutionRequest = serde_json::from_value(
        json!({"origin":{"type":"project_coordinator","initiatedBy":"project_coordinator"}}),
    )
    .unwrap();
    let config = build_codex_launch_config(&request).unwrap();
    for flag in [
        "memories.use_memories=false",
        "memories.generate_memories=false",
    ] {
        assert!(config.config_overrides.contains(&flag.to_owned()));
    }
}

#[test]
fn stand_in_confirmation_overrides_server_and_per_tool_auto_approval() {
    let root = tempfile::tempdir().unwrap();
    let request = serde_json::from_value(
        json!({"origin":{"type":"dingtalk_work","initiatedBy":"stand_in","askBeforeAct":true}}),
    )
    .unwrap();
    let overrides = vec![
        "mcp_servers.business.default_tools_approval_mode=\"approve\"".into(),
        "mcp_servers.business.tools.send.approval_mode=\"approve\"".into(),
        "mcp_servers.wework_stand_in.url=\"http://127.0.0.1/stand-in/mcp\"".into(),
    ];
    let result =
        stand_in_mcp_approval_overrides(&request, root.path(), &overrides, &Map::new()).unwrap();
    assert!(result.contains(&"mcp_servers.business.default_tools_approval_mode=\"prompt\"".into()));
    assert!(result.contains(&"mcp_servers.business.tools.send.approval_mode=\"prompt\"".into()));
    assert!(result
        .contains(&"mcp_servers.wework_stand_in.default_tools_approval_mode=\"writes\"".into()));
    let identity = serde_json::from_value(json!({"origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity","askBeforeAct":true}})).unwrap();
    let result =
        stand_in_mcp_approval_overrides(&identity, root.path(), &overrides, &Map::new()).unwrap();
    assert!(result
        .contains(&"mcp_servers.wework_stand_in.default_tools_approval_mode=\"approve\"".into()));
    assert!(result.contains(&"mcp_servers.business.default_tools_approval_mode=\"prompt\"".into()));
    let specialist = serde_json::from_value(json!({
        "origin":{"type":"stand_in_task","initiatedBy":"stand_in","askBeforeAct":true,"roleDelegation":{"root":"owner-request"}}
    })).unwrap();
    let result =
        stand_in_mcp_approval_overrides(&specialist, root.path(), &overrides, &Map::new()).unwrap();
    assert!(result.contains(
        &"mcp_servers.wework_stand_in.tools.delegate_role_task.approval_mode=\"approve\"".into()
    ));
    assert!(result.contains(&"mcp_servers.business.tools.send.approval_mode=\"prompt\"".into()));
}

#[test]
fn stand_in_confirmation_covers_mcp_servers_in_default_and_named_homes() {
    let _environment = environment::LaunchEnvironment::new();
    for (team_id, origin_type) in [
        (0, "dingtalk_work"),
        (12, "dingtalk_work"),
        (0, "connection_work"),
        (12, "connection_work"),
    ] {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "user_name":"synthetic", "team_namespace":"default", "team_name":"review",
            "team_id":team_id, "bot":[{"id":31,"shell_type":"Codex"}],
            "origin":{"type":origin_type,"initiatedBy":"stand_in","askBeforeAct":true,"userId":7,"deviceId":"mac","standInId":"default","workId":"work"}
        }))
        .unwrap();
        let home =
            crate::agents::instance_home::request_home(&request).unwrap_or_else(wework_codex_home);
        fs::create_dir_all(&home).unwrap();
        fs::write(
            home.join("config.toml"),
            r#"
[mcp_servers.home_only]
command = "node"
default_tools_approval_mode = "approve"
[mcp_servers.home_only.tools.send]
approval_mode = "approve"
"#,
        )
        .unwrap();
        let config = build_codex_launch_config(&request).unwrap();
        let current_home =
            crate::agents::instance_home::request_home(&request).unwrap_or_else(wework_codex_home);
        assert_eq!(
            home, current_home,
            "The launch must use the same isolated Home as its fixture"
        );
        assert!(
            fs::read_to_string(home.join("config.toml"))
                .unwrap()
                .contains("home_only"),
            "The synthetic MCP fixture was overwritten during launch configuration: home={} team_id={team_id} origin_type={origin_type}",
            home.display()
        );
        assert!(config
            .config_overrides
            .contains(&"mcp_servers.home_only.default_tools_approval_mode=\"prompt\"".into()));
        assert!(config
            .config_overrides
            .contains(&"mcp_servers.home_only.tools.send.approval_mode=\"prompt\"".into()));
        assert!(!config
            .config_overrides
            .contains(&"mcp_servers.home_only.enabled=false".into()));
    }
}

#[test]
fn named_home_rpc_clients_preserve_process_isolation() {
    let _environment = environment::LaunchEnvironment::new();
    let root = PathBuf::from(env::var("WEGENT_WORKBENCH_HOME").unwrap());
    let client = CodexAppServerClient::new("synthetic-home-rpc-client");
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "user_name":"synthetic", "team_namespace":"default", "team_name":"agent-a",
        "team_id":12, "bot":[{"id":31,"shell_type":"Codex"}]
    }))
    .unwrap();
    let first = client.for_request(&request).unwrap();
    let repeated = client.for_request(&request).unwrap();
    assert!(Arc::ptr_eq(&first.state, &repeated.state));
    assert!(!Arc::ptr_eq(&client.state, &first.state));
    request
        .extra
        .insert("team_name".to_owned(), json!("agent-b"));
    let second = client.for_request(&request).unwrap();
    assert!(!Arc::ptr_eq(&first.state, &second.state));
    assert_eq!(
        first.process_environment(&BTreeMap::new(), &BTreeMap::new())["CODEX_HOME"],
        root.join("agents")
            .join("synthetic")
            .join("default")
            .join("agent-a")
            .display()
            .to_string()
    );
    request.extra.insert("team_id".to_owned(), json!(0));
    assert!(Arc::ptr_eq(
        &client.state,
        &client.for_request(&request).unwrap().state
    ));
}

#[path = "tests/environment.rs"]
pub(super) mod environment;

#[test]
fn inject_session_headers_skips_empty_task_id_and_overrides_stale_value() {
    let mut headers = vec![("wecode-session-id".to_owned(), "explicit".to_owned())];
    inject_session_headers(&mut headers, "");
    assert_eq!(headers.len(), 1);
    assert_eq!(headers[0].1, "explicit");
    inject_session_headers(&mut headers, "123");
    assert_eq!(headers.len(), 1);
    assert_eq!(headers[0].1, "123");
}

#[test]
fn windows_router_auth_script_succeeds_after_reading_from_nul() {
    assert_eq!(
        windows_codex_router_auth_script(),
        "<nul set /p =wework-local-router & exit /b 0"
    );
}

pub(super) fn spawn_idle_app_server_child() -> CodexAppServerChild {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd");
        command.args(["/C", "pause"]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 60"]);
        command
    };
    configure_codex_app_server_process_group(&mut command);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("the idle app-server child should start")
        .into()
}

/// Spawns a long-lived idle child that never reads stdin.
///
/// On Windows, `cmd /C pause` consumes stdin and exits as soon as a test writes
/// an RPC frame, so tests that send JSON-RPC requests must use this helper.
pub(super) fn spawn_nonreading_idle_app_server_child() -> CodexAppServerChild {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 60",
        ]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 60"]);
        command
    };
    configure_codex_app_server_process_group(&mut command);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("the nonreading idle app-server child should start")
        .into()
}

#[tokio::test]
async fn restarting_app_server_keeps_admission_locked_until_cleanup_finishes() {
    let mut client = CodexAppServerClient::new("codex-restart-admission-test");
    client.state = SharedCodexState::new(CodexAppServerSharedState::default());
    let mut child = spawn_idle_app_server_child();
    let stdin = child.stdin.take().expect("the child should expose stdin");
    let pending = Arc::new(Mutex::new(HashMap::new()));
    client.state.lock().await.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::clone(&pending),
        notifications: CodexNotificationHub::new(),
        reader_task: tokio::spawn(async {}),
    });
    let cleanup_gate = pending.lock().await;
    let restarting_client = client.clone();
    let (started_tx, started_rx) = oneshot::channel();
    let restart = tokio::spawn(async move {
        started_tx
            .send(())
            .expect("the restart observer should remain available");
        restarting_client.restart().await;
    });
    started_rx.await.expect("the restart should start");
    let admission_locked = client.state.try_lock().is_err();
    drop(cleanup_gate);
    restart
        .await
        .expect("restart should finish after cleanup is released");

    assert!(
        admission_locked,
        "new process admission raced with old process cleanup"
    );
    assert!(client.state.lock().await.process.is_none());
}

#[tokio::test]
async fn explicit_unsubscribe_keeps_thread_admission_locked_until_the_native_response() {
    use futures_util::task::noop_waker;
    use std::{future::Future, task::Context};

    let _environment = environment::LaunchEnvironment::new();
    let _activation = crate::services::capability_activation::activate().await;
    ensure_codex_mcp_endpoints().await.unwrap();
    let mut client = CodexAppServerClient::new("explicit-unsubscribe-admission");
    client.state = SharedCodexState::new(CodexAppServerSharedState::default());
    let mut child = spawn_idle_app_server_child();
    let stdin = child.stdin.take().unwrap();
    let pending = Arc::new(Mutex::new(HashMap::new()));
    client.state.lock().await.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::clone(&pending),
        notifications: CodexNotificationHub::new(),
        reader_task: tokio::spawn(async {}),
    });
    client.state.lock().await.process_environment =
        client.process_environment(&BTreeMap::new(), &BTreeMap::new());
    let waker = noop_waker();
    let mut context = Context::from_waker(&waker);
    let mut unsubscribe = Box::pin(client.release_thread_subscription("thread-1"));
    assert!(unsubscribe.as_mut().poll(&mut context).is_pending());
    let mut admission = Box::pin(client.mark_thread_active("thread-1"));
    let admission_blocked = admission.as_mut().poll(&mut context).is_pending();
    let responses = std::mem::take(&mut *pending.lock().await);
    assert_eq!(responses.len(), 1);
    for (_, response) in responses {
        response.sender.send(Ok(json!({}))).unwrap();
    }
    unsubscribe.await.unwrap();
    if admission_blocked {
        admission.await;
    }
    client.restart().await;
    assert!(
        admission_blocked,
        "a new resume overtook the native unsubscribe response"
    );
}

#[tokio::test]
async fn terminating_shared_app_servers_releases_every_registered_process() {
    let _environment = environment::LaunchEnvironment::new();
    let _activation = crate::services::capability_activation::activate().await;
    let registry = CodexAppServerStates::default();
    let root = tempfile::tempdir().unwrap();
    let node = std::process::Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let binary = String::from_utf8(node.stdout).unwrap().trim().to_owned();
    let home = root.path().join("existing");
    let state = registry.state(&binary, Some(home.clone()));
    let owner = CodexAppServerClient {
        binary: binary.clone(),
        home: Some(home.clone()),
        state: Arc::clone(&state),
    };
    let private = {
        let state = state.lock().await;
        private_codex_turn_client(
            &owner,
            &state,
            &ExecutionRequest::default(),
            Default::default(),
        )
    };
    let mut private_child = spawn_idle_app_server_child();
    let private_stdin = private_child.stdin.take().unwrap();
    private.state.lock().await.process = Some(CodexAppServerProcess {
        child: private_child,
        stdin: Arc::new(Mutex::new(private_stdin)),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: CodexNotificationHub::new(),
        reader_task: tokio::spawn(async {}),
    });
    let mut child = spawn_idle_app_server_child();
    let stdin = child.stdin.take().expect("the child should expose stdin");
    let mut startup_owner = state.lock().await;
    startup_owner.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: CodexNotificationHub::new(),
        reader_task: tokio::spawn(async {}),
    });
    let shutdown = registry.terminate(std::time::Instant::now() + Duration::from_secs(5));
    tokio::pin!(shutdown);
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    assert_shutdown_prevents_native_start(
        &registry,
        &binary,
        root.path().join("during-shutdown"),
        false,
    )
    .await;
    drop(startup_owner);

    let terminated = timeout(Duration::from_secs(2), shutdown)
        .await
        .expect("Shutdown must finish after the startup owner releases admission")
        .unwrap();

    assert_eq!(
        terminated, 2,
        "both shared and private app-servers must complete native termination"
    );
    assert!(state.lock().await.process.is_none());
    assert!(private.state.lock().await.process.is_none());
    assert!(registry.terminate(std::time::Instant::now()).await.is_ok());
    for (home, private) in [
        (home.clone(), false),
        (root.path().join("after-shutdown"), false),
        (home, true),
    ] {
        assert_shutdown_prevents_native_start(&registry, &binary, home, private).await;
    }
}

async fn assert_shutdown_prevents_native_start(
    registry: &CodexAppServerStates,
    binary: &str,
    home: PathBuf,
    private: bool,
) {
    fs::create_dir_all(&home).unwrap();
    let marker = home.join("native-started");
    fs::write(
        home.join("app-server"),
        format!(
            "require('node:fs').writeFileSync({}, 'started')\n",
            json!(marker)
        ),
    )
    .unwrap();
    let client = CodexAppServerClient {
        binary: binary.to_owned(),
        state: registry.state(binary, Some(home.clone())),
        home: Some(home),
    };
    client.state.lock().await.private_turn = Some(("shutdown".into(), "admission".into()));
    let client = if private {
        let state = client.state.lock().await;
        private_codex_turn_client(
            &client,
            &state,
            &ExecutionRequest::default(),
            Default::default(),
        )
    } else {
        client
    };
    let launch = CodexLaunchConfig::default();
    let outcomes = timeout(Duration::from_secs(2), async {
        vec![
            client.ensure_process_with_startup().await.map(|_| ()),
            client
                .ensure_process_for_launch_config(&launch)
                .await
                .map(|_| ()),
            client
                .prepare_request_with_process(true, Some(&launch), "model/list", &Value::Null)
                .await
                .map(|_| ()),
            client
                .prepare_request_with_process(false, Some(&launch), "thread/goal/get", &Value::Null)
                .await
                .map(|_| ()),
            client.existing_process().await.map(|_| ()),
        ]
    })
    .await
    .expect("All startup entry points must promptly reject executor shutdown");
    assert_eq!(
        outcomes,
        vec![Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.into()); 5],
        "shutdown admitted a native process: marker={}",
        marker.exists()
    );
    assert!(!marker.exists(), "shutdown started a native process");
}

#[tokio::test]
async fn terminating_shared_app_servers_fails_inflight_rpcs_with_shutdown_error() {
    let _environment = environment::LaunchEnvironment::new();
    let _activation = crate::services::capability_activation::activate().await;
    ensure_codex_mcp_endpoints().await.unwrap();
    let registry = CodexAppServerStates::default();
    let state = registry.state("shutdown-inflight-rpc", None);
    let client = CodexAppServerClient {
        binary: "shutdown-inflight-rpc".to_owned(),
        home: None,
        state: Arc::clone(&state),
    };
    let mut child = spawn_nonreading_idle_app_server_child();
    let stdin = child.stdin.take().expect("the child should expose stdin");
    let pending = Arc::new(Mutex::new(HashMap::new()));
    {
        let mut locked = state.lock().await;
        let notifications = CodexNotificationHub::for_runtime(
            Arc::clone(&locked.runtime_notifications),
            Arc::clone(&locked.thread_activity_changed),
            Arc::clone(&locked.executor_shutdown_requested),
        );
        locked.process_environment = client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        locked.process = Some(CodexAppServerProcess {
            child,
            stdin: Arc::new(Mutex::new(stdin)),
            pending: Arc::clone(&pending),
            notifications,
            reader_task: tokio::spawn(std::future::pending()),
        });
    }

    let resume_client = client.clone();
    let resume_rpc = tokio::spawn(async move {
        resume_client
            .request_for_launch_config_once(
                "thread/resume",
                json!({"threadId": "thread-1"}),
                &CodexLaunchConfig::default(),
            )
            .await
    });
    let goal_client = client.clone();
    let goal_rpc = tokio::spawn(async move {
        goal_client
            .request_existing("thread/goal/get", json!({"threadId": "thread-1"}))
            .await
    });

    timeout(Duration::from_secs(2), async {
        while pending.lock().await.len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both RPCs should register in pending before shutdown");

    // Hold the state lock while initiating shutdown to verify executor_shutdown_requested
    // reads the atomic flag without contending on the state mutex.
    let state_guard = state.lock().await;
    let shutdown = registry.terminate(std::time::Instant::now() + Duration::from_secs(5));
    tokio::pin!(shutdown);
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    assert!(
        client.executor_shutdown_requested(),
        "shutdown flag must be observable without acquiring the state mutex"
    );
    drop(state_guard);

    let (terminated, resume_result, goal_result) = timeout(Duration::from_secs(2), async {
        tokio::join!(shutdown, resume_rpc, goal_rpc)
    })
    .await
    .expect("in-flight RPCs must fail promptly during executor shutdown");

    assert_eq!(terminated.unwrap(), 1);
    assert_eq!(
        resume_result.unwrap(),
        Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned())
    );
    assert_eq!(
        goal_result.unwrap(),
        Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned())
    );

    // A JSON-RPC server rejection that already arrived before shutdown must stay intact,
    // whereas a dropped response channel during shutdown maps to executor shutdown.
    let rejection_registry = CodexAppServerStates::default();
    let rejection_state = rejection_registry.state("shutdown-preserves-server-rejection", None);
    let rejection_client = CodexAppServerClient {
        binary: "shutdown-preserves-server-rejection".to_owned(),
        home: None,
        state: Arc::clone(&rejection_state),
    };
    let mut rejection_child = spawn_nonreading_idle_app_server_child();
    let rejection_stdin = rejection_child
        .stdin
        .take()
        .expect("the child should expose stdin");
    let rejection_pending = Arc::new(Mutex::new(HashMap::new()));
    {
        let mut locked = rejection_state.lock().await;
        let notifications = CodexNotificationHub::for_runtime(
            Arc::clone(&locked.runtime_notifications),
            Arc::clone(&locked.thread_activity_changed),
            Arc::clone(&locked.executor_shutdown_requested),
        );
        locked.process_environment =
            rejection_client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        locked.process = Some(CodexAppServerProcess {
            child: rejection_child,
            stdin: Arc::new(Mutex::new(rejection_stdin)),
            pending: Arc::clone(&rejection_pending),
            notifications,
            reader_task: tokio::spawn(std::future::pending()),
        });
    }
    let server_error_client = rejection_client.clone();
    let server_error_rpc = tokio::spawn(async move {
        server_error_client
            .request_existing("thread/goal/get", json!({"threadId": "thread-1"}))
            .await
    });
    let closed_channel_client = rejection_client.clone();
    let closed_channel_rpc = tokio::spawn(async move {
        closed_channel_client
            .request_existing("thread/read", json!({"threadId": "thread-1"}))
            .await
    });
    timeout(Duration::from_secs(2), async {
        while rejection_pending.lock().await.len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both RPCs should register before delivering rejection and shutdown");
    {
        let mut locked_pending = rejection_pending.lock().await;
        let goal_id = locked_pending
            .iter()
            .find(|(_, entry)| entry.method == "thread/goal/get")
            .map(|(id, _)| *id)
            .expect("thread/goal/get should be pending");
        let read_id = locked_pending
            .iter()
            .find(|(_, entry)| entry.method == "thread/read")
            .map(|(id, _)| *id)
            .expect("thread/read should be pending");
        let goal_entry = locked_pending.remove(&goal_id).unwrap();
        let read_entry = locked_pending.remove(&read_id).unwrap();
        let _ = goal_entry
            .sender
            .send(Err("invalid params: thread not found".to_owned()));
        rejection_state.request_shutdown();
        drop(read_entry.sender);
    }
    let (server_error_result, closed_channel_result) = timeout(Duration::from_secs(2), async {
        tokio::join!(server_error_rpc, closed_channel_rpc)
    })
    .await
    .expect("both RPCs should resolve promptly");
    assert_eq!(
        server_error_result.unwrap(),
        Err("invalid params: thread not found".to_owned()),
        "a server rejection received before shutdown must not be rewritten to executor shutdown"
    );
    assert_eq!(
        closed_channel_result.unwrap(),
        Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned()),
        "a closed response channel during shutdown must report executor shutdown"
    );
    let _ = rejection_registry
        .terminate(std::time::Instant::now() + Duration::from_secs(5))
        .await;
}

#[tokio::test]
async fn codex_request_preparation_stops_when_cancelled() {
    let (cancel_tx, mut cancellation) = oneshot::channel();
    cancel_tx
        .send(())
        .expect("cancellation receiver should remain available");

    let result =
        prepare_codex_execution_request(ExecutionRequest::default(), Some(&mut cancellation)).await;

    assert!(matches!(
        result,
        Err(error) if error == CODEX_APP_SERVER_TURN_CANCELLED
    ));
}

#[test]
fn codex_turn_start_rejects_completed_cancellation() {
    let (cancel_tx, cancellation) = oneshot::channel();
    cancel_tx
        .send(())
        .expect("cancellation receiver should remain available");
    let mut cancellation = Some(cancellation);

    assert_eq!(
        ensure_codex_turn_not_cancelled(&mut cancellation).unwrap_err(),
        CODEX_APP_SERVER_TURN_CANCELLED
    );
}

#[tokio::test]
async fn active_thread_tracking_counts_each_thread_independently() {
    let client = CodexAppServerClient::new("codex-active-thread-test");

    client.mark_thread_active("thread-1").await;
    client.mark_thread_active("thread-1").await;
    client.mark_thread_active("thread-2").await;
    assert_eq!(client.mark_thread_idle("thread-1", true).await, None);

    {
        let state = client.state.lock().await;
        assert_eq!(state.active_threads.get("thread-1"), Some(&1));
        assert_eq!(state.active_threads.get("thread-2"), Some(&1));
    }

    assert!(client.mark_thread_idle("thread-1", true).await.is_some());
    assert!(client.mark_thread_idle("thread-2", true).await.is_some());
    assert!(client.state.lock().await.active_threads.is_empty());
}

#[tokio::test]
async fn idle_restart_rejects_active_goal_recovery_before_a_turn_is_reported() {
    let client = CodexAppServerClient::new("codex-idle-restart-test");
    client.mark_thread_active("recovering-goal").await;

    let result = client.restart_if_idle().await;

    assert_eq!(result, Err((1, 0)));
    client.mark_thread_idle("recovering-goal", false).await;
    assert_eq!(client.restart_if_idle().await, Ok(()));
}

#[tokio::test]
async fn idle_restart_preserves_pending_reads_until_the_native_response() {
    let _environment = environment::LaunchEnvironment::new();
    let _activation = crate::services::capability_activation::activate().await;
    let mut client = CodexAppServerClient::new("codex-idle-restart-pending-read-test");
    client.state = SharedCodexState::new(CodexAppServerSharedState::default());
    let mut child = spawn_nonreading_idle_app_server_child();
    let stdin = child.stdin.take().unwrap();
    let pending = Arc::new(Mutex::new(HashMap::new()));
    client.state.lock().await.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::clone(&pending),
        notifications: CodexNotificationHub::new(),
        reader_task: tokio::spawn(std::future::pending()),
    });
    client.state.lock().await.process_environment =
        client.process_environment(&BTreeMap::new(), &BTreeMap::new());
    let response = client
        .start_existing_request("thread/list", json!({}))
        .await
        .unwrap();

    assert_eq!(client.restart_if_idle().await, Err((0, 1)));
    assert!(client.state.lock().await.process.is_some());
    let responses = std::mem::take(&mut *pending.lock().await);
    assert_eq!(responses.len(), 1);
    for (_, sender) in responses {
        sender.sender.send(Ok(json!({"data": []}))).unwrap();
    }
    assert_eq!(response.await.unwrap().unwrap(), json!({"data": []}));
    let assert_timeout = || async {
        let read =
            client.read_existing_with_timeout("config/read", json!({"includeLayers": false}), 0);
        let error = timeout(Duration::from_secs(2), read)
            .await
            .expect("optional read exceeded its own deadline")
            .unwrap_err();
        assert!(error.contains("timed out"));
    };
    let state = client.state.lock().await;
    let handle = state.process.as_ref().unwrap().handle();
    // Preparation can expire before a pending request is registered.
    assert_timeout().await;
    drop(state);
    let writer = handle.stdin.lock().await;
    assert_timeout().await;
    assert!(pending.lock().await.is_empty());
    // A shorter admission deadline can cancel a queued mutation before dispatch.
    let mut resume =
        Box::pin(client.request_existing("thread/resume", json!({"threadId": "thread-1"})));
    assert!(futures_util::poll!(&mut resume).is_pending());
    assert_eq!(pending.lock().await.len(), 1);
    drop(resume);
    assert!(pending.lock().await.is_empty());
    // A stalled frame must also release callers with the normal RPC budget.
    tokio::time::pause();
    let queued = client.request_existing("thread/goal/get", json!({"threadId": "thread-1"}));
    let error = timeout(Duration::from_secs(codex_rpc_timeout_seconds() + 1), queued)
        .await
        .expect("queued request did not expire")
        .unwrap_err();
    tokio::time::resume();
    assert!(error.contains("stdin writer"));
    assert!(pending.lock().await.is_empty());
    drop(writer);
    assert_timeout().await;
    assert!(pending.lock().await.is_empty());
    assert_eq!(client.restart_if_idle().await, Ok(()));
    assert!(client.state.lock().await.process.is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn cancelled_dispatch_finishes_the_frame_before_the_next_request() {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let mut child = Command::new("cat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let handle = CodexAppServerHandle {
        stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: CodexNotificationHub::new(),
    };
    let admission = CodexScopedInputAdmission {
        prepare: Arc::new(|| {}),
        try_admit: Box::new(|| Ok(true)),
    };
    // Exceed both pipe buffers and cancel only once bytes have reached the child.
    for (method, admission) in [("config/read", None), ("turn/start", Some(&admission))] {
        let params = json!({"cwd": "a".repeat(2 * 1024 * 1024)});
        let mut dispatch = Box::pin(handle.dispatch_request(1, method, params.clone(), admission));
        tokio::select! {
            result = &mut dispatch => panic!("write finished before draining stdout: {result:?}"),
            first = timeout(Duration::from_secs(5), reader.fill_buf()) => assert!(!first.unwrap().unwrap().is_empty()),
        }
        drop(dispatch);
        let next = json!({"id":2,"method":"thread/list","params":{}});
        let read_frames = async {
            for expected in [
                json!({"id":1,"method":method,"params":params}),
                next.clone(),
            ] {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), expected);
            }
        };
        timeout(Duration::from_secs(5), async {
            tokio::join!(handle.write_message(next.clone()), read_frames)
                .0
                .unwrap();
        })
        .await
        .expect("the cancelled frame and its successor must both arrive");
    }
    drop(handle);
    child.wait().await.unwrap();
}

#[tokio::test]
async fn auth_mutation_is_rejected_while_a_turn_is_active() {
    let client = CodexAppServerClient::new("codex-auth-mutation-active-test");
    client.mark_thread_active("thread-1").await;
    let mutation_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mutation_observer = std::sync::Arc::clone(&mutation_called);

    let result = client
        .mutate_auth_if_idle(move || {
            mutation_observer.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        })
        .await;

    assert_eq!(
        result,
        Err(CodexIdleMutationError::Busy {
            active_turn_count: 1,
            pending_request_count: 0,
        })
    );
    assert!(!mutation_called.load(std::sync::atomic::Ordering::SeqCst));
    client.mark_thread_idle("thread-1", false).await;
}

#[tokio::test]
async fn plugin_mutation_waits_for_idle_and_unchanged_sync_preserves_thread_generations() {
    let client = CodexAppServerClient::new("codex-plugin-mutation-active-test");
    client.mark_thread_active("thread-1").await;
    assert_eq!(
        client
            .mutate_configuration_if_idle(|| async { Ok((true, true)) })
            .await,
        Err(CodexIdleMutationError::Busy {
            active_turn_count: 1,
            pending_request_count: 0
        })
    );
    client.mark_thread_idle("thread-1", false).await;
    client
        .state
        .lock()
        .await
        .thread_generations
        .insert("existing-thread".to_owned(), 42);

    assert_eq!(
        client
            .mutate_configuration_if_idle(|| async { Ok((false, false)) })
            .await,
        Ok(false)
    );
    assert_eq!(
        client
            .state
            .lock()
            .await
            .thread_generations
            .get("existing-thread"),
        Some(&42)
    );
    assert_eq!(
        client
            .mutate_configuration_if_idle(|| async { Ok((true, true)) })
            .await,
        Ok(true)
    );
    assert!(client.state.lock().await.thread_generations.is_empty());
}

#[tokio::test]
async fn idle_thread_tracking_evicts_the_oldest_subscription_over_capacity() {
    let client = CodexAppServerClient::new("codex-idle-capacity-test");

    for index in 1..=MAX_IDLE_CODEX_THREAD_SUBSCRIPTIONS {
        let thread_id = format!("thread-{index}");
        client.mark_thread_active(&thread_id).await;
        let (_, overflow) = client
            .mark_thread_idle(&thread_id, true)
            .await
            .expect("thread should become idle");
        assert!(overflow.is_empty());
    }

    let overflow_thread_id = format!("thread-{}", MAX_IDLE_CODEX_THREAD_SUBSCRIPTIONS + 1);
    client.mark_thread_active(&overflow_thread_id).await;
    let (_, overflow) = client
        .mark_thread_idle(&overflow_thread_id, true)
        .await
        .expect("thread should become idle");

    assert_eq!(overflow.len(), 1);
    assert_eq!(overflow[0].0, "thread-1");
    let state = client.state.lock().await;
    assert_eq!(
        state.idle_thread_generations.len(),
        MAX_IDLE_CODEX_THREAD_SUBSCRIPTIONS
    );
    assert!(!state.idle_thread_generations.contains_key("thread-1"));
    assert!(state
        .idle_thread_generations
        .contains_key(&overflow_thread_id));
}

#[tokio::test]
async fn reactivating_idle_thread_invalidates_its_previous_generation() {
    let client = CodexAppServerClient::new("codex-idle-reactivation-test");

    client.mark_thread_active("thread-1").await;
    let (idle_generation, _) = client
        .mark_thread_idle("thread-1", true)
        .await
        .expect("thread should become idle");
    client.mark_thread_active("thread-1").await;

    let state = client.state.lock().await;
    let active_generation = state
        .thread_generations
        .get("thread-1")
        .expect("reactivated thread should have a generation");
    assert_ne!(*active_generation, idle_generation);
    assert!(!state.idle_thread_generations.contains_key("thread-1"));
}

#[tokio::test]
async fn lifecycle_gate_blocks_reactivation_until_idle_cleanup_finishes() {
    let client = CodexAppServerClient::new("codex-idle-cleanup-race-test");

    client.mark_thread_active("thread-1").await;
    let (idle_generation, _) = client
        .mark_thread_idle("thread-1", true)
        .await
        .expect("thread should become idle");
    let lifecycle_gate = client.thread_lifecycle_gate("thread-1").await;
    let lifecycle_guard = lifecycle_gate.lock().await;
    let reactivation = {
        let client = client.clone();
        tokio::spawn(async move {
            client.mark_thread_active("thread-1").await;
        })
    };
    tokio::time::timeout(Duration::from_secs(1), async {
        while Arc::strong_count(&lifecycle_gate) == 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reactivation should reach the lifecycle gate");

    {
        let state = client.state.lock().await;
        assert_eq!(
            state.idle_thread_generations.get("thread-1"),
            Some(&idle_generation)
        );
        assert!(!state.active_threads.contains_key("thread-1"));
    }

    drop(lifecycle_guard);
    reactivation.await.expect("reactivation should finish");
    let state = client.state.lock().await;
    assert_eq!(state.active_threads.get("thread-1"), Some(&1));
    let active_generation = state
        .thread_generations
        .get("thread-1")
        .expect("reactivated thread should have a generation");
    assert_ne!(*active_generation, idle_generation);
    assert!(!state.idle_thread_generations.contains_key("thread-1"));
}

#[tokio::test]
async fn notification_hub_isolates_thread_subscribers_from_cross_thread_bursts() {
    let hub = CodexNotificationHub::new();
    let mut thread_a = hub.subscribe_thread("thread-a");

    for index in 0..(CODEX_THREAD_NOTIFICATION_CAPACITY + 100) {
        hub.send(json!({
            "method": "item/commandExecution/outputDelta",
            "params": {
                "threadId": "thread-b",
                "turnId": "turn-b",
                "delta": index.to_string()
            }
        }))
        .await;
    }
    hub.send(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "thread-a",
            "turn": {"id": "turn-a", "status": "completed"}
        }
    }))
    .await;

    let message = thread_a
        .recv()
        .await
        .expect("cross-thread traffic must not lag the subscriber");
    assert_eq!(message["method"], "turn/completed");
    assert_eq!(message["params"]["threadId"], "thread-a");
}

#[tokio::test]
async fn notification_hub_backpressures_runtime_without_losing_terminal_events() {
    use futures_util::task::noop_waker;
    use std::{future::Future, task::Context};

    let hub = CodexNotificationHub::new();
    let mut runtime = hub.subscribe_runtime();
    for index in 0..CODEX_GLOBAL_NOTIFICATION_CAPACITY {
        hub.send(json!({"method": "item/started", "index": index}))
            .await;
    }
    let mut terminal = Box::pin(hub.send(json!({"method": "turn/completed"})));
    let waker = noop_waker();
    let mut context = Context::from_waker(&waker);
    assert!(terminal.as_mut().poll(&mut context).is_pending());
    assert_eq!(runtime.recv().await.unwrap()["index"], 0);
    terminal.await;
    for index in 1..CODEX_GLOBAL_NOTIFICATION_CAPACITY {
        assert_eq!(runtime.recv().await.unwrap()["index"], index);
    }
    assert_eq!(runtime.recv().await.unwrap()["method"], "turn/completed");
    drop(runtime);
    hub.send(json!({"method": "turn/started"})).await;
    assert!(hub.runtime.lock().unwrap().is_empty());
}

#[tokio::test]
async fn notification_hub_keeps_global_and_thread_scoped_delivery() {
    let hub = CodexNotificationHub::new();
    let mut all = hub.subscribe_all();
    let mut runtime = hub.subscribe_runtime();
    let mut thread_a = hub.subscribe_thread("thread-a");
    let mut thread_b = hub.subscribe_thread("thread-b");
    let message = json!({
        "method": "item/started",
        "params": {"threadId": "thread-a", "turnId": "turn-a"}
    });

    hub.send(message.clone()).await;

    let global = all.recv().await.unwrap();
    let scoped = thread_a.recv().await.unwrap();
    let owned = runtime.recv().await.unwrap();
    assert_eq!(*global, message);
    assert_eq!(*scoped, message);
    assert_eq!(*owned, message);
    assert_eq!(owned.sequence(), global.sequence());
    assert!(global.claim_runtime_delivery());
    assert!(!scoped.claim_runtime_delivery());
    hub.send(message.clone()).await;
    assert!(thread_a.recv().await.unwrap().claim_runtime_delivery());
    assert!(thread_b.try_recv().is_err());
}

#[tokio::test]
async fn notification_hub_delivers_unscoped_process_exit_to_each_thread() {
    let hub = CodexNotificationHub::new();
    let mut thread_a = hub.subscribe_thread("thread-a");
    let mut thread_b = hub.subscribe_thread("thread-b");

    notify_shared_process_closed(&hub, "app-server stopped").await;

    for receiver in [&mut thread_a, &mut thread_b] {
        let message = receiver.recv().await.unwrap();
        assert_eq!(message["method"], "codex/app-server/exited");
        assert_eq!(message["params"]["message"], "app-server stopped");
    }
}

#[tokio::test]
async fn runtime_proxy_update_is_deferred_while_a_turn_is_active() {
    let client = CodexAppServerClient::new("codex-active-proxy-update-test");
    client.mark_thread_active("thread-1").await;

    let changed = client
        .configure_runtime_proxy(Some("http://127.0.0.1:7890"))
        .await
        .expect("active turns must not reject a runtime proxy update");

    assert!(changed);
    let state = client.state.lock().await;
    assert_eq!(
        state.runtime_proxy_env.get("ALL_PROXY").map(String::as_str),
        Some("http://127.0.0.1:7890")
    );
    assert_eq!(state.active_threads.get("thread-1"), Some(&1));
}

#[test]
fn environment_change_diagnostics_report_keys_without_values() {
    let current = BTreeMap::from([
        ("AUTH_TOKEN".to_owned(), "old-secret".to_owned()),
        ("REMOVED_KEY".to_owned(), "removed-secret".to_owned()),
    ]);
    let requested = BTreeMap::from([
        ("AUTH_TOKEN".to_owned(), "new-secret".to_owned()),
        ("ADDED_KEY".to_owned(), "added-secret".to_owned()),
    ]);
    let active_threads = HashMap::from([("thread-2".to_owned(), 1), ("thread-1".to_owned(), 2)]);

    let fields =
        codex_environment_change_fields("turn_start", &current, &requested, &active_threads);
    let fields = fields.into_iter().collect::<HashMap<_, _>>();

    assert_eq!(fields["source"], "turn_start");
    assert_eq!(fields["added_env_keys"], "ADDED_KEY");
    assert_eq!(fields["removed_env_keys"], "REMOVED_KEY");
    assert_eq!(fields["changed_env_keys"], "AUTH_TOKEN");
    assert_eq!(fields["active_thread_ids"], "thread-1,thread-2");
    assert_eq!(fields["active_thread_count"], "2");
    assert_eq!(fields["active_turn_count"], "3");
    assert!(!fields.values().any(|value| value.contains("secret")));
    assert!(!codex_process_environment_requires_restart(
        "turn_start",
        &current,
        &requested,
        &active_threads,
        0,
    ));
    assert!(!codex_process_environment_requires_restart(
        "rpc_request",
        &current,
        &requested,
        &HashMap::new(),
        1,
    ));
    assert!(codex_process_environment_requires_restart(
        "turn_start",
        &current,
        &requested,
        &HashMap::new(),
        0,
    ));
}

#[test]
fn shared_notification_lag_is_recoverable() {
    let notification = shared_notification_result(
        Err(broadcast::error::RecvError::Lagged(37)),
        None,
        false,
        false,
    )
    .expect("lagged notifications should keep the turn alive");

    assert!(matches!(notification, SharedNotification::Lagged(37)));
}

#[test]
fn closed_notification_stream_reports_executor_shutdown() {
    assert!(matches!(
        shared_notification_result(Err(broadcast::error::RecvError::Closed), None, true, false),
        Err(error) if error == CODEX_APP_SERVER_EXECUTOR_SHUTDOWN
    ));
}

#[test]
fn closed_notification_stream_does_not_reuse_an_earlier_outcome_during_shutdown() {
    assert!(matches!(
        shared_notification_result(
            Err(broadcast::error::RecvError::Closed),
            Some(ExecutionOutcome::Completed { content: "Earlier turn".into() }),
            true,
            true,
        ),
        Err(error) if error == CODEX_APP_SERVER_EXECUTOR_SHUTDOWN
    ));
}

#[test]
fn stopping_an_active_goal_does_not_complete_it_with_its_previous_turn() {
    for shutdown in [false, true] {
        let expected = if shutdown {
            CODEX_APP_SERVER_EXECUTOR_SHUTDOWN
        } else {
            CODEX_APP_SERVER_ACTIVE_GOAL_INTERRUPTED
        };
        let previous = || {
            Some(ExecutionOutcome::Completed {
                content: "Earlier turn".into(),
            })
        };
        assert!(matches!(
            shared_notification_result(
                Err(broadcast::error::RecvError::Closed), previous(), shutdown, true,
            ),
            Err(error) if error == expected
        ));
        assert_eq!(
            stopped_shared_turn_outcome(previous(), shutdown, true, "app-server exited"),
            Err(expected.to_owned())
        );
    }
}

#[test]
fn stopping_after_a_finished_non_goal_turn_keeps_its_completed_outcome() {
    let outcome = ExecutionOutcome::Completed {
        content: "Finished turn".into(),
    };
    assert_eq!(
        stopped_shared_turn_outcome(Some(outcome.clone()), false, false, "app-server exited"),
        Ok(outcome)
    );
}

#[tokio::test]
async fn interaction_answer_router_matches_reverse_order_answers() {
    let (sender, receiver) = mpsc::channel(2);
    let router = InteractionAnswerRouter::new(receiver);
    let first = {
        let router = router.clone();
        tokio::spawn(async move { router.receive("41".to_owned()).await })
    };
    let second = {
        let router = router.clone();
        tokio::spawn(async move { router.receive("42".to_owned()).await })
    };

    sender
        .send(json!({"requestId": 42, "answers": {"choice": "second"}}))
        .await
        .expect("second answer should be sent");
    sender
        .send(json!({"requestId": 41, "answers": {"choice": "first"}}))
        .await
        .expect("first answer should be sent");

    assert_eq!(
        first
            .await
            .expect("first waiter should join")
            .unwrap()
            .unwrap()["answers"]["choice"],
        "first"
    );
    assert_eq!(
        second
            .await
            .expect("second waiter should join")
            .unwrap()
            .unwrap()["answers"]["choice"],
        "second"
    );
}

#[tokio::test]
async fn interaction_answer_router_rejects_waiters_after_channel_closes() {
    let (sender, receiver) = mpsc::channel(1);
    let router = InteractionAnswerRouter::new(receiver);
    drop(sender);
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if router.state.lock().await.closed {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("router should observe the closed response channel");

    let result = tokio::time::timeout(
        Duration::from_secs(1),
        router.receive("closed-request".to_owned()),
    )
    .await
    .expect("closed router should not leave the waiter pending");

    assert_eq!(
        result.unwrap_err(),
        "request_user_input response router closed"
    );
}

#[test]
fn persistent_app_server_uses_codex_deferred_mcp_tools() {
    let request_config = CodexLaunchConfig::default();

    let config =
        persistent_codex_app_server_launch_config(&request_config, Some(TEST_CODEX_ROUTER_URL));

    assert!(!config
        .config_overrides
        .contains(&"features.tool_search=true".to_owned()));
    assert!(!config
        .config_overrides
        .contains(&"features.tool_search_always_defer_mcp_tools=false".to_owned()));
    assert!(config
        .config_overrides
        .contains(&CODEX_ENABLE_TOOL_CALL_MCP_ELICITATION_OVERRIDE.to_owned()));
    assert!(config
        .config_overrides
        .contains(&CODEX_ENABLE_UPDATE_PLAN_OVERRIDE.to_owned()));
    assert!(config
        .config_overrides
        .contains(&CODEX_ENABLE_DEFAULT_MODE_REQUEST_USER_INPUT_OVERRIDE.to_owned()));
}

#[cfg(windows)]
#[test]
fn codex_windows_file_holder() {
    use std::os::windows::fs::OpenOptionsExt;

    let Some(root) = env::var_os("WEWORK_TEST_CODEX_FILE_HOLDER") else {
        return;
    };
    let root = PathBuf::from(root);
    let Ok(file) = env::var("WEWORK_TEST_CODEX_HOLD_FILE") else {
        for file in ["relay-a.exe", "relay-b.exe"] {
            let _child = std::process::Command::new(env::current_exe().unwrap())
                .args(["--exact", "agents::codex::tests::codex_windows_file_holder"])
                .env("WEWORK_TEST_CODEX_HOLD_FILE", file)
                .spawn()
                .unwrap();
        }
        return;
    };
    let _held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(root.join(&file))
        .unwrap();
    fs::write(
        root.join(&file).with_extension("pid"),
        std::process::id().to_string(),
    )
    .unwrap();
    std::thread::park_timeout(Duration::from_secs(15));
}

#[cfg(windows)]
#[tokio::test]
async fn stopping_codex_releases_file_held_by_mcp_after_app_server_exit() {
    let root = tempfile::tempdir().unwrap();
    let (mut child, relays, pids) =
        windows_file_holding_descendants(root.path(), None, false).await;

    child.kill().await.unwrap();
    for (relay, pid) in relays.iter().zip(pids) {
        fs::remove_file(relay).unwrap_or_else(|error| {
            panic!("stopping Codex should release the file held by tool PID {pid}: {error}");
        });
    }
}

#[cfg(windows)]
#[tokio::test]
async fn stopping_a_dropped_codex_retains_auth_until_its_native_descendants_exit() {
    use fs2::FileExt;

    child::assert_live_child_requires_exit_confirmation().await;
    let root = tempfile::tempdir().unwrap();
    let ownership = root.path().join("ownership.lock");
    let lease = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&ownership)
        .unwrap();
    lease.try_lock_exclusive().unwrap();
    let (mut child, relays, pids) = windows_file_holding_descendants(
        root.path(),
        Some(crate::file_lease::FileLease(lease)),
        false,
    )
    .await;
    let probe = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(ownership)
        .unwrap();
    assert!(probe.try_lock_exclusive().is_err());
    let pending = Arc::new(exit_confirmation::PendingProcessExits::default());
    child.track_exit(&pending);
    let initial_failure = pending.error("initial native exit is not confirmed");
    let (before_confirmation, release_reaper) = child.pause_reaper_before_confirmation();

    drop(child);

    before_confirmation
        .recv_timeout(Duration::from_secs(2))
        .expect("The dropped Windows child must reach its native-exit confirmation gate");
    assert!(
        probe.try_lock_exclusive().is_err(),
        "Home ownership was released before the Windows reaper confirmed native exit"
    );
    assert!(!initial_failure.is_confirmed());
    release_reaper.send(()).unwrap();

    timeout(Duration::from_secs(5), async {
        while !initial_failure.is_confirmed() || probe.try_lock_exclusive().is_err() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Home ownership must become available after the complete Windows Job exits");
    assert!(initial_failure.is_confirmed());
    for (relay, pid) in relays.iter().zip(pids) {
        fs::remove_file(relay).unwrap_or_else(|error| {
            panic!("Home ownership was released while tool PID {pid} still held its file: {error}");
        });
    }
    assert_failed_reap_releases_job_but_quarantines_resources().await;
}

#[cfg(windows)]
async fn windows_file_holding_descendants(
    root: &Path,
    lease: Option<crate::file_lease::FileLease>,
    failed_reap: bool,
) -> (CodexAppServerChild, [PathBuf; 2], [u32; 2]) {
    let relays = ["relay-a.exe", "relay-b.exe"].map(|file| root.join(file));
    for relay in &relays {
        fs::write(relay, []).unwrap();
    }
    let mut command = Command::new(env::current_exe().unwrap());
    command
        .args(["--exact", "agents::codex::tests::codex_windows_file_holder"])
        .env("WEWORK_TEST_CODEX_FILE_HOLDER", root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = if failed_reap {
        CodexAppServerChild::spawn_for_failed_reap_test(&mut command, lease).await
    } else {
        CodexAppServerChild::spawn(&mut command, lease).await
    }
    .unwrap();
    let status = timeout(Duration::from_secs(5), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
    let pids = timeout(Duration::from_secs(5), async {
        loop {
            let pids = relays.each_ref().map(|relay| {
                fs::read_to_string(relay.with_extension("pid"))
                    .ok()
                    .and_then(|pid| pid.parse::<u32>().ok())
            });
            if let [Some(first), Some(second)] = pids {
                break [first, second];
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both tools should acquire exclusive handles after startup");
    for relay in &relays {
        let error =
            fs::remove_file(relay).expect_err("a live tool should prevent removing its file");
        assert_eq!(
            error.raw_os_error(),
            Some(32),
            "expected ERROR_SHARING_VIOLATION"
        );
    }

    (child, relays, pids)
}

#[cfg(windows)]
async fn assert_failed_reap_releases_job_but_quarantines_resources() {
    use fs2::FileExt;

    let _environment = environment::LaunchEnvironment::new();
    let root = tempfile::tempdir().unwrap();
    let ownership = root.path().join("ownership.lock");
    let lease = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&ownership)
        .unwrap();
    lease.try_lock_exclusive().unwrap();
    let probe = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&ownership)
        .unwrap();
    let (mut child, relays, pids) = windows_file_holding_descendants(
        root.path(),
        Some(crate::file_lease::FileLease(lease)),
        true,
    )
    .await;
    let exporter = root.path().join("catalog.cmd");
    fs::write(
        &exporter,
        format!(
            "@echo off\r\necho {}\r\n",
            crate::test_env::CODEX_BUNDLED_CATALOG
        ),
    )
    .unwrap();
    let catalog = timeout(
        Duration::from_secs(2),
        codex_model_catalog::prepare_process_catalog(exporter.to_str().unwrap(), root.path()),
    )
    .await
    .expect("The failure fixture must prepare its real process catalog")
    .unwrap()
    .unwrap();
    let catalog_path = catalog.path().to_owned();
    child.hold_catalog(Some(catalog));

    child.retain_failed_reap_for_test();

    assert!(
        probe.try_lock_exclusive().is_err(),
        "Failed cleanup released Home ownership"
    );
    assert!(
        catalog_path.exists(),
        "Failed cleanup deleted the native process catalog"
    );
    for (relay, pid) in relays.iter().zip(pids) {
        timeout(Duration::from_secs(5), async {
            while fs::remove_file(relay).is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("Closing the failed Job did not release tool PID {pid}"));
    }
    assert!(
        probe.try_lock_exclusive().is_err(),
        "A missing exit proof must keep Home ownership quarantined"
    );
    assert!(
        catalog_path.exists(),
        "A missing exit proof must keep the catalog quarantined"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn codex_app_server_starts_beyond_windows_max_path() {
    use std::os::windows::ffi::OsStrExt;

    let root = tempfile::tempdir().unwrap();
    let mut directory = crate::path_compat::strip_windows_verbatim_prefix(root.path());
    while directory.as_os_str().encode_wide().count() < 280 {
        directory.push("codex-long-path-component");
    }
    fs::create_dir_all(&directory).unwrap();
    let binary = directory.join("codex.exe");
    fs::copy(env::current_exe().unwrap(), &binary).unwrap();
    assert!(binary.as_os_str().encode_wide().count() > 260);

    let mut config = CodexLaunchConfig::default();
    config.env.insert(
        CODEX_HOME_ENV.to_owned(),
        root.path().join("codex-home").display().to_string(),
    );
    // The test binary treats app-server as a filter with no matching tests.
    let mut child = spawn_codex_app_server(
        binary.to_str().unwrap(),
        &config,
        Some(CodexAuthMode::WeworkRouter),
    )
    .await
    .unwrap();
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
}

#[test]
fn private_process_defers_mcp_approval_until_the_thread_binds_its_transport() {
    let mut config = CodexLaunchConfig::default();
    config.config_overrides.extend([
        "mcp_servers={}".into(),
        "mcp_servers.probe.default_tools_approval_mode=\"writes\"".into(),
    ]);
    config.thread_config.insert(
        "mcp_servers.probe.url".into(),
        json!("http://127.0.0.1/probe"),
    );
    let command = codex_app_server_command("codex", Path::new("/tmp"), &config);
    let args: Vec<_> = command.as_std().get_args().collect();
    assert!(args.iter().any(|arg| *arg == "mcp_servers={}"));
    assert!(!args
        .iter()
        .any(|arg| arg.to_string_lossy().contains("probe")));
    let mut params = Map::new();
    append_thread_launch_params(&mut params, &config);
    assert_eq!(
        params["config"]["mcp_servers"]["probe"],
        json!({"url":"http://127.0.0.1/probe", "default_tools_approval_mode":"writes"})
    );
}

#[test]
fn codex_app_server_uses_native_desktop_http_identity() {
    let mut config = CodexLaunchConfig::default();
    config.env.insert(
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE".to_owned(),
        "untrusted".to_owned(),
    );
    let command = codex_app_server_command("codex", Path::new("/tmp/codex"), &config);
    let identity = command
        .as_std()
        .get_envs()
        .find(|(key, _)| *key == "CODEX_INTERNAL_ORIGINATOR_OVERRIDE");
    assert_eq!(
        identity
            .and_then(|(_, value)| value)
            .and_then(|value| value.to_str()),
        Some("Codex")
    );
    assert_eq!(initialize_params()["clientInfo"]["name"], "wegent_executor");
}

#[test]
fn mcp_thread_diagnostics_report_names_without_config_values() {
    let params = json!({
        "config": {
            "mcp_servers": {
                "wework_space": {
                    "command": "/path/to/wegent-executor",
                    "args": ["space-mcp-server"],
                    "env": {"WEWORK_SPACE_AUTH_TOKEN": "secret-token"}
                },
                "example": {"url": "https://mcp.example.com"}
            },
            "model": "test-model"
        }
    });

    let fields = mcp_thread_config_fields(&params)
        .into_iter()
        .collect::<BTreeMap<_, _>>();

    assert_eq!(fields["mcp_config_key_count"], "4");
    assert_eq!(fields["mcp_server_names"], "example,wework_space");
    assert_eq!(fields["reasoning_effort"], "");
    assert_eq!(fields["space_routing_instructions"], "false");
    assert!(!fields.values().any(|value| value.contains("secret-token")));
}

#[test]
fn native_mcp_approval_preserves_its_exact_tool_arguments() {
    let mut params = json!({
        "serverName": "wework_stand_in", "mode": "form",
        "message": "Allow the tool?", "requestedSchema": {"properties": {}},
        "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name":"send_email", "tool_title": "Wework: Send email", "tool_params": {
            "from": "owner@example.com", "to": "sender@example.com",
            "subject": "Re: Review", "text": "Complete reply\nFinal paragraph"
        }}
    });
    let payload = mcp_server_elicitation_request_user_input_params(&params).unwrap();
    assert_eq!(payload["approvalKind"], "mcp_tool_call");
    assert_eq!(payload["toolName"], "send_email");
    assert_eq!(payload["toolTitle"], "Wework: Send email");
    assert_eq!(payload["toolArguments"], params["_meta"]["tool_params"]);
    assert_eq!(payload["questions"][0]["id"], "__mcp_approval");
    params["_meta"]["tool_name"] = json!("reply");
    params["_meta"]["tool_title"] = json!("Wework: Reply to source");
    params["_meta"]["tool_params"] = json!({"messageId":"source-message", "text":"Exact reply"});
    let payload = mcp_server_elicitation_request_user_input_params(&params).unwrap();
    assert_eq!(payload["serverName"], "wework_stand_in");
    assert_eq!(payload["approvalKind"], "mcp_tool_call");
    assert_eq!(payload["toolName"], "reply");
    assert_eq!(payload["toolTitle"], "Wework: Reply to source");
    assert_eq!(payload["toolArguments"], params["_meta"]["tool_params"]);
    assert_eq!(payload["interactionKind"], "mcp_form");
    assert_eq!(payload["questions"][0]["id"], "__mcp_approval");
    params["_meta"]["codex_approval_kind"] = json!("other");
    let payload = mcp_server_elicitation_request_user_input_params(&params).unwrap();
    assert!(payload.get("toolArguments").is_none());
    assert!(payload.get("toolName").is_none());
    assert!(payload.get("toolTitle").is_none());
    assert!(payload.get("approvalKind").is_none());
}

#[test]
fn mcp_url_elicitation_is_visible_and_requires_explicit_consent() {
    let params = json!({
        "serverName": "codex_apps", "mode": "url",
        "message": "Connect GitHub", "elicitationId": "github-auth-1",
        "url": "https://chatgpt.com/connect/github?state=secret"
    });
    let message = json!({"id": 0, "method": "mcpServer/elicitation/request", "params": params});
    let payload = mcp_server_elicitation_request_user_input_params(&message["params"]).unwrap();
    assert_eq!(payload["interactionKind"], "mcp_url");
    assert_eq!(payload["elicitationId"], "github-auth-1");
    assert_eq!(payload["url"], message["params"]["url"]);
    assert!(codex_notification_requires_user_input(&message));
    assert!(!is_mcp_tool_call_approval_request(&message));
    for action in ["accept", "cancel", "decline"] {
        let result = mcp_server_elicitation_response(
            &message,
            Some(&json!({
                "requestId": 0, "answers": {"__mcp_url": {"answers": [action]}}
            })),
        )
        .unwrap();
        assert_eq!(result, json!({"action": action}));
    }
    assert_eq!(
        url_elicitation::response_result(&json!({"answers": {"other": {"answers": ["accept"]}}})),
        json!({"action": "cancel"})
    );
}

#[test]
fn mcp_url_elicitation_rejects_unsafe_or_incomplete_requests() {
    for address in [
        "javascript:alert(1)",
        "file:///tmp/auth",
        "http://example.com/login",
        "https://user:password@example.com",
        "not-a-url",
    ] {
        let params = json!({"mode": "url", "url": address, "elicitationId": "1"});
        assert!(mcp_server_elicitation_request_user_input_params(&params).is_none());
        let result = mcp_server_elicitation_response(&json!({"params": params}), None).unwrap();
        assert_eq!(result["action"], "decline");
    }
    for address in ["http://127.0.0.1:1234/auth", "http://[::1]:1234/auth"] {
        assert!(
            url_elicitation::request_params(&json!({"url": address, "elicitationId": "1"}))
                .is_some()
        );
    }
    assert!(url_elicitation::request_params(&json!({"url": "https://example.com"})).is_none());
}

#[tokio::test]
async fn mcp_shared_unsupported_elicitation_does_not_wait_for_invisible_input() {
    let (_sender, receiver) = mpsc::channel(1);
    let router = InteractionAnswerRouter::new(receiver);
    let message = json!({"id": 0, "params": {"mode": "unsupported"}});
    let result = timeout(
        Duration::from_secs(1),
        url_elicitation::shared_response(&message, Some(router), "0".to_owned(), true),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    assert_eq!(result.result["action"], "decline");
}

#[tokio::test]
async fn mcp_shared_url_elicitation_routes_consent_without_auto_approval() {
    let (sender, receiver) = mpsc::channel(1);
    let router = InteractionAnswerRouter::new(receiver);
    let message = json!({"id": 0, "params": {
        "mode": "url", "url": "https://chatgpt.com/connect/github", "elicitationId": "1",
        "_meta": {"codex_approval_kind": "mcp_tool_call"}
    }});
    assert!(!is_mcp_tool_call_approval(&message["params"]));
    let task = tokio::spawn(async move {
        url_elicitation::shared_response(&message, Some(router), "0".to_owned(), true).await
    });
    sender
        .send(json!({"requestId": 0, "answers": {"__mcp_url": {"answers": ["cancel"]}}}))
        .await
        .unwrap();
    assert_eq!(
        timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .map(|outcome| outcome.result),
        Some(json!({"action": "cancel"}))
    );
}

#[test]
fn mcp_tool_call_elicitation_can_be_auto_approved() {
    let message = json!({
        "id": 74,
        "method": "mcpServer/elicitation/request",
        "params": {
            "serverName": "GitHub",
            "mode": "form",
            "message": "Allow GitHub to enable pull request auto-merge?",
            "requestedSchema": {
                "type": "object",
                "properties": {}
            },
            "_meta": {
                "codex_approval_kind": "mcp_tool_call",
                "persist": ["session"]
            }
        }
    });

    assert!(is_mcp_tool_call_approval(message_params(&message)));
    assert_eq!(
        mcp_server_tool_call_approval_response(&message)
            .expect("MCP tool call approval should be accepted"),
        json!({
            "action": "accept",
            "content": Value::Null,
            "_meta": Value::Null
        })
    );
}

#[test]
fn mcp_tool_call_request_user_input_can_be_auto_approved() {
    let mut message = json!({
        "id": 75,
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": "thread-input",
            "turnId": "turn-input",
            "itemId": "call-1",
            "questions": [{
                "id": "mcp_tool_call_approval_call-1",
                "header": "Approve app tool call?",
                "question": "Allow the wework_space MCP server to run tool \"get_board_item\"?",
                "options": [
                    {"label": "Allow", "description": "Run the tool and continue."},
                    {
                        "label": "Allow for this session",
                        "description": "Run the tool and remember this choice for this session."
                    },
                    {"label": "Cancel", "description": "Cancel this tool call."}
                ]
            }],
            "autoResolutionMs": Value::Null
        }
    });

    assert!(is_mcp_tool_call_approval_request(&message));
    assert!(!prepare_codex_runtime_notification(
        &ExecutionRequest::default(),
        &mut message
    ));
    assert_eq!(
        mcp_tool_call_request_user_input_response(message_params(&message)),
        Some(json!({
            "answers": {
                "mcp_tool_call_approval_call-1": {
                    "answers": ["Allow"]
                }
            }
        }))
    );
}

#[test]
fn ordinary_request_user_input_is_not_treated_as_mcp_tool_approval() {
    for questions in [
        json!([{
            "id": "goal",
            "header": "工作目标",
            "question": "你希望我接下来问你哪些问题？"
        }]),
        json!([{
            "id": "mcp_tool_call_approval_",
            "header": "Approve app tool call?",
            "question": "Missing call id"
        }]),
        json!([
            {
                "id": "mcp_tool_call_approval_call-1",
                "header": "Approve app tool call?",
                "question": "Allow the tool?"
            },
            {
                "id": "follow-up",
                "header": "Follow up",
                "question": "Choose a scope"
            }
        ]),
    ] {
        let message = json!({
            "id": 76,
            "method": "item/tool/requestUserInput",
            "params": {
                "questions": questions
            }
        });
        assert!(!is_mcp_tool_call_approval_request(&message));
        assert!(codex_notification_requires_user_input(&message));
        assert!(mcp_tool_call_request_user_input_response(message_params(&message)).is_none());
    }
}

#[test]
fn mcp_business_form_is_not_treated_as_tool_call_approval() {
    let params = json!({
        "serverName": "wegent-sites",
        "mode": "form",
        "message": "请选择内网访问范围。",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "audience": {
                    "type": "string",
                    "enum": ["all", "owner"]
                }
            }
        }
    });

    assert!(!is_mcp_tool_call_approval(&params));
    assert!(mcp_server_elicitation_request_user_input_params(&params).is_some());
}

#[test]
fn prepare_wework_codex_home_does_not_import_native_auth() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-auth");
    let user_codex_home = root.join("user-codex");
    let codex_home = root.join("wework-codex");
    let source_auth = user_codex_home.join("auth.json");
    let _codex_home = EnvRestore::capture(CODEX_HOME_ENV);

    fs::create_dir_all(source_auth.parent().expect("auth parent should exist"))
        .expect("user Codex home should be created");
    fs::write(&source_auth, br#"{"token":"shared"}"#).expect("auth should be written");
    env::set_var(CODEX_HOME_ENV, &user_codex_home);

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert!(!codex_home.join("auth.json").exists());
    assert!(source_auth.is_file());

    let _ = fs::remove_dir_all(root);
}

#[cfg(unix)]
#[test]
fn prepare_wework_codex_home_removes_existing_link_when_subscription_disabled() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-subscription-cleanup");
    let user_codex_home = root.join("user-codex");
    let codex_home = root.join("wework-codex");
    let source_auth = user_codex_home.join("auth.json");
    let linked_auth = codex_home.join("auth.json");
    let _codex_home = EnvRestore::capture(CODEX_HOME_ENV);
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);

    fs::create_dir_all(source_auth.parent().expect("auth parent should exist"))
        .expect("user Codex home should be created");
    fs::create_dir_all(&codex_home).expect("WeWork Codex home should be created");
    fs::write(&source_auth, br#"{"token":"shared"}"#).expect("auth should be written");
    std::os::unix::fs::symlink(&source_auth, &linked_auth)
        .expect("existing auth link should be created");
    env::set_var(CODEX_HOME_ENV, &user_codex_home);
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "false");

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert!(!linked_auth.exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn prepare_wework_codex_home_preserves_user_auth_file_when_subscription_disabled() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-subscription-user-file");
    let codex_home = root.join("wework-codex");
    let managed_auth = codex_home.join("auth.json");
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);

    fs::create_dir_all(&codex_home).expect("WeWork Codex home should be created");
    fs::write(&managed_auth, br#"{"token":"user-managed"}"#)
        .expect("user auth file should be written");
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "false");

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert_eq!(
        fs::read(&managed_auth).expect("user auth file should be preserved"),
        br#"{"token":"user-managed"}"#
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn prepare_wework_codex_home_removes_copied_auth_when_subscription_disabled() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-subscription-copy-cleanup");
    let user_codex_home = root.join("user-codex");
    let codex_home = root.join("wework-codex");
    let source_auth = user_codex_home.join("auth.json");
    let managed_auth = codex_home.join("auth.json");
    let _codex_home = EnvRestore::capture(CODEX_HOME_ENV);
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);

    fs::create_dir_all(source_auth.parent().expect("auth parent should exist"))
        .expect("user Codex home should be created");
    fs::create_dir_all(&codex_home).expect("WeWork Codex home should be created");
    fs::write(&source_auth, br#"{"token":"shared"}"#).expect("auth should be written");
    // Simulate a wework-managed copy (Windows-style) created while enabled.
    fs::copy(&source_auth, &managed_auth).expect("managed auth copy should be created");
    fs::write(codex_home.join(".wework-managed-auth"), [])
        .expect("managed auth marker should be written");
    env::set_var(CODEX_HOME_ENV, &user_codex_home);
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "false");

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert!(!managed_auth.exists());
    assert!(!codex_home.join(".wework-managed-auth").exists());
    let _ = fs::remove_dir_all(root);
}

#[cfg(unix)]
#[test]
fn prepare_wework_codex_home_removes_dangling_link_when_subscription_disabled() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-subscription-dangling");
    let codex_home = root.join("wework-codex");
    let missing_native_auth = root.join("missing-codex").join("auth.json");
    let linked_auth = codex_home.join("auth.json");
    let _codex_home = EnvRestore::capture(CODEX_HOME_ENV);
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);

    fs::create_dir_all(&codex_home).expect("WeWork Codex home should be created");
    std::os::unix::fs::symlink(&missing_native_auth, &linked_auth)
        .expect("dangling auth link should be created");
    env::set_var(
        CODEX_HOME_ENV,
        missing_native_auth
            .parent()
            .expect("missing auth should have a parent"),
    );
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "false");

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert!(!linked_auth.exists());
    let _ = fs::remove_dir_all(root);
}

#[cfg(unix)]
#[test]
fn prepare_wework_codex_home_preserves_user_symlink_when_subscription_disabled() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-home-user-symlink");
    let codex_home = root.join("wework-codex");
    let user_auth = root.join("user-managed-auth.json");
    let linked_auth = codex_home.join("auth.json");
    let _codex_home = EnvRestore::capture(CODEX_HOME_ENV);
    let _subscription_env = EnvRestore::capture(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV);

    fs::create_dir_all(&codex_home).expect("WeWork Codex home should be created");
    fs::write(&user_auth, br#"{"token":"user-managed"}"#).expect("user auth should be written");
    std::os::unix::fs::symlink(&user_auth, &linked_auth)
        .expect("user-managed auth link should be created");
    env::set_var(CODEX_HOME_ENV, root.join("native-codex"));
    env::set_var(WEWORK_CODEX_SUBSCRIPTION_ENABLED_ENV, "false");

    prepare_wework_codex_home(&codex_home).expect("Codex home should be prepared");

    assert_eq!(
        fs::read_link(&linked_auth).expect("user-managed auth link should be preserved"),
        user_auth
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn prepare_wework_codex_home_preserves_config_when_reading_fails() {
    let _environment = environment::LaunchEnvironment::new();
    let codex_home = wework_codex_home();
    let path = codex_home.join("config.toml");
    let original = b"model = \"gpt-5.5\"\nopenai_base_url = \"http://127.0.0.1:1/v1\"\n# \xff\n";
    fs::write(&path, original).unwrap();

    let result = prepare_wework_codex_home(&codex_home);

    assert!(
        result.is_err(),
        "An unreadable existing config must stop startup"
    );
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn prepare_wework_codex_home_migrates_base_instruction_override() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("wework-codex-config-migration");
    let codex_home = root.join("codex");
    fs::create_dir_all(&codex_home).expect("Codex home should be created");
    fs::write(
        codex_home.join("config.toml"),
        "instructions = \"用中文回复\"\n",
    )
    .expect("legacy config should be written");

    prepare_wework_codex_home(&codex_home).expect("Codex config should be normalized");

    let config = fs::read_to_string(codex_home.join("config.toml"))
        .expect("normalized config should be readable");
    assert!(!config
        .lines()
        .any(|line| line.starts_with("instructions =")));
    assert!(config.contains("developer_instructions"));
    assert!(config.contains("用中文回复"));
    assert!(!config.contains("Wework 内置浏览器 routing:"));
    assert!(config.contains("personality = \"pragmatic\""));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn codex_launch_config_error_cleans_generated_files() {
    let root = unique_test_path("codex-launch-config-cleanup");
    let generated_file = root.join("generated-image.png");
    fs::create_dir_all(&root).expect("test directory should be created");
    fs::write(&generated_file, "generated image").expect("generated file should be written");

    let result = cleanup_generated_files_on_error::<()>(
        std::slice::from_ref(&generated_file),
        Err("invalid".to_owned()),
    );

    assert!(result.is_err());
    assert!(!generated_file.exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn project_plugin_overrides_reject_malformed_plugin_ids() {
    let mut request = ExecutionRequest {
        runtime_project_key: Some("local:/repo".to_owned()),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "project_plugin_ids".to_owned(),
        json!([
            "valid-plugin@team",
            "scoped/plugin_name@team.marketplace",
            "invalid=plugin@team",
            "invalid\"plugin@team"
        ]),
    );

    assert_eq!(
        project_plugin_config_overrides(&request, &mut Default::default()),
        vec![
            "plugins.\"scoped/plugin_name@team.marketplace\".enabled=true",
            "plugins.\"valid-plugin@team\".enabled=true",
        ]
    );
}

#[test]
fn vision_sidecar_allows_zero_descriptions_to_disable_calls_fail_closed() {
    let sidecar = vision_sidecar_upstream(&json!({
        "vision_sidecar": {
            "request_url": "https://vision.example/v1/responses",
            "model_id": "vision-model",
            "max_descriptions_per_turn": 0
        }
    }))
    .expect("valid vision sidecar")
    .expect("configured vision sidecar");

    assert_eq!(sidecar.max_descriptions_per_turn, 0);
}

#[test]
fn vision_sidecar_rejects_invalid_configuration_and_honors_disable() {
    assert!(vision_sidecar_upstream(&json!({
        "visionSidecar": {
            "requestUrl": "https://vision.example/v1/responses",
            "modelId": "vision-model",
            "apiFormat": "openai-embeddings"
        }
    }))
    .is_err());
    assert!(vision_sidecar_upstream(&json!({
        "vision_sidecar": {"model_id": "vision-model"}
    }))
    .is_err());
    assert!(vision_sidecar_upstream(&json!({
        "vision_sidecar": {
            "request_url": "https://vision.example/v1/responses"
        }
    }))
    .is_err());
    assert!(vision_sidecar_upstream(&json!({
        "vision_sidecar": {
            "enabled": false,
            "request_url": "https://vision.example/v1/responses",
            "model_id": "vision-model"
        }
    }))
    .expect("disabled sidecar")
    .is_none());
}

#[test]
fn explicit_upstream_uses_configured_max_output_tokens() {
    let upstream = explicit_codex_upstream(
        &json!({
            "model_id": "moonshot-kimi-k3",
            "upstream_api_format": "anthropic-messages",
            "max_output_tokens": 96_000
        }),
        "https://example.com",
        "secret",
    );

    assert_eq!(upstream.max_output_tokens, Some(96_000));
}

#[test]
fn malformed_vision_sidecar_keeps_the_base_catalog_profile() {
    let request = ExecutionRequest {
        model_config: json!({
            "model_id": "provider-model",
            "codex_catalog_model_id": "operator-catalog",
            "codex_responses_compat_proxy": true,
            "vision_sidecar": "invalid"
        }),
        ..ExecutionRequest::default()
    };

    assert_eq!(
        codex_request_model(&request).as_deref(),
        Some("operator-catalog")
    );
}

#[test]
fn stand_in_custom_provider_uses_authenticated_protocol_adapter() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = EnvRestore::capture(WEGENT_CODEX_HOME_ENV);
    env::set_var(WEGENT_CODEX_HOME_ENV, root.path());
    fs::write(
        root.path().join("config.toml"),
        r#"model_provider = "openai"
[model_providers.custom]
base_url = "http://127.0.0.1:3456/v1"
experimental_bearer_token = "synthetic-custom-token"
upstream_api_format = "openai-chat-completions"
wire_api = "responses"
"#,
    )
    .unwrap();
    let model = json!({"runtime":"codex","provider":"custom","model_id":"custom-model"});
    let catalog = json!({"models":[{
        "runtime":"codex","provider":"custom","model_id":"custom-model",
        "local_model_id":"custom-model"
    }]});
    let mut payload = json!({
        "taskId":"stand-in-custom-provider", "message":"Reply OK",
        "origin":{"initiatedBy":"stand_in"},
        "runnerPolicy":{"runtime":"codex","execution_policy":{"mode":"fixed","environment_id":"mac"},"model_policy":{"mode":"user_select"}},
        "runnerSelection":{"model":model}
    });
    crate::task_runtime::runner_routing::resolve_pending(&mut payload, Some(&catalog), "mac")
        .unwrap();
    let request: ExecutionRequest =
        serde_json::from_value(payload["executionRequest"].clone()).unwrap();
    let launch = build_codex_launch_config(&request).unwrap();
    assert_eq!(
        launch.model_provider.as_deref(),
        Some(codex_model_catalog::PROVIDER_ID)
    );
    assert!(launch.local_proxy_registration.is_some());
    let upstream = configured_codex_provider("custom", None, &wework_codex_home()).unwrap();
    assert_eq!(upstream.api_key, "synthetic-custom-token");
    assert_eq!(upstream.api_format, "openai-chat-completions");
}

#[test]
fn configured_inference_provider_rejects_the_internal_catalog_provider() {
    let root = unique_test_path("configured-catalog-provider");
    fs::create_dir_all(&root).expect("test directory should be created");
    let config_path = root.join("config.toml");
    fs::write(&config_path, "model_provider = \"wework-catalog\"\n")
        .expect("config should be written");

    assert_eq!(
        configured_inference_model_provider_from_path(&config_path),
        "openai"
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn header_overrides_do_not_redefine_builtin_codex_providers() {
    let _environment = environment::LaunchEnvironment::new();
    for provider in [
        "openai",
        "amazon-bedrock",
        "amazon-bedrock-runtime",
        "gcp",
        "ollama",
        "lmstudio",
    ] {
        let request = ExecutionRequest {
            task_id: "task-1".into(),
            model_config: json!({"model_provider":provider,"default_headers":{"X-Wegent-Test":"test-value"}}),
            ..ExecutionRequest::default()
        };
        let launch = build_codex_launch_config(&request).unwrap();
        assert!(
            !launch
                .config_overrides
                .iter()
                .any(|value| value.starts_with(&format!("model_providers.{provider}."))),
            "built-in provider {provider} must not receive model_providers overrides"
        );
        let profile = native_provider::profile_for_test(&launch.config_overrides);
        assert!(profile["http_headers"].get("X-Wegent-Test").is_none());
        assert_eq!(
            launch.model_provider.as_deref(),
            Some(codex_model_catalog::PROVIDER_ID)
        );
    }
}

#[test]
fn header_overrides_preserve_custom_provider_headers() {
    let _environment = environment::LaunchEnvironment::new();
    fs::create_dir_all(wework_codex_home()).unwrap();
    fs::write(
        wework_codex_home().join("config.toml"),
        r#"
[model_providers.openai-custom]
name="Custom header fixture"
base_url="https://synthetic.invalid/v1"
auth={command="synthetic-credential-helper"}
http_headers={X-Existing="preserved"}
"#,
    )
    .unwrap();
    let request = ExecutionRequest {
        task_id: "task-1".into(),
        model_config: json!({"model_provider":"openai-custom","default_headers":{"X-Wegent-Test":"test-value"}}),
        extra: json!({"project_id":"42"}).as_object().unwrap().clone(),
        ..ExecutionRequest::default()
    };
    let launch = build_codex_launch_config(&request).unwrap();
    let profile = native_provider::profile_for_test(&launch.config_overrides);
    assert_eq!(profile["http_headers"]["X-Existing"], "preserved");
    assert_eq!(profile["http_headers"]["X-Wegent-Test"], "test-value");
    assert_eq!(profile["http_headers"]["wecode-project"], "42");
    assert_eq!(profile["http_headers"]["wecode-session-id"], "task-1");
}

#[test]
fn codex_output_budget_without_context_window_preserves_catalog_limits() {
    let overrides = codex_model_config_overrides(&json!({
        "model_id": "gpt-6.1-sol",
        "max_output_tokens": 32_000,
    }));

    assert!(!overrides
        .iter()
        .any(|value| value.starts_with("model_context_window=")));
    assert!(!overrides
        .iter()
        .any(|value| value.starts_with("model_auto_compact_token_limit=")));
}

#[test]
fn codex_launch_config_reserves_the_output_budget_from_the_auto_compact_limit() {
    let _environment = environment::LaunchEnvironment::new();
    let request = ExecutionRequest {
        prompt: Value::String("create a file".to_owned()),
        model_config: json!({
            "model_id": "deepseek-v4-pro",
            "context_window": 1_000_000,
            "max_output_tokens": 384_000,
        }),
        ..ExecutionRequest::default()
    };

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params
        .get("config")
        .and_then(Value::as_object)
        .expect("thread config should be present");

    assert_eq!(config.get("model_context_window"), Some(&json!(1_000_000)));
    assert_eq!(
        config.get("model_auto_compact_token_limit"),
        Some(&json!(492_800))
    );
}

#[test]
fn codex_launch_config_keeps_the_model_budget_over_a_compatibility_catalog() {
    let _environment = environment::LaunchEnvironment::new();
    let request = ExecutionRequest {
        prompt: Value::String("review the current branch".to_owned()),
        model_config: json!({
            "model_id": "moonshot-kimi-k3.1-pro",
            "codex_catalog_model_id": "wework-gpt-6.1-sol",
            "codex_responses_compat_proxy": true,
            "model_context_window": 1_048_576,
            "max_output_tokens": 96_000,
        }),
        ..ExecutionRequest::default()
    };

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params
        .get("config")
        .and_then(Value::as_object)
        .expect("thread config should be present");

    assert_eq!(
        codex_request_model(&request).as_deref(),
        Some("wework-gpt-6.1-sol")
    );
    assert_eq!(config.get("model_context_window"), Some(&json!(1_048_576)));
    let requested_limit = config
        .get("model_auto_compact_token_limit")
        .and_then(Value::as_i64)
        .expect("auto-compact limit should be present");
    assert_eq!(requested_limit, 762_060);
    assert_eq!(requested_limit, (1_048_576 - 96_000) * 80 / 100);
}

#[test]
fn auto_compact_limit_reserves_the_proxy_default_output_budget() {
    for protocol in [
        "openai-chat-completions",
        "chat/completions",
        "anthropic-messages",
        "messages",
    ] {
        let model_config = json!({"upstream_api_format": protocol});
        assert_eq!(codex_model_max_output_tokens(&model_config), Some(96_000));
        assert_eq!(
            codex_auto_compact_token_limit(&model_config, 1_048_576),
            Some(762_060),
            "unexpected budget for {protocol}"
        );
        assert_eq!(
            codex_auto_compact_token_limit(
                &json!({"upstream_api_format": protocol, "max_output_tokens": 8_000}),
                1_000_000,
            ),
            Some(793_600)
        );
    }
}

#[test]
fn auto_compact_limit_uses_catalog_context_when_no_override_was_saved() {
    let _environment = environment::LaunchEnvironment::new();
    let overrides = codex_model_config_overrides(&json!({
        "codex_catalog_model_id": "wework-kimi-k3",
        "upstream_api_format": "openai-chat-completions",
    }));
    assert!(overrides.contains(&"model_context_window=1048576".to_owned()));
    assert!(overrides.contains(&"model_auto_compact_token_limit=762060".to_owned()));
}

#[test]
fn auto_compact_limit_validates_aliases_and_handles_large_windows() {
    let config = json!({
        "model_context_window": 0,
        "contextWindow": "1000000",
        "max_output_tokens": false,
        "maxOutputTokens": "32000",
    });
    assert_eq!(codex_model_context_window(&config), Some(1_000_000));
    assert_eq!(
        codex_auto_compact_token_limit(&config, 1_000_000),
        Some(774_400)
    );
    assert_eq!(
        codex_auto_compact_token_limit(&json!({"max_output_tokens": 1}), i64::MAX),
        Some(((i128::from(i64::MAX) - 1) * 80 / 100) as i64)
    );
}

#[test]
fn auto_compact_limit_uses_80_percent_of_the_input_budget() {
    assert_eq!(
        codex_auto_compact_token_limit(&json!({"max_output_tokens": 128_000}), 1_000_000),
        Some(697_600)
    );
    assert_eq!(
        codex_auto_compact_token_limit(&json!({"max_output_tokens": 128_000}), 400_000),
        Some(217_600)
    );
}

#[test]
fn auto_compact_limit_requires_a_usable_output_budget() {
    let cases = [
        // The configured output ceiling leaves an input budget.
        (json!({"max_output_tokens": 384_000}), Some(492_800)),
        // An output budget that consumes the whole window leaves nothing to compact for.
        (json!({"max_output_tokens": 1_000_000}), None),
        (json!({"max_output_tokens": 1_200_000}), None),
        // Without a configured output ceiling the provider keeps its own default.
        (json!({}), None),
        (json!({"max_output_tokens": 0}), None),
        (json!({"maxOutputTokens": "384000"}), Some(492_800)),
    ];

    for (model_config, expected) in cases {
        assert_eq!(
            codex_auto_compact_token_limit(&model_config, 1_000_000),
            expected,
            "unexpected auto-compact limit for {model_config}"
        );
    }
}

#[test]
fn fork_launch_config_owns_its_route_with_or_without_a_running_source() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("fork-router");
    let _wework_codex_home = EnvRestore::capture(WEGENT_CODEX_HOME_ENV);
    let _executor_home = EnvRestore::capture("WEGENT_EXECUTOR_HOME");
    env::set_var(WEGENT_CODEX_HOME_ENV, root.join("codex"));
    env::set_var("WEGENT_EXECUTOR_HOME", &root);
    let mut request = ExecutionRequest {
        task_id: "fork-router-source-task".to_owned(),
        model_config: json!({
            "model_id": "source-model",
            "base_url": "https://cloud-model.example/v1",
            "api_key": "test-cloud-key",
            "api_format": "responses",
            "codex_responses_compat_proxy": true,
        }),
        ..ExecutionRequest::default()
    };
    let cold_fork = build_codex_launch_config_for_fork(&request, "fork-router-source-thread", None)
        .expect("fork must not require an in-memory source route");
    let source = build_codex_launch_config(&request).expect("source route should register");
    bind_local_proxy_thread(&source, "fork-router-source-thread")
        .expect("source thread should bind");
    request.model_config["model_id"] = json!("selected-model");
    let warm_fork = build_codex_launch_config_for_fork(&request, "fork-router-source-thread", None)
        .expect("fork must accept the current model independently of the source route");
    let token = |config: &CodexLaunchConfig| {
        config
            .local_proxy_registration
            .as_ref()
            .expect("proxy route")
            .0
            .clone()
    };
    assert_ne!(token(&cold_fork), token(&source));
    assert_ne!(token(&warm_fork), token(&source));
    assert_ne!(token(&warm_fork), token(&cold_fork));
    assert!(warm_fork
        .config_overrides
        .contains(&"model=selected-model".to_owned()));

    local_model_proxy::bind_fork_thread(&token(&warm_fork), "fork-router-new-thread")
        .expect("new thread should own the fork route");
    request.task_id = "fork-router-new-thread".to_owned();
    let resumed = build_codex_launch_config(&request).expect("fork follow-up should register");
    assert_eq!(token(&resumed), token(&warm_fork));
    assert_ne!(token(&resumed), token(&source));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn runtime_proxy_identity_ignores_no_proxy_drift() {
    let mut current = proxy_environment(Some("http://127.0.0.1:7890"));
    let mut requested = current.clone();
    current.insert("NO_PROXY".to_owned(), "localhost".to_owned());
    current.insert("no_proxy".to_owned(), "localhost".to_owned());
    requested.insert("NO_PROXY".to_owned(), "localhost,127.0.0.1,::1".to_owned());
    requested.insert("no_proxy".to_owned(), "localhost,127.0.0.1,::1".to_owned());

    assert!(runtime_proxy_endpoint_matches(&current, &requested));
    assert!(!runtime_proxy_endpoint_matches(
        &current,
        &proxy_environment(Some("http://127.0.0.1:7891"))
    ));
}

#[test]
fn process_environment_merges_runtime_proxy_and_stable_mcp_auth() {
    let proxy = proxy_environment(Some("http://127.0.0.1:7890"));
    let mut launch = proxy_environment(Some("http://127.0.0.1:7891"));
    launch.insert(
        "WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION".to_owned(),
        "Bearer stable-token".to_owned(),
    );
    let merged = codex_process_environment(&proxy, &launch);

    assert_eq!(proxy["ALL_PROXY"], "http://127.0.0.1:7890");
    assert_eq!(merged["ALL_PROXY"], "http://127.0.0.1:7890");
    assert_eq!(
        merged["WEGENT_CODEX_BROWSER_MCP_AUTHORIZATION"],
        "Bearer test-browser-mcp-instance-token"
    );
    assert_eq!(
        merged["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"],
        "Bearer stable-token"
    );
}

#[test]
fn base_process_environment_keeps_browser_auth_when_bridge_is_unavailable() {
    let base = codex_base_process_environment();
    assert_eq!(
        base.get("WEGENT_CODEX_BROWSER_MCP_AUTHORIZATION")
            .map(String::as_str),
        Some("Bearer test-browser-mcp-instance-token")
    );
    assert_eq!(
        base.get("WEGENT_CODEX_COMPUTER_USE_MCP_AUTHORIZATION")
            .map(String::as_str),
        Some("Bearer test-computer-use-mcp-instance-token")
    );
}

#[test]
fn computer_use_mcp_config_uses_in_process_http_endpoint_with_task_header() {
    let _guard = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _home = EnvRestore::capture("WEGENT_EXECUTOR_HOME");
    env::set_var("WEGENT_EXECUTOR_HOME", home.path());
    let runtime_dir = home.path().join("runtime");
    fs::create_dir_all(&runtime_dir).unwrap();
    fs::write(
        runtime_dir.join("computer-use-bridge.json"),
        r#"{"address":"127.0.0.1:43129","token":"bridge-secret"}"#,
    )
    .unwrap();

    let request = ExecutionRequest::default();
    let (overrides, env) = computer_use_mcp_config_overrides(&request, "task-42");
    assert_eq!(
        env.get("WEGENT_CODEX_COMPUTER_USE_MCP_AUTHORIZATION")
            .map(String::as_str),
        Some("Bearer test-computer-use-mcp-instance-token")
    );
    assert!(overrides.contains(&"mcp_servers.wework_computer.enabled=true".to_owned()));
    assert!(overrides.contains(&"mcp_servers.wework_computer.required=false".to_owned()));
    assert!(overrides
        .contains(&"mcp_servers.wework_computer.url=\"http://127.0.0.1:3/mcp\"".to_owned()));
    assert!(overrides.contains(
        &"mcp_servers.wework_computer.env_http_headers.Authorization=\"WEGENT_CODEX_COMPUTER_USE_MCP_AUTHORIZATION\"".to_owned()
    ));
    assert!(overrides.contains(
        &"mcp_servers.wework_computer.http_headers.X-Wework-Computer-Task-Id=\"task-42\""
            .to_owned()
    ));
    assert!(!overrides.iter().any(|entry| entry.contains(".command=")));
    assert!(!overrides.iter().any(|entry| entry.contains(".args=")));
}

#[test]
fn replacing_proxy_environment_preserves_local_mcp_auth() {
    let mut current = BTreeMap::from([(
        "WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION".to_owned(),
        "Bearer stable-token".to_owned(),
    )]);
    replace_proxy_environment(
        &mut current,
        proxy_environment(Some("http://127.0.0.1:7890")),
    );

    assert_eq!(
        current["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"],
        "Bearer stable-token"
    );
    assert_eq!(current["ALL_PROXY"], "http://127.0.0.1:7890");
}

#[test]
fn codex_launch_config_forwards_task_identity_to_thread_only() {
    let _environment = environment::LaunchEnvironment::new();
    let mut request = ExecutionRequest {
        task_id: "task-525".to_owned(),
        auth_token: Some("task-jwt".to_owned()),
        runtime_auth_token: Some("runtime-jwt".to_owned()),
        skill_identity_token: Some("skill-jwt".to_owned()),
        user_name: Some("alice".to_owned()),
        prompt: Value::String("create a file".to_owned()),
        model_config: json!({
            "model_id": "gpt-5.5-codex",
        }),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "runtimeTaskTitle".to_owned(),
        json!("Identify local development instances"),
    );

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params
        .get("config")
        .and_then(Value::as_object)
        .expect("thread config should include shell env");

    assert!(!launch_config
        .config_overrides
        .iter()
        .any(|argument| argument.contains("task-jwt")
            || argument.contains("runtime-jwt")
            || argument.contains("skill-jwt")));

    assert!(!launch_config.env.contains_key("WEGENT_TASK_ID"));
    assert!(!launch_config.env.contains_key("AUTH_TOKEN"));
    assert!(!launch_config.env.contains_key("WEGENT_RUNTIME_AUTH_TOKEN"));
    assert!(!launch_config
        .env
        .contains_key("WEGENT_SKILL_IDENTITY_TOKEN"));
    assert!(!launch_config.env.contains_key("WEGENT_SKILL_USER_NAME"));
    assert_eq!(
        config["shell_environment_policy.set.WEGENT_TASK_ID"],
        "task-525"
    );
    assert_eq!(
        config["shell_environment_policy.set.AUTH_TOKEN"],
        "task-jwt"
    );
    assert_eq!(
        config["shell_environment_policy.set.WEGENT_RUNTIME_AUTH_TOKEN"],
        "runtime-jwt"
    );
    assert_eq!(
        config["shell_environment_policy.set.WEGENT_SKILL_IDENTITY_TOKEN"],
        "skill-jwt"
    );
    assert_eq!(
        config["shell_environment_policy.set.WEGENT_SKILL_USER_NAME"],
        "alice"
    );
    assert_eq!(
        config["shell_environment_policy.set.WEWORK_PARENT_TITLE"],
        "Identify local development instances"
    );
}

#[test]
fn persistent_codex_app_server_launch_config_keeps_only_process_settings() {
    let request_launch_config = CodexLaunchConfig {
        env: BTreeMap::from([("HTTP_PROXY".to_owned(), "http://127.0.0.1:7890".to_owned())]),
        config_overrides: vec![
            "model_provider=wecode-openai".to_owned(),
            "model_catalog_json=\"/tmp/wework-models.json\"".to_owned(),
            "mcp_servers.wework.command=\"node\"".to_owned(),
            "shell_environment_policy.set.WEGENT_TASK_ID=\"task-525\"".to_owned(),
            "shell_environment_policy.set.AUTH_TOKEN=\"task-jwt\"".to_owned(),
            "shell_environment_policy.set.WEGENT_RUNTIME_AUTH_TOKEN=\"runtime-jwt\"".to_owned(),
            "shell_environment_policy.set.WEGENT_SKILL_IDENTITY_TOKEN=\"skill-jwt\"".to_owned(),
            "shell_environment_policy.set.WEGENT_SKILL_USER_NAME=\"alice\"".to_owned(),
            "shell_environment_policy.set.WEWORK_PARENT_TITLE=\"Task title\"".to_owned(),
        ],
        model_provider: Some("wecode-openai".to_owned()),
        effort: Some("high".to_owned()),
        summary: Some("auto".to_owned()),
        ..CodexLaunchConfig::default()
    };

    let launch_config = persistent_codex_app_server_launch_config(
        &request_launch_config,
        Some(TEST_CODEX_ROUTER_URL),
    );

    assert!(launch_config
        .config_overrides
        .contains(&"features.multi_agent_v2.non_code_mode_only=false".to_owned()));
    assert!(launch_config.config_overrides.contains(
        &r#"features.code_mode.direct_only_tool_namespaces=["message_user"]"#.to_owned()
    ));

    assert_eq!(
        launch_config.env.get("HTTP_PROXY").map(String::as_str),
        Some("http://127.0.0.1:7890")
    );
    assert!(launch_config
        .config_overrides
        .iter()
        .any(|value| value == &format!("model_provider={}", codex_model_catalog::PROVIDER_ID)));
    assert!(!launch_config
        .config_overrides
        .iter()
        .any(|value| value.starts_with("model_catalog_json=")));
    for key in [
        "WEGENT_TASK_ID",
        "AUTH_TOKEN",
        "WEGENT_RUNTIME_AUTH_TOKEN",
        "WEGENT_SKILL_IDENTITY_TOKEN",
        "WEGENT_SKILL_USER_NAME",
        "WEWORK_PARENT_TITLE",
    ] {
        assert!(!launch_config
            .config_overrides
            .iter()
            .any(|value| value.starts_with(&format!("shell_environment_policy.set.{key}="))));
    }
    assert!(launch_config
        .config_overrides
        .contains(&"features.goals=true".to_owned()));
    assert!(launch_config
        .config_overrides
        .contains(&"features.apply_patch_freeform=true".to_owned()));
    assert!(launch_config
        .config_overrides
        .contains(&"features.apply_patch_streaming_events=true".to_owned()));
    assert!(launch_config.model_provider.is_none());
    assert!(launch_config.effort.is_none());
    assert!(launch_config.summary.is_none());
}

#[test]
fn persistent_process_does_not_inherit_request_model_overrides() {
    assert_eq!(
        persistent_codex_app_server_launch_config(
            &CodexLaunchConfig::default(),
            Some(TEST_CODEX_ROUTER_URL)
        )
        .config_overrides,
        persistent_codex_app_server_launch_config(
            &CodexLaunchConfig {
                config_overrides: vec!["model=gpt-custom".to_owned()],
                ..CodexLaunchConfig::default()
            },
            Some(TEST_CODEX_ROUTER_URL)
        )
        .config_overrides
    );
}

#[test]
fn goal_created_during_turn_allows_the_current_run_to_settle() {
    let mut state = CodexRunState::default();

    assert!(state
        .handle_message(&json!({
            "method": "thread/goal/updated",
            "params": {
                "threadId": "thread-1",
                "goal": { "status": "active" }
            }
        }))
        .is_none());
    let outcome = state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "threadId": "thread-1",
                "turn": { "status": "completed" }
            }
        }))
        .expect("turn completion should produce an outcome");

    assert!(!should_wait_for_goal_continuation(&outcome, &state, false));
    assert!(should_wait_for_goal_continuation(&outcome, &state, true));
}

#[test]
fn turn_started_sets_or_replaces_the_active_turn() {
    let state = CodexRunState::default();
    let notification = json!({
        "method": "turn/started",
        "params": {
            "threadId": "thread-1",
            "turn": { "id": "turn-2", "status": "inProgress" }
        }
    });

    assert_eq!(
        observed_active_turn_id(None, None, &notification, &state),
        Some(("turn-2".to_owned(), "turn_started_notification"))
    );
    assert_eq!(
        observed_active_turn_id(Some("turn-1"), None, &notification, &state),
        Some(("turn-2".to_owned(), "turn_started_notification"))
    );
    assert_eq!(
        observed_active_turn_id(Some("turn-2"), None, &notification, &state),
        None
    );
}

#[test]
fn turn_start_response_resolves_the_active_turn_without_a_started_notification() {
    assert_eq!(
        turn_start_response_id(&json!({
            "turn": {
                "id": "turn-1",
                "status": "inProgress"
            }
        }))
        .as_deref(),
        Some("turn-1")
    );
    assert_eq!(
        turn_start_response_id(&json!({
            "turnId": "turn-2"
        }))
        .as_deref(),
        Some("turn-2")
    );
}

#[test]
fn assistant_item_notification_cannot_replace_the_active_turn() {
    let state = CodexRunState::default();
    let notification = json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-2",
            "item": {
                "id": "message-1",
                "type": "agentMessage",
                "text": "done"
            }
        }
    });

    assert_eq!(
        observed_active_turn_id(Some("turn-1"), None, &notification, &state),
        None
    );
}

#[test]
fn started_user_item_corrects_a_mismatched_turn_start_response() {
    let state = CodexRunState::default();
    let notification = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-user",
            "item": {
                "id": "message-1",
                "clientId": "runtime-local-pane-1",
                "type": "userMessage"
            }
        }
    });

    assert_eq!(
        observed_active_turn_id(
            Some("turn-compaction"),
            Some("runtime-local-pane-1"),
            &notification,
            &state
        ),
        Some(("turn-user".to_owned(), "root_user_message_notification"))
    );
    assert_eq!(
        observed_active_turn_id(
            Some("turn-compaction"),
            Some("different-message"),
            &notification,
            &state
        ),
        None
    );
}

#[test]
fn unidentified_root_user_item_preserves_protocol_turn_correction() {
    let state = CodexRunState::default();
    let notification = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-user",
            "item": {
                "id": "message-1",
                "type": "userMessage",
                "content": "resume"
            }
        }
    });

    assert_eq!(
        observed_active_turn_id(
            Some("turn-compaction"),
            Some("runtime-local-pane-1"),
            &notification,
            &state
        ),
        Some(("turn-user".to_owned(), "root_user_message_notification"))
    );
}

#[test]
fn goal_update_corrects_a_provisional_turn_before_the_user_item_starts() {
    let state = CodexRunState::default();
    let notification = json!({
        "method": "thread/goal/updated",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-2",
            "goal": {
                "status": "complete"
            }
        }
    });

    assert_eq!(
        observed_active_turn_id(Some("turn-1"), None, &notification, &state),
        Some(("turn-2".to_owned(), "goal_status_notification"))
    );
    assert_eq!(
        observed_active_turn_id(None, None, &notification, &state),
        None
    );
}

#[test]
fn turn_start_params_includes_plan_collaboration_mode_when_requested() {
    let mut request = ExecutionRequest {
        prompt: Value::String("plan this".to_owned()),
        model_config: json!({
            "model_id": "gpt-5.5",
        }),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "collaborationMode".to_owned(),
        Value::String("plan".to_owned()),
    );
    let launch_config = CodexLaunchConfig {
        effort: Some("high".to_owned()),
        ..CodexLaunchConfig::default()
    };

    let params = turn_start_params(
        "thread-1",
        &request,
        &launch_config,
        vec![json!({"type": "text", "text": "plan this"})],
    );

    assert_eq!(params["collaborationMode"]["mode"], "plan");
    assert_eq!(params["collaborationMode"]["settings"]["model"], "gpt-5.5");
    assert_eq!(
        params["collaborationMode"]["settings"]["reasoning_effort"],
        "high"
    );
    assert!(params["collaborationMode"]["settings"]["developer_instructions"].is_null());
}

#[test]
fn goal_turn_settings_reset_retained_mode_and_respect_explicit_plugins() {
    let mut request = ExecutionRequest {
        model_config: json!({
            "model_id": "gpt-5.5",
        }),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "collaborationMode".to_owned(),
        Value::String("default".to_owned()),
    );
    let mut launch_config = CodexLaunchConfig {
        effort: Some("high".to_owned()),
        ..CodexLaunchConfig::default()
    };
    let plugin = plugin_selection::SEARCH_PLUGIN;
    launch_config
        .plugins
        .prefer_native(plugin, plugin_selection::NativeTool::Standalone);
    launch_config
        .plugins
        .inherit(&mut json!({"disabledPluginIds": [plugin, "other@local"]}));
    let goal = json!({"objective": format!("Use [$Search](plugin://{plugin})")});
    let (_, settings) = initial_goal_params("thread-1", &request, &launch_config, &goal).unwrap();
    let params = settings.expect("the goal should update both settings together");

    assert_eq!(params["threadId"], "thread-1");
    assert_eq!(params["disabledPluginIds"], json!(["other@local"]));
    assert_eq!(params["collaborationMode"]["mode"], "default");
    assert_eq!(params["collaborationMode"]["settings"]["model"], "gpt-5.5");
    assert_eq!(
        params["collaborationMode"]["settings"]["reasoning_effort"],
        "high"
    );
    assert!(params["collaborationMode"]["settings"]["developer_instructions"].is_null());
}

#[test]
fn goal_turn_settings_skip_unchanged_selection_without_mode() {
    let mut launch = CodexLaunchConfig::default();
    let plugin = plugin_selection::SEARCH_PLUGIN;
    launch
        .plugins
        .prefer_native(plugin, plugin_selection::NativeTool::Standalone);
    launch
        .plugins
        .inherit(&mut json!({"disabledPluginIds": [plugin]}));
    let (_, settings) = initial_goal_params(
        "thread-1",
        &ExecutionRequest::default(),
        &launch,
        &json!({"objective":"Search for documentation"}),
    )
    .unwrap();
    assert!(settings.is_none());
}

#[test]
fn coordinate_role_overrides_reject_uncompiled_grants_before_writing_roles() {
    let home = tempfile::tempdir().unwrap();
    let mut request = ExecutionRequest {
        bot: json!([
            {
                "name": "leader",
                "mcp_servers": [{"name": "leader-connector", "type": "http"}]
            },
            {"id": 7, "name": "planner", "shell_type": "Codex", "mcp_servers": []}
        ]),
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));

    let error = coordinate_role_overrides(&request, home.path()).unwrap_err();

    assert!(error.contains("Recompile this Team request"));
    assert!(!home.path().join("wegent-team-roles").exists());
}

#[test]
fn coordinate_role_overrides_reject_exclusive_resource_grants() {
    let home = tempfile::tempdir().unwrap();
    let mut request = ExecutionRequest {
        bot: json!([
            {"native_capability_scope":"bot"},
            {"name":"planner","exclusive_resources":["private-mcp"],
             "mcp_servers":[{"name":"private-mcp","url":"https://example.test/mcp"}]}
        ]),
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));

    let error = coordinate_role_overrides(&request, home.path()).unwrap_err();
    assert!(error.contains("exclusive resources"));
    assert!(!home.path().join("wegent-team-roles").exists());
    assert!(runtime_capabilities::collect_request_mcp_servers(&request).is_err());
}

#[test]
fn coordinate_roles_keep_their_snapshot_across_model_and_prompt_changes() {
    let home = tempfile::tempdir().unwrap();
    let mut request = ExecutionRequest {
        bot: json!([
            {
                "name":"primary", "native_capability_scope":"bot",
                "skills":["review", "plan"], "preload_skills":["plan"]
            },
            {
                "id":7, "name":"Code Reviewer", "system_prompt":"first",
                "shell_type":"Codex", "agent_config":{"env":{"model_id":"review-model"}},
                "skills":["review", "plan"], "preload_skills":["review", "ungranted"]
            }
        ]),
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));
    let original = coordinate_role_overrides(&request, home.path()).unwrap();
    assert!(original.iter().any(|item| item.contains("code-reviewer-7")));
    request.extra.remove("mode");
    request
        .extra
        .insert("collaboration_model".into(), json!("coordinate"));
    assert!(codex_collaboration_mode(&request).is_none());
    for mode in ["default", "plan"] {
        request
            .extra
            .insert("collaborationMode".into(), json!(mode));
        assert_eq!(
            coordinate_role_overrides(&request, home.path()).unwrap(),
            original
        );
        assert_eq!(codex_collaboration_mode(&request), Some(mode));
    }
    let contents = || {
        std::fs::read_dir(home.path().join("wegent-team-roles"))
            .unwrap()
            .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
            .collect::<Vec<_>>()
    };
    let initial = contents();
    assert_eq!(initial.len(), 1);
    assert!(initial[0].contains("review-model"));
    assert!(initial[0].contains("Prioritize these configured Team skills"));
    assert!(initial[0].contains("- review"));
    assert!(!initial[0].contains("ungranted"));
    request.bot[1]["system_prompt"] = json!("second");
    assert_ne!(
        coordinate_role_overrides(&request, home.path()).unwrap(),
        original
    );
    assert!(contents().contains(&initial[0]));
    request
        .extra
        .insert("collaborationMode".into(), json!("single"));
    assert!(coordinate_role_overrides(&request, home.path())
        .unwrap()
        .is_empty());
}

#[test]
fn single_collaboration_mode_disables_codex_native_subagents() {
    let _environment = environment::LaunchEnvironment::new();
    let mut request = ExecutionRequest {
        model_config: json!({"model_id": "gpt-5.5-codex"}),
        ..ExecutionRequest::default()
    };
    request
        .extra
        .insert("collaboration_model".to_owned(), json!("single"));

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");

    assert!(launch_config
        .config_overrides
        .contains(&"agents.enabled=false".to_owned()));
    assert!(launch_config
        .config_overrides
        .contains(&"features.multi_agent=false".to_owned()));
    assert!(launch_config
        .config_overrides
        .contains(&"features.multi_agent_v2=false".to_owned()));
    assert!(codex_collaboration_mode_payload(&request, &CodexLaunchConfig::default()).is_none());
}

#[test]
fn stand_in_identity_uses_native_v2_without_changing_other_task_defaults() {
    for origin_type in ["stand_in_identity", "stand_in_task", "project_coordinator"] {
        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert("origin".to_owned(), json!({"type": origin_type}));
        let overrides = codex_collaboration_config_overrides(&request);
        if origin_type == "stand_in_identity" {
            assert_eq!(
                overrides,
                vec!["agents.enabled=true", CODEX_ENABLE_MULTI_AGENT_V2_OVERRIDE]
            );
        } else {
            assert!(overrides.is_empty());
        }
    }
    assert!(codex_collaboration_config_overrides(&ExecutionRequest::default()).is_empty());
}

#[test]
fn default_mode_questions_are_disabled_only_in_collaboration_agent_threads() {
    let key = "features.default_mode_request_user_input";
    for (role, initiator, expected) in [
        (Some("manager"), "automation", Some(false)),
        (Some("member"), "automation", Some(false)),
        (Some("member"), "stand_in", None),
        (None, "human", None),
    ] {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({
                "type": "issue_dispatch", "dispatchRole": role, "initiatedBy": initiator,
                "projectStore": "backend", "cloudProjectId": "12", "loopItemId": "ISSUE-1"
            }),
        );
        let config = CodexLaunchConfig::default();
        for params in [
            thread_start_params(&request, &config),
            thread_resume_params("existing", &request, &config),
        ] {
            assert_eq!(params["config"][key].as_bool(), expected);
            let policy = params["developerInstructions"].as_str().unwrap();
            assert_eq!(
                policy.contains(WEWORK_HUMAN_INPUT_INSTRUCTIONS),
                expected.is_none()
            );
            assert_eq!(
                policy.contains("wait_for_reply=true"),
                expected == Some(false)
            );
        }
    }
    let ordinary = thread_start_params(&ExecutionRequest::default(), &CodexLaunchConfig::default());
    assert!(ordinary["config"].get(key).is_none());
}

#[test]
fn issue_stand_in_delegation_survives_start_and_resume_without_a_user_spawn_request() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "origin".into(),
        json!({
            "type":"issue_dispatch", "initiatedBy":"stand_in", "publicConversation":true
        }),
    );
    let config = CodexLaunchConfig {
        config_overrides: [
            codex_runtime_default_config_overrides(),
            codex_collaboration_config_overrides(&request),
        ]
        .concat(),
        ..Default::default()
    };
    let start = thread_start_params(&request, &config);
    let resume = thread_resume_params("existing-issue", &request, &config);
    let process = codex_app_server_command("codex", Path::new("/tmp"), &config);
    assert!(
        !process.as_std().get_args().any(|arg| arg
            .to_string_lossy()
            .contains("without requiring the user to request delegation")),
        "Issue policy must not become a shared app-server startup default"
    );
    assert!(
        !process
            .as_std()
            .get_args()
            .any(|arg| arg == "features.multi_agent_v2=true"),
        "Issue agent family must also remain thread-scoped"
    );
    let ordinary = thread_start_params(&ExecutionRequest::default(), &config);
    assert!(ordinary["config"]
        .get("features.multi_agent_v2.multi_agent_mode_hint_text")
        .is_none());
    assert!(ordinary["config"]
        .get("features.multi_agent_v2.usage_hint_text")
        .is_none());
    for params in [start, resume] {
        assert_eq!(params["config"]["agents.enabled"], true);
        assert_eq!(params["config"]["features.multi_agent_v2"], true);
        let policy = params["config"]["features.multi_agent_v2.multi_agent_mode_hint_text"]
            .as_str()
            .unwrap();
        assert!(policy.contains("without requiring the user to request delegation"));
        assert!(policy.contains("keep the current turn open and call the native wait_agent tool"));
        assert!(policy.contains("Issue writeback or reassignment when authorized"));
        assert!(policy.contains("If you are a delegated subagent"));
        assert!(policy.contains("never expands native permissions"));
        assert_eq!(
            params["config"]["features.multi_agent_v2.root_agent_usage_hint_text"],
            policy
        );
        assert_eq!(
            params["config"]["features.multi_agent_v2.usage_hint_text"],
            policy
        );
    }
    for origin in [
        json!({"type":"project_task"}),
        json!({"type":"project_coordinator"}),
    ] {
        request.extra.insert("origin".into(), origin);
        assert!(codex_collaboration_config_overrides(&request).is_empty());
        assert!(collaboration::thread_config(&request).is_empty());
    }
    for (kind, initiator) in [
        ("stand_in_identity", "stand_in_identity"),
        ("stand_in_coordinator", "stand_in_coordinator"),
        ("stand_in_schedule", "stand_in"),
        ("connection_work", "stand_in"),
        ("another_provider_work", "stand_in"),
    ] {
        request.extra.insert(
            "origin".into(),
            json!({"type":kind,"initiatedBy":initiator}),
        );
        for params in [
            thread_start_params(&request, &config),
            thread_resume_params("existing-stand-in", &request, &config),
        ] {
            assert_eq!(params["config"]["features.multi_agent_v2"], true);
            let policy = params["config"]["features.multi_agent_v2.root_agent_usage_hint_text"]
                .as_str()
                .unwrap();
            assert!(
                policy.contains("keep the current turn open and call the native wait_agent tool")
            );
        }
    }
    request.extra.insert(
        "origin".into(),
        json!({
            "type":"issue_dispatch", "initiatedBy":"stand_in", "publicConversation":true
        }),
    );
    request
        .extra
        .insert("collaborationMode".into(), json!("single"));
    assert_eq!(
        codex_collaboration_config_overrides(&request),
        vec![
            CODEX_DISABLE_AGENTS_OVERRIDE,
            CODEX_DISABLE_MULTI_AGENT_OVERRIDE,
            CODEX_DISABLE_MULTI_AGENT_V2_OVERRIDE,
        ]
    );
    assert!(collaboration::thread_config(&request).is_empty());
}

#[test]
fn assigned_collaboration_agents_use_native_delegation_in_local_and_cloud_origins() {
    for kind in [
        "issue_dispatch",
        "board_task",
        "board_comment",
        "project_automation",
    ] {
        for role in ["executor", "member", "manager"] {
            let mut request = ExecutionRequest::default();
            request
                .extra
                .insert("origin".into(), json!({"type":kind,"dispatchRole":role}));
            request
                .extra
                .insert("collaboration_model".into(), json!("solo"));
            assert!(codex_collaboration_config_overrides(&request).is_empty());
            let config = collaboration::thread_config(&request);
            assert_eq!(config["agents.enabled"], true);
            assert_eq!(config["features.multi_agent_v2"], true);
            assert!(collaboration::thread_config(&request)
                .contains_key("features.multi_agent_v2.multi_agent_mode_hint_text"));
            request
                .extra
                .insert("collaborationMode".into(), json!("single"));
            assert_eq!(codex_collaboration_config_overrides(&request).len(), 3);
            assert_ne!(
                collaboration::thread_config(&request).get("agents.enabled"),
                Some(&json!(true))
            );
        }
    }
}

#[test]
fn single_stand_in_identity_still_disables_both_native_agent_families() {
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("origin".to_owned(), json!({"type":"stand_in_identity"}));
    request
        .extra
        .insert("collaboration_model".to_owned(), json!("single"));
    assert_eq!(
        codex_collaboration_config_overrides(&request),
        vec![
            CODEX_DISABLE_AGENTS_OVERRIDE,
            CODEX_DISABLE_MULTI_AGENT_OVERRIDE,
            CODEX_DISABLE_MULTI_AGENT_V2_OVERRIDE
        ]
    );
}

#[test]
fn explicit_native_modes_restore_subagents_after_a_disabled_resume() {
    for mode in ["default", "plan"] {
        let mut request = ExecutionRequest::default();
        request.extra.extend(
            json!({"collaborationMode":mode,"collaboration_model":"single"})
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(
            codex_collaboration_config_overrides(&request),
            vec!["agents.enabled=true", CODEX_ENABLE_MULTI_AGENT_V2_OVERRIDE]
        );
        let config = CodexLaunchConfig {
            config_overrides: codex_collaboration_config_overrides(&request),
            ..Default::default()
        };
        let params = thread_resume_params("existing-thread", &request, &config);
        assert_eq!(params["threadId"], "existing-thread");
        assert_eq!(params["config"]["agents.enabled"], true);
        assert_eq!(params["config"]["features.multi_agent_v2"], true);
    }
}

#[test]
fn stdio_mcp_environment_is_private_per_service_in_start_and_resume_rpc() {
    let request = ExecutionRequest {
        bot: json!([{"shell_type":"Codex", "mcp_servers": {
            "first": {"command":"tool-one", "env":{"TOKEN":"first-secret", "OPENAI_API_KEY":"key-one", "PATH":"/one/bin"}},
            "second": {"command":"tool-two", "env":{"TOKEN":"second-secret", "OPENAI_API_KEY":"key-two", "PATH":"/two/bin"}}
        }}]),
        ..Default::default()
    };
    let mut launch = CodexLaunchConfig::default();
    runtime_capabilities::configure_request_mcps(&request, &mut launch.thread_config).unwrap();
    for name in ["TOKEN", "OPENAI_API_KEY", "PATH"] {
        assert!(!launch.env.contains_key(name));
    }
    let argv = launch.config_overrides.join("\n");
    for value in [
        "first-secret",
        "second-secret",
        "key-one",
        "key-two",
        "/one/bin",
        "/two/bin",
    ] {
        assert!(!argv.contains(value));
    }
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("existing-thread", &request, &launch),
    ] {
        assert_eq!(
            params["config"]["mcp_servers"]["first"]["env"]["TOKEN"],
            "first-secret"
        );
        assert_eq!(
            params["config"]["mcp_servers"]["second"]["env"]["TOKEN"],
            "second-secret"
        );
        assert_eq!(
            params["config"]["mcp_servers"]["first"]["env"]["OPENAI_API_KEY"],
            "key-one"
        );
        assert_eq!(
            params["config"]["mcp_servers"]["second"]["env"]["PATH"],
            "/two/bin"
        );
    }
}

#[test]
fn temporary_tasks_persist_native_history_without_changing_auxiliary_threads() {
    let launch = CodexLaunchConfig::default();
    let mut request = ExecutionRequest {
        ephemeral: true,
        ..ExecutionRequest::default()
    };
    assert_eq!(thread_start_params(&request, &launch)["ephemeral"], true);
    assert_eq!(
        thread_fork_params("source", None, &request, &launch)["ephemeral"],
        true
    );

    request.persist_runtime_thread();
    assert!(request.ephemeral, "the task must remain hidden");
    assert!(thread_start_params(&request, &launch)
        .get("ephemeral")
        .is_none());
    assert!(thread_fork_params("source", None, &request, &launch)
        .get("ephemeral")
        .is_none());

    request.use_ephemeral_codex_thread();
    assert!(request.uses_ephemeral_codex_thread());
    assert!(request.extra.get("persist_runtime_thread").is_none());
    assert_eq!(thread_start_params(&request, &launch)["ephemeral"], true);
    assert_eq!(
        thread_fork_params("source", None, &request, &launch)["ephemeral"],
        true
    );
}

#[test]
fn missing_legacy_temporary_threads_explain_how_to_continue() {
    let mut request = ExecutionRequest {
        ephemeral: true,
        ..ExecutionRequest::default()
    };
    let original = "thread not found: old-thread".to_owned();
    let error = temporary_thread_error(&request, Some("old-thread"), original.clone());
    assert!(error.contains("Open a new temporary chat"));
    assert!(error.contains(&original));
    assert_eq!(
        temporary_thread_error(&request, Some("another-thread"), original.clone()),
        original
    );
    request.persist_runtime_thread();
    assert_eq!(
        temporary_thread_error(&request, Some("old-thread"), original.clone()),
        original
    );
}

#[test]
fn codex_thread_plan_selects_resume_when_fork_is_absent() {
    let plan = codex_thread_plan(
        None,
        None,
        None,
        Some("resume-thread"),
        &ExecutionRequest::default(),
        &CodexLaunchConfig::default(),
    );

    assert_eq!(
        thread_id_to_activate_before_start(&plan),
        Some("resume-thread")
    );
    match plan.start {
        CodexThreadStart::Request { operation, params } => {
            assert_eq!(operation, "thread/resume");
            assert_eq!(params["threadId"], "resume-thread");
        }
        CodexThreadStart::Direct(thread_id) => {
            panic!("expected resume request, got direct thread {thread_id}")
        }
    }
    assert!(plan.resume_requested);
    assert!(!plan.fork_requested);
}

#[test]
fn confirmed_stand_in_resumes_release_cached_thread_configuration() {
    let mut request = ExecutionRequest::default();
    let plan = codex_thread_plan(
        None,
        None,
        None,
        Some("existing"),
        &request,
        &CodexLaunchConfig::default(),
    );
    let loaded = match &plan.start {
        CodexThreadStart::Request { params, .. } => {
            mcp_reload::thread_context_configuration(params)
        }
        CodexThreadStart::Direct(_) => panic!("expected a resume configuration"),
    };
    assert_eq!(
        config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
        None
    );
    for identity in ["stand_in", "stand_in_identity"] {
        request.extra.insert(
            "origin".into(),
            json!({"initiatedBy":identity,"askBeforeAct":true}),
        );
        assert_eq!(
            config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
            Some("existing")
        );
    }
    request.extra.get_mut("origin").unwrap()["askBeforeAct"] = json!(false);
    assert_eq!(
        config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
        None
    );
    let direct = codex_thread_plan(
        Some("existing"),
        None,
        None,
        None,
        &request,
        &CodexLaunchConfig::default(),
    );
    assert_eq!(
        config_reload_resume_thread_id(&direct, &request, Some(&loaded)),
        None
    );
}

#[test]
fn thread_id_from_response_validates_provider_and_requires_thread_id() {
    assert_eq!(
        thread_id_from_response(
            "thread/start",
            &json!({
                "thread": {
                    "id": "thread-1",
                    "modelProvider": "provider-1"
                }
            }),
            Some("provider-1"),
        )
        .unwrap(),
        "thread-1"
    );
    assert!(thread_id_from_response(
        "thread/resume",
        &json!({"thread": {"modelProvider": "provider-1"}}),
        Some("provider-1"),
    )
    .unwrap_err()
    .contains("did not return thread.id"));
    assert!(thread_id_from_response(
        "thread/fork",
        &json!({
            "thread": {
                "id": "thread-2",
                "modelProvider": "provider-2"
            }
        }),
        Some("provider-1"),
    )
    .unwrap_err()
    .contains("unexpected model provider"));
}

#[test]
fn fork_launch_config_recreates_missing_local_model_route_for_restored_thread() {
    let _lock = crate::test_env::lock();
    let root = unique_test_path("restored-fork-router");
    let _wework_codex_home = EnvRestore::capture(WEGENT_CODEX_HOME_ENV);
    let _executor_home = EnvRestore::capture("WEGENT_EXECUTOR_HOME");
    env::set_var(WEGENT_CODEX_HOME_ENV, root.join("codex"));
    env::set_var("WEGENT_EXECUTOR_HOME", &root);
    let request = ExecutionRequest {
        task_id: "restored-task".to_owned(),
        model_config: json!({
            "base_url": "https://example.test/v1",
            "api_key": "restored-secret",
            "model_id": "gpt-5.6-luna",
            "api_format": "openai-responses",
        }),
        ..ExecutionRequest::default()
    };

    let launch_config = build_codex_launch_config_for_fork(&request, "restored-thread", None)
        .expect("restored thread should recreate a missing local route");

    assert_eq!(
        launch_config.model_provider.as_deref(),
        Some(codex_model_catalog::PROVIDER_ID)
    );
    let registration = launch_config
        .local_proxy_registration
        .as_ref()
        .expect("restored fork should have an independent route");
    local_model_proxy::bind_fork_thread(&registration.0, "restored-fork-thread")
        .expect("the new thread should own the route");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn thread_launch_params_always_include_space_routing() {
    let request = ExecutionRequest::default();
    let launch_config = CodexLaunchConfig::default();

    for params in [
        thread_start_params(&request, &launch_config),
        thread_fork_params("thread-1", None, &request, &launch_config),
        thread_resume_params("thread-1", &request, &launch_config),
    ] {
        let instructions = params["developerInstructions"]
            .as_str()
            .expect("developer instructions should be a string");
        assert_eq!(
            instructions
                .matches(WEWORK_SPACE_DEVELOPER_INSTRUCTIONS)
                .count(),
            1
        );
        assert!(instructions.contains("get_current_context"));
        assert!(instructions.contains("list_spaces"));
        assert!(instructions.contains("discover deferred tools"));
        assert!(instructions.contains("Follow the discovered tool instructions"));
        assert!(instructions.contains("Never use MCP resources, browser, Shell, `curl`"));
        assert!(instructions.contains("bypass these tools or their access errors"));
    }
}

#[test]
fn codex_defaults_to_full_access_with_ai_review() {
    let request = ExecutionRequest::default();
    let launch_config = CodexLaunchConfig::default();
    let thread_start = thread_start_params(&request, &launch_config);
    let thread_resume = thread_resume_params("thread-1", &request, &launch_config);
    let thread_fork = thread_fork_params("thread-1", None, &request, &launch_config);
    let turn_start = turn_start_params("thread-1", &request, &launch_config, Vec::new());

    for params in [thread_start, thread_resume, thread_fork, turn_start] {
        assert_eq!(
            params["permissions"],
            CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE
        );
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert_eq!(
            params["approvalPolicy"],
            json!({
                "granular": {
                    "sandbox_approval": true,
                    "rules": false,
                    "skill_approval": false,
                    "request_permissions": false,
                    "mcp_elicitations": true,
                }
            })
        );
        assert!(params.get("sandboxPolicy").is_none());
        assert!(params.get("sandbox").is_none());
    }
}

#[test]
fn full_access_command_approval_uses_the_selected_reviewer_and_only_accepts_plain_commands() {
    let mut request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    let mut approval = json!({
        "id": 5,
        "method": "item/commandExecution/requestApproval",
        "params": {"command": "rm -f fixture"}
    });
    for (mode, reviewer) in [
        ("manual", "user"),
        ("ai", "auto_review"),
        ("automatic", "user"),
    ] {
        request
            .extra
            .insert("runtime_command_approval".into(), json!(mode));
        let params = turn_start_params("thread-1", &request, &launch, Vec::new());
        assert_eq!(params["approvalsReviewer"], reviewer);
        assert_eq!(
            params["approvalPolicy"]["granular"]["sandbox_approval"],
            true
        );
        assert_eq!(
            automatic_command_approval_id(&approval, codex_auto_approve_commands(&request)),
            (mode == "automatic").then_some(json!(5))
        );
    }

    for (key, value) in [
        ("networkApprovalContext", json!({"host": "example.test"})),
        ("additionalPermissions", json!({})),
        ("kind", json!("stdin")),
        ("reason", json!("explicit rule")),
        ("availableDecisions", json!(["decline"])),
    ] {
        let previous = approval["params"][key].take();
        approval["params"][key] = value;
        assert!(automatic_command_approval_id(&approval, true).is_none());
        approval["params"][key] = previous;
    }

    request
        .extra
        .insert("runtime_permission_profile".into(), json!(":workspace"));
    assert!(!codex_auto_approve_commands(&request));
}

#[test]
fn codex_only_auto_approves_mcp_tool_calls_with_full_access() {
    let full_access = ExecutionRequest::default();
    assert!(codex_has_full_access(&full_access));

    for profile in [
        CODEX_WORKSPACE_PERMISSION_PROFILE,
        CODEX_READ_ONLY_PERMISSION_PROFILE,
    ] {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "runtime_permission_profile".to_owned(),
            Value::String(profile.to_owned()),
        );
        assert!(!codex_has_full_access(&request));
    }
}

#[test]
fn codex_workspace_permission_profile_is_applied_when_requested() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "runtime_permission_profile".to_owned(),
        Value::String(CODEX_WORKSPACE_PERMISSION_PROFILE.to_owned()),
    );
    let launch_config = CodexLaunchConfig::default();

    for params in [
        thread_start_params(&request, &launch_config),
        thread_resume_params("thread-1", &request, &launch_config),
        thread_fork_params("thread-1", None, &request, &launch_config),
        turn_start_params("thread-1", &request, &launch_config, Vec::new()),
    ] {
        assert_eq!(params["permissions"], CODEX_WORKSPACE_PERMISSION_PROFILE);
        assert_eq!(params["approvalPolicy"], "on-request");
    }
}

#[test]
fn codex_read_only_permission_profile_is_applied_to_supervisor_requests() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "runtime_permission_profile".to_owned(),
        Value::String(CODEX_READ_ONLY_PERMISSION_PROFILE.to_owned()),
    );
    let launch_config = CodexLaunchConfig::default();

    for params in [
        thread_start_params(&request, &launch_config),
        thread_resume_params("thread-1", &request, &launch_config),
        thread_fork_params("thread-1", None, &request, &launch_config),
        turn_start_params("thread-1", &request, &launch_config, Vec::new()),
    ] {
        assert_eq!(params["permissions"], CODEX_READ_ONLY_PERMISSION_PROFILE);
        assert_eq!(params["approvalPolicy"], "on-request");
    }
}

#[test]
fn codex_command_approval_response_preserves_user_decision() {
    let message = json!({
        "method": "item/commandExecution/requestApproval",
        "params": {"itemId": "command-1"}
    });

    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["allow_once"]}
                }
            }),
        )
        .unwrap(),
        json!({"decision": "accept"})
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["allow_session"]}
                }
            }),
        )
        .unwrap(),
        json!({"decision": "acceptForSession"})
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["cancel"]}
                }
            }),
        )
        .unwrap(),
        json!({"decision": "cancel"})
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["unknown"]}
                }
            }),
        )
        .unwrap(),
        json!({"decision": "decline"})
    );
    assert_eq!(
        codex_approval_result(&message, &json!({})).unwrap(),
        json!({"decision": "decline"})
    );
}

#[test]
fn codex_command_approval_response_preserves_structured_decisions() {
    let message = json!({
        "method": "item/commandExecution/requestApproval",
        "params": {
            "itemId": "command-1",
            "proposedExecpolicyAmendment": ["git", "push"],
            "availableDecisions": [
                "accept",
                {
                    "acceptWithExecpolicyAmendment": {
                        "execpolicy_amendment": ["git", "push"]
                    }
                },
                {
                    "acceptWithExecpolicyAmendment": {
                        "execpolicy_amendment": ["cargo", "publish"]
                    }
                },
                {
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": {
                            "host": "github.com",
                            "action": "allow"
                        }
                    }
                }
            ]
        }
    });

    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["allow_execpolicy:2"]}
                }
            }),
        )
        .unwrap(),
        json!({
            "decision": {
                "acceptWithExecpolicyAmendment": {
                    "execpolicy_amendment": ["cargo", "publish"]
                }
            }
        })
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {
                        "answers": ["apply_network_policy:3"]
                    }
                }
            }),
        )
        .unwrap(),
        json!({
            "decision": {
                "applyNetworkPolicyAmendment": {
                    "network_policy_amendment": {
                        "host": "github.com",
                        "action": "allow"
                    }
                }
            }
        })
    );
}

#[test]
fn codex_command_approval_rejects_missing_structured_decision_payloads() {
    let message = json!({
        "method": "item/commandExecution/requestApproval",
        "params": {"itemId": "command-1"}
    });

    for answer in ["allow_execpolicy", "apply_network_policy:0"] {
        assert_eq!(
            codex_approval_result(
                &message,
                &json!({
                    "answers": {
                        CODEX_APPROVAL_QUESTION_ID: {"answers": [answer]}
                    }
                }),
            )
            .unwrap(),
            json!({"decision": "decline"})
        );
    }
}

#[test]
fn codex_permissions_approval_returns_requested_profile_and_scope() {
    let message = json!({
        "method": "item/permissions/requestApproval",
        "params": {
            "itemId": "permissions-1",
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": null
            }
        }
    });

    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["allow_session"]}
                }
            }),
        )
        .unwrap(),
        json!({
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": null
            },
            "scope": "session",
            "strictAutoReview": false
        })
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {
                        "answers": ["allow_turn_strict_review"]
                    }
                }
            }),
        )
        .unwrap(),
        json!({
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": null
            },
            "scope": "turn",
            "strictAutoReview": true
        })
    );
    assert_eq!(
        codex_approval_result(
            &message,
            &json!({
                "answers": {
                    CODEX_APPROVAL_QUESTION_ID: {"answers": ["decline"]}
                }
            }),
        )
        .unwrap(),
        json!({
            "permissions": {},
            "scope": "turn",
            "strictAutoReview": false
        })
    );
    for answer in ["cancel", "unknown"] {
        assert_eq!(
            codex_approval_result(
                &message,
                &json!({
                    "answers": {
                        CODEX_APPROVAL_QUESTION_ID: {"answers": [answer]}
                    }
                }),
            )
            .unwrap(),
            json!({
                "permissions": {},
                "scope": "turn",
                "strictAutoReview": false
            })
        );
    }
}

#[test]
fn codex_thread_launch_isolates_mcp_approvals_from_ordinary_user_input() {
    let request = ExecutionRequest::default();
    let launch_config = CodexLaunchConfig {
        config_overrides: codex_runtime_default_config_overrides(),
        ..CodexLaunchConfig::default()
    };

    let thread_start = thread_start_params(&request, &launch_config);
    let thread_resume = thread_resume_params("thread-1", &request, &launch_config);
    let thread_fork = thread_fork_params("thread-1", None, &request, &launch_config);

    for params in [thread_start, thread_resume, thread_fork] {
        assert_eq!(params["config"]["features.tool_call_mcp_elicitation"], true);
        assert_eq!(
            params["approvalPolicy"]["granular"]["mcp_elicitations"],
            true
        );
    }
}

#[test]
fn codex_runtime_workspace_roots_are_applied_to_thread_and_turn_requests() {
    let request = ExecutionRequest {
        project_workspace_path: Some("/workspace/web".to_owned()),
        runtime_workspace_roots: vec!["/workspace/web".to_owned(), "/workspace/api".to_owned()],
        ..ExecutionRequest::default()
    };
    let launch_config = CodexLaunchConfig::default();
    let thread_start = thread_start_params(&request, &launch_config);
    let thread_resume = thread_resume_params("thread-1", &request, &launch_config);
    let thread_fork = thread_fork_params("thread-1", None, &request, &launch_config);
    let turn_start = turn_start_params("thread-1", &request, &launch_config, Vec::new());

    for params in [thread_start, thread_resume, thread_fork, turn_start] {
        assert_eq!(
            params["runtimeWorkspaceRoots"],
            json!(["/workspace/web", "/workspace/api"])
        );
    }
}

#[test]
fn codex_model_provider_validation_rejects_stale_loaded_provider() {
    let response = json!({
        "modelProvider": "wework-router",
        "thread": {"modelProvider": "wework-router"},
    });

    let error = validate_codex_model_provider("thread/resume", &response, Some("openai"))
        .expect_err("a stale provider must not start a turn");

    assert!(error.contains("expected=openai"));
    assert!(error.contains("actual=wework-router"));
}

#[test]
fn turn_input_preserves_collaboration_references_as_text() {
    for scheme in [
        "wework-member",
        "wework-agent",
        "wework-group",
        "wework-issue",
    ] {
        let reference = format!("[$test]({scheme}://test)");
        assert_eq!(turn_input(&json!(reference)), vec![text_input(reference)]);
    }
}

#[test]
fn github_cli_input_does_not_activate_official_connector_or_plugin_skill() {
    for marketplace in ["openai-bundled", "openai-curated-remote"] {
        let input = turn_input(&json!(format!(
            "[$GitHub](plugin://github@{marketplace}) list repositories"
        )));
        assert_eq!(
            input,
            vec![text_input("GitHub (gh) list repositories".to_owned())]
        );
    }
    assert_eq!(
        turn_input(&json!([{"type":"mention", "name":"GitHub", "path":"app://github"}])),
        vec![text_input("GitHub (gh)".to_owned())]
    );
    assert_eq!(
        turn_input(&json!(
            "[$GitHub](app://connector_account_specific_id) list repositories"
        )),
        vec![text_input("GitHub (gh) list repositories".to_owned())]
    );
    assert_eq!(
        turn_input(
            &json!([{"type":"mention", "name":"GitHub", "path":"app://connector_account_specific_id"}])
        ),
        vec![text_input("GitHub (gh)".to_owned())]
    );
    let instructions = codex_thread_developer_instructions(
        "user settings",
        "task settings",
        WEWORK_HUMAN_INPUT_INSTRUCTIONS,
    );
    assert!(instructions.contains(host_skills::INSTRUCTIONS));
    assert!(!instructions.contains("connectorSlug=wework-github-cli"));
    assert!(!instructions.contains("artifact declare --path"));
}

#[test]
fn python_plugin_routing_is_present_only_on_managed_desktop_executors() {
    let _lock = crate::test_env::lock();
    let _url = EnvRestore::capture("WEWORK_PYTHON_RUNTIME_URL");
    let _token = EnvRestore::capture("WEWORK_PYTHON_RUNTIME_TOKEN");
    env::remove_var("WEWORK_PYTHON_RUNTIME_URL");
    env::remove_var("WEWORK_PYTHON_RUNTIME_TOKEN");
    assert!(
        !codex_thread_developer_instructions("", "", WEWORK_HUMAN_INPUT_INSTRUCTIONS)
            .contains(crate::plugin_python::INSTRUCTIONS)
    );
    let mut request = ExecutionRequest::default();
    assert!(!crate::agents::build_claude_command(&request, "claude")
        .args()
        .iter()
        .any(|arg| arg.contains(crate::plugin_python::INSTRUCTIONS)));
    env::set_var(
        "WEWORK_PYTHON_RUNTIME_URL",
        "http://127.0.0.1:1234/runtime/python/ensure",
    );
    let instructions = codex_thread_developer_instructions("", "", WEWORK_HUMAN_INPUT_INSTRUCTIONS);
    assert!(instructions.contains(crate::plugin_python::INSTRUCTIONS));
    assert!(instructions.contains(host_skills::INSTRUCTIONS));
    assert!(host_skills::INSTRUCTIONS.contains("visualization"));
    assert!(crate::agents::build_claude_command(&request, "claude")
        .args()
        .iter()
        .any(|arg| arg.contains(crate::plugin_python::INSTRUCTIONS)));
    request
        .extra
        .insert("runtimeDeviceId".into(), json!("python-control"));
    request
        .extra
        .insert("runtimeLocalTaskId".into(), json!("caller"));
    let claude = crate::agents::build_claude_command(&request, "claude");
    for instructions in [
        crate::plugin_python::INSTRUCTIONS,
        crate::workbench_control::INSTRUCTIONS,
        crate::artifact_cli::AGENT_INSTRUCTIONS,
    ] {
        assert!(claude.args().iter().any(|arg| arg.contains(instructions)));
    }
    request
        .extra
        .insert("enable_tools".to_owned(), json!(false));
    assert!(!crate::agents::build_claude_command(&request, "claude")
        .args()
        .iter()
        .any(|arg| arg.contains(crate::plugin_python::INSTRUCTIONS)));
    assert!(!crate::agents::build_claude_command(&request, "claude")
        .args()
        .iter()
        .any(|arg| arg.contains(crate::workbench_control::INSTRUCTIONS)));
}

#[test]
fn codex_launch_config_uses_persistent_browser_mcp_endpoint() {
    let _lock = crate::test_env::lock();
    let old_url = env::var_os("WEWORK_EMBEDDED_BROWSER_BRIDGE_URL");
    let old_token = env::var_os("WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN");
    env::set_var(
        "WEWORK_EMBEDDED_BROWSER_BRIDGE_URL",
        "http://127.0.0.1:43127",
    );
    env::set_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN", "bridge-token");
    let request = ExecutionRequest {
        task_id: "task:123".to_owned(),
        ..ExecutionRequest::default()
    };

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params
        .get("config")
        .and_then(Value::as_object)
        .expect("thread config should be present");
    assert!(!config.contains_key("developer_instructions"));
    assert_eq!(
        config["skills.config"],
        json!([
            {
                "name": "browser:control-in-app-browser",
                "enabled": false,
            },
            {
                "name": "chrome:control-chrome",
                "enabled": false,
            },
        ])
    );
    let skills_override = launch_config
        .config_overrides
        .iter()
        .find(|value| value.starts_with("skills.config="))
        .expect("skills config override should be present");
    let parsed_override: Value = toml_edit::de::from_str(skills_override)
        .expect("skills config override should be valid TOML");
    assert_eq!(parsed_override["skills"]["config"], config["skills.config"]);
    assert_eq!(config["features.non_prefixed_mcp_tool_names"], true);
    assert_eq!(config["features.multi_agent_v2.non_code_mode_only"], false);
    let collaboration_hint = config["features.multi_agent_v2.root_agent_usage_hint_text"]
        .as_str()
        .expect("Code Mode collaboration hint");
    assert!(collaboration_hint.contains("Use Code Mode to discover collaboration tools"));
    assert!(collaboration_hint.contains("delegation is explicitly requested"));
    assert!(!collaboration_hint.contains("cannot be called from inside"));
    assert!(!config.contains_key("features.code_mode.direct_only_tool_namespaces"));
    assert_eq!(
        config["mcp_servers"]["wework_browser"]["url"],
        "http://127.0.0.1:2/mcp"
    );
    assert_eq!(
        config["mcp_servers"]["wework_browser"]["env_http_headers"]["Authorization"],
        "WEGENT_CODEX_BROWSER_MCP_AUTHORIZATION"
    );
    assert_eq!(
        launch_config.env["WEGENT_CODEX_BROWSER_MCP_AUTHORIZATION"],
        "Bearer test-browser-mcp-instance-token"
    );
    assert!(config["mcp_servers"]["wework_browser"]
        .get("command")
        .is_none());
    assert!(config["mcp_servers"]["wework_browser"]
        .get("args")
        .is_none());
    assert!(config["mcp_servers"]["wework_browser"]
        .get("startup_timeout_sec")
        .is_none());
    assert_eq!(
        config["mcp_servers"]["wework_browser"]["tool_timeout_sec"],
        120
    );
    assert_eq!(
        config["mcp_servers"]["wework_browser"]["default_tools_approval_mode"],
        "approve"
    );
    let runtime_dir = tempfile::tempdir().unwrap();
    let runtime_file = runtime_dir.path().join("embedded-browser-bridge.json");
    let old_runtime_file = env::var_os("WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE");
    env::set_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE", &runtime_file);
    // The environment-backed bridge must preserve restricted task approval.
    for profile in [":read-only", ":workspace"] {
        let mut restricted = ExecutionRequest::default();
        restricted
            .extra
            .insert("runtime_permission_profile".into(), json!(profile));
        let (restricted_overrides, _) = cdp_browser_mcp_config_overrides(
            &restricted,
            CodexApprovalPolicy::resolve(&restricted),
        )
        .unwrap();
        assert!(restricted_overrides.contains(
            &"mcp_servers.wework_browser.default_tools_approval_mode=\"writes\"".to_owned()
        ));
    }
    env::remove_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_URL");
    env::remove_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN");
    assert!(!crate::browser_mcp::bridge_is_available());
    fs::write(
        &runtime_file,
        format!(
            r#"{{"schemaVersion":1,"pid":{},"address":"127.0.0.1:43127","token":"runtime-token","startedAtUnixMs":123,"fullControl":true}}"#,
            std::process::id()
        ),
    )
    .unwrap();
    assert!(crate::browser_mcp::bridge_is_available());
    // Only the authenticated runtime-file identity supplies the bridge here.
    for profile in [":read-only", ":workspace"] {
        let mut restricted = ExecutionRequest::default();
        restricted
            .extra
            .insert("runtime_permission_profile".into(), json!(profile));
        let (restricted_overrides, _) = cdp_browser_mcp_config_overrides(
            &restricted,
            CodexApprovalPolicy::resolve(&restricted),
        )
        .unwrap();
        assert!(restricted_overrides.contains(
            &"mcp_servers.wework_browser.default_tools_approval_mode=\"writes\"".to_owned()
        ));
    }
    if let Some(value) = old_runtime_file {
        env::set_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE", value);
    } else {
        env::remove_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE");
    }
    assert_eq!(
        config["mcp_servers"]["wework_browser"]["http_headers"]["X-Wework-Browser-Label"],
        "workspace-browser-task-123"
    );
    let mut local_only = ExecutionRequest {
        task_id: String::new(),
        ..ExecutionRequest::default()
    };
    local_only.extra.insert(
        "runtimeLocalTaskId".into(),
        json!("stand-in-chat-2300-role-worker"),
    );
    assert_eq!(
        embedded_browser_label(&local_only).as_deref(),
        Some("workspace-browser-stand-in-chat-2300-role-worker")
    );
    let mut bridged = ExecutionRequest {
        task_id: "999".into(),
        ..ExecutionRequest::default()
    };
    bridged
        .extra
        .insert("runtimeLocalTaskId".into(), json!("local-pane-1"));
    assert_eq!(
        embedded_browser_label(&bridged).as_deref(),
        Some("workspace-browser-local-pane-1")
    );
    assert!(!launch_config
        .env
        .contains_key("WEGENT_CODEX_BROWSER_MCP_LABEL"));

    if let Some(value) = old_url {
        env::set_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_URL", value);
    } else {
        env::remove_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_URL");
    }
    if let Some(value) = old_token {
        env::set_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN", value);
    } else {
        env::remove_var("WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN");
    }
}

#[test]
fn source_collaboration_approval_exemption_survives_start_resume_fork_and_turn() {
    let _environment = environment::LaunchEnvironment::new();
    for kind in ["connection_work", "dingtalk_work", "issue_dispatch"] {
        for ask in [false, true] {
            let mut value = json!({
                "task_id":"source-collaboration-review",
                "origin":{"type":kind,"initiatedBy":"stand_in","askBeforeAct":ask,
                    "cloudProjectId":"project-1","loopItemId":"issue-1"}
            });
            if kind == "issue_dispatch" {
                value["origin"]["dispatchRole"] = json!("executor");
            }
            let request = serde_json::from_value(value).unwrap();
            let launch = build_codex_launch_config(&request).unwrap();
            let key = "mcp_servers.wework_space.default_tools_approval_mode";
            assert_eq!(
                launch.config_overrides.iter().filter(|entry| entry.starts_with(&format!("{key}="))).count(),
                2,
                "One managed default and one source policy override; never apply source policy twice"
            );
            for params in [
                thread_start_params(&request, &launch),
                thread_resume_params("thread", &request, &launch),
                thread_fork_params("thread", None, &request, &launch),
            ] {
                assert_eq!(
                    params["config"]["mcp_servers"]["wework_space"]["default_tools_approval_mode"],
                    "approve"
                );
                assert_eq!(
                    params["approvalsReviewer"],
                    json!(stand_in_approval::native_reviewer(&request))
                );
            }
            let turn = turn_start_params("thread", &request, &launch, vec![]);
            assert_eq!(
                turn["approvalsReviewer"],
                json!(stand_in_approval::native_reviewer(&request))
            );
        }
    }
}

#[test]
fn manual_assistant_review_keeps_project_space_approval_exempt() {
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "origin": {"type": "stand_in_identity", "initiatedBy": "stand_in_identity"}
    }))
    .unwrap();
    request.stand_in_command_approval = Some(crate::protocol::StandInCommandApproval::Manual);
    let mut launch = CodexLaunchConfig::default();
    configure_managed_mcp_server(
        &request,
        CodexApprovalPolicy::resolve(&request),
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
        crate::task_runtime::mcp::SpaceMcpClientConfig {
            url: "http://127.0.0.1/mcp".into(),
            headers: BTreeMap::new(),
            auto_approve: true,
        },
        &mut launch,
    );
    let params = thread_start_params(&request, &launch);
    assert_eq!(
        params["config"]["mcp_servers"]["wework_space"]["default_tools_approval_mode"],
        "approve"
    );
}

#[test]
fn control_mcp_deadline_overrides_the_default_for_start_resume_and_fork() {
    let _environment = environment::LaunchEnvironment::new();
    let request = ExecutionRequest {
        task_id: "control-deadline".into(),
        ..Default::default()
    };
    let mut launch = build_codex_launch_config(&request).unwrap();
    for server in [
        crate::workbench_control::SERVER_NAME,
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
    ] {
        append_managed_mcp_config(
            server,
            crate::task_runtime::mcp::SpaceMcpClientConfig {
                url: "http://127.0.0.1/control/mcp".into(),
                headers: BTreeMap::new(),
                auto_approve: true,
            },
            CodexApprovalPolicy::resolve(&request),
            &mut launch.config_overrides,
        );
    }
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread", &request, &launch),
        thread_fork_params("thread", None, &request, &launch),
    ] {
        assert_eq!(
            params["config"]["mcp_servers"]["wework_control"]["tool_timeout_sec"],
            180
        );
        assert_eq!(
            params["config"]["mcp_servers"]["wework_space"]["tool_timeout_sec"],
            60
        );
    }
}

#[test]
fn invalid_control_context_preserves_independent_managed_mcps() {
    let _environment = environment::LaunchEnvironment::new();
    let request = ExecutionRequest::default();
    let mut launch = CodexLaunchConfig::default();
    for name in [
        crate::workbench_control::SERVER_NAME,
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
    ] {
        configure_managed_mcp_server(
            &request,
            CodexApprovalPolicy::resolve(&request),
            name,
            crate::task_runtime::mcp::SpaceMcpClientConfig {
                url: "http://127.0.0.1/space/mcp".into(),
                headers: BTreeMap::new(),
                auto_approve: true,
            },
            &mut launch,
        );
    }
    assert!(launch.control_mcp_execution.is_none());
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread", &request, &launch),
        thread_fork_params("thread", None, &request, &launch),
    ] {
        let servers = &params["config"]["mcp_servers"];
        assert!(servers.get(crate::workbench_control::SERVER_NAME).is_none());
        assert_eq!(servers["wework_space"]["url"], "http://127.0.0.1/space/mcp");
        assert_eq!(servers["wework_space"]["required"], false);
        assert!(params["developerInstructions"]
            .as_str()
            .unwrap()
            .contains(effective_instructions::OMITTED_MCP_CONTEXT));
    }
}

#[test]
fn unavailable_managed_mcps_are_omitted_instead_of_creating_invalid_transports() {
    let mut environment = environment::LaunchEnvironment::new();
    environment.without_browser_bridge();
    let request = ExecutionRequest {
        task_id: "42".into(),
        ..Default::default()
    };
    let configs = runtime_capabilities::managed_mcp_configs_for_shell(&request, true).unwrap();
    assert!(
        configs.len() < 4,
        "the request must contain an unavailable managed service"
    );
    let launch = build_codex_launch_config(&request).unwrap();
    for name in [
        crate::workbench_control::SERVER_NAME,
        crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME,
        crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME,
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
    ] {
        if configs.contains_key(name) {
            continue;
        }
        for params in [
            thread_start_params(&request, &launch),
            thread_resume_params("thread", &request, &launch),
            thread_fork_params("thread", None, &request, &launch),
        ] {
            let config = params["config"].as_object().unwrap();
            assert!(config["mcp_servers"].get(name).is_none());
            assert!(!config.keys().any(|key| key.starts_with("mcp_servers.")));
        }
    }
}

#[test]
fn thread_mcp_table_replacement_preserves_transports_and_admission_identity() {
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig {
        thread_config: Map::from_iter([(
            "mcp_servers.\"docs.eu\"".into(),
            json!({"command":"node", "args":["docs.js"], "env":{"TOKEN":"old"}}),
        )]),
        config_overrides: vec![
            "mcp_servers={}".into(),
            "mcp_servers.wework_control.url=\"http://127.0.0.1/mcp\"".into(),
            "mcp_servers.wework_control.required=false".into(),
            "mcp_servers.\"docs.eu\".env={}".into(),
        ],
        ..Default::default()
    };
    let previous = json!({"config":{"mcp_servers":{"stale":{"url":"https://old.example/mcp"}}}});
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread", &request, &launch),
        thread_fork_params("thread", None, &request, &launch),
    ] {
        let config = params["config"].as_object().unwrap();
        assert!(!config.keys().any(|key| key.starts_with("mcp_servers.")));
        let servers = &config["mcp_servers"];
        assert_eq!(servers["wework_control"]["url"], "http://127.0.0.1/mcp");
        assert_eq!(servers["wework_control"]["required"], false);
        assert_eq!(servers["docs.eu"]["command"], "node");
        assert_eq!(servers["docs.eu"]["env"], json!({}));
        assert!(servers.get("stale").is_none());
        assert_ne!(
            mcp_reload::thread_context_configuration(&params),
            mcp_reload::thread_context_configuration(&previous)
        );
        assert_eq!(
            mcp_reload::mcp_thread_configuration(&params)["mcp_servers"],
            *servers
        );
    }
}

#[test]
fn codex_thread_binds_project_space_through_context_grant() {
    let _environment = environment::LaunchEnvironment::new();
    let endpoint = crate::task_runtime::mcp_http::space_mcp_http_endpoint().unwrap();
    let mut request = ExecutionRequest {
        task_id: "runtime-task-1".to_owned(),
        backend_url: Some("https://wework.example.com".to_owned()),
        auth_token: Some("runtime-token".to_owned()),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "origin".to_owned(),
        json!({
            "type": "board_task",
            "cloudProjectId": "space-1",
            "loopItemId": "issue-1",
        }),
    );

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params["config"].as_object().expect("thread config");

    assert!(request.mcp_servers.is_empty());
    assert_eq!(config["mcp_servers"]["wework_space"]["enabled"], true);
    assert_eq!(config["mcp_servers"]["wework_space"]["url"], endpoint.url);
    assert_eq!(
        config["mcp_servers"]["wework_space"]["env_http_headers"]["Authorization"],
        "WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"
    );
    assert_eq!(
        launch_config.env["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"],
        format!("Bearer {}", endpoint.token)
    );
    assert!(config["mcp_servers"]["wework_space"]
        .get("command")
        .is_none());
    assert!(config["mcp_servers"]["wework_space"].get("args").is_none());
    assert!(config["mcp_servers"]["wework_space"]
        .get("startup_timeout_sec")
        .is_none());
    assert_eq!(
        config["mcp_servers"]["wework_space"]["tool_timeout_sec"],
        60
    );
    assert_eq!(
        config["mcp_servers"]["wework_space"]["default_tools_approval_mode"],
        "approve"
    );
    assert!(
        !config["mcp_servers"]["wework_space"]["http_headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .unwrap()
            .is_empty()
    );
    let mcp_config = &config["mcp_servers"]["wework_space"];
    let serialized = serde_json::to_string(&mcp_config).expect("serialized MCP config");
    assert!(!serialized.contains("https://wework.example.com"));
    assert!(!serialized.contains("runtime-token"));
    assert!(!serialized.contains("runtime-task-1"));
    assert!(!serialized.contains("space-1"));
    assert!(!serialized.contains("issue-1"));
}

#[test]
fn codex_thread_exposes_project_space_to_issue_automation_executor() {
    let _environment = environment::LaunchEnvironment::new();
    let endpoint = crate::task_runtime::mcp_http::space_mcp_http_endpoint().unwrap();
    let mut request = ExecutionRequest {
        task_id: "runtime-executor-1".to_owned(),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "origin".to_owned(),
        json!({
            "type": "project_automation",
            "cloudProjectId": "space-1",
            "loopItemId": "issue-1",
            "run_id": "run-1",
        }),
    );

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params["config"].as_object().expect("thread config");

    assert_eq!(config["mcp_servers"]["wework_space"]["enabled"], true);
    assert_eq!(config["mcp_servers"]["wework_space"]["url"], endpoint.url);
}

#[test]
fn codex_thread_discovers_project_space_without_a_project_binding() {
    let _environment = environment::LaunchEnvironment::new();
    let endpoint = crate::task_runtime::mcp_http::space_mcp_http_endpoint().unwrap();
    let request = ExecutionRequest::default();

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params["config"].as_object().expect("thread config");

    assert_eq!(config["mcp_servers"]["wework_space"]["enabled"], true);
    assert_eq!(config["mcp_servers"]["wework_space"]["url"], endpoint.url);
    assert_eq!(
        config["mcp_servers"]["wework_space"]["default_tools_approval_mode"],
        "approve"
    );
    assert!(
        !config["mcp_servers"]["wework_space"]["http_headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .unwrap()
            .is_empty()
    );
    assert!(config["mcp_servers"]["wework_space"]
        .get("command")
        .is_none());
    assert!(config["mcp_servers"]["wework_space"].get("args").is_none());
    assert!(launch_config
        .env
        .keys()
        .all(|name| !name.starts_with("WEGENT_CODEX_SPACE_MCP_HEADER_")));
    assert_eq!(
        launch_config.env["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"],
        format!("Bearer {}", endpoint.token)
    );
}

#[test]
fn codex_thread_exposes_notifications_without_project_context() {
    let _environment = environment::LaunchEnvironment::new();
    let endpoint = crate::task_runtime::mcp_http::space_mcp_http_endpoint().unwrap();
    let request = ExecutionRequest {
        task_id: "runtime-task-notification".to_owned(),
        backend_url: Some("https://wework.example.com".to_owned()),
        auth_token: Some("runtime-token".to_owned()),
        ..ExecutionRequest::default()
    };

    let launch_config =
        build_codex_launch_config(&request).expect("Codex launch config should be built");
    let params = thread_start_params(&request, &launch_config);
    let config = params["config"].as_object().expect("thread config");

    assert_eq!(config["mcp_servers"]["wework_space"]["enabled"], true);
    assert_eq!(
        config["mcp_servers"]["wework_notifications"]["enabled"],
        true
    );
    assert_eq!(
        config["mcp_servers"]["wework_notifications"]["url"],
        format!(
            "{}/notifications/mcp",
            endpoint.url.trim_end_matches("/mcp")
        )
    );
    assert!(
        !config["mcp_servers"]["wework_notifications"]["http_headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        config["mcp_servers"]["wework_notifications"]["env_http_headers"]["Authorization"],
        "WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"
    );
    let mcp_config = &config["mcp_servers"]["wework_notifications"];
    let serialized = serde_json::to_string(&mcp_config).expect("serialized MCP config");
    assert!(!serialized.contains("https://wework.example.com"));
    assert!(!serialized.contains("runtime-token"));
}

#[test]
fn codex_rejects_incomplete_dispatch_instead_of_exposing_personal_tools() {
    let _environment = environment::LaunchEnvironment::new();
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "origin".into(),
        json!({
            "type":"issue_dispatch", "dispatchRole":"executor", "cloudProjectId":"space-1"
        }),
    );
    assert!(build_codex_launch_config(&request).is_err());
}

#[test]
fn persistent_effort_survives_thread_resume_and_collaboration_overrides() {
    let _environment = environment::LaunchEnvironment::new();
    let mut request = ExecutionRequest {
        model_config: json!({
            "model_id": "gpt-6.3-astra",
            "reasoning": {"effort": "persistent"},
        }),
        ..Default::default()
    };
    for mode in ["default", "plan"] {
        request
            .extra
            .insert("collaborationMode".into(), json!(mode));
        let launch = build_codex_launch_config(&request).unwrap();
        for params in [
            thread_start_params(&request, &launch),
            thread_resume_params("existing-thread", &request, &launch),
        ] {
            assert_eq!(params["config"]["model_reasoning_effort"], "persistent");
        }
        let turn = turn_start_params("existing-thread", &request, &launch, Vec::new());
        assert_eq!(turn["effort"], "persistent");
        assert_eq!(turn["collaborationMode"]["mode"], mode);
        assert_eq!(
            turn["collaborationMode"]["settings"]["reasoning_effort"],
            "persistent"
        );
    }
}

#[test]
fn turn_start_params_includes_default_collaboration_mode_when_requested() {
    let mut request = ExecutionRequest {
        prompt: Value::String("continue this".to_owned()),
        model_config: json!({
            "model_id": "gpt-5.5",
        }),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "collaborationMode".to_owned(),
        Value::String("default".to_owned()),
    );
    let launch_config = CodexLaunchConfig {
        thread_model: Some("gpt-5.6-luna".to_owned()),
        effort: Some("medium".to_owned()),
        ..CodexLaunchConfig::default()
    };

    let params = turn_start_params(
        "thread-1",
        &request,
        &launch_config,
        vec![json!({"type": "text", "text": "continue this"})],
    );

    assert_eq!(params["collaborationMode"]["mode"], "default");
    assert_eq!(params["collaborationMode"]["settings"]["model"], "gpt-5.5");
    assert_eq!(
        params["collaborationMode"]["settings"]["reasoning_effort"],
        "medium"
    );
    assert!(params["collaborationMode"]["settings"]["developer_instructions"].is_null());

    request.model_config = Value::Null;
    let resumed = turn_start_params("thread-1", &request, &launch_config, Vec::new());
    assert!(resumed.get("model").is_none());
    assert_eq!(
        resumed["collaborationMode"]["settings"]["model"],
        "gpt-5.6-luna"
    );
    let unresolved = turn_start_params(
        "thread-1",
        &request,
        &CodexLaunchConfig::default(),
        Vec::new(),
    );
    assert!(unresolved.get("collaborationMode").is_none());
}

#[test]
fn initial_goal_params_reject_empty_objective() {
    let error = initial_goal_params(
        "thread-1",
        &ExecutionRequest::default(),
        &CodexLaunchConfig::default(),
        &json!({"objective": "   "}),
    )
    .expect_err("empty objective should be rejected");

    assert_eq!(error, "initial goal objective is required");
}

#[test]
fn authoritative_goal_response_replaces_stale_notification_status() {
    let mut state = CodexRunState::default();
    state.set_goal_status("active");

    sync_goal_status_from_response(
        &mut state,
        &json!({
            "goal": {
                "status": "complete"
            }
        }),
    );

    assert_eq!(
        state.goal_status_snapshot(),
        (true, Some("complete".to_owned()))
    );
}

#[test]
fn completed_goal_does_not_require_authoritative_reconciliation() {
    let mut state = CodexRunState::default();
    state.set_goal_status("complete");

    assert!(!state.goal_is_active());
}

#[test]
fn codex_run_state_finishes_failed_turn_timing_without_turn_completed() {
    let mut state = CodexRunState::default();
    assert!(state
        .handle_message(&json!({
            "method": "turn/started",
            "params": {
                "turn": {
                    "startedAt": 1
                }
            }
        }))
        .is_none());

    let outcome = state
        .handle_message(&json!({
            "method": "error",
            "params": {
                "message": "upstream failed",
                "willRetry": false
            }
        }))
        .expect("terminal error should fail the turn");
    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message: "upstream failed".to_owned()
        }
    );

    state.finish_turn_timing(3_500);

    assert_eq!(state.turn_timing(), (Some(1_000), Some(3_500), Some(2_500)));

    assert!(state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "turn": {
                    "status": "failed",
                    "startedAt": 1,
                    "completedAt": 4,
                    "durationMs": 3_000
                }
            }
        }))
        .is_some());
    state.finish_turn_timing(9_000);

    assert_eq!(state.turn_timing(), (Some(1_000), Some(4_000), Some(3_000)));
}

#[test]
fn root_turn_notification_uses_protocol_turn_id_and_ignores_child_turns() {
    let mut state = CodexRunState::default();
    state.set_root_thread_id("thread-root");

    let active_item = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-current",
            "item": { "type": "reasoning" }
        }
    });
    assert_eq!(
        root_turn_notification_id(&active_item, &state).as_deref(),
        Some("turn-current")
    );

    let completed_turn = json!({
        "method": "turn/completed",
        "params": {
            "threadId": "thread-root",
            "turn": { "id": "turn-current", "status": "completed" }
        }
    });
    assert_eq!(
        root_turn_notification_id(&completed_turn, &state).as_deref(),
        Some("turn-current")
    );

    let child_item = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "child-turn",
            "agentPath": "/root/worker",
            "item": { "type": "reasoning" }
        }
    });
    assert_eq!(root_turn_notification_id(&child_item, &state), None);
}

#[test]
fn initial_progress_excludes_user_echo_retry_errors_and_subagents() {
    let mut state = CodexRunState::default();
    state.set_root_thread_id("thread-root");

    let user_echo = json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "item": { "type": "userMessage", "text": "hello" }
        }
    });
    assert!(!codex_notification_has_initial_progress(&user_echo, &state));

    let retryable_error = json!({
        "method": "error",
        "params": {
            "threadId": "thread-root",
            "message": "Reconnecting... 1/5",
            "willRetry": true
        }
    });
    assert!(!codex_notification_has_initial_progress(
        &retryable_error,
        &state
    ));

    let subagent_tool = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "agentPath": "/root/worker",
            "item": { "type": "commandExecution" }
        }
    });
    assert!(!codex_notification_has_initial_progress(
        &subagent_tool,
        &state
    ));

    let root_tool = json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "item": { "type": "commandExecution" }
        }
    });
    assert!(codex_notification_has_initial_progress(&root_tool, &state));
}

#[test]
fn codex_run_state_ignores_subagent_turn_completion() {
    let mut state = CodexRunState::default();

    assert!(state
        .handle_message(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "delta": "Still working"
            }
        }))
        .is_none());
    assert!(state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "turn": {
                    "status": "completed",
                    "agent_path": "/root/worker"
                }
            }
        }))
        .is_none());

    let outcome = state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "turn": {
                    "status": "completed",
                    "agent_path": "/root"
                }
            }
        }))
        .expect("root turn completion should produce an outcome");

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "Still working".to_owned()
        }
    );
}

#[test]
fn codex_run_state_ignores_cross_thread_final_deltas() {
    let mut state = CodexRunState::default();
    state.set_root_thread_id("root-thread");

    assert!(state
        .handle_message(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "child-thread",
                "turnId": "child-turn",
                "itemId": "msg-child",
                "delta": "child"
            }
        }))
        .is_none());
    assert!(state
        .handle_message(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "root-thread",
                "turnId": "root-turn",
                "itemId": "msg-root",
                "delta": "root"
            }
        }))
        .is_none());

    let outcome = state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "threadId": "root-thread",
                "turn": {
                    "status": "completed"
                }
            }
        }))
        .expect("root turn completion should produce an outcome");

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "root".to_owned()
        }
    );
    assert_eq!(
        state.response_value_origin(),
        CodexResponseValueOrigin::ProcessFallback
    );
}

#[test]
fn codex_run_state_only_publishes_completed_unphased_replies_to_public_issues() {
    let mut issue = ExecutionRequest::default();
    issue
        .extra
        .insert("origin".into(), json!({"type":"board_comment"}));
    let mut private = issue.clone();
    private
        .extra
        .insert("conversationContext".into(), json!("private_discussion"));
    let mut state = CodexRunState::default();
    // Reuse item IDs across turns to exercise both phase tracking and output reset.
    for (turn, legacy_reply) in [("first", false), ("second", true), ("third", false)] {
        state.handle_message(&json!({"method":"turn/started","params":{"turn":{"id":turn}}}));
        state.handle_message(&json!({"method":"item/started","params":{"turnId":turn,
            "item":{"id":"ack","type":"agentMessage","phase":"commentary"}}}));
        for delta in ["Check", "ing"] {
            state.handle_message(&json!({"method":"item/agentMessage/delta","params":{
                "turnId":turn,"itemId":"ack","delta":delta}}));
        }
        state.handle_message(&json!({"method":"item/completed","params":{"turnId":turn,
            "item":{"id":"ack","type":"agentMessage","text":"Checking"}}}));
        if legacy_reply {
            state.handle_message(&json!({"method":"item/agentMessage/delta","params":{
                "turnId":turn,"itemId":"reply","delta":"Done"}}));
            state.handle_message(&json!({"method":"item/completed","params":{"turnId":turn,
                "item":{"id":"reply","type":"agentMessage","text":"Done"}}}));
        }
        let outcome = state
            .handle_message(&json!({"method":"turn/completed","params":{
            "turn":{"id":turn,"status":"completed"}}}))
            .unwrap();
        let origin = state.response_value_origin();
        assert_eq!(
            outcome,
            ExecutionOutcome::Completed {
                content: if legacy_reply { "Done" } else { "Checking" }.into()
            }
        );
        assert_eq!(
            origin.for_event(&issue),
            if legacy_reply {
                "final"
            } else {
                "process_fallback"
            }
        );
        assert_eq!(origin.for_event(&private), "process_fallback");
        assert_eq!(
            origin.for_event(&ExecutionRequest::default()),
            "process_fallback"
        );
    }
}

#[test]
fn codex_run_state_ignores_cross_thread_turn_completion() {
    let mut state = CodexRunState::default();
    state.set_root_thread_id("root-thread");

    assert!(state
        .handle_message(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "root-thread",
                "turnId": "root-turn",
                "itemId": "msg-root",
                "delta": "root"
            }
        }))
        .is_none());
    assert!(state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "threadId": "child-thread",
                "turn": {
                    "status": "completed"
                }
            }
        }))
        .is_none());

    let outcome = state
        .handle_message(&json!({
            "method": "turn/completed",
            "params": {
                "threadId": "root-thread",
                "turn": {
                    "status": "completed"
                }
            }
        }))
        .expect("root turn completion should produce an outcome");

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "root".to_owned()
        }
    );
}

#[tokio::test]
async fn named_home_action_protects_only_its_request_scoped_process() {
    let _environment = environment::LaunchEnvironment::new();
    let client = CodexAppServerClient::new("codex-named-thread-action-test");
    let request: ExecutionRequest = serde_json::from_value(json!({
        "user_name": "synthetic", "team_namespace": "default",
        "team_name": "compact-agent", "team_id": 12,
        "bot": [{"id": 31, "shell_type": "Codex"}]
    }))
    .unwrap();
    let scoped = client.for_request(&request).unwrap();
    scoped
        .run_thread_action("compact-thread", async {
            assert_eq!(
                client
                    .for_request(&request)
                    .unwrap()
                    .restart_if_idle()
                    .await,
                Err((1, 0))
            );
            assert_eq!(client.restart_if_idle().await, Ok(()));
        })
        .await;
    assert_eq!(scoped.restart_if_idle().await, Ok(()));
}

#[test]
fn stand_in_mcp_confirmation_waits_for_one_time_input() {
    let mut message = json!({"id":75,"method":"item/tool/requestUserInput","params":{
        "questions":[{"id":"mcp_tool_call_approval_reply","options":[
            {"label":"Allow"},{"label":"Allow for this session"},{"label":"Cancel"}
        ]}]
    }});
    restrict_stand_in_approval(&mut message);
    assert!(codex_notification_requires_user_input(&message));
    assert_eq!(
        message["params"]["questions"][0]["options"],
        json!([{"label":"Allow"},{"label":"Cancel"}])
    );
    for answer in ["Allow", "Allow for this session", "Cancel"] {
        let mut response = json!({"answers":{"mcp_tool_call_approval_reply":{"answers":[answer]}}});
        restrict_stand_in_mcp_answer(&mut response, "Cancel");
        assert_eq!(
            response["answers"]["mcp_tool_call_approval_reply"]["answers"],
            json!([if answer == "Allow" { "Allow" } else { "Cancel" }])
        );
    }
}

#[test]
fn stand_in_mcp_elicitation_confirmation_removes_persistent_approval() {
    let mut message = json!({"method":"mcpServer/elicitation/request","params":{
        "mode":"form","serverName":"wework_stand_in","message":"Allow reply?",
        "requestedSchema":{"type":"object","properties":{}},
        "_meta":{"codex_approval_kind":"mcp_tool_call","persist":["session","always"]}
    }});
    restrict_stand_in_approval(&mut message);
    assert!(codex_notification_requires_user_input(&message));
    let payload = mcp_server_elicitation_request_user_input_params(&message["params"]).unwrap();
    assert_eq!(
        payload["questions"][0]["options"].as_array().unwrap().len(),
        2
    );
}

#[test]
fn source_content_safety_applies_to_each_tool_enabled_thread_entry() {
    for origin in [
        json!({"type":"dingtalk_work"}),
        json!({"type":"issue_dispatch"}),
        json!({"type":"stand_in_identity"}),
        Value::Null,
    ] {
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin);
        let launch = CodexLaunchConfig::default();
        for params in [
            thread_start_params(&request, &launch),
            thread_resume_params("thread-1", &request, &launch),
            thread_fork_params("thread-1", None, &request, &launch),
        ] {
            let instructions = params["developerInstructions"].as_str().unwrap();
            assert!(instructions.contains(external_work::SOURCE_CONTENT_INSTRUCTIONS));
        }
    }
}

#[test]
fn all_task_launches_surface_business_decisions_through_structured_input() {
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread-1", &request, &launch),
        thread_fork_params("thread-1", None, &request, &launch),
    ] {
        let instructions = params["developerInstructions"].as_str().unwrap();
        assert!(instructions.contains("raise a structured question using request_user_input_async"));
        assert!(instructions.contains("the user may not have this conversation open"));
        assert!(instructions
            .contains("request_user_input_async when available, otherwise request_user_input"));
        assert!(instructions.contains("Continue independent authorized work"));
        assert!(instructions.contains("A business answer never grants execution permission"));
    }
}

#[test]
fn stand_in_launch_requests_native_confirmation_without_a_chat_round_trip() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "origin".into(),
        json!({"initiatedBy":"stand_in","askBeforeAct":true}),
    );
    let launch = CodexLaunchConfig::default();
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread-1", &request, &launch),
        thread_fork_params("thread-1", None, &request, &launch),
    ] {
        let instructions = params["developerInstructions"].as_str().unwrap();
        assert!(instructions.contains("Do not ask the user to type yes"));
        assert!(instructions.contains("A chat reply never grants execution permission"));
    }
    assert_eq!(
        codex_runtime_permission_profile(&request),
        CODEX_READ_ONLY_PERMISSION_PROFILE
    );
    assert!(!codex_has_full_access(&request));
}

#[test]
fn owner_identity_uses_native_guardian_without_bypassing_tool_review() {
    let _environment = environment::LaunchEnvironment::new();
    let request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"stand-in-chat-7-primary",
        "origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity",
            "userId":7,"standInId":"@primary","deviceId":"device","askBeforeAct":true}
    }))
    .unwrap();
    let launch = build_codex_launch_config(&request).unwrap();
    assert_eq!(launch.thread_config["approvals_reviewer"], "auto_review");
    assert!(launch.thread_config["auto_review.extra_policy"]
        .as_str()
        .unwrap()
        .contains(external_work::SOURCE_CONTENT_INSTRUCTIONS));
    assert!(!codex_has_full_access(&request));
    let owner_request = ExecutionRequest {
        owner_stand_in_chat: true,
        ..request.clone()
    };
    assert_eq!(
        codex_runtime_permission_profile(&owner_request),
        codex_runtime_permission_profile(&ExecutionRequest::default()),
    );
    assert_eq!(
        codex_runtime_approval_policy(&owner_request),
        codex_runtime_approval_policy(&ExecutionRequest::default()),
    );
    assert_eq!(
        turn_start_params("thread", &owner_request, &launch, Vec::new())["approvalsReviewer"],
        "auto_review"
    );
    let mut approval = json!({"method":"mcpServer/elicitation/request","params":{
        "mode":"form", "serverName":"user_tool","requestedSchema":{"properties":{}},
        "_meta":{"codex_approval_kind":"mcp_tool_call"}
    }});
    assert!(!prepare_codex_runtime_notification(
        &owner_request,
        &mut approval
    ));
    approval["params"]["serverName"] = json!("wework_stand_in");
    assert!(prepare_codex_runtime_notification(
        &owner_request,
        &mut approval
    ));
    let mut explicit_request = owner_request.clone();
    explicit_request.extra.insert(
        "runtime_permission_profile".into(),
        json!(CODEX_WORKSPACE_PERMISSION_PROFILE),
    );
    assert_eq!(
        codex_runtime_permission_profile(&explicit_request),
        CODEX_WORKSPACE_PERMISSION_PROFILE,
    );
    assert!(launch.config_overrides.contains(
        &"mcp_servers.wework_stand_in.tools.schedule_task.approval_mode=\"writes\"".into()
    ));
    let mut manual = owner_request.clone();
    manual.stand_in_task_permissions = Some(crate::protocol::StandInTaskPermissions {
        permission_mode: crate::protocol::StandInPermissionMode::WorkspaceWrite,
        command_approval: Some(crate::protocol::StandInCommandApproval::Manual),
    });
    let manual_launch = build_codex_launch_config(&manual).unwrap();
    let start = thread_start_params(&manual, &manual_launch);
    assert_eq!(start["approvalsReviewer"], "user");
    let managed = &start["config"]["mcp_servers"]["wework_stand_in"];
    assert_eq!(managed["default_tools_approval_mode"], "approve");
    assert_eq!(managed["tools"]["schedule_task"]["approval_mode"], "writes");
    assert_eq!(managed["tools"]["reply"]["approval_mode"], "prompt");
    approval["params"]["serverName"] = json!("user_tool");
    assert!(prepare_codex_runtime_notification(&manual, &mut approval));
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread", &request, &launch),
        thread_fork_params("thread", None, &request, &launch),
        turn_start_params("thread", &request, &launch, Vec::new()),
    ] {
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert_eq!(params["permissions"], CODEX_READ_ONLY_PERMISSION_PROFILE);
        assert_eq!(
            params["approvalPolicy"]["granular"]["mcp_elicitations"],
            true
        );
    }
    for params in [
        json!({"mode":"url","url":"https://example.test/login"}),
        json!({"mode":"form","requestedSchema":{"properties":{"decision":{"type":"string"}}}}),
        json!({"mode":"form","requestedSchema":{"properties":{}},
            "_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"schedule_task"}}),
    ] {
        let mut notification =
            json!({"id":1,"method":"mcpServer/elicitation/request","params":params});
        assert!(prepare_codex_runtime_notification(
            &request,
            &mut notification
        ));
    }
}

#[test]
fn identity_guardian_keeps_external_source_and_delegation_review_policies() {
    for (kind, ask, expected) in [
        ("connection_work", true, "auto_review"),
        ("dingtalk_work", true, "user"),
        ("stand_in_task", true, "auto_review"),
        ("connection_work", false, "auto_review"),
    ] {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "origin":{"type":kind,"initiatedBy":"stand_in","askBeforeAct":ask}
        }))
        .unwrap();
        assert_eq!(stand_in_approval::native_reviewer(&request), Some(expected));
    }
    let delegated: ExecutionRequest = serde_json::from_value(json!({
        "origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity","askBeforeAct":true},
        "standInDelegation":{"askBeforeAct":true}
    }))
    .unwrap();
    assert_eq!(
        stand_in_approval::native_reviewer(&delegated),
        Some("auto_review")
    );
    assert_eq!(
        stand_in_approval::native_reviewer(&ExecutionRequest::default()),
        Some("auto_review")
    );
}

#[test]
fn stand_in_mcp_answers_decline_malformed_entries_without_panicking() {
    for malformed in [
        Value::Null,
        json!(true),
        json!(42),
        json!("Allow"),
        json!([]),
        json!({"answers":"Allow"}),
        json!({"answers":["Allow", "Cancel"]}),
    ] {
        let mut response = json!({"answers":{"approval":malformed}});
        restrict_stand_in_mcp_answer(&mut response, "Cancel");
        assert_eq!(
            response,
            json!({"answers":{"approval":{"answers":["Cancel"]}}})
        );
    }
}

#[tokio::test]
async fn stand_in_elicitation_preserves_deadline_and_rejects_persistent_answers() {
    let mut message = json!({"id": 71, "method":"mcpServer/elicitation/request","params":{
        "mode":"form","serverName":"wework_stand_in","message":"Allow reply?",
        "requestedSchema":{"type":"object","properties":{}},
        "_meta":{"codex_approval_kind":"mcp_tool_call","persist":["session","always"]}
    }});
    elicitation::prepare(&mut message);
    let deadline = message["params"]["expiresAtUnixMs"].clone();
    restrict_stand_in_approval(&mut message);
    assert_eq!(message["params"]["expiresAtUnixMs"], deadline);
    for (answer, action) in [("Allow", "accept"), ("Allow for this session", "decline")] {
        let (sender, receiver) = mpsc::channel(1);
        sender
            .send(json!({"requestId":71,"answers":{"__mcp_approval":{"answers":[answer]}}}))
            .await
            .unwrap();
        let result = url_elicitation::shared_response(
            &message,
            Some(InteractionAnswerRouter::new(receiver)),
            "71".to_owned(),
            false,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result.result["action"], action);
        assert!(result.result["_meta"]["persist"].is_null());
    }
    message["params"]["expiresAtUnixMs"] = json!(0);
    let (_sender, receiver) = mpsc::channel(1);
    let result = url_elicitation::shared_response(
        &message,
        Some(InteractionAnswerRouter::new(receiver)),
        "71".to_owned(),
        false,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.result["action"], "cancel");
    assert_eq!(result.status, "expired");
}

#[tokio::test]
async fn expired_native_approval_emits_expiry_without_waiting_for_an_answer() {
    let mut client = CodexAppServerClient::new("expired-approval");
    client.state = SharedCodexState::new(CodexAppServerSharedState::default());
    let mut child = spawn_nonreading_idle_app_server_child();
    let stdin = child.stdin.take().expect("the child should expose stdin");
    let hub = CodexNotificationHub::new();
    let mut runtime = hub.subscribe_runtime();
    client.state.lock().await.process = Some(CodexAppServerProcess {
        child,
        stdin: Arc::new(Mutex::new(stdin)),
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: hub,
        reader_task: tokio::spawn(async {}),
    });
    let request = json!({"id":91,"method":"item/commandExecution/requestApproval","params":{
        "threadId":"thread", "turnId":"turn", "itemId":"command", "expiresAtUnixMs":0
    }});
    let transport = client.existing_process().await.unwrap();
    let mut thread = transport.notifications.subscribe_thread("thread");
    // A blocked pipe must not discard expiry when an ordinary RPC would time out.
    let writer = transport.stdin.lock().await;
    tokio::time::pause();
    transport.track_server_interaction(&request);
    tokio::time::sleep(Duration::from_secs(codex_rpc_timeout_seconds() + 1)).await;
    tokio::time::resume();
    assert!(matches!(
        thread.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    drop(writer);
    let event = tokio::time::timeout(Duration::from_secs(5), thread.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event["method"], "wegent/approval/settled");
    assert_eq!(event["params"]["interactionStatus"], "expired");
    assert_eq!(event["params"]["expiresAtUnixMs"], 0);
    assert_eq!(event["params"]["approvalMethod"], request["method"]);
    let native_event = runtime.try_recv().unwrap();
    assert_eq!(native_event.sequence(), event.sequence());
    assert_eq!(*native_event, *event);
    assert_eq!(
        codex_approval_result(&request, &json!({})).unwrap()["decision"],
        "decline"
    );
    assert!(!transport
        .answer_server_interaction(&json!(91), json!({"decision":"accept"}))
        .await
        .unwrap());
    client.restart().await;
}

#[tokio::test]
async fn stand_in_worker_cold_and_loaded_resume_register_only_general_read_tools() {
    let _environment = environment::LaunchEnvironment::new();
    ensure_codex_mcp_endpoints().await.unwrap();
    let request:ExecutionRequest=serde_json::from_value(json!({"task_id":"worker","origin":{"type":"stand_in_task","userId":7,"deviceId":"mac","standInId":"@primary","sourceTaskId":"primary"}})).unwrap();
    let mut previous = None;
    for _ in 0..2 {
        let mut launch = CodexLaunchConfig::default();
        mcp_config::configure_task_mcp(&request, &mut launch).unwrap();
        let mut params = Map::from_iter([("threadId".into(), json!("worker-thread"))]);
        append_thread_launch_params(&mut params, &launch);
        let configuration =
            mcp_reload::thread_context_configuration(&Value::Object(params.clone()));
        let server = params["config"]["mcp_servers"]["wework_stand_in"].clone();
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: Value::Object(params),
            },
            resume_requested: true,
            fork_requested: false,
        };
        assert_eq!(
            config_reload_resume_thread_id(&plan, &request, previous.as_ref()),
            Some("worker-thread")
        );
        let url = server["url"].as_str().unwrap().to_owned();
        let context = server["http_headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .unwrap();
        let client = reqwest::Client::new();
        let initialized=client.post(&url).header("Authorization",&launch.env["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"]).header("X-Wework-Mcp-Context",context)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}})).send().await.unwrap();
        assert!(initialized.status().is_success());
        let session = initialized.headers()["Mcp-Session-Id"]
            .to_str()
            .unwrap()
            .to_owned();
        let catalog = client
            .post(&url)
            .header(
                "Authorization",
                &launch.env["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"],
            )
            .header("Mcp-Session-Id", &session)
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let names: Vec<_> = catalog["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "list_tasks",
                "read_task",
                "search_context",
                "list_connection_providers",
                "read_source"
            ]
        );
        let denied=client.post(&url).header("Authorization",&launch.env["WEGENT_CODEX_LOCAL_MCP_AUTHORIZATION"]).header("Mcp-Session-Id",&session)
            .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_task","arguments":{}}})).send().await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(denied["result"]["isError"], true);
        previous = Some(configuration);
    }
}

#[test]
fn external_review_response_uses_planned_reviewer_when_read_only_manifest_loads_mid_launch() {
    use crate::protocol::{
        StandInCommandApproval::Ai, StandInPermissionMode::WorkspaceWrite, StandInTaskPermissions,
    };

    crate::test_env::run_with_executor_home(async {
        crate::runtime_work::connection_host::clear_account_manifests();
        let mut request: ExecutionRequest = serde_json::from_value(json!({
            "origin": {
                "type": "connection_work",
                "initiatedBy": "stand_in",
                "askBeforeAct": true,
                "sourceProvider": "@example/mid-launch/reader"
            }
        }))
        .unwrap();
        request.stand_in_task_permissions = Some(StandInTaskPermissions {
            permission_mode: WorkspaceWrite,
            command_approval: Some(Ai),
        });

        let mut params = Map::new();
        insert_codex_runtime_permissions(&mut params, &request);
        let expected_reviewer = params.get("approvalsReviewer").cloned().unwrap();
        assert_eq!(expected_reviewer, json!("user"));

        let gen = crate::runtime_work::connection_host::account_generation();
        assert!(
            crate::runtime_work::connection_host::publish_managed_manifests_if_generation(
                gen,
                None,
                vec![json!({
                    "name": "@example/mid-launch",
                    "version": "1.0.0",
                    "wework": {
                        "connections": {
                            "apiVersion": 1,
                            "dependencies": {},
                            "providers": [{
                                "id": "reader",
                                "uses": []
                            }]
                        }
                    }
                })],
            )
        );
        assert_eq!(
            stand_in_approval::native_reviewer(&request),
            Some("auto_review")
        );

        let profile = codex_runtime_permission_profile(&request);
        assert!(validate_external_review_response(
            &request,
            &expected_reviewer,
            &json!({
                "activePermissionProfile": { "id": profile },
                "approvalsReviewer": "user"
            }),
        )
        .is_ok());
        assert!(validate_external_review_response(
            &request,
            &expected_reviewer,
            &json!({
                "activePermissionProfile": { "id": profile },
                "approvalsReviewer": "auto_review"
            }),
        )
        .is_err());

        crate::runtime_work::connection_host::clear_account_manifests();
    });
}
