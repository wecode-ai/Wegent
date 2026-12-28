use std::{
    collections::{BTreeMap, HashMap},
    net::TcpListener as StdTcpListener,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex, OnceLock},
    thread,
    time::Duration,
};

use axum::{
    extract::State,
    http::{
        header::{AUTHORIZATION, CONTENT_TYPE},
        HeaderMap, HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Mutex},
    task::{AbortHandle, Id as TaskId},
};
use uuid::Uuid;

use crate::logging::log_executor_event;

use super::{
    default_runtime_path, error_response, handle_request, script_state::ScriptState, BridgeClient,
    WEWORK_COMPUTER_USE_MCP_SERVER_NAME,
};

const MCP_SESSION_ID_HEADER: &str = "mcp-session-id";
const MAX_SESSIONS: usize = 256;
static COMPUTER_USE_MCP_START_LOCK: Mutex<()> = Mutex::const_new(());

#[derive(Debug, Clone)]
pub(crate) struct ComputerUseMcpEndpoint {
    pub(crate) url: String,
    pub(crate) token: String,
}

struct SessionEntry {
    last_touch: u64,
    script_state: Arc<ScriptState>,
    inflight: HashMap<String, AbortHandle>,
}

#[derive(Default)]
struct SessionStore {
    entries: HashMap<String, SessionEntry>,
    lru: BTreeMap<u64, String>,
    next_seq: u64,
}

impl SessionStore {
    fn create(&mut self) -> String {
        let session_id = Uuid::new_v4().to_string();
        let seq = self.advance_seq();
        self.entries.insert(
            session_id.clone(),
            SessionEntry {
                last_touch: seq,
                script_state: Arc::new(ScriptState::default()),
                inflight: HashMap::new(),
            },
        );
        self.lru.insert(seq, session_id.clone());
        while self.entries.len() > MAX_SESSIONS {
            if let Some((_, oldest_id)) = self.lru.pop_first() {
                if let Some(evicted) = self.entries.remove(&oldest_id) {
                    abort_all(evicted.inflight);
                }
            } else {
                break;
            }
        }
        session_id
    }

    fn touch(&mut self, session_id: &str) -> Option<Arc<ScriptState>> {
        let seq = self.advance_seq();
        let entry = self.entries.get_mut(session_id)?;
        let previous = entry.last_touch;
        entry.last_touch = seq;
        let script_state = Arc::clone(&entry.script_state);
        self.lru.remove(&previous);
        self.lru.insert(seq, session_id.to_owned());
        Some(script_state)
    }

    fn remove(&mut self, session_id: &str) {
        if let Some(removed) = self.entries.remove(session_id) {
            self.lru.remove(&removed.last_touch);
            abort_all(removed.inflight);
        }
    }

    fn has_inflight(&self, session_id: &str, request_key: &str) -> bool {
        self.entries
            .get(session_id)
            .is_some_and(|entry| entry.inflight.contains_key(request_key))
    }

    fn register_inflight(
        &mut self,
        session_id: &str,
        request_key: String,
        handle: AbortHandle,
    ) -> Result<(), AbortHandle> {
        let Some(entry) = self.entries.get_mut(session_id) else {
            return Err(handle);
        };
        if entry.inflight.contains_key(&request_key) {
            return Err(handle);
        }
        entry.inflight.insert(request_key, handle);
        Ok(())
    }

    fn clear_inflight(&mut self, session_id: &str, request_key: &str, task_id: TaskId) {
        if let Some(entry) = self.entries.get_mut(session_id) {
            if entry
                .inflight
                .get(request_key)
                .is_some_and(|handle| handle.id() == task_id)
            {
                entry.inflight.remove(request_key);
            }
        }
    }

    fn cancel_inflight(&mut self, session_id: &str, request_key: &str) {
        if let Some(entry) = self.entries.get_mut(session_id) {
            if let Some(handle) = entry.inflight.remove(request_key) {
                handle.abort();
            }
        }
    }

    fn abort_all_sessions(&mut self) {
        self.lru.clear();
        for (_, entry) in self.entries.drain() {
            abort_all(entry.inflight);
        }
    }

