// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fmt,
    future::Future,
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::Map;
use serde_json::{json, Value};

use crate::{emitter::EventEnvelope, runner::EventSink, runtime_work::runtime_features};

use super::{
    capability::{CapabilityReportProvider, DefaultCapabilityReporter},
    LocalBackendConfig, LocalBackendTransport,
};

const REGISTER_EVENT: &str = "device:register";
const HEARTBEAT_EVENT: &str = "device:heartbeat";
const RUNTIME_TASK_PULL_EVENT: &str = "runtime.tasks.pull";
const RUNTIME_TASK_ACCEPT_EVENT: &str = "runtime.tasks.accept";
const RUNTIME_WORKSPACE_CLEANUP_CLAIM_EVENT: &str = "runtime.workspace_cleanup.claim";
const RUNTIME_WORKSPACE_CLEANUP_ACCEPT_EVENT: &str = "runtime.workspace_cleanup.accept";

pub struct RuntimeWorkPull {
    pub task: Option<Value>,
    pub workspace_cleanup_intents: Vec<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegisteredDevice {
    pub route_id: String,
    /// The owned Device Kind primary key returned by this registration.
    pub record_id: Option<i64>,
    /// Effective type after the backend validates a managed cloud identity.
    pub device_type: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum RawEventCallError {
    Transport(String),
    Rejected {
        code: Option<String>,
        message: String,
        retryable: bool,
        terminal_end_dispatched: bool,
    },
}

impl fmt::Display for RawEventCallError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(message) => formatter.write_str(message),
            Self::Rejected { code, message, .. } => match code {
                Some(code) => write!(formatter, "{message} ({code})"),
                None => formatter.write_str(message),
            },
        }
    }
}

#[derive(Clone)]
pub struct LocalBackendClient<T>
where
    T: LocalBackendTransport,
{
    pub(super) config: Arc<LocalBackendConfig>,
    pub(super) transport: T,
    running_tasks: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    capability_reporter: Arc<dyn CapabilityReportProvider>,
    runtime_transfer_port: Arc<Mutex<Option<u16>>>,
    pub(super) remote_task_access: crate::runtime_work::remote_task_access::RemoteTaskAccess,
}

