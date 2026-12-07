// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app.services.device.runtime_rpc_service` for the Wework runtime relay.
//!
//! [`call`] mirrors `RuntimeRpcService.call` and [`encode_response`] mirrors
//! `encode_runtime_rpc_response`. The source call graph is:
//!
//! 1. `runtime_route_resolver.resolve` — the owned-device alias read, the
//!    strict Redis online read, the socket-id check and the
//!    stale-installation guard (`_identity_from_device` + `RuntimeRoute`);
//! 2. installation-reported consent for the personal-task method allowlist,
//!    plus the relay's validated project-transcript grant; privileged controls
//!    remain disabled for App devices;
//! 3. `negotiate_runtime_task_create_payload` for `runtime.tasks.create`;
//! 4. `_enforce_remote_runtime_proxy` for cloud/remote model configurations;
//! 5. the `runtime:rpc` `sio.call` through the process-owned Redis-adapter
//!    subscriber, with the 30 s default / 600 s cap plus the 5 s ack grace;
//! 6. `_decode_response` (the `gzip+base64+json` envelope) and
//!    `_project_response_device_ids` onto the stable logical device identity.
//!
//! Failures the source raises as `RuntimeRpcError` keep their code, message,
//! retryability and details; database/Redis failures escape as
//! [`CallFailure::Internal`] exactly like the unhandled source exception.

use std::io::{Read, Write};

use base64::Engine as _;
use brz_json::adapters::python_truthy;
use serde_json::{Map, Value, json};

use crate::device_identity::{DeviceType, resolve_runtime_route_identity};
use crate::device_online_state::read_online_state;
use crate::{
    NormalizedAddress, RuntimeCallError, RuntimeRequestServices, call_runtime_method_envelope,
    runtime_instance_matches,
};

use super::mcp_app_ownership;
use super::runtime_rpc_policy::{self, STAND_IN_ROLE_START_METHOD, TaskGrant};

/// `DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS`.
const DEFAULT_TIMEOUT_SECONDS: i64 = 30;
/// `MAX_RUNTIME_RPC_TIMEOUT_SECONDS`.
const MAX_TIMEOUT_SECONDS: i64 = 600;
/// `SOCKET_ACK_GRACE_SECONDS`.
const SOCKET_ACK_GRACE_SECONDS: i64 = 5;
/// `REMOTE_CONTROL_DISABLED_MESSAGE`.
pub(crate) const REMOTE_CONTROL_DISABLED_MESSAGE: &str =
    "Remote control is disabled for this app device";
/// `RUNTIME_MODEL_CONFIG_METHODS`.
const RUNTIME_MODEL_CONFIG_METHODS: [&str; 9] = [
    "runtime.text.generate",
    "runtime.tasks.create",
    "runtime.tasks.send",
    "runtime.tasks.compact",
    "runtime.tasks.rollback",
    "runtime.tasks.interrupt_and_send",
    "runtime.tasks.supervisor.set",
    "runtime.automations.create",
    "runtime.automations.update",
];
/// `REMOTE_RUNTIME_DEVICE_TYPES`.
const REMOTE_RUNTIME_DEVICE_TYPES: [DeviceType; 2] = [DeviceType::Cloud, DeviceType::Remote];
/// `RUNTIME_MODEL_CONFIG_KEYS`.
const RUNTIME_MODEL_CONFIG_KEYS: [&str; 2] = ["model_config", "modelConfig"];
/// `RUNTIME_RPC_ENCODING_KEY`.
const RUNTIME_RPC_ENCODING_KEY: &str = "__runtimeRpcEncoding";
/// `RUNTIME_RPC_COMPRESSED_ENCODING`.
const RUNTIME_RPC_COMPRESSED_ENCODING: &str = "gzip+base64+json";
/// `RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES`.
const COMPRESSION_THRESHOLD_BYTES: usize = 512 * 1024;
/// `RUNTIME_RPC_MAX_ENCODED_BYTES`.
const MAX_ENCODED_BYTES: usize = 980_000;
/// `RUNTIME_MODEL_CONFIG_METHODS`' task-create member.
const RUNTIME_TASK_CREATE_METHOD: &str = "runtime.tasks.create";
/// `__runtimeRpcEncoding`'s browser-visible proxy path.
const MODEL_GATEWAY_PATH: &str = "/api/runtime-work/llm-responses-proxy";

/// One `RuntimeRpcError`: the stable failure the relay renders as an app-IPC
/// error acknowledgement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeRpcError {
    pub code: String,
    pub(crate) message: String,
    /// `None` when the source raises without the `retryable` keyword.
    pub(crate) retryable: Option<bool>,
    /// `None` when the source raises without `details`.
    pub(crate) details: Option<Value>,
}

/// One failed `RuntimeRpcService.call`.
#[derive(Debug)]
pub enum CallFailure {
    /// A source `RuntimeRpcError`, rendered as an app-IPC error ACK.
    Rpc(RuntimeRpcError),
    /// A database, Redis or payload-shape failure the source lets escape.
    Internal,
}

