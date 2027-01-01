// SPDX-License-Identifier: Apache-2.0
//! Authenticated loopback business API shared by desktop and standalone runners.

use super::{
    automation::PendingLogins, local_http::LocalAuthContext, AuthError, ExecutionRequest,
    NativeAuthGateway,
};
pub(crate) mod chat;
mod reconciliation;
pub(crate) mod runtime;
mod source;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
pub(crate) use source::SourceLease;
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
            Option<Value>,
            Option<String>,
            &'a super::execution::Admission<'a>,
        ) -> Pin<Box<dyn Future<Output = Result<String, AuthError>> + Send + 'a>>
        + Send
        + Sync,
>;

type LocalAccountsLister = Arc<
    dyn Fn(
            u64,
            String,
            Option<Value>,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, AuthError>> + Send>>
        + Send
        + Sync,
>;

type ScopeFuture = Pin<Box<dyn Future<Output = Option<Value>> + Send>>;
type ScopeLoader = Arc<dyn Fn() -> ScopeFuture + Send + Sync>;

#[derive(Clone)]
struct Endpoint {
    sources: source::Registry,
    cooldown: tokio::sync::watch::Sender<Option<tokio::time::Instant>>,
    pool: runtime::Pool,
    renew: runtime::Renew,
    chats: chat::Registry,
    rejections: chat::Rejections,
    chat_key: Arc<ring::hmac::Key>,
    url: String,
    token: String,
    mode: String,
    home: PathBuf,
    lifecycle: tokio::sync::mpsc::Sender<super::local_lifecycle::Request>,
    reconcile: tokio::sync::mpsc::Sender<ReconciliationRequest>,
    recovery: tokio::sync::mpsc::Sender<super::recovery::Hint>,
    pending_logins: Arc<PendingLogins>,
    account_scope: Arc<dyn Fn() -> Option<Value> + Send + Sync>,
    load_account_scope: Option<ScopeLoader>,
    execute: LocalExecutor,
    list_accounts: LocalAccountsLister,
}

fn endpoint() -> &'static Mutex<Option<Endpoint>> {
    static ENDPOINT: OnceLock<Mutex<Option<Endpoint>>> = OnceLock::new();
    ENDPOINT.get_or_init(|| Mutex::new(None))
}

/// Only these local business capability values are added to agent processes.
pub fn environment() -> HashMap<String, String> {
    task_environment("")
}

