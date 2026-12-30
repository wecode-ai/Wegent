// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_redis::Redis as _;
use serde_json::{Map, Value, json};

use super::python_int;
use crate::device_commands::{
    DEFAULT_COMMAND_TIMEOUT_SECONDS, DEFAULT_MAX_OUTPUT_BYTES, MAX_COMMAND_TIMEOUT_SECONDS,
    MAX_OUTPUT_BYTES, add_executor_command_key, build_local_device_command_argv, python_str,
    python_truthy, resolve_local_device_command,
};
use crate::device_identity::DeviceType;
use crate::runtime_rpc::{self, CallFailure, RuntimeRpcError};
use crate::socketio_rpc::RpcError;
use crate::{RuntimeRequestServices, remote_control_is_enabled};

/// `LocalDeviceCommandService.execute_command`'s event name.
const EXECUTE_COMMAND_EVENT: &str = "device:execute_command";
/// `DeviceNamespace("/local-executor")`.
const LOCAL_EXECUTOR_NAMESPACE: &str = "/local-executor";
/// `SOCKET_ACK_GRACE_SECONDS` of the command service.
const COMMAND_SOCKET_ACK_GRACE_SECONDS: i64 = 5;

const SYNC_AUTH: &str = "sync_runtime_auth_file";

pub(super) enum CommandOrigin {
    Ipc,
    Heartbeat,
}

impl CommandOrigin {
    fn allows(&self, device_type: DeviceType, command_key: &str) -> bool {
        // App installations accept only this server-selected maintenance command.
        remote_control_is_enabled(device_type)
            || (matches!(self, Self::Heartbeat) && command_key == SYNC_AUTH)
    }
}

