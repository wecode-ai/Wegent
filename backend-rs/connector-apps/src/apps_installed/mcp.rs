// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Minimal streamable-HTTP MCP client for connector tool discovery.
//!
//! Mirrors the wire behavior of the source `mcp` Python client as used by
//! `ConnectorRuntimeService._mcp_session` + `_list_all_tools`: one JSON-RPC
//! `initialize` request, one `notifications/initialized` notification, then
//! paginated `tools/list` requests until no `nextCursor` is returned. The
//! source client negotiates `protocolVersion` from the `initialize` result
//! and echoes it as the `mcp-protocol-version` header on later requests.
use std::time::Duration;

use brz_http::{Client as HttpClient, Endpoint, Response as HttpResponse};
use serde::Deserialize;
use serde_json::json;
use tokio::time::{Instant, timeout_at};

/// Source `streamablehttp_client(timeout=30)` connect/read window.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// The source MCP client's hardcoded handshake protocol version.
const HANDSHAKE_PROTOCOL_VERSION: &str = "2025-11-25";

/// One upstream MCP tool as returned by `tools/list`.
///
/// `input_schema` and `annotations` are the raw `inputSchema` and
/// `annotations` members. They stay opaque here because only the
/// connector-runtime projection inspects them; the apps-installed projection
/// uses `name`, `title`, and `description` alone.
#[derive(Debug, Clone)]
pub struct UpstreamTool {
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub input_schema: Option<brz_json::OpaqueJson>,
    pub output_schema: Option<brz_json::OpaqueJson>,
    pub annotations: Option<brz_json::OpaqueJson>,
}

/// One JSON-RPC response envelope.
#[derive(Debug, Deserialize)]
pub(super) struct JsonRpcResponse<T> {
    result: Option<T>,
}

/// The `initialize` result payload.
#[derive(Debug, Deserialize)]
pub(super) struct InitializeResult {
    #[serde(default, rename = "protocolVersion")]
    pub(super) protocol_version: Option<String>,
}

/// One `tools/list` result payload.
#[derive(Debug, Deserialize)]
pub(super) struct ToolsListResult {
    #[serde(default)]
    pub(super) tools: Vec<ToolDefinition>,
    #[serde(default, rename = "nextCursor", deserialize_with = "next_cursor")]
    pub(super) next_cursor: Option<String>,
}

// Python stops discovery on a missing, null or empty cursor.
fn next_cursor<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    Ok(Option::<String>::deserialize(de)?.filter(|value| !value.is_empty()))
}

#[derive(Debug, Deserialize)]
pub(super) struct ToolDefinition {
    pub(super) name: String,
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(default)]
    pub(super) description: Option<String>,
    #[serde(default, rename = "inputSchema")]
    pub(super) input_schema: Option<brz_json::OpaqueJson>,
    #[serde(default)]
    #[serde(rename = "outputSchema")]
    pub(super) output_schema: Option<brz_json::OpaqueJson>,
    #[serde(default)]
    pub(super) annotations: Option<brz_json::OpaqueJson>,
}

/// Errors while listing tools from one connector app.
#[derive(Debug, Clone)]
pub enum McpError {
    Busy,
    /// The upstream answered `401`/`403`: the stored grant is no longer
    /// accepted, which is a different outcome from a transport failure.
    Unauthorized(String),
    /// Transport, status, body, or decode failure.
    Transport(String),
}

impl std::fmt::Display for McpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => formatter.write_str("MCP upstream busy, try again later"),
            Self::Unauthorized(message) => {
                write!(formatter, "MCP server rejected the credential: {message}")
            }
            Self::Transport(message) => write!(formatter, "MCP transport failure: {message}"),
        }
    }
}

