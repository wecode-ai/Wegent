// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/devices/{device_id}/commands`: execute one configured local
//! device command through the Socket.IO Redis adapter.
//!
//! Mirrors `app.api.endpoints.devices.execute_device_command` and the complete
//! service call graph:
//!
//! 1. `device_service.get_device_by_device_id` (any registered identity);
//! 2. `device_kind_type` and the internal-key guard;
//! 3. `resolve_local_device_command` (`LOCAL_DEVICE_COMMANDS` then defaults);
//! 4. `_resolve_dispatch_device_id` (remote-control policy, registered command
//!    scopes, and the cloud/remote online read);
//! 5. `LocalDeviceCommandService.execute_command`: the online read, the
//!    `device:execute_command` `sio.call` publish with its callback identity,
//!    and the acknowledgement;
//! 6. the configured post-processor and `DeviceCommandResponse` validation.

use std::time::{Duration, Instant};

use brz_http_server::StatusCode;
use brz_mysql::{MysqlError, MysqlService};
use brz_redis::Redis as _;
use serde_json::{Map, Value};
use wegent_python_compat::py_json::python_dumps;
use wegent_socket_events::{
    socketio_emit::{SOCKETIO_CHANNEL, emit_message_with_callback},
    socketio_rpc::{RpcError, SocketIoRpc},
};

use crate::DevicesState;
use crate::auth::SessionUser;
use crate::device_commands::{
    DEFAULT_COMMAND_TIMEOUT_SECONDS, DEFAULT_MAX_OUTPUT_BYTES, DeviceCommandRequest,
    DeviceCommandResponse, MAX_COMMAND_TIMEOUT_SECONDS, MAX_OUTPUT_BYTES, SOCKET_ACK_GRACE_SECONDS,
    add_executor_command_key, apply_command_post_processor, build_local_device_command_argv,
    is_internal_command_key, python_str, python_truthy, registered_scope, remote_command_allowed,
    resolve_local_device_command, response_from_result, unhandled,
};
use crate::device_identity::{DeviceKindRow, resolve_owned_device_alias};
use crate::device_online_state::read_online_state;
use crate::http_compat::FastApiError;

mod observation;
pub use observation::{ObservationCommand, ObservationRpc};

/// `DeviceNamespace("/local-executor")`.
const LOCAL_EXECUTOR_NAMESPACE: &str = "/local-executor";
/// `LocalDeviceCommandService.execute_command`'s event name.
const EXECUTE_COMMAND_EVENT: &str = "device:execute_command";
/// `REMOTE_CONTROL_DISABLED_MESSAGE`.
const REMOTE_CONTROL_DISABLED_MESSAGE: &str = "Remote control is disabled for this app device";

pub struct DeviceCommandServices<'a> {
    pub mysql: &'a MysqlService,
    pub redis: Option<&'a brz_redis::RedisService>,
    pub socketio_rpc: Option<&'a SocketIoRpc>,
}

/// `app.schemas.device.DeviceType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeviceType {
    Local,
    App,
    Cloud,
    Remote,
}

impl DeviceType {
    /// `DeviceType(value)`: only the four lowercase members parse.
    fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(Self::Local),
            "app" => Some(Self::App),
            "cloud" => Some(Self::Cloud),
            "remote" => Some(Self::Remote),
            _ => None,
        }
    }

    /// `DeviceType.value` (`str.title()` for the dispatch error messages).
    const fn title(self) -> &'static str {
        match self {
            Self::Local => "Local",
            Self::App => "App",
            Self::Cloud => "Cloud",
            Self::Remote => "Remote",
        }
    }

    const fn value(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::App => "app",
            Self::Cloud => "cloud",
            Self::Remote => "remote",
        }
    }
}

