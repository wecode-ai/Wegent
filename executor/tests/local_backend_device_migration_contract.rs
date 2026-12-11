// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::VecDeque,
    future::Future,
    io::{Cursor, Write},
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::Duration,
};

use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use wegent_execution_contracts::ipc::{BoxFuture, PlatformStopResult};
use wegent_executor::{
    config::device::UpdateConfig,
    local::{
        backend::{
            CapabilityReportProvider, CapabilitySyncRpcHandler, DeviceUpgradeHandler, EventHandler,
            HttpPackageProvider, LocalBackendClient, LocalBackendConfig, LocalBackendRunner,
            LocalBackendTransport, LocalTaskController, LocalUpgradeService,
        },
        capabilities::{CapabilityPackageProvider, SkillSyncSpec},
        session::{LocalSessionHandler, PtySpawnRequest, SessionPtyManager, TerminalPty},
    },
    protocol::{ExecutionRequest, TaskStatus},
    server::{RunnerResult, TaskRunner},
    services::updater::UpdateResult,
};

#[cfg(unix)]
use wegent_executor::{
    emitter::EventEnvelope,
    local::backend::{DeviceExtensionHandler, DeviceExtensionRunner, PlatformTaskAdapter},
    process::{CommandSpec, StreamProcessEngine},
    runner::EventSink,
};

#[cfg(unix)]
const TEST_PROCESS_TIMEOUT_SECONDS: u64 = 3600;

#[path = "support/terminal_protocol_compatibility.rs"]
mod terminal_protocol_compatibility;

struct EnvLockGuard {
    _guard: MutexGuard<'static, ()>,
}

// Default runner construction reads the home overrides and replaces the active
// plugin connection binding, so readers must share this guard with writers.
async fn env_lock() -> EnvLockGuard {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    EnvLockGuard {
        _guard: LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .expect("environment lock should be available"),
    }
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        if let Some(previous) = &self.previous {
            std::env::set_var(self.key, previous);
        } else {
            std::env::remove_var(self.key);
        }
    }
}

#[tokio::test]
async fn local_backend_registers_all_python_local_device_events() {
    let transport = RecordingTransport::default();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_task_controller(RecordingTaskController::default())
    .with_capability_sync_handler(RecordingCapabilitySync::default())
    .with_session_handler(test_session_handler())
    .with_upgrade_handler(RecordingUpgradeHandler::default());

    runner.register_handlers();

    for event in [
        "task:execute",
        "task:cancel",
        "task:close-session",
        "chat:message",
        "device:execute_command",
        "device:sync_capabilities",
        "device:start_terminal_session",
        "device:start_code_server_session",
        "terminal:attach",
        "terminal:ack",
        "terminal:input",
        "terminal:resize",
        "terminal:close",
        "runtime:rpc",
        "runtime.tasks.available",
        "device:upgrade",
        "device:run_extension",
    ] {
        assert!(
            transport.handler(event).is_some(),
            "missing handler for {event}"
        );
    }
}

#[tokio::test]
async fn capability_sync_event_returns_ack_and_heartbeat_uses_reporter() {
    let transport = RecordingTransport::with_responses(vec![json!({"success": true})]);
    let sync = RecordingCapabilitySync::default();
    let reporter = StaticCapabilityReporter::new(json!({
        "revision": 7,
        "digest": "sha256:test",
        "full": true,
        "skills": [{"name": "browser", "source": "wegent"}],
        "plugins": [],
        "mcps": [],
        "last_sync_at": "2026-06-26T00:00:00Z"
    }));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let mut config = local_backend_config();
    config.device_type = "cloud".to_owned();
    config.backend_url =
        serve_one_http_response(json!({"id":42}).to_string().into_bytes(), requests.clone()).await;
    let backend_url = config.backend_url.clone();
    let client = LocalBackendClient::with_capability_reporter(config, transport.clone(), reporter);
    let runner =
        LocalBackendRunner::from_client_and_runner(client.clone(), RecordingTaskRunner::default())
            .with_capability_sync_handler(sync.clone());
    runner.register_handlers();

    let ack = transport.handler("device:sync_capabilities").unwrap()(json!({
        "mode": "replace",
        "skills": [{"name": "browser", "skill_id": 101}],
        "plugins": [],
        "mcps": []
    }))
    .await
    .unwrap();
    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(*sync.scopes.lock().unwrap(), vec![(backend_url, 42)]);
    assert_eq!(
        sync.payloads(),
        vec![json!({
            "mode": "replace",
            "skills": [{"name": "browser", "skill_id": 101}],
            "plugins": [],
            "mcps": []
        })]
    );
    let repeated =
        transport.handler("device:sync_capabilities").unwrap()(sync.payloads()[0].clone())
            .await
            .unwrap();
    assert_eq!(repeated["success"], true, "{repeated}");
    let requests = requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with("GET /api/devices/runtime-owner "));
    assert!(requests[0].contains("authorization: Bearer wg-token"));
    assert_eq!(sync.scopes.lock().unwrap().len(), 1);

    let rejected_transport = RecordingTransport::default();
    let mut rejected_config = local_backend_config();
    rejected_config.device_type = "cloud".to_owned();
    rejected_config.backend_url = serve_one_http_response(
        json!({"id":0}).to_string().into_bytes(),
        Arc::new(Mutex::new(Vec::new())),
    )
    .await;
    let rejected = LocalBackendRunner::from_client_and_runner(
        LocalBackendClient::new(rejected_config, rejected_transport.clone()),
        RecordingTaskRunner::default(),
    )
    .with_capability_sync_handler(sync.clone());
    rejected.register_handlers();
    let ack = rejected_transport
        .handler("device:sync_capabilities")
        .unwrap()(json!({"accountId":42,"mode":"replace","plugins":[]}))
    .await
    .unwrap();
    assert_eq!(ack["success"], false, "{ack}");
    assert_eq!(sync.payloads().len(), 2);
    assert_eq!(sync.scopes.lock().unwrap().len(), 1);

    assert!(client.send_heartbeat(Duration::from_secs(1)).await.unwrap());
    let calls = transport.calls();
    assert_eq!(calls[0].event, "device:heartbeat");
    assert_eq!(calls[0].payload["capabilities"]["revision"], 7);
    assert_eq!(
        calls[0].payload["capabilities"]["skills"],
        json!([{"name": "browser", "source": "wegent"}])
    );
}

