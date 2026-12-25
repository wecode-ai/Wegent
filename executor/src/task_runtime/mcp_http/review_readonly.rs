// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Host-owned read-only MCP HTTP endpoint (`/review/readonly-mcp`) for Deep
//! background supervisor evaluations. Exposes ONLY the 4 unified read-only tools
//! (`read_file`, `search_code`, `read_diff`, `list_files`) backed by
//! `supervisor_review::mcp_tools`, authenticated by a per-evaluation Bearer UUID
//! token that is revoked, aborts in-flight blocking work, and deregisters on Drop.

use std::{collections::BTreeMap, sync::Arc};

use tokio::sync::{watch, Semaphore};

use super::*;
use crate::{
    runtime_work::supervisor_review::{
        mcp_tools::{execute_tool_json, tool_definitions},
        ReviewReadOnlySession, REVIEW_READONLY_MCP_SERVER,
    },
    task_runtime::mcp::SpaceMcpClientConfig,
};

pub(super) const PATH: &str = "/review/readonly-mcp";
pub(super) const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_CONCURRENT_TOOL_CALLS_PER_SESSION: usize = 2;

pub(super) struct Registration {
    session: Arc<ReviewReadOnlySession>,
    revoked: watch::Receiver<bool>,
    concurrency: Arc<Semaphore>,
}

pub(super) type Registry = Arc<StdMutex<BTreeMap<Uuid, Arc<Registration>>>>;

pub(crate) struct ReviewReadOnlyExecution {
    registry: Registry,
    token: Uuid,
    revoke: watch::Sender<bool>,
    session: Arc<ReviewReadOnlySession>,
}

impl ReviewReadOnlyExecution {
    pub(crate) fn verify_result(&self) -> Result<(), String> {
        self.session.verify_before_call()
    }

    pub(crate) fn bearer_token(&self) -> String {
        self.token.to_string()
    }
}

impl Drop for ReviewReadOnlyExecution {
    fn drop(&mut self) {
        self.session.abort();
        self.revoke.send_replace(true);
        if let Ok(mut registry) = self.registry.lock() {
            registry.remove(&self.token);
        }
    }
}

pub(crate) fn register_review_readonly_session(
    session: Arc<ReviewReadOnlySession>,
) -> Result<(ReviewReadOnlyExecution, SpaceMcpClientConfig), String> {
    let (endpoint, registry) = {
        let running = running_endpoint()
            .lock()
            .map_err(|_| "Wework MCP endpoint state is unavailable")?;
        let running = running.as_ref().ok_or("Wework MCP endpoint is not ready")?;
        (running.endpoint.clone(), running.review_readonly.clone())
    };
    let token = Uuid::new_v4();
    let (revoke, revoked) = watch::channel(false);
    registry
        .lock()
        .map_err(|_| "Supervisor read-only MCP registry is unavailable")?
        .insert(
            token,
            Arc::new(Registration {
                session: Arc::clone(&session),
                revoked,
                concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_TOOL_CALLS_PER_SESSION)),
            }),
        );
    Ok((
        ReviewReadOnlyExecution {
            registry,
            token,
            revoke,
            session,
        },
        SpaceMcpClientConfig {
            url: format!("{}{}", endpoint.url.trim_end_matches("/mcp"), PATH),
            headers: BTreeMap::from([("Authorization".into(), format!("Bearer {token}"))]),
            auto_approve: true,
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
        .and_then(|token| state.review_readonly.lock().ok()?.get(&token).cloned());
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
    if *registration.revoked.borrow() || registration.session.is_aborted() {
        return Some(rpc_error(
            id,
            -32000,
            "Supervisor read-only evaluation ended",
        ));
    }
    let result = match request["method"].as_str()? {
        "initialize" => {
            let version = request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .filter(|version| {
                    matches!(
                        *version,
                        "2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05"
                    )
                })
                .unwrap_or("2025-03-26");
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": REVIEW_READONLY_MCP_SERVER, "version": "1"}
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_definitions() }),
        "tools/call" => {
            let Some(tool_name) = request.pointer("/params/name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "Tool name is required"));
            };
            let arguments = request
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut revoked_rx = registration.revoked.clone();
            let permit = tokio::select! {
                biased;
                _ = revoked_rx.wait_for(|revoked| *revoked) => {
                    return Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": "Supervisor read-only evaluation ended" }],
                            "isError": true,
                        }
                    }));
                }
                res = Arc::clone(&registration.concurrency).acquire_owned() => match res {
                    Ok(permit) => permit,
                    Err(_) => {
                        return Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": "Supervisor read-only evaluation ended" }],
                                "isError": true,
                            }
                        }));
                    }
                },
            };
            let session = Arc::clone(&registration.session);
            let tool = tool_name.to_owned();
            let blocking = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                execute_tool_json(&session, &tool, &arguments)
            });
            let outcome = tokio::select! {
                biased;
                _ = revoked_rx.wait_for(|revoked| *revoked) => Err("Supervisor read-only evaluation ended".to_owned()),
                res = blocking => res
                    .map_err(|_| "Supervisor read-only tool task failed".to_owned())
                    .and_then(|inner| inner),
            };
            match outcome {
                Ok(text) => json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": false,
                }),
                Err(message) => json!({
                    "content": [{ "type": "text", "text": message }],
                    "isError": true,
                }),
            }
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
}