/// POST /api/devices/{device_id}/commands.
#[brz_http_server::post("/api/devices/:device_id/commands")]
async fn execute_device_command(
    #[inject(state)] state: &DevicesState,
    device_id: String,
    #[header("x-request-id")] request_id: Option<crate::http_compat::LogRequestId<'_>>,
    body: Value,
    #[auth] user: SessionUser,
) -> Result<DeviceCommandResponse, FastApiError> {
    let request = DeviceCommandRequest::validated(&body)?;
    // Observation commands are owned Runtime operations, never shell commands.
    // The Runtime resolves the owner and the live installation in one lookup.
    if let Some(command) = ObservationCommand::parse(&request)? {
        return command
            .execute(state, i64::from(user.0.id), &device_id)
            .await;
    }
    let services = DeviceCommandServices {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
        socketio_rpc: state.socketio_rpc.as_deref(),
    };
    execute_owned_command(
        &services,
        i64::from(user.0.id),
        &device_id,
        request,
        CommandOrigin::Public(request_id.and_then(|id| id.0)),
    )
    .await
    .and_then(response_from_result)
}

/// Internal artifact delivery is a bounded, read-only owner operation. It does
/// not enable the public remote-control command API for App devices.
/// The Rust-owned artifact APIs use this internally; the public command route
/// keeps its existing configured implementation and ownership.
pub async fn task_artifact(
    state: DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
    query: Value,
) -> Result<DeviceCommandResponse, FastApiError> {
    execute_owned_command(
        &state,
        user_id,
        device_id,
        DeviceCommandRequest {
            command_key: "task_artifact".to_owned(),
            path: None,
            args: vec![serde_json::to_string(&query).map_err(|_| unhandled())?],
            cwd: None,
            env: vec![],
            timeout_seconds: 60,
            max_output_bytes: 2 * 1024 * 1024,
        },
        CommandOrigin::Artifact,
    )
    .await
    .and_then(response_from_result)
}

/// Internal Project folder preparation. Only the service-selected operations
/// can use the App route. Public requests retain their remote-control gate.
pub async fn workspace_command(
    state: &DevicesState,
    user_id: i64,
    device_id: &str,
    request: DeviceCommandRequest,
) -> Result<Value, FastApiError> {
    let services = DeviceCommandServices {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
        socketio_rpc: state.socketio_rpc.as_deref(),
    };
    execute_owned_command(
        &services,
        user_id,
        device_id,
        request,
        CommandOrigin::Workspace,
    )
    .await
    .map(Value::Object)
}

#[derive(Clone, Copy)]
enum CommandOrigin<'a> {
    Public(Option<&'a str>),
    Artifact,
    Workspace,
    GitSync,
    Environment,
}

fn check_git_target(device: &DeviceKindRow) -> Result<(), FastApiError> {
    if !matches!(
        device_kind_type(device)?,
        Some(DeviceType::Remote | DeviceType::Cloud)
    ) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Only cloud or remote devices support Git credential synchronization",
        ));
    }
    if device
        .json
        .pointer("/spec/bindShell")
        .is_some_and(|v| v != "claudecode")
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Only ClaudeCode devices support Git credential synchronization",
        ));
    }
    Ok(())
}

pub async fn require_git_target(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
) -> Result<(), FastApiError> {
    let device = resolve_owned_device_alias(state.mysql, user_id, device_id)
        .await
        .map_err(|_| unhandled())?
        .ok_or_else(|| FastApiError::not_found("Device not found or access denied"))?;
    check_git_target(&device)?;
    let route = if device_kind_type(&device)? == Some(DeviceType::Cloud) {
        device
            .json
            .pointer("/spec/cloudConfig/deviceId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .unwrap_or(device_id)
    } else {
        device_id
    };
    if !read_online_state::<Value>(state.redis, user_id, route)
        .await?
        .is_some_and(|s| s["status"] == "online")
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "The selected device must be online and idle",
        ));
    }
    Ok(())
}

