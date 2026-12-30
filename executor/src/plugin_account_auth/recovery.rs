//! Durable source recovery, independent of the business command capacity.
use super::{
    automation::{ActionGate, ActionGuard, PendingLogins},
    migration::{migrate_prepared_from_entry, resolve_managed_entry},
    AuthError, ExecutionRequest, NativeAdapter, NativeAuthGateway, PluginAuthTransport,
    PreparedPackage,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    sync::{Semaphore, SemaphorePermit},
    task::JoinSet,
};

const CAPACITY: usize = 64;
const SOURCE_CONCURRENCY: usize = 4;

#[derive(Clone, Deserialize)]
pub(super) struct Hint {
    pub(super) installed_plugin_id: u64,
    pub(super) connection_id: String,
    pub(super) request_id: String,
}

fn opaque_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl Hint {
    pub(super) fn from_event(value: Value) -> Option<Self> {
        let hint: Self = serde_json::from_value(value).ok()?;
        (hint.installed_plugin_id > 0
            && opaque_id(&hint.connection_id)
            && opaque_id(&hint.request_id))
        .then_some(hint)
    }
}

#[derive(Deserialize)]
struct Claimed {
    installed_plugin_id: u64,
    connector_slug: String,
    account_id: String,
    connection_id: String,
    request_id: String,
    claim_id: String,
    package: PreparedPackage,
    migration_id: String,
}

pub(super) type Inventory = Option<(u64, u64, super::inventory::InventoryEntries)>;

/// Directed events and the existing audit watch share the same maintained index.
pub(super) async fn run<T: PluginAuthTransport>(
    transport: T,
    home: PathBuf,
    connected: Arc<std::sync::atomic::AtomicBool>,
    mut cancel: tokio::sync::watch::Receiver<bool>,
    mut hints: tokio::sync::mpsc::Receiver<Hint>,
    mut inventory: tokio::sync::watch::Receiver<Inventory>,
    logins: Arc<PendingLogins>,
) {
    let mut owner = logins.subscribe_owner();
    let mut coordinator = Coordinator::new(logins.revision());
    loop {
        tokio::select! {
            biased;
            _ = cancel.changed() => break,
            _ = owner.changed() => coordinator.sync_owner(logins.revision()),
            _ = coordinator.completed(), if coordinator.has_tasks() => {},
            hint = hints.recv() => {
                let Some(hint) = hint else { break; };
                let indexed = inventory.borrow().clone();
                if let Some((revision, activation, entries)) = indexed.filter(|(revision, activation, _)|
                    *revision == logins.revision() && *activation == crate::services::capability_activation::inventory_revision()) {
                    coordinator.sync_owner(revision);
                    if transport.available(connected.load(std::sync::atomic::Ordering::Acquire)) {
                        coordinator.enqueue(transport.clone(), &home,
                            entries.get(&hint.installed_plugin_id), logins.clone(), hint, activation);
                    }
                }
            },
            changed = inventory.changed() => {
                if changed.is_err() { break; }
                let indexed = inventory.borrow_and_update().clone();
                if let Some((_, _, _)) = indexed.filter(|(revision, activation, _)|
                    *revision == logins.revision() && *activation == crate::services::capability_activation::inventory_revision()) {
                    if transport.available(connected.load(std::sync::atomic::Ordering::Acquire)) {
                        let result = tokio::select! {
                            biased;
                            _ = cancel.changed() => break,
                            _ = owner.changed() => { coordinator.sync_owner(logins.revision()); continue; },
                            result = coordinator.audit(transport.clone(), &home, &inventory,
                                logins.clone()) => result,
                        };
                        if let Err(error) = result {
                            crate::logging::log_executor_event("plugin auth recovery discovery deferred",
                                &[("code", error.0.to_owned())]);
                        }
                    }
                }
            }
        }
    }
}

/// Only active work is cached. Overflow and restarts converge through Backend pending.
pub(super) struct Coordinator {
    active: HashSet<String>,
    tasks: JoinSet<String>,
    task_ids: HashMap<tokio::task::Id, String>,
    permits: Arc<Semaphore>,
    cursor: Option<String>,
    revision: u64,
}

