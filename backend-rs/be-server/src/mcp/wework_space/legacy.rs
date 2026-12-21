// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The public MCP endpoint multiplexes tools. Select the owner before execution
//! so an error from a native write can never dispatch that write a second time.
use super::{Response, RpcRequest, StatusCode, native_tool, transport};
use std::{sync::LazyLock, time::Duration};

pub(super) fn handles(request: &RpcRequest) -> bool {
    request.method == "tools/list"
        || (request.method == "tools/call"
            && request
                .params
                .as_ref()
                .and_then(|p| p["name"].as_str())
                .is_some_and(|name| !native_tool(name)))
}

pub(super) async fn forward(body: &[u8], headers: [(&str, Option<&str>); 5]) -> Response {
    match send(body, headers).await {
        Ok(response) => response,
        Err(_) => transport::json_response(
            StatusCode::BAD_GATEWAY,
            r#"{"detail":"Board tools unavailable"}"#,
        ),
    }
}

async fn send(body: &[u8], headers: [(&str, Option<&str>); 5]) -> anyhow::Result<Response> {
    static CLIENT: LazyLock<brz_http::Client> = LazyLock::new(|| {
        brz_http::Client::builder()
            .configure(|builder| {
                builder
                    .redirect(brz_http::reqwest::redirect::Policy::none())
                    .no_proxy()
            })
            .timeout(Duration::from_secs(45))
            .read_timeout(Duration::from_secs(45))
            .build()
            .expect("build local board transport")
    });
    let upstream = std::env::var("WEGENT_PYTHON_UPSTREAM_URL")
        .unwrap_or_else(|_| wegent_backend_config::DEFAULT_PYTHON_UPSTREAM.to_owned());
    let mut post = CLIENT
        .post(format!(
            "{}/mcp/wework-space/sse",
            upstream.trim_end_matches('/')
        ))?
        .header("accept", "application/json, text/event-stream")
        .header("content-type", "application/json");
    for (name, value) in headers {
        if let Some(value) = value {
            post = post.header(name, value);
        }
    }
    let reply = post.body(body.to_vec()).send().await?;
    Ok(transport::json_response(
        reply.status(),
        reply.bytes().await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn manager_operations_use_the_existing_task_authority() {
        let legacy = |name: &str| {
            handles(&RpcRequest {
                id: json!(1),
                method: "tools/call".into(),
                params: Some(json!({"name":name})),
            })
        };
        assert!(legacy("submit_workflow_plan"));
        assert!(legacy("update_issue_status"));
        assert!(!legacy("batch_assign_board_items"));
        assert!(!legacy("list_board_items"));
    }
}
