// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    env,
    future::{pending, Future},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use futures_util::{stream, StreamExt, TryStreamExt};
use serde_json::{json, Value};
use tokio::{
    sync::{broadcast, Mutex as AsyncMutex, Notify, OnceCell},
    task::JoinHandle,
    time::{sleep, sleep_until, Instant},
};

use crate::{
    agents::{resolve_codex_binary, AgentCommandPlanner, AgentProcessEngine},
    config::device::{ConnectionConfig, DeviceConfig},
    local::{
        app_ipc::{AppIpcError, AppIpcServer, RuntimeWorkHandler},
        command::{CommandHandler, CommandRequest, DeviceCommandHandler},
        environment_prepare::execute_environment_prepare,
        event_stream::{event_sequence, ExecutorEventHub},
        plugin_import::PluginAccountScope,
        session::{LocalSessionHandler, SessionType, TerminalEvent},
        session_gateway::start_session_gateway,
        workspace_files::{execute_workspace_file_command, is_workspace_file_command},
    },
    logging::{
        format_executor_log, log_executor_event, write_executor_error_line, write_executor_log_line,
    },
    protocol::ExecutionRequest,
    runtime_work::RuntimeWorkRpcHandler,
    server::TaskRunner,
};

mod capability;
mod client;
mod config;
mod connection;
mod connection_controller;
mod connection_service;
mod connector_sync;
mod extension;
mod handlers;
mod reconcile_diagnostics;
mod runtime_events;
pub(crate) mod runtime_rpc_encoding;
mod session_events;
mod socket_transport;
mod tasks;
mod terminal_relay;
#[cfg(test)]
mod tests;
mod upgrade;

pub use capability::{CapabilityReportProvider, CapabilitySyncRpcHandler, HttpPackageProvider};
pub use client::{
    build_runtime_auth_file_report, LocalBackendClient, LocalBackendEventSink, RegisteredDevice,
};
pub use config::{is_usable_device_ip, LocalBackendConfig};
pub use connection_controller::LocalBackendConnectionController;
pub use extension::{DeviceExtensionHandler, DeviceExtensionRunner};
pub use socket_transport::SocketIoTransport;
pub use tasks::{LocalTaskController, PlatformTaskAdapter};
pub use upgrade::{LocalDeviceUpgradeHandler, LocalUpgradeService};

use capability::{default_capability_sync_handler, DefaultCapabilityReporter};
use extension::default_extension_handler;
use runtime_rpc_encoding::SocketResponseEncoder;
use session_events::{
    app_sidecar_session_handler, default_session_handler, session_result_payload,
    session_start_request, value_string, value_u16,
};
use upgrade::default_upgrade_handler;

const TASK_EXECUTE_EVENT: &str = "task:execute";
const TASK_CANCEL_EVENT: &str = "task:cancel";
const TASK_CLOSE_SESSION_EVENT: &str = "task:close-session";
const CHAT_MESSAGE_EVENT: &str = "chat:message";
const DEVICE_EXECUTE_COMMAND_EVENT: &str = "device:execute_command";
const DEVICE_SYNC_CAPABILITIES_EVENT: &str = "device:sync_capabilities";
const DEVICE_START_TERMINAL_SESSION_EVENT: &str = "device:start_terminal_session";
const DEVICE_START_CODE_SERVER_SESSION_EVENT: &str = "device:start_code_server_session";
const TERMINAL_ATTACH_EVENT: &str = "terminal:attach";
const TERMINAL_ACK_EVENT: &str = "terminal:ack";
const TERMINAL_INPUT_EVENT: &str = "terminal:input";
const TERMINAL_RESIZE_EVENT: &str = "terminal:resize";
const TERMINAL_CLOSE_EVENT: &str = "terminal:close";
const TERMINAL_OUTPUT_EVENT: &str = "terminal:output";
const TERMINAL_EXIT_EVENT: &str = "terminal:exit";
const TERMINAL_OUTPUT_BATCH_DELAY: Duration = Duration::from_millis(3);
const TERMINAL_DELIVERY_TIMEOUT: Duration = Duration::from_secs(10);
const TERMINAL_SESSION_DELIVERY_CONCURRENCY: usize = 8;
const RUNTIME_RPC_EVENT: &str = "runtime:rpc";
const RUNTIME_EVENT_EVENT: &str = "runtime:event";
const RUNTIME_TASKS_AVAILABLE_EVENT: &str = "runtime.tasks.available";
const RUNTIME_EVENT_CONNECTION_POLL_INTERVAL: Duration = Duration::from_millis(250);

