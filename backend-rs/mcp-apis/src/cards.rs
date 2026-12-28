// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET`/`POST /api/mcp/cards/sse` — the public CardBlock MCP server's
//! stateless streamable-HTTP transport (`app/mcp_server/server.py`,
//! `_CARDS_MCP_SPEC` and `app/mcp_server/tools/cards.py`).
//!
//! The mounted Starlette app serves the MCP streamable-HTTP transport at
//! `/sse` with `stateless_http=True` and `json_response=True`. `GET` opens the
//! server-to-client SSE stream: a `200` event stream that only carries
//! keep-alive comments because the source has no server-initiated messages.
//! `POST` migrates the initialization handshake, the empty prompt/resource
//! listings, and the `create_async_video_card` tool listing.
//!
//! The `create_async_video_card` tool body (durable CardBlock creation plus
//! external workflow polling) is not migrated yet, so `tools/call` answers with
//! the protocol's `Unknown tool` error instead of inventing a result.

use brz_http_server::{Response, StatusCode};
use serde_json::json;

use super::protocol::{self, InboundMessage, RpcRequest};
use super::tools::{Literal, Param, ParamKind, Tool};
use super::transport;

/// `_CARDS_MCP_SPEC.service_name` and the FastMCP server name.
const SERVER_NAME: &str = "wegent-cards-mcp";

/// `VIDEO_DIRECTOR_CARD_TYPE`, the `card_type` parameter default.
const VIDEO_DIRECTOR_CARD_TYPE: &str = "video_director_generation";

/// `create_async_video_card`'s `@mcp_tool` parameter definitions.
static CREATE_ASYNC_VIDEO_CARD_PARAMS: &[Param] = &[
    Param {
        name: "task_url",
        kind: ParamKind::Str,
        description: "HTTP(S) task status URL returned by the external workflow",
        required: true,
        default: None,
    },
    Param {
        name: "preview_title",
        kind: ParamKind::Str,
        description: "Title shown while the workflow is running",
        required: false,
        default: Some(Literal::Str("")),
    },
    Param {
        name: "progress_text",
        kind: ParamKind::Str,
        description: "Progress text shown while the workflow is running",
        required: false,
        default: Some(Literal::Str("")),
    },
    Param {
        name: "card_type",
        kind: ParamKind::Str,
        description: "Card Registry identifier",
        required: false,
        default: Some(Literal::Str(VIDEO_DIRECTOR_CARD_TYPE)),
    },
];

/// `cards_mcp_server`'s registered tools (the `cards` server of
/// `register_tools_to_server`).
pub(crate) static CARDS_TOOLS: &[Tool] = &[Tool {
    name: "create_async_video_card",
    description: "Create a pending CardBlock for an external video workflow and poll the returned task URL until completion.",
    params: CREATE_ASYNC_VIDEO_CARD_PARAMS,
    defs: &[],
    generated_docstring: true,
}];

/// The decorator registry preserves import order. Deployment tools load
/// before the built-in cards module.
#[derive(Clone)]
pub struct CardTools(std::sync::Arc<serde_json::Value>);

impl CardTools {
    pub fn with_extensions(extensions: &[Tool]) -> Self {
        let tools = extensions.iter().chain(CARDS_TOOLS).map(Tool::listing);
        Self(std::sync::Arc::new(
            json!({ "tools": tools.collect::<Vec<_>>() }),
        ))
    }

    pub fn listing(&self) -> &serde_json::Value {
        &self.0
    }
}

impl Default for CardTools {
    fn default() -> Self {
        Self::with_extensions(&[])
    }
}

#[brz_http_server::get("/mcp/cards/sse", access = public)]
async fn internal_cards_sse_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
) -> Response {
    cards_sse_get(accept, protocol_version, origin).await
}

#[brz_http_server::post("/mcp/cards/sse", access = public)]
async fn internal_cards_sse_post(
    #[inject(card_tools)] card_tools: &crate::CardTools,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    cards_sse_post(
        card_tools,
        accept,
        content_type,
        protocol_version,
        origin,
        body,
    )
    .await
}

/// `GET /api/mcp/cards/sse`: open the server-to-client SSE stream.
#[brz_http_server::get("/api/mcp/cards/sse", access = public)]
async fn cards_sse_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
) -> Response {
    let response = if !transport::accepts_sse(accept) {
        transport::json_response(
            StatusCode::NOT_ACCEPTABLE,
            protocol::server_error_body(
                protocol::INVALID_REQUEST,
                "Not Acceptable: Client must accept text/event-stream",
            ),
        )
    } else if !protocol::protocol_version_supported(protocol_version) {
        transport::unsupported_protocol_version(protocol_version)
    } else {
        transport::sse_stream_response()
    };
    transport::source_cors(response, origin)
}

/// `POST /api/mcp/cards/sse`: exchange one JSON-RPC message.
#[brz_http_server::post("/api/mcp/cards/sse", access = public)]
async fn cards_sse_post(
    #[inject(card_tools)] card_tools: &crate::CardTools,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    let response = match transport::prepare_message(accept, content_type, protocol_version, body) {
        Ok(InboundMessage::Request(request)) => {
            transport::json_response(StatusCode::OK, dispatch(card_tools, &request))
        }
        // Notifications and client responses are acknowledged with `202` and
        // have no persistent effect in stateless mode.
        Ok(InboundMessage::NoReply) => transport::empty_json_response(StatusCode::ACCEPTED),
        Err(response) => response,
    };
    transport::source_cors(response, origin)
}

