//! Device-side local connector authentication.
//!
//! Executes plugin-declared relative CLI commands and manages immutable CLI
//! artifacts without sending credentials to the cloud or LLM.

mod browser_sessions;
use browser_sessions::{
    active_browser_auth_state, BrowserAuthKey, BrowserAuthReservation, BrowserAuthSessions,
};
mod health;
mod spec;
pub use health::health;
use health::{normalize_status_response, read_qr_image};
use spec::{
    browser_auth_target, ensure_wait_seconds_zero, parse_local_auth_connector,
    parse_local_auth_spec, validate_relative_arg, AuthIntent, BrowserAuthTarget,
};

use std::{
    collections::{hash_map::Entry, BTreeMap, HashMap},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};

use serde_json::{json, Value};
use tokio::{
    process::Command,
    sync::{watch, Mutex},
    task::JoinHandle,
};
use uuid::Uuid;

use crate::local::app_ipc::AppIpcError;
use crate::plugin_account_auth::{authorization::AuthorizationScope, local_lifecycle};

use super::util::string_field;
use tools::{parse_tool_spec, resolve_auth_tool, LocalAuthToolSpec};

mod commands;
pub(crate) use commands::run_configuration_command;
use commands::{run_plugin_command, run_plugin_command_with_context};
mod interactive_configuration;
#[cfg(test)]
pub(crate) use interactive_configuration::open as open_interactive_configuration;
#[cfg(unix)]
pub(crate) use interactive_configuration::terminate_process_groups as terminate_configuration_process_groups;
pub(crate) use interactive_configuration::{
    cancel as cancel_plugin_configuration_sessions,
    open_selected as open_selected_interactive_configuration,
};
mod resolution;
pub(crate) use resolution::resolve_installed_plugin_root;
use resolution::resolve_request;
mod account_auth_bridge;
mod connection_tools;
pub(crate) mod diagnostics;
mod dingtalk_account_auth;
#[cfg(test)]
pub(crate) use connection_tools::run_connection_tool;
pub(crate) use connection_tools::{
    connection_auth_target, run_declared_plugin_tool, run_declared_plugin_tool_checked,
    ToolAdmission,
};
pub(in crate::runtime_work) use connection_tools::{
    list_connection_accounts, run_connection_tool_checked, run_connection_tool_with_installation,
};
mod github_cli;
pub(crate) mod gitlab_cli;
mod logout;
pub(crate) use logout::retry_logout;
use logout::{logout_local, logout_local_with_scope};
mod python;
mod tools;

#[derive(Debug, Clone)]
struct LocalAuthSpec {
    connector_slug: String,
    account_auth: bool,
    auth_definition: Value,
    managed_recovery_environment: Option<String>,
    kind: String,
    health: Vec<String>,
    start: Vec<String>,
    poll: Vec<String>,
    logout: Vec<String>,
    qr_field: String,
    status_field: String,
    ok_values: Vec<String>,
    timeout_seconds: u64,
    tool: Option<LocalAuthToolSpec>,
}

struct BrowserAuthSession {
    plugin_key: String,
    connector_slug: String,
    marketplace_id: Option<String>,
    plugin_root: Option<PathBuf>,
    target: BrowserAuthTarget,
    state: Arc<Mutex<Value>>,
    task: JoinHandle<()>,
}

static BROWSER_AUTH_SESSIONS: OnceLock<Mutex<BrowserAuthSessions>> = OnceLock::new();
static MARKETPLACE_AUTH: OnceLock<std::sync::Mutex<MarketplaceAuth>> = OnceLock::new();

const DEFAULT_COMMAND_TIMEOUT_SECONDS: u64 = 45;

#[derive(Default)]
struct MarketplaceAuth {
    mutation_generation: u64,
    removals: HashMap<PathBuf, MarketplaceRemovalPhase>,
    cleaning_by_home: HashMap<PathBuf, BTreeMap<PathBuf, String>>,
    qr_operations: HashMap<Uuid, (PathBuf, watch::Receiver<()>)>,
}

fn marketplace_auth() -> &'static std::sync::Mutex<MarketplaceAuth> {
    MARKETPLACE_AUTH.get_or_init(Default::default)
}