/// The resolved `RuntimeRoute` for one submitted device id.
pub(crate) struct Route {
    pub(crate) logical_device_id: String,
    pub(crate) runtime_device_id: String,
    pub(crate) app_device_id: Option<String>,
    pub(crate) device_type: DeviceType,
    pub(crate) socket_id: String,
    pub(crate) online: Map<String, Value>,
}

impl Route {
    fn response_device_id(&self) -> &str {
        if self.device_type == DeviceType::App {
            self.app_device_id
                .as_deref()
                .unwrap_or(&self.runtime_device_id)
        } else {
            &self.runtime_device_id
        }
    }
}

fn rpc_error(code: &str, message: impl Into<String>) -> RuntimeRpcError {
    RuntimeRpcError {
        code: code.to_string(),
        message: message.into(),
        retryable: None,
        details: None,
    }
}

/// `RuntimeRpcError(code, message, retryable=..., details={...})`.
fn rpc_route_error(
    code: &str,
    message: impl Into<String>,
    retryable: bool,
    device_id: &str,
) -> RuntimeRpcError {
    RuntimeRpcError {
        code: code.to_string(),
        message: message.into(),
        retryable: Some(retryable),
        details: Some(json!({"deviceId": device_id})),
    }
}

/// `_normalize_timeout`: an unreadable, non-positive or absent value is the 30 s
/// default, and every accepted value is capped at 600 s.
fn normalize_timeout(timeout_seconds: i64) -> i64 {
    if timeout_seconds <= 0 {
        DEFAULT_TIMEOUT_SECONDS
    } else {
        timeout_seconds.min(MAX_TIMEOUT_SECONDS)
    }
}

/// `runtime_route_resolver.resolve`: resolve and validate one owned, online
/// Runtime route.
#[allow(clippy::result_large_err)]
pub(crate) async fn resolve_route(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    submitted_device_id: &str,
) -> Result<Route, CallFailure> {
    let identity = resolve_runtime_route_identity(app.mysql, user_id, submitted_device_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, user_id, "runtime route identity read failed");
            CallFailure::Internal
        })?;
    let Some(identity) = identity else {
        return Err(CallFailure::Rpc(rpc_route_error(
            "device_not_found",
            "Device not found, access denied, or ambiguous historical identity; \
             select a specific device",
            false,
            submitted_device_id,
        )));
    };
    let online =
        read_online_state::<Value>(app.transport.redis, user_id, &identity.runtime_device_id)
            .await
            .map_err(|_| CallFailure::Internal)?;
    // `if not isinstance(online_info, dict)` renders the offline route.
    let Some(Value::Object(online)) = online else {
        return Err(CallFailure::Rpc(rpc_route_error(
            "device_offline",
            format!("Device '{}' is offline", identity.logical_device_id),
            true,
            &identity.logical_device_id,
        )));
    };
    let Some(socket_id) = online
        .get("socket_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|socket_id| !socket_id.is_empty())
    else {
        return Err(CallFailure::Rpc(rpc_route_error(
            "runtime_route_missing",
            format!(
                "Device '{}' has no current Runtime socket",
                identity.logical_device_id
            ),
            true,
            &identity.logical_device_id,
        )));
    };
    if !runtime_instance_matches(&identity.runtime_instance_id, &online) {
        return Err(CallFailure::Rpc(rpc_route_error(
            "runtime_route_missing",
            format!(
                "Device '{}' reported a stale Runtime route",
                identity.logical_device_id
            ),
            true,
            &identity.logical_device_id,
        )));
    }
    Ok(Route {
        logical_device_id: identity.logical_device_id,
        runtime_device_id: identity.runtime_device_id,
        app_device_id: identity.app_device_id,
        device_type: identity.device_type,
        socket_id: socket_id.to_string(),
        online,
    })
}

/// `RuntimeRpcService.call`.
#[allow(clippy::result_large_err)]
#[allow(clippy::too_many_arguments)]
pub async fn call(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    submitted_device_id: &str,
    method: &str,
    payload: Value,
    timeout_seconds: i64,
    allow_app_device_task_reading: bool,
    authenticated_login: Option<(&str, i64)>,
) -> Result<Value, CallFailure> {
    call_with_device_read(
        app,
        user_id,
        submitted_device_id,
        method,
        payload,
        timeout_seconds,
        allow_app_device_task_reading,
        authenticated_login,
        None,
    )
    .await
}

