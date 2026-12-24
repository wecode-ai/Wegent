// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/runtime-work` — the Wework runtime workbench tree.
//!
//! Mirrors `app.api.endpoints.runtime_work.list_runtime_work_endpoint` and
//! `runtime_work_service.list_runtime_work`:
//!
//! 1. `device_service.get_all_devices` — the `/api/devices` listing with its
//!    per-provider `kinds` reads, Redis online reads, and
//!    `executor:latest_version` lookups;
//! 2. `_list_online_runtime_workspaces` fans `runtime.tasks.list` out to every
//!    online/busy device through `runtime_rpc_service.call`: resolve the owned
//!    device routes (one owner-scoped alias query plus each device’s
//!    strict Redis online read), reject App devices
//!    (`remote_control_is_enabled`), then publish the Socket.IO Redis-adapter
//!    `runtime:rpc` emit and await its acknowledgement (30 s timeout plus the
//!    5 s ack grace);
//! 3. the per-device workspace listings are merged by
//!    `(owner_device_id, workspace_path, owner_project_key)`, ordered by device rank, the
//!    workspace order reported by the device, and the lowercased path, then
//!    rendered as `projects` and `chats`.
//!
//! A device failure (route, offline, timeout, invalid payload, or a task that
//! fails pydantic validation) drops that device's contribution instead of
//! failing the request, exactly like the source's
//! `asyncio.gather(return_exceptions=True)` fan-out.

use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

use base64::Engine as _;
use brz_json::adapters::python_truthy;
use brz_redis::Redis as _;
use serde_json::{Map, Value, json};
use wegent_socket_events::callback_sequencer::is_role_verification_method;

use crate::RuntimeWorkState;
use crate::auth::SessionUser;
use crate::device_identity::{
    DeviceType as RouteDeviceType, RuntimeRouteIdentity, owned_runtime_routes,
};
use crate::device_online_state::read_online_state;
use crate::devices::{DeviceItem, list_all_devices};
use crate::http_compat::FastApiError;
use crate::py_json::python_dumps;
use crate::runtime_work_projection::{
    RuntimeDeviceWorkspace, RuntimeProjectRef, RuntimeProjectWork, RuntimeWorkListResponse,
    WorkspaceEntry, WorkspaceGroups, WorkspaceListing, project_workspaces, runtime_device_order,
    runtime_workspace_kind_fields_from_tasks, workspace_order_key,
};
use crate::socketio_emit::{SOCKETIO_CHANNEL, emit_message_with_callback};

/// Borrowed transport handles for the workbench and other Runtime callers.
#[derive(Clone, Copy)]
pub struct RuntimeRpcServices<'a> {
    pub redis: Option<&'a brz_redis::RedisService>,
    pub publish_redis: Option<&'a brz_redis::RedisService>,
    pub socketio_rpc: Option<&'a crate::socketio_rpc::SocketIoRpc>,
}

impl<'a> From<&'a wegent_devices::DevicesState> for RuntimeRpcServices<'a> {
    fn from(state: &'a wegent_devices::DevicesState) -> Self {
        Self {
            redis: state.redis.as_ref(),
            publish_redis: state.socketio_publisher(),
            socketio_rpc: state.socketio_rpc.as_deref(),
        }
    }
}

/// `RUNTIME_LIST_TIMEOUT_SECONDS`.
const RUNTIME_LIST_TIMEOUT_SECONDS: u64 = 30;
/// `SOCKET_ACK_GRACE_SECONDS` added to the `sio.call` budget.
pub(crate) const SOCKET_ACK_GRACE_SECONDS: u64 = 5;
/// `LOCAL_EXECUTOR_NAMESPACE`.
pub(crate) const LOCAL_EXECUTOR_NAMESPACE: &str = "/local-executor";
/// The adapter event carrying a `runtime:rpc` request.
pub(crate) const RUNTIME_RPC_EVENT: &str = "runtime:rpc";
/// `runtime_rpc_service.call(method="runtime.tasks.list", payload={})`.
const RUNTIME_TASKS_LIST_METHOD: &str = "runtime.tasks.list";
/// `RUNTIME_RPC_ENCODING_KEY`.
const RUNTIME_RPC_ENCODING_KEY: &str = "__runtimeRpcEncoding";
/// `RUNTIME_RPC_COMPRESSED_ENCODING`.
const RUNTIME_RPC_COMPRESSED_ENCODING: &str = "gzip+base64+json";
/// GET /api/runtime-work: the runtime workbench free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/runtime-work")]
async fn list_runtime_work_endpoint(
    #[inject(state)] state: &RuntimeWorkState,
    #[header("x-request-id")] request_id: Option<String>,
    #[auth] user: SessionUser,
    device_id: Option<String>,
    pending_only: Option<bool>,
) -> Result<RuntimeWorkListResponse, FastApiError> {
    list_runtime_work(
        state,
        user.id,
        request_id.as_deref(),
        device_id.as_deref(),
        pending_only.unwrap_or_default(),
    )
    .await
}

