// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET`/`POST /api/mcp/connectors/sse` — the dynamic connector MCP surface.
//!
//! Mirrors `app/mcp_server/connectors_app.py` plus the shared
//! `app/mcp_server/server.py` mount for `_CONNECTORS_MCP_SPEC`. The server is a
//! low-level `Server("wegent-connectors-mcp")` with only `ping`, `tools/list`,
//! and `tools/call` handlers, so `initialize` advertises just the `tools`
//! capability and the prompt/resource listings answer `Method not found`.
//!
//! Every listing and call resolves the calling user's visible apps, the
//! administrator's `toolAllowlist`, and that user's OAuth credentials through
//! the connector runtime; exposing each upstream directly would bypass the
//! allowlist.

use std::sync::Arc;

use brz_http_server::{Response, StatusCode};
use serde_json::{Value, json};

use crate::ConnectorState;
use crate::apps_installed::db::{self, UserRow};
use crate::apps_installed::http_tools;
use crate::apps_installed::mcp;
use crate::apps_installed::service::{self, ConnectorApp, SessionError};
use crate::apps_installed::{connection, refresh};
use crate::task_token;

use wegent_mcp_transport::protocol::{self, InboundMessage, RpcRequest};
use wegent_mcp_transport::transport;

#[brz_http_server::get("/mcp/connectors/sse", access = public)]
async fn internal_connectors_sse_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
) -> Response {
    connectors_sse_get(accept, protocol_version).await
}

#[brz_http_server::post("/mcp/connectors/sse", access = public)]
// The route macro binds each optional protocol and connector header separately.
#[allow(clippy::too_many_arguments)]
async fn internal_connectors_sse_post(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-connector-app")] app_scope: Option<&str>,
    #[header("x-connector-loading")] loading: Option<&str>,
    #[header("x-request-id")] request_id: Option<crate::LogRequestId<'_>>,
    body: &[u8],
) -> Response {
    connectors_sse_post(
        state,
        accept,
        content_type,
        protocol_version,
        authorization,
        app_scope,
        loading,
        request_id,
        body,
    )
    .await
}

/// `build_connector_mcp_server`'s `Server` name.
const SERVER_NAME: &str = "wegent-connectors-mcp";
/// `GET /api/mcp/connectors/sse`: open the server-to-client SSE stream.
#[brz_http_server::get("/api/mcp/connectors/sse", access = public)]
async fn connectors_sse_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
) -> Response {
    if !transport::accepts_sse(accept) {
        return transport::json_response(
            StatusCode::NOT_ACCEPTABLE,
            protocol::server_error_body(
                protocol::INVALID_REQUEST,
                "Not Acceptable: Client must accept text/event-stream",
            ),
        );
    }
    if !protocol::protocol_version_supported(protocol_version) {
        return transport::unsupported_protocol_version(protocol_version);
    }
    transport::sse_stream_response()
}

/// `POST /api/mcp/connectors/sse`: exchange one JSON-RPC message.
#[brz_http_server::post("/api/mcp/connectors/sse", access = public)]
// The route macro binds each optional protocol and connector header separately.
#[allow(clippy::too_many_arguments)]
async fn connectors_sse_post(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-connector-app")] app_scope: Option<&str>,
    #[header("x-connector-loading")] loading: Option<&str>,
    #[header("x-request-id")] request_id: Option<crate::LogRequestId<'_>>,
    body: &[u8],
) -> Response {
    let message = match transport::prepare_message(accept, content_type, protocol_version, body) {
        Ok(message) => message,
        Err(response) => return response,
    };
    let request = match message {
        InboundMessage::Request(request) => request,
        InboundMessage::NoReply => {
            return transport::empty_json_response(StatusCode::ACCEPTED);
        }
    };
    let app_scope = app_scope.map(str::trim).filter(|slug| !slug.is_empty());
    crate::with_request_id(
        request_id,
        crate::apps_installed::coordination::scope(state, async {
            match request.method.as_str() {
                "tools/list" => {
                    let tools = match (
                        app_scope,
                        list_tools(state, authorization, app_scope, loading == Some("lazy")).await,
                    ) {
                        (_, Ok(tools)) => tools,
                        (None, Err(_)) => Vec::new(),
                        (Some(slug), Err(error)) => {
                            let (status, message) = listing_error(slug, error);
                            return transport::json_response(
                                status,
                                protocol::error_body(&request.id, -32000, &message),
                            );
                        }
                    };
                    transport::json_response(
                        StatusCode::OK,
                        protocol::success_body(&request.id, &json!({ "tools": tools })),
                    )
                }
                "tools/call" => {
                    let result = if loading == Some("lazy") {
                        call_deferred_tool(state, authorization, app_scope, request.params.as_ref())
                            .await
                    } else {
                        call_tool(state, authorization, app_scope, request.params.as_ref()).await
                    };
                    transport::json_response(
                        StatusCode::OK,
                        protocol::success_body(&request.id, &result),
                    )
                }
                _ => transport::json_response(StatusCode::OK, dispatch(&request)),
            }
        }),
    )
    .await
}