#[allow(clippy::result_large_err, clippy::too_many_arguments)]
pub(super) async fn call_with_device_read(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    submitted_device_id: &str,
    method: &str,
    payload: Value,
    timeout_seconds: i64,
    allow_app_device_task_reading: bool,
    authenticated_login: Option<(&str, i64)>,
    personal_device_read: Option<i64>,
) -> Result<Value, CallFailure> {
    let normalized_timeout = normalize_timeout(timeout_seconds);
    let route = resolve_route(app, user_id, submitted_device_id).await?;
    if method == "runtime.tasks.permissions.set" && payload["userId"].as_i64() != Some(user_id) {
        return Err(CallFailure::Rpc(rpc_error(
            "permission_denied",
            "The requested owner must match the connected account",
        )));
    }

    let grant = runtime_rpc_policy::authorize(&route, method, allow_app_device_task_reading)
        .ok_or_else(|| {
            CallFailure::Rpc(rpc_route_error(
                "remote_control_disabled",
                REMOTE_CONTROL_DISABLED_MESSAGE,
                false,
                &route.logical_device_id,
            ))
        })?;
    if (grant == TaskGrant::AssistantShareDefinition && payload["userId"].as_i64() != Some(user_id))
        || (grant == TaskGrant::StandInOwner && !stand_in_owner_payload(method, user_id, &payload))
    {
        return Err(CallFailure::Rpc(rpc_error(
            "permission_denied",
            "The requested assistant owner must match the connected account",
        )));
    }
    if grant == TaskGrant::StandInRole
        && let Some(source_route) = role_task_source(method, user_id, &payload)
            .map_err(|message| CallFailure::Rpc(rpc_error("permission_denied", message)))?
    {
        resolve_route(app, user_id, source_route).await?;
    }

    let targeted_cancel =
        if route.device_type == DeviceType::App && method == "runtime.tasks.cancel" {
            app_message_cancel(&payload, submitted_device_id)
                .map_err(|message| CallFailure::Rpc(rpc_error("bad_request", message)))?
        } else {
            None
        };
    let payload = if let Some((address, message_id)) = &targeted_cancel {
        super::runtime_work_transcript::touch_workspace_mapping(app.mysql, user_id, address)
            .await
            .map_err(|_| CallFailure::Internal)?;
        let mut normalized = address.payload();
        normalized.insert("clientUserMessageId".into(), json!(message_id));
        Value::Object(normalized)
    } else {
        payload
    };

    let payload = if method == RUNTIME_TASK_CREATE_METHOD {
        negotiate_runtime_task_create_payload(payload, route.online.get("runtime_features"))
            .map_err(|features| {
                let message = format!(
                    "Connected Executor does not support runtime task-create features: {}",
                    features.join(", ")
                );
                CallFailure::Rpc(RuntimeRpcError {
                    code: "unsupported_runtime_task_create_features".to_string(),
                    message,
                    retryable: Some(false),
                    details: Some(json!({
                        "deviceId": route.logical_device_id,
                        "features": features,
                    })),
                })
            })?
    } else {
        payload
    };

    let payload = enforce_remote_runtime_proxy(app, user_id, route.device_type, method, payload)
        .await
        .map_err(|()| {
            CallFailure::Rpc(RuntimeRpcError {
                code: "runtime_proxy_config_failed".to_string(),
                message: "Failed to resolve cloud device proxy configuration".to_string(),
                retryable: Some(false),
                details: Some(json!({"deviceId": route.logical_device_id})),
            })
        })?;

    let personal_runtime_token = if let Some((user_name, expires_at)) = authenticated_login
        && !user_name.is_empty()
        && can_issue_personal_runtime_token(route.device_type, method, &payload)
        && expires_at > chrono::Utc::now().timestamp()
    {
        Some(
            wegent_identity::task_token::create_personal_runtime_token(
                app.auth, user_id, user_name,
            )
            .map_err(|_| CallFailure::Internal)?,
        )
    } else {
        None
    };
    let mut payload = payload;
    if personal_runtime_token.is_some() && method == RUNTIME_TASK_CREATE_METHOD {
        bind_personal_create_command(&mut payload, user_id);
    }
    let accepts_null_result = accepts_null_result(method, &payload);
    let mut request = runtime_request_envelope(method, payload, user_id, &route.runtime_device_id)
        .map_err(|message| CallFailure::Rpc(rpc_error("bad_request", message)))?;
    if matches!(
        method,
        "runtime.connections.temporary.approval.list"
            | "runtime.connections.temporary.approval.resolve"
    ) {
        if !authenticated_login.is_some_and(|(_, expiry)| expiry > chrono::Utc::now().timestamp())
            || !REMOTE_RUNTIME_DEVICE_TYPES.contains(&route.device_type)
        {
            return Err(CallFailure::Rpc(rpc_error(
                "permission_denied",
                "A signed-in owner must confirm the remote package",
            )));
        }
        request["connectionApprovalOwnerId"] = json!(user_id);
    }
    if let Some(token) = personal_runtime_token {
        request["personalRuntimeToken"] = Value::String(token);
    }
    if let Some(owner) = personal_device_read {
        let guarded_method = match method {
            "runtime.tasks.transcript" => Some("runtime.device_read.transcript"),
            "runtime.tasks.transcript.search" => Some("runtime.device_read.transcript.search"),
            _ => None,
        };
        if let Some(guarded_method) = guarded_method {
            request["method"] = json!(guarded_method);
            request["personalDeviceReadUserId"] = json!(owner);
        }
    }
    match grant {
        TaskGrant::ProjectRead => request["appTaskAccessScope"] = json!("project-session"),
        TaskGrant::StandInRole => request["appTaskAccessScope"] = json!("stand-in-role-task"),
        TaskGrant::AssistantShareDefinition => {
            request["appTaskAccessScope"] = json!("assistant-share-definition")
        }
        TaskGrant::StandInOwner => {
            request["appTaskAccessScope"] = json!("stand-in-owner");
            request["standInOwnerUserId"] = json!(user_id);
        }
        TaskGrant::Unscoped => {}
    }
    let ack = call_runtime_method_envelope(
        app.transport,
        user_id,
        &route.socket_id,
        request,
        normalized_timeout as u64,
    )
    .await
    .map_err(|error| {
        CallFailure::Rpc(classify_call_error(
            error,
            method,
            &route,
            normalized_timeout,
        ))
    })?;

    let result = decode_response(ack).map_err(CallFailure::Rpc)?;
    let result = project_runtime_result(
        result,
        method,
        route.response_device_id(),
        &route.logical_device_id,
        accepts_null_result,
    )
    .map_err(|error| CallFailure::Rpc(*error))?;
    Ok(match targeted_cancel {
        Some((address, _)) => app_cancel_receipt(&result, &address),
        None => result,
    })
}