/// Dedicated owner-only operation. The public command route cannot supply this origin.
pub async fn sync_git_accounts(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
    payload: String,
) -> Result<Map<String, Value>, FastApiError> {
    execute_owned_command(
        state,
        user_id,
        device_id,
        DeviceCommandRequest {
            command_key: "sync_git_credentials".into(),
            path: None,
            args: Vec::new(),
            cwd: None,
            env: vec![("WEGENT_SECRET_GIT_CREDENTIALS".into(), payload)],
            timeout_seconds: 90,
            max_output_bytes: 65536,
        },
        CommandOrigin::GitSync,
    )
    .await
}

/// Only the authorized project and workspace initialization flow calls this operation.
pub async fn prepare_environment(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
    argument: String,
) -> Result<Value, FastApiError> {
    let request = DeviceCommandRequest {
        command_key: "environment_prepare".into(),
        args: vec![argument],
        path: None,
        cwd: None,
        env: vec![],
        timeout_seconds: 600,
        max_output_bytes: 5 * 1024 * 1024,
    };
    execute_owned_command(
        state,
        user_id,
        device_id,
        request,
        CommandOrigin::Environment,
    )
    .await
    .map(Value::Object)
}

fn workspace_operation(key: &str) -> bool {
    matches!(
        key,
        "project_folder_status"
            | "mkdir_p"
            | "git_clone"
            | "git_fetch"
            | "git_checkout"
            | "git_config"
    )
}

async fn execute_owned_command(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
    request: DeviceCommandRequest,
    origin: CommandOrigin<'_>,
) -> Result<Map<String, Value>, FastApiError> {
    let directory_timing = match origin {
        CommandOrigin::Public(request_id) if request.command_key == "ls_dirs" => {
            Some((Instant::now(), request_id))
        }
        _ => None,
    };
    let allow_app = match origin {
        CommandOrigin::Environment => true,
        CommandOrigin::Public(_) | CommandOrigin::GitSync => false,
        CommandOrigin::Artifact => app_artifact_read_allowed(true, &request.command_key),
        CommandOrigin::Workspace if workspace_operation(&request.command_key) => true,
        CommandOrigin::Workspace => return Err(unhandled()),
    };
    // `device_service.get_device_by_device_id`.
    let device = resolve_owned_device_alias(state.mysql, user_id, device_id)
        .await
        .map_err(|error| mysql_failure(error, "device identity lookup failed"))?;
    let Some(device) = device else {
        tracing::warn!(user_id, device_id, "device command: device not found");
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Device not found or access denied",
        ));
    };

    let device_type = device_kind_type(&device)?;

    if matches!(origin, CommandOrigin::GitSync) {
        check_git_target(&device)?;
    } else if !matches!(origin, CommandOrigin::Environment)
        && is_internal_command_key(&request.command_key)
    {
        return Err(device_command_error(format!(
            "Device command key '{}' is not available through the command API",
            request.command_key
        )));
    }

    let definition = resolve_local_device_command(&request.command_key)
        .map_err(|error| FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, error.0))?;
    let Some(definition) = definition else {
        return Err(device_command_error(format!(
            "Device command key '{}' is not configured",
            request.command_key
        )));
    };

    let dispatch_device_id = resolve_dispatch_device_id(
        state,
        user_id,
        device_id,
        &request,
        &device,
        device_type,
        allow_app,
    )
    .await?;

    let online = read_online_state::<Value>(state.redis, user_id, &dispatch_device_id).await?;
    let Some(online) = online.filter(python_truthy) else {
        return Err(device_command_error(format!(
            "Device '{dispatch_device_id}' is offline"
        )));
    };
    let Some(online) = online.as_object() else {
        // The source indexes the decoded value as a dict.
        tracing::error!(user_id, device_id = %dispatch_device_id, "device command: invalid online payload");
        return Err(unhandled());
    };
    let Some(socket_id) = online
        .get("socket_id")
        .filter(|value| python_truthy(value))
        .map(python_str)
    else {
        return Err(device_command_error(format!(
            "Device '{dispatch_device_id}' has no socket information"
        )));
    };

    let argv =
        build_local_device_command_argv(&definition.command, &request.args).map_err(|error| {
            tracing::error!(%error, "device command: argv construction failed");
            unhandled()
        })?;
    let timeout_seconds = clamp_positive_int(
        request.timeout_seconds,
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
        MAX_COMMAND_TIMEOUT_SECONDS,
    );
    let max_output_bytes = clamp_positive_int(
        request.max_output_bytes,
        DEFAULT_MAX_OUTPUT_BYTES,
        MAX_OUTPUT_BYTES,
    );
    let payload = command_payload(
        &request,
        &definition.command,
        &argv,
        timeout_seconds,
        max_output_bytes,
        definition.native_git,
    );

    let ack = call_device(
        state,
        user_id,
        &dispatch_device_id,
        &socket_id,
        payload,
        timeout_seconds,
        directory_timing,
    )
    .await?;

    let Value::Object(mut result) = ack else {
        return Err(device_command_error(
            "Command RPC returned an invalid response",
        ));
    };
    apply_command_post_processor(&mut result, definition.post_processor.as_deref())
        .map_err(|error| FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, error.0))?;

    tracing::info!(
        user_id,
        device_id,
        exit_code = ?result.get("exit_code"),
        "device command completed"
    );
    Ok(result)
}