impl Coordinator {
    pub(super) fn new(revision: u64) -> Self {
        Self {
            active: HashSet::new(),
            tasks: JoinSet::new(),
            task_ids: HashMap::new(),
            permits: Arc::new(Semaphore::new(SOURCE_CONCURRENCY)),
            cursor: None,
            revision,
        }
    }

    pub(super) fn sync_owner(&mut self, revision: u64) {
        if self.revision != revision {
            self.tasks.abort_all();
            self.tasks = JoinSet::new();
            self.active.clear();
            self.task_ids.clear();
            self.cursor = None;
            self.revision = revision;
        }
    }

    pub(super) fn has_tasks(&self) -> bool {
        !self.tasks.is_empty()
    }

    pub(super) async fn completed(&mut self) {
        if let Some(result) = self.tasks.join_next_with_id().await {
            let id = match result {
                Ok((id, _)) => id,
                Err(error) => error.id(),
            };
            if let Some(request) = self.task_ids.remove(&id) {
                self.active.remove(&request);
            }
        }
    }

    /// One bounded page per existing audit/session opportunity; never a short poll.
    pub(super) async fn audit<T: PluginAuthTransport>(
        &mut self,
        transport: T,
        home: &Path,
        inventory: &tokio::sync::watch::Receiver<Inventory>,
        logins: Arc<PendingLogins>,
    ) -> Result<(), AuthError> {
        self.sync_owner(logins.revision());
        if !self.active.is_empty() {
            return Ok(());
        }
        let response = NativeAuthGateway::new(transport.clone())
            .call(
                "plugin.auth.recovery",
                json!({"action":"pending", "after_name":self.cursor}),
            )
            .await?;
        let (_, activation, entries) = inventory
            .borrow()
            .clone()
            .filter(|(revision, activation, _)| {
                *revision == logins.revision()
                    && *activation == crate::services::capability_activation::inventory_revision()
            })
            .ok_or(AuthError("plugin_auth_package_sync_required"))?;
        let requests = response["requests"]
            .as_array()
            .filter(|values| values.len() <= CAPACITY)
            .ok_or(AuthError("plugin_auth_invalid_response"))?;
        let cursor = match &response["next_cursor"] {
            Value::Null => None,
            Value::String(value) if value.len() <= 128 => Some(value.clone()),
            _ => return Err(AuthError("plugin_auth_invalid_response")),
        };
        for request in requests {
            let hint = Hint::from_event(request.clone())
                .ok_or(AuthError("plugin_auth_invalid_response"))?;
            self.enqueue(
                transport.clone(),
                home,
                entries.get(&hint.installed_plugin_id),
                logins.clone(),
                hint,
                activation,
            );
        }
        self.cursor = cursor;
        Ok(())
    }

    pub(super) fn enqueue<T: PluginAuthTransport>(
        &mut self,
        transport: T,
        home: &Path,
        entry: Option<Value>,
        logins: Arc<PendingLogins>,
        hint: Hint,
        activation: u64,
    ) {
        self.sync_owner(logins.revision());
        if self.active.len() == CAPACITY || !self.active.insert(hint.request_id.clone()) {
            return;
        }
        let transport = transport.for_plugin(hint.installed_plugin_id, false);
        let home = home.to_owned();
        let permits = self.permits.clone();
        let mut owner = logins.subscribe_owner();
        let mut inventory_changed = crate::services::capability_activation::subscribe_changes();
        let revision = self.revision;
        let request_id = hint.request_id.clone();
        let handle = self.tasks.spawn(async move {
            let request_id = hint.request_id.clone();
            // A changed owner or installation cancels provider work immediately.
            // The uncompleted claim remains durable and Backend reclaims it safely.
            tokio::select! {
                biased;
                _ = owner.changed() => {},
                _ = inventory_changed.changed() => {},
                result = async {
                    if logins.revision() != revision {
                        return Err(AuthError("plugin_auth_execution_cancelled"));
                    }
                    if crate::services::capability_activation::inventory_revision() != activation {
                        return Err(AuthError("plugin_auth_package_sync_required"));
                    }
                    let gate = logins.action_gate(revision, hint.installed_plugin_id)
                        .ok_or(AuthError("plugin_auth_execution_cancelled"))?;
                    let (_permit, _installation) = recovery_turn(&permits, &gate).await?;
                    if logins.revision() != revision {
                        return Err(AuthError("plugin_auth_execution_cancelled"));
                    }
                    if crate::services::capability_activation::inventory_revision() != activation {
                        return Err(AuthError("plugin_auth_package_sync_required"));
                    }
                    until_foreground(&gate, recover(transport, &home, entry.as_ref(), &hint)).await
                } => {
                    if let Err(error) = result {
                        crate::logging::log_executor_event("plugin auth source recovery deferred",
                            &[("code", error.0.to_owned()), ("request_id", request_id.clone())]);
                    }
                }
            }
            request_id
        });
        self.task_ids.insert(handle.id(), request_id);
    }
}

