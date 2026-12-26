// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    net::TcpListener as StdTcpListener,
    sync::mpsc,
    sync::{Mutex as StdMutex, OnceLock},
    thread,
    time::{Duration, Instant},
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
};
use uuid::Uuid;

use crate::logging::log_executor_event;

use super::{
    mcp::{
        handle_request_with_context, CloudCollaborationRoundDispatcher, SpaceMcpRequestContext,
        WeworkMcpSurface, SPACE_MCP_SERVER_NAME,
    },
    TaskRuntime,
};

const CONTEXT_HANDLE_HEADER: &str = "x-wework-mcp-context";
const MCP_SESSION_ID_HEADER: &str = "mcp-session-id";
const CONTEXT_HANDLE_TTL: Duration = Duration::from_secs(60 * 60);

fn control_context_idle_ttl() -> Duration {
    std::env::var("WEWORK_E2E_CONTROL_MCP_IDLE_TTL_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .filter(|ttl| !ttl.is_zero() && *ttl < CONTEXT_HANDLE_TTL)
        .unwrap_or(CONTEXT_HANDLE_TTL)
}

mod contexts;
pub(crate) use contexts::ParkedContexts;
mod execution_stdio;
mod hosted_commands;
mod issue_execution;
mod review_readonly;
#[cfg(test)]
use contexts::register_context;
use contexts::{register_context_with_lifetime, ContextLifetime};
pub(crate) use hosted_commands::{
    register_hosted_command_execution, run_stdio as run_hosted_command_mcp_stdio,
    HostedCommandCallback, HostedCommandExecution, HostedCommandRequest,
    STDIO_MODE as HOSTED_COMMAND_STDIO_MODE,
};
pub(crate) use issue_execution::{
    register_issue_execution, run_stdio as run_issue_mcp_stdio, IssueMcpExecution,
    STDIO_MODE as ISSUE_MCP_STDIO_MODE,
};
pub(crate) use review_readonly::register_review_readonly_session;

#[derive(Debug, Clone)]
pub(crate) struct SpaceMcpEndpoint {
    pub(crate) url: String,
    pub(crate) token: String,
}

pub(crate) struct RegisteredSpaceMcpContext {
    pub(crate) endpoint: SpaceMcpEndpoint,
    pub(crate) context_handle: String,
}

#[derive(Clone)]
struct RegisteredContext {
    context: SpaceMcpRequestContext,
    expires_at: Instant,
    lifetime: ContextLifetime,
    active_executions: usize,
}

impl RegisteredContext {
    fn is_live(&self, now: Instant) -> bool {
        self.active_executions != 0 || self.expires_at > now
    }
}

pub(crate) struct ControlMcpExecution {
    contexts: std::sync::Arc<StdMutex<contexts::Registry>>,
    handle: String,
}

impl std::fmt::Debug for ControlMcpExecution {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ControlMcpExecution")
    }
}

impl Drop for ControlMcpExecution {
    fn drop(&mut self) {
        if let Ok(mut contexts) = self.contexts.lock() {
            contexts.release(&self.handle);
        }
    }
}

pub(crate) fn retain_control_mcp_context(
    config: &super::mcp::SpaceMcpClientConfig,
) -> Result<Option<ControlMcpExecution>, String> {
    let handle = config
        .headers
        .get("X-Wework-Mcp-Context")
        .ok_or_else(|| "Wework control MCP context is unavailable".to_owned())?;
    let contexts = {
        let registry = running_endpoint()
            .lock()
            .map_err(|_| "Wework MCP endpoint state is poisoned".to_owned())?;
        let Some(running) = registry.as_ref() else {
            #[cfg(test)]
            return Ok(None);
            #[cfg(not(test))]
            return Err("Wework MCP endpoint is not ready".to_owned());
        };
        std::sync::Arc::clone(&running.contexts)
    };
    {
        let mut registry = contexts
            .lock()
            .map_err(|_| "Wework MCP context registry is poisoned".to_owned())?;
        let now = Instant::now();
        let registered = registry
            .entries
            .get_mut(handle)
            .filter(|context| {
                context.lifetime == ContextLifetime::Conversation && context.is_live(now)
            })
            .ok_or_else(|| "Wework control MCP context is unavailable".to_owned())?;
        registered.active_executions += 1;
    }
    Ok(Some(ControlMcpExecution {
        contexts,
        handle: handle.to_owned(),
    }))
}