/// `_resolve_dispatch_device_id`: the remote-control policy, registered
/// command scopes, and the cloud/remote availability read.
async fn resolve_dispatch_device_id(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    device_id: &str,
    request: &DeviceCommandRequest,
    device: &DeviceKindRow,
    device_type: Option<DeviceType>,
    allow_app: bool,
) -> Result<String, FastApiError> {
    let Some(device_type) = device_type else {
        return Err(device_command_error(
            "Device command RPC is not supported for unknown device type",
        ));
    };

    // `not allow_app_device and not remote_control_is_enabled(device_type)`.
    if device_type == DeviceType::App && !allow_app {
        return Err(device_command_error(REMOTE_CONTROL_DISABLED_MESSAGE));
    }

    if let Some(allowed) = registered_scope(&request.command_key)
        && !allowed.contains(&device_type.value())
    {
        return Err(unsupported_command_key(&request.command_key, device_type));
    }

    match device_type {
        DeviceType::Local => Ok(device_id.to_string()),
        DeviceType::App => Ok(crate::device_identity::record_route_id(device)),
        DeviceType::Cloud | DeviceType::Remote => {
            if !remote_command_allowed(&request.command_key, device_type.value()) {
                return Err(unsupported_command_key(&request.command_key, device_type));
            }
            let dispatch_device_id = match device_type {
                DeviceType::Cloud => cloud_runtime_device_id(device)?,
                _ => device_id.to_string(),
            };
            if dispatch_device_id.is_empty() {
                return Err(device_command_error(format!(
                    "{} device '{device_id}' is unavailable",
                    device_type.title()
                )));
            }
            let online =
                read_online_state::<Value>(state.redis, user_id, &dispatch_device_id).await?;
            if !online.as_ref().is_some_and(python_truthy) {
                return Err(device_command_error(format!(
                    "{} device '{device_id}' is offline or unavailable",
                    device_type.title()
                )));
            }
            Ok(dispatch_device_id)
        }
    }
}

fn app_artifact_read_allowed(artifact_read: bool, command_key: &str) -> bool {
    artifact_read && command_key == "task_artifact"
}

