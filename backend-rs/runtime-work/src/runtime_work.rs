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
//!    `runtime:rpc` emit and await its acknowledgement. The workbench fan-out
//!    is bounded per device and cancels when the live route closes, so one
//!    stale or unreachable online entry cannot hold the whole response for the
//!    generic 30 s RPC timeout plus 5 s ack grace;
//! 3. the per-device workspace listings are merged by
//!    `(owner_device_id, workspace_path, owner_project_key)`, ordered by device rank, the
//!    workspace order reported by the device, and the lowercased path, then
//!    rendered as `projects` and `chats`.
//!
//! Aggregate reads keep healthy devices. A failed targeted read must not
//! replace a client's previous inventory with a successful empty snapshot.

use std::cell::Cell;
use std::collections::HashMap;
use std::io::Read;
use std::time::{Duration, Instant};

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
use crate::socketio_rpc::{RouteGuard, RpcError, SocketIoRpc};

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

/// Maximum wait for one device's `runtime.tasks.list` acknowledgement.
///
/// This is a workbench fan-out read: a stale online entry or unresponsive
/// device must not hold `GET /api/runtime-work` for the generic Runtime RPC
/// budget plus the acknowledgement grace.
const RUNTIME_LIST_TIMEOUT_SECONDS: u64 = 3;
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

fn runtime_list_wait() -> Duration {
    Duration::from_secs(RUNTIME_LIST_TIMEOUT_SECONDS)
}

fn runtime_method_wait(timeout_seconds: u64) -> Duration {
    Duration::from_secs(timeout_seconds + SOCKET_ACK_GRACE_SECONDS)
}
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
    let targets = online_devices
        .iter()
        .map(|device| RuntimeListTarget {
            device_id: device.device_id(),
            identity: routes.get(device.device_id()),
        })
        .collect::<Vec<_>>();
    let grouped = list_runtime_work_targets(
        state.devices.as_ref().into(),
        numeric_user_id,
        &targets,
        if pending_only {
            ListMode::Pending
        } else if selected.is_some() {
            ListMode::Selected
        } else {
            ListMode::Aggregate
        },
    )
    .await?;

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

#[derive(Clone, Copy)]
struct RuntimeListTarget<'a> {
    device_id: &'a str,
    identity: Option<&'a RuntimeRouteIdentity>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListMode {
    Aggregate,
    Selected,
    Pending,
}