/// Builds the JSON-RPC reply for one request.
fn dispatch(request: &RpcRequest) -> String {
    match request.method.as_str() {
        "initialize" => protocol::success_body(
            &request.id,
            &transport::initialize_result_with(
                SERVER_NAME,
                request.params.as_ref(),
                connector_capabilities(),
            ),
        ),
        "ping" => protocol::success_body(&request.id, &json!({})),
        _ => protocol::error_body(&request.id, protocol::METHOD_NOT_FOUND, "Method not found"),
    }
}

/// `Server.get_capabilities` for the low-level connector server: only the tool
/// handlers are registered, and `experimental` is always present.
fn connector_capabilities() -> Value {
    json!({
        "experimental": {},
        "tools": { "listChanged": false },
    })
}

fn listing_error(slug: &str, error: mcp::McpError) -> (StatusCode, String) {
    match error {
        mcp::McpError::Unauthorized(_) => (StatusCode::UNAUTHORIZED, connector_auth_required(slug)),
        mcp::McpError::Busy => (StatusCode::SERVICE_UNAVAILABLE, error.to_string()),
        mcp::McpError::Transport(_) => {
            (StatusCode::BAD_GATEWAY, "Connector discovery failed".into())
        }
    }
}

async fn deferred_tools_for_user<M: brz_mysql::Mysql>(
    mysql: &M,
    catalog: &[ConnectorApp],
    user: &UserRow,
    app_scope: Option<&str>,
) -> Result<Vec<Value>, mcp::McpError> {
    // A shared definition exposes the two deferred entry points before consent.
    // Actual discovery and calls still require the recipient's own grant.
    if let Some(slug) = app_scope.filter(|s| crate::oauth::personal::custom(s)) {
        return Ok(catalog
            .iter()
            .filter(|app| {
                app.slug == slug
                    && service::is_visible(app, user)
                    && app.tool_loading_mode == "lazy"
            })
            .flat_map(crate::connector_runtime::loading::deferred_tools)
            .collect());
    }
    let connected = service::connected_apps(mysql, catalog, user)
        .await
        .map_err(|_| {
            tracing::error!("deferred connector MCP grant read failed");
            mcp::McpError::Busy
        })?;
    let tools: Vec<_> = connected
        .into_iter()
        .filter(|app| {
            app.tool_loading_mode == "lazy" && app_scope.is_none_or(|slug| app.slug == slug)
        })
        .flat_map(crate::connector_runtime::loading::deferred_tools)
        .collect();
    tracing::info!(
        user_id = user.users_id,
        app_scope,
        tool_count = tools.len(),
        "deferred connector MCP listing completed"
    );
    Ok(tools)
}

