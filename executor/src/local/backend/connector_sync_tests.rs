use super::*;
use std::{future::Future, pin::Pin, sync::Mutex};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use tokio::net::TcpListener;

use crate::{
    config::device::{ConnectionConfig, DeviceConfig},
    local::app_ipc::AppIpcError,
};

type RecordedRequest = (String, Option<String>, Option<String>);

#[derive(Clone)]
struct MockServerState {
    expected_auth: String,
    expires_in: i64,
    fail_catalog: Arc<AtomicBool>,
    combined_catalog: Arc<AtomicBool>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    token_calls: Arc<AtomicU64>,
}

async fn mock_tools() -> Json<Value> {
    Json(json!({
        "tools": [
            {
                "name": "_wegent_discover__dingtalk_docs",
                "title": "Discover DingTalk Docs",
                "description": "Discover DingTalk Docs tools",
                "input_schema": {"type": "object"},
                "connector_id": "dingtalk_docs",
                "connector_name": "DingTalk Docs",
                "raw_tool_name": "_wegent_discover__dingtalk_docs"
            },
            {
                "name": "_wegent_call__dingtalk_docs",
                "title": "Call DingTalk Docs",
                "description": "Call DingTalk Docs tools",
                "input_schema": {"type": "object"},
                "connector_id": "dingtalk_docs",
                "connector_name": "DingTalk Docs",
                "raw_tool_name": "_wegent_call__dingtalk_docs"
            },
            {
                "name": "tickets__search",
                "title": "Search",
                "description": "Search tickets",
                "input_schema": {"type": "object"},
                "connector_id": "tickets",
                "connector_name": "tickets",
                "raw_tool_name": "search"
            }
        ]
    }))
}