/// Builds the JSON-RPC reply for one request.
fn dispatch(cards: &CardTools, request: &RpcRequest) -> String {
    match request.method.as_str() {
        "initialize" => protocol::success_body(
            &request.id,
            &transport::initialize_result(SERVER_NAME, request.params.as_ref()),
        ),
        "ping" => protocol::success_body(&request.id, &json!({})),
        "prompts/list" => protocol::success_body(&request.id, &json!({ "prompts": [] })),
        "resources/list" => protocol::success_body(&request.id, &json!({ "resources": [] })),
        "resources/templates/list" => {
            protocol::success_body(&request.id, &json!({ "resourceTemplates": [] }))
        }
        "tools/list" => protocol::success_body(&request.id, cards.listing()),
        "tools/call" => protocol::error_body(
            &request.id,
            protocol::INVALID_PARAMS,
            &transport::unknown_tool_message(request.params.as_ref()),
        ),
        _ => protocol::error_body(&request.id, protocol::METHOD_NOT_FOUND, "Method not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn request(method: &str, id: Value, params: Option<Value>) -> RpcRequest {
        RpcRequest {
            id,
            method: method.to_string(),
            params,
        }
    }

    fn body_bytes(response: &Response) -> &[u8] {
        match response.body() {
            brz_http_server::ResponseBody::Empty => &[],
            brz_http_server::ResponseBody::Owned(bytes) => bytes,
            other => panic!("unexpected response body: {other:?}"),
        }
    }

    #[test]
    fn initialize_reports_the_recorded_cards_identity() {
        // Recorded `POST /api/mcp/cards/sse` initialize body (275 bytes).
        let value: Value = serde_json::from_str(&dispatch(
            &CardTools::default(),
            &request(
                "initialize",
                json!(0),
                Some(json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {
                        "roots": { "listChanged": true },
                        "elicitation": { "form": {}, "url": {} }
                    },
                    "clientInfo": {
                        "name": "claude-code",
                        "title": "Claude Code",
                        "version": "2.1.308",
                        "description": "Anthropic's agentic coding tool",
                        "websiteUrl": "https://claude.com/claude-code"
                    }
                })),
            ),
        ))
        .unwrap();
        assert_eq!(
            value,
            json!({
                "jsonrpc": "2.0",
                "id": 0,
                "result": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {
                        "experimental": {},
                        "prompts": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false },
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": { "name": "wegent-cards-mcp", "version": "1.27.2" }
                }
            })
        );
    }

    #[test]
    fn tools_list_publishes_the_card_block_surface() {
        let value: Value = serde_json::from_str(&dispatch(
            &CardTools::default(),
            &request("tools/list", json!(1), None),
        ))
        .unwrap();
        let tools = value["result"]["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "create_async_video_card");
        assert_eq!(
            tools[0]["inputSchema"]["required"],
            json!(["task_url"]),
            "only task_url has no default"
        );
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["card_type"]["default"],
            json!(VIDEO_DIRECTOR_CARD_TYPE)
        );
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["preview_title"]["default"],
            json!("")
        );
        assert_eq!(
            tools[0]["inputSchema"]["title"],
            "create_async_video_cardArguments"
        );
    }

    #[tokio::test]
    async fn get_requires_the_event_stream_accept_header() {
        let rejected = cards_sse_get(Some("application/json"), Some("2025-11-25"), None).await;
        assert_eq!(rejected.status(), StatusCode::NOT_ACCEPTABLE);
        assert_eq!(
            serde_json::from_slice::<Value>(body_bytes(&rejected)).unwrap()["error"]["code"],
            json!(-32600)
        );

        let opened = cards_sse_get(Some("text/event-stream"), Some("2025-11-25"), None).await;
        assert_eq!(opened.status(), StatusCode::OK);
        assert!(matches!(
            opened.body(),
            brz_http_server::ResponseBody::Stream(_)
        ));
    }

    #[tokio::test]
    async fn headerless_requests_do_not_vary_by_origin() {
        let headerless = cards_sse_get(Some("text/event-stream"), Some("2025-11-25"), None).await;
        assert_eq!(
            headerless.cors_policy(),
            brz_http_server::ResponseCors::Skip
        );

        let cross_origin = cards_sse_get(
            Some("text/event-stream"),
            Some("2025-11-25"),
            Some("https://a.example"),
        )
        .await;
        assert_eq!(
            cross_origin.cors_policy(),
            brz_http_server::ResponseCors::Apply
        );
    }

    #[test]
    fn registers_both_cards_transport_methods() {
        const PATH: &str = "/api/mcp/cards/sse";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;

        let mut registered = 0u16;
        for entry in
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
        {
            for route in (entry.0.routes)() {
                if route.path == PATH {
                    registered |= route.methods;
                }
            }
        }
        assert_eq!(registered & GET, GET, "GET {PATH} must be registered");
        assert_eq!(registered & POST, POST, "POST {PATH} must be registered");
    }
}