/// `runtime_work_service.list_runtime_work`.
pub(crate) async fn list_runtime_work(
    state: &RuntimeWorkState,
    user_id: i32,
    request_id: Option<&str>,
    selected: Option<&str>,
    pending_only: bool,
) -> Result<RuntimeWorkListResponse, FastApiError> {
    let numeric_user_id = i64::from(user_id);
    let mut devices = list_all_devices(&state.devices, user_id, request_id)
        .await?
        .into_iter()
        .filter_map(DeviceItem::into_personal_task_device)
        .collect::<Vec<_>>();
    if let Some(id) = selected {
        devices.retain(|device| device.device_id() == id);
    }
    let device_order = runtime_device_order(&devices);
    let devices_by_id: HashMap<&str, &DeviceItem> = devices
        .iter()
        .map(|device| (device.device_id(), device))
        .collect();

    // `asyncio.gather` over the online/busy devices: every device call is
    // independent, and one failure only drops that device's contribution.
    let online_devices: Vec<&DeviceItem> = devices
        .iter()
        .filter(|device| {
            !device.device_id().is_empty() && matches!(device.status(), "online" | "busy")
        })
        .collect();
    let ids = online_devices
        .iter()
        .map(|device| device.device_id().to_owned())
        .collect();
    let routes = owned_runtime_routes(&state.devices.mysql, numeric_user_id, ids)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error,user_id,"runtime route identity read failed");
            HashMap::new()
        });
    let results = futures_util::future::join_all(online_devices.iter().map(|device| {
        list_runtime_workspaces_for_device(
            state,
            numeric_user_id,
            device,
            routes.get(device.device_id()),
            pending_only,
        )
    }))
    .await;

    let mut grouped = WorkspaceGroups::default();
    for (device, result) in online_devices.into_iter().zip(results) {
        match result {
            Ok(entries) => {
                for (key, listing) in entries {
                    grouped.insert(key, listing);
                }
            }
            Err(_) if pending_only => {
                return Err(FastApiError::detail(
                    brz_http_server::StatusCode::BAD_GATEWAY,
                    "Failed to read pending runtime work",
                ));
            }
            Err(reason) => tracing::warn!(
                user_id = numeric_user_id,
                device_id = device.device_id(),
                reason,
                "runtime work device listing failed"
            ),
        }
    }

    let mut entries: Vec<WorkspaceEntry> = grouped.into_entries();
    entries.sort_by(|left, right| {
        workspace_order_key(left, &device_order).cmp(&workspace_order_key(right, &device_order))
    });

    let mut projects: Vec<RuntimeProjectWork> = Vec::new();
    let mut conversations: Vec<RuntimeDeviceWorkspace> = Vec::new();
    let mut total_tasks = 0_usize;
    for ((owner_device_id, workspace_path, owner_project_key), listing) in entries {
        total_tasks += listing.tasks.len();
        let (workspace_kind, worktree_id) = runtime_workspace_kind_fields_from_tasks(
            &workspace_path,
            &listing.tasks,
            listing.workspace_kind.as_deref(),
        );
        let WorkspaceListing {
            tasks,
            label,
            workspace_source,
            remote_host_id,
            ..
        } = listing;
        let workspace = RuntimeDeviceWorkspace::build(
            &owner_device_id,
            devices_by_id.get(owner_device_id.as_str()).copied(),
            &workspace_path,
            workspace_kind,
            worktree_id,
            tasks,
            label.clone(),
            workspace_source,
            remote_host_id,
        );
        if workspace.is_chat() {
            conversations.push(workspace);
            continue;
        }
        let project = RuntimeProjectRef::from_workspace(
            &owner_device_id,
            &workspace_path,
            label.as_deref(),
            owner_project_key,
        );
        projects.push(RuntimeProjectWork {
            project,
            device_workspaces: vec![workspace],
        });
    }

    Ok(RuntimeWorkListResponse {
        projects,
        chats: conversations,
        total_tasks,
    })
}