async fn mock_token(
    State(state): State<MockServerState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = header_str(&headers, "authorization");
    state.requests.lock().unwrap().push((
        "POST /api/connector-runtime/token".to_owned(),
        auth.clone(),
        None,
    ));
    if auth.as_deref() != Some(state.expected_auth.as_str()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let call = state.token_calls.fetch_add(1, Ordering::AcqRel) + 1;
    Ok(Json(json!({
        "access_token": format!("connector-jwt-{call}"),
        "token_type": "bearer",
        "expires_in": state.expires_in,
    })))
}

async fn mock_installed(
    State(state): State<MockServerState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = header_str(&headers, "authorization");
    let loading = header_str(&headers, "x-connector-loading");
    state.requests.lock().unwrap().push((
        "GET /api/apps/installed".to_owned(),
        auth.clone(),
        loading,
    ));
    if auth.as_deref() != Some(state.expected_auth.as_str()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let mut response = json!({
        "apps": [
            {
                "slug": "dingtalk_docs",
                "runtime_name": "DingTalk Docs",
                "description": "Docs connector",
                "enabled": true,
                "callable": true,
                "tool_loading_mode": "lazy",
                "tool_summaries": []
            },
            {
                "slug": "disabled_app",
                "runtime_name": "Disabled",
                "description": "Hidden",
                "enabled": false,
                "callable": true,
                "tool_loading_mode": "static",
                "tool_summaries": []
            },
            {
                "slug": "tickets",
                "runtime_name": null,
                "description": "Ticket search",
                "enabled": true,
                "callable": true,
                "tool_loading_mode": "static",
                "tool_summaries": [
                    {
                        "name": "tickets__search",
                        "title": "Search",
                        "description": "Search tickets",
                        "raw_tool_name": "search"
                    }
                ]
            }
        ]
    });
    if state.combined_catalog.load(Ordering::Acquire) {
        response["authorization_required_apps"] = json!([{
            "slug": "dingtalk_sheet",
            "name": "DingTalk Sheet",
            "description": "Sheets connector",
            "tool_loading_mode": "lazy",
        }]);
    }
    Ok(Json(response))
}

async fn mock_catalog(
    State(state): State<MockServerState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = header_str(&headers, "authorization");
    state
        .requests
        .lock()
        .unwrap()
        .push(("GET /api/connector-apps".to_owned(), auth.clone(), None));
    if auth.as_deref() != Some(state.expected_auth.as_str()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if state.fail_catalog.load(Ordering::Acquire) {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    Ok(Json(json!([
        {
            "slug": "dingtalk_docs",
            "name": "DingTalk Docs",
            "description": "Already callable",
            "auth_type": "oauth2",
            "tool_loading_mode": "lazy",
            "connection": { "status": "disconnected" }
        },
        {
            "slug": "dingtalk_sheet",
            "name": "DingTalk Sheet",
            "description": "Sheets connector",
            "auth_type": "oauth2",
            "tool_loading_mode": "lazy",
            "connection": { "status": "disconnected" }
        },
        {
            "slug": "connected_oauth",
            "name": "Connected OAuth",
            "description": "Already connected",
            "auth_type": "oauth2",
            "tool_loading_mode": "static",
            "connection": { "status": "connected" }
        },
        {
            "slug": "public_none",
            "name": "No Auth",
            "description": "Not OAuth",
            "auth_type": "none",
            "tool_loading_mode": "static",
            "connection": { "status": "disconnected" }
        }
    ])))
}

fn header_str(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn spawn_mock_backend(
    expires_in: i64,
    fail_catalog: bool,
) -> (String, MockServerState, JoinHandle<()>) {
    let state = MockServerState {
        expected_auth: "Bearer wg-cloud-test-key".to_owned(),
        expires_in,
        fail_catalog: Arc::new(AtomicBool::new(fail_catalog)),
        combined_catalog: Arc::new(AtomicBool::new(false)),
        requests: Arc::new(Mutex::new(Vec::new())),
        token_calls: Arc::new(AtomicU64::new(0)),
    };
    let app = Router::new()
        .route("/api/connector-runtime/token", post(mock_token))
        .route("/api/connector-runtime/tools", get(mock_tools))
        .route("/api/apps/installed", get(mock_installed))
        .route("/api/connector-apps", get(mock_catalog))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), state, server)
}

struct RecordingRpcHandler {
    calls: Arc<Mutex<Vec<Value>>>,
    notified: Arc<Notify>,
}

impl RecordingRpcHandler {
    fn new() -> (Arc<Self>, Arc<Mutex<Vec<Value>>>, Arc<Notify>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let notified = Arc::new(Notify::new());
        let handler = Arc::new(Self {
            calls: Arc::clone(&calls),
            notified: Arc::clone(&notified),
        });
        (handler, calls, notified)
    }
}

impl RuntimeWorkHandler for RecordingRpcHandler {
    fn handle_runtime_rpc<'a>(
        &'a self,
        data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(data);
            self.notified.notify_waiters();
            Ok(json!({ "changed": true }))
        })
    }
}

fn backend_config(backend_url: String, device_type: &str) -> Arc<LocalBackendConfig> {
    Arc::new(LocalBackendConfig::from_device_config(DeviceConfig {
        device_type: device_type.to_owned(),
        connection: ConnectionConfig {
            backend_url,
            auth_token: "wg-cloud-test-key".to_owned(),
            ..ConnectionConfig::default()
        },
        ..DeviceConfig::default()
    }))
}

async fn wait_for_rpc_count(
    calls: &Arc<Mutex<Vec<Value>>>,
    notified: &Arc<Notify>,
    expected: usize,
) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let waiting = notified.notified();
            if calls.lock().unwrap().len() >= expected {
                return;
            }
            waiting.await;
        }
    })
    .await
    .expect("timed out waiting for expected runtime RPC calls");
}

#[test]
fn activation_guard_only_enables_headless_cloud_or_remote_devices() {
    assert!(should_start_cloud_connector_sync(false, "cloud", true));
    assert!(should_start_cloud_connector_sync(false, "remote", true));
    assert!(!should_start_cloud_connector_sync(false, "app", true));
    assert!(!should_start_cloud_connector_sync(false, "local", true));
    assert!(!should_start_cloud_connector_sync(true, "cloud", true));
    assert!(!should_start_cloud_connector_sync(true, "remote", true));
    assert!(!should_start_cloud_connector_sync(false, "cloud", false));
}