    fn advance_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.wrapping_add(1);
        self.next_seq
    }
}

fn abort_all(inflight: HashMap<String, AbortHandle>) {
    for (_, handle) in inflight {
        handle.abort();
    }
}

#[derive(Clone)]
struct ComputerUseMcpHttpState {
    bridge: BridgeClient,
    token: String,
    sessions: Arc<StdMutex<SessionStore>>,
}

struct InflightGuard {
    sessions: Arc<StdMutex<SessionStore>>,
    session_id: String,
    request_key: Option<String>,
    abort_handle: AbortHandle,
    disarmed: bool,
}

impl InflightGuard {
    fn disarm(&mut self) {
        self.disarmed = true;
        if let Some(key) = self.request_key.take() {
            if let Ok(mut sessions) = self.sessions.lock() {
                sessions.clear_inflight(&self.session_id, &key, self.abort_handle.id());
            }
        }
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            // Dropping the HTTP handler future (e.g. client disconnect) aborts the bridge call.
            self.abort_handle.abort();
        }
        if let Some(key) = self.request_key.take() {
            if let Ok(mut sessions) = self.sessions.lock() {
                sessions.clear_inflight(&self.session_id, &key, self.abort_handle.id());
            }
        }
    }
}

struct RunningComputerUseMcpEndpoint {
    endpoint: ComputerUseMcpEndpoint,
    shutdown_tx: Option<oneshot::Sender<()>>,
    server_task: Option<thread::JoinHandle<()>>,
}

impl RunningComputerUseMcpEndpoint {
    fn stop(mut self) {
        if let Some(shutdown_tx) = self.shutdown_tx.take() {
            let _ = shutdown_tx.send(());
        }
        if let Some(server_task) = self.server_task.take() {
            if server_task.join().is_err() {
                log_executor_event(
                    "computer use MCP endpoint thread panicked",
                    &[("url", self.endpoint.url)],
                );
            }
        }
    }
}

fn running_endpoint() -> &'static StdMutex<Option<RunningComputerUseMcpEndpoint>> {
    static RUNNING: OnceLock<StdMutex<Option<RunningComputerUseMcpEndpoint>>> = OnceLock::new();
    RUNNING.get_or_init(|| StdMutex::new(None))
}

#[cfg(not(test))]
fn local_mcp_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| Uuid::new_v4().to_string())
}

#[cfg(test)]
pub(crate) fn computer_use_mcp_process_token() -> &'static str {
    "test-computer-use-mcp-instance-token"
}

#[cfg(not(test))]
pub(crate) fn computer_use_mcp_process_token() -> &'static str {
    local_mcp_token()
}

pub(crate) async fn ensure_computer_use_mcp_http_endpoint() -> Result<ComputerUseMcpEndpoint, String>
{
    ensure_computer_use_mcp_http_endpoint_with_path(default_runtime_path()).await
}