#[tokio::test]
async fn capability_sync_reports_status_on_non_json_runtime_owner_errors() {
    for (status_line, body, expected_error) in [
        (
            "401 Unauthorized",
            b"".to_vec(),
            "Device account lookup returned 401 Unauthorized",
        ),
        (
            "502 Bad Gateway",
            b"<html><body>Bad Gateway</body></html>".to_vec(),
            "Device account lookup returned 502 Bad Gateway",
        ),
        (
            "401 Unauthorized",
            br#"{"detail":"Invalid or expired API key"}"#.to_vec(),
            "Invalid or expired API key",
        ),
    ] {
        let transport = RecordingTransport::default();
        let sync = RecordingCapabilitySync::default();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let mut config = local_backend_config();
        config.device_type = "cloud".to_owned();
        config.backend_url =
            serve_one_http_status_response(status_line, body, requests.clone()).await;
        let runner = LocalBackendRunner::from_client_and_runner(
            LocalBackendClient::new(config, transport.clone()),
            RecordingTaskRunner::default(),
        )
        .with_capability_sync_handler(sync.clone());
        runner.register_handlers();

        let ack = transport.handler("device:sync_capabilities").unwrap()(json!({
            "mode": "replace",
            "skills": [],
            "plugins": [],
            "mcps": []
        }))
        .await
        .unwrap();
        assert_eq!(ack["success"], false, "{ack}");
        assert_eq!(ack["error"], expected_error, "{ack}");
        assert!(sync.payloads().is_empty());
        assert!(sync.scopes.lock().unwrap().is_empty());
        let recorded = requests.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0].starts_with("GET /api/devices/runtime-owner "));
    }
}

#[tokio::test]
async fn default_local_backend_runner_wires_capability_sync_and_code_server_session() {
    let _lock = env_lock().await;
    let executor_home = tempfile::tempdir().unwrap();
    let codex_home = executor_home.path().join("codex");
    let _executor_home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &executor_home.path().display().to_string(),
    );
    let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", &codex_home.display().to_string());
    let transport = RecordingTransport::default();
    let mut config = local_backend_config();
    config.auth_token = "session-jwt".to_owned();
    config.backend_url = serve_one_http_response(
        json!({"protocolVersion":1,"contractRevision":3,"accountId":42})
            .to_string()
            .into_bytes(),
        Arc::new(Mutex::new(Vec::new())),
    )
    .await;
    let session_dir = config.local_workspace_root.join("code-session");
    let runner = LocalBackendRunner::new(config, transport.clone());
    runner.register_handlers();

    let capability_ack = transport.handler("device:sync_capabilities").unwrap()(json!({
        "mode": "replace",
        "skills": [],
        "plugins": [],
        "mcps": []
    }))
    .await
    .unwrap();
    assert_eq!(capability_ack["success"], true, "{capability_ack}");

    let session_ack = transport
        .handler("device:start_code_server_session")
        .unwrap()(json!({
        "type": "code_server",
        "session_id": "code-default",
        "project_id": 123,
        "path": session_dir.display().to_string(),
        "access_token": "secret",
        "create_if_missing": true
    }))
    .await
    .unwrap();

    assert_eq!(session_ack["success"], true, "{session_ack}");
    assert_eq!(session_ack["type"], "code_server");
    assert!(session_ack["url"]
        .as_str()
        .unwrap()
        .contains("code-default"));
}

