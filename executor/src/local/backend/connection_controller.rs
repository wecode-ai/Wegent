// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};

use serde_json::{json, Value};
use tokio::{sync::Mutex, task::JoinHandle};

use crate::{
    agents::backend_url::backend_http_client,
    config::device::{ConnectionConfig, DeviceConfig},
    local::{
        app_ipc::{AppIpcError, BackendConnectionHandler, RuntimeWorkHandler},
        event_stream::ExecutorEventHub,
    },
    logging::{format_executor_log, write_executor_error_line, write_executor_log_line},
};

use super::{
    LocalBackendConfig, LocalBackendRunner, LocalBackendTransport, SessionGatewayProfile,
    SocketIoTransport,
};

mod local_sync;
mod plugin_broker;
mod plugin_route;

use crate::local::plugin_import::PluginAccountScope;
use plugin_broker::BrokerOwner;

#[derive(Clone)]
pub struct LocalBackendConnectionController {
    base_config: DeviceConfig,
    runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
    runtime_event_hub: Option<ExecutorEventHub>,
    // The journal outlives individual connections; its delivery cursor must too.
    runtime_event_cursor: Arc<AtomicU64>,
    state: Arc<Mutex<LocalBackendConnectionState>>,
    /// Lightweight snapshot of the current connection shared with the
    /// runtime-work handler so App-IPC task runs can resolve backend
    /// credentials without relying on the executor process environment.
    connection_snapshot: Arc<StdMutex<Option<ConnectionConfig>>>,
    connection_status: Arc<AtomicBool>,
    device_route_id: Arc<StdMutex<Option<String>>>,
    local_sync_lock: Arc<Mutex<()>>,
    local_sync_foreground: Arc<StdMutex<std::collections::HashMap<std::path::PathBuf, usize>>>,
    plugin_auth: crate::plugin_account_auth::local_http::LocalAuthContext,
}

#[derive(Default)]
struct LocalBackendConnectionState {
    explicitly_disconnected: bool,
    profile: Option<LocalBackendConnectionProfile>,
    transport: Option<SocketIoTransport>,
    task: Option<JoinHandle<()>>,
    plugin_sync: Option<Arc<dyn super::capability::CapabilitySyncRpcHandler>>,
    plugin_broker: Option<crate::plugin_account_auth::broker::RunningBroker>,
    plugin_broker_owner: Option<BrokerOwner>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalBackendConnectionProfile {
    connection: ConnectionConfig,
    registration_device_type: Option<String>,
}

impl LocalBackendConnectionController {
    async fn auth_transport(
        &self,
    ) -> Result<crate::plugin_account_auth::local_http::LocalAuthContext, AppIpcError> {
        use crate::plugin_account_auth::PluginAuthTransport;
        if !self
            .plugin_auth
            .available(self.connection_status.load(Ordering::Acquire))
        {
            return Err(AppIpcError::new(
                "backend_connection_unavailable",
                "Connect this device before using account authentication",
            ));
        }
        Ok(self.plugin_auth.clone())
    }

    pub async fn start(config: DeviceConfig) -> Self {
        Self::start_internal(
            config,
            None,
            None,
            Arc::new(StdMutex::new(None)),
            Arc::new(StdMutex::new(None)),
        )
        .await
    }

    pub(crate) async fn start_with_runtime(
        config: DeviceConfig,
        runtime_work_handler: Arc<dyn RuntimeWorkHandler>,
        runtime_event_hub: ExecutorEventHub,
        connection_snapshot: Arc<StdMutex<Option<ConnectionConfig>>>,
        device_route_id: Arc<StdMutex<Option<String>>>,
    ) -> Self {
        Self::start_internal(
            config,
            Some(runtime_work_handler),
            Some(runtime_event_hub),
            connection_snapshot,
            device_route_id,
        )
        .await
    }

