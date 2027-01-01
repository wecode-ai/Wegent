// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;
use std::{future::Future, pin::Pin};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Authenticated by the local endpoint, never decoded from RPC parameters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalEndpointRole {
    Client,
    Owner,
}

pub type TurnObserver = std::sync::Arc<dyn Fn(&crate::emitter::EventEnvelope) + Send + Sync>;

/// Releases a suspended Shell interaction and returns the bound attempt and its terminal delivery.
pub type CancelSuspendedTurn =
    Box<dyn FnOnce() -> Option<(String, BoxFuture<'static, bool>)> + Send>;

pub enum PlatformStopResult {
    Closed,
    Queued,
    Failed,
}

pub trait ShellTurn: Send + Sync {
    fn start(&self) -> BoxFuture<'_, crate::ExecutionOutcome>;
    fn interrupt(&self);
}

/// Authenticated protocol destination for one platform attempt.
pub trait PlatformTurn: Send + Sync {
    fn request(&self) -> wegent_protocol::ExecutionRequest;
    fn task_id(&self) -> &str;
    fn authorized(&self) -> bool;
    fn backend_origin(&self) -> Option<&str>;
    fn starting(&self, observer: Option<TurnObserver>);
    fn created(&self) -> BoxFuture<'_, Result<(), String>>;
    fn terminal(
        &self,
        outcome: crate::ExecutionOutcome,
    ) -> BoxFuture<'_, Option<crate::emitter::EventEnvelope>>;
    fn deliver_terminal(
        &self,
        event: crate::emitter::EventEnvelope,
    ) -> BoxFuture<'_, Result<(), String>>;
}

pub struct CodexRuntimeReadiness {
    pub binary_available: bool,
    pub account_usage_ready: bool,
}
/// Native transport guard. It is never carried in a Runtime RPC payload.
pub type SocketConnectionBinding = std::sync::Arc<dyn Fn() -> bool + Send + Sync>;

/// Runs a synchronous commit only while the socket and account are still current.
pub type SocketCommit = std::sync::Arc<dyn Fn(&mut dyn FnMut()) -> bool + Send + Sync>;

pub type DeviceRoleRelay =
    dyn Fn(Value, std::time::Duration) -> BoxFuture<'static, Result<Value, String>> + Send + Sync;

pub enum AppIpcRuntimeResult {
    Json(Value),
    Serialized(std::sync::Arc<serde_json::value::RawValue>),
}

pub trait RuntimeWorkHandler: Send + Sync {
    fn backend_connection_changed(&self) {}

    fn backend_device_registered(&self) {}

    fn bind_device_role_relay(&self, _backend: String, _relay: std::sync::Weak<DeviceRoleRelay>) {}

    fn handle_socket_role_result_ready(
        &self,
        _payload: Value,
        _binding: SocketConnectionBinding,
    ) -> Result<Value, AppIpcError> {
        Err(AppIpcError::new(
            "permission_denied",
            "A current device connection is required",
        ))
    }

    fn handle_runtime_rpc<'a>(&'a self, data: Value) -> BoxFuture<'a, Result<Value, AppIpcError>>;

    fn runtime_event_addresses_are_public(&self, _addresses: &[Option<&str>]) -> bool {
        true
    }

    fn create_personal_scoped_task(
        &self,
        _payload: Value,
    ) -> BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Scoped personal tasks are unavailable",
            ))
        })
    }

    fn codex_runtime_readiness(&self) -> BoxFuture<'_, Option<CodexRuntimeReadiness>> {
        Box::pin(async { None })
    }

    fn respond_personal_scoped_approval(&self, _payload: Value) -> Result<Value, AppIpcError> {
        Err(AppIpcError::new(
            "permission_denied",
            "Scoped personal approvals are unavailable",
        ))
    }

    fn send_personal_scoped(&self, _payload: Value) -> BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Scoped continuation unavailable",
            ))
        })
    }

    fn sync_account_scope(&self, _payload: Value) -> Result<Value, AppIpcError> {
        Err(AppIpcError::new(
            "permission_denied",
            "Scoped account unavailable",
        ))
    }

    fn capture_portable_send_scope(&self, _payload: &Value) -> Option<String> {
        None
    }

    fn capture_native_restore_scope(&self, _payload: &Value) -> Option<String> {
        None
    }

    fn restore_native_account_archive(
        &self,
        _payload: Value,
        _generation: String,
    ) -> BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Scoped native restore is unavailable",
            ))
        })
    }

    fn clear_sync_account_scope(&self) {}

    fn scoped_portable_feed(&self, _payload: Value) -> Result<Value, AppIpcError> {
        Err(AppIpcError::new(
            "permission_denied",
            "Scoped conversation history is unavailable",
        ))
    }

    fn handle_app_runtime_rpc<'a>(
        &'a self,
        data: Value,
        _role: LocalEndpointRole,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        self.handle_runtime_rpc(data)
    }

    fn handle_socket_codex_auth(
        &self,
        _data: Value,
        _commit: SocketCommit,
    ) -> BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Codex authentication replacement unavailable",
            ))
        })
    }

    fn handle_socket_runtime_rpc<'a>(
        &'a self,
        data: Value,
        _backend_url: String,
        _binding: SocketConnectionBinding,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        self.handle_runtime_rpc(data)
    }

    fn handle_app_ipc_task_list(
        &self,
        payload: Value,
    ) -> BoxFuture<'_, Result<AppIpcRuntimeResult, AppIpcError>> {
        let request = serde_json::json!({"method": "runtime.tasks.list", "payload": payload});
        Box::pin(async move {
            self.handle_app_runtime_rpc(request, LocalEndpointRole::Client)
                .await
                .map(AppIpcRuntimeResult::Json)
        })
    }

    fn running_platform_task_ids(&self, _scope: &str) -> Vec<String> {
        Vec::new()
    }

    fn submit_platform_turn<'a>(
        &'a self,
        _session: String,
        _subtask: String,
        _turn: std::sync::Arc<dyn PlatformTurn>,
        _shell: std::sync::Arc<dyn ShellTurn>,
    ) -> BoxFuture<'a, Result<crate::RunnerResult, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "runtime_unavailable",
                "Device scheduler unavailable",
            ))
        })
    }

    fn cancel_platform_turn<'a>(
        &'a self,
        _session: String,
        _subtask: Option<String>,
        _remember: bool,
        _reject_queued: bool,
        _suspended: CancelSuspendedTurn,
    ) -> BoxFuture<'a, PlatformStopResult> {
        Box::pin(async { PlatformStopResult::Failed })
    }

    /// Resolve the authenticated service owner without exposing account credentials to plugins.
    fn connection_service_owner<'a>(&'a self) -> BoxFuture<'a, Result<i64, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "cloud_unavailable",
                "Connected account is unavailable",
            ))
        })
    }

    /// The grant is supplied by the native endpoint, never deserialized from RPC input.
    fn handle_connection_read_rpc<'a>(
        &'a self,
        _method: &'a str,
        _payload: Value,
        _grant: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Verified connection reads are unavailable",
            ))
        })
    }

    /// Dispatch from the private worker endpoint with a native-owned account identity.
    fn handle_personal_coordination_rpc<'a>(
        &'a self,
        _owner: i64,
        _method: &'a str,
        _payload: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "permission_denied",
                "Personal coordination is unavailable",
            ))
        })
    }

    fn reconcile_new_task_binding<'a>(
        &'a self,
        _device_id: &'a str,
        _task_id: &'a str,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn handle_codex_app_server_rpc<'a>(
        &'a self,
        _data: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "codex_app_server_unavailable",
                "Codex app-server handler is not available",
            ))
        })
    }
}