pub(crate) fn configuration_generation() -> u64 {
    marketplace_auth().lock().unwrap().mutation_generation
}

enum MarketplaceRemovalPhase {
    Draining,
    CleaningUp(PathBuf),
}

impl MarketplaceAuth {
    fn check_removal(&self, plugin_root: &Path) -> Result<(), AppIpcError> {
        if self.removals.is_empty() {
            return Ok(());
        }
        if plugin_root
            .ancestors()
            .any(|ancestor| self.removals.contains_key(ancestor))
        {
            return Err(AppIpcError::new(
                "marketplace_removal_in_progress",
                "The plugin marketplace is being removed",
            ));
        }
        Ok(())
    }

    fn remove_cleaning(&mut self, cache: &Path, home: &Path) {
        if let Some(markets) = self.cleaning_by_home.get_mut(home) {
            markets.remove(cache);
            if markets.is_empty() {
                self.cleaning_by_home.remove(home);
            }
        }
    }
}

pub(super) struct MarketplaceRemoval(PathBuf);

impl MarketplaceRemoval {
    pub(super) fn begin(cache: PathBuf) -> Result<Self, AppIpcError> {
        let mut auth = marketplace_auth().lock().unwrap();
        let Entry::Vacant(entry) = auth.removals.entry(cache.clone()) else {
            return Err(AppIpcError::new(
                "marketplace_management_failed",
                "This marketplace is already being removed",
            ));
        };
        entry.insert(MarketplaceRemovalPhase::Draining);
        auth.mutation_generation = auth.mutation_generation.wrapping_add(1);
        Ok(Self(cache))
    }

    pub(super) fn begin_cleanup(&self, codex_home: &Path) {
        let mut auth = marketplace_auth().lock().unwrap();
        let phase = auth
            .removals
            .get_mut(&self.0)
            .expect("marketplace removal guard is active");
        let previous = std::mem::replace(
            phase,
            MarketplaceRemovalPhase::CleaningUp(codex_home.to_path_buf()),
        );
        if let MarketplaceRemovalPhase::CleaningUp(home) = previous {
            auth.remove_cleaning(&self.0, &home);
        }
        if let Some(name) = self.0.file_name().and_then(|name| name.to_str()) {
            auth.cleaning_by_home
                .entry(codex_home.to_path_buf())
                .or_default()
                .insert(self.0.clone(), name.to_owned());
        }
    }

    pub(super) fn cleaning_marketplaces(codex_home: &Path) -> Vec<String> {
        marketplace_auth()
            .lock()
            .unwrap()
            .cleaning_by_home
            .get(codex_home)
            .map(|markets| markets.values().cloned().collect())
            .unwrap_or_default()
    }

