// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::Arc,
};

use serde::Deserialize;
use tokio::sync::watch;

use super::*;
use crate::task_runtime::mcp::SpaceMcpClientConfig;

pub(super) const PATH: &str = "/execution/command-mcp";
pub(super) const MAX_BODY_BYTES: usize = 64 * 1024;
pub(crate) const STDIO_MODE: &str = "--hosted-command-execution";
const STDIO: execution_stdio::Route = execution_stdio::Route {
    path: PATH,
    port_env: "WEWORK_HOSTED_COMMAND_MCP_PORT",
    token_env: "WEWORK_HOSTED_COMMAND_MCP_TOKEN",
    label: "Wework Hosted Command MCP",
    max_frame_bytes: MAX_BODY_BYTES,
    // A single call can wait for both approval and command completion.
    request_timeout: Duration::from_secs(300 + 120 + 15),
};

const TOOL: &str = "run_command";
const MAX_ARGUMENTS: usize = 256;
const MAX_ARGUMENT_BYTES: usize = 16 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostedCommandRequest {
    pub(crate) request_id: Uuid,
    pub(crate) executable_id: String,
    pub(crate) arguments: Vec<String>,
}

pub(crate) type HostedCommandCallback = Arc<
    dyn Fn(
            HostedCommandRequest,
            watch::Receiver<bool>,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>
        + Send
        + Sync,
>;

pub(super) struct Registration {
    executable_ids: BTreeSet<String>,
    execute: HostedCommandCallback,
    revoked: watch::Receiver<bool>,
    tools_listed: watch::Sender<bool>,
    runtime: tokio::runtime::Handle,
}

pub(super) type Registry = Arc<StdMutex<BTreeMap<Uuid, Arc<Registration>>>>;

pub(crate) struct HostedCommandExecution {
    registry: Registry,
    token: Uuid,
    port: u16,
    revoke: watch::Sender<bool>,
    tools_listed: watch::Receiver<bool>,
}

impl HostedCommandExecution {
    pub(crate) async fn wait_for_tool_discovery(&self) -> Result<(), String> {
        let mut listed = self.tools_listed.clone();
        tokio::time::timeout(Duration::from_secs(5), listed.wait_for(|value| *value))
            .await
            .map_err(|_| "The ACP agent did not discover the Wework command tool".to_owned())?
            .map_err(|_| "Wework command tool registration ended".to_owned())?;
        Ok(())
    }

    pub(crate) fn stdio_environment(&self) -> BTreeMap<String, String> {
        STDIO.environment(self.port, self.token)
    }
}

pub(crate) async fn run_stdio() -> Result<(), String> {
    STDIO.run().await
}

impl Drop for HostedCommandExecution {
    fn drop(&mut self) {
        self.revoke.send_replace(true);
        if let Ok(mut registry) = self.registry.lock() {
            registry.remove(&self.token);
        }
    }
}

pub(crate) fn register_hosted_command_execution(
    executable_ids: BTreeSet<String>,
    execute: HostedCommandCallback,
) -> Result<(HostedCommandExecution, SpaceMcpClientConfig), String> {
    if executable_ids.is_empty()
        || !executable_ids.iter().all(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        })
    {
        return Err("Hosted command executable identifiers are unavailable".into());
    }
    let (endpoint, registry) = {
        let running = running_endpoint()
            .lock()
            .map_err(|_| "Wework MCP endpoint state is unavailable")?;
        let running = running.as_ref().ok_or("Wework MCP endpoint is not ready")?;
        (running.endpoint.clone(), running.hosted_commands.clone())
    };
    let port = reqwest::Url::parse(&endpoint.url)
        .ok()
        .and_then(|url| url.port())
        .ok_or_else(|| "Wework Hosted Command MCP port is unavailable".to_owned())?;
    let token = Uuid::new_v4();
    let runtime = tokio::runtime::Handle::try_current()
        .map_err(|_| "Hosted command runtime is unavailable")?;
    let (revoke, revoked) = watch::channel(false);
    let (tools_listed, discovered) = watch::channel(false);
    registry
        .lock()
        .map_err(|_| "Hosted command registry is unavailable")?
        .insert(
            token,
            Arc::new(Registration {
                executable_ids,
                execute,
                revoked,
                tools_listed,
                runtime,
            }),
        );
    Ok((
        HostedCommandExecution {
            registry,
            token,
            port,
            revoke,
            tools_listed: discovered,
        },
        SpaceMcpClientConfig {
            url: format!("{}{}", endpoint.url.trim_end_matches("/mcp"), PATH),
            headers: BTreeMap::from([("Authorization".into(), format!("Bearer {token}"))]),
            auto_approve: false,
        },
    ))
}