const DEVICE_UPGRADE_EVENT: &str = "device:upgrade";
const DEVICE_RUN_EXTENSION_EVENT: &str = "device:run_extension";
const APP_IPC_DEVICE_ID_ENV: &str = "WEGENT_APP_IPC_DEVICE_ID";
const MAX_CONSECUTIVE_HEARTBEAT_FAILURES: u32 = 2;

#[derive(Clone, Copy)]
enum SessionGatewayProfile {
    AppSidecar,
    Standalone,
}

pub(super) type TransportFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;
pub type EventHandler =
    Arc<dyn Fn(Value) -> Pin<Box<dyn Future<Output = Option<Value>> + Send>> + Send + Sync>;
/// A synchronous state notification that cannot await transport operations.
pub type ConnectionClosedHandler = Arc<dyn Fn() + Send + Sync>;

pub trait DeviceUpgradeHandler: Send + Sync + 'static {
    fn handle_upgrade<'a>(
        &'a self,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>>;
}

pub trait LocalBackendTransport: Clone + Send + Sync + 'static {
    fn plugin_auth_account_scope(&self) -> Option<Value> {
        None
    }
    fn connect<'a>(&'a self, config: &'a LocalBackendConfig) -> TransportFuture<'a, ()>;
    fn disconnect<'a>(&'a self) -> TransportFuture<'a, ()>;
    fn call<'a>(
        &'a self,
        event: &'a str,
        payload: Value,
        timeout: Duration,
    ) -> TransportFuture<'a, Value>;
    fn emit<'a>(&'a self, event: &'a str, payload: Value) -> TransportFuture<'a, ()>;
    fn on(&self, event: &str, handler: EventHandler);
    /// Observe closure of the current connection without replacing RPC handlers.
    fn on_close(&self, handler: ConnectionClosedHandler);
}

pub struct LocalBackendRunner<
    T,
    R = PlatformTaskAdapter<AgentProcessEngine, LocalBackendEventSink<T>>,
> where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    client: LocalBackendClient<T>,
    connection_snapshot: Arc<Mutex<Option<ConnectionConfig>>>,
    runner: R,
    command_handler: Arc<dyn DeviceCommandHandler>,
    runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
    device_role_relay: Option<Arc<wegent_execution_contracts::ipc::DeviceRoleRelay>>,
    task_controller: Option<Arc<dyn LocalTaskController>>,
    capability_sync_handler: Option<Arc<dyn CapabilitySyncRpcHandler>>,
    verified_capability_scope: Arc<OnceCell<PluginAccountScope>>,
    session_handler: Option<Arc<Mutex<LocalSessionHandler>>>,
    start_session_gateway: bool,
    upgrade_handler: Option<Arc<dyn DeviceUpgradeHandler>>,
    upgrade_service: Option<Arc<dyn LocalUpgradeService>>,
    extension_handler: Option<Arc<dyn DeviceExtensionHandler>>,
    runtime_event_forwarder: Option<JoinHandle<()>>,
    runtime_event_hub: Option<ExecutorEventHub>,
    runtime_event_cursor: Arc<AtomicU64>,
    connection_status: Arc<AtomicBool>,
    connection_epoch: Arc<Mutex<u64>>,
    runtime_pull_lock: Arc<AsyncMutex<()>>,
    runtime_pull_pending: Arc<AtomicBool>,
    plugin_reconcile_lock: Arc<AsyncMutex<()>>,
    plugin_reconcile_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    plugin_reconcile_clock: Arc<reconcile_diagnostics::ClockDomain>,
    plugin_reconcile_pending_registration: Arc<Mutex<Option<RegisteredDevice>>>,
    /// Latest backend-assigned record route id for this Runtime registration.
    device_route_id: Arc<Mutex<Option<String>>>,
    registered_device: Arc<Mutex<Option<RegisteredDevice>>>,
    external_plugin_auth_broker: bool,
    connector_sync_trigger: Arc<Notify>,
}

impl<T, R> Drop for LocalBackendRunner<T, R>
where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    fn drop(&mut self) {
        self.connection_status.store(false, Ordering::Release);
        if let Some(forwarder) = self.runtime_event_forwarder.take() {
            forwarder.abort();
        }
        if let Some(task) = self
            .plugin_reconcile_task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            task.abort();
        }
    }
}