    pub(super) async fn wait_for_qr_auth(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<(), AppIpcError> {
        let pending: Vec<_> = marketplace_auth()
            .lock()
            .unwrap()
            .qr_operations
            .values()
            .filter(|(root, _)| root.starts_with(&self.0))
            .map(|(_, done)| done.clone())
            .collect();
        tokio::time::timeout_at(
            deadline,
            futures_util::future::join_all(pending.into_iter().map(|mut done| async move {
                let _ = done.changed().await;
            })),
        )
        .await
        .map_err(|_| {
            AppIpcError::new(
                "marketplace_auth_busy",
                "Wait for plugin authorization to finish and retry marketplace removal",
            )
        })?;
        Ok(())
    }
}

impl Drop for MarketplaceRemoval {
    fn drop(&mut self) {
        let mut auth = marketplace_auth().lock().unwrap();
        let removed = auth.removals.remove(&self.0);
        if removed.is_some() {
            auth.mutation_generation = auth.mutation_generation.wrapping_add(1);
        }
        if let Some(MarketplaceRemovalPhase::CleaningUp(home)) = removed {
            auth.remove_cleaning(&self.0, &home);
        }
    }
}

struct QrAuthOperation {
    id: Uuid,
    _done: watch::Sender<()>,
}

impl QrAuthOperation {
    fn begin(plugin_root: &Path) -> Result<Self, AppIpcError> {
        let mut auth = marketplace_auth().lock().unwrap();
        let root = canonical_plugin_root(plugin_root)?;
        auth.check_removal(&root)?;
        let id = Uuid::new_v4();
        let (done, receiver) = watch::channel(());
        auth.qr_operations.insert(id, (root, receiver));
        Ok(Self { id, _done: done })
    }
}

impl Drop for QrAuthOperation {
    fn drop(&mut self) {
        marketplace_auth()
            .lock()
            .unwrap()
            .qr_operations
            .remove(&self.id);
    }
}

pub(crate) fn is_native_git_target(payload: &Value) -> bool {
    github_cli::is_target(payload) || gitlab_cli::is_target(payload)
}

pub async fn start(payload: Value) -> Result<Value, AppIpcError> {
    if payload["reuseLocalAuth"] == true {
        // Probe only. The UI owns the decision to open a new authorization session.
        let (root, spec) = resolve_request(&payload).await?;
        let _operation = QrAuthOperation::begin(&root)?;
        let sync = prepare_login_sync(&root, &payload, &spec).ok_or_else(|| {
            AppIpcError::new(
                "plugin_auth_invalid_request",
                "Expected a local sync target",
            )
        })?;
        let mut probe = payload;
        probe["prepareRuntime"] = json!(true);
        let managed = spec.managed_recovery_environment.is_some();
        if managed && !health::prefers_local_login(&spec, &probe) {
            drop(sync);
            return health::managed_health(&root, &spec, &probe).await;
        }
        let profile = logout::profile(&spec, false).await?;
        let local = health::probe_local_health(&root, &spec, &probe).await?;
        if managed && !health::local_probe_is_final(&local) {
            drop(profile);
            drop(sync);
            return health::project_managed_health(&root, &spec, &probe, Some(Ok(local))).await;
        }
        if local["status"] == "ok" && can_register_local_login(&spec, &local) {
            local_lifecycle::queue_login(sync, Some(profile))
                .await
                .map_err(|e| AppIpcError::new(e.0, e.0))?;
        }
        return Ok(local);
    }
    if gitlab_cli::is_target(&payload) {
        return gitlab_cli::start(&payload).await;
    }
    if github_cli::is_target(&payload) {
        return github_cli::start().await;
    }
    let (plugin_root, spec) = resolve_request(&payload).await?;
    if spec.kind == "browser_oauth" {
        return start_browser_auth(payload, plugin_root, spec).await;
    }
    let _operation = QrAuthOperation::begin(&plugin_root)?;
    let sync = prepare_login_sync(&plugin_root, &payload, &spec);
    let tool = resolve_auth_tool(spec.tool.as_ref(), true).await?;
    let _profile = logout::login_profile(&spec).await?;
    let result = run_plugin_command(
        &plugin_root,
        &spec.start,
        tool.as_deref(),
        spec.timeout_seconds,
    )
    .await?;
    drop(_profile);
    let mut response = normalize_status_response(&result, &spec);
    if let Some(image) = read_qr_image(&response)? {
        response["qrImage"] = image;
    }
    if response["status"] == "ok" {
        return Ok(
            complete_registration(&plugin_root, &spec, &payload, None, response, "", sync).await,
        );
    }
    Ok(response)
}

pub async fn poll(payload: Value) -> Result<Value, AppIpcError> {
    if gitlab_cli::is_target(&payload) || github_cli::is_target(&payload) {
        return poll_browser_auth(&payload).await;
    }
    let (plugin_root, spec) = resolve_request(&payload).await?;
    if spec.kind == "browser_oauth" {
        return poll_browser_auth(&payload).await;
    }
    let _operation = QrAuthOperation::begin(&plugin_root)?;
    let sync = prepare_login_sync(&plugin_root, &payload, &spec);
    // Force non-blocking poll regardless of manifest args.
    let mut command = spec.poll.clone();
    ensure_wait_seconds_zero(&mut command);
    let tool = resolve_auth_tool(spec.tool.as_ref(), false).await?;
    let _profile = logout::login_profile(&spec).await?;
    let result = run_plugin_command(
        &plugin_root,
        &command,
        tool.as_deref(),
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
    )
    .await?;
    drop(_profile);
    let mut response = normalize_status_response(&result, &spec);
    if let Ok(Some(image)) = read_qr_image(&response) {
        response["qrImage"] = image;
    }
    if response["status"] == "ok" {
        return Ok(
            complete_registration(&plugin_root, &spec, &payload, None, response, "", sync).await,
        );
    }
    Ok(response)
}

pub async fn logout(payload: Value) -> Result<Value, AppIpcError> {
    if github_cli::is_target(&payload) {
        cancel_browser_auth_sessions(|session| {
            session.plugin_root.is_none()
                && session.plugin_key == "github"
                && session.connector_slug == "wework-github-cli"
        })
        .await;
        return github_cli::logout().await;
    }
    let (plugin_root, spec) = resolve_request(&payload).await?;
    let plugin_key = string_field(&payload, "pluginKey")
        .or_else(|| string_field(&payload, "plugin_key"))
        .unwrap_or_default();
    let root = canonical_plugin_root(&plugin_root)?;
    let marketplace_id = string_field(&payload, "marketplaceId");
    let managed = AuthIntent::from_request(&payload).registers(spec.account_auth);
    cancel_browser_auth_sessions(|session| {
        session.target.intent.registers(session.target.account_auth) == managed
            && session.plugin_key == plugin_key
            && session.connector_slug == spec.connector_slug
            && (session.plugin_root.as_deref() == Some(&root)
                || (marketplace_id.is_some()
                    && session.plugin_root.is_some()
                    && session.marketplace_id == marketplace_id))
    })
    .await;
    if !managed {
        return logout_local_with_scope(&plugin_root, &spec, "local").await;
    }
    if AuthIntent::from_request(&payload) == AuthIntent::LocalWithSync {
        return logout::on_device(&plugin_root, &spec).await;
    }
    logout_with_spec(&plugin_root, &spec).await
}

pub(super) async fn logout_before_plugin_uninstall(root: &Path, manifest: &Value) {
    let specs = manifest["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|connector| {
            let auth = connector["localAuth"].as_object()?;
            let kind = auth
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("local_qr");
            let opted_in = auth
                .get("logoutOnUninstall")
                .and_then(Value::as_bool)
                .unwrap_or(kind == "local_qr");
            connector["slug"].as_str().filter(|slug| !slug.is_empty())?;
            opted_in
                .then(|| parse_local_auth_connector(connector).ok())
                .flatten()
        });
    futures_util::future::join_all(specs.map(|spec| async move {
        if let Err(error) = logout_with_spec(root, &spec).await {
            crate::logging::log_executor_event(
                "plugin uninstall connector logout failed",
                &[("error_code", error.code)],
            );
        }
    }))
    .await;
}