#[derive(Clone)]
struct McpSession {
    context: SpaceMcpRequestContext,
    context_handle: String,
}

#[derive(Clone)]
struct SpaceMcpHttpState {
    runtime: TaskRuntime,
    token: String,
    sessions: std::sync::Arc<Mutex<HashMap<String, McpSession>>>,
    contexts: std::sync::Arc<StdMutex<contexts::Registry>>,
    issue_executions: issue_execution::Registry,
    hosted_commands: hosted_commands::Registry,
    review_readonly: review_readonly::Registry,
    collaboration_dispatcher: std::sync::Arc<StdMutex<Option<CloudCollaborationRoundDispatcher>>>,
    event_sender: std::sync::Arc<StdMutex<Option<tokio::sync::broadcast::Sender<Value>>>>,
}

static SPACE_MCP_START_LOCK: Mutex<()> = Mutex::const_new(());

struct RunningSpaceMcpEndpoint {
    endpoint: SpaceMcpEndpoint,
    contexts: std::sync::Arc<StdMutex<contexts::Registry>>,
    issue_executions: issue_execution::Registry,
    hosted_commands: hosted_commands::Registry,
    review_readonly: review_readonly::Registry,
    shutdown_tx: Option<oneshot::Sender<()>>,
    server_task: Option<thread::JoinHandle<()>>,
}

impl RunningSpaceMcpEndpoint {
    fn stop(mut self) {
        if let Some(shutdown_tx) = self.shutdown_tx.take() {
            let _ = shutdown_tx.send(());
        }
        if let Some(server_task) = self.server_task.take() {
            if server_task.join().is_err() {
                log_executor_event(
                    "project-space MCP endpoint thread panicked",
                    &[("url", self.endpoint.url)],
                );
            }
        }
    }
}

fn running_endpoint() -> &'static StdMutex<Option<RunningSpaceMcpEndpoint>> {
    static RUNNING: OnceLock<StdMutex<Option<RunningSpaceMcpEndpoint>>> = OnceLock::new();
    RUNNING.get_or_init(|| StdMutex::new(None))
}

fn collaboration_dispatcher_registry(
) -> &'static std::sync::Arc<StdMutex<Option<CloudCollaborationRoundDispatcher>>> {
    static DISPATCHER: OnceLock<
        std::sync::Arc<StdMutex<Option<CloudCollaborationRoundDispatcher>>>,
    > = OnceLock::new();
    DISPATCHER.get_or_init(|| std::sync::Arc::new(StdMutex::new(None)))
}

fn event_sender_registry(
) -> &'static std::sync::Arc<StdMutex<Option<tokio::sync::broadcast::Sender<Value>>>> {
    static SENDER: OnceLock<
        std::sync::Arc<StdMutex<Option<tokio::sync::broadcast::Sender<Value>>>>,
    > = OnceLock::new();
    SENDER.get_or_init(|| std::sync::Arc::new(StdMutex::new(None)))
}

fn local_mcp_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| Uuid::new_v4().to_string())
}

