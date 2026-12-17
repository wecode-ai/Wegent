// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::BTreeMap, sync::Arc};

use super::*;
use crate::task_runtime::mcp::SpaceMcpClientConfig;

pub(super) const PATH: &str = "/execution/mcp";
pub(crate) const STDIO_MODE: &str = "--issue-execution";
const STDIO: execution_stdio::Route = execution_stdio::Route {
    path: PATH,
    port_env: "WEWORK_ISSUE_MCP_PORT",
    token_env: "WEWORK_ISSUE_MCP_TOKEN",
    label: "Wework Issue MCP",
    max_frame_bytes: 2 * 1024 * 1024,
    request_timeout: Duration::from_secs(
        crate::task_runtime::mcp::SPACE_MCP_TOOL_TIMEOUT_SECONDS + 5,
    ),
};

// Each execution owns its registration. The HTTP transport keeps no session
// snapshot, so continuing to use an initialized client cannot extend that grant.
pub(super) type Registry = Arc<StdMutex<BTreeMap<Uuid, SpaceMcpRequestContext>>>;

pub(crate) struct IssueMcpExecution {
    registry: Registry,
    handle: Uuid,
    port: u16,
}

impl IssueMcpExecution {
    pub(crate) fn stdio_environment(&self) -> BTreeMap<String, String> {
        STDIO.environment(self.port, self.handle)
    }
}

impl Drop for IssueMcpExecution {
    fn drop(&mut self) {
        if let Ok(mut contexts) = self.registry.lock() {
            contexts.remove(&self.handle);
        }
    }
}

pub(crate) fn register_issue_execution(
    context: SpaceMcpRequestContext,
) -> Result<(IssueMcpExecution, SpaceMcpClientConfig), String> {
    let (endpoint, registry) = {
        let running = running_endpoint()
            .lock()
            .map_err(|_| "Wework MCP endpoint state is unavailable".to_owned())?;
        let running = running
            .as_ref()
            .ok_or_else(|| "Wework MCP endpoint is not ready".to_owned())?;
        (running.endpoint.clone(), running.issue_executions.clone())
    };
    let port = reqwest::Url::parse(&endpoint.url)
        .ok()
        .and_then(|url| url.port())
        .ok_or_else(|| "Wework Issue MCP port is unavailable".to_owned())?;
    let handle = Uuid::new_v4();
    registry
        .lock()
        .map_err(|_| "Wework Issue MCP registry is unavailable".to_owned())?
        .insert(handle, context);
    Ok((
        IssueMcpExecution {
            registry,
            handle,
            port,
        },
        SpaceMcpClientConfig {
            url: format!("{}{}", endpoint.url.trim_end_matches("/mcp"), PATH),
            headers: BTreeMap::from([("Authorization".to_owned(), format!("Bearer {handle}"))]),
            auto_approve: true,
        },
    ))
}

pub(crate) async fn run_stdio() -> Result<(), String> {
    STDIO.run().await
}

pub(super) async fn handle(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let surface = WeworkMcpSurface::ProjectSpace;
    let context = header_text(&headers, AUTHORIZATION.as_str())
        .and_then(|auth| Uuid::parse_str(auth.strip_prefix("Bearer ")?).ok())
        .and_then(|handle| state.issue_executions.lock().ok()?.get(&handle).cloned());
    let Some(mut context) = context else {
        return reject_mcp_auth(surface, "request", "issue_execution_not_registered");
    };
    bind_runtime_services(&mut context);
    match handle_request_with_context(&state.runtime, &request, &context).await {
        Some(value) => Json(value).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{protocol::ExecutionRequest, task_runtime::mcp::issue_execution_mcp_context};

    #[tokio::test]
    async fn issue_tools_require_the_current_member_execution() {
        let request = ExecutionRequest {
            task_id: "task-a".into(),
            extra: serde_json::Map::from_iter([(
                "origin".into(),
                json!({
                    "type": "issue_dispatch",
                    "dispatchRole": "executor",
                    "cloudProjectId": "project-a",
                    "loopItemId": "issue-a",
                }),
            )]),
            ..Default::default()
        };
        let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
        let register = || {
            register_issue_execution(issue_execution_mcp_context(&request).unwrap().unwrap())
                .unwrap()
        };
        let (execution, config) = register();
        let client = reqwest::Client::new();
        let send = |auth: &str, body: Value| {
            client
                .post(&config.url)
                .header("Authorization", auth)
                .json(&body)
                .send()
        };
        let auth = &config.headers["Authorization"];
        let rpc = |method: &str, params: Value| json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let initialize = rpc("initialize", json!({"protocolVersion": "2025-06-18"}));
        assert_eq!(
            client
                .post(&endpoint.url)
                .header("Authorization", auth)
                .json(&initialize)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&format!("Bearer {}", endpoint.token), initialize.clone())
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let initialized = send(auth, initialize.clone()).await.unwrap();
        assert_eq!(initialized.status(), StatusCode::OK);
        assert!(initialized.headers().get(MCP_SESSION_ID_HEADER).is_none());
        let list = rpc("tools/list", json!({}));
        let tools: Value = send(auth, list.clone())
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tools = tools["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|tool| tool["name"] == "get_board_item"));
        assert!(!tools
            .iter()
            .any(|tool| tool["name"] == "submit_workflow_plan"));
        let forbidden = rpc(
            "tools/call",
            json!({"name": "submit_workflow_plan", "arguments": {}}),
        );
        let denied: Value = send(auth, forbidden).await.unwrap().json().await.unwrap();
        assert_eq!(denied["result"]["isError"], true);
        let outside_issue = rpc(
            "tools/call",
            json!({"name": "get_board_item", "arguments": {"space_id": "project-b", "item_id": "issue-b"}}),
        );
        let denied: Value = send(auth, outside_issue)
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(denied["result"]["isError"], true);

        let stdio_request = format!("{initialize}\n{list}\n");
        let mut output = Vec::new();
        STDIO
            .forward(
                execution.port,
                execution.handle,
                stdio_request.as_bytes(),
                &mut output,
            )
            .await
            .unwrap();
        let output = String::from_utf8(output).unwrap();
        let mut replies = output
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap());
        assert_eq!(
            replies.next().unwrap()["result"]["serverInfo"]["name"],
            SPACE_MCP_SERVER_NAME
        );
        assert!(replies.next().unwrap()["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "get_board_item"));
        assert!(replies.next().is_none());

        let (_next_execution, next_config) = register();
        let stale_route = (execution.port, execution.handle);
        drop(execution);
        let mut output = Vec::new();
        assert!(STDIO
            .forward(
                stale_route.0,
                stale_route.1,
                stdio_request.as_bytes(),
                &mut output,
            )
            .await
            .is_err());
        assert!(output.is_empty());
        assert_eq!(
            send(auth, list.clone()).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(auth, initialize.clone()).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&next_config.headers["Authorization"], initialize)
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
}