async fn logout_with_spec(root: &Path, spec: &LocalAuthSpec) -> Result<Value, AppIpcError> {
    if !spec.account_auth {
        return logout_local(root, spec).await;
    }
    let scope = AuthorizationScope::capture();
    let current = AtomicBool::new(true);
    logout::complete(
        async {
            scope
                .ensure_current()
                .map_err(|error| AppIpcError::new(error.0, error.0))?;
            let revoked = crate::plugin_account_auth::local_lifecycle::revoke(
                root,
                &spec.connector_slug,
                scope.clone(),
            )
            .await
            .map_err(|error| AppIpcError::new(error.0, error.0))?;
            Ok(revoked.map(|(response, unchanged)| {
                current.store(unchanged, Ordering::Release);
                response
            }))
        },
        async {
            scope
                .ensure_current()
                .map_err(|error| AppIpcError::new(error.0, error.0))?;
            if !current.load(Ordering::Acquire) {
                return Ok(json!({"status":"ok"}));
            }
            logout_local(root, spec).await
        },
    )
    .await
}

pub(super) async fn cancel_marketplace_plugin_sessions(plugin_dir: &Path) {
    interactive_configuration::cancel(plugin_dir).await;
    cancel_browser_auth_sessions(|session| {
        session
            .plugin_root
            .as_deref()
            .is_some_and(|root| root.starts_with(plugin_dir))
    })
    .await;
}