/// The `sio.call` round trip for one command: register the callback waiter,
/// publish the adapter emit, and wait for the acknowledgement.
async fn call_device(
    state: &DeviceCommandServices<'_>,
    user_id: i64,
    dispatch_device_id: &str,
    socket_id: &str,
    payload: Value,
    timeout_seconds: i64,
    directory_timing: Option<(Instant, Option<&str>)>,
) -> Result<Value, FastApiError> {
    let Some(rpc) = state.socketio_rpc else {
        tracing::error!(user_id, "device command: no Socket.IO RPC subscriber");
        return Err(unhandled());
    };
    let Some(redis) = state.redis else {
        tracing::error!(user_id, "device command: no Redis service");
        return Err(unhandled());
    };

    let call = rpc
        .begin(socket_id, LOCAL_EXECUTOR_NAMESPACE)
        .map_err(|error| {
            tracing::error!(%error, user_id, "device command: callback registration failed");
            device_command_error(format!("Command RPC failed: {error}"))
        })?;
    let data = python_dumps(&Value::Array(vec![payload]));
    let message = emit_message_with_callback(
        EXECUTE_COMMAND_EVENT,
        &data,
        LOCAL_EXECUTOR_NAMESPACE,
        socket_id,
        Some((socket_id, call.id())),
    );
    let publish_started = directory_timing.map(|_| Instant::now());
    if let Err(error) = redis.publish(SOCKETIO_CHANNEL, message).await {
        tracing::error!(%error, user_id, "device command: RPC publish failed");
        return Err(device_command_error(format!("Command RPC failed: {error}")));
    }

    let acknowledgement_seconds = timeout_seconds.saturating_add(SOCKET_ACK_GRACE_SECONDS);
    let published = directory_timing.map(|_| Instant::now());
    let ack = call
        .wait(Duration::from_secs(acknowledgement_seconds.max(0) as u64))
        .await
        .map(ack_argument);
    if let (Some((started, request_id)), Some(publishing), Some(published)) =
        (directory_timing, publish_started, published)
    {
        let finished = Instant::now();
        if finished - started >= Duration::from_secs(3) || matches!(ack, Err(RpcError::Timeout)) {
            let outcome = match &ack {
                Ok(_) => "acknowledged",
                Err(RpcError::Timeout) => "timeout",
                Err(RpcError::Closed) => "closed",
                Err(RpcError::Unavailable(_)) => "unavailable",
            };
            // Executor time overlaps the RPC wait and is unknown without an acknowledgement.
            let result = ack.as_ref().ok();
            tracing::warn!(
                request_id,
                user_id,
                device_id = dispatch_device_id,
                outcome,
                before_publish_ms = (publishing - started).as_millis() as u64,
                publish_ms = (published - publishing).as_millis() as u64,
                ack_wait_ms = (finished - published).as_millis() as u64,
                ack_timeout_seconds = acknowledgement_seconds,
                executor_seconds = result.and_then(|v| v.get("duration")?.as_f64()),
                executor_timed_out = result.and_then(|v| v.get("timed_out")?.as_bool()),
                "slow ls_dirs device command"
            );
        }
    }
    match ack {
        Ok(args) => {
            tracing::info!(
                user_id,
                device_id = dispatch_device_id,
                "device command: RPC acknowledged"
            );
            Ok(args)
        }
        Err(RpcError::Timeout) => Err(device_command_error(format!(
            "Command RPC timed out after {acknowledgement_seconds} seconds while waiting for \
             device '{dispatch_device_id}' to acknowledge {EXECUTE_COMMAND_EVENT}. \
             Reconnect or upgrade the local executor and retry."
        ))),
        Err(RpcError::Closed) => Err(device_command_error(format!(
            "Command RPC failed because device '{dispatch_device_id}' disconnected before \
             acknowledging {EXECUTE_COMMAND_EVENT}."
        ))),
        Err(RpcError::Unavailable(reason)) => Err(device_command_error(format!(
            "Command RPC failed: {reason}"
        ))),
    }
}

/// `sio.call`'s return value: the single positional ack argument.
fn ack_argument(args: Value) -> Value {
    match args {
        Value::Array(mut items) if items.len() == 1 => items.remove(0),
        other => other,
    }
}