pub(crate) async fn ensure_space_mcp_http_endpoint() -> Result<SpaceMcpEndpoint, String> {
    if let Some(endpoint) = active_endpoint() {
        return Ok(endpoint);
    }
    let _guard = SPACE_MCP_START_LOCK.lock().await;
    if let Some(endpoint) = active_endpoint() {
        return Ok(endpoint);
    }

    let runtime = TaskRuntime::from_env().map_err(|error| error.to_string())?;
    let listener = StdTcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("failed to bind project-space MCP endpoint: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to configure project-space MCP endpoint: {error}"))?;
    let address = listener
        .local_addr()
        .map_err(|error| format!("failed to read project-space MCP endpoint address: {error}"))?;
    let endpoint = SpaceMcpEndpoint {
        url: format!("http://{address}/mcp"),
        token: local_mcp_token().to_owned(),
    };
    let contexts = std::sync::Arc::new(StdMutex::new(contexts::Registry::default()));
    let issue_executions = issue_execution::Registry::default();
    let hosted_commands = hosted_commands::Registry::default();
    let review_readonly = review_readonly::Registry::default();
    let state = SpaceMcpHttpState {
        runtime,
        token: endpoint.token.clone(),
        sessions: std::sync::Arc::new(Mutex::new(HashMap::new())),
        contexts: contexts.clone(),
        issue_executions: issue_executions.clone(),
        hosted_commands: hosted_commands.clone(),
        review_readonly: review_readonly.clone(),
        collaboration_dispatcher: collaboration_dispatcher_registry().clone(),
        event_sender: event_sender_registry().clone(),
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/mcp", post(handle_mcp).delete(delete_mcp_session))
        .route(issue_execution::PATH, post(issue_execution::handle))
        .route(
            hosted_commands::PATH,
            post(hosted_commands::handle).layer(axum::extract::DefaultBodyLimit::max(
                hosted_commands::MAX_BODY_BYTES,
            )),
        )
        .route(
            review_readonly::PATH,
            post(review_readonly::handle).layer(axum::extract::DefaultBodyLimit::max(
                review_readonly::MAX_BODY_BYTES,
            )),
        )
        .route(
            "/notifications/mcp",
            post(handle_notifications_mcp).delete(delete_notifications_session),
        )
        .route(
            "/control/mcp",
            post(handle_control_mcp).delete(delete_control_session),
        )
        .route(
            "/stand-in/mcp",
            post(handle_stand_in_mcp).delete(delete_stand_in_session),
        )
        .with_state(state);
    let server_endpoint = endpoint.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let server_task = thread::Builder::new()
        .name("wework-space-mcp-http".to_owned())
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
                    .with_graceful_shutdown(async {
                        let _ = shutdown_rx.await;
                    })
                    .await
                {
                    log_executor_event(
                        "project-space MCP endpoint stopped",
                        &[("url", server_endpoint.url), ("error", error.to_string())],
                    );
                }
            });
        })
        .map_err(|error| format!("failed to start project-space MCP endpoint: {error}"))?;
    let running = RunningSpaceMcpEndpoint {
        endpoint: endpoint.clone(),
        contexts,
        issue_executions,
        hosted_commands,
        review_readonly,
        shutdown_tx: Some(shutdown_tx),
        server_task: Some(server_task),
    };
    let readiness = match ready_rx.recv_timeout(Duration::from_secs(2)) {
        Ok(result) => {
            result.map_err(|error| format!("failed to start project-space MCP endpoint: {error}"))
        }
        Err(error) => Err(format!("project-space MCP endpoint did not start: {error}")),
    };
    if let Err(error) = readiness {
        running.stop();
        return Err(error);
    }
    *running_endpoint()
        .lock()
        .map_err(|_| "project-space MCP endpoint state is poisoned".to_owned())? = Some(running);
    log_executor_event(
        "project-space MCP endpoint ready",
        &[("url", endpoint.url.clone())],
    );
    Ok(endpoint)
}