async fn call_deferred_tool(
    state: &ConnectorState,
    authorization: Option<&str>,
    app_scope: Option<&str>,
    params: Option<&Value>,
) -> Value {
    use crate::connector_runtime::loading::{CALL_PREFIX, DISCOVER_PREFIX};
    let name = params
        .and_then(|p| p.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let (discover, slug) = if let Some(slug) = name.strip_prefix(DISCOVER_PREFIX) {
        (true, slug)
    } else if let Some(slug) = name.strip_prefix(CALL_PREFIX) {
        (false, slug)
    } else {
        return failure("Invalid deferred connector tool");
    };
    if app_scope.is_some_and(|scope| scope != slug) {
        return failure("Connector tool is outside this app scope");
    }
    if discover {
        let Ok(Some(user)) = resolve_user(state, authorization).await else {
            return failure("Connector user unavailable");
        };
        let Some(app) = visible_app(state, &user, slug).await else {
            return failure("Connector app not found");
        };
        let session = match service::session_for_call(&state.mysql, &app, &user).await {
            Ok(session) => session,
            Err(SessionError::AuthorizationRequired) => {
                return failure(connector_auth_required(slug));
            }
            Err(_) => return failure("Connector session unavailable"),
        };
        let mut tools = match app_tools(&state.mysql, &app, &user, None, Some(session)).await {
            Ok(tools) => tools,
            Err(error) => return failure(listing_error(slug, error).1),
        };
        add_upstream_names(&mut tools);
        if tools.is_empty() {
            return failure("Connector discovery returned no available tools");
        }
        return json!({"content": [{"type": "text", "text": json!({"tools": tools}).to_string()}], "isError": false});
    }
    let args = params.and_then(|p| p.get("arguments"));
    let Some(tool) = args
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
    else {
        return failure("Connector call requires an upstream tool name");
    };
    let Some(arguments) = args
        .and_then(|a| a.get("arguments"))
        .filter(|a| a.is_object())
    else {
        return failure("Connector call arguments must be an object");
    };
    let params = json!({"name": wegent_protocol::connector::qualify_tool(slug, tool), "arguments": arguments});
    call_tool(state, authorization, Some(slug), Some(&params)).await
}

/// `_active_user`: the caller of the task token, when still active.
pub(crate) async fn resolve_user(
    state: &ConnectorState,
    authorization: Option<&str>,
) -> Result<Option<UserRow>, mcp::McpError> {
    let Some(identity) = task_token::verify_personal_connector(&state.auth, authorization) else {
        return Ok(None);
    };
    db::personal_connector_user(
        &state.mysql,
        state.tasks_table,
        identity.user_id,
        identity.task_id,
    )
    .await
    .map(|user| user.filter(|user| user.users_is_active))
    .map_err(|_| {
        tracing::error!("connector MCP user lookup failed");
        mcp::McpError::Busy
    })
}

/// `get_app_by_slug` + `list_visible_apps` for this caller.
async fn visible_app(state: &ConnectorState, user: &UserRow, slug: &str) -> Option<ConnectorApp> {
    visible_app_for_user(&state.mysql, user, slug).await
}

async fn visible_app_for_user<M: brz_mysql::Mysql>(
    mysql: &M,
    user: &UserRow,
    slug: &str,
) -> Option<ConnectorApp> {
    db::find_connector_app_by_slug(mysql, slug)
        .await
        .ok()?
        .as_ref()
        .map(service::row_to_app)
        .filter(|app| app.slug == slug && service::is_visible(app, user))
}

/// Keep inventory best-effort while making scoped failures observable.
async fn list_tools(
    state: &ConnectorState,
    authorization: Option<&str>,
    app_scope: Option<&str>,
    lazy: bool,
) -> Result<Vec<Value>, mcp::McpError> {
    let Some(user) = resolve_user(state, authorization).await? else {
        return Ok(Vec::new());
    };
    let rows = db::scoped_catalog(&state.mysql, app_scope, user.users_id)
        .await
        .map_err(|_| {
            tracing::error!("connector MCP listing could not read the app catalog");
            mcp::McpError::Busy
        })?;
    let apps: Vec<_> = rows
        .iter()
        .map(service::row_to_app)
        .filter(|app| lazy || in_surface(app, app_scope))
        .collect();
    if lazy {
        deferred_tools_for_user(&state.mysql, &apps, &user, app_scope).await
    } else {
        list_tools_for_user(&state.mysql, &apps, &user, app_scope.is_some()).await
    }
}

/// Discover one authenticated user's connector surface. This is the production
/// MCP listing path, kept independent of transport authentication for focused
/// compatibility tests.
pub(crate) async fn list_tools_for_user<M>(
    mysql: &M,
    scoped: &[ConnectorApp],
    user: &UserRow,
    strict: bool,
) -> Result<Vec<Value>, mcp::McpError>
where
    M: brz_mysql::Mysql,
{
    let visible = service::list_visible_apps(scoped, user);
    let Ok(grants) = service::grants(mysql, visible.iter().copied(), user.users_id).await else {
        tracing::error!("connector MCP listing could not read connections");
        return Err(mcp::McpError::Busy);
    };
    let grants = &grants;
    let available: Vec<_> = visible
        .into_iter()
        .filter(|app| service::available(app, grants))
        .collect();
    let batches = crate::apps_installed::directory::parallel(&available, |app| async move {
        match app_tools(mysql, app, user, grants.get(&app.slug), None).await {
            Err(error) if !strict => {
                tracing::warn!(connector=%app.slug,%error,"skipping unavailable connector");
                Ok(Vec::new())
            }
            result => result,
        }
    })
    .await;
    let mut tools = Vec::new();
    for batch in batches {
        tools.extend(batch?);
    }
    Ok(tools)
}

async fn app_tools<M: brz_mysql::Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
    grant: Option<&service::Grant>,
    session: Option<service::CallSession>,
) -> Result<Vec<Value>, mcp::McpError> {
    if app.transport == "http" {
        let definitions = http_tools::definitions(app)
            .map_err(|_| mcp::McpError::Transport("Invalid HTTP connector".into()))?;
        return Ok(definitions
            .iter()
            .filter(|tool| app.tool_allowlist.is_empty() || app.tool_allowlist.contains(&tool.name))
            .map(|tool| listing_entry(http_tools::listing_entry(app, tool)))
            .collect());
    }
    let grant = session.as_ref().and_then(|s| s.grant.as_ref()).or(grant);
    if let Some(cached) = grant.filter(|g| g.fresh_for(app)).and_then(|g| {
        g.connection
            .cached_tool_entries(&app.slug, &app.tool_allowlist)
    }) {
        return Ok(cached);
    }
    let session = match session {
        Some(session) => session,
        None => match service::session_for_call(mysql, app, user).await {
            Ok(session) => session,
            Err(error) => {
                refresh::record_session_error(mysql, grant.map(|g| &g.row), &error).await;
                return match error {
                    SessionError::AuthorizationRequired => Ok(Vec::new()),
                    SessionError::Database(_) => Err(mcp::McpError::Busy),
                    SessionError::Crypto | SessionError::Provider(_) => Err(
                        mcp::McpError::Transport("Connector session unavailable".into()),
                    ),
                };
            }
        },
    };
    let upstream = crate::apps_installed::directory::discover(
        mysql,
        session.grant.as_ref(),
        session.attempted_access.as_deref(),
        user.users_id,
        app,
        &session.headers,
    )
    .await?;
    let summaries = crate::apps_installed::refresh_endpoint::tool_summaries(app, &upstream);
    Ok(summaries
        .into_iter()
        .map(|mut entry| {
            if entry["inputSchema"].is_null() {
                entry["inputSchema"] = connection::default_input_schema();
            }
            if entry["title"].as_str().is_none_or(str::is_empty) {
                entry.as_object_mut().unwrap().remove("title");
            }
            listing_entry(entry)
        })
        .collect())
}