impl<T> LocalBackendRunner<T>
where
    T: LocalBackendTransport,
{
    pub fn new(config: LocalBackendConfig, transport: T) -> Self {
        Self::new_with_default_runtime_work_handler(
            config,
            transport,
            SessionGatewayProfile::Standalone,
            None,
        )
    }

    pub fn new_for_app_sidecar(config: LocalBackendConfig, transport: T) -> Self {
        Self::new_with_default_runtime_work_handler(
            config,
            transport,
            SessionGatewayProfile::AppSidecar,
            None,
        )
    }

    fn new_with_default_runtime_work_handler(
        config: LocalBackendConfig,
        transport: T,
        session_gateway_profile: SessionGatewayProfile,
        connection_snapshot: Option<crate::agents::model_gateway::ConnectionSnapshot>,
    ) -> Self {
        let (runtime_event_tx, _) = broadcast::channel(super::RUNTIME_EVENT_BUFFER_CAPACITY);
        let device_route_id = Arc::new(Mutex::new(None));
        let connection_snapshot = connection_snapshot
            .unwrap_or_else(|| Arc::new(Mutex::new(connection_snapshot_from_config(&config))));
        let runtime_work_handler: Arc<dyn RuntimeWorkHandler> = Arc::new(
            RuntimeWorkRpcHandler::with_event_sender_and_backend_connection(
                config.device_id.clone(),
                resolve_codex_binary(),
                runtime_event_tx.clone(),
                Some(Arc::clone(&connection_snapshot)),
                Some(device_route_id.clone()),
            )
            .with_connection_observation_device_type(&config.device_type),
        );
        let event_hub = ExecutorEventHub::new(runtime_event_tx)
            .with_runtime_work_handler(runtime_work_handler.clone());
        event_hub.ensure_started();
        Self::new_with_runtime_work_handler(
            config,
            transport,
            runtime_work_handler,
            event_hub,
            session_gateway_profile,
            Some(connection_snapshot),
        )
        .with_device_route_id_slot(device_route_id)
    }

    pub fn new_for_app_sidecar_with_shared_runtime_work_handler(
        config: LocalBackendConfig,
        transport: T,
        runtime_work_handler: Arc<dyn RuntimeWorkHandler>,
        runtime_event_rx: broadcast::Receiver<Value>,
    ) -> Self {
        let event_hub =
            ExecutorEventHub::from_receiver(runtime_event_rx, runtime_work_handler.clone());
        Self::new_for_app_sidecar_with_event_hub(
            config,
            transport,
            runtime_work_handler,
            event_hub,
            None,
        )
    }

    pub(crate) fn new_for_app_sidecar_with_event_hub(
        config: LocalBackendConfig,
        transport: T,
        runtime_work_handler: Arc<dyn RuntimeWorkHandler>,
        event_hub: ExecutorEventHub,
        connection_snapshot: Option<crate::agents::model_gateway::ConnectionSnapshot>,
    ) -> Self {
        Self::new_with_runtime_work_handler(
            config,
            transport,
            runtime_work_handler,
            event_hub,
            SessionGatewayProfile::AppSidecar,
            connection_snapshot,
        )
    }

    fn new_with_runtime_work_handler(
        config: LocalBackendConfig,
        transport: T,
        runtime_work_handler: Arc<dyn RuntimeWorkHandler>,
        event_hub: ExecutorEventHub,
        session_gateway_profile: SessionGatewayProfile,
        connection_snapshot: Option<crate::agents::model_gateway::ConnectionSnapshot>,
    ) -> Self {
        let scope = config.backend_url.trim_end_matches('/').to_owned();
        let heartbeat_scope = scope.clone();
        let scheduler = runtime_work_handler.clone();
        let client = LocalBackendClient::with_capability_reporter(
            config,
            transport,
            DefaultCapabilityReporter::new(),
        )
        .with_running_task_ids(move || scheduler.running_platform_task_ids(&heartbeat_scope));
        let connection_snapshot = connection_snapshot.unwrap_or_else(|| {
            Arc::new(Mutex::new(connection_snapshot_from_config(&client.config)))
        });
        let sink = LocalBackendEventSink::new(client.clone());
        let runner = PlatformTaskAdapter::new(
            AgentProcessEngine::new(AgentCommandPlanner::from_env())
                .with_gateway_connection(Some(connection_snapshot.clone())),
            sink,
            runtime_work_handler.clone(),
            scope,
        )
        .with_connection(client.config.clone(), connection_snapshot.clone());
        let mut backend = Self::from_client_and_runner(client, runner.clone());
        let role_transport = backend.client.transport.clone();
        let role_config = backend.client.config.clone();
        let role_snapshot = connection_snapshot.clone();
        let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> =
            Arc::new(move |payload, timeout| {
                let transport = role_transport.clone();
                let is_current = role_snapshot.lock().ok().is_some_and(|snapshot| {
                    snapshot.as_ref().is_some_and(|current| {
                        current.backend_url == role_config.backend_url
                            && config::normalize_token(&current.auth_token)
                                == role_config.auth_token
                            && role_config
                                .authenticated_user_id
                                .is_none_or(|owner| current.authenticated_user_id == Some(owner))
                    })
                });
                Box::pin(async move {
                    if !is_current {
                        return Err("The device relay connection changed".to_owned());
                    }
                    transport.call("runtime:request", payload, timeout).await
                })
            });
        runtime_work_handler.bind_device_role_relay(
            backend.client.config.backend_url.clone(),
            Arc::downgrade(&relay),
        );
        backend.device_role_relay = Some(relay);
        backend.connection_snapshot = connection_snapshot;
        backend.task_controller = Some(Arc::new(runner));
        backend.runtime_work_handler = Some(runtime_work_handler);
        backend.runtime_event_hub = Some(event_hub);
        backend.capability_sync_handler = Some(Arc::new(default_capability_sync_handler(
            backend.client.config.as_ref(),
        )));
        let session_handler = match session_gateway_profile {
            SessionGatewayProfile::AppSidecar => app_sidecar_session_handler(Some(
                backend.client.config.local_workspace_root.clone(),
            )),
            SessionGatewayProfile::Standalone => {
                default_session_handler(Some(backend.client.config.local_workspace_root.clone()))
            }
        };
        backend.start_session_gateway = session_handler.gateway_enabled;
        backend.session_handler = Some(Arc::new(Mutex::new(session_handler)));
        backend.upgrade_handler = Some(Arc::new(default_upgrade_handler(
            backend.client.clone(),
            backend.task_controller.clone(),
            backend.client.config.update.clone(),
        )));
        backend.extension_handler = Some(Arc::new(default_extension_handler()));
        backend
    }
}