pub(crate) fn task_environment(task: &str) -> HashMap<String, String> {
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
    if let Some(token) = chat::task_token(endpoint, task) {
        let home = endpoint.home.clone();
        drop(guard);
        // A transient or missing reconciliation snapshot must not rotate the
        // shell credentials of a thread without managed plugins.
        let path = super::migration::manifest_path_for_home(&home);
        if crate::local::capabilities::ManagedCapabilityManifest::new(path)
            .load_installed_snapshot()
            .is_ok_and(|snapshot| snapshot.has_enabled_managed_plugins())
        {
            values.insert("WEGENT_PLUGIN_AUTH_BROKER_TOKEN".into(), token);
        }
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

pub(crate) fn account_scope() -> Option<Value> {
    let scope = endpoint().lock().ok()?.as_ref()?.account_scope.clone();
    scope()
}

pub(super) fn authorization_epoch() -> Option<(Arc<PendingLogins>, u64)> {
    let logins = endpoint().lock().ok()?.as_ref()?.pending_logins.clone();
    let revision = logins.revision();
    Some((logins, revision))
}

pub(crate) struct ConnectionAccount {
    endpoint: Endpoint,
    scope: Value,
}

pub(crate) async fn connection_account() -> Option<ConnectionAccount> {
    let endpoint = endpoint().lock().ok()?.as_ref()?.clone();
    let scope = match &endpoint.load_account_scope {
        Some(load) => load().await,
        None => (endpoint.account_scope)(),
    }?;
    let account = ConnectionAccount { endpoint, scope };
    account.is_current().then_some(account)
}

impl ConnectionAccount {
    pub(crate) fn scope(&self) -> &Value {
        &self.scope
    }

    fn is_current(&self) -> bool {
        endpoint().lock().ok().is_some_and(|current| {
            current
                .as_ref()
                .is_some_and(|current| current.token == self.endpoint.token)
        })
    }

    pub(crate) async fn authorize(&self) -> Result<(), AuthError> {
        let scope = match &self.endpoint.load_account_scope {
            Some(load) => load().await,
            None => (self.endpoint.account_scope)(),
        };
        if scope.as_ref() == Some(&self.scope) && self.is_current() {
            return Ok(());
        }
        Err(AuthError("plugin_auth_broker_unavailable"))
    }

    pub(crate) async fn execute(
        &self,
        request: ExecutionRequest,
        checksum: String,
    ) -> Result<String, AuthError> {
        self.execute_checked(request, checksum, &|| Ok(())).await
    }

    pub(crate) async fn execute_checked(
        &self,
        request: ExecutionRequest,
        checksum: String,
        admit: &super::execution::Admission<'_>,
    ) -> Result<String, AuthError> {
        self.authorize().await?;
        (self.endpoint.execute)(request, self.native_scope(), Some(checksum), admit).await
    }

    pub(crate) async fn list_accounts(
        &self,
        id: u64,
        slug: String,
    ) -> Result<Vec<String>, AuthError> {
        self.authorize().await?;
        (self.endpoint.list_accounts)(id, slug, self.native_scope()).await
    }

    fn native_scope(&self) -> Option<Value> {
        self.endpoint
            .load_account_scope
            .is_none()
            .then(|| self.scope.clone())
    }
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
    executor(request, None, None, admit).await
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
    lister(installed_plugin_id, connector_slug.to_owned(), None).await
}

/// Backend registration requests a full audit.
pub(crate) fn request_reconcile(installed_id: Option<u64>) {
    if let Ok(guard) = endpoint().lock() {
        if let Some(endpoint) = guard.as_ref() {
            let request = match installed_id {
                Some(id) => ReconciliationRequest::Target(id),
                None => {
                    endpoint.pending_logins.wake(true);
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
    start_with_logins(transport, home, connected, cloud, Arc::default(), None).await
}

pub(crate) async fn start_with_scope<T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
    scope: impl Fn() -> ScopeFuture + Send + Sync + 'static,
) -> Result<RunningBroker, AuthError> {
    let scope_connection = connected.clone();
    let load = Arc::new(move || -> ScopeFuture {
        let scope = scope_connection.load(Ordering::Acquire).then(&scope);
        let connected = scope_connection.clone();
        Box::pin(async move {
            let verified = scope?.await?;
            connected.load(Ordering::Acquire).then_some(verified)
        })
    });
    start_with_logins(
        transport,
        home,
        connected,
        cloud,
        Arc::default(),
        Some(load),
    )
    .await
}

pub(crate) async fn start_native(
    transport: LocalAuthContext,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
) -> Result<RunningBroker, AuthError> {
    let logins = Arc::new(PendingLogins::default());
    let transport = transport.with_pending_logins(logins.clone());
    start_with_logins(transport, home, connected, cloud, logins, None).await
}

async fn start_with_logins<T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cloud: bool,
    pending_logins: Arc<PendingLogins>,
    load_account_scope: Option<ScopeLoader>,
) -> Result<RunningBroker, AuthError> {
    super::authorization::recover_retired_sources(&home);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let address = listener
        .local_addr()
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let (token, jitter) = new_token()?;
    // The default broker bearer is also available to local plugin commands.
    // Never use it as the private key for issuing chat capabilities.
    let chat_key =
        ring::hmac::Key::generate(ring::hmac::HMAC_SHA256, &ring::rand::SystemRandom::new())
            .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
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
    let local_execute: LocalExecutor = Arc::new(move |request, scope, checksum, admit| {
        let transport = local_transport.for_plugin(request.installed_plugin_id, true);
        let request = match require_account_scope(&transport, scope) {
            Ok(()) => Ok(request),
            Err(error) => Err(error),
        };
        Box::pin(run_authorized_request(
            transport,
            local_home.clone(),
            local_connected.clone(),
            local_cancel.clone(),
            local_capacity.clone(),
            std::future::ready(request.map(|request| (request, checksum, None))),
            admit,
        ))
    });
    let accounts_transport = transport.clone();
    let accounts_connected = connected.clone();
    let accounts_cancel = cancel.clone();
    let accounts_capacity = capacity.clone();
    let local_list_accounts: LocalAccountsLister =
        Arc::new(move |installed_plugin_id, slug, scope| {
            let transport = accounts_transport.for_plugin(installed_plugin_id, true);
            let scope = require_account_scope(&transport, scope);
            let (connected, cancel, capacity) = (
                accounts_connected.clone(),
                accounts_cancel.clone(),
                accounts_capacity.clone(),
            );
            Box::pin(async move {
                scope?;
                run_authorized_accounts(
                    transport,
                    connected,
                    cancel,
                    capacity,
                    installed_plugin_id,
                    slug,
                )
                .await
            })
        });
    let endpoint_value = Endpoint {
        sources: Default::default(),
        cooldown: tokio::sync::watch::channel(None).0,
        pool: Default::default(),
        renew: runtime::transport(transport.clone()),
        chats: Default::default(),
        rejections: Default::default(),
        chat_key: Arc::new(chat_key),
        url: format!("http://{address}/v1/run"),
        token,
        mode: if cloud { "cloud" } else { "local" }.into(),
        home,
        lifecycle: lifecycle_sender,
        reconcile,
        recovery,
        pending_logins: pending_logins.clone(),
        account_scope: Arc::new(move || scope_transport.account_scope()),
        load_account_scope,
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
            interval: reconciliation::audit_interval(jitter),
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
        .route("/v1/runtime", post(runtime::resolve::<T>))
        .layer(DefaultBodyLimit::max(65_536))
        .with_state(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    *endpoint()
        .lock()
        .expect("plugin broker endpoint lock poisoned") = Some(endpoint_value.clone());
    if !cloud {
        endpoint_value.pending_logins.sync_ready.notify_one();
    }
    Ok(RunningBroker {
        endpoint: endpoint_value,
        cancel,
        task,
        revocations,
        automation,
        lifecycle,
    })
}

fn new_token() -> Result<(String, u8), AuthError> {
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    use std::fmt::Write as _;
    let mut token = String::with_capacity(64);
    for byte in nonce {
        write!(token, "{byte:02x}").expect("string write");
    }
    Ok((token, nonce[0]))
}

fn require_account_scope(
    transport: &impl super::PluginAuthTransport,
    scope: Option<Value>,
) -> Result<(), AuthError> {
    if scope.is_some() && transport.account_scope() != scope {
        return Err(AuthError("plugin_auth_broker_unavailable"));
    }
    Ok(())
}

async fn run<T: super::PluginAuthTransport>(
    State(state): State<BrokerState<T>>,
    headers: HeaderMap,
    body: Result<Json<ExecutionRequest>, axum::extract::rejection::JsonRejection>,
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
    let request = body
        .map(|Json(request)| request)
        .map_err(|_| AuthError("plugin_auth_invalid_request"));
    let chat = (!authorized)
        .then(|| chat::lookup(&state.endpoint, provided))
        .flatten();
    let source = (!authorized && chat.is_none()).then_some(provided);
    let result = if headers.contains_key("origin") || !source::active(&state.endpoint, source) {
        Err(AuthError("plugin_auth_broker_unauthorized"))
    } else {
        let endpoint = &state.endpoint;
        let transport = &state.transport;
        let admit = || {
            (source::active(endpoint, source)
                && chat
                    .as_ref()
                    .is_none_or(|chat| chat.active(endpoint, provided)))
            .then_some(())
            .ok_or(AuthError("plugin_auth_broker_unauthorized"))
        };
        run_authorized_request(
            transport.clone(),
            endpoint.home.clone(),
            state.connected,
            state.cancel,
            state.capacity,
            async {
                let mut request = request?;
                let checksum = match source {
                    Some(token) => {
                        Some(source::authorize(endpoint, token, transport, &mut request).await?)
                    }
                    None => None,
                };
                Ok((request, checksum, chat.as_deref()))
            },
            &admit,
        )
        .await
    };
    let (status, result) = match result {
        Ok(stdout) => (StatusCode::OK, json!({"stdout":stdout})),
        Err(error) => (StatusCode::BAD_REQUEST, json!({"error":error.0})),
    };
    (status, [("cache-control", "no-store")], Json(result))
}

async fn run_authorized_request<'a, T: super::PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<AtomicBool>,
    cancel: watch::Sender<bool>,
    capacity: Arc<Semaphore>,
    prepare: impl Future<
        Output = Result<(ExecutionRequest, Option<String>, Option<&'a chat::Session>), AuthError>,
    >,
    admit: &super::execution::Admission<'_>,
) -> Result<String, AuthError> {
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
    tokio::select! {
        result = async {
            let (request, checksum, chat) = prepare.await?;
            let permit = super::local_lifecycle::CommandPermit::acquire(
                request.installed_plugin_id, &request.connector_slug
            ).await?;
            if permit.revoking {
                return Err(AuthError("plugin_auth_disconnected"));
            }
            let authorized = || {
                permit.check()?;
                admit()
            };
            let run = super::execution::execute_checked(transport, &home, &request, checksum.as_deref(), &authorized);
            match chat {
                Some(session) => session.observe(&home, &request, run).await,
                None => run.await,
            }
        } => result,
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
    async fn scoped_execution_rejects_a_route_switch_before_plugin_preparation() {
        use std::sync::atomic::AtomicUsize;

        #[derive(Clone)]
        struct SwitchingTransport {
            user: Arc<AtomicUsize>,
            executions: Arc<AtomicUsize>,
        }
        impl PluginAuthTransport for SwitchingTransport {
            fn account_scope(&self) -> Option<Value> {
                Some(
                    json!({"backendUrl":"https://backend.example","userId":self.user.load(Ordering::Acquire)}),
                )
            }

            fn for_plugin(&self, _: u64, _: bool) -> Self {
                self.user.store(2, Ordering::Release);
                self.clone()
            }

            fn exchange<'a>(
                &'a self,
                operation: &'a str,
                _: Value,
                _: Duration,
            ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
                if operation == "plugin.auth.execute" {
                    self.executions.fetch_add(1, Ordering::Relaxed);
                }
                Box::pin(async {
                    Ok(json!({"success": false, "error": "plugin_auth_device_not_granted"}))
                })
            }
        }

        let _guard = test_lock().lock().await;
        let home = tempfile::tempdir().unwrap();
        let transport = SwitchingTransport {
            user: Arc::new(AtomicUsize::new(1)),
            executions: Arc::new(AtomicUsize::new(0)),
        };
        let _running = start(
            transport.clone(),
            home.path().to_owned(),
            Arc::new(AtomicBool::new(true)),
            false,
        )
        .await
        .unwrap();
        let account = connection_account().await.unwrap();
        let result = account
            .execute(
                ExecutionRequest {
                    installed_plugin_id: 42,
                    connector_slug: "dingtalk".into(),
                    account_id: None,
                    args: vec!["account-status".into()],
                    working_directory: None,
                },
                format!("sha256:{}", "a".repeat(64)),
            )
            .await;
        assert_eq!(result, Err(AuthError("plugin_auth_broker_unavailable")));
        assert_eq!(transport.executions.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn sdk_login_is_bound_to_the_rejected_credential_and_current_owner() {
        let _guard = test_lock().lock().await;
        let home = tempfile::tempdir().unwrap();
        let _running = start(
            BarrierTransport {
                barrier: Arc::new(Barrier::new(1)),
            },
            home.path().to_owned(),
            Arc::new(AtomicBool::new(true)),
            false,
        )
        .await
        .unwrap();
        let revision = authorization_epoch().unwrap().1;
        let version = super::super::gateway::ExecutionGeneration {
            connection_id: "account".into(),
            credential_generation: 3,
        };
        let target = json!({
            "purpose":"managed_recovery", "chatRecovery":true,
            "sdkRejection":chat::issue(revision, 42, "gitlab", Some("A".into()), chat::Check::Rejected(version)).unwrap()
        });
        let rejection = chat::resolve(42, "gitlab", &target).unwrap();
        assert_eq!(
            rejection.query(),
            json!({
                "action":"status","installed_plugin_id":42,"connector_slug":"gitlab",
                "account_id":"A","connection_id":"account"
            })
        );
        let mut wrong = json!({"status":"need_login", "probeOutcome":"reauth_required",
            "managedState":"needs_auth", "account_id":"B", "connection_id":"other", "credential_generation":3});
        assert!(rejection.apply(&mut wrong).is_err());
        wrong["account_id"] = json!("A");
        assert!(rejection.apply(&mut wrong).is_err());
        let mut ungranted = json!({"status":"need_login","probeOutcome":"reauth_required"});
        let mut explicit = target.clone();
        explicit["sdkRejection"] = json!(chat::issue(
            revision,
            42,
            "gitlab",
            Some("A".into()),
            chat::Check::Status
        )
        .unwrap());
        let before_run = chat::resolve(42, "gitlab", &explicit).unwrap();
        assert_eq!(before_run.query()["account_id"], "A");
        assert!(before_run.query().get("connection_id").is_none());
        before_run.apply(&mut ungranted).unwrap();
        assert_eq!(ungranted["account_id"], "A");
        let ready = json!({
            "status":"ok", "probeOutcome":"confirmed", "managedState":"ready",
            "actionScope":"managed", "connection_id":"account", "credential_generation":3
        });
        let check = |id, slug: &str, mut status: Value| {
            if let Ok(rejection) = chat::resolve(id, slug, &target) {
                rejection.apply(&mut status).unwrap();
            }
            status
        };
        assert_eq!(check(42, "gitlab", ready.clone())["status"], "need_login");
        assert_eq!(check(43, "gitlab", ready.clone()), ready);
        assert_eq!(check(42, "other", ready.clone()), ready);
        for (field, value) in [
            ("credential_generation", json!(4)),
            ("connection_id", json!("other")),
            ("managedState", json!("recovering")),
            ("probeOutcome", json!("retryable_failure")),
        ] {
            let mut changed = ready.clone();
            changed[field] = value;
            assert_eq!(check(42, "gitlab", changed.clone()), changed);
        }
        authorization_epoch().unwrap().0.clear_owner();
        assert!(chat::resolve(42, "gitlab", &target).is_err());
        assert_eq!(check(42, "gitlab", ready.clone()), ready);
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