    async fn start_internal(
        mut config: DeviceConfig,
        runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
        runtime_event_hub: Option<ExecutorEventHub>,
        connection_snapshot: Arc<StdMutex<Option<ConnectionConfig>>>,
        device_route_id: Arc<StdMutex<Option<String>>>,
    ) -> Self {
        let initial_profile = normalized_connection(&config.connection).map(|connection| {
            LocalBackendConnectionProfile {
                connection,
                registration_device_type: None,
            }
        });
        config.connection = ConnectionConfig::default();
        let controller = Self {
            base_config: config,
            runtime_work_handler,
            runtime_event_hub,
            runtime_event_cursor: Arc::new(AtomicU64::new(0)),
            state: Arc::new(Mutex::new(LocalBackendConnectionState::default())),
            plugin_auth: crate::plugin_account_auth::local_http::LocalAuthContext::new(Arc::clone(
                &connection_snapshot,
            )),
            connection_snapshot,
            connection_status: Arc::new(AtomicBool::new(false)),
            device_route_id,
            local_sync_lock: Arc::new(Mutex::new(())),
            local_sync_foreground: Arc::new(StdMutex::new(std::collections::HashMap::new())),
        };
        controller
            .replace_connection(initial_profile, false, None)
            .await;
        controller
    }

    pub fn connection_snapshot(&self) -> Arc<StdMutex<Option<ConnectionConfig>>> {
        Arc::clone(&self.connection_snapshot)
    }