#[test]
fn start_cloud_connector_sync_returns_none_for_app_or_external_broker() {
    let (handler, _, _) = RecordingRpcHandler::new();
    let connected = Arc::new(AtomicBool::new(true));
    let trigger = Arc::new(Notify::new());

    assert!(start_cloud_connector_sync(
        false,
        backend_config("http://127.0.0.1:8000".to_owned(), "app"),
        Some(handler.clone()),
        Arc::clone(&connected),
        Arc::clone(&trigger),
    )
    .is_none());
    assert!(start_cloud_connector_sync(
        true,
        backend_config("http://127.0.0.1:8000".to_owned(), "cloud"),
        Some(handler),
        connected,
        trigger,
    )
    .is_none());
}

#[test]
fn normalize_api_base_url_handles_root_api_and_v1_suffixes() {
    assert_eq!(
        normalize_api_base_url("http://127.0.0.1:8000").unwrap(),
        "http://127.0.0.1:8000/api"
    );
    assert_eq!(
        normalize_api_base_url("http://127.0.0.1:8000/api").unwrap(),
        "http://127.0.0.1:8000/api"
    );
    assert_eq!(
        normalize_api_base_url("http://127.0.0.1:8000/api/v1/").unwrap(),
        "http://127.0.0.1:8000/api"
    );
    assert_eq!(
        normalize_api_base_url("https://wegent.example.com/proxy/api/v1").unwrap(),
        "https://wegent.example.com/proxy/api"
    );
}

#[test]
fn refresh_delay_and_retry_backoff_match_contract() {
    assert_eq!(
        connector_refresh_delay(10_000, 10_000 + 900_000, 900),
        Duration::from_secs(840)
    );
    assert_eq!(
        connector_refresh_delay(10_000, 10_000 + 10_000, 10),
        Duration::from_secs(8)
    );
    assert_eq!(
        connector_refresh_delay(10_000, 10_000 + 2_000, 2),
        Duration::from_secs(1)
    );
    assert_eq!(
        connector_refresh_delay(10_000, 10_500, 10),
        Duration::from_secs(1)
    );

    assert_eq!(connector_retry_delay(1), Duration::from_secs(30));
    assert_eq!(connector_retry_delay(2), Duration::from_secs(60));
    assert_eq!(connector_retry_delay(3), Duration::from_secs(300));
    assert_eq!(connector_retry_delay(8), Duration::from_secs(300));
}

#[tokio::test]
async fn cold_start_sync_configures_and_syncs_with_matching_revision_and_device_key() {
    assert_cold_start_sync(false).await;
    assert_cold_start_sync(true).await;
}

async fn assert_cold_start_sync(combined_catalog: bool) {
    let (origin, server_state, server) = spawn_mock_backend(900, combined_catalog).await;
    server_state
        .combined_catalog
        .store(combined_catalog, Ordering::Release);
    let (handler, calls, notified) = RecordingRpcHandler::new();
    let connected = Arc::new(AtomicBool::new(true));
    let trigger = Arc::new(Notify::new());
    let config = backend_config(format!("{origin}/api/v1"), "cloud");

    let _guard = start_cloud_connector_sync(
        false,
        config,
        Some(handler),
        Arc::clone(&connected),
        Arc::clone(&trigger),
    )
    .expect("cloud connector sync should start");
    trigger.notify_one();

    wait_for_rpc_count(&calls, &notified, 2).await;

    let captured_calls = calls.lock().unwrap().clone();
    assert_eq!(captured_calls.len(), 2);

    let configure = &captured_calls[0];
    assert_eq!(configure["method"], "runtime.connectors.configure");
    assert_eq!(configure["payload"]["apiBaseUrl"], format!("{origin}/api"));
    assert_eq!(configure["payload"]["connectorToken"], "connector-jwt-1");
    let configure_revision = configure["payload"]["syncRevision"].as_u64().unwrap();
    assert!(configure_revision >= 1);
    assert!(configure["payload"]["expiresAtMs"].as_i64().unwrap() > now_ms());

    let sync = &captured_calls[1];
    assert_eq!(sync["method"], "runtime.connectors.apps.sync");
    assert_eq!(
        sync["payload"]["syncRevision"].as_u64(),
        Some(configure_revision)
    );
    let apps = sync["payload"]["apps"].as_array().unwrap();
    assert_eq!(apps.len(), 3);
    assert_eq!(apps[0]["slug"], "dingtalk_docs");
    assert_eq!(apps[0]["name"], "DingTalk Docs");
    assert_eq!(apps[0]["toolLoadingMode"], "lazy");
    assert_eq!(apps[0]["authorizationRequired"], false);
    assert_eq!(apps[1]["slug"], "tickets");
    assert_eq!(apps[1]["name"], "tickets");
    assert_eq!(apps[1]["tools"].as_array().unwrap().len(), 1);
    assert_eq!(apps[2]["slug"], "dingtalk_sheet");
    assert_eq!(apps[2]["name"], "DingTalk Sheet");
    assert_eq!(apps[2]["authorizationRequired"], true);
    assert_eq!(apps[2]["tools"], json!([]));

    let requests = server_state.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), if combined_catalog { 2 } else { 3 });
    assert_eq!(requests[0].0, "POST /api/connector-runtime/token");
    assert_eq!(requests[0].1.as_deref(), Some("Bearer wg-cloud-test-key"));
    assert_eq!(requests[1].0, "GET /api/apps/installed");
    assert_eq!(requests[1].2.as_deref(), Some("compact"));
    if !combined_catalog {
        assert_eq!(requests[2].0, "GET /api/connector-apps");
    }

    server.abort();
}