/// Drop the cache-only members the tool listing does not expose.
fn listing_entry(mut entry: Value) -> Value {
    if let Some(object) = entry.as_object_mut() {
        object.remove("rawToolName");
        object.remove("runtimeMetadata");
    }
    entry
}

fn add_upstream_names(tools: &mut [Value]) {
    for tool in tools {
        if let Some((_, raw_name)) = tool["name"]
            .as_str()
            .and_then(wegent_protocol::connector::split_tool)
        {
            tool["rawToolName"] = json!(raw_name);
        }
    }
}

/// `_connected_apps`' scope rule: a scoped request addresses exactly one app,
/// while the unscoped surface is the eager `wegent-connectors` MCP and carries
/// only `static` apps. Lazy apps stay reachable through their scoped server
/// after `load_skill` activates them.
fn in_surface(app: &ConnectorApp, app_scope: Option<&str>) -> bool {
    match app_scope {
        Some(slug) => app.slug == slug,
        None => app.tool_loading_mode == "static",
    }
}

/// `call_connector_tool`: run one `app__tool` call against its upstream.
async fn call_tool(
    state: &ConnectorState,
    authorization: Option<&str>,
    app_scope: Option<&str>,
    params: Option<&Value>,
) -> Value {
    let Ok(Some(user)) = resolve_user(state, authorization).await else {
        return failure("Connector user unavailable");
    };
    call_tool_for_user(&state.mysql, &user, app_scope, params).await
}