pub trait BackendConnectionHandler: Send + Sync {
    fn configure_plugin_auth<'a>(
        &'a self,
        _params: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "plugin_auth_http_unsupported",
                "Native plugin authorization is unavailable",
            ))
        })
    }
    fn plugin_local_sync<'a>(
        &'a self,
        _params: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>> {
        Box::pin(async {
            Err(AppIpcError::new(
                "plugin_local_sync_unsupported",
                "Local plugin synchronization is unavailable",
            ))
        })
    }

    fn execute_plugin_auth<'a>(
        &'a self,
        params: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>>;
    fn migrate_plugin_auth<'a>(
        &'a self,
        params: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>>;
    fn configure_backend<'a>(&'a self, params: Value) -> BoxFuture<'a, Result<Value, AppIpcError>>;
    fn backend_quota<'a>(&'a self) -> BoxFuture<'a, Result<Value, AppIpcError>>;
    fn backend_status<'a>(&'a self) -> BoxFuture<'a, Result<Value, AppIpcError>>;
    fn plugin_device_route<'a>(
        &'a self,
        params: Value,
    ) -> BoxFuture<'a, Result<Value, AppIpcError>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppIpcError {
    pub code: String,
    pub message: String,
    pub retry_after_ms: Option<u64>,
    pub provider_code: Option<String>,
}

impl AppIpcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retry_after_ms: None,
            provider_code: None,
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new("bad_request", message)
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::new("permission_denied", message)
    }

    pub fn storage_error(message: impl Into<String>) -> Self {
        Self::new("storage_error", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::new("internal_error", message)
    }

    pub fn serialization_failed(message: impl Into<String>) -> Self {
        Self::new("serialization_failed", message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("unavailable", message)
    }

    pub fn invalid_response(message: impl Into<String>) -> Self {
        Self::new("invalid_response", message)
    }

    pub fn with_retry_after_ms(mut self, delay: u64) -> Self {
        self.retry_after_ms = Some(delay.clamp(1, 3_600_000));
        self
    }
}
