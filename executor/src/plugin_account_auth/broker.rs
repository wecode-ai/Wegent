// SPDX-License-Identifier: Apache-2.0
//! Authenticated loopback business API shared by desktop and standalone runners.

use super::{
    automation::PendingLogins, local_http::LocalAuthContext, AuthError, ExecutionRequest,
    NativeAuthGateway,
};
mod reconciliation;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::Future,
    io::Write,
    path::PathBuf,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::{
    net::TcpListener,
    sync::{watch, Semaphore},
    task::JoinHandle,
};

pub(super) enum ReconciliationRequest {
    Audit,
    Target(u64),
}

type LocalExecutor = Arc<
    dyn for<'a> Fn(
            ExecutionRequest,
            &'a super::execution::Admission<'a>,
        ) -> Pin<Box<dyn Future<Output = Result<String, AuthError>> + Send + 'a>>
        + Send
        + Sync,
>;

type LocalAccountsLister = Arc<
    dyn Fn(u64, String) -> Pin<Box<dyn Future<Output = Result<Vec<String>, AuthError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
struct Endpoint {
    url: String,
    token: String,
    mode: String,
    home: PathBuf,
    lifecycle: tokio::sync::mpsc::Sender<super::local_lifecycle::Request>,
    reconcile: tokio::sync::mpsc::Sender<ReconciliationRequest>,
    recovery: tokio::sync::mpsc::Sender<super::recovery::Hint>,
    pending_logins: Arc<PendingLogins>,
    account_scope: Arc<dyn Fn() -> Option<Value> + Send + Sync>,
    execute: LocalExecutor,
    list_accounts: LocalAccountsLister,
}

fn endpoint() -> &'static Mutex<Option<Endpoint>> {
    static ENDPOINT: OnceLock<Mutex<Option<Endpoint>>> = OnceLock::new();
    ENDPOINT.get_or_init(|| Mutex::new(None))
}

/// Only these local business capability values are added to agent processes.
pub fn environment() -> HashMap<String, String> {
    let guard = endpoint()
        .lock()
        .expect("plugin broker endpoint lock poisoned");
    let Some(endpoint) = guard.as_ref() else {
        return HashMap::new();
    };
    let mut values = HashMap::from([
        ("WEGENT_PLUGIN_AUTH_BROKER".into(), endpoint.url.clone()),
        (
            "WEGENT_PLUGIN_AUTH_BROKER_TOKEN".into(),
            endpoint.token.clone(),
        ),
        ("WEGENT_PLUGIN_AUTH_MODE".into(), endpoint.mode.clone()),
        (
            "WEGENT_EXECUTOR_HOME".into(),
            endpoint.home.to_string_lossy().into_owned(),
        ),
    ]);
    if let Some(scope) = (endpoint.account_scope)() {
        values.insert(
            "WEGENT_PLUGIN_AUTH_BINDING_HOME".into(),
            super::authorization::directory(&endpoint.home, &scope)
                .join("bindings")
                .to_string_lossy()
                .into_owned(),
        );
    }
    values
}

pub(super) fn runtime_home() -> Option<PathBuf> {
    endpoint()
        .lock()
        .ok()?
        .as_ref()
        .map(|endpoint| endpoint.home.clone())
}

pub(super) fn lifecycle_sender(
) -> Result<tokio::sync::mpsc::Sender<super::local_lifecycle::Request>, AuthError> {
    endpoint()
        .lock()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?
        .as_ref()
        .filter(|endpoint| endpoint.mode == "local")
        .map(|endpoint| endpoint.lifecycle.clone())
        .ok_or(AuthError("plugin_auth_broker_unavailable"))
}

pub(super) fn account_scope() -> Option<Value> {
    let scope = endpoint().lock().ok()?.as_ref()?.account_scope.clone();
    scope()
}

pub(super) fn authorization_epoch() -> Option<(Arc<PendingLogins>, u64)> {
    let logins = endpoint().lock().ok()?.as_ref()?.pending_logins.clone();
    let revision = logins.revision();
    Some((logins, revision))
}

pub(crate) fn is_available() -> bool {
    endpoint().lock().ok().is_some_and(|guard| guard.is_some())
}

#[cfg(test)]
pub(crate) async fn execute_local(request: ExecutionRequest) -> Result<String, AuthError> {
    execute_local_checked(request, &|| Ok(())).await
}

pub(crate) async fn execute_local_checked(
    request: ExecutionRequest,
    admit: &super::execution::Admission<'_>,
) -> Result<String, AuthError> {
    let executor = endpoint()
        .lock()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?
        .as_ref()
        .map(|endpoint| endpoint.execute.clone())
        .ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    executor(request, admit).await
}