/// Preserve the failure phase and typed timeout signal without exposing the
/// endpoint or arbitrary method names to logs and credential classification.
pub(super) fn send_error(method: &str, error: brz_http::Error) -> McpError {
    let phase = match method {
        "initialize" | "notifications/initialized" | "tools/list" | "tools/call" | "sse/open" => {
            method
        }
        _ => "JSON-RPC",
    };
    let reason = match (error.is_timeout(), error.is_connect()) {
        (true, true) => "connection timed out",
        (true, false) => "request timed out",
        (false, true) => "ConnectError",
        (false, false) => return McpError::Transport(format!("{phase}: {}", error.without_url())),
    };
    McpError::Transport(format!("{phase}: {reason}"))
}

/// Classify a non-success status: an authorization answer means the stored
/// credential was rejected, every other status is a transport failure.
pub(super) fn status_error(status: u16) -> McpError {
    if status == 401 || status == 403 {
        McpError::Unauthorized(format!("MCP server returned status {status}"))
    } else {
        McpError::Transport(format!("MCP server returned status {status}"))
    }
}

impl ToolDefinition {
    /// Project one `tools/list` entry into the connector view.
    pub(super) fn into_upstream_tool(self) -> UpstreamTool {
        UpstreamTool {
            name: self.name,
            title: self.title,
            description: self.description,
            input_schema: self.input_schema,
            output_schema: self.output_schema,
            annotations: self.annotations,
        }
    }
}

/// The `initialize` request the source's MCP client sends first.
pub(super) fn initialize_body() -> serde_json::Value {
    json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        "params": {
            "protocolVersion": HANDSHAKE_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "mcp", "version": "0.1.0"},
        },
    })
}

/// The `notifications/initialized` message sent after the handshake.
pub(super) fn initialized_notification_body() -> serde_json::Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
    })
}

/// List the tools of `app.transport`'s MCP server, dispatching to the protocol
/// the source's `_mcp_session` selects: `sse_client` for the legacy
/// HTTP+SSE transport and `streamablehttp_client` for everything else.
pub async fn list_tools_for_transport(
    transport: &str,
    url: &str,
    headers: &[(String, String)],
) -> Result<Vec<UpstreamTool>, McpError> {
    if transport == "sse" {
        return super::mcp_sse::list_tools_with_headers(url, headers).await;
    }
    list_tools_with_headers(url, headers).await
}

pub(super) fn shared_client() -> Result<HttpClient, McpError> {
    static CLIENT: std::sync::OnceLock<HttpClient> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = HttpClient::builder()
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(16)
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| McpError::Transport(error.to_string()))?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

/// One open streamable-HTTP MCP session, from `initialize` through the last
/// request the caller needs.
///
/// Reuse transport connections only. Each handshake owns its headers and session id.
/// The source `ConnectorRuntimeService._server_config` builds the session
/// headers (decrypted provider headers plus the caller's user context) once
/// per app and passes them to every request of the MCP client session.
pub struct StreamableSession {
    endpoint: Endpoint,
    headers: Vec<(String, String)>,
    protocol_version: Option<String>,
    /// `Mcp-Session-Id` from `initialize`; stateful servers reject every later
    /// request that omits it.
    session_id: Option<String>,
    /// Whether the deferred `notifications/initialized` has been sent.
    initialized: bool,
    next_id: i64,
}

impl StreamableSession {
    /// Run the `initialize` handshake.
    ///
    /// `notifications/initialized` is deferred to [`Self::send_initialized`].
    /// The source client writes it through the transport's background writer,
    /// so `initialize()` returns as soon as the message is queued and the
    /// caller's next synchronous database read runs before the POST leaves the
    /// process. Sending it here would block the caller ahead of its own reads
    /// and split the recorded `initialize` / read / `initialized` order.
    pub async fn open(url: &str, headers: &[(String, String)]) -> Result<Self, McpError> {
        let client = if crate::oauth::personal::PUBLIC
            .try_with(|v| *v)
            .unwrap_or(false)
        {
            crate::oauth::personal::client(url)
                .await
                .map_err(|_| McpError::Transport("Invalid public MCP endpoint".into()))?
        } else {
            shared_client()?
        };
        let endpoint: Endpoint = client
            .endpoint(url)
            .map_err(|error| McpError::Transport(error.to_string()))?;

        let initialize_request = session_request(&endpoint, &initialize_body(), headers, None)?;
        let (initialize_result, session_id): (InitializeResult, Option<String>) = decode_payload(
            initialize_request
                .send()
                .await
                .map_err(|error| send_error("initialize", error))?,
            Some(&json!(0)),
        )
        .await?;
        let protocol_version = initialize_result.protocol_version;

        Ok(Self {
            endpoint,
            headers: headers.to_vec(),
            protocol_version,
            session_id,
            initialized: false,
            next_id: 1,
        })
    }

