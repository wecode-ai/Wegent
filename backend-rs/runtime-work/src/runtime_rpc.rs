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

use crate::device_identity::{DeviceType, identity_from_device, resolve_session_device};
use crate::device_online_state::read_online_state;
use crate::{
    RuntimeCallError, RuntimeRequestServices, call_runtime_method_envelope,
    runtime_instance_matches,
};

use super::mcp_app_ownership;
use super::runtime_rpc_policy::{self, STAND_IN_ROLE_START_METHOD, TaskGrant, TaskScope};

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
const RUNTIME_MODEL_CONFIG_METHODS: [&str; 11] = [
    "runtime.text.generate",
    "runtime.text.predict_reply",
    "runtime.tasks.create",
    "runtime.tasks.send",
    CREATE_FROM_INTENT,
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
pub(crate) const CREATE_FROM_INTENT: &str = "runtime.tasks.create_from_intent";
pub(crate) const RUNTIME_TASK_CREATE_METHOD: &str = "runtime.tasks.create";
/// `__runtimeRpcEncoding`'s browser-visible proxy path.
const MODEL_GATEWAY_PATH: &str = "/api/runtime-work/llm-responses-proxy";

/// One `RuntimeRpcError`: the stable failure the relay renders as an app-IPC
/// error acknowledgement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeRpcError {
    pub code: String,
    pub message: String,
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
    resolve_route_with_control(app, user_id, submitted_device_id, false)
        .await
        .map_err(|error| *error)
}

async fn resolve_route_with_control(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    submitted_device_id: &str,
    subscription_control: bool,
) -> Result<Route, Box<CallFailure>> {
    let device = resolve_session_device(app.mysql, user_id, submitted_device_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, user_id, "runtime route identity read failed");
            CallFailure::Internal
        })?;
    let identity = match device {
        Some(device) if subscription_control => {
            Some(device.control_identity().ok_or_else(|| {
                CallFailure::Rpc(rpc_error(
                    "remote_control_disabled",
                    REMOTE_CONTROL_DISABLED_MESSAGE,
                ))
            })?)
        }
        Some(device) => identity_from_device(&device),
        None => None,
    };
    let Some(identity) = identity else {
        return Err(Box::new(CallFailure::Rpc(rpc_route_error(
            "device_not_found",
            "Device not found, access denied, or ambiguous historical identity; \
             select a specific device",
            false,
            submitted_device_id,
        ))));
    };
    online_route(app, user_id, identity).await
}