pub(crate) async fn list_local_accounts(
    installed_plugin_id: u64,
    connector_slug: &str,
) -> Result<Vec<String>, AuthError> {
    let lister = endpoint()
        .lock()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?
        .as_ref()
        .map(|endpoint| endpoint.list_accounts.clone())
        .ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    lister(installed_plugin_id, connector_slug.to_owned()).await
}

/// Backend registration requests a full audit.
pub(crate) fn request_reconcile(installed_id: Option<u64>) {
    if let Ok(guard) = endpoint().lock() {
        if let Some(endpoint) = guard.as_ref() {
            let request = match installed_id {
                Some(id) => ReconciliationRequest::Target(id),
                None => {
                    endpoint.pending_logins.wake();
                    ReconciliationRequest::Audit
                }
            };
            let _ = endpoint.reconcile.try_send(request);
        }
    }
}

/// Backend sends only non-secret identifiers to the previously authorized source.
pub(crate) fn request_source_recovery(payload: Value) {
    let Some(hint) = super::recovery::Hint::from_event(payload) else {
        return;
    };
    crate::logging::log_executor_event(
        "plugin auth source recovery notification received",
        &[
            ("installed_plugin_id", hint.installed_plugin_id.to_string()),
            ("request_id", hint.request_id.clone()),
        ],
    );
    if let Ok(guard) = endpoint().lock() {
        if let Some(endpoint) = guard.as_ref().filter(|endpoint| endpoint.mode == "local") {
            let _ = endpoint.recovery.try_send(hint);
        }
    }
}

pub(crate) async fn wait_for_registration(
    root: &std::path::Path,
    slug: &str,
    timeout: std::time::Duration,
) -> Result<(), AuthError> {
    let id = super::local_lifecycle::installed_plugin_id_for_connector(root, slug)
        .await?
        .ok_or(AuthError("plugin_auth_package_sync_required"))?;
    let logins = endpoint()
        .lock()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?
        .as_ref()
        .map(|endpoint| endpoint.pending_logins.clone())
        .ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    let revision = logins.revision();
    logins
        .wait_registered(
            revision,
            &(id, slug.to_owned()),
            tokio::time::Instant::now() + timeout,
        )
        .await
}

pub struct RunningBroker {
    endpoint: Endpoint,
    cancel: watch::Sender<bool>,
    task: JoinHandle<()>,
    revocations: JoinHandle<()>,
    automation: JoinHandle<()>,
    lifecycle: JoinHandle<()>,
}

impl Drop for RunningBroker {
    fn drop(&mut self) {
        self.cancel.send_replace(true);
        self.task.abort();
        self.revocations.abort();
        self.automation.abort();
        self.lifecycle.abort();
        let mut active = endpoint()
            .lock()
            .expect("plugin broker endpoint lock poisoned");
        if active
            .as_ref()
            .is_some_and(|value| value.url == self.endpoint.url)
        {
            *active = None;
        }
    }
}

#[derive(Clone)]
struct BrokerState<T> {
    transport: T,
    endpoint: Endpoint,
    connected: Arc<AtomicBool>,
    cancel: watch::Sender<bool>,
    capacity: Arc<Semaphore>,
}

pub async fn start<T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
) -> Result<RunningBroker, AuthError> {
    start_with_logins(transport, home, connected, cloud, Arc::default()).await
}

pub(crate) async fn start_native(
    transport: LocalAuthContext,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
) -> Result<RunningBroker, AuthError> {
    let logins = Arc::new(PendingLogins::default());
    let transport = transport.with_pending_logins(logins.clone());
    start_with_logins(transport, home, connected, cloud, logins).await
}