#[tokio::test]
async fn http_capability_provider_supports_signed_external_package_urls_without_auth() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let backend_url = serve_one_http_response(skill_zip_bytes(), Arc::clone(&requests)).await;
    let provider = HttpPackageProvider::new(backend_url, "secret-token");
    let target = std::env::temp_dir().join(format!(
        "wegent-http-capability-skill-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&target);

    provider
        .stage_skill(
            &SkillSyncSpec {
                name: "browser".to_owned(),
                skill_id: 42,
                namespace: "team a&x=y#z".to_owned(),
                is_public: false,
                content_hash: None,
                bind_shells: Vec::new(),
            },
            &target,
        )
        .await
        .unwrap();

    assert_eq!(
        std::fs::read_to_string(target.join("SKILL.md")).unwrap(),
        "# Skill"
    );
    let request = requests.lock().unwrap().first().cloned().unwrap();
    assert!(
        request.starts_with(
            "GET /api/v1/kinds/skills/42/download?namespace=team+a%26x%3Dy%23z HTTP/1.1"
        ),
        "{request}"
    );
    assert!(
        request
            .to_ascii_lowercase()
            .contains("authorization: bearer secret-token"),
        "{request}"
    );

    let external_requests = Arc::new(Mutex::new(Vec::new()));
    let external_url =
        serve_one_http_response(skill_zip_bytes(), Arc::clone(&external_requests)).await;
    let package = provider
        .download_plugin(&format!(
            "{external_url}/signed-plugin.zip?token=short-lived"
        ))
        .await
        .unwrap();
    assert!(!package.is_empty());
    let external_request = external_requests.lock().unwrap().first().cloned().unwrap();
    assert!(
        external_request.starts_with("GET /signed-plugin.zip?token=short-lived HTTP/1.1"),
        "{external_request}"
    );
    assert!(
        !external_request
            .to_ascii_lowercase()
            .contains("authorization:"),
        "{external_request}"
    );
}

#[tokio::test]
async fn default_session_handler_uses_configured_workspace_root_for_relative_paths() {
    let _lock = env_lock().await;
    let workspace_root = std::env::temp_dir().join(format!(
        "wegent-configured-session-root-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&workspace_root);
    let transport = RecordingTransport::default();
    let mut config = local_backend_config();
    config.local_workspace_root = workspace_root.clone();
    let runner = LocalBackendRunner::new(config, transport.clone());
    runner.register_handlers();

    let ack = transport
        .handler("device:start_code_server_session")
        .unwrap()(json!({
        "type": "code_server",
        "session_id": "code-config-root",
        "project_id": 123,
        "path": "project-a",
        "access_token": "secret",
        "create_if_missing": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(
        ack["path"],
        workspace_root.join("project-a").display().to_string()
    );
    assert!(workspace_root.join("project-a").is_dir());
}

#[tokio::test]
async fn default_session_handler_uses_configured_workspace_root_for_blank_path() {
    let _lock = env_lock().await;
    let workspace_root = std::env::temp_dir().join(format!(
        "wegent-default-session-root-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&workspace_root);
    let transport = RecordingTransport::default();
    let mut config = local_backend_config();
    config.local_workspace_root = workspace_root.clone();
    let runner = LocalBackendRunner::new(config, transport.clone());
    runner.register_handlers();

    let ack = transport
        .handler("device:start_code_server_session")
        .unwrap()(json!({
        "type": "code_server",
        "session_id": "code-default-root",
        "project_id": 0,
        "path": "   ",
        "access_token": "secret",
        "create_if_missing": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["path"], workspace_root.display().to_string());
    assert!(workspace_root.is_dir());
}

#[tokio::test]
async fn default_session_handler_uses_configured_workspace_root_when_path_is_omitted() {
    let _lock = env_lock().await;
    let workspace_root = std::env::temp_dir().join(format!(
        "wegent-omitted-session-root-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&workspace_root);
    let transport = RecordingTransport::default();
    let mut config = local_backend_config();
    config.local_workspace_root = workspace_root.clone();
    let runner = LocalBackendRunner::new(config, transport.clone());
    runner.register_handlers();

    let ack = transport.handler("device:start_terminal_session").unwrap()(json!({
        "type": "terminal",
        "session_id": "terminal-default-root",
        "project_id": 0,
        "access_token": "secret",
        "create_if_missing": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["path"], workspace_root.display().to_string());
    assert!(workspace_root.is_dir());
}

#[tokio::test]
async fn session_events_start_terminal_and_route_terminal_controls() {
    let transport = RecordingTransport::default();
    let terminal = Arc::new(Mutex::new(RecordingTerminal::default()));
    let session_handler = test_session_handler_with_terminal(Arc::clone(&terminal));
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_session_handler(session_handler);
    runner.register_handlers();

    let ack = transport.handler("device:start_terminal_session").unwrap()(json!({
        "type": "terminal",
        "session_id": "terminal-1",
        "project_id": 123,
        "path": ".",
        "access_token": "secret",
        "rows": 40,
        "cols": 120,
        "create_if_missing": true
    }))
    .await
    .unwrap();
    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["type"], "terminal");
    assert_eq!(ack["transport"], "socketio");

    let invalid_attach = transport.handler("terminal:attach").unwrap()(json!({
        "protocol_version": 2,
        "session_id": "terminal-1",
        "consumer_id": "consumer-1",
        "last_acked_sequence": "0"
    }))
    .await
    .unwrap();
    let attach = transport.handler("terminal:attach").unwrap()(json!({
        "protocol_version": 2,
        "session_id": "terminal-1",
        "consumer_id": "consumer-1",
        "last_acked_sequence": 0
    }))
    .await
    .unwrap();
    let invalid_terminal_ack = transport.handler("terminal:ack").unwrap()(json!({
        "session_id": "terminal-1",
        "consumer_id": "consumer-1",
        "sequence": "1"
    }))
    .await
    .unwrap();
    let input = transport.handler("terminal:input").unwrap()(json!({
        "session_id": "terminal-1",
        "consumer_id": "consumer-1",
        "data": "pwd\r"
    }))
    .await
    .unwrap();
    let resize = transport.handler("terminal:resize").unwrap()(json!({
        "session_id": "terminal-1",
        "consumer_id": "consumer-1",
        "rows": 24,
        "cols": 100
    }))
    .await
    .unwrap();
    let close = transport.handler("terminal:close").unwrap()(json!({
        "session_id": "terminal-1",
        "consumer_id": "consumer-1"
    }))
    .await
    .unwrap();

    assert_eq!(invalid_attach["success"], false);
    assert_eq!(
        invalid_attach["error"],
        "last_acked_sequence must be a non-negative JSON integer"
    );
    assert_eq!(attach["success"], true);
    assert_eq!(invalid_terminal_ack["success"], false);
    assert_eq!(
        invalid_terminal_ack["error"],
        "sequence must be a positive JSON integer"
    );
    assert_eq!(input["success"], true);
    assert_eq!(resize["success"], true);
    assert_eq!(close["success"], true);
    let terminal = terminal.lock().unwrap();
    assert_eq!(terminal.writes, vec![b"pwd\r".to_vec()]);
    assert_eq!(terminal.resizes, vec![(24, 100)]);
    assert!(terminal.terminated);
    assert!(terminal.closed);
}

#[tokio::test]
async fn connected_runner_relays_terminal_output_and_exit_events() {
    let transport = RecordingTransport::default();
    let terminal = Arc::new(Mutex::new(RecordingTerminal {
        output: VecDeque::from([b"remote prompt$ ".to_vec()]),
        exit_code: Some(0),
        ..RecordingTerminal::default()
    }));
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_session_handler(test_session_handler_with_terminal(Arc::clone(&terminal)));
    let runner_task = tokio::spawn(runner.run_forever());
    wait_until(|| transport.handler("device:start_terminal_session").is_some()).await;

    let ack = transport.handler("device:start_terminal_session").unwrap()(json!({
        "type": "terminal",
        "session_id": "terminal-relay",
        "project_id": 123,
        "path": ".",
        "access_token": "secret",
        "rows": 24,
        "cols": 80,
        "create_if_missing": true
    }))
    .await
    .unwrap();
    assert_eq!(ack["success"], true, "{ack}");
    tokio::time::sleep(Duration::from_millis(75)).await;
    assert!(
        transport
            .calls()
            .iter()
            .all(|emit| emit.event != "terminal:output" && emit.event != "terminal:exit"),
        "PTY output must remain buffered until the browser attaches"
    );

    let attach = transport.handler("terminal:attach").unwrap()(json!({
        "protocol_version": 2,
        "session_id": "terminal-relay",
        "consumer_id": "consumer-1",
        "last_acked_sequence": 0
    }))
    .await
    .unwrap();
    assert_eq!(attach["success"], true, "{attach}");

    wait_until(|| {
        transport
            .calls()
            .iter()
            .any(|emit| emit.event == "terminal:output")
    })
    .await;

    let output = transport
        .calls()
        .into_iter()
        .find(|emit| emit.event == "terminal:output")
        .unwrap();
    assert_eq!(
        output.payload,
        json!({
            "session_id": "terminal-relay",
            "consumer_id": "consumer-1",
            "sequence": 1,
            "data": "remote prompt$ ",
        })
    );
    let terminal_ack = transport.handler("terminal:ack").unwrap()(json!({
        "session_id": "terminal-relay",
        "consumer_id": "consumer-1",
        "sequence": 1
    }))
    .await
    .unwrap();
    assert_eq!(terminal_ack["success"], true, "{terminal_ack}");

    wait_until(|| {
        transport
            .calls()
            .iter()
            .any(|emit| emit.event == "terminal:exit")
    })
    .await;
    runner_task.abort();
    let _ = runner_task.await;

    let calls = transport
        .calls()
        .into_iter()
        .filter(|emit| emit.event == "terminal:output" || emit.event == "terminal:exit")
        .collect::<Vec<_>>();
    assert_eq!(calls[0].event, "terminal:output");
    assert_eq!(calls[0].payload, output.payload);
    assert_eq!(calls[1].event, "terminal:exit");
    assert_eq!(
        calls[1].payload,
        json!({
            "session_id": "terminal-relay",
            "consumer_id": "consumer-1",
            "exit_code": 0
        })
    );
    assert!(terminal.lock().unwrap().closed);
}

#[tokio::test]
async fn session_event_starts_code_server_session_with_gateway_url() {
    let transport = RecordingTransport::default();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_session_handler(test_session_handler());
    runner.register_handlers();

    let ack = transport
        .handler("device:start_code_server_session")
        .unwrap()(json!({
        "type": "code_server",
        "session_id": "code-1",
        "project_id": 123,
        "path": ".",
        "access_token": "secret",
        "create_if_missing": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["type"], "code_server");
    assert!(ack["url"]
        .as_str()
        .unwrap()
        .starts_with("http://localhost:17888/s/code-1/?"));
    assert!(ack["url"].as_str().unwrap().contains("token=secret"));
}

#[tokio::test]
async fn close_session_and_cancel_events_call_task_controller_and_refresh_heartbeat() {
    let transport = RecordingTransport::with_responses(vec![
        json!({"success": true}),
        json!({"success": true}),
    ]);
    let controller = RecordingTaskController::default();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_task_controller(controller.clone());
    runner.register_handlers();

    transport.handler("task:cancel").unwrap()(json!({"task_id": 10, "subtask_id": 20})).await;
    transport.handler("task:close-session").unwrap()(json!({"task_id": 10})).await;

    assert_eq!(
        controller.cancelled(),
        vec![("10".to_owned(), Some("20".to_owned()))]
    );
    assert_eq!(controller.closed(), vec!["10".to_owned()]);
    let calls = transport.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].event, "device:heartbeat");
    assert_eq!(calls[0].payload["running_task_ids"], json!([]));

    let confirmed = transport.handler("task:close-session").unwrap()(json!({
        "task_id": 11, "require_close_confirmation": true
    }))
    .await;
    assert_eq!(confirmed, Some(json!({"success": true, "closed": true})));
    assert_eq!(controller.closed(), vec!["10".to_owned(), "11".to_owned()]);

    let queued = transport.handler("task:close-session").unwrap()(json!({
        "task_id": 12, "require_close_confirmation": true, "project_task_close": true
    }))
    .await;
    assert_eq!(
        queued,
        Some(json!({"success": false, "closed": false, "queued": true}))
    );
    assert_eq!(controller.closed(), vec!["10".to_owned(), "11".to_owned()]);
}

#[tokio::test]
async fn upgrade_event_calls_upgrade_handler_and_emits_backend_status() {
    let transport = RecordingTransport::default();
    let upgrade = RecordingUpgradeHandler::default();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_upgrade_handler(upgrade.clone());
    runner.register_handlers();

    let ack = transport.handler("device:upgrade").unwrap()(json!({
        "force": true,
        "auto_confirm": true,
        "verbose": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true);
    assert_eq!(
        upgrade.payloads(),
        vec![json!({
            "force": true,
            "auto_confirm": true,
            "verbose": true
        })]
    );
}

#[tokio::test]
async fn default_upgrade_event_reports_busy_when_tasks_are_running_without_force_stop() {
    let transport = RecordingTransport::default();
    let controller = RecordingTaskController::with_running_tasks([10, 11]);
    let upgrade = RecordingUpgradeService::latest();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_task_controller(controller.clone())
    .with_upgrade_service(upgrade.clone());
    runner.register_handlers();

    let ack = transport.handler("device:upgrade").unwrap()(json!({"auto_confirm": true}))
        .await
        .unwrap();

    assert_eq!(ack["success"], false, "{ack}");
    assert_eq!(ack["status"], "busy");
    assert_eq!(ack["running_task_ids"], json!(["10", "11"]));
    assert!(upgrade.calls().is_empty());
    assert_eq!(
        controller.cancelled(),
        Vec::<(String, Option<String>)>::new()
    );
    let emits = transport.emits();
    assert_eq!(emits.len(), 1);
    assert_eq!(emits[0].event, "device:upgrade_status");
    assert_eq!(emits[0].payload["status"], "busy");
    assert_eq!(emits[0].payload["device_id"], "device-1");
}

#[tokio::test]
async fn default_upgrade_event_force_stops_tasks_and_runs_updater() {
    let transport = RecordingTransport::with_responses(vec![json!({"success": true})]);
    let controller = RecordingTaskController::with_running_tasks([10, 11]);
    let upgrade = RecordingUpgradeService::updated();
    let mut config = local_backend_config();
    config.update = UpdateConfig {
        registry: "https://default-registry.example".to_owned(),
        registry_token: "default-token".to_owned(),
    };
    let runner = LocalBackendRunner::with_task_runner(
        config,
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_task_controller(controller.clone())
    .with_upgrade_service(upgrade.clone());
    runner.register_handlers();

    let ack = transport.handler("device:upgrade").unwrap()(json!({
        "force_stop_tasks": true,
        "auto_confirm": false,
        "verbose": true,
        "registry": "https://override-registry.example",
        "registry_token": "override-token"
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["old_version"], "1.0.0");
    assert_eq!(ack["new_version"], "1.6.6");
    assert_eq!(
        controller.cancelled(),
        vec![("10".to_owned(), None), ("11".to_owned(), None)]
    );
    assert_eq!(
        upgrade.calls(),
        vec![UpgradeCall {
            update_config: UpdateConfig {
                registry: "https://override-registry.example".to_owned(),
                registry_token: "override-token".to_owned(),
            },
            auto_confirm: false,
            verbose: true,
        }]
    );
    let calls = transport.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].event, "device:heartbeat");
    let statuses: Vec<_> = transport
        .emits()
        .into_iter()
        .map(|call| call.payload["status"].clone())
        .collect();
    assert_eq!(
        statuses,
        vec![json!("checking"), json!("success"), json!("restarting")]
    );
}

#[tokio::test]
async fn upgrade_service_uses_task_controller_even_when_builder_order_is_reversed() {
    let transport = RecordingTransport::with_responses(vec![json!({"success": true})]);
    let controller = RecordingTaskController::with_running_tasks([21]);
    let upgrade = RecordingUpgradeService::latest();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_upgrade_service(upgrade.clone())
    .with_task_controller(controller.clone());
    runner.register_handlers();

    let ack = transport.handler("device:upgrade").unwrap()(json!({
        "force_stop_tasks": true,
        "auto_confirm": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(controller.cancelled(), vec![("21".to_owned(), None)]);
    assert_eq!(upgrade.calls().len(), 1);
}

#[tokio::test]
async fn upgrade_force_stop_aborts_when_task_cancellation_fails() {
    let transport = RecordingTransport::default();
    let controller = FailingCancelTaskController::with_running_tasks([31]);
    let upgrade = RecordingUpgradeService::latest();
    let runner = LocalBackendRunner::with_task_runner(
        local_backend_config(),
        transport.clone(),
        RecordingTaskRunner::default(),
    )
    .with_task_controller(controller.clone())
    .with_upgrade_service(upgrade.clone());
    runner.register_handlers();

    let ack = transport.handler("device:upgrade").unwrap()(json!({
        "force_stop_tasks": true,
        "auto_confirm": true
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], false, "{ack}");
    assert_eq!(ack["status"], "error");
    assert_eq!(controller.cancelled(), vec![("31".to_owned(), None)]);
    assert!(upgrade.calls().is_empty());
    let statuses: Vec<_> = transport
        .emits()
        .into_iter()
        .map(|call| call.payload["status"].clone())
        .collect();
    assert_eq!(statuses, vec![json!("error")]);
}

#[cfg(unix)]
fn write_agent_binding(home: &std::path::Path, shell: &str) {
    std::fs::create_dir_all(home.join("runtime/tasks")).unwrap();
    let marker = json!({"schema_version":5, "shell_type":shell,
        "backend_url":"https://backend.example", "user_id":"7", "team_id":"12", "bot_id":"23"});
    std::fs::write(home.join("agent.json"), marker.to_string()).unwrap();
    let task = json!({"task_id":"123", "migrated_session":null});
    std::fs::write(home.join("runtime/tasks/123.json"), task.to_string()).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn extension_event_runs_agent_home_skill_script_with_payload_environment() {
    let _lock = env_lock().await;
    let temp = tempfile::tempdir().unwrap();
    let agent_home = temp.path().join("agents/user7/default/design");
    let script_dir = agent_home.join("skills/sample-extension");
    std::fs::create_dir_all(script_dir.join("bin")).unwrap();
    write_agent_binding(&agent_home, "ClaudeCode");
    let script = script_dir.join("bin/run.sh");
    std::fs::write(
        &script,
        r#"#!/bin/sh
printf '{"success":true,"action":"%s","name":"%s","foo":"%s"}' "$WEGENT_EXTENSION_ACTION" "$WEGENT_EXTENSION_NAME" "$WEGENT_EXT_FOO_BAR"
"#,
    )
    .unwrap();
    make_executable(&script);

    let transport = RecordingTransport::default();
    let mut config = local_backend_config();
    config.local_workspace_root = temp.path().join("workspace");
    let extensions = isolated_extension_runner(temp.path(), temp.path().join("global-skills"));
    let extensions =
        extensions.with_authenticated_identity("https://other.example".to_owned(), "7".to_owned());
    let runner =
        LocalBackendRunner::new(config, transport.clone()).with_extension_handler(extensions);
    runner.register_handlers();

    let ack = transport.handler("device:run_extension").unwrap()(json!({
        "extension_name": "sample-extension",
        "action": "render",
        "task_id": 123,
        "script_path": "bin/run.sh",
        "payload": {"foo-bar": "baz"}
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["action"], "render");
    assert_eq!(ack["name"], "sample-extension");
    assert_eq!(ack["foo"], "baz");
    assert!(!temp.path().join("workspace/123/.claude").exists());
}

#[cfg(unix)]
fn isolated_extension_runner(
    workbench_root: &std::path::Path,
    global_skills: std::path::PathBuf,
) -> DeviceExtensionRunner {
    DeviceExtensionRunner::with_global_skills_root(global_skills)
        .with_workbench_root(workbench_root.to_owned())
        .with_authenticated_identity("https://backend.example".to_owned(), "7".to_owned())
}

#[cfg(unix)]
#[tokio::test]
async fn device_extension_runner_runs_global_skill_script() {
    let temp = tempfile::tempdir().unwrap();
    let global_skills_root = temp.path().join("home").join(".claude").join("skills");
    let script_dir = global_skills_root.join("sample-extension");
    std::fs::create_dir_all(script_dir.join("bin")).unwrap();
    let script = script_dir.join("bin/run.sh");
    std::fs::write(
        &script,
        r#"#!/bin/sh
printf '{"success":true,"scope":"global"}'
"#,
    )
    .unwrap();
    make_executable(&script);

    let runner = DeviceExtensionRunner::with_global_skills_root(global_skills_root)
        .with_task_skills_resolver(|_, _| panic!("Global extensions must not resolve task Homes"));
    let ack = runner
        .handle_run_extension(json!({
            "extension_name": "sample-extension",
            "extension_scope": "global",
            "action": "render",
            "task_id": 123,
            "script_path": "bin/run.sh",
            "payload": {}
        }))
        .await;

    assert_eq!(ack["success"], true, "{ack}");
    assert_eq!(ack["scope"], "global");
}

#[cfg(unix)]
#[tokio::test]
async fn task_extension_rejects_unknown_home_and_symlinked_script_escape() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("agents/user7/default/design");
    let extension = home.join("skills/sample-extension");
    std::fs::create_dir_all(&extension).unwrap();
    write_agent_binding(&home, "Codex");
    let marker = temp.path().join("must-not-run");
    let outside = temp.path().join("outside.sh");
    std::fs::write(
        &outside,
        format!(
            "touch '{}'\nprintf '{{\"success\":true}}'\n",
            marker.display()
        ),
    )
    .unwrap();
    std::os::unix::fs::symlink(&outside, extension.join("run.sh")).unwrap();
    let runner = isolated_extension_runner(temp.path(), temp.path().join("global-skills"));
    let mut payload = json!({"extension_name":"sample-extension","action":"render",
        "task_id":456,"script_path":"run.sh","payload":{}});
    let missing = runner.handle_run_extension(payload.clone()).await;
    assert_eq!(missing["success"], false);
    assert!(missing["message"]
        .as_str()
        .unwrap()
        .contains("no prepared agent Home"));
    payload["task_id"] = json!(123);
    let escaped = runner.handle_run_extension(payload).await;
    assert_eq!(escaped["success"], false);
    assert!(escaped["message"]
        .as_str()
        .unwrap()
        .contains("escapes extension directory"));
    assert!(!marker.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn task_extension_cannot_self_assert_user_identity() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("agents/user7/default/design");
    std::fs::create_dir_all(&home).unwrap();
    write_agent_binding(&home, "Codex");
    let runner = DeviceExtensionRunner::with_global_skills_root(temp.path().join("global"))
        .with_workbench_root(temp.path().to_owned());
    let payload = json!({"task_id":123, "extension_name":"sample", "action":"run",
        "script_path":"run.sh", "backend_url":"https://backend.example", "user_id":7});
    let unbound = runner.handle_run_extension(payload.clone()).await;
    assert_eq!(unbound["success"], false);
    assert!(unbound["message"].as_str().unwrap().contains("binding"));
    for backend in ["https://backend.example", "https://other.example"] {
        let result = runner
            .clone()
            .with_authenticated_identity(backend.to_owned(), "8".to_owned())
            .handle_run_extension(payload.clone())
            .await;
        assert_eq!(result["success"], false);
        assert!(result["message"]
            .as_str()
            .unwrap()
            .contains("no prepared agent Home"));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn default_extension_event_rejects_script_path_escape() {
    let _lock = env_lock().await;
    let transport = RecordingTransport::default();
    let runner = LocalBackendRunner::new(local_backend_config(), transport.clone());
    runner.register_handlers();

    let ack = transport.handler("device:run_extension").unwrap()(json!({
        "extension_name": "sample-extension",
        "action": "render",
        "task_id": 123,
        "script_path": "../run.sh",
        "payload": {}
    }))
    .await
    .unwrap();

    assert_eq!(ack["success"], false, "{ack}");
    assert!(ack["message"]
        .as_str()
        .unwrap()
        .contains("Invalid script_path"));
}

#[tokio::test]
async fn default_extension_event_rejects_path_meta_extension_names() {
    let _lock = env_lock().await;
    let transport = RecordingTransport::default();
    let runner = LocalBackendRunner::new(local_backend_config(), transport.clone());
    runner.register_handlers();

    for extension_name in [".", ".."] {
        let ack = transport.handler("device:run_extension").unwrap()(json!({
            "extension_name": extension_name,
            "action": "render",
            "task_id": 123,
            "script_path": "run.sh",
            "payload": {}
        }))
        .await
        .unwrap();

        assert_eq!(ack["success"], false, "{ack}");
        assert!(ack["message"]
            .as_str()
            .unwrap()
            .contains("Invalid extension_name"));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn managed_local_task_runner_tracks_running_tasks_and_cancel_aborts_child_process() {
    let temp = std::env::temp_dir().join(format!(
        "wegent-managed-runner-cancel-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&temp);
    std::fs::create_dir_all(&temp).unwrap();
    let _lock = env_lock().await;
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", temp.to_str().unwrap());
    let pid_file = temp.join("child.pid");
    let script = temp.join("long-running.sh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s' $$ > '{}'\nwhile true; do sleep 1; done\n",
            pid_file.display()
        ),
    )
    .unwrap();

    let sink = RecordingEventSink::default();
    let heartbeat_transport = RecordingTransport::with_responses(vec![
        json!({"success": true}),
        json!({"success": true}),
    ]);
    let runner = PlatformTaskAdapter::new(
        StreamProcessEngine::new(
            // Execute the installed interpreter so macOS does not scan a fresh executable.
            CommandSpec::new("/bin/sh").arg(script.display().to_string()),
            TEST_PROCESS_TIMEOUT_SECONDS,
            std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
            env!("CARGO_PKG_VERSION"),
        ),
        sink.clone(),
        std::sync::Arc::new(wegent_executor::runtime_work::RuntimeWorkRpcHandler::new(
            "test", "unused",
        )),
        uuid::Uuid::new_v4().to_string(),
    );
    let heartbeat_runner = runner.clone();
    let heartbeat_client = LocalBackendClient::with_capability_reporter(
        local_backend_config(),
        heartbeat_transport.clone(),
        StaticCapabilityReporter::new(json!({
            "revision": 0,
            "digest": "sha256:test",
            "full": true,
            "skills": [],
            "plugins": [],
            "mcps": [],
            "last_sync_at": null
        })),
    )
    .with_running_task_ids(move || heartbeat_runner.running_task_ids());
    let request = ExecutionRequest {
        task_id: "501".to_owned(),
        subtask_id: "502".to_owned(),
        ..ExecutionRequest::default()
    };

    let result = runner.submit(request).await;

    assert_eq!(result.status, TaskStatus::Running);
    wait_until_with_diagnostics(
        || pid_file.exists(),
        || {
            format!(
                "Child did not write {}: running={:?}, events={:?}",
                pid_file.display(),
                runner.running_task_ids(),
                sink.events()
            )
        },
    )
    .await;
    assert_eq!(runner.running_task_ids(), vec!["501".to_owned()]);
    assert!(heartbeat_client
        .send_heartbeat(Duration::from_secs(1))
        .await
        .unwrap());
    assert_eq!(
        heartbeat_transport.calls()[0].payload["running_task_ids"],
        json!(["501"])
    );

    assert!(
        runner
            .cancel_task("501".to_owned(), Some("502".to_owned()))
            .await
    );
    let pid = std::fs::read_to_string(&pid_file)
        .unwrap()
        .parse::<u32>()
        .unwrap();
    wait_until(|| !process_is_alive(pid)).await;
    assert!(runner.running_task_ids().is_empty());
    assert!(heartbeat_client
        .send_heartbeat(Duration::from_secs(1))
        .await
        .unwrap());
    assert_eq!(
        heartbeat_transport.calls()[1].payload["running_task_ids"],
        json!([])
    );
    assert!(sink
        .events()
        .iter()
        .any(|event| event.event_type == "response.incomplete"
            && event.data["response"]["status"] == "cancelled"
            && event.data["response"]["error"]["code"] == "cancelled"
            && event.task_id == "501"));
}

#[derive(Clone, Debug)]
struct RecordedCall {
    event: String,
    payload: Value,
}

#[derive(Clone, Default)]
struct RecordingTransport {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    emits: Arc<Mutex<Vec<RecordedCall>>>,
    connects: Arc<Mutex<usize>>,
    disconnects: Arc<Mutex<usize>>,
    responses: Arc<Mutex<VecDeque<Value>>>,
    handlers: Arc<Mutex<Vec<(String, EventHandler)>>>,
    terminal_responses: Arc<Mutex<VecDeque<Result<Value, String>>>>,
    terminal_completion_count: Arc<Mutex<usize>>,
    terminal_call_gate: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
}

impl RecordingTransport {
    fn with_responses(responses: Vec<Value>) -> Self {
        Self {
            responses: Arc::new(Mutex::new(responses.into())),
            ..Self::default()
        }
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }

    fn emits(&self) -> Vec<RecordedCall> {
        self.emits.lock().unwrap().clone()
    }

    fn handler(&self, event: &str) -> Option<EventHandler> {
        self.handlers
            .lock()
            .unwrap()
            .iter()
            .find(|(name, _)| name == event)
            .map(|(_, handler)| Arc::clone(handler))
    }
}

impl LocalBackendTransport for RecordingTransport {
    fn connect<'a>(
        &'a self,
        _config: &'a LocalBackendConfig,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            *self.connects.lock().unwrap() += 1;
            Ok(())
        })
    }

    fn disconnect<'a>(&'a self) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            *self.disconnects.lock().unwrap() += 1;
            Ok(())
        })
    }

    fn call<'a>(
        &'a self,
        event: &'a str,
        payload: Value,
        _timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(RecordedCall {
                event: event.to_owned(),
                payload,
            });
            if event == "terminal:output" || event == "terminal:exit" {
                let gate = self.terminal_call_gate.lock().unwrap().clone();
                if let Some(gate) = gate {
                    gate.notified().await;
                }
                let response = self
                    .terminal_responses
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(json!({"success": true})));
                *self.terminal_completion_count.lock().unwrap() += 1;
                return response;
            }
            Ok(self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| json!({"success": true})))
        })
    }

    fn emit<'a>(
        &'a self,
        event: &'a str,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            self.emits.lock().unwrap().push(RecordedCall {
                event: event.to_owned(),
                payload,
            });
            Ok(())
        })
    }

    fn on(&self, event: &str, handler: EventHandler) {
        self.handlers
            .lock()
            .unwrap()
            .push((event.to_owned(), handler));
    }

    fn on_close(&self, _: wegent_executor::local::backend::ConnectionClosedHandler) {}
}

#[derive(Clone, Default)]
struct RecordingTaskRunner {
    submitted: Arc<Mutex<Vec<ExecutionRequest>>>,
}

#[cfg(unix)]
#[derive(Clone, Default)]
struct RecordingEventSink {
    events: Arc<Mutex<Vec<EventEnvelope>>>,
}

#[cfg(unix)]
impl RecordingEventSink {
    fn events(&self) -> Vec<EventEnvelope> {
        self.events.lock().unwrap().clone()
    }
}

#[cfg(unix)]
impl EventSink for RecordingEventSink {
    type SendFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

    fn send(&self, event: EventEnvelope) -> Self::SendFuture {
        self.events.lock().unwrap().push(event);
        Box::pin(async { Ok(()) })
    }
}

impl TaskRunner for RecordingTaskRunner {
    type SubmitFuture = Pin<Box<dyn Future<Output = RunnerResult> + Send>>;

    fn submit(&self, request: ExecutionRequest) -> Self::SubmitFuture {
        self.submitted.lock().unwrap().push(request);
        Box::pin(async { RunnerResult::accepted(TaskStatus::Running) })
    }
}

type CancelRecords = Arc<Mutex<Vec<(String, Option<String>)>>>;
type TaskIds = Arc<Mutex<Vec<String>>>;

#[derive(Clone, Default)]
struct RecordingTaskController {
    cancelled: CancelRecords,
    closed: TaskIds,
    running: TaskIds,
}

impl RecordingTaskController {
    fn with_running_tasks<I>(task_ids: I) -> Self
    where
        I: IntoIterator<Item = i64>,
    {
        Self {
            running: Arc::new(Mutex::new(
                task_ids
                    .into_iter()
                    .map(|task_id| task_id.to_string())
                    .collect(),
            )),
            ..Self::default()
        }
    }

    fn cancelled(&self) -> Vec<(String, Option<String>)> {
        self.cancelled.lock().unwrap().clone()
    }

    fn closed(&self) -> Vec<String> {
        self.closed.lock().unwrap().clone()
    }
}

impl LocalTaskController for RecordingTaskController {
    fn cancel_task<'a>(
        &'a self,
        task_id: String,
        subtask_id: Option<String>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            self.cancelled
                .lock()
                .unwrap()
                .push((task_id.clone(), subtask_id));
            self.running
                .lock()
                .unwrap()
                .retain(|running_task_id| running_task_id != &task_id);
            true
        })
    }

    fn close_task_session<'a>(
        &'a self,
        task_id: String,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            self.closed.lock().unwrap().push(task_id);
            true
        })
    }

    fn running_task_ids(&self) -> Vec<String> {
        self.running.lock().unwrap().clone()
    }

    fn close_project_task_session(&self, _task_id: String) -> BoxFuture<'_, PlatformStopResult> {
        Box::pin(async { PlatformStopResult::Queued })
    }
}

#[derive(Clone)]
struct FailingCancelTaskController {
    cancelled: CancelRecords,
    running: TaskIds,
}

impl FailingCancelTaskController {
    fn with_running_tasks<I>(task_ids: I) -> Self
    where
        I: IntoIterator<Item = i64>,
    {
        Self {
            cancelled: Arc::new(Mutex::new(Vec::new())),
            running: Arc::new(Mutex::new(
                task_ids
                    .into_iter()
                    .map(|task_id| task_id.to_string())
                    .collect(),
            )),
        }
    }

    fn cancelled(&self) -> Vec<(String, Option<String>)> {
        self.cancelled.lock().unwrap().clone()
    }
}

impl LocalTaskController for FailingCancelTaskController {
    fn cancel_task<'a>(
        &'a self,
        task_id: String,
        subtask_id: Option<String>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            self.cancelled.lock().unwrap().push((task_id, subtask_id));
            false
        })
    }

    fn close_task_session<'a>(
        &'a self,
        _task_id: String,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async { true })
    }

    fn running_task_ids(&self) -> Vec<String> {
        self.running.lock().unwrap().clone()
    }
}