    async fn replace_connection(
        &self,
        mut profile: Option<LocalBackendConnectionProfile>,
        explicitly_disconnected: bool,
        offline_scope: Option<PluginAccountScope>,
    ) -> bool {
        let mut state = self.state.lock().await;
        let owner = BrokerOwner::for_profile(&self.base_config, profile.as_ref(), offline_scope);
        let restoring = state
            .plugin_broker_owner
            .as_ref()
            .zip(profile.as_ref())
            .is_some_and(|(current, next)| current.restores(&self.base_config, next));
        let unchanged = state.plugin_broker_owner == owner
            && (owner.is_none() || state.plugin_broker.is_some());
        // Runtime credentials can rotate without replacing the registered socket.
        let reuse_socket =
            state
                .profile
                .as_ref()
                .zip(profile.as_ref())
                .is_some_and(|(current, next)| {
                    current.registration_device_type == next.registration_device_type
                        && current.connection.backend_url == next.connection.backend_url
                        && resolved_socket_url(&current.connection)
                            == resolved_socket_url(&next.connection)
                        && current.connection.auth_token == next.connection.auth_token
                });
        // An aborted runner cannot report its own disconnect. Registration
        // reports a fresh connection, so there is no need to wake on startup.
        let status_changed = state.explicitly_disconnected != explicitly_disconnected
            || (!reuse_socket && state.task.is_some());
        state.explicitly_disconnected = explicitly_disconnected;
        // Status readers take the same lock and only see the committed profile.
        if status_changed {
            if let Some(hub) = &self.runtime_event_hub {
                hub.notify_backend_status_changed();
            }
        }
        if let Ok(mut snapshot) = self.connection_snapshot.lock() {
            if reuse_socket {
                if let (Some(current), Some(next)) = (snapshot.as_ref(), profile.as_mut()) {
                    let next = &mut next.connection;
                    if next.authenticated_user_id.is_none() {
                        next.authenticated_user_id = current.authenticated_user_id;
                    }
                    if next.authenticated_user_id == current.authenticated_user_id
                        && next.authenticated_user_name.is_none()
                    {
                        next.authenticated_user_name
                            .clone_from(&current.authenticated_user_name);
                    }
                }
            }
            if unchanged && state.profile == profile {
                return false;
            }
            let next = profile.as_ref().map(|value| &value.connection);
            let changed = match (snapshot.as_ref(), next) {
                (Some(old), Some(new)) => {
                    old.runtime_auth_token != new.runtime_auth_token
                        || old.authenticated_user_id != new.authenticated_user_id
                        || old.backend_url != new.backend_url
                }
                (old, next) => old.is_some() != next.is_some(),
            };
            *snapshot = next.cloned();
            drop(snapshot);
            if changed {
                crate::plugin_account_auth::broker::runtime::local_updated();
            }
        } else if unchanged && state.profile == profile {
            return false;
        }
        if let Some(handler) = &self.runtime_work_handler {
            handler.backend_connection_changed();
        }
        if !unchanged && !restoring {
            state.plugin_broker.take();
            if profile.is_none()
                || matches!(state.plugin_broker_owner, Some(BrokerOwner::Offline(_)))
            {
                self.plugin_auth.clear(match &owner {
                    Some(BrokerOwner::Offline(scope)) => Some(scope.clone()),
                    _ => None,
                });
            }
        }
        state.plugin_broker_owner = owner;
        if reuse_socket {
            self.ensure_plugin_broker(&mut state).await;
            state.profile = profile;
            return true;
        }

        if let Some(handler) = state.plugin_sync.take() {
            handler.invalidate_connection();
        }
        self.plugin_auth.socket(None, false);
        if let Some(task) = state.task.take() {
            self.connection_status.store(false, Ordering::Release);
            // Stop the old route producer before clearing the shared slot.
            task.abort();
            let _ = task.await;
        }
        if let Some(transport) = state.transport.take() {
            if let Err(error) = transport.disconnect().await {
                write_executor_error_line(&format_executor_log(
                    "local backend disconnect failed",
                    &[("error", error)],
                ));
            }
        }
        if let Ok(mut route_id) = self.device_route_id.lock() {
            *route_id = None;
        }

        if let Some(profile) = &profile {
            let config = device_config_for_profile(&self.base_config, profile);
            let backend_url = profile.connection.backend_url.clone();
            let socket_url = resolved_socket_url(&profile.connection);
            let transport = SocketIoTransport::default();
            let runner = if let (Some(handler), Some(event_hub)) =
                (&self.runtime_work_handler, &self.runtime_event_hub)
            {
                LocalBackendRunner::new_for_app_sidecar_with_event_hub(
                    LocalBackendConfig::from_device_config(config),
                    transport.clone(),
                    handler.clone(),
                    event_hub.clone(),
                    Some(Arc::clone(&self.connection_snapshot)),
                )
                .with_runtime_event_cursor(Arc::clone(&self.runtime_event_cursor))
            } else {
                LocalBackendRunner::new_with_default_runtime_work_handler(
                    LocalBackendConfig::from_device_config(config),
                    transport.clone(),
                    SessionGatewayProfile::AppSidecar,
                    Some(Arc::clone(&self.connection_snapshot)),
                )
            }
            .with_connection_status(Arc::clone(&self.connection_status));
            let handler = runner
                .capability_sync_handler
                .as_ref()
                .expect("default capability handler")
                .clone();
            state.plugin_sync = Some(handler);
            let runner = runner
                .with_device_route_id_slot(Arc::clone(&self.device_route_id))
                .with_external_plugin_auth_broker();
            let cloud_plugin_auth = plugin_auth_cloud_mode(&self.base_config, profile);
            self.plugin_auth
                .socket(Some(transport.clone()), cloud_plugin_auth);
            self.ensure_plugin_broker(&mut state).await;
            state.transport = Some(transport);
            state.task = Some(tokio::spawn(async move {
                if let Err(error) = runner.run_forever().await {
                    write_executor_error_line(&format_executor_log(
                        "local backend runner stopped",
                        &[
                            ("backend_url", backend_url),
                            ("socket_url", socket_url),
                            ("error", error),
                        ],
                    ));
                }
            }));
        } else {
            self.ensure_plugin_broker(&mut state).await;
        }

        state.profile = profile.clone();
        write_executor_log_line(&format_executor_log(
            "local backend connection reconfigured",
            &[
                ("connected", profile.is_some().to_string()),
                (
                    "backend_url",
                    profile
                        .as_ref()
                        .map(|value| value.connection.backend_url.clone())
                        .unwrap_or_default(),
                ),
                (
                    "socket_url",
                    profile
                        .as_ref()
                        .map(|value| resolved_socket_url(&value.connection))
                        .unwrap_or_default(),
                ),
                (
                    "registration_device_type",
                    profile
                        .as_ref()
                        .and_then(|value| value.registration_device_type.clone())
                        .unwrap_or_else(|| self.base_config.device_type.clone()),
                ),
            ],
        ));
        true
    }
}

impl BackendConnectionHandler for LocalBackendConnectionController {
    fn configure_plugin_auth<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move { self.plugin_auth.configure(params) })
    }
    fn plugin_local_sync<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(self.local_plugin_sync(params))
    }

    fn plugin_device_route<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(self.resolve_plugin_device_route(params))
    }

    fn execute_plugin_auth<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let request = serde_json::from_value(params).map_err(|_| {
                AppIpcError::new("plugin_auth_invalid_request", "Invalid execution request")
            })?;
            let transport = self.auth_transport().await?;
            let output =
                crate::plugin_account_auth::execute(transport, &auth_executor_home()?, request)
                    .await
                    .map_err(|error| AppIpcError::new(error.0, error.0))?;
            Ok(json!({"stdout": output}))
        })
    }

    fn migrate_plugin_auth<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Request {
                migration_id: String,
            }
            let request: Request = serde_json::from_value(params).map_err(|_| {
                AppIpcError::new("plugin_auth_invalid_request", "Invalid migration request")
            })?;
            let transport = self.auth_transport().await?;
            let home = auth_executor_home()?;
            let connection =
                crate::plugin_account_auth::migrate(transport, &home, &request.migration_id)
                    .await
                    .map_err(|error| AppIpcError::new(error.0, error.0))?;
            serde_json::to_value(connection).map_err(|_| {
                AppIpcError::new(
                    "plugin_auth_invalid_response",
                    "Invalid connection metadata",
                )
            })
        })
    }

    fn configure_backend<'a>(
        &'a self,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let profile = connection_profile_from_params(&params)?;
            let offline = plugin_broker::offline_scope(&params)?;
            let restoring = offline.is_some();
            let changed = self
                .replace_connection(
                    profile.clone(),
                    profile.is_none() && offline.is_none(),
                    offline,
                )
                .await;
            if restoring && self.state.lock().await.plugin_broker.is_none() {
                return Err(AppIpcError::new(
                    "plugin_auth_broker_unavailable",
                    "Local plugin service unavailable",
                ));
            }
            Ok(json!({
                "changed": changed,
                "connected": profile.is_some(),
                "backend_url": profile.as_ref().map(|value| &value.connection.backend_url),
                "socket_url": profile.as_ref().map(|value| resolved_socket_url(&value.connection)),
                "device_type": profile.as_ref().and_then(|value| value.registration_device_type.as_deref()),
            }))
        })
    }

    fn backend_status<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let state = self.state.lock().await;
            Ok(json!({
                "configured": state.profile.is_some(),
                "explicitly_disconnected": state.explicitly_disconnected,
                "connected": self.connection_status.load(Ordering::Acquire),
                "backend_url": state.profile.as_ref().map(|value| &value.connection.backend_url),
                "socket_url": state.profile.as_ref().map(|value| resolved_socket_url(&value.connection)),
                "device_type": state.profile.as_ref().and_then(|value| value.registration_device_type.as_deref()),
            }))
        })
    }

    fn backend_quota<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let connection = {
                let state = self.state.lock().await;
                state.profile.as_ref().map(|value| value.connection.clone())
            }
            .ok_or_else(|| {
                AppIpcError::new(
                    "backend_connection_unavailable",
                    "Backend connection is not configured",
                )
            })?;
            let endpoint = format!(
                "{}/api/quota/claude/quota",
                connection.backend_url.trim_end_matches('/')
            );
            let client = backend_http_client()
                .map_err(|error| AppIpcError::new("backend_quota_unavailable", error))?;
            let response = client
                .get(endpoint)
                .bearer_auth(&connection.auth_token)
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|error| {
                    AppIpcError::new("backend_quota_unavailable", error.to_string())
                })?;
            let status = response.status();
            let payload = response.json::<Value>().await.map_err(|error| {
                AppIpcError::new("backend_quota_invalid_response", error.to_string())
            })?;
            if !status.is_success() {
                return Err(AppIpcError::new(
                    "backend_quota_unavailable",
                    format!("Backend quota request failed with HTTP {status}"),
                ));
            }
            Ok(payload)
        })
    }
}