async fn start_with_logins<T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
    pending_logins: Arc<PendingLogins>,
) -> Result<RunningBroker, AuthError> {
    super::authorization::recover_retired_sources(&home);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let address = listener
        .local_addr()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let token: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    let (cancel, _) = watch::channel(false);
    let (reconcile, requested) = tokio::sync::mpsc::channel(64);
    let (recovery, recovery_requested) = tokio::sync::mpsc::channel(64);
    let (lifecycle_sender, lifecycle) = super::local_lifecycle::start(
        transport.clone(),
        connected.clone(),
        cancel.subscribe(),
        reconcile.clone(),
        pending_logins.clone(),
    );
    let capacity = Arc::new(Semaphore::new(16));
    let scope_transport = transport.clone();
    let local_transport = transport.clone();
    let local_home = home.clone();
    let local_connected = connected.clone();
    let local_cancel = cancel.clone();
    let local_capacity = capacity.clone();
    let local_execute: LocalExecutor = Arc::new(move |request, admit| {
        Box::pin(run_authorized_request(
            local_transport.clone(),
            local_home.clone(),
            local_connected.clone(),
            local_cancel.clone(),
            local_capacity.clone(),
            Ok(request),
            admit,
        ))
    });
    let accounts_transport = transport.clone();
    let accounts_connected = connected.clone();
    let accounts_cancel = cancel.clone();
    let accounts_capacity = capacity.clone();
    let local_list_accounts: LocalAccountsLister = Arc::new(move |installed_plugin_id, slug| {
        Box::pin(run_authorized_accounts(
            accounts_transport.clone(),
            accounts_connected.clone(),
            accounts_cancel.clone(),
            accounts_capacity.clone(),
            installed_plugin_id,
            slug,
        ))
    });
    let endpoint_value = Endpoint {
        url: format!("http://{address}/v1/run"),
        token,
        mode: if cloud { "cloud" } else { "local" }.into(),
        home,
        lifecycle: lifecycle_sender,
        reconcile,
        recovery,
        pending_logins: pending_logins.clone(),
        account_scope: Arc::new(move || scope_transport.account_scope()),
        execute: local_execute,
        list_accounts: local_list_accounts,
    };
    let revocation_transport = transport.clone();
    let revocation_home = endpoint_value.home.clone();
    let revocation_connected = connected.clone();
    let mut revocation_cancel = cancel.subscribe();
    let revocations = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = revocation_cancel.changed() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => {}
            }
            if revocation_transport.available(revocation_connected.load(Ordering::Acquire)) {
                tokio::select! {
                    _ = revocation_cancel.changed() => break,
                    _ = super::revoke_pending(revocation_transport.clone(), &revocation_home) => {}
                }
            }
        }
    });
    let automation = tokio::spawn(reconciliation::run(
        transport.clone(),
        reconciliation::Config {
            home: endpoint_value.home.clone(),
            connected: connected.clone(),
            cloud,
            cancel: cancel.subscribe(),
            requested,
            recovery_requested: Some(recovery_requested),
            pending_logins,
            interval: reconciliation::audit_interval(nonce[0]),
        },
    ));
    let state = BrokerState {
        transport,
        endpoint: endpoint_value.clone(),
        connected,
        cancel: cancel.clone(),
        capacity,
    };
    let app = Router::new()
        .route("/v1/run", post(run::<T>))
        .layer(DefaultBodyLimit::max(65_536))
        .with_state(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    *endpoint()
        .lock()
        .expect("plugin broker endpoint lock poisoned") = Some(endpoint_value.clone());
    Ok(RunningBroker {
        endpoint: endpoint_value,
        cancel,
        task,
        revocations,
        automation,
        lifecycle,
    })
}