#[derive(Clone, Default)]
struct RecordingCapabilitySync {
    payloads: Arc<Mutex<Vec<Value>>>,
    scopes: Arc<Mutex<Vec<(String, i64)>>>,
}

impl RecordingCapabilitySync {
    fn payloads(&self) -> Vec<Value> {
        self.payloads.lock().unwrap().clone()
    }
}

impl CapabilitySyncRpcHandler for RecordingCapabilitySync {
    fn bind_account_scope(&self, backend_url: &str, user_id: i64) -> Result<(), String> {
        self.scopes
            .lock()
            .unwrap()
            .push((backend_url.to_owned(), user_id));
        Ok(())
    }
    fn handle_sync_capabilities<'a>(
        &'a self,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>> {
        Box::pin(async move {
            self.payloads.lock().unwrap().push(payload);
            json!({"success": true})
        })
    }
}

#[derive(Clone)]
struct StaticCapabilityReporter {
    report: Value,
}

impl StaticCapabilityReporter {
    fn new(report: Value) -> Self {
        Self { report }
    }
}

impl CapabilityReportProvider for StaticCapabilityReporter {
    fn build_report(&self) -> Value {
        self.report.clone()
    }
}

#[derive(Clone, Default)]
struct RecordingUpgradeHandler {
    payloads: Arc<Mutex<Vec<Value>>>,
}