async fn ensure_computer_use_mcp_http_endpoint_with_path(
    runtime_path: PathBuf,
) -> Result<ComputerUseMcpEndpoint, String> {
    if let Some(endpoint) = active_endpoint() {
        return Ok(endpoint);
    }
    let _guard = COMPUTER_USE_MCP_START_LOCK.lock().await;
    if let Some(endpoint) = active_endpoint() {
        return Ok(endpoint);
    }

    let listener = StdTcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("failed to bind computer use MCP endpoint: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to configure computer use MCP endpoint: {error}"))?;
    let address = listener
        .local_addr()
        .map_err(|error| format!("failed to read computer use MCP endpoint address: {error}"))?;
    let endpoint = ComputerUseMcpEndpoint {
        url: format!("http://{address}/mcp"),
        token: computer_use_mcp_process_token().to_owned(),
    };
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(120))
        .no_proxy()
        .build()
        .map_err(|error| format!("failed to build computer use MCP client: {error}"))?;
    let sessions = Arc::new(StdMutex::new(SessionStore::default()));
    let state = ComputerUseMcpHttpState {
        bridge: BridgeClient {
            client,
            runtime_path,
        },
        token: endpoint.token.clone(),
        sessions: Arc::clone(&sessions),
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/mcp", post(handle_mcp).delete(delete_mcp_session))
        .with_state(state);
    let server_endpoint = endpoint.clone();
    let (ready_tx, ready_rx) = oneshot::channel();
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let shutdown_sessions = Arc::clone(&sessions);
    let server_task = thread::Builder::new()
        .name("wework-computer-use-mcp-http".to_owned())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    let _ = ready_tx.send(Err(error.to_string()));
                    return;
                }
            };
            runtime.block_on(async move {
                let listener = match TcpListener::from_std(listener) {
                    Ok(listener) => listener,
                    Err(error) => {
                        let _ = ready_tx.send(Err(error.to_string()));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));
                if let Err(error) = axum::serve(listener, app)
                    .with_graceful_shutdown(async move {
                        let _ = shutdown_rx.await;
                        // Abort active bridge requests immediately so graceful shutdown
                        // does not stall for the 120s upstream HTTP timeout.
                        if let Ok(mut store) = shutdown_sessions.lock() {
                            store.abort_all_sessions();
                        }
                    })
                    .await
                {
                    log_executor_event(
                        "computer use MCP endpoint stopped",
                        &[("url", server_endpoint.url), ("error", error.to_string())],
                    );
                }
                if let Ok(mut store) = sessions.lock() {
                    store.abort_all_sessions();
                }
            });
        })
        .map_err(|error| format!("failed to start computer use MCP endpoint: {error}"))?;
    let running = RunningComputerUseMcpEndpoint {
        endpoint: endpoint.clone(),
        shutdown_tx: Some(shutdown_tx),
        server_task: Some(server_task),
    };
    let readiness = match tokio::time::timeout(Duration::from_secs(2), ready_rx).await {
        Ok(Ok(result)) => {
            result.map_err(|error| format!("failed to start computer use MCP endpoint: {error}"))
        }
        Ok(Err(error)) => Err(format!("computer use MCP endpoint did not start: {error}")),
        Err(error) => Err(format!("computer use MCP endpoint did not start: {error}")),
    };
    if let Err(error) = readiness {
        let _ = tokio::task::spawn_blocking(move || running.stop()).await;
        return Err(error);
    }
    *running_endpoint()
        .lock()
        .map_err(|_| "computer use MCP endpoint state is poisoned".to_owned())? = Some(running);
    log_executor_event(
        "computer use MCP endpoint ready",
        &[("url", endpoint.url.clone())],
    );
    Ok(endpoint)
}

#[cfg(test)]
static TEST_ENDPOINT_LOCK: Mutex<()> = Mutex::const_new(());