impl<T> LocalBackendClient<T>
where
    T: LocalBackendTransport,
{
    pub fn new(config: LocalBackendConfig, transport: T) -> Self {
        Self::with_capability_reporter(config, transport, DefaultCapabilityReporter::new())
    }

    pub fn with_capability_reporter<R>(
        config: LocalBackendConfig,
        transport: T,
        capability_reporter: R,
    ) -> Self
    where
        R: CapabilityReportProvider,
    {
        Self {
            config: Arc::new(config),
            transport,
            running_tasks: Arc::new(Vec::new),
            capability_reporter: Arc::new(capability_reporter),
            runtime_transfer_port: Arc::new(Mutex::new(None)),
            remote_task_access: crate::runtime_work::remote_task_access::RemoteTaskAccess::from_env(
            ),
        }
    }

    pub async fn connect(&self) -> Result<(), String> {
        if self.config.backend_url.trim().is_empty() {
            return Err("WEGENT_BACKEND_URL is required for local backend mode".to_owned());
        }
        if self.config.auth_token.trim().is_empty() {
            return Err("WEGENT_AUTH_TOKEN is required for local backend mode".to_owned());
        }
        self.transport.connect(&self.config).await
    }

    pub async fn disconnect(&self) -> Result<(), String> {
        self.transport.disconnect().await
    }

    /// Register this device and return its backend-assigned route and record key.
    ///
    /// The route id uniquely identifies the persisted Device record for the
    /// current Runtime registration, even when historical records share this
    /// device's submitted id. An unrecognized rejection returns `Ok(None)`.
    pub async fn register_device(
        &self,
        timeout: Duration,
    ) -> Result<Option<RegisteredDevice>, String> {
        if self.config.device_id.is_empty() || self.config.runtime_instance_id.is_empty() {
            return Err(
                "persistent device and Runtime identities are required for registration".to_owned(),
            );
        }
        let response = self
            .transport
            .call(REGISTER_EVENT, self.registration_payload(), timeout)
            .await?;
        if !ack_success(&response) {
            // Registration failures can contain raw database diagnostics.
            return Ok(None);
        }
        let payload = ack_payload(&response);
        let route_id = payload
            .and_then(|payload| payload.get("device_route_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_default();
        let record_id = payload
            .and_then(|payload| payload.get("device_record_id"))
            .and_then(Value::as_i64)
            .filter(|id| *id > 0);
        let device_type = payload
            .and_then(|payload| payload.get("device_type"))
            .and_then(Value::as_str)
            .unwrap_or(&self.config.device_type)
            .to_owned();
        Ok(Some(RegisteredDevice {
            route_id,
            record_id,
            device_type,
        }))
    }

    pub async fn send_heartbeat(&self, timeout: Duration) -> Result<bool, String> {
        let response = tokio::time::timeout(
            timeout,
            self.transport
                .call(HEARTBEAT_EVENT, self.heartbeat_payload(), timeout),
        )
        .await
        .map_err(|_| "device:heartbeat timed out".to_owned())??;
        Ok(ack_success(&response))
    }

    pub async fn pull_runtime_work(
        &self,
        timeout: Duration,
        catalog: Value,
    ) -> Result<RuntimeWorkPull, String> {
        let response = self
            .transport
            .call(
                RUNTIME_TASK_PULL_EVENT,
                json!({"runner_catalog": catalog, "dispatch_protocol_version": 2}),
                timeout,
            )
            .await?;
        let payload = ack_payload(&response);
        if payload
            .and_then(|value| value.get("success"))
            .and_then(Value::as_bool)
            != Some(true)
        {
            return Err(payload
                .and_then(|value| value.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("Runtime task pull failed")
                .to_owned());
        }
        Ok(RuntimeWorkPull {
            task: payload
                .and_then(|value| value.get("task"))
                .cloned()
                .filter(|task| !task.is_null()),
            workspace_cleanup_intents: payload
                .and_then(|value| value.get("workspace_cleanup_intents"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        })
    }

    pub async fn acknowledge_runtime_task(
        &self,
        task: &Value,
        accepted: bool,
        response: &Value,
        timeout: Duration,
    ) -> Result<(), String> {
        let payload = json!({
            "execution_id": task.get("execution_id"),
            "runtime_task_id": task.get("runtime_task_id"),
            "prompt": task.get("prompt"),
            "accepted": accepted,
            "error": response.get("error"),
        });
        let ack = self
            .transport
            .call(RUNTIME_TASK_ACCEPT_EVENT, payload, timeout)
            .await?;
        let ack = ack_payload(&ack);
        if ack
            .and_then(|value| value.get("success"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return Ok(());
        }
        Err(ack
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Runtime task acceptance report failed")
            .to_owned())
    }

    pub async fn acknowledge_workspace_cleanup(
        &self,
        intent: &Value,
        timeout: Duration,
    ) -> Result<(), String> {
        let response = self
            .transport
            .call(
                RUNTIME_WORKSPACE_CLEANUP_ACCEPT_EVENT,
                json!({
                    "intent_id": intent.get("intent_id"),
                    "issue_version": intent.get("issue_version"),
                }),
                timeout,
            )
            .await?;
        let payload = ack_payload(&response);
        if payload
            .and_then(|value| value.get("success"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return Ok(());
        }
        Err(payload
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Workspace cleanup acceptance report failed")
            .to_owned())
    }

    pub async fn claim_workspace_cleanup(
        &self,
        intent: &Value,
        timeout: Duration,
    ) -> Result<bool, String> {
        let response = self
            .transport
            .call(
                RUNTIME_WORKSPACE_CLEANUP_CLAIM_EVENT,
                json!({
                    "intent_id": intent.get("intent_id"),
                    "issue_version": intent.get("issue_version"),
                }),
                timeout,
            )
            .await?;
        let payload = ack_payload(&response);
        Ok(payload
            .and_then(|value| value.get("success"))
            .and_then(Value::as_bool)
            == Some(true))
    }

    pub async fn emit_event(&self, event: EventEnvelope) -> Result<(), String> {
        let event_type = event.event_type.clone();
        let payload = backend_event_payload(event)?;
        if !matches!(
            event_type.as_str(),
            "response.completed" | "response.incomplete" | "error"
        ) {
            return self.transport.emit(&event_type, payload).await;
        }

        const TERMINAL_ACK_TIMEOUT: Duration = Duration::from_secs(45);
        for attempt in 0..3 {
            match self
                .call_raw_event(&event_type, payload.clone(), TERMINAL_ACK_TIMEOUT)
                .await
            {
                Ok(()) => return Ok(()),
                Err(
                    error @ RawEventCallError::Rejected {
                        retryable: false, ..
                    },
                ) => {
                    return Err(error.to_string());
                }
                Err(error) if attempt == 2 => return Err(error.to_string()),
                Err(_) => tokio::time::sleep(Duration::from_millis(200 * (1 << attempt))).await,
            }
        }
        unreachable!("the final delivery attempt returns")
    }

    pub async fn emit_raw_event(&self, event: &str, mut payload: Value) -> Result<(), String> {
        if event == super::RUNTIME_EVENT_EVENT
            && payload["event"] == "runtime.stand_in.role_task.result_ready"
        {
            let backend = payload
                .as_object_mut()
                .and_then(|data| data.remove("sourceBackendUrl"));
            if backend.as_ref().and_then(Value::as_str) != Some(self.config.backend_url.as_str()) {
                return Ok(());
            }
        }
        self.transport.emit(event, payload).await
    }

    pub(super) async fn call_raw_event(
        &self,
        event: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<(), RawEventCallError> {
        let response = self
            .transport
            .call(event, payload, timeout)
            .await
            .map_err(RawEventCallError::Transport)?;
        if ack_success(&response) {
            return Ok(());
        }
        let payload = ack_payload(&response);
        let message = payload
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Backend rejected executor event")
            .to_owned();
        let code = payload
            .and_then(|value| value.get("code"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let retryable = payload
            .and_then(|value| value.get("retryable"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let terminal_end_dispatched = payload
            .and_then(|value| value.get("terminal_end_dispatched"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Err(RawEventCallError::Rejected {
            code,
            message,
            retryable,
            terminal_end_dispatched,
        })
    }

    pub fn with_running_task_ids(
        mut self,
        read: impl Fn() -> Vec<String> + Send + Sync + 'static,
    ) -> Self {
        self.running_tasks = Arc::new(read);
        self
    }

    pub fn set_runtime_transfer_port(&self, port: Option<u16>) {
        *self
            .runtime_transfer_port
            .lock()
            .expect("runtime transfer port lock should not be poisoned") = port;
    }

    pub(super) fn runtime_features(&self) -> Value {
        let mut features = runtime_features();
        if self.config.device_type == "app" {
            features["remoteTaskAccess"] = json!({
                "version": 1,
                "taskCreation": true,
                "enabled": self.remote_task_access.enabled(),
            });
        }
        features
    }

    pub(super) fn runtime_event(&self, mut event: Value) -> Value {
        if self.config.device_type == "app" {
            event["appRemoteTaskAccessEnabled"] = json!(self.remote_task_access.enabled());
        }
        event
    }

    fn registration_payload(&self) -> Value {
        let runtime_transfer_port = *self
            .runtime_transfer_port
            .lock()
            .expect("runtime transfer port lock should not be poisoned");
        json!({
            "device_id": self.config.device_id,
            "runtime_instance_id": self.config.runtime_instance_id,
            "name": self.config.device_name,
            "device_type": self.config.device_type,
            "bind_shell": self.config.bind_shell,
            "executor_version": self.config.executor_version,
            "client_ip": self.config.client_ip,
            "runtime_transfer_host": self.config.runtime_transfer_host,
            "runtime_transfer_port": runtime_transfer_port,
            "app_device_id": self.config.app_device_id,
            "runtime_features": self.runtime_features(),
        })
    }

    pub(super) fn heartbeat_payload(&self) -> Value {
        let running_task_ids = (self.running_tasks)();
        let runtime_transfer_port = *self
            .runtime_transfer_port
            .lock()
            .expect("runtime transfer port lock should not be poisoned");
        json!({
            "device_id": self.config.device_id,
            "runtime_instance_id": self.config.runtime_instance_id,
            "running_task_ids": running_task_ids,
            "executor_version": self.config.executor_version,
            "capabilities": crate::services::capability_activation::try_begin_execution()
                .map(|_publication| self.capability_reporter.build_report()),
            "runtime_features": self.runtime_features(),
            "runtime_auth_files": build_runtime_auth_file_report(
                &crate::agents::wework_codex_home()
            ),
            "runtime_transfer_host": self.config.runtime_transfer_host,
            "runtime_transfer_port": runtime_transfer_port,
        })
    }
}

#[derive(Clone)]
pub struct LocalBackendEventSink<T>
where
    T: LocalBackendTransport,
{
    client: LocalBackendClient<T>,
}

impl<T> LocalBackendEventSink<T>
where
    T: LocalBackendTransport,
{
    pub fn new(client: LocalBackendClient<T>) -> Self {
        Self { client }
    }
}

impl<T> EventSink for LocalBackendEventSink<T>
where
    T: LocalBackendTransport,
{
    type SendFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

    fn send(&self, event: EventEnvelope) -> Self::SendFuture {
        let client = self.client.clone();
        Box::pin(async move { client.emit_event(event).await })
    }
}

pub fn build_runtime_auth_file_report(codex_home: &Path) -> Value {
    let target_path = codex_home.join("auth.json");
    json!({
        "codex": {
            "target_path": target_path.to_string_lossy(),
            "exists": target_path.is_file(),
        }
    })
}

fn ack_success(response: &Value) -> bool {
    if response.get("success").and_then(Value::as_bool) == Some(true) {
        return true;
    }

    response
        .as_array()
        .map(|values| values.iter().any(ack_success))
        .unwrap_or(false)
}

pub(super) fn ack_payload(response: &Value) -> Option<&Value> {
    if response.is_object() {
        return Some(response);
    }
    response.as_array()?.iter().find_map(ack_payload)
}

fn backend_event_payload(event: EventEnvelope) -> Result<Value, String> {
    let mut object = Map::new();
    object.insert("event_type".to_owned(), Value::String(event.event_type));
    object.insert("task_id".to_owned(), numeric_backend_id(&event.task_id)?);
    object.insert(
        "subtask_id".to_owned(),
        numeric_backend_id(&event.subtask_id)?,
    );
    object.insert("data".to_owned(), event.data);
    if let Some(attempt) = event.execution_attempt_id {
        object.insert("execution_attempt_id".into(), Value::String(attempt));
    }
    if let Some(message_id) = event.message_id {
        object.insert("message_id".to_owned(), json!(message_id));
    }
    if let Some(executor_name) = event.executor_name {
        object.insert("executor_name".to_owned(), Value::String(executor_name));
    }
    if let Some(executor_namespace) = event.executor_namespace {
        object.insert(
            "executor_namespace".to_owned(),
            Value::String(executor_namespace),
        );
    }
    Ok(Value::Object(object))
}

fn numeric_backend_id(value: &str) -> Result<Value, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("backend task identity is empty".to_owned());
    }
    trimmed
        .parse::<i64>()
        .map(|number| json!(number))
        .map_err(|_| format!("backend task identity is not numeric: {trimmed}"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PluginReconcileTrigger {
    Registration,
    Periodic,
}

impl PluginReconcileTrigger {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Registration => "registration",
            Self::Periodic => "periodic",
        }
    }
}

pub(super) async fn reconcile_device_plugins(
    config: &LocalBackendConfig,
    registration: &RegisteredDevice,
    trigger: PluginReconcileTrigger,
    sequence: &super::reconcile_diagnostics::Sequence,
) -> Result<(), String> {
    let device_id = registration.route_id.as_str();
    if matches!(registration.device_type.as_str(), "cloud" | "remote") {
        let started = std::time::Instant::now();
        if let Some(record_id) = registration.record_id.filter(|id| *id > 0) {
            let request_id = sequence.phase_started("builtin", 30_000);
            let result =
                reconcile_builtin_plugins(config, device_id, record_id, trigger, &request_id).await;
            sequence.phase_finished("builtin", result.is_ok());
            crate::logging::log_executor_event(
                "builtin plugin reconcile finished",
                &[
                    ("device_id", device_id.to_owned()),
                    ("trigger", trigger.as_str().to_owned()),
                    ("elapsed_ms", started.elapsed().as_millis().to_string()),
                    ("ok", result.is_ok().to_string()),
                    ("error", result.err().unwrap_or_default()),
                ],
            );
        } else {
            crate::logging::log_executor_event(
                "builtin plugin reconcile skipped",
                &[("reason", "registration_missing_device_record_id".to_owned())],
            );
        }
    }
    let request_id = sequence.phase_started("account", 130_000);
    let result = reconcile_account_plugins(
        &config.backend_url,
        &config.auth_token,
        device_id,
        trigger,
        &request_id,
    )
    .await;
    sequence.phase_finished("account", result.is_ok());
    result
}

async fn reconcile_builtin_plugins(
    config: &LocalBackendConfig,
    device_id: &str,
    device_record_id: i64,
    trigger: PluginReconcileTrigger,
    request_id: &str,
) -> Result<(), String> {
    let base = config.backend_url.trim().trim_end_matches('/');
    let token = config.auth_token.trim();
    let device_id = device_id.trim();
    if base.is_empty() || token.is_empty() || device_id.is_empty() {
        return Ok(());
    }
    let response = crate::agents::backend_url::backend_http_client()?
        .post(format!("{base}/api/plugins/builtin/reconcile"))
        .header("x-request-id", request_id)
        .query(&[("trigger", trigger.as_str())])
        .bearer_auth(token)
        .json(&json!({"deviceId": device_id, "deviceRecordId": device_record_id}))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|error| format!("builtin plugin reconcile request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "builtin plugin reconcile failed with HTTP {}",
            response.status()
        ));
    }
    Ok(())
}

/// Ask the backend to reconcile one device's account plugins.
///
/// This is the low-frequency fallback for missed change notifications: the
/// backend pushes only the actual plugin drift to the device. The device
/// address should be the backend-assigned record route id so the request
/// reaches this exact Runtime registration even when historical Device
/// records share its name.
async fn reconcile_account_plugins(
    backend_url: &str,
    auth_token: &str,
    device_id: &str,
    trigger: PluginReconcileTrigger,
    request_id: &str,
) -> Result<(), String> {
    let base = backend_url.trim().trim_end_matches('/');
    let token = auth_token.trim();
    let device_id = device_id.trim();
    if base.is_empty() || token.is_empty() || device_id.is_empty() {
        return Ok(());
    }
    let mut url = url::Url::parse(&format!("{base}/api/plugins/installed/sync-device"))
        .map_err(|error| format!("invalid backend url: {error}"))?;
    url.query_pairs_mut()
        .append_pair("device_id", device_id)
        .append_pair("reconcile", "true")
        .append_pair("trigger", trigger.as_str());
    let response = crate::agents::backend_url::backend_http_client()?
        .post(url)
        .header("x-request-id", request_id)
        .bearer_auth(token)
        .timeout(Duration::from_secs(130))
        .send()
        .await
        .map_err(|error| format!("plugin reconcile request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "plugin reconcile failed with HTTP {}",
            response.status()
        ));
    }
    Ok(())
}