impl RecordingUpgradeHandler {
    fn payloads(&self) -> Vec<Value> {
        self.payloads.lock().unwrap().clone()
    }
}

impl DeviceUpgradeHandler for RecordingUpgradeHandler {
    fn handle_upgrade<'a>(
        &'a self,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>> {
        Box::pin(async move {
            self.payloads.lock().unwrap().push(payload);
            json!({"success": true})
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct UpgradeCall {
    update_config: UpdateConfig,
    auto_confirm: bool,
    verbose: bool,
}

#[derive(Clone)]
struct RecordingUpgradeService {
    result: UpdateResult,
    calls: Arc<Mutex<Vec<UpgradeCall>>>,
}

impl RecordingUpgradeService {
    fn latest() -> Self {
        Self::new(UpdateResult {
            success: true,
            already_latest: true,
            old_version: Some("1.6.6".to_owned()),
            ..UpdateResult::default()
        })
    }

    fn updated() -> Self {
        Self::new(UpdateResult {
            success: true,
            old_version: Some("1.0.0".to_owned()),
            new_version: Some("1.6.6".to_owned()),
            ..UpdateResult::default()
        })
    }

    fn new(result: UpdateResult) -> Self {
        Self {
            result,
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn calls(&self) -> Vec<UpgradeCall> {
        self.calls.lock().unwrap().clone()
    }
}

impl LocalUpgradeService for RecordingUpgradeService {
    fn check_and_update<'a>(
        &'a self,
        update_config: UpdateConfig,
        auto_confirm: bool,
        verbose: bool,
    ) -> Pin<Box<dyn Future<Output = UpdateResult> + Send + 'a>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(UpgradeCall {
                update_config,
                auto_confirm,
                verbose,
            });
            self.result.clone()
        })
    }
}