#[cfg(test)]
pub(crate) struct TestEndpointGuard {
    _guard: tokio::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl Drop for TestEndpointGuard {
    fn drop(&mut self) {
        discard_active_endpoint();
    }
}

#[cfg(test)]
pub(crate) async fn lock_test_endpoint() -> TestEndpointGuard {
    let guard = TEST_ENDPOINT_LOCK.lock().await;
    discard_active_endpoint();
    TestEndpointGuard { _guard: guard }
}

#[cfg(test)]
fn discard_active_endpoint() {
    let discarded = running_endpoint()
        .lock()
        .ok()
        .and_then(|mut running| running.take());
    if let Some(discarded) = discarded {
        discarded.stop();
    }
}

#[cfg(test)]
fn discard_endpoint(endpoint: &ComputerUseMcpEndpoint) {
    let discarded = if let Ok(mut running) = running_endpoint().lock() {
        if running
            .as_ref()
            .is_some_and(|value| value.endpoint.url == endpoint.url)
        {
            running.take()
        } else {
            None
        }
    } else {
        None
    };
    if let Some(discarded) = discarded {
        discarded.stop();
    }
}

pub(crate) fn is_endpoint_active() -> bool {
    active_endpoint().is_some()
}

fn active_endpoint() -> Option<ComputerUseMcpEndpoint> {
    let mut running = running_endpoint().lock().ok()?;
    if running.as_ref().is_some_and(|running| {
        running
            .server_task
            .as_ref()
            .is_some_and(thread::JoinHandle::is_finished)
    }) {
        let finished = running.take();
        drop(running);
        if let Some(finished) = finished {
            finished.stop();
        }
        return None;
    }
    running.as_ref().map(|running| running.endpoint.clone())
}

#[cfg(test)]
pub(crate) fn computer_use_mcp_http_endpoint() -> Option<ComputerUseMcpEndpoint> {
    Some(ComputerUseMcpEndpoint {
        url: "http://127.0.0.1:3/mcp".to_owned(),
        token: "test-computer-use-mcp-instance-token".to_owned(),
    })
}

#[cfg(not(test))]
pub(crate) fn computer_use_mcp_http_endpoint() -> Option<ComputerUseMcpEndpoint> {
    active_endpoint()
}

async fn health(State(state): State<ComputerUseMcpHttpState>, headers: HeaderMap) -> Response {
    if !authorized(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(json!({
        "status": "ready",
        "server": WEWORK_COMPUTER_USE_MCP_SERVER_NAME,
    }))
    .into_response()
}

async fn handle_mcp(
    State(state): State<ComputerUseMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    if !authorized(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if method == "initialize" {
        let session_id = {
            let Ok(mut sessions) = state.sessions.lock() else {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            };
            sessions.create()
        };
        let script_state = ScriptState::default();
        return match handle_request(&state.bridge, &script_state, &request).await {
            Some(response) => json_rpc_response(response, &session_id),
            None => StatusCode::ACCEPTED.into_response(),
        };
    }

    let Some(session_id) = header_text(&headers, MCP_SESSION_ID_HEADER) else {
        return json_rpc_http_error(
            request.get("id").cloned().unwrap_or(Value::Null),
            -32002,
            "Missing MCP session ID",
            StatusCode::BAD_REQUEST,
        );
    };

    if method == "notifications/cancelled" {
        if let Some(id) = request.get("id") {
            return json_rpc_response(
                error_response(
                    id.clone(),
                    -32600,
                    "notifications/cancelled must not have an id",
                ),
                &session_id,
            );
        }
        if let Some(request_id) = request.pointer("/params/requestId") {
            if let Ok(mut sessions) = state.sessions.lock() {
                if sessions.touch(&session_id).is_none() {
                    return json_rpc_http_error(
                        Value::Null,
                        -32003,
                        "Unknown or closed MCP session",
                        StatusCode::NOT_FOUND,
                    );
                }
                sessions.cancel_inflight(&session_id, &request_id.to_string());
            }
        }
        return StatusCode::ACCEPTED.into_response();
    }

    let request_id = request.get("id").cloned();
    let request_key = request_id.as_ref().map(Value::to_string);
    let handle = {
        let Ok(mut sessions) = state.sessions.lock() else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let Some(script_state) = sessions.touch(&session_id) else {
            return json_rpc_http_error(
                request_id.unwrap_or(Value::Null),
                -32003,
                "Unknown or closed MCP session",
                StatusCode::NOT_FOUND,
            );
        };
        if request_key
            .as_deref()
            .is_some_and(|key| sessions.has_inflight(&session_id, key))
        {
            return json_rpc_response(
                error_response(
                    request_id.unwrap_or(Value::Null),
                    -32600,
                    "Duplicate request id",
                ),
                &session_id,
            );
        }
        let bridge = state.bridge.clone();
        let handle =
            tokio::spawn(async move { handle_request(&bridge, &script_state, &request).await });
        if let Some(key) = request_key.clone() {
            let _ = sessions.register_inflight(&session_id, key, handle.abort_handle());
        }
        handle
    };

    let mut guard = InflightGuard {
        sessions: Arc::clone(&state.sessions),
        session_id: session_id.clone(),
        request_key,
        abort_handle: handle.abort_handle(),
        disarmed: false,
    };

    let outcome = handle.await;
    guard.disarm();
    match outcome {
        Ok(Some(response)) => json_rpc_response(response, &session_id),
        Ok(None) => StatusCode::ACCEPTED.into_response(),
        Err(error) if error.is_cancelled() => StatusCode::ACCEPTED.into_response(),
        Err(error) => json_rpc_http_error(
            request_id.unwrap_or(Value::Null),
            -32000,
            &error.to_string(),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

async fn delete_mcp_session(
    State(state): State<ComputerUseMcpHttpState>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(session_id) = header_text(&headers, MCP_SESSION_ID_HEADER) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.remove(&session_id);
    }
    StatusCode::NO_CONTENT.into_response()
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .and_then(|value| value.strip_prefix("Bearer "))
        == Some(token)
}

fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn json_rpc_response(value: Value, session_id: &str) -> Response {
    let mut response = Json(value).into_response();
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Ok(value) = HeaderValue::from_str(session_id) {
        response.headers_mut().insert(MCP_SESSION_ID_HEADER, value);
    }
    response
}

fn json_rpc_http_error(id: Value, code: i64, message: &str, status: StatusCode) -> Response {
    let mut response = Json(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    }))
    .into_response();
    *response.status_mut() = status;
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::AsyncReadExt, time::timeout};

    #[tokio::test]
    async fn persistent_endpoint_authenticates_isolates_script_state_and_tracks_bridge_rotation() {
        let _endpoint_guard = TEST_ENDPOINT_LOCK.lock().await;
        let home = tempfile::tempdir().unwrap();
        let runtime_path = home.path().join("computer-use-bridge.json");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let bridge_app = axum::Router::new().route(
            "/computer",
            axum::routing::post(|axum::Json(payload): axum::Json<Value>| async move {
                match payload["action"].as_str() {
                    Some("listTools") => axum::Json(json!({
                        "ok": true,
                        "data": [{"name": "list_apps", "description": "List apps"}, {"name": "run_script", "description": "Run script", "inputSchema": {"type": "object", "properties": {}}}]
                    })),
                    Some("callTool") if payload["name"] == "run_script" => {
                        let script = payload["arguments"]["script"].as_str().unwrap();
                        let literal = script
                            .lines()
                            .next()
                            .unwrap()
                            .strip_prefix("const state = JSON.parse(")
                            .unwrap()
                            .strip_suffix(");")
                            .unwrap();
                        let initial: String = serde_json::from_str(literal).unwrap();
                        let initial: Value = serde_json::from_str(&initial).unwrap();
                        let count = initial["count"].as_u64().unwrap_or_default() + 1;
                        let report = json!({
                            "ok": true,
                            "value": {"state": {"count": count}, "result": count}
                        });
                        axum::Json(json!({
                            "ok": true,
                            "data": {
                                "text": report.to_string(),
                                "structuredJson": report.to_string(),
                                "isError": false
                            }
                        }))
                    }
                    _ => axum::Json(json!({"ok": false, "error": "unsupported"})),
                }
            }),
        );
        let bridge_server =
            tokio::spawn(async move { axum::serve(listener, bridge_app).await.unwrap() });
        std::fs::write(
            &runtime_path,
            json!({"address": address.to_string(), "token": "bridge-token-1"}).to_string(),
        )
        .unwrap();

        let endpoint = ensure_computer_use_mcp_http_endpoint_with_path(runtime_path.clone())
            .await
            .unwrap();
        let same_endpoint = ensure_computer_use_mcp_http_endpoint_with_path(runtime_path.clone())
            .await
            .unwrap();
        assert_eq!(endpoint.url, same_endpoint.url);
        assert_eq!(endpoint.token, same_endpoint.token);

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let unauthorized = client
            .post(&endpoint.url)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let init = |id: u64| {
            let client = client.clone();
            let url = endpoint.url.clone();
            let token = endpoint.token.clone();
            async move {
                let response = client
                    .post(&url)
                    .bearer_auth(&token)
                    .json(&json!({"jsonrpc": "2.0", "id": id, "method": "initialize"}))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                response
                    .headers()
                    .get(MCP_SESSION_ID_HEADER)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_owned()
            }
        };
        let session_a = init(1).await;
        let session_b = init(2).await;
        assert_ne!(session_a, session_b);

        let run_script = |session: String, id: u64| {
            let client = client.clone();
            let url = endpoint.url.clone();
            let token = endpoint.token.clone();
            async move {
                let response = client
                    .post(&url)
                    .bearer_auth(&token)
                    .header(MCP_SESSION_ID_HEADER, session)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "method": "tools/call",
                        "params": {
                            "name": "run_script",
                            "arguments": {"state_mode": "reuse", "script": "return ++state.count;"}
                        }
                    }))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                let body = response.json::<Value>().await.unwrap();
                body["result"]["structuredContent"]["value"].clone()
            }
        };