/// `_list_runtime_workspaces_for_device`: resolve the device Runtime route,
/// call `runtime.tasks.list`, and project the reported workspaces.
async fn list_runtime_workspaces_for_device(
    state: &RuntimeWorkState,
    user_id: i64,
    device: &DeviceItem,
    identity: Option<&RuntimeRouteIdentity>,
    pending_only: bool,
) -> Result<Vec<WorkspaceEntry>, String> {
    let identity = identity.ok_or_else(|| "device_not_found".to_owned())?;
    let online = match read_online_state::<Value>(
        state.devices.redis.as_ref(),
        user_id,
        &identity.runtime_device_id,
    )
    .await
    {
        Ok(Some(Value::Object(online))) => online,
        Ok(_) => return Err("device_offline".to_string()),
        Err(_) => return Err("device_offline".to_string()),
    };
    let Some(socket_id) = online
        .get("socket_id")
        .filter(|value| python_truthy(value))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|socket_id| !socket_id.is_empty())
    else {
        return Err("runtime_route_missing".to_string());
    };
    if !runtime_instance_matches(&identity.runtime_instance_id, &online) {
        return Err("runtime_route_missing".to_string());
    }
    // Recheck consent on the live connection before dispatch.
    if !remote_control_is_enabled(identity.device_type)
        && !crate::runtime_rpc_policy::personal_task_access(&online)
    {
        return Err("remote_control_disabled".to_string());
    }

    let result = call_runtime_tasks_list(state, user_id, socket_id, pending_only).await?;
    let mut result = match result {
        Value::Object(object) => object,
        _ => return Err("runtime_rpc_invalid_response".to_string()),
    };
    project_response_device_ids(
        &mut result,
        &identity.runtime_device_id,
        &identity.logical_device_id,
    );
    project_workspaces(device.device_id(), &result)
}

/// `runtime_rpc_service.call(method="runtime.tasks.list")`: register the
/// callback waiter, publish the adapter emit, and await the acknowledgement.
async fn call_runtime_tasks_list(
    state: &RuntimeWorkState,
    user_id: i64,
    socket_id: &str,
    pending_only: bool,
) -> Result<Value, String> {
    call_runtime_method(
        state.devices.as_ref().into(),
        user_id,
        socket_id,
        RUNTIME_TASKS_LIST_METHOD,
        if pending_only {
            json!({"pendingOnly":true})
        } else {
            Value::Object(Map::new())
        },
        RUNTIME_LIST_TIMEOUT_SECONDS,
    )
    .await
    .map_err(|error| {
        tracing::warn!(%error, user_id, "runtime work RPC failed");
        match error {
            RuntimeCallError::Decode => "runtime_rpc_invalid_response".to_string(),
            RuntimeCallError::Unavailable(_) => "socketio_rpc_unavailable".to_string(),
            RuntimeCallError::Timeout | RuntimeCallError::Closed => {
                "runtime_rpc_failed".to_string()
            }
        }
    })
}

/// One failed runtime RPC round trip (`RuntimeRpcError` in the source).
#[derive(Debug)]
pub enum RuntimeCallError {
    /// The process subscriber, Redis client, or callback table is unavailable.
    Unavailable(String),
    /// `sio.call` expired without a device acknowledgement.
    Timeout,
    /// The subscription closed while the call was pending.
    Closed,
    /// The acknowledgement was not a readable `runtime:rpc` result.
    Decode,
}

impl std::fmt::Display for RuntimeCallError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(reason) => write!(formatter, "{reason}"),
            Self::Timeout => write!(formatter, "runtime rpc timed out"),
            Self::Closed => write!(formatter, "runtime rpc connection closed"),
            Self::Decode => write!(formatter, "runtime rpc returned an unreadable payload"),
        }
    }
}

/// `runtime_rpc_service.call`: register the callback waiter, publish the
/// adapter emit for one `runtime:rpc` method, and await the acknowledgement.
///
/// The caller owns the method-specific timeout; the source's
/// `SOCKET_ACK_GRACE_SECONDS` is added to the `sio.call` budget.
pub(crate) async fn call_runtime_method(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    method: &str,
    payload: Value,
    timeout_seconds: u64,
) -> Result<Value, RuntimeCallError> {
    call_runtime_method_envelope(
        state,
        user_id,
        socket_id,
        json!({"method":method,"payload":payload}),
        timeout_seconds,
    )
    .await
}