    /// Send the deferred `notifications/initialized` once, before the first
    /// request that follows it. Idempotent.
    async fn send_initialized(&mut self) -> Result<(), McpError> {
        if self.initialized {
            return Ok(());
        }
        let mut notification_request = session_request(
            &self.endpoint,
            &initialized_notification_body(),
            &self.headers,
            self.session_id.as_deref(),
        )?;
        if let Some(version) = self.protocol_version.as_deref() {
            notification_request = notification_request.header("mcp-protocol-version", version);
        }
        let notification_response = notification_request
            .send()
            .await
            .map_err(|error| send_error("notifications/initialized", error))?;
        super::admission::observe(&notification_response);
        let notification_status = notification_response.status();
        // A 202 with an empty body completes the notification; the body is
        // consumed to EOF for the HTTP profile contract.
        let _ = notification_response.bytes().await;
        if !notification_status.is_success() {
            return Err(status_error(notification_status.as_u16()));
        }
        self.initialized = true;
        Ok(())
    }

    /// Send one request and return its raw `result` payload.
    pub async fn request(
        &mut self,
        method: &str,
        params: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, McpError> {
        self.send_initialized().await?;
        let id = self.next_id;
        self.next_id += 1;
        let mut body = json!({"jsonrpc": "2.0", "id": id, "method": method});
        if let Some(params) = params {
            body["params"] = params;
        }
        let mut request = session_request(
            &self.endpoint,
            &body,
            &self.headers,
            self.session_id.as_deref(),
        )?;
        if let Some(version) = self.protocol_version.as_deref() {
            request = request.header("mcp-protocol-version", version);
        }
        let (result, _) = decode_payload(
            request
                .send()
                .await
                .map_err(|error| send_error(method, error))?,
            Some(&json!(id)),
        )
        .await?;
        Ok(result)
    }
}

/// One `tools/call` result (`CallToolResult`).
#[derive(Debug, Clone)]
pub struct ToolCall {
    /// `result.content`: the raw MCP content blocks.
    pub content: serde_json::Value,
    /// `result.structuredContent`, only when the upstream returned an object.
    pub structured_content: Option<serde_json::Value>,
    /// `result.isError`.
    pub is_error: bool,
}

impl ToolCall {
    /// Read one `tools/call` result payload.
    pub fn from_result(result: &serde_json::Value) -> Self {
        Self {
            content: result.get("content").cloned().unwrap_or_else(|| json!([])),
            structured_content: result
                .get("structuredContent")
                .filter(|value| value.is_object())
                .cloned(),
            is_error: result
                .get("isError")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
        }
    }
}

/// Call one tool on the app's MCP server and return its result payload.
pub async fn call_tool_for_transport(
    transport: &str,
    url: &str,
    headers: &[(String, String)],
    name: &str,
    arguments: &serde_json::Value,
) -> Result<ToolCall, McpError> {
    if transport == "sse" {
        return super::mcp_sse::call_tool_with_headers(url, headers, name, arguments).await;
    }
    let mut session = StreamableSession::open(url, headers).await?;
    let result = session
        .request(
            "tools/call",
            Some(json!({"name": name, "arguments": arguments})),
        )
        .await?;
    Ok(ToolCall::from_result(&result))
}

/// One open MCP session over whichever transport `_mcp_session` selects for the
/// app. The connector-runtime tool call keeps a single session open so the
/// `initialize` / `notifications/initialized` / `tools/list` / `tools/call`
/// id progression matches the source client.
pub(crate) enum McpSession {
    Streamable(StreamableSession),
    Sse(super::mcp_sse::SseSession),
}

impl McpSession {
    /// Open the transport the app configures (`sse` or streamable HTTP) and run
    /// its handshake, exactly like `ConnectorRuntimeService._mcp_session`.
    pub(crate) async fn open(
        transport: &str,
        url: &str,
        headers: &[(String, String)],
    ) -> Result<Self, McpError> {
        if transport == "sse" {
            Ok(Self::Sse(
                super::mcp_sse::SseSession::open(url, headers).await?,
            ))
        } else {
            Ok(Self::Streamable(
                StreamableSession::open(url, headers).await?,
            ))
        }
    }

