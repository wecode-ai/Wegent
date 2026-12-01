// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Headless cloud connector app synchronization.
//!
//! Desktop Wework drives `runtime.connectors.configure` and
//! `runtime.connectors.apps.sync` from its Electron renderer. Headless cloud
//! and remote executors have no renderer, so this task runs the same sync flow
//! against the Wegent backend using the device's `wg-` API key and delegates
//! directly to `RuntimeWorkHandler::handle_runtime_rpc`.

use std::{
    collections::HashSet,
    future::pending,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    sync::{watch, Notify},
    task::JoinHandle,
    time::{sleep_until, Instant},
};

use crate::{
    agents::{backend_url::backend_http_client, runtime_capabilities::api_url},
    local::app_ipc::RuntimeWorkHandler,
    logging::{format_executor_log, log_executor_event, write_executor_error_line},
};

use super::LocalBackendConfig;

const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECTOR_REFRESH_MIN_DELAY_MS: i64 = 1_000;
const CONNECTOR_REFRESH_MIN_LEAD_MS: u64 = 1_000;
const CONNECTOR_REFRESH_MAX_LEAD_MS: u64 = 60_000;

/// Guard that cancels the background cloud connector sync loop when dropped.
pub(super) struct RunningConnectorSync {
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl Drop for RunningConnectorSync {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        self.task.abort();
    }
}

#[derive(Debug, Deserialize)]
struct ConnectorTokenPayload {
    access_token: String,
    expires_in: i64,
}

struct SyncAttemptOutcome {
    configured_renewal_at: Option<Instant>,
    error: Option<String>,
}

/// Only headless cloud/remote executors without an external desktop broker run
/// the in-process connector sync loop.
pub(super) fn should_start_cloud_connector_sync(
    external_plugin_auth_broker: bool,
    device_type: &str,
    has_runtime_work_handler: bool,
) -> bool {
    !external_plugin_auth_broker
        && matches!(device_type, "cloud" | "remote")
        && has_runtime_work_handler
}

pub(super) fn start_cloud_connector_sync(
    external_plugin_auth_broker: bool,
    config: Arc<LocalBackendConfig>,
    runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
    connection_status: Arc<AtomicBool>,
    trigger: Arc<Notify>,
) -> Option<RunningConnectorSync> {
    if !should_start_cloud_connector_sync(
        external_plugin_auth_broker,
        &config.device_type,
        runtime_work_handler.is_some(),
    ) {
        return None;
    }
    let handler = runtime_work_handler?;
    let (shutdown, shutdown_rx) = watch::channel(false);
    let task = tokio::spawn(run_connector_sync_loop(
        config,
        handler,
        connection_status,
        trigger,
        shutdown_rx,
    ));
    Some(RunningConnectorSync { shutdown, task })
}

pub(super) fn normalize_api_base_url(backend_url: &str) -> Result<String, String> {
    let url = api_url(backend_url, "/api")?;
    Ok(url.trim_end_matches('/').to_owned())
}

/// Delay until the next proactive token renewal before expiry:
/// `lead = min(60s, max(1s, expires_in / 5))`.
pub(super) fn connector_refresh_delay(
    now_ms: i64,
    expires_at_ms: i64,
    expires_in_seconds: u64,
) -> Duration {
    let lead_ms = (expires_in_seconds.saturating_mul(1_000) / 5)
        .clamp(CONNECTOR_REFRESH_MIN_LEAD_MS, CONNECTOR_REFRESH_MAX_LEAD_MS)
        as i64;
    let delay_ms = expires_at_ms
        .saturating_sub(lead_ms)
        .saturating_sub(now_ms)
        .max(CONNECTOR_REFRESH_MIN_DELAY_MS);
    Duration::from_millis(delay_ms as u64)
}

/// Fault-isolated retry backoff (`30s -> 60s -> 300s`).
pub(super) fn connector_retry_delay(consecutive_failures: u32) -> Duration {
    match consecutive_failures {
        0 | 1 => Duration::from_secs(30),
        2 => Duration::from_secs(60),
        _ => Duration::from_secs(300),
    }
}