pub(super) async fn handle(
    State(state): State<SpaceMcpHttpState>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let registration = header_text(&headers, AUTHORIZATION.as_str())
        .and_then(|auth| Uuid::parse_str(auth.strip_prefix("Bearer ")?).ok())
        .and_then(|token| state.hosted_commands.lock().ok()?.get(&token).cloned());
    let Some(registration) = registration else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match dispatch(&registration, &request).await {
        Some(response) => Json(response).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

async fn dispatch(registration: &Registration, request: &Value) -> Option<Value> {
    let id = request.get("id").cloned();
    if request["jsonrpc"] != "2.0" || !request["method"].is_string() {
        return Some(rpc_error(
            id.unwrap_or(Value::Null),
            -32600,
            "Invalid Request",
        ));
    }
    let id = id?;
    if !(id.is_number() || id.is_string()) {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    if *registration.revoked.borrow() {
        return Some(rpc_error(id, -32000, "Hosted command execution ended"));
    }
    let result = match request["method"].as_str()? {
        "initialize" => {
            let version = match request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
            {
                Some(version @ ("2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05")) => {
                    version
                }
                _ => "2025-03-26",
            };
            json!({
                "protocolVersion": version, "capabilities": {"tools": {}},
                "serverInfo": {"name": "wework_hosted_commands", "version": "1"}
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            registration.tools_listed.send_replace(true);
            json!({"tools": [{
            "name": TOOL,
            "description": "Run one exact command after the owner approves its executable and arguments.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["requestId", "executableId", "arguments"],
                "properties": {
                    "requestId": {"type":"string","format":"uuid"},
                    "executableId": {"type":"string","enum":registration.executable_ids},
                    "arguments": {"type":"array","maxItems":MAX_ARGUMENTS,"items":{"type":"string","maxLength":MAX_ARGUMENT_BYTES}}
                }
            }
            }]})
        }
        "tools/call" => {
            if request["params"]["name"] != TOOL {
                return Some(rpc_error(id, -32602, "Unknown hosted command tool"));
            }
            let Ok(input) = HostedCommandRequest::deserialize(&request["params"]["arguments"])
            else {
                return Some(rpc_error(id, -32602, "Invalid hosted command arguments"));
            };
            if input.request_id.is_nil()
                || !registration.executable_ids.contains(&input.executable_id)
                || input.arguments.len() > MAX_ARGUMENTS
                || input
                    .arguments
                    .iter()
                    .any(|arg| arg.len() > MAX_ARGUMENT_BYTES || arg.contains('\0'))
            {
                return Some(rpc_error(id, -32602, "Invalid hosted command arguments"));
            }
            let mut revoked = registration.revoked.clone();
            let callback_revoked = revoked.clone();
            let execute = registration.execute.clone();
            // Dropping the request or revoking the turn aborts the callback on
            // the owning runtime instead of detaching it from this request.
            let mut callbacks = tokio::task::JoinSet::new();
            callbacks.spawn_on(
                async move {
                    if *callback_revoked.borrow() {
                        return Err("Hosted command execution ended".to_owned());
                    }
                    execute(input, callback_revoked).await
                },
                &registration.runtime,
            );
            let output = tokio::select! {
                biased;
                _ = revoked.wait_for(|value| *value) => Err("Hosted command execution ended".to_owned()),
                output = callbacks.join_next() => match output {
                    Some(Ok(result)) => result,
                    _ => Err("Hosted command callback stopped".to_owned()),
                },
            };
            match output {
                Ok(output) => {
                    json!({"content":[{"type":"text","text":output.to_string()}],"isError":false})
                }
                Err(error) => json!({"content":[{"type":"text","text":error}],"isError":true}),
            }
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(executable: &str) -> Value {
        json!({
            "jsonrpc":"2.0","id":2,"method":"tools/call","params":{
                "name":TOOL,"arguments":{
                    "requestId":"40833e1a-fc3a-4295-9303-3cee8c5849e6",
                    "executableId":executable,"arguments":["exact argument"]
                }
            }
        })
    }

    #[tokio::test]
    async fn only_configured_commands_reach_the_turn_callback() {
        let (_revoke, revoked) = watch::channel(false);
        let registration = Registration {
            executable_ids: BTreeSet::from(["print".into()]),
            execute: Arc::new(|input, _revoked| {
                Box::pin(async move {
                    assert_eq!(input.executable_id, "print");
                    assert_eq!(input.arguments, ["exact argument"]);
                    Ok(json!({"stdout":"exact argument"}))
                })
            }),
            revoked,
            tools_listed: watch::channel(false).0,
            runtime: tokio::runtime::Handle::current(),
        };
        let init = dispatch(
            &registration,
            &json!({
                "jsonrpc":"2.0","id":0,"method":"initialize"
            }),
        )
        .await
        .unwrap();
        assert_eq!(init["id"], 0);
        assert!(dispatch(
            &registration,
            &json!({
                "jsonrpc":"2.0","method":"notifications/initialized"
            })
        )
        .await
        .is_none());
        let denied = dispatch(&registration, &call("/unconfigured/path"))
            .await
            .unwrap();
        assert_eq!(denied["error"]["code"], -32602);
        let allowed = dispatch(&registration, &call("print")).await.unwrap();
        assert_eq!(allowed["result"]["isError"], false);
        assert_eq!(
            allowed["result"]["content"][0]["text"],
            json!({"stdout":"exact argument"}).to_string()
        );
    }

    #[tokio::test]
    async fn dropping_the_registration_cancels_an_in_flight_tool_call() {
        let (entered, wait_until_entered) = oneshot::channel();
        let (liveness, wait_until_dropped) = oneshot::channel::<()>();
        let callback_signals = StdMutex::new(Some((entered, liveness)));
        let (revoke, revoked) = watch::channel(false);
        let registry = Registry::default();
        let token = Uuid::new_v4();
        let registration = Arc::new(Registration {
            executable_ids: BTreeSet::from(["print".into()]),
            execute: Arc::new(move |_, _revoked| {
                let signals = callback_signals.lock().unwrap().take();
                Box::pin(async move {
                    let (entered, _liveness) = signals.unwrap();
                    entered.send(()).unwrap();
                    std::future::pending().await
                })
            }),
            revoked,
            tools_listed: watch::channel(false).0,
            runtime: tokio::runtime::Handle::current(),
        });
        registry.lock().unwrap().insert(token, registration.clone());
        let guard = HostedCommandExecution {
            port: 1,
            registry: registry.clone(),
            token,
            revoke,
            tools_listed: watch::channel(false).1,
        };
        let handling = tokio::spawn(async move { dispatch(&registration, &call("print")).await });
        tokio::time::timeout(Duration::from_secs(1), wait_until_entered)
            .await
            .unwrap()
            .unwrap();
        drop(guard);
        assert!(registry.lock().unwrap().get(&token).is_none());
        let response = tokio::time::timeout(Duration::from_secs(1), handling)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(response["result"]["isError"], true);
        assert_eq!(
            response["result"]["content"][0]["text"],
            "Hosted command execution ended"
        );
        assert!(
            tokio::time::timeout(Duration::from_secs(1), wait_until_dropped)
                .await
                .unwrap()
                .is_err()
        );
    }
}