fn app_message_cancel(
    payload: &Value,
    device_id: &str,
) -> Result<Option<(NormalizedAddress, String)>, &'static str> {
    let Some(message_id) = payload
        .get("clientUserMessageId")
        .or_else(|| payload.get("client_user_message_id"))
    else {
        return Ok(None);
    };
    let message_id = message_id
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or("clientUserMessageId must be a non-empty string")?;
    let task_id = ["taskId", "localTaskId", "local_task_id", "task_id"]
        .into_iter()
        .find_map(|key| payload.get(key).and_then(Value::as_str))
        .filter(|id| !id.trim().is_empty())
        .ok_or("taskId is required")?;
    let address = NormalizedAddress::new(
        device_id.to_owned(),
        payload["workspacePath"].as_str(),
        task_id,
        payload.get("runtimeHandle"),
    );
    Ok(Some((address, message_id.to_owned())))
}

fn app_cancel_receipt(result: &Value, address: &NormalizedAddress) -> Value {
    let failed = result["success"] == false;
    // Executor permission and transport errors have no task receipt.
    if failed && (result["accepted"].as_bool().is_none() || result["taskId"].as_str().is_none()) {
        return result.clone();
    }
    let task_id = result["taskId"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or(&address.task_id);
    let workspace_path = result["workspacePath"]
        .as_str()
        .filter(|value| !value.is_empty())
        .or(address.workspace_path.as_deref());
    let error = if failed {
        result["error"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or(Some("Runtime cancel failed"))
    } else {
        result["error"].as_str()
    };
    json!({
        "accepted": !failed && result.get("accepted").is_none_or(python_truthy),
        "taskId": task_id,
        "workspacePath": workspace_path,
        "error": error,
    })
}

/// Forward a scheduling hint received on an authenticated device session.
/// Ordinary account Runtime requests cannot invoke this method.
pub async fn relay_role_result_ready(
    app: &RuntimeRequestServices<'_>,
    user: i64,
    sender: [&str; 2],
    source_route: &str,
    task: &str,
    attempt: u64,
) {
    let Ok(route) = resolve_route(app, user, source_route).await else {
        return;
    };
    let payload = json!({"taskId": task, "userId": user, "attempt": attempt, "sender": sender});
    let method = runtime_rpc_policy::STAND_IN_ROLE_RESULT_READY_METHOD;
    let Ok(mut request) = runtime_request_envelope(method, payload, user, &route.runtime_device_id)
    else {
        return;
    };
    request["appTaskAccessScope"] = json!("stand-in-role-result-ready");
    let _ = call_runtime_method_envelope(app.transport, user, &route.socket_id, request, 3).await;
}

fn stand_in_owner_payload(method: &str, user_id: i64, payload: &Value) -> bool {
    match method {
        "runtime.stand_in.device_identity" => true,
        "runtime.tasks.get" => payload["taskId"]
            .as_str()
            .is_some_and(|task| task.starts_with(&format!("stand-in-chat-{user_id}-"))),
        "runtime.stand_in.conversation" => {
            payload["userId"].as_i64() == Some(user_id)
                && payload.get("scope").is_none()
                && payload["options"]["conversationScope"].is_null()
        }
        _ => payload["userId"].as_i64() == Some(user_id),
    }
}

fn accepts_null_result(method: &str, payload: &Value) -> bool {
    // Optional reads return null when there is no suggestion or no MCP App
    // associated with the source invocation.
    method == "runtime.stand_in.proposal.get"
        || (method == mcp_app_ownership::METHOD
            && (payload["method"].is_null() || payload["method"] == "discover"))
}

fn project_runtime_result(
    result: Value,
    method: &str,
    runtime_device_id: &str,
    logical_device_id: &str,
    accepts_null_result: bool,
) -> Result<Value, Box<RuntimeRpcError>> {
    if result.is_null() && accepts_null_result {
        return Ok(result);
    }
    let result = result.as_object().ok_or_else(|| {
        Box::new(RuntimeRpcError {
            code: "runtime_rpc_invalid_response".to_string(),
            message: "Runtime RPC returned an invalid response".to_string(),
            retryable: None,
            details: Some(json!({"deviceId": logical_device_id})),
        })
    })?;
    Ok(Value::Object(project_response_device_ids(
        result,
        method,
        runtime_device_id,
        logical_device_id,
    )))
}

fn role_task_source<'a>(
    method: &str,
    user_id: i64,
    payload: &'a Value,
) -> Result<Option<&'a str>, &'static str> {
    if payload["userId"].as_i64() != Some(user_id) {
        return Err("The role task owner must match the connected account");
    }
    if !matches!(
        method,
        STAND_IN_ROLE_START_METHOD | "runtime.stand_in.role_task.accept_cancel"
    ) {
        return Ok(None);
    }
    payload["intent"]["sourceRoute"]
        .as_str()
        .filter(|source| !source.trim().is_empty())
        .map(Some)
        .ok_or("A current owned source device is required")
}

fn can_issue_personal_runtime_token(
    device_type: DeviceType,
    method: &str,
    payload: &Value,
) -> bool {
    REMOTE_RUNTIME_DEVICE_TYPES.contains(&device_type)
        && matches!(
            method,
            "runtime.tasks.create"
                | "runtime.tasks.send"
                | "runtime.tasks.interrupt_and_send"
                | "runtime.tasks.rollback"
        )
        && payload
            .get("executionRequest")
            .or_else(|| payload.get("execution_request"))
            .is_some_and(|execution| {
                execution.is_object()
                    && ["origin", "cloudProjectId", "cloud_project_id"]
                        .iter()
                        .all(|key| execution[*key].is_null())
            })
        && [
            "origin",
            "cloudProjectId",
            "cloud_project_id",
            "wegentTeamId",
            "wegent_team_id",
        ]
        .iter()
        .all(|key| payload[*key].is_null())
}

fn bind_personal_create_command(payload: &mut Value, user_id: i64) {
    if payload.get("commandId").is_some()
        || payload["schemaVersion"] != 2
        || payload["runtime"] != "codex"
        || payload["ephemeral"] == true
        || !payload["initialGoal"].is_null()
        || !payload["initialSupervisor"].is_null()
        || !payload["taskId"].as_str().is_some_and(|id| !id.is_empty())
    {
        return;
    }
    let Some(command_id) = payload["clientUserMessageId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 256 && id.trim() == *id)
        .map(str::to_owned)
    else {
        return;
    };
    let request_key = if payload.get("executionRequest").is_some() {
        "executionRequest"
    } else {
        "execution_request"
    };
    let Some(request) = payload[request_key].as_object_mut() else {
        return;
    };
    if request
        .get("automation_info")
        .is_some_and(|value| !value.is_null())
    {
        return;
    }
    request.insert("user_id".into(), json!(user_id));
    payload["commandId"] = json!(command_id);
}

fn runtime_request_envelope(
    method: &str,
    mut payload: Value,
    user_id: i64,
    runtime_device_id: &str,
) -> Result<Value, &'static str> {
    if !matches!(
        method,
        "runtime.tasks.create"
            | "runtime.tasks.send"
            | "runtime.tasks.rollback"
            | "runtime.tasks.interrupt_and_send"
    ) {
        return Ok(json!({"method":method,"payload":payload}));
    }
    let execution = payload.get("executionRequest");
    if execution.is_some_and(|value| !value.is_object()) {
        return Err("executionRequest must be an object");
    }
    let config = execution.and_then(|value| value.get("model_config"));
    if config.is_some_and(|value| !value.is_object()) {
        return Err("model_config must be an object");
    }
    let Some(config) = config
        .filter(|value| value["wework_model_kind"] == "model-interface")
        .cloned()
    else {
        return Ok(json!({"method":method,"payload":payload}));
    };
    let identifier = |object: &Value, key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let mut task_id = identifier(&payload, "taskId").or_else(|| identifier(&payload, "task_id"));
    if task_id.is_none() {
        if let Some(address) = payload.get("address") {
            if !address.is_object() {
                return Err("address must be an object");
            }
            task_id = identifier(address, "taskId").or_else(|| identifier(address, "task_id"));
        }
        if task_id.is_none() && method == "runtime.tasks.create" {
            let id = format!("remote-task-{}", super::runtime_request::uuid4());
            payload["taskId"] = json!(id);
            task_id = Some(id);
        }
    }
    let client_command = identifier(&payload, "commandId");
    let generated_command = client_command.is_none();
    let command_id = client_command
        .unwrap_or_else(|| format!("remote-command-{}", super::runtime_request::uuid4()));
    payload["commandId"] = json!(command_id);
    Ok(json!({
        "method":method, "payload":payload,
        "modelBinding":{
            "kind":"submitted_interface", "actorUserId":user_id, "deviceId":runtime_device_id,
            "taskId":task_id, "commandId":command_id, "modelConfig":config,
            "generatedCommandId":generated_command,
        },
    }))
}

/// `_classify_rpc_error`: the acknowledgement failure categories the transport
/// can distinguish here are the expiry and the closed subscriber.
fn classify_call_error(
    error: RuntimeCallError,
    method: &str,
    route: &Route,
    normalized_timeout: i64,
) -> RuntimeRpcError {
    let acknowledgement_seconds = normalized_timeout + SOCKET_ACK_GRACE_SECONDS;
    let logical_device_id = &route.logical_device_id;
    let code = match error {
        RuntimeCallError::Timeout => {
            return RuntimeRpcError {
                code: "runtime_rpc_timeout".to_string(),
                message: format!(
                    "Runtime RPC '{method}' timed out after {acknowledgement_seconds} seconds \
                     waiting for device '{logical_device_id}'."
                ),
                retryable: Some(true),
                details: Some(json!({"deviceId": logical_device_id})),
            };
        }
        RuntimeCallError::Closed => "connection closed".to_string(),
        RuntimeCallError::Unavailable(reason) => reason,
        RuntimeCallError::Decode => {
            return rpc_error(
                "runtime_rpc_invalid_response",
                "Runtime RPC returned an unreadable payload",
            );
        }
    };
    RuntimeRpcError {
        code: "runtime_rpc_failed".to_string(),
        message: format!("Runtime RPC '{method}' failed: {code}"),
        retryable: Some(false),
        details: Some(json!({"deviceId": logical_device_id})),
    }
}

/// `_decode_response`: a large executor response may be carried as the
/// `gzip+base64+json` envelope.
#[allow(clippy::result_large_err)]
fn decode_response(result: Value) -> Result<Value, RuntimeRpcError> {
    let Some(object) = result.as_object() else {
        return Ok(result);
    };
    if object.get(RUNTIME_RPC_ENCODING_KEY).and_then(Value::as_str)
        != Some(RUNTIME_RPC_COMPRESSED_ENCODING)
    {
        return Ok(result);
    }
    let payload = object
        .get("payload")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            rpc_error(
                "runtime_rpc_invalid_response",
                "Runtime RPC returned an invalid compressed payload",
            )
        })?;
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(payload.as_bytes())
        .map_err(|_| unreadable_payload())?;
    let mut decoded = Vec::new();
    flate2::read::MultiGzDecoder::new(compressed.as_slice())
        .read_to_end(&mut decoded)
        .map_err(|_| unreadable_payload())?;
    serde_json::from_slice(&decoded).map_err(|_| unreadable_payload())
}