/// Build the `runtime.connectors.apps.sync` `apps` array matching Wework's
/// `connectorAppSync.ts`.
pub(super) fn build_connector_app_sync_entries(installed: &Value, catalog: &[Value]) -> Vec<Value> {
    let mut entries = Vec::new();
    let mut seen_slugs = HashSet::new();

    if let Some(apps) = installed.get("apps").and_then(Value::as_array) {
        for app in apps {
            let enabled = app.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let callable = app
                .get("callable")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !(enabled && callable) {
                continue;
            }
            let Some(slug) = non_empty_str(app.get("slug")) else {
                continue;
            };
            if !seen_slugs.insert(slug.to_owned()) {
                continue;
            }
            let name = non_empty_str(app.get("runtime_name")).unwrap_or(slug);
            let description = app
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let tool_loading_mode = non_empty_str(app.get("tool_loading_mode")).unwrap_or("static");
            let tools = app
                .get("tool_summaries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            entries.push(json!({
                "slug": slug,
                "name": name,
                "description": description,
                "toolLoadingMode": tool_loading_mode,
                "tools": tools,
                "authorizationRequired": false,
            }));
        }
    }

    for app in catalog {
        let auth_type = app.get("auth_type").and_then(Value::as_str);
        let connection_status = app.pointer("/connection/status").and_then(Value::as_str);
        if auth_type != Some("oauth2") || connection_status == Some("connected") {
            continue;
        }
        let Some(slug) = non_empty_str(app.get("slug")) else {
            continue;
        };
        if !seen_slugs.insert(slug.to_owned()) {
            continue;
        }
        let name = non_empty_str(app.get("name")).unwrap_or(slug);
        let description = app
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let tool_loading_mode = non_empty_str(app.get("tool_loading_mode")).unwrap_or("static");
        entries.push(json!({
            "slug": slug,
            "name": name,
            "description": description,
            "toolLoadingMode": tool_loading_mode,
            "tools": [],
            "authorizationRequired": true,
        }));
    }

    entries
}

async fn run_connector_sync_loop(
    config: Arc<LocalBackendConfig>,
    handler: Arc<dyn RuntimeWorkHandler>,
    connection_status: Arc<AtomicBool>,
    trigger: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    let revision = AtomicU64::new(0);
    let mut consecutive_failures: u32 = 0;
    let mut token_renewal_at: Option<Instant> = None;
    let mut next_sync_at: Option<Instant> = None;

    loop {
        if *shutdown.borrow() {
            return;
        }

        enum Wake {
            Shutdown,
            Triggered,
            Timer,
        }

        let wake = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    Wake::Shutdown
                } else {
                    continue;
                }
            }
            _ = trigger.notified() => Wake::Triggered,
            _ = async {
                match next_sync_at {
                    Some(deadline) => sleep_until(deadline).await,
                    None => pending::<()>().await,
                }
            } => Wake::Timer,
        };

        if matches!(wake, Wake::Shutdown) {
            return;
        }
        if !connection_status.load(Ordering::Acquire) {
            next_sync_at = None;
            continue;
        }
        if matches!(wake, Wake::Triggered) {
            consecutive_failures = 0;
        }

        let outcome = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            outcome = run_sync_attempt(&config, &handler, &revision) => outcome,
        };

        if let Some(renewal_at) = outcome.configured_renewal_at {
            token_renewal_at = Some(renewal_at);
        }

        if !connection_status.load(Ordering::Acquire) {
            next_sync_at = None;
            continue;
        }

        if let Some(error) = outcome.error {
            consecutive_failures = consecutive_failures.saturating_add(1);
            let now = Instant::now();
            let retry_delay = connector_retry_delay(consecutive_failures);
            let retry_at = now + retry_delay;
            next_sync_at = Some(match token_renewal_at {
                Some(renewal) if renewal > now => renewal.min(retry_at),
                _ => retry_at,
            });
            write_executor_error_line(&format_executor_log(
                "cloud connector sync failed",
                &[
                    ("error", error),
                    ("retry_delay_seconds", retry_delay.as_secs().to_string()),
                ],
            ));
        } else {
            consecutive_failures = 0;
            next_sync_at = token_renewal_at;
        }
    }
}

async fn run_sync_attempt(
    config: &LocalBackendConfig,
    handler: &Arc<dyn RuntimeWorkHandler>,
    revision: &AtomicU64,
) -> SyncAttemptOutcome {
    let sync_revision = revision.fetch_add(1, Ordering::AcqRel) + 1;
    let mut configured_renewal_at = None;

    let result = async {
        let auth_token = config.auth_token.trim();
        if auth_token.is_empty() {
            return Err("backend auth token is not configured".to_owned());
        }
        let api_base_url = normalize_api_base_url(&config.backend_url)?;
        let client = backend_http_client()?;

        let requested_at_ms = now_ms();
        let token = fetch_connector_token(&client, &api_base_url, auth_token).await?;
        let expires_in_seconds = u64::try_from(token.expires_in)
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| {
                "connector token response returned non-positive expires_in".to_owned()
            })?;
        let expires_at_ms = requested_at_ms.saturating_add(token.expires_in.saturating_mul(1_000));

        handler
            .handle_runtime_rpc(json!({
                "method": "runtime.connectors.configure",
                "payload": {
                    "apiBaseUrl": api_base_url,
                    "connectorToken": token.access_token,
                    "expiresAtMs": expires_at_ms,
                    "syncRevision": sync_revision,
                },
            }))
            .await
            .map_err(|error| {
                format!(
                    "runtime.connectors.configure failed ({}): {}",
                    error.code, error.message
                )
            })?;

        let renewal_delay = connector_refresh_delay(now_ms(), expires_at_ms, expires_in_seconds);
        configured_renewal_at = Some(Instant::now() + renewal_delay);

        let installed = fetch_installed_apps(&client, &api_base_url, auth_token).await?;
        let catalog = fetch_connector_apps_best_effort(&client, &api_base_url, auth_token).await;
        let apps = build_connector_app_sync_entries(&installed, &catalog);
        let app_count = apps.len();

        handler
            .handle_runtime_rpc(json!({
                "method": "runtime.connectors.apps.sync",
                "payload": {
                    "syncRevision": sync_revision,
                    "apps": apps,
                },
            }))
            .await
            .map_err(|error| {
                format!(
                    "runtime.connectors.apps.sync failed ({}): {}",
                    error.code, error.message
                )
            })?;

        log_executor_event(
            "cloud connector apps synchronized",
            &[
                ("app_count", app_count.to_string()),
                ("sync_revision", sync_revision.to_string()),
            ],
        );
        Ok(())
    }
    .await;

    SyncAttemptOutcome {
        configured_renewal_at,
        error: result.err(),
    }
}