/// `device_kind_type`: read `spec.deviceType` without inventing an unknown
/// type.
fn device_kind_type(device: &DeviceKindRow) -> Result<Option<DeviceType>, FastApiError> {
    let Value::Object(document) = &device.json else {
        return Ok(Some(DeviceType::Local));
    };
    match document.get("spec") {
        None => Ok(Some(DeviceType::Local)),
        Some(Value::Object(spec)) => match spec.get("deviceType") {
            None => Ok(Some(DeviceType::Local)),
            Some(Value::String(value)) => Ok(DeviceType::parse(value)),
            Some(_) => Ok(None),
        },
        // `"deviceType" in spec` succeeds for these containers, then
        // `spec.get(...)` raises.
        Some(Value::String(value)) if value.contains("deviceType") => Err(unhandled()),
        Some(Value::Array(items))
            if items.iter().any(|item| item.as_str() == Some("deviceType")) =>
        {
            Err(unhandled())
        }
        Some(Value::String(_)) | Some(Value::Array(_)) => Ok(Some(DeviceType::Local)),
        Some(_) => Err(unhandled()),
    }
}

/// `_resolve_cloud_runtime_device_id`: `spec.deviceId`,
/// `spec.cloudConfig.deviceId`, then the Kind name.
fn cloud_runtime_device_id(device: &DeviceKindRow) -> Result<String, FastApiError> {
    let Value::Object(document) = &device.json else {
        return Ok(device.name.clone());
    };
    let Some(Value::Object(spec)) = document.get("spec") else {
        if document.get("spec").is_some() {
            return Err(unhandled());
        }
        return Ok(device.name.clone());
    };
    if let Some(value) = spec.get("deviceId")
        && python_truthy(value)
    {
        return Ok(python_str(value));
    }
    if let Some(Value::Object(cloud_config)) = spec.get("cloudConfig")
        && let Some(value) = cloud_config.get("deviceId")
        && python_truthy(value)
    {
        return Ok(python_str(value));
    }
    Ok(device.name.clone())
}

/// The `execute_command` payload in the source dict's insertion order.
fn command_payload(
    request: &DeviceCommandRequest,
    command: &str,
    argv: &[String],
    timeout_seconds: i64,
    max_output_bytes: i64,
    native_git: bool,
) -> Value {
    let mut payload = Map::new();
    payload.insert("command".to_string(), Value::String(command.to_string()));
    let cwd = request
        .path
        .as_deref()
        .filter(|path| !path.is_empty())
        .or_else(|| request.cwd.as_deref().filter(|cwd| !cwd.is_empty()));
    payload.insert(
        "cwd".to_string(),
        cwd.map_or(Value::Null, |cwd| Value::String(cwd.to_string())),
    );
    payload.insert(
        "args".to_string(),
        Value::Array(request.args.iter().cloned().map(Value::String).collect()),
    );
    payload.insert(
        "argv".to_string(),
        Value::Array(argv.iter().cloned().map(Value::String).collect()),
    );
    let mut env = Map::new();
    for (key, value) in &request.env {
        env.insert(key.clone(), Value::String(value.clone()));
    }
    payload.insert("env".to_string(), Value::Object(env));
    payload.insert(
        "timeout_seconds".to_string(),
        Value::Number(timeout_seconds.into()),
    );
    payload.insert(
        "max_output_bytes".to_string(),
        Value::Number(max_output_bytes.into()),
    );
    let native_query = crate::device_commands::native_executor_query(
        &request.command_key,
        request.args.is_empty(),
        request.env.is_empty(),
    );
    add_executor_command_key(
        &mut payload,
        &request.command_key,
        native_git || native_query,
    );
    Value::Object(payload)
}

/// `LocalDeviceCommandService._clamp_positive_int`.
fn clamp_positive_int(value: i64, default: i64, upper_bound: i64) -> i64 {
    if value <= 0 {
        default
    } else {
        value.min(upper_bound)
    }
}

/// `_format_rpc_error`'s `DeviceCommandError` mapping: `HTTPException(400,
/// detail=str(exc))`.
fn device_command_error(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}