        assert_eq!(run_script(session_a.clone(), 10).await, json!(1));
        assert_eq!(run_script(session_a.clone(), 11).await, json!(2));
        // Session B must not inherit session A's script state.
        assert_eq!(run_script(session_b.clone(), 12).await, json!(1));

        // Rotating the host bridge token resets script state without restarting the MCP endpoint.
        std::fs::write(
            &runtime_path,
            json!({"address": address.to_string(), "token": "bridge-token-2"}).to_string(),
        )
        .unwrap();
        assert_eq!(run_script(session_a.clone(), 13).await, json!(1));

        // Closing session A removes its server state.
        let closed = client
            .delete(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(MCP_SESSION_ID_HEADER, &session_a)
            .send()
            .await
            .unwrap();
        assert_eq!(closed.status(), StatusCode::NO_CONTENT);

        let missing = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(MCP_SESSION_ID_HEADER, &session_a)
            .json(&json!({"jsonrpc": "2.0", "id": 14, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        discard_endpoint(&endpoint);
        bridge_server.abort();
    }

    #[tokio::test]
    async fn cancellation_notification_aborts_pending_http_bridge_call() {
        let _endpoint_guard = TEST_ENDPOINT_LOCK.lock().await;
        let home = tempfile::tempdir().unwrap();
        let runtime_path = home.path().join("computer-use-bridge.json");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        std::fs::write(
            &runtime_path,
            json!({"address": address.to_string(), "token": "cancel-token"}).to_string(),
        )
        .unwrap();
        let (entered_tx, entered_rx) = oneshot::channel();
        let closed = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0u8; 4096];
            assert!(stream.read(&mut buffer).await.unwrap() > 0);
            let _ = entered_tx.send(());
            while stream.read(&mut buffer).await.unwrap() != 0 {}
        });

        let endpoint = ensure_computer_use_mcp_http_endpoint_with_path(runtime_path)
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let init = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
            .send()
            .await
            .unwrap();
        let session_id = init
            .headers()
            .get(MCP_SESSION_ID_HEADER)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();

        let pending_client = client.clone();
        let pending_url = endpoint.url.clone();
        let pending_token = endpoint.token.clone();
        let pending_session = session_id.clone();
        let call = tokio::spawn(async move {
            pending_client
                .post(&pending_url)
                .bearer_auth(&pending_token)
                .header(MCP_SESSION_ID_HEADER, pending_session)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": "call-1",
                    "method": "tools/call",
                    "params": {"name": "verify_state", "arguments": {}}
                }))
                .send()
                .await
                .unwrap()
        });

        timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        let cancelled = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(MCP_SESSION_ID_HEADER, &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": {"requestId": "call-1"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(cancelled.status(), StatusCode::ACCEPTED);

        timeout(Duration::from_secs(2), closed)
            .await
            .unwrap()
            .unwrap();
        let call_response = timeout(Duration::from_secs(2), call)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(call_response.status(), StatusCode::ACCEPTED);

        discard_endpoint(&endpoint);
    }

    #[test]
    fn session_store_evicts_least_recently_used_session_at_capacity() {
        let mut store = SessionStore::default();
        let first = store.create();
        let second = store.create();
        for _ in 0..(MAX_SESSIONS - 2) {
            store.create();
        }
        // Touch `first` so `second` becomes the oldest entry.
        assert!(store.touch(&first).is_some());
        let newest = store.create();
        assert_eq!(store.entries.len(), MAX_SESSIONS);
        assert!(store.entries.contains_key(&first));
        assert!(!store.entries.contains_key(&second));
        assert!(store.entries.contains_key(&newest));
    }
}
