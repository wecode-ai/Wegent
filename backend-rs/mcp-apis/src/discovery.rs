// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Public discovery endpoints of the former Python MCP mounts. Use literal
//! routes so knowledge MCP and unrecognized paths still reach the fallback.
use super::transport;
use brz_http_server::{Response, StatusCode};
use serde_json::{Value, json};

fn metadata(service: &str, root: &str) -> Value {
    json!({
        "service": service,
        "transport": "streamable-http",
        "endpoints": {"mcp": format!("{root}/sse"), "health": format!("{root}/health")},
    })
}

fn health(service: &str) -> Response {
    transport::json_response(
        StatusCode::OK,
        json!({"status": "healthy", "service": service}).to_string(),
    )
}

macro_rules! mount {
    ($name:ident, $service:literal, $root:tt, $probe:tt) => {
        mod $name {
            use super::*;

            #[brz_http_server::get($root, access = public)]
            async fn describe() -> Response {
                transport::json_response(StatusCode::OK, metadata($service, $root).to_string())
            }

            #[brz_http_server::get($probe, access = public)]
            async fn probe() -> Response {
                health($service)
            }
        }
    };
}

// System serves the transport itself at the root.
#[brz_http_server::get("/mcp/system/health", access = public)]
async fn system_health() -> Response {
    health("wegent-system-mcp")
}

#[brz_http_server::get("/api/mcp/system/health", access = public)]
async fn api_system_health() -> Response {
    system_health().await
}
mount!(cards, "wegent-cards-mcp", "/mcp/cards", "/mcp/cards/health");
mount!(
    api_cards,
    "wegent-cards-mcp",
    "/api/mcp/cards",
    "/api/mcp/cards/health"
);
mount!(image, "wegent-image-mcp", "/mcp/image", "/mcp/image/health");
mount!(
    api_image,
    "wegent-image-mcp",
    "/api/mcp/image",
    "/api/mcp/image/health"
);
mount!(
    media_understanding,
    "wegent-media-understanding-mcp",
    "/mcp/media-understanding",
    "/mcp/media-understanding/health"
);
mount!(
    api_media_understanding,
    "wegent-media-understanding-mcp",
    "/api/mcp/media-understanding",
    "/api/mcp/media-understanding/health"
);
mount!(
    interactive_form_question,
    "wegent-interactive-form-question-mcp",
    "/mcp/interactive-form-question",
    "/mcp/interactive-form-question/health"
);
mount!(
    api_interactive_form_question,
    "wegent-interactive-form-question-mcp",
    "/api/mcp/interactive-form-question",
    "/api/mcp/interactive-form-question/health"
);
mount!(
    prompt_optimization,
    "wegent-prompt-optimization-mcp",
    "/mcp/prompt-optimization",
    "/mcp/prompt-optimization/health"
);
mount!(
    api_prompt_optimization,
    "wegent-prompt-optimization-mcp",
    "/api/mcp/prompt-optimization",
    "/api/mcp/prompt-optimization/health"
);
mount!(
    subscription,
    "wegent-subscription-mcp",
    "/mcp/subscription",
    "/mcp/subscription/health"
);
mount!(
    api_subscription,
    "wegent-subscription-mcp",
    "/api/mcp/subscription",
    "/api/mcp/subscription/health"
);
mount!(video, "wegent-video-mcp", "/mcp/video", "/mcp/video/health");
mount!(
    api_video,
    "wegent-video-mcp",
    "/api/mcp/video",
    "/api/mcp/video/health"
);
mount!(
    wework_space,
    "wegent-wework-space-mcp",
    "/mcp/wework-space",
    "/mcp/wework-space/health"
);
mount!(
    api_wework_space,
    "wegent-wework-space-mcp",
    "/api/mcp/wework-space",
    "/api/mcp/wework-space/health"
);
mount!(
    connectors,
    "wegent-connectors-mcp",
    "/mcp/connectors",
    "/mcp/connectors/health"
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_keeps_the_callers_mount_prefix() {
        for prefix in ["", "/api"] {
            let root = format!("{prefix}/mcp/cards");
            assert_eq!(
                metadata("wegent-cards-mcp", &root),
                json!({
                    "service": "wegent-cards-mcp",
                    "transport": "streamable-http",
                    "endpoints": {
                        "mcp": format!("{prefix}/mcp/cards/sse"),
                        "health": format!("{prefix}/mcp/cards/health")
                    }
                })
            );
        }
    }
}