fn plugin_auth_cloud_mode(base: &DeviceConfig, profile: &LocalBackendConnectionProfile) -> bool {
    matches!(
        profile
            .registration_device_type
            .as_deref()
            .unwrap_or(&base.device_type),
        "cloud" | "remote"
    )
}

fn device_config_for_profile(
    base_config: &DeviceConfig,
    profile: &LocalBackendConnectionProfile,
) -> DeviceConfig {
    let mut config = base_config.clone();
    config.connection = profile.connection.clone();
    if let Some(device_type) = &profile.registration_device_type {
        config.device_type = device_type.clone();
    }
    config
}

fn normalized_connection(connection: &ConnectionConfig) -> Option<ConnectionConfig> {
    let backend_url = connection.backend_url.trim().trim_end_matches('/');
    let auth_token = connection.auth_token.trim();
    let runtime_auth_token = connection.runtime_auth_token.trim();
    if backend_url.is_empty() || auth_token.is_empty() {
        return None;
    }
    Some(ConnectionConfig {
        backend_url: backend_url.to_owned(),
        socket_url: resolved_socket_url(connection),
        auth_token: auth_token.to_owned(),
        authenticated_user_id: connection.authenticated_user_id,
        authenticated_user_name: connection.authenticated_user_name.clone(),
        runtime_auth_token: runtime_auth_token.to_owned(),
    })
}