#[tokio::test]
async fn catalog_fetch_failure_aborts_apps_sync_and_reports_error() {
    let (origin, _, server) = spawn_mock_backend(900, true).await;
    let (handler, calls, _) = RecordingRpcHandler::new();
    let handler: Arc<dyn RuntimeWorkHandler> = handler;
    let config = backend_config(origin, "remote");
    let revision = AtomicU64::new(0);

    let outcome = run_sync_attempt(&config, &handler, &revision).await;

    assert!(
        outcome
            .error
            .as_deref()
            .is_some_and(|message| message.contains("500")),
        "expected catalog HTTP failure to abort sync, got {:?}",
        outcome.error
    );
    assert!(outcome.configured_renewal_at.is_some());
    let captured_calls = calls.lock().unwrap().clone();
    assert_eq!(captured_calls.len(), 1);
    assert_eq!(captured_calls[0]["method"], "runtime.connectors.configure");

    server.abort();
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Isolate WEGENT_CODEX_HOME and WEGENT_EXECUTOR_HOME.
async fn cloud_connector_sync_wires_real_runtime_handler_and_preserves_skills_on_catalog_failure() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let codex_home = root.path().join("codex");
    let executor_home = root.path().join("executor-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::create_dir_all(&executor_home).unwrap();
    let _codex_env =
        crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _executor_env =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());

    let fixture_dir = root.path().join("codex-fixture");
    std::fs::create_dir_all(&fixture_dir).unwrap();
    std::fs::write(
        fixture_dir.join("bundled_models.json"),
        crate::test_env::CODEX_BUNDLED_CATALOG,
    )
    .unwrap();
    std::fs::write(
        fixture_dir.join("initialize.json"),
        json!({"userAgent": "test"}).to_string(),
    )
    .unwrap();
    std::fs::write(fixture_dir.join("config_batchWrite.json"), "{}").unwrap();
    #[cfg(unix)]
    let codex_binary = {
        let link = fixture_dir.join("native-history.sh");
        let source = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/native-history.sh");
        std::os::unix::fs::symlink(source, &link).unwrap();
        link
    };
    #[cfg(windows)]
    let codex_binary = {
        let script = fixture_dir.join("native-history.ps1");
        std::fs::write(
            &script,
            r#"while ($null -ne ($line = [Console]::ReadLine())) {
  $request = ConvertFrom-Json $line
  if ($null -eq $request.id) { continue }
  $method = $request.method.Replace('/', '_')
  $resultFile = Join-Path $PSScriptRoot ($method + '.json')
  $result = ConvertFrom-Json ([IO.File]::ReadAllText($resultFile))
  [Console]::WriteLine((@{id=$request.id;result=$result} | ConvertTo-Json -Depth 100 -Compress))
}"#,
        )
        .unwrap();
        let cmd = fixture_dir.join("native-history.cmd");
        std::fs::write(
            &cmd,
            "@echo off\r\nif \"%~1\"==\"debug\" (\r\n  type \"%~dp0bundled_models.json\"\r\n  exit /b 0\r\n)\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%~dp0native-history.ps1\"\r\n",
        )
        .unwrap();
        cmd
    };

    let (origin, server_state, server) = spawn_mock_backend(900, false).await;
    let handler: Arc<dyn RuntimeWorkHandler> =
        Arc::new(crate::runtime_work::RuntimeWorkRpcHandler::new(
            "cloud-device",
            codex_binary.to_str().unwrap(),
        ));
    let config = backend_config(origin, "cloud");
    let revision = AtomicU64::new(0);

    let initial = run_sync_attempt(&config, &handler, &revision).await;
    assert_eq!(initial.error, None);

    let status = handler
        .handle_runtime_rpc(json!({"method": "runtime.connectors.status", "payload": {}}))
        .await
        .unwrap();
    assert_eq!(status["configured"], true);
    let synced_slugs = |value: &Value| -> Vec<String> {
        value["apps"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|app| app["slug"].as_str().map(str::to_owned))
            .collect()
    };
    assert_eq!(
        synced_slugs(&status),
        vec!["dingtalk_docs", "tickets", "dingtalk_sheet"]
    );
    let sheet_skill = codex_home.join("skills/wegent-connector-dingtalk_sheet/SKILL.md");
    assert!(
        sheet_skill.is_file(),
        "expected unauthorized OAuth connector skill at {}",
        sheet_skill.display()
    );

    // Simulate a transient catalog failure: must abort apps.sync and preserve synced skills.
    server_state.fail_catalog.store(true, Ordering::Release);
    let failed = run_sync_attempt(&config, &handler, &revision).await;
    assert!(failed
        .error
        .as_deref()
        .is_some_and(|message| message.contains("500")));

    let after_failure = handler
        .handle_runtime_rpc(json!({"method": "runtime.connectors.status", "payload": {}}))
        .await
        .unwrap();
    assert_eq!(
        synced_slugs(&after_failure),
        vec!["dingtalk_docs", "tickets", "dingtalk_sheet"]
    );
    assert!(
        sheet_skill.is_file(),
        "transient catalog failure must not delete previously synced connector skills"
    );

    server.abort();
}