/// One failed command relay.
pub(super) enum CommandFailure {
    /// A source `RuntimeRpcError` raised by the route/policy step.
    Rpc(RuntimeRpcError),
    /// A source `DeviceCommandError`, rendered with a fixed ACK code.
    Device(String),
    TransportClosed(String),
    /// An unhandled source exception (database, Redis, argv construction).
    Internal,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RuntimeAuthSync {
    Synced,
    Offline,
    Failed(&'static str),
}

fn sync_outcome(result: Result<Value, CommandFailure>) -> RuntimeAuthSync {
    // Never include command output or the authentication environment in diagnostics.
    match result {
        Ok(ack) if ack["success"] == true => RuntimeAuthSync::Synced,
        Ok(_) => RuntimeAuthSync::Failed("negative_ack"),
        // A closed callback can also mean the Redis subscription ended.
        Err(CommandFailure::TransportClosed(_)) => RuntimeAuthSync::Failed("transport_closed"),
        Err(CommandFailure::Rpc(error)) if error.code == "device_offline" => {
            RuntimeAuthSync::Offline
        }
        Err(CommandFailure::Rpc(_)) => RuntimeAuthSync::Failed("route"),
        Err(CommandFailure::Device(_)) => RuntimeAuthSync::Failed("command"),
        Err(CommandFailure::Internal) => RuntimeAuthSync::Failed("internal"),
    }
}

/// Sync the saved auth file through the same owner-scoped device command path.
pub async fn sync_runtime_auth_file(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    device_id: &str,
    runtime: &str,
    content: &str,
) -> RuntimeAuthSync {
    let params = Map::from_iter([
        ("command_key".to_string(), json!(SYNC_AUTH)),
        (
            "env".to_string(),
            json!({
                "WEGENT_RUNTIME_CONFIG_RUNTIME": runtime,
                "WEGENT_RUNTIME_CONFIG_CONTENT": content,
            }),
        ),
    ]);
    let result = execute_device_command(
        app,
        user_id,
        device_id,
        &params,
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
        CommandOrigin::Heartbeat,
    )
    .await;
    sync_outcome(result)
}

/// `relay_ipc_request`'s `device.execute_command` branch through
/// `LocalDeviceCommandService.execute_command`.
#[allow(clippy::result_large_err)]
pub(super) async fn execute_device_command(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    device_id: &str,
    params: &Map<String, Value>,
    timeout_seconds: i64,
    origin: CommandOrigin,
) -> Result<Value, CommandFailure> {
    let command_key = params
        .get("command_key")
        .filter(|value| python_truthy(value))
        .map(python_str)
        .unwrap_or_default();
    let definition = resolve_local_device_command(&command_key)
        .map_err(|error| CommandFailure::Device(error.0))?;
    let Some(definition) = definition else {
        return Err(CommandFailure::Device(
            "Device command key is not configured".to_string(),
        ));
    };

    let route = match runtime_rpc::resolve_route(app, user_id, device_id).await {
        Ok(route) => route,
        Err(CallFailure::Rpc(error)) => return Err(CommandFailure::Rpc(error)),
        Err(CallFailure::Internal) => return Err(CommandFailure::Internal),
    };
    if !origin.allows(route.device_type, &command_key) {
        return Err(CommandFailure::Rpc(RuntimeRpcError {
            code: "remote_control_disabled".to_string(),
            message: runtime_rpc::REMOTE_CONTROL_DISABLED_MESSAGE.to_string(),
            retryable: Some(false),
            details: Some(json!({"deviceId": route.logical_device_id})),
        }));
    }

    let max_output_bytes = match params
        .get("max_output_bytes")
        .filter(|value| python_truthy(value))
    {
        None => DEFAULT_MAX_OUTPUT_BYTES,
        Some(value) => python_int(value).ok_or(CommandFailure::Internal)?,
    };
    let timeout_seconds = clamp_positive_int(
        timeout_seconds,
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
        MAX_COMMAND_TIMEOUT_SECONDS,
    );
    let max_output_bytes =
        clamp_positive_int(max_output_bytes, DEFAULT_MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);

    // resolve_route already verified this socket against the registered runtime instance.
    let payload = command_payload(
        &command_key,
        &definition,
        params,
        timeout_seconds,
        max_output_bytes,
    )
    .map_err(|error| {
        tracing::error!(%error, user_id, "device command argv construction failed");
        CommandFailure::Internal
    })?;

    let result = call_device_command(
        app,
        user_id,
        &route.runtime_device_id,
        &route.socket_id,
        payload,
        timeout_seconds,
    )
    .await?;
    if !result.is_object() {
        return Err(CommandFailure::Device(
            "Command RPC returned an invalid response".to_string(),
        ));
    }
    Ok(result)
}

fn command_payload(
    command_key: &str,
    definition: &crate::device_commands::CommandDefinition,
    params: &Map<String, Value>,
    timeout_seconds: i64,
    max_output_bytes: i64,
) -> Result<Value, crate::device_commands::CommandRegistryError> {
    let args = params
        .get("args")
        .filter(|value| value.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let argv_args = args
        .as_array()
        .unwrap()
        .iter()
        .map(python_str)
        .collect::<Vec<_>>();
    let argv = build_local_device_command_argv(&definition.command, &argv_args)?;
    let cwd = params
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .or_else(|| params.get("cwd").and_then(Value::as_str));
    let mut payload = json!({
        "command": definition.command,
        "cwd": cwd,
        "args": args,
        "argv": argv,
        "env": params.get("env").filter(|value| value.is_object()).cloned().unwrap_or_else(|| json!({})),
        "timeout_seconds": timeout_seconds,
        "max_output_bytes": max_output_bytes,
    });
    add_executor_command_key(
        payload
            .as_object_mut()
            .expect("command payload is an object"),
        command_key,
        definition.native_git,
    );
    Ok(payload)
}

/// The `device:execute_command` `sio.call` round trip.
#[allow(clippy::result_large_err)]
async fn call_device_command(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    device_id: &str,
    socket_id: &str,
    payload: Value,
    timeout_seconds: i64,
) -> Result<Value, CommandFailure> {
    let Some(rpc) = app.transport.socketio_rpc else {
        tracing::error!(user_id, "device command relay: no Socket.IO RPC subscriber");
        return Err(CommandFailure::Internal);
    };
    let Some(redis) = app.transport.redis else {
        tracing::error!(user_id, "device command relay: no Redis service");
        return Err(CommandFailure::Internal);
    };
    let call = rpc
        .begin(socket_id, LOCAL_EXECUTOR_NAMESPACE)
        .map_err(|error| {
            if matches!(error, RpcError::Closed) {
                return CommandFailure::TransportClosed(format!("Command RPC failed: {error}"));
            }
            tracing::error!(%error, user_id, "device command relay callback registration failed");
            CommandFailure::Device(format!("Command RPC failed: {error}"))
        })?;
    let data = crate::py_json::python_dumps(&Value::Array(vec![payload]));
    let message = crate::socketio_emit::emit_message_with_callback(
        EXECUTE_COMMAND_EVENT,
        &data,
        LOCAL_EXECUTOR_NAMESPACE,
        socket_id,
        Some((socket_id, call.id())),
    );
    if let Err(error) = redis
        .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
        .await
    {
        tracing::error!(%error, user_id, "device command relay publish failed");
        return Err(CommandFailure::Device(format!(
            "Command RPC failed: {error}"
        )));
    }

    let acknowledgement_seconds = timeout_seconds + COMMAND_SOCKET_ACK_GRACE_SECONDS;
    match call
        .wait(Duration::from_secs(acknowledgement_seconds.max(0) as u64))
        .await
    {
        Ok(args) => Ok(ack_argument(args)),
        Err(RpcError::Timeout) => Err(CommandFailure::Device(format!(
            "Command RPC timed out after {acknowledgement_seconds} seconds while waiting for \
             device '{device_id}' to acknowledge {EXECUTE_COMMAND_EVENT}. \
             Reconnect or upgrade the local executor and retry."
        ))),
        Err(RpcError::Closed) => Err(CommandFailure::TransportClosed(format!(
            "Command RPC failed because device '{device_id}' disconnected before acknowledging \
             {EXECUTE_COMMAND_EVENT}."
        ))),
        Err(RpcError::Unavailable(reason)) => Err(CommandFailure::Device(format!(
            "Command RPC failed: {reason}"
        ))),
    }
}

/// `sio.call`'s return value: the single positional acknowledgement argument.
fn ack_argument(args: Value) -> Value {
    match args {
        Value::Array(mut items) if items.len() == 1 => items.remove(0),
        other => other,
    }
}

/// `_clamp_positive_int`: a non-positive value is the default, and the result
/// is capped at the source's upper bound.
fn clamp_positive_int(value: i64, default: i64, upper_bound: i64) -> i64 {
    if value <= 0 {
        default
    } else {
        value.min(upper_bound)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::object;
    use super::*;

    #[test]
    fn app_heartbeat_permission_cannot_be_requested_by_command_key() {
        assert!(CommandOrigin::Heartbeat.allows(DeviceType::App, SYNC_AUTH));
        assert!(!CommandOrigin::Ipc.allows(DeviceType::App, SYNC_AUTH));
        assert!(!CommandOrigin::Heartbeat.allows(DeviceType::App, "read_runtime_auth_file"));
        assert!(CommandOrigin::Ipc.allows(DeviceType::Remote, "pwd"));
    }

    #[test]
    fn offline_sync_is_distinct_from_failed_routes_and_commands() {
        let route = |code: &str| {
            Err(CommandFailure::Rpc(RuntimeRpcError {
                code: code.into(),
                message: String::new(),
                retryable: None,
                details: None,
            }))
        };
        assert_eq!(
            sync_outcome(route("device_offline")),
            RuntimeAuthSync::Offline
        );
        assert_eq!(
            sync_outcome(Err(CommandFailure::TransportClosed(String::new()))),
            RuntimeAuthSync::Failed("transport_closed")
        );
        assert!(matches!(
            sync_outcome(route("runtime_route_missing")),
            RuntimeAuthSync::Failed(_)
        ));
        assert!(matches!(
            sync_outcome(Ok(json!({"success":false}))),
            RuntimeAuthSync::Failed(_)
        ));
        assert_eq!(
            sync_outcome(Ok(json!({"success":true}))),
            RuntimeAuthSync::Synced
        );
    }

    #[test]
    fn command_payload_preserves_the_resolved_command_key_for_executor_gates() {
        let payload = command_payload(
            "git_clone", &crate::device_commands::CommandDefinition {
                command: "git clone".into(), post_processor: None, native_git: true,
            }, &object(json!({
                "args":["--branch","invalid..branch","--single-branch","https://example.test/repo.git","/target"],
                "path":"/parent", "cwd":"/ignored", "env":{"GIT_TERMINAL_PROMPT":"0"},
            })), 300, 512,
        ).unwrap();
        assert_eq!(payload["command_key"], "git_clone");
        assert_eq!(
            payload["argv"],
            json!([
                "git",
                "clone",
                "--branch",
                "invalid..branch",
                "--single-branch",
                "https://example.test/repo.git",
                "/target"
            ])
        );
        assert_eq!(payload["cwd"], "/parent");
        assert_eq!(payload["env"]["GIT_TERMINAL_PROMPT"], "0");
        assert_eq!(payload["timeout_seconds"], 300);
        assert_eq!(payload["max_output_bytes"], 512);
    }

    #[test]
    fn overridden_commands_do_not_enter_native_git_execution() {
        let definition = crate::device_commands::CommandDefinition {
            command: "echo overridden".into(),
            post_processor: None,
            native_git: false,
        };
        let payload = command_payload("git_clone", &definition, &Map::new(), 60, 512).unwrap();
        assert!(payload.get("command_key").is_none());
        assert_eq!(payload["argv"], json!(["echo", "overridden"]));
    }

    #[test]
    fn command_payload_clamps_match_the_command_service() {
        assert_eq!(clamp_positive_int(0, 60, 600), 60);
        assert_eq!(clamp_positive_int(900, 60, 600), 600);
        assert_eq!(clamp_positive_int(30, 60, 600), 30);
    }

    #[test]
    fn socket_arguments_unwrap_one_positional_value() {
        assert_eq!(
            ack_argument(json!([{"exit_code": 0}])),
            json!({"exit_code": 0})
        );
        assert_eq!(ack_argument(json!([])), json!([]));
    }
}