impl<T, R> LocalBackendRunner<T, R>
where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    pub fn with_task_runner(config: LocalBackendConfig, transport: T, runner: R) -> Self {
        let client = LocalBackendClient::new(config, transport);
        Self::from_client_and_runner(client, runner)
    }

    pub fn from_client_and_runner(client: LocalBackendClient<T>, runner: R) -> Self {
        let connection_snapshot =
            Arc::new(Mutex::new(connection_snapshot_from_config(&client.config)));
        Self {
            client,
            connection_snapshot,
            runner,
            command_handler: Arc::new(CommandHandler),
            runtime_work_handler: None,
            device_role_relay: None,
            task_controller: None,
            capability_sync_handler: None,
            verified_capability_scope: Arc::new(OnceCell::new()),
            session_handler: None,
            start_session_gateway: false,
            upgrade_handler: None,
            upgrade_service: None,
            extension_handler: None,
            runtime_event_forwarder: None,
            runtime_event_hub: None,
            runtime_event_cursor: Arc::new(AtomicU64::new(0)),
            connection_status: Arc::new(AtomicBool::new(false)),
            connection_epoch: Arc::new(Mutex::new(0)),
            runtime_pull_lock: Arc::new(AsyncMutex::new(())),
            runtime_pull_pending: Arc::new(AtomicBool::new(false)),
            plugin_reconcile_lock: Arc::new(AsyncMutex::new(())),
            plugin_reconcile_task: Arc::new(Mutex::new(None)),
            plugin_reconcile_clock: Arc::new(reconcile_diagnostics::ClockDomain::default()),
            plugin_reconcile_pending_registration: Arc::new(Mutex::new(None)),
            device_route_id: Arc::new(Mutex::new(None)),
            registered_device: Arc::new(Mutex::new(None)),
            external_plugin_auth_broker: false,
            connector_sync_trigger: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn with_external_plugin_auth_broker(mut self) -> Self {
        self.external_plugin_auth_broker = true;
        self
    }

    pub(crate) fn with_runtime_event_cursor(mut self, cursor: Arc<AtomicU64>) -> Self {
        self.runtime_event_cursor = cursor;
        self
    }

    pub fn with_connection_status(mut self, connection_status: Arc<AtomicBool>) -> Self {
        self.connection_status = connection_status;
        self
    }

    /// Share the slot that receives the backend-assigned device route id.
    pub fn with_device_route_id_slot(mut self, slot: Arc<Mutex<Option<String>>>) -> Self {
        self.device_route_id = slot;
        self
    }

    pub fn with_task_controller<C>(mut self, controller: C) -> Self
    where
        C: LocalTaskController,
    {
        let controller = Arc::new(controller);
        self.task_controller = Some(controller.clone());
        self.client = self
            .client
            .clone()
            .with_running_task_ids(move || controller.running_task_ids());
        self
    }

    pub fn with_capability_sync_handler<H>(mut self, handler: H) -> Self
    where
        H: CapabilitySyncRpcHandler,
    {
        self.capability_sync_handler = Some(Arc::new(handler));
        self
    }

    pub fn with_session_handler(mut self, handler: LocalSessionHandler) -> Self {
        self.session_handler = Some(Arc::new(Mutex::new(handler)));
        self
    }

    pub fn without_session_gateway(mut self) -> Self {
        self.start_session_gateway = false;
        self
    }

    pub fn with_upgrade_handler<H>(mut self, handler: H) -> Self
    where
        H: DeviceUpgradeHandler,
    {
        self.upgrade_handler = Some(Arc::new(handler));
        self.upgrade_service = None;
        self
    }

    pub fn with_upgrade_service<S>(mut self, service: S) -> Self
    where
        S: LocalUpgradeService,
    {
        self.upgrade_handler = None;
        self.upgrade_service = Some(Arc::new(service));
        self
    }

    pub fn with_extension_handler<H>(mut self, handler: H) -> Self
    where
        H: DeviceExtensionHandler,
    {
        self.extension_handler = Some(Arc::new(handler));
        self
    }

    pub fn register_handlers(&self) {
        self.client
            .transport
            .on_close(self.connection_closed_handler());
        self.client
            .transport
            .on(TASK_EXECUTE_EVENT, self.task_handler());
        self.client
            .transport
            .on(TASK_CANCEL_EVENT, self.cancel_handler());
        self.client
            .transport
            .on(TASK_CLOSE_SESSION_EVENT, self.close_session_handler());
        self.client
            .transport
            .on(CHAT_MESSAGE_EVENT, self.task_handler());
        self.client
            .transport
            .on(DEVICE_EXECUTE_COMMAND_EVENT, self.device_command_handler());
        self.client.transport.on(
            DEVICE_SYNC_CAPABILITIES_EVENT,
            self.capability_sync_handler(),
        );
        if matches!(self.client.config.device_type.as_str(), "cloud" | "remote") {
            self.client
                .transport
                .on("plugin.auth.changed", self.plugin_auth_changed_handler());
        }
        if matches!(self.client.config.device_type.as_str(), "local" | "app") {
            self.client.transport.on(
                "plugin.auth.source_resync_requested",
                self.plugin_auth_source_resync_handler(),
            );
        }
        self.client.transport.on(
            DEVICE_START_TERMINAL_SESSION_EVENT,
            self.session_start_handler(SessionType::Terminal),
        );
        self.client.transport.on(
            DEVICE_START_CODE_SERVER_SESSION_EVENT,
            self.session_start_handler(SessionType::CodeServer),
        );
        self.client
            .transport
            .on(TERMINAL_ATTACH_EVENT, self.terminal_attach_handler());
        self.client
            .transport
            .on(TERMINAL_ACK_EVENT, self.terminal_ack_handler());
        self.client
            .transport
            .on(TERMINAL_INPUT_EVENT, self.terminal_input_handler());
        self.client
            .transport
            .on(TERMINAL_RESIZE_EVENT, self.terminal_resize_handler());
        self.client
            .transport
            .on(TERMINAL_CLOSE_EVENT, self.terminal_close_handler());
        self.client
            .transport
            .on(RUNTIME_RPC_EVENT, self.runtime_rpc_handler());
        self.client.transport.on(
            RUNTIME_TASKS_AVAILABLE_EVENT,
            self.runtime_tasks_available_handler(),
        );
        self.client
            .transport
            .on(DEVICE_UPGRADE_EVENT, self.upgrade_handler());
        self.client
            .transport
            .on(DEVICE_RUN_EXTENSION_EVENT, self.extension_handler());
    }

    fn trigger_runtime_work_poll(&self) {
        let Some(handler) = self.runtime_work_handler.clone() else {
            return;
        };
        schedule_runtime_work_poll(
            self.client.clone(),
            handler,
            Arc::clone(&self.runtime_pull_lock),
            Arc::clone(&self.runtime_pull_pending),
        );
    }
}

fn schedule_runtime_work_poll<T>(
    client: LocalBackendClient<T>,
    handler: Arc<dyn RuntimeWorkHandler>,
    pull_lock: Arc<AsyncMutex<()>>,
    pull_pending: Arc<AtomicBool>,
) where
    T: LocalBackendTransport,
{
    pull_pending.store(true, Ordering::Release);
    tokio::spawn(poll_available_runtime_work(
        client,
        handler,
        pull_lock,
        pull_pending,
    ));
}

async fn poll_available_runtime_work<T>(
    client: LocalBackendClient<T>,
    handler: Arc<dyn RuntimeWorkHandler>,
    pull_lock: Arc<AsyncMutex<()>>,
    pull_pending: Arc<AtomicBool>,
) where
    T: LocalBackendTransport,
{
    loop {
        let Ok(guard) = pull_lock.try_lock() else {
            return;
        };
        pull_pending.store(false, Ordering::Release);
        drain_available_runtime_work(&client, &handler).await;
        drop(guard);

        if !pull_pending.swap(false, Ordering::AcqRel) {
            return;
        }
    }
}

async fn drain_available_runtime_work<T>(
    client: &LocalBackendClient<T>,
    handler: &Arc<dyn RuntimeWorkHandler>,
) where
    T: LocalBackendTransport,
{
    let capacity = match handler
        .handle_runtime_rpc(json!({
            "method": "runtime.capacity.get",
            "payload": {},
        }))
        .await
    {
        Ok(capacity) => capacity,
        Err(error) => {
            write_executor_error_line(&format_executor_log(
                "runtime capacity read failed",
                &[("error", error.message)],
            ));
            return;
        }
    };
    let Some(capacity) = capacity
        .get("categories")
        .and_then(|categories| categories.get("agent"))
    else {
        write_executor_error_line("Runtime capacity is missing the agent category");
        return;
    };
    let limit = capacity.get("limit").and_then(Value::as_u64).unwrap_or(0);
    let active = capacity
        .get("active")
        .and_then(Value::as_u64)
        .unwrap_or(limit);
    let queued = capacity
        .get("queued")
        .and_then(Value::as_u64)
        .unwrap_or(limit);
    let available = limit.saturating_sub(active.saturating_add(queued));
    if available == 0 {
        return;
    }
    let catalog = match handler
        .handle_runtime_rpc(json!({
            "method": "runtime.runner.catalog", "payload": {"backendReport": true},
        }))
        .await
    {
        Ok(catalog) => catalog,
        Err(error) => {
            write_executor_error_line(&format_executor_log(
                "runner catalog read failed",
                &[("error", error.message)],
            ));
            return;
        }
    };
    for _ in 0..available {
        let mut retried_failed_execution = false;
        let work = loop {
            match client
                .pull_runtime_work(client.config.heartbeat_timeout, catalog.clone())
                .await
            {
                Ok(work) => break work,
                Err(error) => {
                    write_executor_error_line(&format_executor_log(
                        "runtime task pull failed",
                        &[("error", error)],
                    ));
                    if retried_failed_execution {
                        return;
                    }
                    retried_failed_execution = true;
                }
            }
        };
        for intent in work.workspace_cleanup_intents {
            if intent.get("action").and_then(Value::as_str) == Some("release") {
                match client
                    .claim_workspace_cleanup(&intent, client.config.heartbeat_timeout)
                    .await
                {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(error) => {
                        write_executor_error_line(&format_executor_log(
                            "workspace cleanup claim failed",
                            &[("error", error)],
                        ));
                        continue;
                    }
                }
            }
            let response = match handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.worktrees.apply_issue_cleanup",
                    "payload": intent,
                }))
                .await
            {
                Ok(response) => response,
                Err(error) => runtime_error_response(error),
            };
            if response.get("success").and_then(Value::as_bool) != Some(true) {
                write_executor_error_line(&format_executor_log(
                    "workspace cleanup intent deferred",
                    &[(
                        "error",
                        response
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("Runtime rejected workspace cleanup")
                            .to_owned(),
                    )],
                ));
                continue;
            }
            if let Err(error) = client
                .acknowledge_workspace_cleanup(&intent, client.config.heartbeat_timeout)
                .await
            {
                write_executor_error_line(&format_executor_log(
                    "workspace cleanup acceptance report failed",
                    &[("error", error)],
                ));
            }
        }
        let Some(task) = work.task else {
            return;
        };
        let Some(payload) = task.get("payload").cloned() else {
            write_executor_error_line("runtime task pull returned no payload");
            return;
        };
        let method =
            if payload.get("dispatchKind").and_then(Value::as_str) == Some("collaboration_group") {
                "runtime.collaboration.dispatch"
            } else if payload.get("runtimeAction").and_then(Value::as_str) == Some("send") {
                "runtime.tasks.send"
            } else {
                "runtime.tasks.create"
            };
        let response = match handler
            .handle_runtime_rpc(json!({
                "method": method,
                "payload": payload,
            }))
            .await
        {
            Ok(response) => response,
            Err(error) => runtime_error_response(error),
        };
        let accepted = response.get("success").and_then(Value::as_bool) == Some(true);
        if let Err(error) = client
            .acknowledge_runtime_task(&task, accepted, &response, client.config.heartbeat_timeout)
            .await
        {
            write_executor_error_line(&format_executor_log(
                "runtime task acceptance report failed",
                &[("error", error)],
            ));
        }
        if !accepted {
            return;
        }
    }
}