fn unreadable_payload() -> RuntimeRpcError {
    rpc_error(
        "runtime_rpc_invalid_response",
        "Runtime RPC returned an unreadable payload",
    )
}

/// `_project_response_device_ids`: keep external Runtime responses on the
/// stable logical device identity. `runtime.worktrees.*` responses also carry
/// nested device identities.
fn project_response_device_ids(
    result: &Map<String, Value>,
    method: &str,
    runtime_device_id: &str,
    logical_device_id: &str,
) -> Map<String, Value> {
    let mut projected = result.clone();
    project_flat_device_ids(&mut projected, runtime_device_id, logical_device_id);
    if method == "runtime.stand_in.personal.get"
        && projected.get("executionDeviceId").and_then(Value::as_str) == Some(runtime_device_id)
    {
        projected.insert("executionDeviceId".into(), json!(logical_device_id));
    }
    if !method.starts_with("runtime.worktrees.") && method != "runtime.archived_conversations.list"
    {
        return projected;
    }
    for value in projected.values_mut() {
        project_nested_device_ids(value, runtime_device_id, logical_device_id);
    }
    projected
}

fn project_flat_device_ids(
    object: &mut Map<String, Value>,
    runtime_device_id: &str,
    logical_device_id: &str,
) {
    for key in ["deviceId", "device_id"] {
        if object.get(key).and_then(Value::as_str) == Some(runtime_device_id) {
            object.insert(
                key.to_string(),
                Value::String(logical_device_id.to_string()),
            );
        }
    }
}