pub async fn call_runtime_method_envelope(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    mut request: Value,
    timeout_seconds: u64,
) -> Result<Value, RuntimeCallError> {
    stamp_request_id(&mut request);
    let deadline = Duration::from_secs(timeout_seconds + SOCKET_ACK_GRACE_SECONDS);
    let ack = call_runtime_envelope(
        state,
        user_id,
        socket_id,
        LOCAL_EXECUTOR_NAMESPACE,
        request,
        deadline,
    )
    .await?;
    decode_runtime_rpc_response(ack).map_err(|_| RuntimeCallError::Decode)
}

/// `runtime_rpc_service.call`'s `request["request_id"] = uuid4().hex`, stamped
/// after every method-specific envelope field.
fn stamp_request_id(request: &mut Value) {
    if let Value::Object(object) = request {
        object.insert(
            "request_id".to_string(),
            Value::String(crate::socketio_emit::uuid4_hex()),
        );
    }
}

/// The transport half of one `sio.call(event, envelope, to=socket_id,
/// namespace=namespace, timeout=wait)`: register the callback waiter, publish
/// the adapter emit, and return the single acknowledgement argument.
///
/// Callers that bypass `runtime_rpc_service.call` own the source's exact
/// timeout (for example `reconcile_device_executions` calls `sio.call` with a
/// plain 15 seconds and does not decode the gzip envelope).
pub async fn call_runtime_rpc(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    namespace: &str,
    method: &str,
    payload: Value,
    wait: Duration,
) -> Result<Value, RuntimeCallError> {
    call_runtime_envelope(
        state,
        user_id,
        socket_id,
        namespace,
        json!({"method":method,"payload":payload}),
        wait,
    )
    .await
}