fn local_backend_config() -> LocalBackendConfig {
    LocalBackendConfig {
        authenticated_user_id: None,
        backend_url: "http://localhost:8000".to_owned(),
        socket_url: "http://localhost:8000".to_owned(),
        auth_token: "wg-token".to_owned(),
        runtime_auth_token: "runtime-wg-token".to_owned(),
        device_id: "device-1".to_owned(),
        runtime_instance_id: "runtime-1".to_owned(),
        device_name: "Device One".to_owned(),
        device_type: "local".to_owned(),
        app_device_id: String::new(),
        bind_shell: "claudecode".to_owned(),
        executor_version: "test-version".to_owned(),
        client_ip: "192.0.2.10".to_owned(),
        runtime_transfer_host: "192.0.2.10".to_owned(),
        heartbeat_interval: Duration::from_secs(30),
        heartbeat_timeout: Duration::from_secs(10),
        runtime_work_poll_interval: Duration::from_secs(2),
        registration_timeout: Duration::from_secs(10),
        reconnect_delay: Duration::from_secs(1),
        reconnect_delay_max: Duration::from_secs(30),
        configured_capabilities: Vec::new(),
        local_workspace_root: std::env::temp_dir().join("wegent-device-migration-workspace"),
        update: UpdateConfig::default(),
    }
}