async fn cancel_browser_auth_sessions(matches: impl Fn(&BrowserAuthSession) -> bool) {
    let mut sessions = browser_auth_sessions().lock().await;
    let ids: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| matches(session))
        .map(|(id, _)| id.clone())
        .collect();
    let tasks: Vec<_> = ids
        .into_iter()
        .filter_map(|id| sessions.remove(&id))
        .map(|session| {
            session.task.abort();
            session.task
        })
        .collect();
    drop(sessions);
    for task in tasks {
        let _ = task.await;
    }
}

pub async fn cancel(payload: Value) -> Result<Value, AppIpcError> {
    let session_id = request_session_id(&payload)?;
    let mut sessions = browser_auth_sessions().lock().await;
    let session = sessions.get(&session_id).ok_or_else(|| {
        AppIpcError::new(
            "local_auth_session_missing",
            "Authorization session was not found",
        )
    })?;
    validate_session_identity(&payload, session)?;
    let session = sessions
        .remove(&session_id)
        .expect("validated authorization session must still exist");
    session.task.abort();
    drop(sessions);
    let _ = session.task.await;
    Ok(json!({
        "status": "cancelled",
        "sessionId": session_id,
        "hint": "Authorization was cancelled",
    }))
}

fn canonical_plugin_root(plugin_root: &Path) -> Result<PathBuf, AppIpcError> {
    plugin_root.canonicalize().map_err(|_| {
        AppIpcError::new(
            "plugin_root_missing",
            "The installed plugin package is unavailable",
        )
    })
}

fn load_local_auth_spec(
    plugin_root: &Path,
    connector_slug: Option<&str>,
) -> Result<LocalAuthSpec, AppIpcError> {
    parse_local_auth_spec(&read_plugin_manifest(plugin_root)?, connector_slug)
}

fn read_plugin_manifest(plugin_root: &Path) -> Result<Value, AppIpcError> {
    let manifest_path = [
        plugin_root.join(".codex-plugin/plugin.json"),
        plugin_root.join(".claude-plugin/plugin.json"),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .ok_or_else(|| AppIpcError::new("plugin_manifest_missing", "Plugin manifest is missing"))?;
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|error| AppIpcError::new("plugin_manifest_read_failed", error.to_string()))?;
    let manifest: Value = serde_json::from_str(&raw)
        .map_err(|error| AppIpcError::new("plugin_manifest_invalid", error.to_string()))?;
    Ok(manifest)
}

fn browser_auth_sessions() -> &'static Mutex<BrowserAuthSessions> {
    BROWSER_AUTH_SESSIONS.get_or_init(Default::default)
}

async fn start_browser_auth(
    payload: Value,
    plugin_root: PathBuf,
    spec: LocalAuthSpec,
) -> Result<Value, AppIpcError> {
    let preparation = browser_sessions::preparation(&plugin_root, &spec, &payload);
    start_browser_auth_prepared(payload, plugin_root, spec, preparation).await
}