async fn until_foreground<T>(
    gate: &ActionGate,
    work: impl std::future::Future<Output = Result<T, AuthError>>,
) -> Result<T, AuthError> {
    // Only non-OAuth source observations run here. Dropping their subprocess
    // releases local capacity; durable claims and revision checks remain Backend-owned.
    tokio::select! {
        biased;
        _ = gate.foreground_requested() => Err(AuthError("plugin_auth_background_deferred")),
        result = work => result,
    }
}

async fn recovery_turn<'a>(
    permits: &'a Semaphore,
    gate: &'a ActionGate,
) -> Result<(SemaphorePermit<'a>, ActionGuard<'a>), AuthError> {
    loop {
        // Register before checking the lock so a concurrent release cannot be lost.
        let released = gate.released();
        tokio::pin!(released);
        released.as_mut().enable();
        let permit = permits
            .acquire()
            .await
            .map_err(|_| AuthError("plugin_auth_owner_unavailable"))?;
        if let Ok(installation) = gate.try_lock() {
            return Ok((permit, installation));
        }
        // Waiting never reserves an installation ahead of a foreground login,
        // or consumes capacity needed by a different source installation.
        drop(permit);
        released.await;
    }
}

async fn recover<T: PluginAuthTransport>(
    transport: T,
    home: &Path,
    entry: Option<&Value>,
    hint: &Hint,
) -> Result<(), AuthError> {
    let gateway = NativeAuthGateway::new(transport.clone());
    let response = gateway
        .call(
            "plugin.auth.recovery",
            json!({"action":"claim",
        "connection_id":hint.connection_id,"request_id":hint.request_id}),
        )
        .await?;
    // A repeated or expired claim never receives a credential package.
    if response["owns_claim"] == false {
        return Ok(());
    }
    if response["owns_claim"] != true {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    let claim: Claimed =
        serde_json::from_value(response).map_err(|_| AuthError("plugin_auth_invalid_response"))?;
    if claim.connection_id != hint.connection_id
        || claim.request_id != hint.request_id
        || claim.installed_plugin_id != hint.installed_plugin_id
        || claim.package.installed_plugin_id != hint.installed_plugin_id
        || claim.package.connector_slug != claim.connector_slug
        || claim.account_id.is_empty()
        || claim.account_id.len() > 256
        || !opaque_id(&claim.claim_id)
    {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    let outcome = tokio::time::timeout(
        Duration::from_secs(75),
        recover_claim(transport, home, entry, &claim),
    )
    .await
    .unwrap_or(Err(AuthError("plugin_auth_timeout")));
    let (state, reason) = match outcome {
        Ok(()) => ("completed", None),
        Err(error) => (failure_state(error), Some(error.0)),
    };
    let result = finish(&gateway, &claim, state, reason).await;
    if result == Err(AuthError("plugin_auth_recovery_not_completed")) && state == "completed" {
        // Observing the same source is not evidence of a new credential generation.
        return finish(
            &gateway,
            &claim,
            "needs_auth",
            Some("plugin_auth_reconnect_required"),
        )
        .await;
    }
    result
}

async fn recover_claim<T: PluginAuthTransport>(
    transport: T,
    home: &Path,
    entry: Option<&Value>,
    claim: &Claimed,
) -> Result<(), AuthError> {
    let entry = entry.ok_or(AuthError("plugin_auth_package_sync_required"))?;
    let root = resolve_managed_entry(
        home,
        &claim.package,
        entry,
        transport.account_scope().as_ref(),
    )?;
    let adapter =
        NativeAdapter::load(&root, &claim.connector_slug, &claim.package.auth_definition)?;
    // OAuth may rotate the same grant even when export is not exclusive. A
    // background observation cannot prove a new login or safely replace that grant.
    if claim.package.auth_definition["credentialType"] == "oauth2" {
        return Err(AuthError("plugin_auth_reconnect_required"));
    }
    if super::process::adapter_uses_python(&adapter)
        && !crate::python_runtime::managed_python_ready()
            .await
            .map_err(|_| AuthError("python_runtime_unavailable"))?
    {
        return Err(AuthError("python_runtime_unavailable"));
    }
    if !opaque_id(&claim.migration_id) {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    let connection = migrate_prepared_from_entry(
        transport,
        home,
        &claim.migration_id,
        &claim.package,
        entry,
        Some(&claim.account_id),
    )
    .await?;
    if connection.id != claim.connection_id || connection.account_id != claim.account_id {
        return Err(AuthError("plugin_auth_account_mismatch"));
    }
    Ok(())
}

async fn finish<T: PluginAuthTransport>(
    gateway: &NativeAuthGateway<T>,
    claim: &Claimed,
    state: &str,
    reason: Option<&str>,
) -> Result<(), AuthError> {
    gateway
        .call_idempotent(
            "plugin.auth.recovery",
            json!({"action":"finish",
        "connection_id":claim.connection_id,"request_id":claim.request_id,
        "claim_id":claim.claim_id,"state":state,"reason":reason}),
        )
        .await?;
    Ok(())
}

fn failure_state(error: AuthError) -> &'static str {
    match error.0 {
        "plugin_auth_reconnect_required"
        | "plugin_auth_source_missing"
        | "plugin_auth_oauth_source_unavailable"
        | "plugin_auth_invalid_credential"
        | "plugin_auth_account_mismatch" => "needs_auth",
        "plugin_auth_plugin_disabled"
        | "plugin_auth_disconnected"
        | "plugin_auth_device_not_granted"
        | "plugin_auth_sync_disabled"
        | "plugin_auth_revocation_pending" => "unavailable",
        _ => "pending",
    }
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct RequestKey(
    PathBuf,
    String,
    u64,
    String,
    Option<String>,
    Option<super::gateway::ExecutionGeneration>,
);

fn requests() -> &'static Mutex<HashSet<RequestKey>> {
    static REQUESTS: OnceLock<Mutex<HashSet<RequestKey>>> = OnceLock::new();
    REQUESTS.get_or_init(Mutex::default)
}

struct Reservation(RequestKey);
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut active) = requests().lock() {
            active.remove(&self.0);
        }
    }
}

