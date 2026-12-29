// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/mcp/media-understanding/sse` — the media-understanding MCP
//! server's stateless streamable-HTTP transport
//! (`app/mcp_server/server.py`, `_MEDIA_UNDERSTANDING_MCP_SPEC` and
//! `app/mcp_server/tools/media_understanding.py`).
//!
//! The mounted Starlette app serves the MCP streamable-HTTP transport at
//! `/sse` with `stateless_http=True` and `json_response=True`. This batch
//! migrates the recorded surface: the initialization handshake, the prompt and
//! resource listings (empty for this server), the `understand_media` tool
//! listing, and `202 Accepted` for notifications. The `understand_media` tool
//! body (the multimodal model call and its attachment/URL preparation) is not
//! migrated yet, so `tools/call` answers with the protocol's `Unknown tool`
//! error instead of inventing a result.

use brz_http_server::{Response, StatusCode};
use serde_json::json;
use wegent_mcp_transport::security::{self, McpHeader};

use super::media_understanding_tool::{self, CallReply};
use super::protocol::{self, InboundMessage, RpcRequest};
use super::tools::{self, Literal, Param, ParamKind, Tool};
use super::transport;

/// `_MEDIA_UNDERSTANDING_MCP_SPEC.service_name` and the FastMCP server name.
const SERVER_NAME: &str = "wegent-media-understanding-mcp";

static UNDERSTAND_MEDIA_PARAMS: &[Param] = &[
    Param {
        name: "context_id",
        kind: ParamKind::Int,
        description: "Alias of attachment_id. It is the metadata header ID parsed as SubtaskContext.id, not fid.",
        required: false,
        default: None,
    },
    Param {
        name: "attachment_id",
        kind: ParamKind::Int,
        description: "Preferred for image or video attachments. Use the ID shown in the attachment metadata header; do not pass fid.",
        required: false,
        default: None,
    },
    Param {
        name: "media_url",
        kind: ParamKind::Str,
        description: "HTTP(S) image or video URL when no attachment context is available.",
        required: false,
        default: None,
    },
    Param {
        name: "media_type",
        kind: ParamKind::Str,
        description: "Media type. Supported values are 'image' and 'video'.",
        required: false,
        default: Some(Literal::Str("video")),
    },
    Param {
        name: "question",
        kind: ParamKind::Str,
        description: "The user's original question about the media.",
        required: false,
        default: None,
    },
    Param {
        name: "instruction",
        kind: ParamKind::Str,
        description: "Optional analysis instruction for the media understanding model.",
        required: false,
        default: None,
    },
    Param {
        name: "context",
        kind: ParamKind::Object,
        description: "Optional background context such as title, description, transcript, metadata, and related texts.",
        required: false,
        default: None,
    },
];

/// `media_understanding_mcp_server`'s registered tools
/// (`app/mcp_server/tools/media_understanding.py`).
pub(crate) static MEDIA_TOOLS: &[Tool] = &[Tool {
    name: "understand_media",
    description: "Understand image or video media using a fixed multimodal model.",
    params: UNDERSTAND_MEDIA_PARAMS,
    defs: &[],
    generated_docstring: true,
}];

#[brz_http_server::get("/mcp/media-understanding/sse", access = public)]
async fn internal_media_understanding_sse_get(
    #[inject(auth_config)] auth_config: &crate::config::AuthConfig,
    #[header("authorization")] authorization: Option<McpHeader<'_>>,
    #[header("host")] host: Option<McpHeader<'_>>,
    #[header("accept")] accept: Option<McpHeader<'_>>,
    #[header("mcp-protocol-version")] protocol_version: Option<McpHeader<'_>>,
    #[header("last-event-id")] last_event_id: Option<McpHeader<'_>>,
    #[header("origin")] origin: Option<McpHeader<'_>>,
) -> Response {
    media_understanding_sse_get(
        auth_config,
        authorization,
        host,
        accept,
        protocol_version,
        last_event_id,
        origin,
    )
    .await
}