async fn start_browser_auth_prepared(
    payload: Value,
    plugin_root: PathBuf,
    spec: LocalAuthSpec,
    preparation: Option<browser_sessions::Preparation>,
) -> Result<Value, AppIpcError> {
    let plugin_key = string_field(&payload, "pluginKey")
        .or_else(|| string_field(&payload, "plugin_key"))
        .ok_or_else(|| AppIpcError::new("bad_request", "pluginKey is required"))?;
    let connector_slug = string_field(&payload, "connectorSlug")
        .or_else(|| string_field(&payload, "connector_slug"))
        .or_else(|| string_field(&payload, "slug"))
        .ok_or_else(|| AppIpcError::new("bad_request", "connectorSlug is required"))?;
    let marketplace_id = string_field(&payload, "marketplaceId");
    let target = browser_auth_target(&payload, spec.account_auth);
    let session_root = plugin_root.clone();
    // Check removal and register the task under the same lock used to cancel sessions.
    let mut sessions = browser_auth_sessions().lock().await;
    marketplace_auth()
        .lock()
        .unwrap()
        .check_removal(&session_root)?;
    if let Some(state) = active_browser_auth_state(
        &sessions,
        &plugin_key,
        &connector_slug,
        Some(&session_root),
        marketplace_id.as_deref(),
        &target,
    )? {
        drop(sessions);
        return Ok(state.lock().await.clone());
    }
    let session_id = Uuid::new_v4().to_string();
    let state = Arc::new(Mutex::new(browser_session_state(
        "preparing",
        "Preparing the local authorization tool",
        &session_id,
    )));
    let task_state = Arc::clone(&state);
    let task_session_id = session_id.clone();
    let reservation = BrowserAuthReservation(Arc::new(AtomicBool::new(true)));
    let sync = prepare_login_sync(&plugin_root, &payload, &spec);
    let task = tokio::spawn(async move {
        let _reservation = reservation;
        let authorization_context =
            match browser_sessions::prepare(preparation, Arc::clone(&_reservation.0)).await {
                Ok(attempt) => attempt,
                Err(error) => {
                    *task_state.lock().await =
                        browser_session_state("error", error.0, &task_session_id);
                    return;
                }
            };
        let mut trusted_attempt = None;
        let mut lifecycle_target = payload;
        if let Some(attempt) = authorization_context.as_ref() {
            match attempt.resumed_proof() {
                Ok(Some(proof)) => {
                    lifecycle_target["accountId"] = json!(proof.account_id());
                    *task_state.lock().await = browser_session_state(
                        "verifying",
                        "Completing the pending authorization",
                        &task_session_id,
                    );
                    let mut response = complete_registration(
                        &plugin_root,
                        &spec,
                        &lifecycle_target,
                        Some(&proof),
                        browser_session_state("ok", "Authorization verified", &task_session_id),
                        &task_session_id,
                        None,
                    )
                    .await;
                    response["sessionId"] = json!(task_session_id);
                    *task_state.lock().await = response;
                    return;
                }
                Ok(None) => {}
                Err(error) => {
                    *task_state.lock().await =
                        browser_session_state("error", error.0, &task_session_id);
                    return;
                }
            }
        }
        let tool = match resolve_auth_tool(spec.tool.as_ref(), true).await {
            Ok(tool) => tool,
            Err(error) => {
                *task_state.lock().await = browser_session_state(
                    "error",
                    &redact_secrets(&error.message),
                    &task_session_id,
                );
                return;
            }
        };
        *task_state.lock().await = browser_session_state(
            "waiting_browser",
            "Complete authorization in the browser",
            &task_session_id,
        );
        let _profile = if authorization_context.is_none() {
            match logout::login_profile(&spec).await {
                Ok(lease) => lease,
                Err(error) => {
                    *task_state.lock().await =
                        browser_session_state("error", &error.code, &task_session_id);
                    return;
                }
            }
        } else {
            None
        };
        let started = run_plugin_command_with_context(
            &plugin_root,
            &spec.start,
            tool.as_deref(),
            spec.timeout_seconds,
            authorization_context
                .as_ref()
                .map(|attempt| attempt.context()),
        )
        .await;
        let started = match started {
            Ok(result) => normalize_status_response(&result, &spec),
            Err(error) => {
                *task_state.lock().await = browser_session_state(
                    "error",
                    &redact_secrets(&error.message),
                    &task_session_id,
                );
                return;
            }
        };
        if started.get("status").and_then(Value::as_str) != Some("ok") {
            let hint = started
                .get("hint")
                .and_then(Value::as_str)
                .unwrap_or("Browser authorization did not complete");
            *task_state.lock().await = browser_session_state("error", hint, &task_session_id);
            return;
        }
        *task_state.lock().await = browser_session_state(
            "verifying",
            "Verifying the local authorization",
            &task_session_id,
        );
        let verified = run_plugin_command_with_context(
            &plugin_root,
            &spec.health,
            tool.as_deref(),
            DEFAULT_COMMAND_TIMEOUT_SECONDS,
            authorization_context
                .as_ref()
                .map(|attempt| attempt.context()),
        )
        .await;
        drop(_profile);
        let mut final_state = match verified {
            Ok(result) => {
                let normalized = normalize_status_response(&result, &spec);
                if normalized["status"] == "ok" {
                    if let Some(attempt) = authorization_context.as_ref() {
                        match crate::plugin_account_auth::authorization::authorized(
                            attempt,
                            &result,
                            Arc::clone(&_reservation.0),
                        )
                        .await
                        {
                            Ok(proof) => {
                                lifecycle_target["accountId"] = json!(proof.account_id());
                                trusted_attempt = Some(proof);
                            }
                            Err(error) => {
                                *task_state.lock().await =
                                    browser_session_state("error", error.0, &task_session_id);
                                return;
                            }
                        }
                    }
                }
                normalized
            }
            Err(error) => {
                browser_session_state("error", &redact_secrets(&error.message), &task_session_id)
            }
        };
        if final_state["status"] == "ok" {
            final_state = complete_registration(
                &plugin_root,
                &spec,
                &lifecycle_target,
                trusted_attempt.as_ref(),
                final_state,
                &task_session_id,
                sync,
            )
            .await;
        }
        final_state["sessionId"] = Value::String(task_session_id);
        *task_state.lock().await = final_state;
    });

    let key = BrowserAuthKey {
        plugin: plugin_key.clone(),
        connector: connector_slug.clone(),
        root: Some(session_root.clone()),
        marketplace: marketplace_id.clone(),
    };
    if let Some(stale_id) = sessions.for_target(&key).map(|(id, _)| id.clone()) {
        if let Some(stale) = sessions.remove(&stale_id) {
            stale.task.abort();
        }
    }
    sessions.insert(
        session_id.clone(),
        BrowserAuthSession {
            plugin_key,
            connector_slug,
            marketplace_id,
            plugin_root: Some(session_root),
            target,
            state,
            task,
        },
    );
    Ok(browser_session_state(
        "preparing",
        "Preparing the local authorization tool",
        &session_id,
    ))
}