async fn call_tool_for_user<M: brz_mysql::Mysql>(
    mysql: &M,
    user: &UserRow,
    app_scope: Option<&str>,
    params: Option<&Value>,
) -> Value {
    let name = params
        .and_then(|params| params.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let arguments = params
        .and_then(|params| params.get("arguments"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let Some((slug, upstream_name)) = wegent_protocol::connector::split_tool(name) else {
        return failure("Invalid connector tool name");
    };
    if app_scope.is_some_and(|scope| scope != slug) {
        return failure(format!(
            "Connector tool '{name}' is outside this Skill's app scope"
        ));
    }
    let Some(app) = visible_app_for_user(mysql, user, &slug).await else {
        return failure("Connector app not found");
    };
    if !app.tool_allowlist.is_empty()
        && !app.tool_allowlist.iter().any(|tool| tool == upstream_name)
    {
        return failure("Connector tool is disabled");
    }
    let (headers, attempted_access) = match service::session_headers(mysql, &app, user).await {
        Ok(headers) => headers,
        Err(SessionError::AuthorizationRequired) => {
            return failure(connector_auth_required(&app.slug));
        }
        Err(error) => {
            tracing::warn!(connector = %app.slug, %error, "connector tool session failed");
            return failure(error.to_string());
        }
    };
    if app.transport == "http" {
        return match call_http_tool(&app, user.users_id, upstream_name, &arguments, &headers).await
        {
            HttpToolOutcome::Result(result) => result,
            HttpToolOutcome::Unauthorized(message) => {
                unauthorized(mysql, &app, user.users_id, &message, attempted_access).await
            }
        };
    }
    match crate::apps_installed::admission::run(
        &app,
        user.users_id,
        false,
        mcp::call_tool_for_transport(
            &app.transport,
            &app.mcp_url,
            &headers,
            upstream_name,
            &arguments,
        ),
    )
    .await
    {
        Ok(call) => success(&call),
        Err(mcp::McpError::Busy) => failure("MCP upstream busy, try again later"),
        Err(mcp::McpError::Unauthorized(message)) => {
            unauthorized(mysql, &app, user.users_id, &message, attempted_access).await
        }
        Err(error) => {
            tracing::warn!(connector = %app.slug, %error, "connector tool call failed");
            failure("Connector tool failed")
        }
    }
}

/// Run one configured HTTP operation for a `transport = "http"` app.
async fn call_http_tool(
    app: &ConnectorApp,
    user: i64,
    upstream_name: &str,
    arguments: &Value,
    headers: &[(String, String)],
) -> HttpToolOutcome {
    let definitions = match http_tools::definitions(app) {
        Ok(definitions) => definitions,
        Err(error) => return HttpToolOutcome::Result(failure(error.to_string())),
    };
    let Some(tool) = definitions.iter().find(|tool| tool.name == upstream_name) else {
        return HttpToolOutcome::Result(failure("Connector tool not found"));
    };
    match http_tools::call(app, user, tool, arguments, headers).await {
        Ok(call) => HttpToolOutcome::Result(success(&call)),
        Err(http_tools::HttpToolError::InvalidArguments(message)) => {
            HttpToolOutcome::Result(failure(message))
        }
        Err(http_tools::HttpToolError::Unauthorized(message)) => {
            HttpToolOutcome::Unauthorized(message)
        }
        Err(error) => {
            tracing::warn!(connector = %app.slug, %error, "connector HTTP tool failed");
            HttpToolOutcome::Result(failure(error.to_string()))
        }
    }
}

/// An HTTP 401/403 keeps its credential-scoped recovery semantics; every
/// other result already has the MCP content/error envelope.
enum HttpToolOutcome {
    Result(Value),
    Unauthorized(String),
}

/// The upstream rejected a still-unexpired credential: flip the connection to
/// `expired` so the desktop offers re-authorization, and report the structured
/// hint the agent is instructed to surface.
async fn unauthorized<M: brz_mysql::Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
    message: &str,
    attempted_access: Option<String>,
) -> Value {
    tracing::warn!(connector = %app.slug, %message, "connector rejected its credential");
    if app.auth_type == "none" {
        // Fixed administrator headers have no user OAuth grant to repair.
        return failure("Connector upstream rejected administrator credentials or permissions");
    }
    if let Some(row) = db::find_connector_connection(mysql, &app.slug, user_id)
        .await
        .ok()
        .flatten()
        && let Some(expected_access) = attempted_access
    {
        let _ = refresh::reject_credential_if_current(
            mysql,
            row.kinds_id,
            &expected_access,
            Some(message),
        )
        .await;
    }
    failure(connector_auth_required(&app.slug))
}

/// The structured hint the agent is instructed to surface when a connector
/// needs a fresh user grant (`wegent_apps` proxy contract).
fn connector_auth_required(slug: &str) -> String {
    serde_json::to_string(&json!({
        "error": "connector_auth_required",
        "connectorSlug": slug,
        "message": format!("Connector '{slug}' requires authorization"),
    }))
    .unwrap_or_default()
}

/// `_content_blocks` plus `CallToolResult`: text blocks join into one readable
/// block, JSON-only payloads stay serialized, and the upstream error flag is
/// preserved.
fn success(call: &mcp::ToolCall) -> Value {
    let texts: Vec<&str> = call
        .content
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let text = if texts.is_empty() {
        call.content.to_string()
    } else {
        texts.join("\n")
    };
    let mut result = json!({
        "content": [{"type": "text", "text": text}],
        "isError": call.is_error,
    });
    if let Some(structured) = &call.structured_content {
        result["structuredContent"] = structured.clone();
    }
    result
}

/// The `CallToolResult` the source returns for a failed call.
fn failure(message: impl Into<String>) -> Value {
    json!({
        "content": [{"type": "text", "text": message.into()}],
        "isError": true,
    })
}

#[cfg(test)]
#[path = "connectors_identity_tests.rs"]
mod identity_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn request(method: &str, id: Value, params: Option<Value>) -> RpcRequest {
        RpcRequest {
            id,
            method: method.to_string(),
            params,
        }
    }

    #[test]
    fn initialize_advertises_only_the_tool_capability() {
        let reply = dispatch(&request(
            "initialize",
            json!(0),
            Some(json!({ "protocolVersion": "2025-11-25" })),
        ));
        let value: Value = serde_json::from_str(&reply).unwrap();

        assert_eq!(value["result"]["serverInfo"]["name"], json!(SERVER_NAME));
        assert_eq!(
            value["result"]["capabilities"],
            json!({"experimental": {}, "tools": {"listChanged": false}})
        );
    }

    /// The low-level connector server registers no prompt or resource handler.
    #[test]
    fn prompt_and_resource_listings_are_unknown_methods() {
        for method in ["prompts/list", "resources/list", "resources/templates/list"] {
            let value: Value =
                serde_json::from_str(&dispatch(&request(method, json!(1), None))).unwrap();
            assert_eq!(value["error"]["code"], json!(protocol::METHOD_NOT_FOUND));
        }
    }

    #[test]
    fn ping_succeeds() {
        let value: Value =
            serde_json::from_str(&dispatch(&request("ping", json!(2), None))).unwrap();
        assert_eq!(value["result"], json!({}));
    }

    #[test]
    fn text_blocks_join_into_one_readable_block() {
        let call = mcp::ToolCall {
            content: json!([{"type": "text", "text": "a"}, {"type": "image", "data": "x"}]),
            structured_content: None,
            is_error: false,
        };
        assert_eq!(
            success(&call)["content"],
            json!([{"type": "text", "text": "a"}])
        );
    }

    #[test]
    fn non_text_payloads_stay_serialized() {
        let call = mcp::ToolCall {
            content: json!({"rows": [1, 2]}),
            structured_content: Some(json!({"rows": [1, 2]})),
            is_error: true,
        };
        let result = success(&call);
        assert_eq!(result["isError"], json!(true));
        assert_eq!(result["content"][0]["text"], json!("{\"rows\":[1,2]}"));
        assert_eq!(result["structuredContent"], json!({"rows": [1, 2]}));
    }

    #[test]
    fn failures_report_the_source_message() {
        assert_eq!(
            failure("Connector app not found"),
            json!({
                "content": [{"type": "text", "text": "Connector app not found"}],
                "isError": true,
            })
        );
    }

    pub(super) fn app(slug: &str, loading_mode: &str) -> ConnectorApp {
        let row = crate::apps_installed::db::KindRow {
            kinds_id: 1,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".to_string(),
            kinds_name: slug.to_string(),
            kinds_namespace: "system".to_string(),
            kinds_json: brz_mysql::Json(
                json!({
                    "kind": "ConnectorApp",
                    "spec": {
                        "name": slug,
                        "mcpUrl": "https://mcp.example.invalid/mcp",
                        "enabled": true,
                        "authType": "oauth2",
                        "transport": "streamable-http",
                        "visibility": "all",
                        "description": "d",
                        "allowedRoles": [],
                        "toolAllowlist": [],
                        "toolLoadingMode": loading_mode,
                    }
                })
                .into(),
            ),
            kinds_is_active: true,
            kinds_created_at: chrono::NaiveDateTime::default(),
            kinds_updated_at: chrono::NaiveDateTime::default(),
        };
        service::row_to_app(&row)
    }

    /// The shared surface carries only eager apps; lazy ones wait for their
    /// Skill to open a scoped session.
    #[test]
    fn the_unscoped_surface_lists_static_apps_only() {
        assert!(in_surface(&app("dingtalk", "static"), None));
        assert!(!in_surface(&app("dingtalk", "lazy"), None));
    }

    /// A scoped session addresses its own app even when it loads lazily.
    #[test]
    fn a_scoped_surface_lists_its_app_only() {
        assert!(in_surface(&app("dingtalk", "lazy"), Some("dingtalk")));
        assert!(!in_surface(&app("github", "static"), Some("dingtalk")));
    }

    fn http_app(slug: &str, allowlist: Vec<String>) -> ConnectorApp {
        let row = crate::apps_installed::db::KindRow {
            kinds_id: 7,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".to_string(),
            kinds_name: slug.to_string(),
            kinds_namespace: "system".to_string(),
            kinds_json: brz_mysql::Json(
                json!({
                    "kind": "ConnectorApp",
                    "spec": {
                        "name": slug,
                        "mcpUrl": "https://api.example.invalid/v1",
                        "enabled": true,
                        "authType": "oauth2",
                        "transport": "http",
                        "visibility": "all",
                        "description": "d",
                        "allowedRoles": [],
                        "toolAllowlist": allowlist,
                        "httpTools": [{
                            "name": "lookup",
                            "description": "Lookup a record",
                            "method": "GET",
                            "path": "/records/{id}",
                            "input_schema": {"type": "object", "required": ["id"]},
                        }],
                    }
                })
                .into(),
            ),
            kinds_is_active: true,
            kinds_created_at: chrono::NaiveDateTime::default(),
            kinds_updated_at: chrono::NaiveDateTime::default(),
        };
        service::row_to_app(&row)
    }

    /// A `transport = "http"` app publishes its configured operations instead of
    /// being skipped by the MCP listing.
    #[test]
    fn http_transport_apps_publish_their_configured_tools() {
        let app = http_app("erp", vec![]);
        assert_eq!(app.transport, "http");
        let definitions = http_tools::definitions(&app).expect("valid configuration");
        assert_eq!(definitions.len(), 1);
        let entry = http_tools::listing_entry(&app, &definitions[0]);
        assert_eq!(entry["name"], json!("erp__lookup"));
        assert_eq!(entry["rawToolName"], json!("lookup"));
        assert_eq!(entry["inputSchema"]["required"], json!(["id"]));
    }

    /// The allowlist still bounds the configured surface.
    #[test]
    fn http_transport_tools_respect_the_allowlist() {
        let app = http_app("erp", vec!["other".to_string()]);
        let entries: Vec<_> = http_tools::definitions(&app)
            .expect("valid configuration")
            .iter()
            .filter(|tool| app.tool_allowlist.is_empty() || app.tool_allowlist.contains(&tool.name))
            .map(|tool| http_tools::listing_entry(&app, tool))
            .collect();
        assert!(entries.is_empty());
    }

    /// A rejected credential surfaces the structured re-authorization hint.
    #[test]
    fn rejected_credentials_report_the_auth_required_hint() {
        let value: Value = serde_json::from_str(&connector_auth_required("erp")).unwrap();
        assert_eq!(value["error"], json!("connector_auth_required"));
        assert_eq!(value["connectorSlug"], json!("erp"));
        assert_eq!(
            value["message"],
            json!("Connector 'erp' requires authorization")
        );
    }

    #[tokio::test]
    async fn administrator_credential_rejection_never_requests_user_oauth_or_reads_a_grant() {
        for transport in ["http", "streamable-http", "sse"] {
            for status in [401, 403] {
                let mysql = crate::sql_test_support::KindQueryCapture::default();
                let mut app = app("records", "static");
                app.auth_type = "none".to_string();
                app.transport = transport.to_string();
                let result =
                    unauthorized(&mysql, &app, 7, &format!("Upstream status {status}"), None).await;
                assert_eq!(result["isError"], true);
                let text = result["content"][0]["text"].as_str().unwrap();
                assert!(text.contains("administrator credentials or permissions"));
                assert!(!text.contains("connector_auth_required"));
                assert!(mysql.queries().is_empty(), "No user grant exists to expire");
            }
        }
    }
}
