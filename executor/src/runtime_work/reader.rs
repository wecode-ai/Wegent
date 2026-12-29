//! Authenticated Runtime IPC with explicit operation allowlists.
use std::{io::Read, sync::Weak, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use wegent_execution_contracts::ipc::DeviceRoleRelay;

use crate::{
    config::device::ConnectionConfig,
    local::{
        app_ipc::AppIpcError,
        backend::{LocalBackendTransport, SocketIoTransport},
    },
    protocol::ExecutionRequest,
    workbench_control::read_budget::ReadBudget,
};

#[derive(Clone)]
pub(super) struct DeviceRoleConnection {
    pub(super) backend: String,
    pub(super) relay: Weak<DeviceRoleRelay>,
}

enum RelayTransport {
    Session(SocketIoTransport),
    Device(Weak<DeviceRoleRelay>),
}

pub(super) struct RuntimeReader {
    transport: RelayTransport,
    budget: ReadBudget,
    personal_device_read: bool,
}

impl RuntimeReader {
    pub(super) fn on_device(connection: DeviceRoleConnection, budget: ReadBudget) -> Self {
        Self {
            transport: RelayTransport::Device(connection.relay),
            budget,
            personal_device_read: false,
        }
    }

    pub(super) async fn connect(
        request: &ExecutionRequest,
        connection: &ConnectionConfig,
        budget: ReadBudget,
    ) -> Result<Self, AppIpcError> {
        let backend = crate::agents::request_backend_url(request)
            .ok_or_else(|| AppIpcError::new("cloud_unavailable", "Cloud connection is required"))?;
        let token = request
            .auth_token
            .as_deref()
            .filter(|token| !token.is_empty())
            .ok_or_else(|| {
                AppIpcError::new("cloud_unavailable", "Cloud authorization is required")
            })?;
        Self::connect_with(&backend, token, connection, false, budget).await
    }

    pub(super) async fn connect_account(
        connection: &ConnectionConfig,
        budget: ReadBudget,
    ) -> Result<Self, AppIpcError> {
        Self::connect_with(
            &connection.backend_url,
            &connection.auth_token,
            connection,
            connection.auth_token.starts_with("wg-"),
            budget,
        )
        .await
    }

    async fn connect_with(
        backend: &str,
        token: &str,
        connection: &ConnectionConfig,
        device_read: bool,
        budget: ReadBudget,
    ) -> Result<Self, AppIpcError> {
        let socket_url = configured_socket_url(backend, connection)?;
        let namespace = if device_read {
            "/wework-runtime-read"
        } else {
            "/wework-runtime"
        };
        let transport = SocketIoTransport::for_namespace(namespace);
        budget
            .read("devices", "runtime.connect", async {
                transport
                    .connect_authenticated(socket_url, token)
                    .await
                    .map_err(|_| {
                        AppIpcError::new("cloud_unavailable", "Runtime relay connection failed")
                    })
            })
            .await?;
        Ok(Self {
            transport: RelayTransport::Session(transport),
            budget,
            personal_device_read: device_read,
        })
    }

    pub(super) fn enforces_transcript_access(&self) -> bool {
        self.personal_device_read
    }

    pub(super) fn remaining(&self) -> Duration {
        self.budget.remaining()
    }

    pub(super) async fn close(self) {
        let cleanup_limit = Duration::from_secs(10);
        let remaining = self.budget.remaining().min(cleanup_limit);
        let RelayTransport::Session(transport) = self.transport else {
            return;
        };
        // Finish disconnecting even if the caller has no time left to wait.
        let cleanup = tokio::spawn(async move {
            let _ = tokio::time::timeout(cleanup_limit, transport.disconnect()).await;
        });
        let _ = tokio::time::timeout(remaining, cleanup).await;
    }

    pub(super) async fn request(
        &self,
        device: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        if !wegent_protocol::is_runtime_read_method(method) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Only existing Runtime read operations are allowed",
            ));
        }
        self.relay(device, method, params).await
    }

    pub(super) async fn model_turn(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.collaboration.model_turn", params)
            .await
    }

    pub(super) async fn manager_profiles(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.collaboration.manager_profiles", params)
            .await
    }

    pub(super) async fn record_assistant_placement(
        &self,
        device: &str,
        user: i64,
        role: &str,
    ) -> Result<Value, AppIpcError> {
        self.relay(
            device,
            "runtime.stand_in.execution_placement",
            json!({"userId":user,"roleId":role}),
        )
        .await
    }

    pub(super) async fn start_role_task(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.stand_in.role_task.start", params)
            .await
    }

    pub(super) async fn assistant_share_definition(
        &self,
        device: &str,
        user: i64,
        id: &str,
    ) -> Result<wegent_protocol::assistant_share::AssistantShareDefinition, AppIpcError> {
        let value = self
            .relay(
                device,
                wegent_protocol::assistant_share::ASSISTANT_SHARE_DEFINITION_METHOD,
                json!({"userId": user, "kind": "assistant", "id": id}),
            )
            .await?;
        let definition: wegent_protocol::assistant_share::AssistantShareDefinition =
            serde_json::from_value(value).map_err(|_| invalid_response())?;
        if definition.key() != ("assistant", id) {
            return Err(invalid_response());
        }
        Ok(definition)
    }

    pub(super) async fn verify_role_task(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.stand_in.role_task.verify", params)
            .await
    }

    pub(super) async fn cancel_role_task(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.stand_in.role_task.accept_cancel", params)
            .await
    }

    pub(super) async fn role_task_status(
        &self,
        device: &str,
        params: Value,
    ) -> Result<Value, AppIpcError> {
        self.relay(device, "runtime.stand_in.role_task.status", params)
            .await
    }

    async fn relay(
        &self,
        device: &str,
        method: &str,
        mut params: Value,
    ) -> Result<Value, AppIpcError> {
        let id = format!("runtime-relay-{}", uuid::Uuid::new_v4());
        // Match the desktop's operation budgets, bounded by this read's deadline.
        let timeout = Duration::from_secs(match method {
            // Role status reads a bounded transcript. A disconnected target must not
            // consume the shared reconciliation budget and stall other results.
            "runtime.tasks.transcript" | "runtime.stand_in.role_task.status" => 15,
            "runtime.tasks.transcript.search" => 130,
            _ => 75,
        })
        .min(self.remaining());
        let role_verification = method == "runtime.stand_in.role_task.verify";
        let grace_seconds = if !role_verification && timeout.as_secs() > 10 {
            10
        } else {
            1
        };
        let relay_seconds = timeout.as_secs().saturating_sub(grace_seconds).max(1);
        if role_verification {
            let relay_ms = Duration::from_secs(relay_seconds).min(timeout).as_millis() as u64;
            let remaining = params["issueGrantTimeoutMs"].as_u64().unwrap_or(relay_ms);
            params["issueGrantTimeoutMs"] = json!(remaining.min(relay_ms));
        }
        self.budget
            .read(device, method, async {
                let request = json!({"type":"request","id":id,"method":method,
                    "params":params,"device_id":device,"timeout_seconds":relay_seconds});
                let reply = match &self.transport {
                    RelayTransport::Session(transport) => {
                        transport.call("runtime:request", request, timeout).await
                    }
                    RelayTransport::Device(relay) => {
                        let relay = relay.upgrade().ok_or_else(|| {
                            AppIpcError::new(
                                "cloud_unavailable",
                                "The device relay connection is closed",
                            )
                        })?;
                        relay(request, timeout).await
                    }
                };
                let ack = reply.map_err(|error| {
                    AppIpcError::new(
                        if self.budget.remaining().is_zero() {
                            "query_timeout"
                        } else if error.ends_with("timed out") {
                            "device_timeout"
                        } else {
                            "device_query_failed"
                        },
                        "Runtime relay request failed",
                    )
                })?;
                // Socket.IO callbacks pass positional arguments as an array.
                let ack = ack.as_array().and_then(|args| args.first()).unwrap_or(&ack);
                if ack["id"] != id {
                    return Err(invalid_response());
                }
                if ack["ok"] != true || ack["error"].is_object() {
                    return Err(AppIpcError::new(
                        ack["error"]["code"]
                            .as_str()
                            .unwrap_or("device_query_failed"),
                        "The Runtime relay rejected the request",
                    ));
                }
                let result = decode_response(ack["result"].clone())?;
                check_success(&result)?;
                Ok(result)
            })
            .await
    }

    pub(super) async fn transcript(
        &self,
        device: &str,
        mut params: Value,
    ) -> Result<Value, AppIpcError> {
        params["transcriptProtocolVersion"] = json!(2);
        let mut transfer = super::transcript_transport::TranscriptDecoder::default();
        loop {
            let response = self
                .request(device, "runtime.tasks.transcript", params.clone())
                .await?;
            if response.get("transcriptProtocolVersion").is_none() {
                return Ok(response);
            }
            if let Some(page) = transfer.push(&response)? {
                check_success(&page)?;
                return Ok(page);
            }
            params["transcriptTransfer"] = response["transfer"].clone();
            let request = params["transcriptTransfer"]
                .as_object_mut()
                .ok_or_else(invalid_response)?;
            let snapshot = request.remove("snapshotId").ok_or_else(invalid_response)?;
            let offset = request.remove("nextOffset").ok_or_else(invalid_response)?;
            *request = serde_json::Map::from_iter([
                ("snapshotId".into(), snapshot),
                ("offset".into(), offset),
            ]);
        }
    }
}