fn resolved_socket_url(connection: &ConnectionConfig) -> String {
    let socket_url = connection.socket_url.trim().trim_end_matches('/');
    if socket_url.is_empty() {
        connection
            .backend_url
            .trim()
            .trim_end_matches('/')
            .to_owned()
    } else {
        socket_url.to_owned()
    }
}

fn connection_profile_from_params(
    params: &Value,
) -> Result<Option<LocalBackendConnectionProfile>, AppIpcError> {
    let Some(params) = params.as_object() else {
        return Err(AppIpcError::new(
            "bad_request",
            "Backend connection params must be an object",
        ));
    };
    let backend_url = optional_connection_field(params.get("backend_url"), "backend_url")?;
    let socket_url = optional_connection_field(params.get("socket_url"), "socket_url")?;
    let auth_token = optional_connection_field(params.get("auth_token"), "auth_token")?;
    let runtime_auth_token =
        optional_connection_field(params.get("runtime_auth_token"), "runtime_auth_token")?;
    let registration_device_type = optional_registration_device_type(params.get("device_type"))?;
    let authenticated_user_id = match params
        .get("authenticated_user_id")
        .filter(|id| !id.is_null())
    {
        Some(id) => Some(id.as_i64().filter(|id| *id > 0).ok_or_else(|| {
            AppIpcError::new(
                "bad_request",
                "authenticated_user_id must be a positive integer",
            )
        })?),
        None => None,
    };
    let authenticated_user_name = optional_connection_field(
        params.get("authenticated_user_name"),
        "authenticated_user_name",
    )?;
    match (
        backend_url,
        socket_url,
        auth_token,
        runtime_auth_token,
        registration_device_type,
    ) {
        (None, None, None, None, None) if authenticated_user_id.is_none() => Ok(None),
        (
            Some(backend_url),
            socket_url,
            Some(auth_token),
            runtime_auth_token,
            registration_device_type,
        ) => Ok(Some(LocalBackendConnectionProfile {
            connection: ConnectionConfig {
                backend_url: backend_url.trim_end_matches('/').to_owned(),
                socket_url: socket_url
                    .unwrap_or_else(|| backend_url.clone())
                    .trim_end_matches('/')
                    .to_owned(),
                auth_token,
                authenticated_user_id,
                authenticated_user_name,
                runtime_auth_token: runtime_auth_token.unwrap_or_default(),
            },
            registration_device_type,
        })),
        _ => Err(AppIpcError::new(
            "bad_request",
            "socket_url requires backend_url and auth_token",
        )),
    }
}