fn id_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(id_value_string)
}

fn id_value_string(value: &Value) -> Option<String> {
    match value {
        Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

pub fn local_backend_connection_failure_log_line(backend_url: &str, error: &str) -> String {
    format_executor_log(
        "local backend connection failed",
        &[
            ("backend_url", backend_url.to_owned()),
            ("error", error.to_owned()),
        ],
    )
}

pub fn local_backend_starting_log_line(backend_url: &str, device_id: &str) -> String {
    format_executor_log(
        "local backend runner starting",
        &[
            ("backend_url", backend_url.to_owned()),
            ("device_id", device_id.to_owned()),
        ],
    )
}

pub fn local_backend_registered_log_line(backend_url: &str, device_id: &str) -> String {
    format_executor_log(
        "local backend registered",
        &[
            ("backend_url", backend_url.to_owned()),
            ("device_id", device_id.to_owned()),
        ],
    )
}

pub fn local_backend_heartbeat_failure_log_line(backend_url: &str, error: &str) -> String {
    format_executor_log(
        "local backend heartbeat failed",
        &[
            ("backend_url", backend_url.to_owned()),
            ("error", error.to_owned()),
        ],
    )
}

pub async fn serve_local_app_sidecar(config: DeviceConfig) -> Result<(), String> {
    local_app_ipc_server(config).await?.serve_stdio().await
}

pub(crate) async fn serve_local_app_endpoint(
    config: DeviceConfig,
    endpoint: &str,
    token: &str,
    owner_token: &str,
    on_listening: impl FnOnce() + Send,
) -> Result<(), String> {
    let started = Instant::now();
    log_executor_event(
        "app IPC local endpoint startup",
        &[("phase", "server_initialization_started".to_owned())],
    );
    let server = local_app_ipc_server(config).await?;
    log_executor_event(
        "app IPC local endpoint startup",
        &[
            ("phase", "server_initialized".to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
    server
        .serve_local_endpoint_with_ready(endpoint, token, owner_token, on_listening)
        .await
}

async fn local_app_ipc_server(config: DeviceConfig) -> Result<AppIpcServer, String> {
    let started = Instant::now();
    let backend_config = LocalBackendConfig::from_device_config(config.clone());
    let app_ipc_device_id = app_ipc_sidecar_device_id(&backend_config);
    let runtime_instance_id = backend_config.runtime_instance_id.clone();
    let (runtime_event_tx, _) = broadcast::channel(super::RUNTIME_EVENT_BUFFER_CAPACITY);
    let backend_connection_snapshot: Arc<Mutex<Option<ConnectionConfig>>> =
        Arc::new(Mutex::new(None));
    let device_route_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let runtime_work_handler: Arc<dyn RuntimeWorkHandler> = Arc::new(
        RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            app_ipc_device_id.clone(),
            resolve_codex_binary(),
            runtime_event_tx.clone(),
            Some(backend_connection_snapshot.clone()),
            Some(device_route_id.clone()),
        ),
    );
    let event_hub = ExecutorEventHub::new(runtime_event_tx.clone())
        .with_runtime_work_handler(runtime_work_handler.clone());
    event_hub.ensure_started();
    log_executor_event(
        "app IPC local endpoint startup",
        &[
            ("phase", "runtime_handler_ready".to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
    let backend_connection = LocalBackendConnectionController::start_with_runtime(
        config,
        runtime_work_handler.clone(),
        event_hub.clone(),
        backend_connection_snapshot,
        device_route_id.clone(),
    )
    .await;
    log_executor_event(
        "app IPC local endpoint startup",
        &[
            ("phase", "backend_controller_ready".to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
    let server = AppIpcServer::new_with_event_channels(runtime_event_tx.clone(), event_hub.clone())
        .with_device_id(app_ipc_device_id)
        .with_device_name(backend_config.device_name)
        .with_runtime_instance_id(runtime_instance_id)
        .with_device_route_id_slot(device_route_id)
        .with_shared_runtime_work_handler(runtime_work_handler, runtime_event_tx, event_hub)
        .with_backend_connection_handler(backend_connection);
    log_executor_event(
        "app IPC local endpoint startup",
        &[
            ("phase", "server_assembled".to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
    Ok(server)
}

pub async fn serve_remote_local_backend(config: DeviceConfig) -> Result<(), String> {
    let backend_config = LocalBackendConfig::from_device_config(config);
    let runner = LocalBackendRunner::new(backend_config, SocketIoTransport::default());
    // Keep the connection supervisor out of the nested startup futures.
    let mut service = Box::pin(connection_service::supervise(&runner));
    tokio::select! {
        result = runner.run_forever() => result,
        _ = &mut service => unreachable!("connection supervision stays available for retries"),
    }
}

fn app_ipc_sidecar_device_id(config: &LocalBackendConfig) -> String {
    env::var(APP_IPC_DEVICE_ID_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| config.device_id.clone())
}

/// Snapshot of the static connection used by the remote backend runner path.
/// The App sidecar path instead shares the live controller snapshot so
/// `executor.backend.configure` updates reach running tasks immediately.
fn connection_snapshot_from_config(config: &LocalBackendConfig) -> Option<ConnectionConfig> {
    let backend_url = config.backend_url.trim();
    let auth_token = config.auth_token.trim();
    if backend_url.is_empty() || auth_token.is_empty() {
        return None;
    }
    Some(ConnectionConfig {
        backend_url: backend_url.to_owned(),
        socket_url: config.socket_url.trim().trim_end_matches('/').to_owned(),
        auth_token: auth_token.to_owned(),
        runtime_auth_token: config.runtime_auth_token.clone(),
        authenticated_user_id: None,
        authenticated_user_name: None,
    })
}

fn normalize_local_task_request(request: &mut ExecutionRequest, config: &LocalBackendConfig) {
    if request.is_local_project() {
        request.clear_backend_credentials();
        if request.device_id.as_deref().unwrap_or("").trim().is_empty() {
            request.device_id = Some(config.device_id.clone());
        }
        return;
    }
    if request
        .backend_url
        .as_deref()
        .unwrap_or("")
        .trim()
        .is_empty()
    {
        request.backend_url = Some(config.backend_url.clone());
    }
    let personal_credentials = !request.project_group_execution();
    if personal_credentials
        && request
            .auth_token
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        request.auth_token = Some(config.auth_token.clone());
    }
    if personal_credentials
        && request
            .runtime_auth_token
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
        && !config.runtime_auth_token.trim().is_empty()
    {
        request.runtime_auth_token = Some(config.runtime_auth_token.clone());
    }
    if request.device_id.as_deref().unwrap_or("").trim().is_empty() {
        request.device_id = Some(config.device_id.clone());
    }
    crate::agents::bind_backend_model_gateway(request, &config.backend_url);
}

fn runtime_error_response(error: AppIpcError) -> Value {
    json!({
        "success": false,
        "code": error.code,
        "error": error.message,
    })
}