/// An authentication failure returns immediately; no source-online wait or replay.
pub(super) fn request_after_failure<T: PluginAuthTransport>(
    transport: T,
    home: &Path,
    request: &ExecutionRequest,
    error: AuthError,
    generation: Option<&super::gateway::ExecutionGeneration>,
) {
    if error != AuthError("plugin_auth_reconnect_required") {
        return;
    }
    let transport = transport.for_plugin(request.installed_plugin_id, false);
    let key = RequestKey(
        home.to_owned(),
        transport
            .account_scope()
            .map(|s| s.to_string())
            .unwrap_or_default(),
        request.installed_plugin_id,
        request.connector_slug.clone(),
        request.account_id.clone(),
        generation.cloned(),
    );
    let Ok(mut active) = requests().lock() else {
        return;
    };
    if active.len() == CAPACITY || !active.insert(key.clone()) {
        return;
    }
    drop(active);
    let reservation = Reservation(key);
    let mut payload = json!({"action":"request","installed_plugin_id":request.installed_plugin_id,
        "connector_slug":request.connector_slug,"account_id":request.account_id,
        "reason":"plugin_auth_reconnect_required"});
    if let Some(generation) = generation {
        payload["connection_id"] = json!(generation.connection_id);
        payload["credential_generation"] = json!(generation.credential_generation);
    }
    tokio::spawn(async move {
        let _reservation = reservation;
        let _ = NativeAuthGateway::new(transport)
            .call("plugin.auth.recovery", payload)
            .await;
    });
}

#[cfg(test)]
mod tests;