pub(crate) async fn online_route(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    identity: crate::device_identity::RuntimeRouteIdentity,
) -> Result<Route, Box<CallFailure>> {
    let online =
        read_online_state::<Value>(app.transport.redis, user_id, &identity.runtime_device_id)
            .await
            .map_err(|_| CallFailure::Internal)?;
    let device = &identity.logical_device_id;
    let unavailable = |code: &str, reason: &str| {
        let message = format!("Device '{device}' {reason}");
        Box::new(CallFailure::Rpc(rpc_route_error(
            code, message, true, device,
        )))
    };
    let Some(Value::Object(online)) = online else {
        return Err(unavailable("device_offline", "is offline"));
    };
    let Some(socket_id) = online
        .get("socket_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|socket_id| !socket_id.is_empty())
    else {
        return Err(unavailable(
            "runtime_route_missing",
            "has no current Runtime socket",
        ));
    };
    if !runtime_instance_matches(&identity.runtime_instance_id, &online) {
        return Err(unavailable(
            "runtime_route_missing",
            "reported a stale Runtime route",
        ));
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
        TaskScope::for_read(allow_app_device_task_reading),
        authenticated_login,
        None,
        false,
        false,
    )
    .await
}

/// Send only the server-built answer to the task recorded at IM delivery.
/// Never derive this scope from a field on a public RPC or HTTP request.
pub async fn send_im_question_answer(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    address: &Value,
    payload: Value,
) -> Result<Value, Box<CallFailure>> {
    let device = address["deviceId"].as_str().ok_or(CallFailure::Internal)?;
    if address["taskId"].as_str().is_none_or(str::is_empty)
        || payload["taskId"] != address["taskId"]
        || payload["deviceId"] != device
    {
        return Err(CallFailure::Internal.into());
    }
    call_with_device_read(
        app,
        user_id,
        device,
        "runtime.tasks.send",
        payload,
        600,
        TaskScope::ImQuestionAnswer,
        None,
        None,
        false,
        false,
    )
    .await
    .map_err(Box::new)
}

#[allow(clippy::result_large_err, clippy::too_many_arguments)]
pub(super) async fn call_with_device_read(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    submitted_device_id: &str,
    method: &str,
    payload: Value,
    timeout_seconds: i64,
    scope: TaskScope,
    authenticated_login: Option<(&str, i64)>,
    personal_device_read: Option<i64>,
    compiled_continuation: bool,
    via_control_task: bool,
) -> Result<Value, CallFailure> {
    let subscription_control =
        wegent_devices::device_command::ObservationCommand::is_subscription_method(method);
    let route = resolve_route_with_control(app, user_id, submitted_device_id, subscription_control)
        .await
        .map_err(|error| *error)?;
    call_routed(
        app,
        user_id,
        route,
        method,
        payload,
        timeout_seconds,
        scope,
        authenticated_login,
        personal_device_read,
        compiled_continuation,
        via_control_task,
    )
    .await
}

#[allow(clippy::result_large_err, clippy::too_many_arguments)]
pub(super) async fn call_routed(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    route: Route,
    method: &str,
    payload: Value,
    timeout_seconds: i64,
    scope: TaskScope,
    authenticated_login: Option<(&str, i64)>,
    personal_device_read: Option<i64>,
    compiled_continuation: bool,
    via_control_task: bool,
) -> Result<Value, CallFailure> {
    let normalized_timeout = normalize_timeout(timeout_seconds);
    if method == "runtime.tasks.permissions.set" && payload["userId"].as_i64() != Some(user_id) {
        return Err(CallFailure::Rpc(rpc_error(
            "permission_denied",
            "The requested owner must match the connected account",
        )));
    }

    let consent = scope.consent_method(method, compiled_continuation);
    let grant = scope.authorize(&route, consent, &payload).ok_or_else(|| {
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

    let payload = if matches!(method, RUNTIME_TASK_CREATE_METHOD | CREATE_FROM_INTENT) {
        payload::negotiate_create(method, payload, route.online.get("runtime_features")).map_err(
            |features| {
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
            },
        )?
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

    let personal_identity = authenticated_login.filter(|(name, expires)| {
        !name.is_empty()
            && *expires > chrono::Utc::now().timestamp()
            && can_issue_personal_runtime_token(route.device_type, method, &payload, user_id)
    });
    let mut payload = payload;
    if method == "runtime.stand_in.personal.save"
        && let Some(settings) = payload.get_mut("settings").and_then(Value::as_object_mut)
    {
        route_stand_in_settings_device(
            settings,
            &route.logical_device_id,
            route.response_device_id(),
        );
    }
    if personal_identity.is_some() && method == RUNTIME_TASK_CREATE_METHOD {
        let task = runtime_task_id(&payload)
            .unwrap_or_else(|| format!("remote-task-{}", super::runtime_request::uuid4()));
        payload["taskId"] = json!(task);
        bind_personal_create_command(&mut payload, user_id);
    }
    let accepts_null_result = accepts_null_result(method, &payload);
    let mut request = runtime_request_envelope(method, payload, user_id, &route.runtime_device_id)
        .map_err(|message| CallFailure::Rpc(rpc_error("bad_request", message)))?;
    if matches!(method, RUNTIME_TASK_CREATE_METHOD | CREATE_FROM_INTENT)
        && let Some(token) = request["payload"]["executionRequest"]["auth_token"].as_str()
        && crate::require_personal_control(
            app.auth,
            user_id.try_into().map_err(|_| CallFailure::Internal)?,
            true,
            Some(token),
        )
        .is_ok()
    {
        request["personalRuntimeControl"] = json!(true);
        request["personalRuntimeContinuationUserId"] = json!(user_id);
    }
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
    if let Some((name, expires)) = personal_identity {
        let payload = &request["payload"];
        let task = if method == "runtime.stand_in.conversation" {
            match payload["roleId"].as_str() {
                Some(role) => format!("stand-in-chat-{user_id}-role-{role}"),
                None => format!("stand-in-chat-{user_id}-primary"),
            }
        } else {
            runtime_task_id(payload).unwrap_or_default()
        };
        let identity = wegent_identity::task_token::RuntimeIdentity::personal(
            user_id,
            &route.runtime_device_id,
            task,
            method == "runtime.stand_in.conversation",
        );
        let token = identity
            .issue(app.auth, name, expires)
            .map_err(|_| CallFailure::Internal)?;

        request["personalRuntimeToken"] = Value::String(token);
        request["personalRuntimeUserId"] = json!(identity.actor);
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
    if via_control_task && method == "runtime.tasks.send" {
        request["personalRuntimeControl"] = json!(true);
        request["personalRuntimeContinuationUserId"] = json!(user_id);
    }
    if compiled_continuation
        && matches!(
            method,
            "runtime.tasks.send" | "runtime.tasks.interrupt_and_send"
        )
    {
        request["compiledContinuation"] =
            json!({"actorUserId":user_id,"taskId":request["payload"]["taskId"]});
    }
    match grant {
        TaskGrant::ProjectRead | TaskGrant::ImQuestionAnswer => {
            request["appTaskAccessScope"] = json!("project-session")
        }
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
    project_runtime_result(
        result,
        method,
        route.response_device_id(),
        &route.logical_device_id,
        accepts_null_result,
    )
    .map_err(|error| CallFailure::Rpc(*error))
}

/// Backend-only read after environment visibility has been checked. App
/// devices also allow this method, without granting arbitrary remote control.
#[allow(clippy::result_large_err)]
pub async fn runner_catalog(
    state: &crate::RuntimeWorkState,
    user: i64,
    device: &str,
) -> Result<Value, CallFailure> {
    let app = crate::runtime_work_http::services(state);
    let route = resolve_route(&app, user, device).await?;
    let method = "runtime.runner.catalog";
    let request = serde_json::json!({"method":method,"payload":{"backendReport":true}});
    let ack = call_runtime_method_envelope(app.transport, user, &route.socket_id, request, 30)
        .await
        .map_err(|e| CallFailure::Rpc(classify_call_error(e, method, &route, 30)))?;
    decode_response(ack).map_err(CallFailure::Rpc)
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
        method if runtime_rpc_policy::stand_in_calendar_method(method) => true,
        method if runtime_rpc_policy::stand_in_device_method(method) => {
            payload
                .get("userId")
                .is_none_or(|owner| owner.as_i64() == Some(user_id))
                && (!method.starts_with("runtime.local_connector_auth.")
                    || matches!(payload["pluginKey"].as_str(), Some("github" | "gitlab")))
        }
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
    user_id: i64,
) -> bool {
    if method == "runtime.stand_in.conversation" {
        return REMOTE_RUNTIME_DEVICE_TYPES.contains(&device_type)
            && user_id > 0
            && payload["resolveOnly"] != true
            && stand_in_owner_payload(method, user_id, payload);
    }
    let execution = payload
        .get("executionRequest")
        .unwrap_or(&payload["execution_request"]);
    let origin = &execution["origin"];
    let group = execution["task_data"]["project_group_execution"] == true
        || origin["dispatch_kind"] == "collaboration_group"
        || origin["collaboration_dispatch_execution_id"]
            .as_i64()
            .is_some_and(|id| id > 0)
        || origin
            .get("dispatchId")
            .or_else(|| origin.get("dispatch_id"))
            .and_then(Value::as_str)
            .is_some_and(|id| id.starts_with("collaboration-group:"));
    REMOTE_RUNTIME_DEVICE_TYPES.contains(&device_type)
        && matches!(
            method,
            "runtime.tasks.create"
                | "runtime.tasks.send"
                | "runtime.tasks.interrupt_and_send"
                | "runtime.tasks.rollback"
        )
        && execution.is_object()
        && if group {
            execution["user_id"].as_i64() == Some(user_id)
        } else {
            let allowed_origin = |value: &Value| {
                value.is_null()
                    || (method != RUNTIME_TASK_CREATE_METHOD
                        && user_id > 0
                        && value["type"] == "stand_in_identity"
                        && value["userId"] == user_id
                        && value["conversationScope"].is_null()
                        && runtime_task_id(payload)
                            .is_some_and(|id| id.starts_with(&format!("stand-in-chat-{user_id}-"))))
            };
            allowed_origin(origin)
                && allowed_origin(&payload["origin"])
                && ["cloudProjectId", "cloud_project_id"]
                    .iter()
                    .all(|key| execution[*key].is_null())
                && [
                    "cloudProjectId",
                    "cloud_project_id",
                    "wegentTeamId",
                    "wegent_team_id",
                ]
                .iter()
                .all(|key| payload[*key].is_null())
        }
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

fn runtime_task_id(payload: &Value) -> Option<String> {
    let read = |object: &Value| {
        ["taskId", "task_id"]
            .into_iter()
            .find_map(|key| match &object[key] {
                Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
                Value::Number(value) => Some(value.to_string()),
                _ => None,
            })
    };
    read(payload).or_else(|| read(&payload["address"]))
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
    let mut task_id = runtime_task_id(&payload);
    if task_id.is_none() && payload.get("address").is_some_and(|v| !v.is_object()) {
        return Err("address must be an object");
    }
    if task_id.is_none() && method == RUNTIME_TASK_CREATE_METHOD {
        let id = format!("remote-task-{}", super::runtime_request::uuid4());
        payload["taskId"] = json!(id);
        task_id = Some(id);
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
    if matches!(
        method,
        "runtime.stand_in.personal.get" | "runtime.stand_in.personal.save"
    ) {
        route_stand_in_settings_device(&mut projected, runtime_device_id, logical_device_id);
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

/// Translate only device references belonging to this Runtime route.
fn route_stand_in_settings_device(settings: &mut Map<String, Value>, from: &str, to: &str) {
    fn remap(settings: &mut Map<String, Value>, from: &str, to: &str) {
        if settings.get("executionDeviceId").and_then(Value::as_str) == Some(from) {
            settings.insert("executionDeviceId".into(), json!(to));
        }
    }
    remap(settings, from, to);
    if let Some(roles) = settings.get_mut("roles").and_then(Value::as_array_mut) {
        for role in roles.iter_mut().filter_map(Value::as_object_mut) {
            remap(role, from, to);
        }
    }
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

#[path = "runtime_rpc_payload.rs"]
mod payload;
use payload::enforce_remote_runtime_proxy;
pub use payload::{apply_runtime_proxy, has_runtime_model_configs};
#[cfg(test)]
use payload::{needs_account_runtime_proxy, set_runtime_proxy, url_path};

#[cfg(test)]
#[path = "runtime_rpc_tests.rs"]
mod tests;