/// `_project_nested_device_ids`.
fn project_nested_device_ids(value: &mut Value, runtime_device_id: &str, logical_device_id: &str) {
    match value {
        Value::Array(items) => {
            for item in items {
                project_nested_device_ids(item, runtime_device_id, logical_device_id);
            }
        }
        Value::Object(object) => {
            for (key, item) in object.iter_mut() {
                if matches!(key.as_str(), "deviceId" | "device_id")
                    && item.as_str() == Some(runtime_device_id)
                {
                    *item = Value::String(logical_device_id.to_string());
                    continue;
                }
                project_nested_device_ids(item, runtime_device_id, logical_device_id);
            }
        }
        _ => {}
    }
}

/// `encode_runtime_rpc_response`: compress a large browser-facing Runtime RPC
/// result for Socket.IO.
#[allow(clippy::result_large_err)]
pub(crate) fn encode_response(response: Value, method: &str) -> Result<Value, RuntimeRpcError> {
    let raw = serde_json::to_vec(&response).map_err(|error| {
        tracing::error!(%error, method, "runtime RPC response serialization failed");
        unreadable_payload()
    })?;
    if raw.len() <= COMPRESSION_THRESHOLD_BYTES {
        return Ok(response);
    }
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    encoder.write_all(&raw).map_err(|error| {
        tracing::error!(%error, method, "runtime RPC response compression failed");
        unreadable_payload()
    })?;
    let compressed = encoder.finish().map_err(|error| {
        tracing::error!(%error, method, "runtime RPC response compression failed");
        unreadable_payload()
    })?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&compressed);
    let envelope = json!({
        RUNTIME_RPC_ENCODING_KEY: RUNTIME_RPC_COMPRESSED_ENCODING,
        "payload": encoded,
        "rawBytes": raw.len(),
        "compressedBytes": compressed.len(),
    });
    let envelope_bytes = serde_json::to_vec(&envelope)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if envelope_bytes > MAX_ENCODED_BYTES {
        return Err(rpc_error(
            "runtime_rpc_response_too_large",
            "Runtime RPC response exceeded the Socket.IO payload limit",
        ));
    }
    tracing::info!(
        method,
        raw_bytes = raw.len(),
        compressed_bytes = compressed.len(),
        encoded_bytes = envelope_bytes,
        "runtime RPC response compressed for Wework"
    );
    Ok(envelope)
}