fn optional_registration_device_type(value: Option<&Value>) -> Result<Option<String>, AppIpcError> {
    let Some(device_type) = optional_connection_field(value, "device_type")? else {
        return Ok(None);
    };
    match device_type.as_str() {
        "app" | "remote" => Ok(Some(device_type)),
        _ => Err(AppIpcError::new(
            "bad_request",
            "device_type must be app or remote",
        )),
    }
}

fn optional_connection_field(
    value: Option<&Value>,
    name: &str,
) -> Result<Option<String>, AppIpcError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(Some(value.trim().to_owned())),
        _ => Err(AppIpcError::new(
            "bad_request",
            format!("{name} must be a non-empty string or null"),
        )),
    }
}

fn auth_executor_home() -> Result<std::path::PathBuf, AppIpcError> {
    Ok(crate::config::paths::executor_home())
}

#[cfg(test)]
mod tests {
    use axum::{http::HeaderMap, routing::get, Json, Router};
    use serde_json::json;
    use tokio::net::TcpListener;

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn disconnect_invalidates_the_installer_held_by_in_flight_http_work() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        use super::super::CapabilitySyncRpcHandler;
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        struct Installer(Arc<AtomicBool>);
        impl CapabilitySyncRpcHandler for Installer {
            fn invalidate_connection(&self) {
                self.0.store(true, Ordering::Release);
            }
            fn handle_sync_capabilities<'a>(
                &'a self,
                _: serde_json::Value,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = serde_json::Value> + Send + 'a>>
            {
                Box::pin(async { json!({}) })
            }
        }
        let controller = LocalBackendConnectionController::start(DeviceConfig::default()).await;
        let profile = json!({"backend_url":"http://127.0.0.1:9", "auth_token":"test-token"});
        controller.configure_backend(profile.clone()).await.unwrap();
        let invalidated = Arc::new(AtomicBool::new(false));
        controller.state.lock().await.plugin_sync = Some(Arc::new(Installer(invalidated.clone())));
        controller.configure_backend(profile).await.unwrap();
        assert!(!invalidated.load(Ordering::Acquire));
        controller.configure_backend(json!({})).await.unwrap();
        assert!(invalidated.load(Ordering::Acquire));
        assert!(controller.state.lock().await.plugin_sync.is_none());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn explicit_disconnect_is_distinct_from_a_fresh_executor_and_resets_on_connect() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        let controller = LocalBackendConnectionController::start(DeviceConfig::default()).await;
        assert_eq!(
            controller.backend_status().await.unwrap()["explicitly_disconnected"],
            false
        );
        controller.configure_backend(json!({})).await.unwrap();
        let status = controller.backend_status().await.unwrap();
        assert_eq!(status["configured"], false);
        assert_eq!(status["explicitly_disconnected"], true);
        controller
            .configure_backend(json!({
                "backend_url":"http://127.0.0.1:9", "auth_token":"test-token"
            }))
            .await
            .unwrap();
        assert_eq!(
            controller.backend_status().await.unwrap()["explicitly_disconnected"],
            false
        );
        let restarted = LocalBackendConnectionController::start(DeviceConfig::default()).await;
        assert_eq!(
            restarted.backend_status().await.unwrap()["explicitly_disconnected"],
            false
        );
    }

    use super::{connection_profile_from_params, LocalBackendConnectionController};
    use crate::{
        config::device::{ConnectionConfig, DeviceConfig},
        local::app_ipc::BackendConnectionHandler,
    };

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn publishes_the_initial_connection_to_the_shared_snapshot() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        let config = DeviceConfig {
            connection: ConnectionConfig {
                backend_url: "https://backend.example.com".to_owned(),
                socket_url: String::new(),
                auth_token: "wg-token".to_owned(),
                authenticated_user_id: None,
                authenticated_user_name: None,
                runtime_auth_token: "runtime-wg-token".to_owned(),
            },
            ..DeviceConfig::default()
        };

        let controller = LocalBackendConnectionController::start(config).await;
        let snapshot = controller.connection_snapshot();
        {
            let guard = snapshot.lock().unwrap();
            let connection = guard
                .as_ref()
                .expect("initial connection should be published");

            assert_eq!(connection.backend_url, "https://backend.example.com");
            assert_eq!(connection.auth_token, "wg-token");
            assert_eq!(connection.runtime_auth_token, "runtime-wg-token");
        }

        let status = controller
            .backend_status()
            .await
            .expect("backend status should be available");
        assert_eq!(status["configured"], true);
        assert_eq!(status["connected"], false);
    }

    #[test]
    fn connection_profile_retains_authenticated_account_name() {
        let profile = connection_profile_from_params(&json!({
            "backend_url": "https://backend.example.com",
            "auth_token": "session-token",
            "authenticated_user_id": 7,
            "authenticated_user_name": " yansheng3 ",
            "device_type": "app",
        }))
        .unwrap()
        .unwrap();

        assert_eq!(profile.connection.authenticated_user_id, Some(7));
        assert_eq!(
            profile.connection.authenticated_user_name.as_deref(),
            Some("yansheng3")
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn changing_backend_profile_invalidates_the_previous_plugin_route() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        let controller = LocalBackendConnectionController::start(DeviceConfig {
            connection: ConnectionConfig {
                backend_url: "http://127.0.0.1:9".to_owned(),
                auth_token: "old-token".to_owned(),
                authenticated_user_id: Some(7),
                ..ConnectionConfig::default()
            },
            ..DeviceConfig::default()
        })
        .await;
        *controller.device_route_id.lock().unwrap() = Some("app-record-42".to_owned());
        let unchanged = controller
            .configure_backend(json!({
                "backend_url": "http://127.0.0.1:9",
                "auth_token": "old-token",
                "authenticated_user_id": 7,
            }))
            .await
            .unwrap();
        assert_eq!(unchanged["changed"], false);
        assert_eq!(
            controller.device_route_id.lock().unwrap().as_deref(),
            Some("app-record-42")
        );

        let changed = controller
            .configure_backend(json!({
                "backend_url": "http://127.0.0.1:9",
                "auth_token": "new-token",
                "authenticated_user_id": 8,
            }))
            .await
            .unwrap();
        assert_eq!(changed["changed"], true);
        let snapshot = controller.connection_snapshot();
        assert_eq!(
            snapshot
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .authenticated_user_id,
            Some(8)
        );
        assert!(controller.device_route_id.lock().unwrap().is_none());

        *controller.device_route_id.lock().unwrap() = Some("app-record-71".to_owned());
        controller.configure_backend(json!({})).await.unwrap();
        assert!(snapshot.lock().unwrap().is_none());
        assert!(controller.device_route_id.lock().unwrap().is_none());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn rotating_runtime_credentials_preserves_the_running_device_route() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        let controller = LocalBackendConnectionController::start(DeviceConfig {
            connection: ConnectionConfig {
                backend_url: "http://127.0.0.1:9".to_owned(),
                auth_token: "socket-token".to_owned(),
                runtime_auth_token: "runtime-before".to_owned(),
                authenticated_user_id: Some(7),
                authenticated_user_name: Some("owner".to_owned()),
                ..ConnectionConfig::default()
            },
            ..DeviceConfig::default()
        })
        .await;
        let runner_id = controller.state.lock().await.task.as_ref().unwrap().id();
        *controller.device_route_id.lock().unwrap() = Some("app-record-71".to_owned());

        let result = controller
            .configure_backend(json!({
                "backend_url": "http://127.0.0.1:9",
                "auth_token": "socket-token",
                "runtime_auth_token": "runtime-after",
            }))
            .await
            .unwrap();

        assert_eq!(result["changed"], true);
        assert_eq!(
            controller.state.lock().await.task.as_ref().unwrap().id(),
            runner_id
        );
        assert_eq!(
            controller.device_route_id.lock().unwrap().as_deref(),
            Some("app-record-71")
        );
        {
            let snapshot = controller.connection_snapshot.lock().unwrap();
            let connection = snapshot.as_ref().unwrap();
            assert_eq!(connection.runtime_auth_token, "runtime-after");
            assert_eq!(connection.authenticated_user_id, Some(7));
            assert_eq!(connection.authenticated_user_name.as_deref(), Some("owner"));
        }
        controller.configure_backend(json!({})).await.unwrap();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide broker state across test runtimes.
    async fn reads_backend_quota_without_exposing_the_auth_token() {
        let _guard = crate::test_env::lock();
        let _broker = crate::plugin_account_auth::broker::test_lock().lock().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/api/quota/claude/quota",
                    get(|headers: HeaderMap| async move {
                        assert_eq!(
                            headers
                                .get("authorization")
                                .and_then(|value| value.to_str().ok()),
                            Some("Bearer wg-token")
                        );
                        Json(json!({
                            "data": {"remaining": 845.21},
                            "quota_source": "AIGC额度",
                        }))
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let controller = LocalBackendConnectionController::start(DeviceConfig {
            connection: ConnectionConfig {
                backend_url: format!("http://{address}"),
                socket_url: String::new(),
                auth_token: "wg-token".to_owned(),
                authenticated_user_id: None,
                authenticated_user_name: None,
                runtime_auth_token: "runtime-wg-token".to_owned(),
            },
            ..DeviceConfig::default()
        })
        .await;

        let quota = controller
            .backend_quota()
            .await
            .expect("backend quota should be available");

        assert_eq!(quota["data"]["remaining"], 845.21);
        assert_eq!(quota["quota_source"], "AIGC额度");
        server.abort();
    }

    #[test]
    fn plugin_broker_inherits_the_configured_cloud_mode_without_an_ipc_override() {
        let base = DeviceConfig {
            device_type: "cloud".into(),
            ..Default::default()
        };
        let mut profile = super::LocalBackendConnectionProfile {
            connection: Default::default(),
            registration_device_type: None,
        };
        assert!(super::plugin_auth_cloud_mode(&base, &profile));
        profile.registration_device_type = Some("app".into());
        assert!(!super::plugin_auth_cloud_mode(&base, &profile));
        profile.registration_device_type = Some("remote".into());
        assert!(super::plugin_auth_cloud_mode(&base, &profile));
    }

    #[test]
    fn dynamic_connection_preserves_distinct_socket_url() {
        let profile = connection_profile_from_params(&json!({
            "backend_url": "https://backend.example.com/",
            "socket_url": "wss://socket.example.com/",
            "auth_token": "wg-token",
            "runtime_auth_token": "runtime-wg-token",
            "device_type": "remote",
        }))
        .expect("connection should parse")
        .expect("connection should be configured");
        let connection = &profile.connection;

        assert_eq!(connection.backend_url, "https://backend.example.com");
        assert_eq!(connection.socket_url, "wss://socket.example.com");
        assert_eq!(connection.auth_token, "wg-token");
        assert_eq!(connection.runtime_auth_token, "runtime-wg-token");
        assert_eq!(profile.registration_device_type.as_deref(), Some("remote"));
    }

    #[test]
    fn dynamic_connection_rejects_socket_url_without_credentials() {
        let error = connection_profile_from_params(&json!({
            "socket_url": "wss://socket.example.com",
        }))
        .expect_err("socket-only connection should be rejected");

        assert_eq!(error.code, "bad_request");
    }

    #[test]
    fn dynamic_connection_rejects_non_exposure_device_types() {
        let error = connection_profile_from_params(&json!({
            "backend_url": "https://backend.example.com",
            "auth_token": "wg-token",
            "device_type": "local",
        }))
        .expect_err("local device type should not be accepted as an exposure profile");

        assert_eq!(error.code, "bad_request");
        assert_eq!(error.message, "device_type must be app or remote");
    }
}