fn prepare_login_sync(
    root: &Path,
    target: &Value,
    spec: &LocalAuthSpec,
) -> Option<local_lifecycle::PreparedLogin> {
    let reuse = target["reuseLocalAuth"] == true;
    (spec.account_auth && AuthIntent::from_request(target) == AuthIntent::LocalWithSync)
        .then(|| local_lifecycle::prepare_login(root, &spec.connector_slug, reuse))
}

// The renderer selects the login flow. Only the plugin's verified ordinary
// profile can supply a credential without an isolated recovery proof.
fn can_register_local_login(spec: &LocalAuthSpec, health: &Value) -> bool {
    spec.managed_recovery_environment.is_none() || health::independent_local_profile(health)
}

async fn complete_registration(
    root: &Path,
    spec: &LocalAuthSpec,
    target: &Value,
    proof: Option<&crate::plugin_account_auth::authorization::AuthorizedAttempt>,
    fallback: Value,
    session_id: &str,
    sync: Option<local_lifecycle::PreparedLogin>,
) -> Value {
    if let Some(login) = sync {
        if !can_register_local_login(spec, &fallback) {
            return browser_session_state("error", "plugin_auth_invalid_request", session_id);
        }
        return local_lifecycle::queue_login(login, None).await.map_or_else(
            |error| browser_session_state("error", error.0, session_id),
            |()| fallback,
        );
    }
    // QR responses complete synchronously; browser sessions report progress separately.
    let timeout = Duration::from_secs(if session_id.is_empty() { 10 } else { 90 });
    if !AuthIntent::from_request(target).registers(spec.account_auth) {
        return fallback;
    }
    let response = local_lifecycle::register(root, &spec.connector_slug, target, proof, timeout)
        .await
        .unwrap_or_else(|error| {
            let mut response = browser_session_state("error", error.0, session_id);
            response["managedState"] = json!("unavailable");
            response["reasonCode"] = json!(error.0);
            response
        });
    // An isolated OAuth proof says nothing about the ordinary CLI credential.
    completed_managed_result(response, proof.is_none().then_some(true))
}