fn unsupported_command_key(key: &str, device_type: DeviceType) -> FastApiError {
    device_command_error(format!(
        "Device command key '{key}' is not supported for {} devices",
        device_type.value()
    ))
}

fn mysql_failure(error: MysqlError, context: &'static str) -> FastApiError {
    tracing::error!(%error, "{context}");
    unhandled()
}

#[cfg(test)]
mod tests {
    #[test]
    fn artifact_reads_do_not_enable_app_remote_control_or_other_commands() {
        assert!(!super::app_artifact_read_allowed(
            false,
            "workspace_read_file_chunk"
        ));
        assert!(!super::app_artifact_read_allowed(true, "pwd"));
        assert!(!super::app_artifact_read_allowed(
            true,
            "environment_prepare"
        ));
        assert!(!super::app_artifact_read_allowed(
            true,
            "workspace_read_file_chunk"
        ));
        assert!(!super::app_artifact_read_allowed(false, "task_artifact"));
        assert!(super::app_artifact_read_allowed(true, "task_artifact"));
    }
    use super::*;
    use serde_json::json;

    #[test]
    fn workspace_commands_are_limited_to_folder_preparation() {
        assert!(workspace_operation("project_folder_status"));
        assert!(workspace_operation("git_clone"));
        for key in [
            "task_artifact",
            "environment_prepare",
            "sync_git_credentials",
            "workspace_tree",
            "pwd",
        ] {
            assert!(!workspace_operation(key));
        }
    }

    fn request() -> DeviceCommandRequest {
        DeviceCommandRequest {
            command_key: "workspace_tree".to_string(),
            path: Some("/work/tree".to_string()),
            args: Vec::new(),
            cwd: Some("/ignored".to_string()),
            env: Vec::new(),
            timeout_seconds: 15,
            max_output_bytes: 524288,
        }
    }

    #[test]
    fn payload_matches_the_source_dict_order_and_shape() {
        let payload = command_payload(
            &request(),
            "python3 -c 'tree'",
            &["python3".to_string(), "-c".to_string(), "tree".to_string()],
            15,
            524288,
            false,
        );
        assert_eq!(
            python_dumps(&payload),
            "{\"command\": \"python3 -c 'tree'\", \"cwd\": \"/work/tree\", \"args\": [], \
             \"argv\": [\"python3\", \"-c\", \"tree\"], \"env\": {}, \"timeout_seconds\": 15, \
             \"max_output_bytes\": 524288, \"command_key\": \"workspace_tree\"}"
        );
    }

    #[test]
    fn path_takes_precedence_and_empty_values_fall_back() {
        let mut request = request();
        request.path = Some(String::new());
        request.cwd = Some("/cwd".to_string());
        let payload = command_payload(&request, "pwd", &["pwd".to_string()], 60, 1024, false);
        assert_eq!(payload["cwd"], json!("/cwd"));

        request.path = None;
        request.cwd = None;
        let payload = command_payload(&request, "pwd", &["pwd".to_string()], 60, 1024, false);
        assert_eq!(payload["cwd"], Value::Null);
    }

    #[test]
    fn native_queries_preserve_arguments_and_environment() {
        for key in ["home_dir", "project_home", "ls_skills"] {
            let mut req = request();
            req.command_key = key.into();
            let build = |r: &DeviceCommandRequest| command_payload(r, "sh", &[], 10, 4096, false);
            assert_eq!(build(&req)["command_key"], key);
            req.args.push("arg".into());
            assert!(build(&req).get("command_key").is_none());
            req.args.clear();
            req.env.push(("LANG".into(), "C".into()));
            assert!(build(&req).get("command_key").is_none());
        }
    }

    #[test]
    fn command_key_is_only_sent_for_the_source_payload_keys() {
        let mut request = request();
        request.command_key = "pwd".to_string();
        let payload = command_payload(&request, "pwd", &["pwd".to_string()], 60, 1024, false);
        assert!(payload.get("command_key").is_none());
    }
}