    /// Send one JSON-RPC request on the open session.
    pub(crate) async fn request(
        &mut self,
        method: &str,
        params: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, McpError> {
        match self {
            Self::Streamable(session) => session.request(method, params).await,
            Self::Sse(session) => session.request(method, params).await,
        }
    }
}

/// `_list_all_tools`: every page of `tools/list` on an open session.
pub(crate) async fn list_tools_session(
    session: &mut McpSession,
) -> Result<Vec<UpstreamTool>, McpError> {
    let mut tools: Vec<UpstreamTool> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen_cursors: Vec<String> = Vec::new();
    loop {
        let params = cursor.as_deref().map(|cursor| json!({ "cursor": cursor }));
        let result: ToolsListResult =
            serde_json::from_value(session.request("tools/list", params).await?)
                .map_err(|error| McpError::Transport(error.to_string()))?;
        for tool in result.tools {
            tools.push(tool.into_upstream_tool());
        }
        cursor = result.next_cursor;
        match cursor.as_deref() {
            None => return Ok(tools),
            Some(next) => {
                if seen_cursors.iter().any(|seen| seen == next) {
                    return Err(McpError::Transport(
                        "MCP tools/list returned a repeated cursor".into(),
                    ));
                }
                seen_cursors.push(next.to_string());
            }
        }
    }
}

/// `_find_tool`: the first tool of the full `tools/list` surface with this
/// upstream name.
pub(crate) async fn find_tool(
    session: &mut McpSession,
    name: &str,
) -> Result<Option<UpstreamTool>, McpError> {
    Ok(list_tools_session(session)
        .await?
        .into_iter()
        .find(|tool| tool.name == name))
}

/// List every tool from the streamable-HTTP MCP server at `url`, sending
/// `headers` on every JSON-RPC request of the session.
pub async fn list_tools_with_headers(
    url: &str,
    headers: &[(String, String)],
) -> Result<Vec<UpstreamTool>, McpError> {
    let mut session = StreamableSession::open(url, headers).await?;
    let mut tools: Vec<UpstreamTool> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen_cursors: Vec<String> = Vec::new();
    loop {
        let params = cursor.as_deref().map(|cursor| json!({ "cursor": cursor }));
        let result: ToolsListResult =
            serde_json::from_value(session.request("tools/list", params).await?)
                .map_err(|error| McpError::Transport(error.to_string()))?;
        for tool in result.tools {
            tools.push(tool.into_upstream_tool());
        }
        cursor = result.next_cursor;
        match cursor.as_deref() {
            None => return Ok(tools),
            Some(next) => {
                if seen_cursors.iter().any(|seen| seen == next) {
                    return Err(McpError::Transport(
                        "MCP tools/list returned a repeated cursor".into(),
                    ));
                }
                seen_cursors.push(next.to_string());
            }
        }
    }
}

/// Build one JSON-RPC POST request of an MCP session: the source's `httpx`
/// client sends `application/json` with the streamable-HTTP accept pair, its
/// default user agent, plus the session headers supplied by `_server_config`.
fn session_request(
    endpoint: &Endpoint,
    body: &impl serde::Serialize,
    headers: &[(String, String)],
    session_id: Option<&str>,
) -> Result<brz_http::RequestBuilder, McpError> {
    let mut request = endpoint
        .client()
        .with_context(&brz_ctx::Context::current())
        .post(endpoint.url().clone())
        .map_err(|error| McpError::Transport(error.to_string()))?
        .header("accept", "application/json, text/event-stream")
        .header("user-agent", super::SOURCE_USER_AGENT)
        .json(body);
    if let Some(session_id) = session_id {
        request = request.header("mcp-session-id", session_id);
    }
    for (name, value) in headers {
        request = request.header(name, value);
    }
    Ok(request)
}

/// Read one JSON-RPC response and decode its `result`, returning the
/// `Mcp-Session-Id` the server assigned, if any.
///
/// The request declares `Accept: application/json, text/event-stream`, so the
/// server may answer either way. An event stream is consumed incrementally and
/// stops at the reply for `expected_id`; buffering it to EOF would hang on a
/// connection the server keeps open.
async fn decode_payload<T>(
    mut response: HttpResponse,
    expected_id: Option<&serde_json::Value>,
) -> Result<(T, Option<String>), McpError>
where
    T: for<'de> Deserialize<'de>,
{
    super::admission::observe(&response);
    let status = response.status();
    let session_id = response
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if !status.is_success() {
        return Err(status_error(status.as_u16()));
    }
    let is_event_stream = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/event-stream"));
    let result = if is_event_stream {
        timeout_at(
            Instant::now() + REQUEST_TIMEOUT,
            decode_sse_stream(&mut response, expected_id),
        )
        .await
        .map_err(|_| McpError::Transport("MCP event stream timed out".to_string()))??
    } else {
        let body = response
            .bytes()
            .await
            .map_err(|error| McpError::Transport(error.to_string()))?;
        decode_body(&body)?
    };
    Ok((result, session_id))
}

/// Read the reply for `expected_id` from an incremental event stream.
async fn decode_sse_stream<T>(
    response: &mut HttpResponse,
    expected_id: Option<&serde_json::Value>,
) -> Result<T, McpError>
where
    T: for<'de> Deserialize<'de>,
{
    let mut buffer = super::mcp_sse::SseBuffer::default();
    loop {
        while let Some(event) = buffer.next_event()? {
            if event.event != "message" {
                continue;
            }
            let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.data.trim()) else {
                continue;
            };
            if expected_id.is_some_and(|expected| payload.get("id") != Some(expected)) {
                continue;
            }
            if let Some(error) = payload.get("error").filter(|error| !error.is_null()) {
                return Err(McpError::Transport(format!(
                    "MCP response carries an error: {error}"
                )));
            }
            return decode_body(payload.to_string().as_bytes());
        }
        match response
            .chunk()
            .await
            .map_err(|error| McpError::Transport(error.to_string()))?
        {
            Some(chunk) => buffer.push(&chunk),
            None => {
                return Err(McpError::Transport(
                    "MCP event stream ended before the JSON-RPC reply".to_string(),
                ));
            }
        }
    }
}

/// Decode one buffered JSON-RPC response body into its `result` payload.
pub(super) fn decode_body<T>(body: &[u8]) -> Result<T, McpError>
where
    T: for<'de> Deserialize<'de>,
{
    if body.is_empty() {
        return Err(McpError::Transport(
            "MCP response body is empty".to_string(),
        ));
    }
    let payload: JsonRpcResponse<T> =
        serde_json::from_slice(body).map_err(|error| McpError::Transport(error.to_string()))?;
    let result = payload
        .result
        .ok_or_else(|| McpError::Transport("MCP response carries no result".to_string()))?;
    Ok(result)
}

#[cfg(test)]
pub(super) use tests::spawn_sse_server;

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
