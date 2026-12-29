// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET`/`POST /api/mcp/image/sse` — the image-generation MCP server's
//! stateless streamable-HTTP transport (`app/mcp_server/server.py`,
//! `_IMAGE_MCP_SPEC` and `app/mcp_server/tools/image_generation.py`).
//!
//! The streamable HTTP transport uses stateless JSON replies. A tool failure
//! is a text result inside a successful JSON-RPC exchange.
pub(super) mod context;
mod generate;
mod references;
mod result;
pub use generate::client;

use brz_http_server::{Response, StatusCode};
use serde_json::json;
use wegent_execution_request::RequestServices;
use wegent_mcp_transport::security::{self, McpHeader};

use super::protocol::{self, InboundMessage, RpcRequest};
use super::tools::{self, Literal, Param, ParamKind, Tool};
use super::transport;

/// `_IMAGE_MCP_SPEC.service_name` and the FastMCP server name.
const SERVER_NAME: &str = "wegent-image-mcp";

/// `generate_image`'s `@mcp_tool` parameter definitions.
static GENERATE_IMAGE_PARAMS: &[Param] = &[
    Param {
        name: "prompt",
        kind: ParamKind::Str,
        description: "Image generation prompt",
        required: true,
        default: None,
    },
    Param {
        name: "size",
        kind: ParamKind::Str,
        description: "Optional exact output size, for example 1024x1024",
        required: false,
        default: None,
    },
    Param {
        name: "max_images",
        kind: ParamKind::Int,
        description: "Number of images to generate, from 1 to 15",
        required: false,
        default: Some(Literal::Int(1)),
    },
    Param {
        name: "reference_images",
        kind: ParamKind::ListOfStr,
        description: "Optional image attachment IDs, public HTTP/HTTPS URLs, or base64 data URLs. For uploaded or previously generated images, use attachment IDs, not Wegent attachment download URLs.",
        required: false,
        default: None,
    },
];

/// `image_mcp_server`'s registered tools (the `image` server of
/// `register_tools_to_server`).
pub(crate) static IMAGE_TOOLS: &[Tool] = &[Tool {
    name: "generate_image",
    description: "Generate images with the current task model, or automatically use an available image model. Generated images are saved as task attachments.",
    params: GENERATE_IMAGE_PARAMS,
    defs: &[],
    generated_docstring: true,
}];

#[brz_http_server::get("/mcp/image/sse", access = public)]
async fn internal_image_sse_get(
    #[inject(auth_config)] auth_config: &crate::config::AuthConfig,
    #[header("authorization")] authorization: Option<McpHeader<'_>>,
    #[header("host")] host: Option<McpHeader<'_>>,
    #[header("accept")] accept: Option<McpHeader<'_>>,
    #[header("mcp-protocol-version")] protocol_version: Option<McpHeader<'_>>,
    #[header("last-event-id")] last_event_id: Option<McpHeader<'_>>,
    #[header("origin")] origin: Option<McpHeader<'_>>,
) -> Response {
    image_sse_get(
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

#[brz_http_server::post("/mcp/image/sse", access = public)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn internal_image_sse_post(
    #[inject(execution_requests)] requests: &RequestServices,
    #[inject(image_http)] image_http: &brz_http::Client,
    #[inject(attachment_upload)] upload: &std::sync::Arc<
        dyn crate::attachments::upload::AttachmentUploadBackend,
    >,
    #[header("authorization")] authorization: Option<&str>,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    image_sse_post(
        requests,
        image_http,
        upload,
        authorization,
        accept,
        content_type,
        protocol_version,
        origin,
        body,
    )
    .await
}

#[brz_http_server::get("/api/mcp/image/sse", access = public)]
async fn image_sse_get(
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

/// `POST /api/mcp/image/sse`: exchange one JSON-RPC message.
#[brz_http_server::post("/api/mcp/image/sse", access = public)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn image_sse_post(
    #[inject(execution_requests)] requests: &RequestServices,
    #[inject(image_http)] image_http: &brz_http::Client,
    #[inject(attachment_upload)] upload: &std::sync::Arc<
        dyn crate::attachments::upload::AttachmentUploadBackend,
    >,
    #[header("authorization")] authorization: Option<&str>,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    let response = match transport::prepare_message(accept, content_type, protocol_version, body) {
        Ok(InboundMessage::Request(request))
            if request.method == "tools/call"
                && request
                    .params
                    .as_ref()
                    .is_some_and(|p| p["name"] == "generate_image") =>
        {
            let result = generate::call(
                requests,
                image_http,
                upload,
                authorization,
                &request.params.as_ref().unwrap()["arguments"],
            )
            .await;
            let text = tools::text_result(crate::json_compat::python_json_value_no_ascii(&result));
            transport::json_response(StatusCode::OK, protocol::success_body(&request.id, &text))
        }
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

/// Builds the JSON-RPC reply for one request.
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
        "tools/list" => protocol::success_body(&request.id, &tools::tool_listing(IMAGE_TOOLS)),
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

    #[test]
    fn initialize_reports_the_image_server_identity() {
        let value: Value = serde_json::from_str(&dispatch(&request(
            "initialize",
            json!(0),
            Some(json!({ "protocolVersion": "2025-11-25" })),
        )))
        .unwrap();
        assert_eq!(value["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(value["result"]["protocolVersion"], "2025-11-25");
    }

    #[test]
    fn tools_list_publishes_the_image_generation_surface() {
        let value: Value =
            serde_json::from_str(&dispatch(&request("tools/list", json!(1), None))).unwrap();
        let tools = value["result"]["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "generate_image");
        assert_eq!(tools[0]["inputSchema"]["required"], json!(["prompt"]));
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["max_images"]["default"],
            json!(1)
        );
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["size"],
            json!({
                "anyOf": [{ "type": "string" }, { "type": "null" }],
                "default": null,
                "title": "Size"
            })
        );
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["reference_images"]["anyOf"],
            json!([
                { "items": { "type": "string" }, "type": "array" },
                { "type": "null" }
            ])
        );
    }

    #[test]
    fn registered_image_stream_and_rpc_handlers() {
        const PATH: &str = "/api/mcp/image/sse";
        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(|route| route.path == PATH)
                .fold(0u16, |mask, route| mask | route.methods);
        assert_eq!(registered, (1 << 1) | (1 << 5));
    }
}