/// `FEATURE_FIELDS`: the payload field whose use requires each create feature.
const FEATURE_FIELDS: [(&str, &str); 7] = [
    ("attachments", "attachments"),
    ("goal", "initialGoal"),
    ("permissionMode", "runtimePermissionMode"),
    ("projectPlugins", "projectPlugins"),
    ("standaloneWorkspace", "standaloneChatWorkspace"),
    ("supervisor", "initialSupervisor"),
    ("workspaceInheritance", "workspaceSourceTask"),
];

/// `negotiate_runtime_task_create_payload`: select V2 or a lossless V1
/// representation for one connected Runtime. The failure carries the
/// unsupported feature names in the source's fixed order.
fn negotiate_runtime_task_create_payload(
    payload: Value,
    runtime_features: Option<&Value>,
) -> Result<Value, Vec<String>> {
    let requested_version = payload
        .get("schemaVersion")
        .and_then(positive_int)
        .unwrap_or(1);
    if requested_version == 1 {
        return Ok(without_schema_version(payload));
    }
    let protocol = runtime_features
        .and_then(|features| features.get("runtimeTaskCreate"))
        .filter(|value| value.is_object());
    let supported_versions = supported_versions(protocol);
    let advertised_features = advertised_features(protocol);
    let required_features = required_features(&payload);

    if supported_versions.contains(&2) {
        let unsupported: Vec<String> = required_features
            .iter()
            .filter(|feature| advertised_features.get(*feature) == Some(&Value::Bool(false)))
            .cloned()
            .collect();
        if !unsupported.is_empty() {
            return Err(unsupported);
        }
        return Ok(payload);
    }
    if !required_features.is_empty() {
        return Err(required_features);
    }
    if !supported_versions.is_empty() && !supported_versions.contains(&1) {
        return Err(vec!["schemaVersion:2".to_string()]);
    }
    Ok(without_schema_version(payload))
}

/// `_supported_versions`.
fn supported_versions(protocol: Option<&Value>) -> Vec<i64> {
    protocol
        .and_then(|protocol| protocol.get("schemaVersions"))
        .and_then(Value::as_array)
        .map(|versions| versions.iter().filter_map(positive_int).collect())
        .unwrap_or_default()
}