fn configured_socket_url<'a>(
    backend: &str,
    connection: &'a ConnectionConfig,
) -> Result<&'a str, AppIpcError> {
    use crate::agents::runtime_capabilities::api_url;
    let invalid_url =
        |_| AppIpcError::new("invalid_configuration", "Invalid backend connection URL");
    if api_url(&connection.backend_url, "/").map_err(invalid_url)?
        != api_url(backend, "/").map_err(invalid_url)?
    {
        return Err(AppIpcError::new(
            "backend_connection_changed",
            "The calling conversation and current desktop connection use different backends",
        ));
    }
    if connection.socket_url.trim().is_empty() {
        return Err(AppIpcError::new(
            "backend_connection_unavailable",
            "The desktop Runtime connection is not configured",
        ));
    }
    // The connection controller already resolves this endpoint for the desktop.
    Ok(&connection.socket_url)
}

fn decode_response(result: Value) -> Result<Value, AppIpcError> {
    match result.get("__runtimeRpcEncoding").and_then(Value::as_str) {
        None => Ok(result),
        Some("gzip+base64+json") => {
            let bytes = STANDARD
                .decode(result["payload"].as_str().ok_or_else(invalid_response)?)
                .map_err(|_| invalid_response())?;
            let mut unpacked = Vec::new();
            flate2::read::GzDecoder::new(bytes.as_slice())
                .read_to_end(&mut unpacked)
                .map_err(|_| invalid_response())?;
            serde_json::from_slice(&unpacked).map_err(|_| invalid_response())
        }
        _ => Err(invalid_response()),
    }
}

fn check_success(result: &Value) -> Result<(), AppIpcError> {
    if !result.is_object() {
        return Err(invalid_response());
    }
    if result["success"] == false {
        return Err(AppIpcError::new(
            result["error"]["code"]
                .as_str()
                .or_else(|| result["code"].as_str())
                .unwrap_or("device_query_failed"),
            "Runtime returned a failed operation",
        ));
    }
    Ok(())
}

pub(super) fn invalid_response() -> AppIpcError {
    AppIpcError::new("invalid_response", "Invalid Runtime relay response")
}

#[cfg(test)]
pub(super) mod tests;