fn active_endpoint() -> Option<SpaceMcpEndpoint> {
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

pub(crate) fn register_space_mcp_context(
    context: SpaceMcpRequestContext,
) -> Result<RegisteredSpaceMcpContext, String> {
    register_mcp_context(context, ContextLifetime::Execution)
}

pub(crate) fn register_control_mcp_context(
    context: crate::workbench_control::ControlContext,
) -> Result<RegisteredSpaceMcpContext, String> {
    register_mcp_context(
        SpaceMcpRequestContext::control(context),
        ContextLifetime::Conversation,
    )
}

fn register_mcp_context(
    context: SpaceMcpRequestContext,
    lifetime: ContextLifetime,
) -> Result<RegisteredSpaceMcpContext, String> {
    let running = running_endpoint()
        .lock()
        .map_err(|_| "project-space MCP endpoint state is poisoned".to_owned())?;
    let Some(running) = running.as_ref() else {
        #[cfg(test)]
        {
            return Ok(RegisteredSpaceMcpContext {
                endpoint: unstarted_test_endpoint(),
                context_handle: "test-space-mcp-context-handle".to_owned(),
            });
        }
        #[cfg(not(test))]
        return Err("project-space MCP endpoint is not ready".to_owned());
    };
    let mut contexts = running
        .contexts
        .lock()
        .map_err(|_| "project-space MCP context registry is poisoned".to_owned())?;
    let context_handle =
        register_context_with_lifetime(&mut contexts, context, Instant::now(), lifetime);
    Ok(RegisteredSpaceMcpContext {
        endpoint: running.endpoint.clone(),
        context_handle,
    })
}

pub(crate) fn register_cloud_collaboration_dispatcher(
    dispatcher: CloudCollaborationRoundDispatcher,
) -> Result<(), String> {
    *collaboration_dispatcher_registry()
        .lock()
        .map_err(|_| "Executor collaboration coordinator is unavailable".to_owned())? =
        Some(dispatcher);
    Ok(())
}

pub(crate) fn register_runtime_event_sender(sender: tokio::sync::broadcast::Sender<Value>) {
    *event_sender_registry()
        .lock()
        .expect("Executor event sender registry should not be poisoned") = Some(sender);
}

#[cfg(test)]
fn unstarted_test_endpoint() -> SpaceMcpEndpoint {
    SpaceMcpEndpoint {
        url: "http://127.0.0.1:1/mcp".to_owned(),
        token: local_mcp_token().to_owned(),
    }
}

#[cfg(test)]
pub(crate) fn space_mcp_http_endpoint() -> Option<SpaceMcpEndpoint> {
    Some(active_endpoint().unwrap_or_else(unstarted_test_endpoint))
}

#[cfg(not(test))]
pub(crate) fn space_mcp_http_endpoint() -> Option<SpaceMcpEndpoint> {
    active_endpoint()
}

async fn health(State(state): State<SpaceMcpHttpState>, headers: HeaderMap) -> Response {
    if !authorized(&headers, &state.token) {
        return reject_mcp_auth(WeworkMcpSurface::ProjectSpace, "health", "bearer_rejected");
    }
    Json(json!({
        "status": "ready",
        "server": SPACE_MCP_SERVER_NAME,
    }))
    .into_response()
}

async fn handle_mcp(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    handle_mcp_for_surface(state, headers, request, WeworkMcpSurface::ProjectSpace).await
}

async fn handle_notifications_mcp(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    handle_mcp_for_surface(state, headers, request, WeworkMcpSurface::Notifications).await
}

async fn handle_stand_in_mcp(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    handle_mcp_for_surface(state, headers, request, WeworkMcpSurface::StandIn).await
}

async fn handle_control_mcp(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    handle_mcp_for_surface(state, headers, request, WeworkMcpSurface::Control).await
}

async fn handle_mcp_for_surface(
    state: SpaceMcpHttpState,
    headers: HeaderMap,
    request: Value,
    expected_surface: WeworkMcpSurface,
) -> Response {
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let operation = if method == "initialize" {
        "initialize"
    } else {
        "request"
    };
    if !authorized(&headers, &state.token) {
        return reject_mcp_auth(expected_surface, operation, "bearer_rejected");
    }
    let (session_id, mut context) = if method == "initialize" {
        let context = match registered_context(&state, &headers, expected_surface) {
            Ok(context) => context,
            Err(reason) => {
                log_mcp_auth_rejection(expected_surface, operation, reason);
                return json_rpc_http_error(
                    request.get("id").cloned().unwrap_or(Value::Null),
                    -32001,
                    "Invalid or expired Wework MCP context",
                    StatusCode::UNAUTHORIZED,
                );
            }
        };
        let session_id = Uuid::new_v4().to_string();
        state.sessions.lock().await.insert(
            session_id.clone(),
            McpSession {
                context: context.clone(),
                context_handle: header_text(&headers, CONTEXT_HANDLE_HEADER).unwrap_or_default(),
            },
        );
        (session_id, context)
    } else {
        let Some(session_id) = header_text(&headers, MCP_SESSION_ID_HEADER) else {
            return json_rpc_http_error(
                request.get("id").cloned().unwrap_or(Value::Null),
                -32002,
                "Missing MCP session ID",
                StatusCode::BAD_REQUEST,
            );
        };
        let Some(session) = state.sessions.lock().await.get(&session_id).cloned() else {
            return json_rpc_http_error(
                request.get("id").cloned().unwrap_or(Value::Null),
                -32003,
                "Unknown or closed MCP session",
                StatusCode::NOT_FOUND,
            );
        };
        if expected_surface == WeworkMcpSurface::Control
            && header_text(&headers, CONTEXT_HANDLE_HEADER).as_deref()
                != Some(session.context_handle.as_str())
        {
            return reject_mcp_auth(expected_surface, operation, "session_context_mismatch");
        }
        (session_id, session.context)
    };
    if context.surface() != expected_surface {
        return StatusCode::FORBIDDEN.into_response();
    }
    if expected_surface == WeworkMcpSurface::Control {
        // A persistent conversation transport must use this turn's execution context.
        context = match registered_context(&state, &headers, expected_surface) {
            Ok(current) => current,
            Err(reason) => return reject_mcp_auth(expected_surface, operation, reason),
        };
    }
    context.set_cloud_collaboration_dispatcher(
        state
            .collaboration_dispatcher
            .lock()
            .ok()
            .and_then(|v| v.clone()),
    );
    context.set_event_sender(state.event_sender.lock().ok().and_then(|v| v.clone()));
    match handle_request_with_context(&state.runtime, &request, &context).await {
        Some(response) => json_rpc_response(response, &session_id),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

pub(crate) fn bind_runtime_services(context: &mut SpaceMcpRequestContext) {
    context.set_cloud_collaboration_dispatcher(
        collaboration_dispatcher_registry()
            .lock()
            .ok()
            .and_then(|dispatcher| dispatcher.clone()),
    );
    context.set_event_sender(
        event_sender_registry()
            .lock()
            .ok()
            .and_then(|sender| sender.clone()),
    );
}

async fn delete_mcp_session(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
) -> Response {
    delete_session_for_surface(state, headers, WeworkMcpSurface::ProjectSpace).await
}

async fn delete_notifications_session(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
) -> Response {
    delete_session_for_surface(state, headers, WeworkMcpSurface::Notifications).await
}

async fn delete_control_session(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
) -> Response {
    delete_session_for_surface(state, headers, WeworkMcpSurface::Control).await
}

async fn delete_stand_in_session(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
) -> Response {
    delete_session_for_surface(state, headers, WeworkMcpSurface::StandIn).await
}

async fn delete_session_for_surface(
    state: SpaceMcpHttpState,
    headers: HeaderMap,
    surface: WeworkMcpSurface,
) -> Response {
    if !authorized(&headers, &state.token) {
        return reject_mcp_auth(surface, "delete", "bearer_rejected");
    }
    let Some(session_id) = header_text(&headers, MCP_SESSION_ID_HEADER) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut sessions = state.sessions.lock().await;
    let Some(session) = sessions.get(&session_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if session.context.surface() != surface {
        return reject_mcp_auth(surface, "delete", "session_surface_mismatch");
    }
    if surface == WeworkMcpSurface::Control {
        if header_text(&headers, CONTEXT_HANDLE_HEADER).as_deref()
            != Some(session.context_handle.as_str())
        {
            return reject_mcp_auth(surface, "delete", "session_context_mismatch");
        }
        if let Err(reason) = registered_context(&state, &headers, surface) {
            return reject_mcp_auth(surface, "delete", reason);
        }
    }
    sessions.remove(&session_id);
    StatusCode::NO_CONTENT.into_response()
}

fn registered_context(
    state: &SpaceMcpHttpState,
    headers: &HeaderMap,
    expected_surface: WeworkMcpSurface,
) -> Result<SpaceMcpRequestContext, &'static str> {
    let handle = header_text(headers, CONTEXT_HANDLE_HEADER).ok_or("context_header_missing")?;
    let now = Instant::now();
    let mut contexts = state
        .contexts
        .lock()
        .map_err(|_| "context_registry_unavailable")?;
    let result = match contexts.entries.get(&handle) {
        None => Err("context_not_registered"),
        Some(registered) if !registered.is_live(now) => Err("context_expired"),
        Some(registered) if registered.context.surface() != expected_surface => {
            Err("context_surface_mismatch")
        }
        Some(registered) => {
            let mut context = registered.context.clone();
            // Only a running execution can authorize a read. Registration and
            // the idle transport both outlive the execution that uses them.
            if registered.active_executions == 0 {
                context.clear_direct_owner();
            }
            Ok(context)
        }
    };
    contexts.expire(now);
    result
}

fn log_mcp_auth_rejection(
    surface: WeworkMcpSurface,
    operation: &'static str,
    reason: &'static str,
) {
    log_executor_event(
        "Wework MCP authentication rejected",
        &[
            ("surface", surface.server_name().to_owned()),
            ("operation", operation.to_owned()),
            ("reason", reason.to_owned()),
        ],
    );
}

fn reject_mcp_auth(
    surface: WeworkMcpSurface,
    operation: &'static str,
    reason: &'static str,
) -> Response {
    log_mcp_auth_rejection(surface, operation, reason);
    StatusCode::UNAUTHORIZED.into_response()
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    header_text(headers, AUTHORIZATION.as_str()).as_deref() == Some(&format!("Bearer {token}"))
}

fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn json_rpc_response(value: super::mcp::McpResponse, session_id: &str) -> Response {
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
#[path = "mcp_http_control_tests.rs"]
mod control_tests;

#[cfg(test)]
mod tests {

    use super::*;
    use axum::http::header::AUTHORIZATION;
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    #[test]
    fn identical_unbound_authority_reuses_and_renews_its_handle() {
        let mut contexts = contexts::Registry::default();
        let now = Instant::now();
        let context = SpaceMcpRequestContext::new(
            None,
            Some("https://backend.example".into()),
            Some("user-a".into()),
        );
        let handle = register_context(&mut contexts, context.clone(), now);
        register_context(
            &mut contexts,
            SpaceMcpRequestContext::new(None, None, None),
            now,
        );
        let later = now + CONTEXT_HANDLE_TTL + Duration::from_secs(1);
        assert_eq!(register_context(&mut contexts, context, later), handle);
        assert_eq!(contexts.entries.len(), 1);
        assert_eq!(
            contexts.entries[&handle].expires_at,
            later + CONTEXT_HANDLE_TTL
        );
    }

    #[test]
    fn unbound_handles_do_not_share_credentials_backends_or_surfaces() {
        let mut contexts = contexts::Registry::default();
        let now = Instant::now();
        let backend = Some("https://backend.example".to_owned());
        let token = Some("user-a".to_owned());
        let personal = register_context(
            &mut contexts,
            SpaceMcpRequestContext::new(None, backend.clone(), token.clone()),
            now,
        );
        for context in [
            SpaceMcpRequestContext::new(None, backend.clone(), Some("user-b".into())),
            SpaceMcpRequestContext::new(None, Some("https://other.example".into()), token.clone()),
            SpaceMcpRequestContext::notifications(backend.clone(), token.clone()),
        ] {
            assert_ne!(register_context(&mut contexts, context, now), personal);
        }
        let notifications = SpaceMcpRequestContext::notifications(backend, token);
        assert_eq!(
            register_context(&mut contexts, notifications.clone(), now),
            register_context(&mut contexts, notifications, now),
        );
        assert_eq!(contexts.entries.len(), 4);
    }

    #[test]
    fn bound_grants_never_reuse_a_previous_execution_handle() {
        let grant = serde_json::from_value(json!({
            "version":1, "task_id":"task-1", "space_id":"space-1", "item_id":"issue-1",
            "expires_at_unix":chrono::Local::now().timestamp() + 3600
        }))
        .unwrap();
        let context = SpaceMcpRequestContext::new(Some(grant), None, None);
        let mut contexts = contexts::Registry::default();
        let now = Instant::now();
        assert_ne!(
            register_context(&mut contexts, context.clone(), now),
            register_context(&mut contexts, context, now),
        );
        assert_eq!(contexts.entries.len(), 2);
    }

    #[test]
    fn authorization_requires_the_exact_instance_token() {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer expected"));

        assert!(authorized(&headers, "expected"));
        assert!(!authorized(&headers, "other"));
    }

    #[test]
    fn context_registry_expires_handles_and_preserves_surface_isolation() {
        let now = Instant::now();
        let mut contexts = contexts::Registry::default();
        let expired = register_context(
            &mut contexts,
            SpaceMcpRequestContext::new(None, None, None),
            now,
        );
        let notifications = register_context(
            &mut contexts,
            SpaceMcpRequestContext::notifications(None, None),
            now + Duration::from_secs(1),
        );
        contexts.expire(now + CONTEXT_HANDLE_TTL);
        assert!(!contexts.entries.contains_key(&expired));
        assert_eq!(
            contexts.entries[&notifications].context.surface(),
            WeworkMcpSurface::Notifications
        );
        let fresh = register_context(
            &mut contexts,
            SpaceMcpRequestContext::new(None, None, None),
            now + CONTEXT_HANDLE_TTL,
        );
        assert_ne!(fresh, expired);
        assert_ne!(
            contexts
                .entries
                .get(&notifications)
                .map(|registered| registered.context.surface()),
            Some(WeworkMcpSurface::ProjectSpace)
        );
    }

    #[test]
    fn local_mcp_authentication_is_stable_for_the_executor_process() {
        assert_eq!(local_mcp_token(), local_mcp_token());
        assert!(!local_mcp_token().is_empty());
    }

    #[test]
    fn endpoint_stop_signals_shutdown_and_joins_the_server_thread() {
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let (stopped_tx, stopped_rx) = mpsc::sync_channel(1);
        let server_task = thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                let _ = shutdown_rx.await;
                stopped_tx.send(()).unwrap();
            });
        });
        RunningSpaceMcpEndpoint {
            endpoint: SpaceMcpEndpoint {
                url: "http://127.0.0.1:1/mcp".to_owned(),
                token: "test".to_owned(),
            },
            contexts: std::sync::Arc::new(StdMutex::new(contexts::Registry::default())),
            issue_executions: issue_execution::Registry::default(),
            hosted_commands: hosted_commands::Registry::default(),
            review_readonly: review_readonly::Registry::default(),
            shutdown_tx: Some(shutdown_tx),
            server_task: Some(server_task),
        }
        .stop();

        stopped_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    }

    #[tokio::test]
    async fn persistent_endpoint_authenticates_and_reuses_one_mcp_session() {
        use futures_util::FutureExt;

        let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
        // Reusing an owned live server must not depend on a timed HTTP probe:
        // discarding it on timeout invalidates concurrent turns and MCP contexts.
        let same_endpoint = ensure_space_mcp_http_endpoint()
            .now_or_never()
            .expect("Reusing a live MCP endpoint must not wait for network scheduling")
            .unwrap();
        assert_eq!(endpoint.url, same_endpoint.url);
        assert_eq!(endpoint.token, same_endpoint.token);
        let active = space_mcp_http_endpoint().unwrap();
        assert_eq!(active.url, endpoint.url);
        assert_eq!(active.token, endpoint.token);
        let registered =
            register_space_mcp_context(SpaceMcpRequestContext::new(None, None, None)).unwrap();
        assert_eq!(registered.endpoint.url, active.url);
        assert_eq!(registered.endpoint.token, active.token);

        let client = reqwest::Client::new();
        let unauthorized = client
            .post(&endpoint.url)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let initialized = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(CONTEXT_HANDLE_HEADER, registered.context_handle)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(initialized.status(), StatusCode::OK);
        let session_id = initialized
            .headers()
            .get(MCP_SESSION_ID_HEADER)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();

        let mut previous = None;
        for id in [json!(3), json!("next-list")] {
            let response = client
                .post(&endpoint.url)
                .bearer_auth(&endpoint.token)
                .header(MCP_SESSION_ID_HEADER, &session_id)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/list",
                    "params": {}
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[MCP_SESSION_ID_HEADER], session_id);
            let mut response = response.json::<Value>().await.unwrap();
            assert_eq!(response["id"], id);
            assert_eq!(response["jsonrpc"], "2.0");
            let tools = &response["result"]["tools"];
            assert!(tools
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "read_item_attachment"));
            if let Some(first) = &previous {
                assert_eq!(tools, first);
            }
            previous = Some(response["result"]["tools"].take());
        }
    }

    #[tokio::test]
    async fn accepted_context_grant_remains_valid_for_the_mcp_session() {
        let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
        let expires_at_unix = chrono::Local::now().timestamp() + 1;
        let grant = STANDARD.encode(
            serde_json::to_vec(&json!({
                "version": 1,
                "task_id": "http-session-test",
                "space_id": "space-1",
                "item_id": "ISSUE-1",
                "device_id": null,
                "automation_run_id": null,
                "expires_at_unix": expires_at_unix
            }))
            .unwrap(),
        );
        let context = SpaceMcpRequestContext::new(
            super::super::mcp::decode_space_context_grant(&grant),
            None,
            None,
        );
        let registered = register_space_mcp_context(context).unwrap();
        let client = reqwest::Client::new();
        let initialized = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(CONTEXT_HANDLE_HEADER, registered.context_handle)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(initialized.status(), StatusCode::OK);
        let session_id = initialized
            .headers()
            .get(MCP_SESSION_ID_HEADER)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();

        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let tools = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(MCP_SESSION_ID_HEADER, session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {}
            }))
            .send()
            .await
            .unwrap();
        let tools = tools.json::<Value>().await.unwrap();
        assert!(tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "get_current_context"));
    }
    #[tokio::test]
    async fn notifications_endpoint_exposes_only_send_notification() {
        let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
        let notifications_url = format!(
            "{}/notifications/mcp",
            endpoint.url.trim_end_matches("/mcp")
        );
        let registered = register_space_mcp_context(SpaceMcpRequestContext::notifications(
            Some("https://wework.example.com".to_owned()),
            Some("runtime-token".to_owned()),
        ))
        .unwrap();
        let client = reqwest::Client::new();
        let wrong_surface = client
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .header(CONTEXT_HANDLE_HEADER, registered.context_handle.as_str())
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 0,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_surface.status(), StatusCode::UNAUTHORIZED);

        let initialized = client
            .post(&notifications_url)
            .bearer_auth(&endpoint.token)
            .header(CONTEXT_HANDLE_HEADER, registered.context_handle)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(initialized.status(), StatusCode::OK);
        let session_id = initialized
            .headers()
            .get(MCP_SESSION_ID_HEADER)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let initialized_body = initialized.json::<Value>().await.unwrap();
        assert_eq!(
            initialized_body["result"]["serverInfo"]["name"],
            "wework_notifications"
        );

        let tools = client
            .post(&notifications_url)
            .bearer_auth(&endpoint.token)
            .header(MCP_SESSION_ID_HEADER, session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(tools.status(), StatusCode::OK);
        let tools = tools.json::<Value>().await.unwrap();
        assert_eq!(
            tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["send_notification"]
        );
    }
}