/// Fan out once per target. An aggregate can contain only one online device,
/// so the target count alone cannot determine the failure policy.
async fn list_runtime_work_targets(
    services: RuntimeRpcServices<'_>,
    user_id: i64,
    targets: &[RuntimeListTarget<'_>],
    mode: ListMode,
) -> Result<WorkspaceGroups, FastApiError> {
    let results = futures_util::future::join_all(targets.iter().map(|target| {
        list_runtime_workspaces_for_target(services, user_id, target, mode == ListMode::Pending)
    }))
    .await;

    let mut grouped = WorkspaceGroups::default();
    for (target, result) in targets.iter().zip(results) {
        match result {
            Ok(entries) => {
                for (key, listing) in entries {
                    grouped.insert(key, listing);
                }
            }
            Err(_) if mode == ListMode::Pending => {
                return Err(FastApiError::bad_gateway(
                    "Failed to read pending runtime work",
                ));
            }
            Err(reason) => {
                tracing::warn!(
                    user_id,
                    device_id = target.device_id,
                    reason,
                    "runtime work device listing failed"
                );
                if mode == ListMode::Selected {
                    return Err(FastApiError::bad_gateway(
                        "Failed to read device runtime work",
                    ));
                }
            }
        }
    }
    Ok(grouped)
}

/// `_list_runtime_workspaces_for_device`: resolve the device Runtime route,
/// call `runtime.tasks.list`, and project the reported workspaces.
async fn list_runtime_workspaces_for_target(
    services: RuntimeRpcServices<'_>,
    user_id: i64,
    target: &RuntimeListTarget<'_>,
    pending_only: bool,
) -> Result<Vec<WorkspaceEntry>, String> {
    let (socket_id, mut route_guard) =
        resolve_list_runtime_socket(services, user_id, target.identity).await?;
    let result = call_runtime_tasks_list(
        services,
        user_id,
        &socket_id,
        pending_only,
        route_guard.as_mut(),
    )
    .await?;
    let mut result = match result {
        Value::Object(object) if object.get("success") != Some(&Value::Bool(false)) => object,
        _ => return Err("runtime_rpc_invalid_response".to_string()),
    };
    let Some(identity) = target.identity else {
        return Err("device_not_found".to_string());
    };
    project_response_device_ids(
        &mut result,
        &identity.runtime_device_id,
        &identity.logical_device_id,
    );
    project_workspaces(target.device_id, &result)
}

/// Resolve and validate the live Runtime socket from Redis. The route guard is
/// created before the Redis read so a disconnect racing that read is observed
/// when the callback waiter registers.
async fn resolve_list_runtime_socket(
    services: RuntimeRpcServices<'_>,
    user_id: i64,
    identity: Option<&RuntimeRouteIdentity>,
) -> Result<(String, Option<RouteGuard>), String> {
    let identity = identity.ok_or_else(|| "device_not_found".to_owned())?;
    let route_guard = services.socketio_rpc.map(SocketIoRpc::route_guard);
    let online = match read_online_state::<Value>(
        services.redis,
        user_id,
        &identity.runtime_device_id,
    )
    .await
    {
        Ok(Some(Value::Object(online))) => online,
        Ok(_) => return Err("device_offline".to_string()),
        Err(_) => return Err("device_offline".to_string()),
    };
    let status = online
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("online");
    if !matches!(status, "online" | "busy") {
        return Err("device_offline".to_string());
    }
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
    Ok((socket_id.to_string(), route_guard))
}

/// `runtime_rpc_service.call(method="runtime.tasks.list")`: register the
/// callback waiter, publish the adapter emit, and await the acknowledgement.
async fn call_runtime_tasks_list(
    services: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    pending_only: bool,
    route_guard: Option<&mut RouteGuard>,
) -> Result<Value, String> {
    call_runtime_method_envelope_with_wait(
        services,
        user_id,
        socket_id,
        json!({
            "method": RUNTIME_TASKS_LIST_METHOD,
            "payload": if pending_only {
                json!({"pendingOnly":true})
            } else {
                Value::Object(Map::new())
            },
        }),
        runtime_list_wait(),
        RuntimePeerClose::Cancel { route_guard },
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

// Keep HTTP correlation local to the measured call, outside the device protocol.
tokio::task_local! {
    pub(crate) static RPC_WAIT: Cell<Option<RpcWait>>;
}

pub(crate) struct RpcWait {
    request_id: Option<String>,
    pub(crate) publish: Duration,
    pub(crate) callback: Duration,
}

pub async fn observe_create_rpc<T>(
    started: Instant,
    request_id: Option<&str>,
    method: &str,
    rpc: impl Future<Output = T>,
) -> T {
    let prepared = Instant::now();
    RPC_WAIT
        .scope(Cell::new(None), async {
            let result = rpc.await;
            let finished = Instant::now();
            if finished - started >= Duration::from_secs(3) {
                let wait = RPC_WAIT.with(Cell::take);
                tracing::warn!(
                    request_id,
                    method,
                    rpc_request_id = wait.as_ref().and_then(|w| w.request_id.as_deref()),
                    prepare_ms = (prepared - started).as_millis() as u64,
                    rpc_ms = (finished - prepared).as_millis() as u64,
                    publish_ms = wait.as_ref().map(|w| w.publish.as_millis() as u64),
                    callback_wait_ms = wait.as_ref().map(|w| w.callback.as_millis() as u64),
                    "slow runtime task creation"
                );
            }
            result
        })
        .await
}

/// `runtime_rpc_service.call`: register the callback waiter, publish the
/// adapter emit for one `runtime:rpc` method, and await the acknowledgement.
/// The Source's `SOCKET_ACK_GRACE_SECONDS` is added to the caller's timeout.
pub async fn call_runtime_method_envelope(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    request: Value,
    timeout_seconds: u64,
) -> Result<Value, RuntimeCallError> {
    call_runtime_method_envelope_with_wait(
        state,
        user_id,
        socket_id,
        request,
        runtime_method_wait(timeout_seconds),
        RuntimePeerClose::SourceCompatible,
    )
    .await
}

async fn call_runtime_method_envelope_with_wait(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    mut request: Value,
    wait: Duration,
    peer_close: RuntimePeerClose<'_>,
) -> Result<Value, RuntimeCallError> {
    stamp_request_id(&mut request);
    let ack = call_runtime_envelope(
        state,
        user_id,
        socket_id,
        LOCAL_EXECUTOR_NAMESPACE,
        request,
        wait,
        peer_close,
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
        RuntimePeerClose::SourceCompatible,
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
    peer_close: RuntimePeerClose<'_>,
) -> Result<Value, RuntimeCallError> {
    call_socketio_event_with(
        state,
        user_id,
        socket_id,
        namespace,
        RUNTIME_RPC_EVENT,
        request,
        wait,
        peer_close,
    )
    .await
}

enum RuntimePeerClose<'a> {
    /// Preserve the Source adapter behavior, which ignores peer-close advisories.
    SourceCompatible,
    /// Fail fast when the target route is closed or closes while pending.
    Cancel {
        route_guard: Option<&'a mut RouteGuard>,
    },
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
    call_socketio_event_with(
        state,
        user_id,
        socket_id,
        namespace,
        event,
        request,
        wait,
        RuntimePeerClose::SourceCompatible,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn call_socketio_event_with(
    state: RuntimeRpcServices<'_>,
    user_id: i64,
    socket_id: &str,
    namespace: &str,
    event: &str,
    request: Value,
    wait: Duration,
    peer_close: RuntimePeerClose<'_>,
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
    let call = match peer_close {
        // `sio.call` mirrors the Source adapter, which ignores the
        // `runtime_peer_closed` advisory it does not understand, so source-
        // mirrored dispatches keep waiting for the acknowledgement or their
        // own timeout instead of failing fast when the peer closes.
        RuntimePeerClose::SourceCompatible => rpc.begin_ignoring_peer_close(socket_id, namespace),
        RuntimePeerClose::Cancel { route_guard } => match route_guard {
            Some(route_guard) => rpc.begin_for_route(socket_id, namespace, route_guard),
            None => rpc.begin(socket_id, namespace),
        },
    }
    .map_err(|error| {
        let (outcome, closed, reason) = match error {
            RpcError::Closed => (RuntimeCallError::Closed, true, "route closed".to_string()),
            other => (
                RuntimeCallError::Unavailable("socketio_rpc_unavailable".to_string()),
                false,
                other.to_string(),
            ),
        };
        if closed {
            tracing::debug!(user_id, method, %reason, "runtime RPC route closed before registration");
        } else {
            tracing::warn!(user_id, method, %reason, "runtime RPC callback registration failed");
        }
        outcome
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
    let mut args = Value::Array(vec![request]);
    let data = python_dumps(&args);
    let create = matches!(
        method.as_str(),
        crate::runtime_rpc::RUNTIME_TASK_CREATE_METHOD | crate::runtime_rpc::CREATE_FROM_INTENT
    );
    // Reuse the generated correlation ID already sent to the executor.
    let reconcile = method == "runtime.tasks.reconcile";
    let request_id = if (create || reconcile)
        && let Some(Value::String(id)) = args[0].get_mut("request_id")
    {
        Some(std::mem::take(id))
    } else {
        None
    };
    drop(args);
    let message = emit_message_with_callback(
        event,
        &data,
        namespace,
        socket_id,
        Some((socket_id, call.id())),
    );
    let publishing = (create || method == crate::runtime_work_goal::GOAL_GET).then(Instant::now);
    if let Err(error) = redis.publish(SOCKETIO_CHANNEL, message).await {
        tracing::warn!(%error, user_id, method, "runtime RPC publish failed");
        return Err(RuntimeCallError::Unavailable(
            "socketio_rpc_unavailable".to_string(),
        ));
    }
    let published = publishing.map(|_| std::time::Instant::now());
    let callback_id = call.id();
    let outcome = call.wait(wait).await;
    if reconcile && matches!(outcome, Err(RpcError::Timeout)) {
        tracing::warn!(
            user_id,
            socket_id,
            callback_id,
            rpc_request_id = request_id.as_deref(),
            ack_timeout_ms = wait.as_millis() as u64,
            "runtime.tasks.reconcile acknowledgement timed out"
        );
    }
    if let (Some(start), Some(sent)) = (publishing, published) {
        let _ = RPC_WAIT.try_with(|wait| {
            wait.set(Some(RpcWait {
                request_id,
                publish: sent - start,
                callback: sent.elapsed(),
            }))
        });
    }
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
mod tests;