async fn run<T: super::PluginAuthTransport>(
    State(state): State<BrokerState<T>>,
    headers: HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> impl IntoResponse {
    let provided = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let expected = state.endpoint.token.as_bytes();
    let authorized = provided.len() == expected.len()
        && provided
            .as_bytes()
            .iter()
            .zip(expected)
            .fold(0u8, |difference, (left, right)| difference | (left ^ right))
            == 0;
    let result = if !authorized || headers.contains_key("origin") {
        Err(AuthError("plugin_auth_broker_unauthorized"))
    } else {
        run_authorized(state, body).await
    };
    let (status, result) = match result {
        Ok(stdout) => (StatusCode::OK, json!({"stdout":stdout})),
        Err(error) => (StatusCode::BAD_REQUEST, json!({"error":error.0})),
    };
    (status, [("cache-control", "no-store")], Json(result))
}

async fn run_authorized<T: super::PluginAuthTransport>(
    state: BrokerState<T>,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Result<String, AuthError> {
    let request = body
        .map_err(|_| AuthError("plugin_auth_invalid_request"))
        .and_then(|Json(value)| {
            serde_json::from_value(value).map_err(|_| AuthError("plugin_auth_invalid_request"))
        });
    run_authorized_request(
        state.transport,
        state.endpoint.home,
        state.connected,
        state.cancel,
        state.capacity,
        request,
        &|| Ok(()),
    )
    .await
}

async fn run_authorized_request<T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cancel: watch::Sender<bool>,
    capacity: Arc<Semaphore>,
    request: Result<ExecutionRequest, AuthError>,
    admit: &super::execution::Admission<'_>,
) -> Result<String, AuthError> {
    if !transport.available(connected.load(Ordering::Acquire)) {
        return Err(AuthError("plugin_auth_backend_unavailable"));
    }
    let _permit = capacity
        .try_acquire()
        .map_err(|_| AuthError("plugin_auth_broker_busy"))?;
    let request = request?;
    let mut cancelled = cancel.subscribe();
    if *cancelled.borrow() {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    tokio::select! {
        result = super::execution::execute_checked(transport, &home, request, admit) => result,
        _ = cancelled.changed() => Err(AuthError("plugin_auth_execution_cancelled")),
    }
}

async fn run_authorized_accounts<T: super::PluginAuthTransport>(
    transport: T,
    connected: Arc<AtomicBool>,
    cancel: watch::Sender<bool>,
    capacity: Arc<Semaphore>,
    installed_plugin_id: u64,
    connector_slug: String,
) -> Result<Vec<String>, AuthError> {
    if !transport.available(connected.load(Ordering::Acquire)) {
        return Err(AuthError("plugin_auth_backend_unavailable"));
    }
    let _permit = capacity
        .try_acquire()
        .map_err(|_| AuthError("plugin_auth_broker_busy"))?;
    let mut cancelled = cancel.subscribe();
    if *cancelled.borrow() {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    let gateway = NativeAuthGateway::new(transport.for_plugin(installed_plugin_id, true));
    tokio::select! {
        result = gateway.accounts(installed_plugin_id, &connector_slug) => result,
        _ = cancelled.changed() => Err(AuthError("plugin_auth_execution_cancelled")),
    }
}

#[cfg(test)]
pub(crate) fn test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_account_auth::PluginAuthTransport;
    use std::time::Duration;
    use tokio::sync::Barrier;

    #[derive(Clone)]
    struct BarrierTransport {
        barrier: Arc<Barrier>,
    }

    impl PluginAuthTransport for BarrierTransport {
        fn exchange<'a>(
            &'a self,
            operation: &'a str,
            _: Value,
            _: Duration,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
            let barrier = self.barrier.clone();
            let is_execute = operation == "plugin.auth.execute";
            Box::pin(async move {
                if is_execute {
                    barrier.wait().await;
                    Ok(json!({"success": false, "error": "plugin_auth_device_not_granted"}))
                } else {
                    Ok(json!({"success": true, "packages": []}))
                }
            })
        }
    }

    #[tokio::test]
    async fn local_execute_runs_concurrently_for_cloud_and_local_modes() {
        let _guard = test_lock().lock().await;
        let home = tempfile::tempdir().unwrap();
        let req = || ExecutionRequest {
            installed_plugin_id: 42,
            connector_slug: "dingtalk".into(),
            account_id: None,
            args: vec!["account-status".into()],
            working_directory: None,
        };
        for cloud in [true, false] {
            let connected = Arc::new(AtomicBool::new(true));
            let transport = BarrierTransport {
                barrier: Arc::new(Barrier::new(2)),
            };
            let running = start(transport, home.path().to_owned(), connected.clone(), cloud)
                .await
                .unwrap();
            assert!(is_available());
            let (first, second) = tokio::time::timeout(Duration::from_secs(2), async {
                tokio::join!(execute_local(req()), execute_local(req()))
            })
            .await
            .expect("concurrent execute_local calls must not serialize");
            assert_eq!(first, Err(AuthError("plugin_auth_device_not_granted")));
            assert_eq!(second, Err(AuthError("plugin_auth_device_not_granted")));

            connected.store(false, Ordering::Release);
            assert_eq!(
                execute_local(req()).await,
                Err(AuthError("plugin_auth_backend_unavailable"))
            );
            drop(running);
            assert!(!is_available());
        }
    }

    #[tokio::test]
    async fn dropping_broker_cancels_inflight_execute_with_distinct_error() {
        let _guard = test_lock().lock().await;
        let home = tempfile::tempdir().unwrap();
        let started = Arc::new(tokio::sync::Notify::new());
        #[derive(Clone)]
        struct HangingTransport(Arc<tokio::sync::Notify>);
        impl PluginAuthTransport for HangingTransport {
            fn exchange<'a>(
                &'a self,
                operation: &'a str,
                _: Value,
                _: Duration,
            ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
                let notify = self.0.clone();
                let is_execute = operation == "plugin.auth.execute";
                Box::pin(async move {
                    if is_execute {
                        notify.notify_one();
                        std::future::pending::<Result<Value, String>>().await
                    } else {
                        Ok(json!({"success": true, "packages": []}))
                    }
                })
            }
        }
        let connected = Arc::new(AtomicBool::new(true));
        let running = start(
            HangingTransport(started.clone()),
            home.path().to_owned(),
            connected,
            true,
        )
        .await
        .unwrap();
        let inflight = tokio::spawn(execute_local(ExecutionRequest {
            installed_plugin_id: 42,
            connector_slug: "dingtalk".into(),
            account_id: Some("corp1:user1".into()),
            args: vec!["chat".into(), "message".into(), "reply".into()],
            working_directory: None,
        }));
        started.notified().await;
        drop(running);
        assert_eq!(
            inflight.await.unwrap(),
            Err(AuthError("plugin_auth_execution_cancelled"))
        );
    }
}