#[tokio::test]
async fn proactive_renewal_timer_renews_token_with_monotonic_matching_revisions() {
    let (origin, _, server) = spawn_mock_backend(2, false).await;
    let (handler, calls, notified) = RecordingRpcHandler::new();
    let connected = Arc::new(AtomicBool::new(true));
    let trigger = Arc::new(Notify::new());
    let config = backend_config(origin, "cloud");

    let _guard = start_cloud_connector_sync(
        false,
        config,
        Some(handler),
        Arc::clone(&connected),
        Arc::clone(&trigger),
    )
    .expect("cloud connector sync should start");
    trigger.notify_one();

    // First cycle (2 RPCs) + proactive renewal after ~1s lead (2 more RPCs).
    wait_for_rpc_count(&calls, &notified, 4).await;

    let captured_calls = calls.lock().unwrap().clone();
    assert_eq!(captured_calls[0]["method"], "runtime.connectors.configure");
    assert_eq!(
        captured_calls[0]["payload"]["connectorToken"],
        "connector-jwt-1"
    );
    assert_eq!(captured_calls[0]["payload"]["syncRevision"], 1);
    assert_eq!(captured_calls[1]["method"], "runtime.connectors.apps.sync");
    assert_eq!(captured_calls[1]["payload"]["syncRevision"], 1);

    assert_eq!(captured_calls[2]["method"], "runtime.connectors.configure");
    assert_eq!(
        captured_calls[2]["payload"]["connectorToken"],
        "connector-jwt-2"
    );
    assert_eq!(captured_calls[2]["payload"]["syncRevision"], 2);
    assert_eq!(captured_calls[3]["method"], "runtime.connectors.apps.sync");
    assert_eq!(captured_calls[3]["payload"]["syncRevision"], 2);

    server.abort();
}