#[brz_http_server::post("/mcp/media-understanding/sse", access = public)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn internal_media_understanding_sse_post(
    #[inject(mysql)] mysql: &brz_mysql::MysqlService,
    #[inject(auth_config)] auth_config: &crate::config::AuthConfig,
    #[inject(task_store)] task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    #[inject(external_playback)] external_playback: &std::sync::Arc<
        dyn crate::ExternalPlaybackResolver,
    >,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    media_understanding_sse_post(
        mysql,
        auth_config,
        task_store,
        external_playback,
        accept,
        content_type,
        protocol_version,
        authorization,
        origin,
        body,
    )
    .await
}

/// Open the server-to-client stream for the stateless MCP transport.
#[brz_http_server::get("/api/mcp/media-understanding/sse", access = public)]
async fn media_understanding_sse_get(
    #[inject(auth_config)] auth_config: &crate::config::AuthConfig,
    #[header("authorization")] authorization: Option<McpHeader<'_>>,
    #[header("host")] host: Option<McpHeader<'_>>,
    #[header("accept")] accept: Option<McpHeader<'_>>,
    #[header("mcp-protocol-version")] protocol_version: Option<McpHeader<'_>>,
    #[header("last-event-id")] last_event_id: Option<McpHeader<'_>>,
    #[header("origin")] origin: Option<McpHeader<'_>>,
) -> Response {
    security::open_stream(
        auth_config,
        authorization.as_deref(),
        host.as_deref(),
        accept.as_deref(),
        protocol_version.as_deref(),
        last_event_id.as_deref(),
        origin.as_deref(),
    )
}

/// `POST /api/mcp/media-understanding/sse`: exchange one JSON-RPC message.
#[brz_http_server::post("/api/mcp/media-understanding/sse", access = public)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn media_understanding_sse_post(
    #[inject(mysql)] mysql: &brz_mysql::MysqlService,
    #[inject(auth_config)] auth_config: &crate::config::AuthConfig,
    #[inject(task_store)] task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    #[inject(external_playback)] external_playback: &std::sync::Arc<
        dyn crate::ExternalPlaybackResolver,
    >,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    match transport::prepare_message(accept, content_type, protocol_version, body) {
        // `tools/call` runs the tool body, which reads MySQL and calls the
        // fixed multimodal model; await it before framing the reply.
        Ok(InboundMessage::Request(request)) if request.method == "tools/call" => {
            let reply = media_understanding_tool::call(
                mysql,
                auth_config,
                task_store,
                external_playback,
                authorization,
                request.params.as_ref(),
            )
            .await;
            let response = match reply {
                CallReply::Error { code, message } => transport::json_response(
                    StatusCode::OK,
                    protocol::error_body(&request.id, code, &message),
                ),
                CallReply::Result(result) => transport::json_response(
                    StatusCode::OK,
                    protocol::success_body(&request.id, &result),
                ),
            };
            transport::source_cors(response, origin)
        }
        message => frame_message(message, origin),
    }
}

/// Frame a non-`tools/call` message and apply the source's CORS boundary.
fn frame_message(message: Result<InboundMessage, Response>, origin: Option<&str>) -> Response {
    let response = match message {
        Ok(InboundMessage::Request(request)) => {
            transport::json_response(StatusCode::OK, dispatch(&request))
        }
        // Notifications and client responses are acknowledged with `202` and
        // have no persistent effect in stateless mode.
        Ok(InboundMessage::NoReply) => transport::empty_json_response(StatusCode::ACCEPTED),
        Err(response) => response,
    };
    transport::source_cors(response, origin)
}