async fn fetch_connector_token(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Result<ConnectorTokenPayload, String> {
    let url = format!("{api_base_url}/connector-runtime/token");
    let response = client
        .post(&url)
        .bearer_auth(auth_token)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| "connector token endpoint unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("connector token request returned {status}"));
    }
    let token = response
        .json::<ConnectorTokenPayload>()
        .await
        .map_err(|_| "connector token response was not valid JSON".to_owned())?;
    if token.access_token.trim().is_empty() {
        return Err("connector token response omitted access_token".to_owned());
    }
    Ok(token)
}

async fn fetch_installed_apps(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Result<Value, String> {
    let url = format!("{api_base_url}/apps/installed");
    let response = client
        .get(&url)
        .bearer_auth(auth_token)
        .header("X-Connector-Loading", "compact")
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| "installed connector apps endpoint unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "installed connector apps request returned {status}"
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|_| "installed connector apps response was not valid JSON".to_owned())
}

async fn fetch_connector_apps_best_effort(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Vec<Value> {
    let url = format!("{api_base_url}/connector-apps");
    let response = match client
        .get(&url)
        .bearer_auth(auth_token)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => response,
        _ => return Vec::new(),
    };
    response
        .json::<Value>()
        .await
        .ok()
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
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
        fail_catalog: bool,
        requests: Arc<Mutex<Vec<RecordedRequest>>>,
        token_calls: Arc<AtomicU64>,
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
        Ok(Json(json!({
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
        })))
    }

    async fn mock_catalog(
        State(state): State<MockServerState>,
        headers: HeaderMap,
    ) -> Result<Json<Value>, StatusCode> {
        let auth = header_str(&headers, "authorization");
        state.requests.lock().unwrap().push((
            "GET /api/connector-apps".to_owned(),
            auth.clone(),
            None,
        ));
        if auth.as_deref() != Some(state.expected_auth.as_str()) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if state.fail_catalog {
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
            fail_catalog,
            requests: Arc::new(Mutex::new(Vec::new())),
            token_calls: Arc::new(AtomicU64::new(0)),
        };
        let app = Router::new()
            .route("/api/connector-runtime/token", post(mock_token))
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
        let (origin, server_state, server) = spawn_mock_backend(900, false).await;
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
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0].0, "POST /api/connector-runtime/token");
        assert_eq!(requests[0].1.as_deref(), Some("Bearer wg-cloud-test-key"));
        assert_eq!(requests[1].0, "GET /api/apps/installed");
        assert_eq!(requests[1].2.as_deref(), Some("compact"));
        assert_eq!(requests[2].0, "GET /api/connector-apps");

        server.abort();
    }

    #[tokio::test]
    async fn catalog_fetch_failure_is_best_effort_and_still_syncs_installed_apps() {
        let (origin, _, server) = spawn_mock_backend(900, true).await;
        let (handler, calls, notified) = RecordingRpcHandler::new();
        let connected = Arc::new(AtomicBool::new(true));
        let trigger = Arc::new(Notify::new());
        let config = backend_config(origin, "remote");

        let _guard = start_cloud_connector_sync(
            false,
            config,
            Some(handler),
            Arc::clone(&connected),
            Arc::clone(&trigger),
        )
        .expect("remote connector sync should start");
        trigger.notify_one();

        wait_for_rpc_count(&calls, &notified, 2).await;

        let captured_calls = calls.lock().unwrap().clone();
        assert_eq!(captured_calls[0]["method"], "runtime.connectors.configure");
        assert_eq!(captured_calls[1]["method"], "runtime.connectors.apps.sync");
        assert_eq!(
            captured_calls[0]["payload"]["syncRevision"],
            captured_calls[1]["payload"]["syncRevision"]
        );
        let apps = captured_calls[1]["payload"]["apps"].as_array().unwrap();
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0]["slug"], "dingtalk_docs");
        assert_eq!(apps[1]["slug"], "tickets");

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
}