/// Registration tasks have ended; a non-ready cloud result must not keep the UI polling.
fn completed_managed_result(mut response: Value, local_available: Option<bool>) -> Value {
    response["localAvailable"] = json!(local_available);
    response["actionScope"] = json!("managed");
    if response["status"] != "ok" {
        response["status"] = json!("error");
        response["retryable"] = json!(true);
        response["probeOutcome"] = json!("retryable_failure");
        response["hint"] = response["reasonCode"]
            .as_str()
            .filter(|code| !code.is_empty())
            .map_or_else(
                || json!("plugin_auth_backend_unavailable"),
                |code| json!(code),
            );
    }
    response
}

async fn poll_browser_auth(payload: &Value) -> Result<Value, AppIpcError> {
    let session_id = request_session_id(payload)?;
    let sessions = browser_auth_sessions().lock().await;
    let session = sessions.get(&session_id).ok_or_else(|| {
        AppIpcError::new(
            "local_auth_session_missing",
            "Authorization session was not found",
        )
    })?;
    validate_session_identity(payload, session)?;
    let state = Arc::clone(&session.state);
    drop(sessions);
    let response = state.lock().await.clone();
    if matches!(
        response.get("status").and_then(Value::as_str),
        Some("ok" | "error" | "expired" | "cancelled")
    ) {
        browser_auth_sessions().lock().await.remove(&session_id);
    }
    Ok(response)
}

fn request_session_id(payload: &Value) -> Result<String, AppIpcError> {
    string_field(payload, "sessionId")
        .or_else(|| string_field(payload, "session_id"))
        .ok_or_else(|| AppIpcError::new("bad_request", "sessionId is required"))
}

fn validate_session_identity(
    payload: &Value,
    session: &BrowserAuthSession,
) -> Result<(), AppIpcError> {
    let plugin_key = string_field(payload, "pluginKey")
        .or_else(|| string_field(payload, "plugin_key"))
        .unwrap_or_default();
    let connector_slug = string_field(payload, "connectorSlug")
        .or_else(|| string_field(payload, "connector_slug"))
        .or_else(|| string_field(payload, "slug"))
        .unwrap_or_default();
    if plugin_key != session.plugin_key
        || connector_slug != session.connector_slug
        || string_field(payload, "marketplaceId") != session.marketplace_id
        || session.plugin_root.is_some()
            && browser_auth_target(payload, session.target.account_auth) != session.target
    {
        return Err(AppIpcError::new(
            "local_auth_session_mismatch",
            "Authorization session does not belong to this connector",
        ));
    }
    Ok(())
}

fn browser_session_state(status: &str, hint: &str, session_id: &str) -> Value {
    json!({
        "status": status,
        "rawStatus": status,
        "hint": hint,
        "sessionId": session_id,
    })
}

async fn account_lifecycle_target(
    root: &Path,
    spec: &LocalAuthSpec,
    action: &str,
    target: &Value,
) -> Result<Option<Value>, AppIpcError> {
    if !spec.account_auth {
        return Ok(None);
    }
    crate::plugin_account_auth::local_lifecycle::exchange_target(
        root,
        &spec.connector_slug,
        action,
        target,
    )
    .await
    .map_err(|error| AppIpcError::new(error.0, error.0))
}

fn redact_secrets(value: &str) -> String {
    let mut text = value.to_owned();
    for pattern in [
        r"(?i)(cookie\s*[:=]\s*)([^\s;]+)",
        r"(?i)((?:access[_-]?token|refresh[_-]?token|private[_-]?token|authorization)\s*[:=]\s*)([^\s;,]+)",
        r"(?i)((?:qrc_key|qrc_sign|sid|lt)=)([^&\s]+)",
        r"(opentwiki_ow__session=)[^;\s]+",
        r"(JSESSIONID=)[^;\s]+",
    ] {
        if let Ok(regex) = regex::Regex::new(pattern) {
            text = regex.replace_all(&text, "$1***").into_owned();
        }
    }
    text.chars().take(500).collect()
}

#[cfg(test)]
#[path = "local_connector_auth/declared_connector_tests.rs"]
mod declared_connector_tests;

#[cfg(test)]
#[path = "local_connector_auth/tests.rs"]
mod tests;