/// Builds the JSON-RPC reply for one request (`tools/call` is dispatched
/// asynchronously in the POST handler).
fn dispatch(request: &RpcRequest) -> String {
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
        "tools/list" => protocol::success_body(&request.id, &tools::tool_listing(MEDIA_TOOLS)),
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

    #[test]
    fn tools_list_publishes_the_recorded_media_surface() {
        let value: Value =
            serde_json::from_str(&dispatch(&request("tools/list", json!(1), None))).unwrap();
        let tools = value["result"]["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "understand_media");
        assert_eq!(
            tools[0]["description"],
            MEDIA_TOOLS[0].docstring(),
            "the generated docstring is the listing description"
        );
        let media_type = &tools[0]["inputSchema"]["properties"]["media_type"];
        assert_eq!(media_type["default"], json!("video"));
        assert_eq!(media_type["title"], json!("Media Type"));
        let context = &tools[0]["inputSchema"]["properties"]["context"];
        assert_eq!(
            context["anyOf"],
            json!([{ "additionalProperties": true, "type": "object" }, { "type": "null" }])
        );
        assert_eq!(context["default"], Value::Null);
        assert_eq!(
            tools[0]["inputSchema"]["title"],
            "understand_mediaArguments"
        );
    }

    #[test]
    fn initialize_result_matches_the_recorded_handshake() {
        let params = json!({ "protocolVersion": "2025-11-25" });
        let result = transport::initialize_result(SERVER_NAME, Some(&params));
        assert_eq!(result["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(result["serverInfo"]["version"], "1.27.2");
        assert_eq!(result["protocolVersion"], "2025-11-25");
    }

    #[test]
    fn registers_both_media_transport_methods() {
        const PATH: &str = "/api/mcp/media-understanding/sse";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;

        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(|route| route.path == PATH)
                .fold(0, |methods, route| methods | route.methods);
        assert_eq!(registered & (GET | POST), GET | POST);
    }

    #[tokio::test]
    async fn get_opens_a_stateless_event_stream() {
        let security = security::McpSecurity::default();
        let get = |accept, cursor| {
            security::stream_response(&security, None, Some(accept), None, cursor, None)
        };
        let rejected = get("application/json", None);
        assert_eq!(rejected.status(), StatusCode::NOT_ACCEPTABLE);
        assert_eq!(
            get("text/event-stream", Some("resume")).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        let opened = get("text/event-stream", None);
        assert_eq!(opened.status(), StatusCode::OK);
        assert!(matches!(
            opened.body(),
            brz_http_server::ResponseBody::Stream(_)
        ));
    }

    #[tokio::test]
    async fn post_initialize_returns_the_handshake() {
        let body = br#"{"method":"initialize","params":{"protocolVersion":"2025-11-25"},"jsonrpc":"2.0","id":0}"#;
        let response = frame_message(
            transport::prepare_message(
                Some("application/json, text/event-stream"),
                Some("application/json"),
                None,
                body,
            ),
            None,
        );
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn post_notification_is_accepted_without_a_reply() {
        let body = br#"{"method":"notifications/initialized","jsonrpc":"2.0"}"#;
        let response = frame_message(
            transport::prepare_message(
                Some("application/json, text/event-stream"),
                Some("application/json"),
                Some("2025-11-25"),
                body,
            ),
            None,
        );
        assert_eq!(response.status(), StatusCode::ACCEPTED);
    }

    #[tokio::test]
    async fn headerless_requests_do_not_vary_by_origin() {
        let body = br#"{"method":"initialize","params":{"protocolVersion":"2025-11-25"},"jsonrpc":"2.0","id":0}"#;
        let headerless = frame_message(
            transport::prepare_message(
                Some("application/json, text/event-stream"),
                Some("application/json"),
                None,
                body,
            ),
            None,
        );
        assert_eq!(
            headerless.cors_policy(),
            brz_http_server::ResponseCors::Skip
        );
        let cross_origin = frame_message(
            transport::prepare_message(
                Some("application/json, text/event-stream"),
                Some("application/json"),
                None,
                body,
            ),
            Some("https://a.example"),
        );
        assert_eq!(
            cross_origin.cors_policy(),
            brz_http_server::ResponseCors::Apply
        );
    }
}