fn test_session_handler() -> LocalSessionHandler {
    test_session_handler_with_terminal(Arc::new(Mutex::new(RecordingTerminal::default())))
}

fn test_session_handler_with_terminal(
    terminal: Arc<Mutex<RecordingTerminal>>,
) -> LocalSessionHandler {
    let workspace_root = std::env::temp_dir().join(format!(
        "wegent-device-migration-session-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&workspace_root).unwrap();
    LocalSessionHandler::new(
        "http://localhost:17888",
        true,
        18080,
        workspace_root,
        Arc::new(RecordingPtyManager::new(terminal)),
    )
}

async fn serve_one_http_response(body: Vec<u8>, requests: Arc<Mutex<Vec<String>>>) -> String {
    serve_one_http_status_response("200 OK", body, requests).await
}

async fn serve_one_http_status_response(
    status_line: &'static str,
    body: Vec<u8>,
    requests: Arc<Mutex<Vec<String>>>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buffer = vec![0; 8192];
        let read = stream.read(&mut buffer).await.unwrap();
        requests
            .lock()
            .unwrap()
            .push(String::from_utf8_lossy(&buffer[..read]).to_string());
        let header = format!(
            "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(header.as_bytes()).await.unwrap();
        stream.write_all(&body).await.unwrap();
    });
    format!("http://{address}")
}

fn skill_zip_bytes() -> Vec<u8> {
    let cursor = Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(cursor);
    let options = zip::write::FileOptions::default();
    writer.start_file("browser/SKILL.md", options).unwrap();
    writer.write_all(b"# Skill").unwrap();
    writer.finish().unwrap().into_inner()
}

struct RecordingPtyManager {
    terminal: Arc<Mutex<RecordingTerminal>>,
}

impl RecordingPtyManager {
    fn new(terminal: Arc<Mutex<RecordingTerminal>>) -> Self {
        Self { terminal }
    }
}

impl SessionPtyManager for RecordingPtyManager {
    fn is_available(&self) -> bool {
        true
    }

    fn spawn(&self, _request: PtySpawnRequest) -> Result<Box<dyn TerminalPty>, String> {
        Ok(Box::new(SharedTerminal(Arc::clone(&self.terminal))))
    }
}

#[derive(Default)]
struct RecordingTerminal {
    output: VecDeque<Vec<u8>>,
    exit_code: Option<u32>,
    writes: Vec<Vec<u8>>,
    resizes: Vec<(u16, u16)>,
    terminated: bool,
    closed: bool,
}

struct SharedTerminal(Arc<Mutex<RecordingTerminal>>);

impl TerminalPty for SharedTerminal {
    fn pid(&self) -> u32 {
        1234
    }

    fn fd(&self) -> Option<i32> {
        None
    }

    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().writes.push(data.to_vec());
        Ok(data.len())
    }

    fn read_available(&mut self, _timeout: Duration) -> std::io::Result<Option<Vec<u8>>> {
        Ok(self.0.lock().unwrap().output.pop_front())
    }

    fn resize(&mut self, rows: u16, cols: u16) -> Result<(), String> {
        self.0.lock().unwrap().resizes.push((rows, cols));
        Ok(())
    }

    fn poll(&mut self) -> std::io::Result<Option<u32>> {
        Ok(self.0.lock().unwrap().exit_code)
    }

    fn terminate(&mut self, _force: bool) {
        self.0.lock().unwrap().terminated = true;
    }

    fn close(&mut self) {
        self.0.lock().unwrap().closed = true;
    }
}

#[cfg(unix)]
fn make_executable(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;

    let mut permissions = std::fs::metadata(path).unwrap().permissions();
    permissions.set_mode(0o700);
    std::fs::set_permissions(path, permissions).unwrap();
}

#[cfg(unix)]
fn process_is_alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

async fn wait_until(condition: impl Fn() -> bool) {
    wait_until_with_diagnostics(condition, String::new).await;
}

async fn wait_until_with_diagnostics(
    condition: impl Fn() -> bool,
    diagnostics: impl Fn() -> String,
) {
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(condition(), "{}", diagnostics());
}