async fn call_runtime_envelope(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    namespace: &str,
    request: Value,
    wait: Duration,
) -> Result<Value, RuntimeCallError> {
    call_socketio_event(
        state,
        user_id,
        socket_id,
        namespace,
        RUNTIME_RPC_EVENT,
        request,
        wait,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn call_socketio_event(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    namespace: &str,
    event: &str,
    request: Value,
    wait: Duration,
) -> Result<Value, RuntimeCallError> {
    let method = request["method"].as_str().unwrap_or(event).to_owned();
    let Some(rpc) = state.socketio_rpc else {
        return Err(RuntimeCallError::Unavailable(
            "socketio_rpc_unavailable".to_string(),
        ));
    };
    let Some(redis) = state.publish_redis else {
        return Err(RuntimeCallError::Unavailable(
            "socketio_rpc_unavailable".to_string(),
        ));
    };
    // `sio.call` mirrors the Source adapter, which ignores the
    // `runtime_peer_closed` advisory it does not understand, so this dispatch
    // keeps waiting for the device acknowledgement or its own timeout instead
    // of failing fast when the peer closes.
    let call = rpc
        .begin_ignoring_peer_close(socket_id, namespace)
        .map_err(|error| {
            tracing::warn!(%error, user_id, method, "runtime RPC callback registration failed");
            RuntimeCallError::Unavailable("socketio_rpc_unavailable".to_string())
        })?;
    // The callback sequencer orders the ACK -> callback publishes behind the
    // earlier calls this process issued and still awaits. Register the exact
    // identity and this call's own acknowledgement budget at the allocation
    // point, so the sequencer waits for it only as long as the call itself can
    // still be acknowledged, never for a guessed missing id. Capability sync
    // callbacks are unordered and must not leave entries in this registry.
    if event != "device:sync_capabilities"
        && (event != RUNTIME_RPC_EVENT || !is_role_verification_method(&method))
    {
        rpc.in_flight().register(
            crate::socketio_emit::host_id(),
            namespace,
            socket_id,
            call.id(),
            tokio::time::Instant::now() + wait,
        );
    }
    let data = python_dumps(&Value::Array(vec![request]));
    let message = emit_message_with_callback(
        event,
        &data,
        namespace,
        socket_id,
        Some((socket_id, call.id())),
    );
    if let Err(error) = redis.publish(SOCKETIO_CHANNEL, message).await {
        tracing::warn!(%error, user_id, method, "runtime RPC publish failed");
        return Err(RuntimeCallError::Unavailable(
            "socketio_rpc_unavailable".to_string(),
        ));
    }
    let outcome = call.wait(wait).await;
    match outcome {
        Ok(args) => Ok(ack_argument(args)),
        Err(crate::socketio_rpc::RpcError::Timeout) => Err(RuntimeCallError::Timeout),
        Err(error) => {
            tracing::warn!(%error, user_id, method, "runtime RPC failed");
            Err(RuntimeCallError::Closed)
        }
    }
}

/// `sio.call`'s return value: the single positional ack argument.
fn ack_argument(args: Value) -> Value {
    match args {
        Value::Array(mut items) if items.len() == 1 => items.remove(0),
        other => other,
    }
}

/// `RuntimeRpcService._decode_response`: a large executor response may be
/// carried as the `gzip+base64+json` envelope.
fn decode_runtime_rpc_response(result: Value) -> Result<Value, String> {
    let Some(object) = result.as_object() else {
        return Ok(result);
    };
    if object.get(RUNTIME_RPC_ENCODING_KEY).and_then(Value::as_str)
        != Some(RUNTIME_RPC_COMPRESSED_ENCODING)
    {
        return Ok(result);
    }
    let Some(payload) = object.get("payload").and_then(Value::as_str) else {
        return Err("runtime_rpc_invalid_response".to_string());
    };
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(payload.as_bytes())
        .map_err(|error| {
            tracing::warn!(%error, "runtime work RPC payload decode failed");
            "runtime_rpc_invalid_response".to_string()
        })?;
    let mut decoded = String::new();
    flate2::read::MultiGzDecoder::new(compressed.as_slice())
        .read_to_string(&mut decoded)
        .map_err(|error| {
            tracing::warn!(%error, "runtime work RPC payload decompression failed");
            "runtime_rpc_invalid_response".to_string()
        })?;
    serde_json::from_str(&decoded).map_err(|error| {
        tracing::warn!(%error, "runtime work RPC payload JSON decode failed");
        "runtime_rpc_invalid_response".to_string()
    })
}

/// `_project_response_device_ids` for non-worktree methods: only the top-level
/// device identity is normalized to the logical id.
fn project_response_device_ids(
    result: &mut Map<String, Value>,
    runtime_device_id: &str,
    logical_device_id: &str,
) {
    for key in ["deviceId", "device_id"] {
        if result.get(key).and_then(Value::as_str) == Some(runtime_device_id) {
            result.insert(
                key.to_string(),
                Value::String(logical_device_id.to_string()),
            );
        }
    }
}

/// `RuntimeRouteResolver.resolve`'s stale-installation guard.
pub fn runtime_instance_matches(expected: &Option<String>, online: &Map<String, Value>) -> bool {
    let Some(expected) = expected.as_deref() else {
        return true;
    };
    let reported = match online.get("runtime_instance_id") {
        Some(Value::String(value)) => value.trim().to_string(),
        Some(value) if python_truthy(value) => {
            crate::device_commands::python_str(value).trim().to_string()
        }
        _ => String::new(),
    };
    !reported.is_empty() && reported == expected
}

/// `remote_control_is_enabled`.
pub fn remote_control_is_enabled(device_type: RouteDeviceType) -> bool {
    device_type != RouteDeviceType::App
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work_projection::{
        LocalTaskSummary, iter_runtime_workspaces, local_task_summary, normalize_workspace_path,
        runtime_task_kind_fields, runtime_workspace_kind_fields, task_workspace_path,
    };

    fn map(value: Value) -> Map<String, Value> {
        value.as_object().expect("object").clone()
    }

    #[test]
    fn rpc_envelopes_carry_a_fresh_uuid4_request_id() {
        // `runtime_rpc_service.call` stamps `request_id` after the payload.
        let mut request = json!({"method": "runtime.tasks.transcript", "payload": {}});
        stamp_request_id(&mut request);
        let id = request["request_id"]
            .as_str()
            .expect("request_id is a string");
        assert_eq!(id.len(), 32);
        assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(id.chars().nth(12), Some('4'));
        assert!(matches!(id.chars().nth(16), Some('8' | '9' | 'a' | 'b')));
        let last_key = request
            .as_object()
            .and_then(|object| object.keys().next_back())
            .map(String::as_str);
        assert_eq!(last_key, Some("request_id"));
        let mut other = json!({"method": "m", "payload": {}});
        stamp_request_id(&mut other);
        assert_ne!(other["request_id"], request["request_id"]);
    }

    fn task(value: Value) -> LocalTaskSummary {
        local_task_summary(&map(value), "/work/project").expect("task validates")
    }

    #[test]
    fn normalize_workspace_path_matches_the_source() {
        assert_eq!(
            normalize_workspace_path(" /a/b/ "),
            Some("/a/b".to_string())
        );
        assert_eq!(normalize_workspace_path("/"), Some("/".to_string()));
        assert_eq!(normalize_workspace_path("///"), Some("/".to_string()));
        assert_eq!(normalize_workspace_path("   "), None);
    }

    #[test]
    fn kind_fields_derive_from_the_processed_path() {
        assert_eq!(
            runtime_workspace_kind_fields("/home/.wegent-executor/workspace/chats"),
            ("chat".to_string(), None)
        );
        assert_eq!(
            runtime_workspace_kind_fields("/home/worktrees/enable-test/wegent"),
            ("worktree".to_string(), Some("enable-test".to_string()))
        );
        assert_eq!(
            runtime_workspace_kind_fields("/home/wegent"),
            ("workspace".to_string(), None)
        );
        // A worktree token must be a plain path segment.
        assert_eq!(
            runtime_workspace_kind_fields("/home/worktrees/bad id/wegent"),
            ("workspace".to_string(), None)
        );
    }

    #[test]
    fn task_kind_fields_prefer_the_reported_kind() {
        let object = map(json!({
            "workspaceKind": "worktree",
            "worktreeId": " wt-1 ",
        }));
        assert_eq!(
            runtime_task_kind_fields(&object, "/home/wegent"),
            ("worktree".to_string(), Some("wt-1".to_string()))
        );
        let chat = map(json!({"workspaceKind": "chat", "worktreeId": "ignored"}));
        assert_eq!(
            runtime_task_kind_fields(&chat, "/home/wegent"),
            ("chat".to_string(), None)
        );
        let fallback = map(json!({"workspaceKind": "unknown"}));
        assert_eq!(
            runtime_task_kind_fields(&fallback, "/home/worktrees/wt/wegent"),
            ("worktree".to_string(), Some("wt".to_string()))
        );
    }

    #[test]
    fn task_projection_copies_model_selection_from_the_runtime_handle() {
        let summary = task(json!({
            "taskId": "runtime-1",
            "title": "title",
            "runtime": "codex",
            "runtimeHandle": {"modelSelection": {"modelName": "gpt", "modelType": "runtime"}},
            "extra": "ignored",
        }));
        let value = crate::json_contract_tests::serialized(summary).unwrap();
        assert_eq!(value["taskId"], "runtime-1");
        assert_eq!(value["modelSelection"]["modelName"], "gpt");
        assert_eq!(value["modelSelection"]["options"], json!({}));
        assert!(value.get("runtimeHandle").is_none());
        assert!(value.get("extra").is_none());
        assert_eq!(value["workspacePath"], "/work/project");
        assert_eq!(value["workspaceKind"], "workspace");
        assert_eq!(value["children"], json!([]));
        assert_eq!(value["running"], false);
    }

    #[test]
    fn task_projection_rejects_invalid_contract_values() {
        assert!(local_task_summary(&map(json!({"title": "t", "runtime": "codex"})), "/p").is_err());
        assert!(
            local_task_summary(
                &map(json!({"taskId": "1", "title": "t", "runtime": "other"})),
                "/p"
            )
            .is_err()
        );
        assert!(
            local_task_summary(
                &map(json!({"taskId": "1", "title": "t", "runtime": "codex", "queuePosition": 0})),
                "/p"
            )
            .is_err()
        );
        assert!(
            local_task_summary(
                &map(
                    json!({"taskId": "1", "title": "t", "runtime": "codex", "modelSelection": {}})
                ),
                "/p"
            )
            .is_err()
        );
    }

    #[test]
    fn task_workspace_path_prefers_the_task_reported_path() {
        let object = map(json!({"workspacePath": "/task/path/"}));
        assert_eq!(
            task_workspace_path(&object, "/workspace").unwrap(),
            "/task/path"
        );
        let object = map(json!({"workspacePath": ""}));
        assert_eq!(
            task_workspace_path(&object, "/workspace").unwrap(),
            "/workspace"
        );
        let object = map(json!({"workspacePath": "   "}));
        assert!(task_workspace_path(&object, "/workspace").is_err());
    }

    #[test]
    fn owner_projects_share_a_path_and_replace_remote_projections_in_either_order() {
        let direct = map(json!({"workspaces":[
            {"workspacePath":"/same/", "projectKey":" alpha ", "tasks":[]},
            {"workspacePath":"/same", "projectKey":"beta", "tasks":[]}
        ]}));
        let remote = map(json!({"workspaces":[
            {"workspacePath":"/same", "workspaceSource":"remote", "remoteHostId":"app-record-7","projectKey":"hidden","tasks":[]},
            {"workspacePath":"/other", "workspaceSource":"remote", "remoteHostId":"app-record-7","projectKey":"hidden","tasks":[]}
        ]}));
        for reverse in [false, true] {
            let mut grouped = WorkspaceGroups::default();
            let mut reports = [("app-record-7", &direct), ("relay", &remote)];
            if reverse {
                reports.reverse();
            }
            for (device, result) in reports {
                for (key, listing) in project_workspaces(device, result).unwrap() {
                    grouped.insert(key, listing);
                }
            }
            let mut entries = grouped.into_entries();
            entries.sort_by_key(|e| workspace_order_key(e, &HashMap::new()));
            let refs: Vec<_> = entries
                .into_iter()
                .map(|((device, path, key), _)| {
                    serde_json::to_value(RuntimeProjectRef::from_workspace(
                        &device, &path, None, key,
                    ))
                    .unwrap()
                })
                .collect();
            assert_eq!(refs.len(), 3);
            assert_eq!(refs[0]["key"], "app-record-7:project:alpha");
            assert_eq!(refs[0]["ownerProjectKey"], "alpha");
            assert_eq!(refs[1]["key"], "app-record-7:/other");
            assert!(refs[1].get("ownerProjectKey").is_none());
            assert_eq!(refs[2]["ownerProjectKey"], "beta");
        }
    }

    #[test]
    fn explicit_workspace_kind_takes_precedence_and_acp_tasks_are_preserved() {
        let result = map(json!({"workspaces":[
            {"workspacePath":"/work","workspaceKind":"workspace","tasks":[
                {"taskId":"test","runtime":"acp","title":"demo","workspaceKind":"chat"}
            ]},
            {"workspacePath":"/other","workspace_kind":"chat","tasks":[]}
        ]}));
        let entries = project_workspaces("device", &result).unwrap();
        assert_eq!(
            serde_json::to_value(&entries[0].1.tasks).unwrap()[0]["runtime"],
            "acp"
        );
        for (((_, path, _), listing), expected) in entries.iter().zip(["workspace", "chat"]) {
            assert_eq!(
                runtime_workspace_kind_fields_from_tasks(
                    path,
                    &listing.tasks,
                    listing.workspace_kind.as_deref()
                ),
                (expected.into(), None)
            );
        }
    }

    #[test]
    fn workspace_iteration_skips_malformed_entries() {
        let result = map(json!({
            "workspaces": [
                {"workspacePath": " /a ", "tasks": [], "label": " a ", "workspaceSource": " LOCAL "},
                {"workspacePath": "", "tasks": []},
                {"workspacePath": "/b"},
                {"tasks": []},
                "ignored",
            ],
        }));
        let workspaces = iter_runtime_workspaces(&result);
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0].workspace_path, " /a ");
        assert_eq!(workspaces[0].label.as_deref(), Some("a"));
        assert_eq!(workspaces[0].workspace_source.as_deref(), Some("local"));
    }

    #[test]
    fn ack_argument_unwraps_a_single_positional_value() {
        assert_eq!(
            ack_argument(json!([{"success": true}])),
            json!({"success": true})
        );
        assert_eq!(ack_argument(json!([])), json!([]));
    }

    #[test]
    fn compressed_rpc_responses_are_decompressed() {
        let payload = json!({"success": true, "workspaces": []});
        let raw = serde_json::to_vec(&payload).unwrap();
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut encoder, &raw).unwrap();
        let compressed = encoder.finish().unwrap();
        let envelope = json!({
            "__runtimeRpcEncoding": "gzip+base64+json",
            "payload": base64::engine::general_purpose::STANDARD.encode(compressed),
        });
        assert_eq!(decode_runtime_rpc_response(envelope).unwrap(), payload);
    }
}