/// `_advertised_features`.
fn advertised_features(protocol: Option<&Value>) -> Map<String, Value> {
    protocol
        .and_then(|protocol| protocol.get("features"))
        .and_then(Value::as_object)
        .map(|features| {
            features
                .iter()
                .filter(|(_, value)| value.is_boolean())
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// `_required_features`.
fn required_features(payload: &Value) -> Vec<String> {
    let mut required: Vec<String> = FEATURE_FIELDS
        .iter()
        .filter(|(_, field)| field_is_used(payload, field))
        .map(|(feature, _)| (*feature).to_string())
        .collect();
    if uses_skills(payload) {
        required.push("skills".to_string());
    }
    if uses_worktree(payload) {
        required.push("worktree".to_string());
    }
    required
}

/// `_field_is_used`: present and not `None`, `False`, `[]` or `{}`.
fn field_is_used(payload: &Value, field: &str) -> bool {
    match payload.get(field) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(object)) => !object.is_empty(),
        Some(_) => true,
    }
}

/// `_uses_skills`.
fn uses_skills(payload: &Value) -> bool {
    payload
        .get("executionRequest")
        .filter(|request| request.is_object())
        .is_some_and(|request| field_is_used(request, "preload_skills"))
}

/// `_uses_worktree`.
fn uses_worktree(payload: &Value) -> bool {
    payload
        .get("execution")
        .filter(|execution| execution.is_object())
        .and_then(|execution| execution.get("workspace"))
        .filter(|workspace| workspace.is_object())
        .and_then(|workspace| workspace.get("source"))
        .and_then(Value::as_str)
        == Some("git_worktree")
}

/// `_without_schema_version`.
fn without_schema_version(payload: Value) -> Value {
    let Value::Object(mut object) = payload else {
        return payload;
    };
    object.remove("schemaVersion");
    object.remove("schema_version");
    Value::Object(object)
}

/// `_positive_int`: a non-boolean integer of at least one.
fn positive_int(value: &Value) -> Option<i64> {
    value.as_i64().filter(|value| *value >= 1)
}

/// `_enforce_remote_runtime_proxy`: cloud and remote model configurations use
/// the account proxy unless the backend owns the model gateway.
async fn enforce_remote_runtime_proxy(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    device_type: DeviceType,
    method: &str,
    mut payload: Value,
) -> Result<Value, ()> {
    if !needs_account_runtime_proxy(device_type, method, &payload) {
        return Ok(payload);
    }
    let proxy_url = app
        .proxy
        .execution_proxy_url(app.mysql, i32::try_from(user_id).map_err(|_| ())?)
        .await
        .ok_or(())?;
    apply_runtime_proxy(&mut payload, &proxy_url);
    tracing::info!(
        user_id,
        method,
        configured = !proxy_url.is_empty(),
        "runtime RPC account proxy policy applied"
    );
    Ok(payload)
}

fn needs_account_runtime_proxy(device_type: DeviceType, method: &str, payload: &Value) -> bool {
    REMOTE_RUNTIME_DEVICE_TYPES.contains(&device_type)
        && RUNTIME_MODEL_CONFIG_METHODS.contains(&method)
        && next_payload_has_model_configs(payload)
}

/// `if not model_configs`: whether any model configuration is addressable.
fn next_payload_has_model_configs(payload: &Value) -> bool {
    match payload {
        Value::Array(items) => items.iter().any(next_payload_has_model_configs),
        Value::Object(object) => object.iter().any(|(key, item)| {
            if RUNTIME_MODEL_CONFIG_KEYS.contains(&key.as_str()) && item.is_object() {
                return true;
            }
            next_payload_has_model_configs(item)
        }),
        _ => false,
    }
}

/// `_runtime_model_configs` over `_set_runtime_proxy`: apply the proxy to every
/// `model_config`/`modelConfig` object without descending into it.
fn apply_runtime_proxy(payload: &mut Value, proxy_url: &str) {
    walk_model_configs(payload, &mut |model_config| {
        set_runtime_proxy(model_config, proxy_url)
    });
}

fn walk_model_configs(value: &mut Value, apply: &mut impl FnMut(&mut Map<String, Value>)) {
    match value {
        Value::Array(items) => {
            for item in items {
                walk_model_configs(item, apply);
            }
        }
        Value::Object(object) => {
            for (key, item) in object.iter_mut() {
                if RUNTIME_MODEL_CONFIG_KEYS.contains(&key.as_str())
                    && let Value::Object(model_config) = item
                {
                    apply(model_config);
                    continue;
                }
                walk_model_configs(item, apply);
            }
        }
        _ => {}
    }
}

/// `_set_runtime_proxy`.
fn set_runtime_proxy(model_config: &mut Map<String, Value>, proxy_url: &str) {
    let proxy_url = if uses_backend_model_gateway(model_config) {
        ""
    } else {
        proxy_url
    };
    model_config.remove("proxy_url");
    model_config.remove("proxyUrl");
    if proxy_url.is_empty() {
        model_config.remove("proxy");
    } else {
        model_config.insert("proxy".to_string(), json!({"url": proxy_url}));
    }

    let runtime_config = model_config
        .remove("runtimeConfig")
        .filter(Value::is_object)
        .or_else(|| {
            model_config
                .get("runtime_config")
                .filter(|v| v.is_object())
                .cloned()
        })
        .unwrap_or_else(|| json!({}));
    let mut runtime_config = runtime_config.as_object().cloned().unwrap_or_default();
    let mut codex = runtime_config
        .get("codex")
        .filter(|value| value.is_object())
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    codex.insert("use_proxy".to_string(), Value::Bool(!proxy_url.is_empty()));
    codex.insert(
        "proxy_configured".to_string(),
        Value::Bool(!proxy_url.is_empty()),
    );
    runtime_config.insert("codex".to_string(), Value::Object(codex));
    model_config.insert("runtime_config".to_string(), Value::Object(runtime_config));
}

/// `_uses_backend_model_gateway`: the backend already owns the provider
/// connection, so device traffic must not use the account proxy.
fn uses_backend_model_gateway(model_config: &Map<String, Value>) -> bool {
    let Some(headers) = model_config
        .get("default_headers")
        .filter(|v| v.is_object())
    else {
        return false;
    };
    let Some(base_url) = model_config
        .get("base_url")
        .filter(|value| python_truthy(value))
        .or_else(|| {
            model_config
                .get("baseUrl")
                .filter(|value| python_truthy(value))
        })
        .and_then(Value::as_str)
    else {
        return false;
    };
    url_path(base_url).is_some_and(|path| path == MODEL_GATEWAY_PATH)
        && headers.as_object().is_some_and(|headers| {
            headers
                .keys()
                .any(|key| key.to_lowercase() == "x-wegent-model-type")
        })
}

/// `urlsplit(base_url).path.rstrip("/")`; `None` is the source's `ValueError`.
fn url_path(base_url: &str) -> Option<String> {
    let after_scheme = match base_url.split_once("://") {
        Some((_, rest)) => rest,
        None => base_url,
    };
    // A URL without an authority (`//host/path`) keeps the source's split.
    let path = match after_scheme.find('/') {
        Some(index) => &after_scheme[index..],
        None => return Some(String::new()),
    };
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let trimmed = path.trim_end_matches('/');
    // `urlsplit` rejects a netloc that cannot be parsed; the relay only ever
    // sees absolute model base URLs, so an empty result stays the root path.
    Some(if trimmed.is_empty() {
        String::new()
    } else {
        trimmed.to_string()
    })
}

#[cfg(test)]
#[path = "runtime_rpc_tests.rs"]
mod tests;
