// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::state::AppState;
use brz_http_server::{Response, StatusCode};
use serde_json::json;
use wegent_mcp_transport::security::{self, McpHeader};

use super::protocol::{self, InboundMessage, RpcRequest};
use super::tools::{self, Param, ParamKind, Tool};
use super::transport;

const SERVER_NAME: &str = "wegent-video-mcp";
static VIDEO_TOOLS: &[Tool] = &[Tool {
    name: "generate_video",
    description: "Start video generation with the current task model, or automatically use an available video model. Completion is handled asynchronously and saved as a task attachment.",
    defs: &[],
    generated_docstring: true,
    params: &[
        Param {
            name: "prompt",
            kind: ParamKind::Str,
            required: true,
            default: None,
            description: "Video generation prompt",
        },
        Param {
            name: "ratio",
            kind: ParamKind::Str,
            required: false,
            default: None,
            description: "Optional aspect ratio, for example 16:9 or 9:16",
        },
        Param {
            name: "duration",
            kind: ParamKind::Str,
            required: false,
            default: None,
            description: "Optional duration in seconds, for example 5s or 10s",
        },
        Param {
            name: "reference_images",
            kind: ParamKind::ListOfStr,
            required: false,
            default: None,
            description: "Optional image attachment IDs or URLs",
        },
        Param {
            name: "reference_videos",
            kind: ParamKind::ListOfStr,
            required: false,
            default: None,
            description: "Optional video attachment IDs or URLs",
        },
        Param {
            name: "reference_audios",
            kind: ParamKind::ListOfStr,
            required: false,
            default: None,
            description: "Optional audio attachment IDs or URLs",
        },
    ],
}];
#[brz_http_server::get("/mcp/video/sse", access = public)]
async fn internal_video_sse_get(
    #[inject(state)] state: &AppState,
    #[header("authorization")] authorization: Option<McpHeader<'_>>,
    #[header("host")] host: Option<McpHeader<'_>>,
    #[header("accept")] accept: Option<McpHeader<'_>>,
    #[header("mcp-protocol-version")] protocol_version: Option<McpHeader<'_>>,
    #[header("last-event-id")] last_event_id: Option<McpHeader<'_>>,
    #[header("origin")] origin: Option<McpHeader<'_>>,
) -> Response {
    video_sse_get(
        state,
        authorization,
        host,
        accept,
        protocol_version,
        last_event_id,
        origin,
    )
    .await
}

#[brz_http_server::post("/mcp/video/sse", access = public)]
async fn internal_video_sse_post(
    #[inject(state)] state: &AppState,
    #[header("authorization")] authorization: Option<&str>,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Response {
    video_sse_post(
        state,
        authorization,
        accept,
        content_type,
        protocol_version,
        origin,
        body,
    )
    .await
}

#[brz_http_server::get("/api/mcp/video/sse", access = public)]
async fn video_sse_get(
    #[inject(state)] state: &AppState,
    #[header("authorization")] authorization: Option<McpHeader<'_>>,
    #[header("host")] host: Option<McpHeader<'_>>,
    #[header("accept")] accept: Option<McpHeader<'_>>,
    #[header("mcp-protocol-version")] protocol_version: Option<McpHeader<'_>>,
    #[header("last-event-id")] last_event_id: Option<McpHeader<'_>>,
    #[header("origin")] origin: Option<McpHeader<'_>>,
) -> Response {
    security::open_stream(
        &state.auth,
        authorization.as_deref(),
        host.as_deref(),
        accept.as_deref(),
        protocol_version.as_deref(),
        last_event_id.as_deref(),
        origin.as_deref(),
    )
}

/// `POST /api/mcp/video/sse`: exchange one JSON-RPC message.
#[brz_http_server::post("/api/mcp/video/sse", access = public)]
async fn video_sse_post(
    #[inject(state)] state: &AppState,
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
                    .is_some_and(|p| p["name"] == "generate_video") =>
        {
            let result = call(
                state,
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
        "tools/list" => protocol::success_body(&request.id, &tools::tool_listing(VIDEO_TOOLS)),
        "tools/call" => protocol::error_body(
            &request.id,
            protocol::INVALID_PARAMS,
            &transport::unknown_tool_message(request.params.as_ref()),
        ),
        _ => protocol::error_body(&request.id, protocol::METHOD_NOT_FOUND, "Method not found"),
    }
}

async fn call(
    state: &AppState,
    authorization: Option<&str>,
    arguments: &serde_json::Value,
) -> serde_json::Value {
    let Some(auth) = wegent_identity::task_token::verify(&state.auth, authorization) else {
        return json!({"error":"Authentication required"});
    };
    let Ok(mut input) = serde_json::from_value::<wegent_video_jobs::VideoInput>(arguments.clone())
    else {
        return json!({"error":"Invalid arguments for tool: generate_video"});
    };
    input.prompt = wegent_video_jobs::normalize_prompt(&input.prompt);
    if input.prompt.is_empty() {
        return json!({"error":"prompt is required"});
    }
    let config =
        match super::image::context::generation_model(state, &auth, &input.prompt, "video").await {
            Ok(config) => config,
            Err(error) => return json!({"error":error}),
        };
    Box::pin(crate::background_jobs::video::start_tool(
        state,
        auth.user_id,
        auth.task_id,
        auth.subtask_id,
        config,
        input,
    ))
    .await
    .unwrap_or_else(|error| json!({"error":error.to_string()}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn unauthenticated_call_does_not_resolve_the_model() {
        let db = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| {
            panic!("anonymous calls must not read MySQL")
        })
        .await;
        let state = crate::app_test_support::app(db.mysql.clone());
        assert_eq!(
            call(&state, None, &json!({"prompt":"p"})).await["error"],
            "Authentication required"
        );
    }
    #[test]
    fn lists_video_tool() {
        let request = RpcRequest {
            id: json!(1),
            method: "tools/list".into(),
            params: None,
        };
        let result: serde_json::Value = serde_json::from_str(&dispatch(&request)).unwrap();
        let tool = &result["result"]["tools"][0];
        assert_eq!(tool["name"], "generate_video");
        assert_eq!(tool["inputSchema"]["required"], json!(["prompt"]));
        assert_eq!(
            tool["inputSchema"]["properties"].as_object().unwrap().len(),
            6
        );
    }
    #[test]
    fn both_video_urls_support_stream_and_rpc() {
        for path in ["/mcp/video/sse", "/api/mcp/video/sse"] {
            let registered = brz_http_server::__private::inventory::iter::<
                crate::__http_registry_http_apis::Entry,
            >
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(|route| route.path == path)
                .fold(0u16, |mask, route| mask | route.methods);
            assert_eq!(registered, (1 << 1) | (1 << 5));
        }
    }
}
