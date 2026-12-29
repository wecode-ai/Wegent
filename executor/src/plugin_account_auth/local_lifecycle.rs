//! Native-only bridge for the existing local login UI. Never a model capability.

use super::{
    authorization::{self, AuthorizationScope, AuthorizedAttempt},
    broker::ReconciliationRequest,
    AuthError, NativeAuthGateway,
};
#[cfg(test)]
use crate::local::backend::LocalBackendTransport;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};

mod admission;
mod background;
mod outbox;
pub(crate) use admission::CommandPermit;
pub(crate) use background::queue_logout;
pub(super) use background::resume;
pub(crate) use background::{login_pending, prepare_login, queue_login, PreparedLogin};
pub(crate) use outbox::cleanup::finish as finish_logout;
pub(super) use outbox::logged_out;
pub(crate) use outbox::pending_at;

pub(super) struct Request {
    payload: Value,
    account_scope: Option<Value>,
    projection: Option<StatusProjection>,
    ticket: Option<watch::Receiver<()>>,
    reply: oneshot::Sender<Result<Value, AuthError>>,
}

struct StatusProjection {
    scope: AuthorizationScope,
    root: PathBuf,
    slug: String,
    unbound_query: bool,
}

impl StatusProjection {
    async fn apply(self, id: u64, response: Value) -> Result<Value, AuthError> {
        self.scope.ensure_current()?;
        if self.unbound_query {
            if let Some((logins, revision)) = super::broker::authorization_epoch() {
                self.scope.ensure_current()?;
                logins.observe_status(revision, id, &self.slug, &response);
            }
        }
        if response["probeOutcome"] != "confirmed"
            || response["managedState"] == "disabled"
            || !response["connection_id"].is_string()
        {
            return Ok(response);
        }
        // Serialize the binding write with the next logout, including slow disk I/O.
        authorization::blocking(move || {
            self.scope.ensure_current()?;
            if let (Some(home), Some(account)) = (&self.scope.home, &self.scope.account) {
                authorization::remember(id, &self.slug, &self.root, &response, home, account)?;
            }
            Ok(response)
        })
        .await
    }
}

const MAX_REQUESTS: usize = 16;
const MAX_QUEUED_PER_INSTALLATION: usize = 4;

pub(super) fn start<T: super::PluginAuthTransport>(
    transport: T,
    connected: Arc<AtomicBool>,
    mut cancelled: watch::Receiver<bool>,
    reconcile: mpsc::Sender<ReconciliationRequest>,
    pending_logins: Arc<super::automation::PendingLogins>,
) -> (mpsc::Sender<Request>, JoinHandle<()>) {
    use futures_util::{stream::FuturesUnordered, StreamExt};
    use std::collections::{HashMap, VecDeque};

    let (sender, mut receiver) = mpsc::channel::<Request>(MAX_REQUESTS);
    let task = tokio::spawn(async move {
        // Keep writes ordered per installation without serializing unrelated plugins.
        let mut queues = HashMap::<u64, VecDeque<Request>>::new();
        let mut active = FuturesUnordered::new();
        let mut outstanding = 0;
        loop {
            let (id, request) = tokio::select! {
                biased;
                _ = cancelled.changed() => break,
                Some(id) = active.next(), if !active.is_empty() => {
                    outstanding -= 1;
                    let queue = queues.get_mut(&id).expect("active installation");
                    let Some(request) = queue.pop_front() else {
                        queues.remove(&id);
                        continue;
                    };
                    (id, request)
                }
                incoming = receiver.recv(), if outstanding < MAX_REQUESTS => {
                    let Some(request) = incoming else { break };
                    let Some(id) = request.payload["installed_plugin_id"].as_u64() else {
                        let _ = request.reply.send(Err(AuthError("plugin_auth_invalid_request")));
                        continue;
                    };
                    if let Some(queue) = queues.get_mut(&id) {
                        // Reserve the final slot for disconnect. It may pass pending
                        // reads, but never an earlier write for this installation.
                        let logout = request.payload["action"] == "logout";
                        let limit = MAX_QUEUED_PER_INSTALLATION - usize::from(!logout);
                        if queue.len() >= limit {
                            let _ = request.reply.send(Err(AuthError("plugin_auth_busy_retry_later")));
                            continue;
                        }
                        if logout {
                            let position = queue.iter()
                                .rposition(|prior| prior.payload["action"] != "status")
                                .map_or(0, |index| index + 1);
                            queue.insert(position, request);
                        } else {
                            queue.push_back(request);
                        }
                        outstanding += 1;
                        continue;
                    }
                    outstanding += 1;
                    queues.insert(id, VecDeque::new());
                    (id, request)
                }
            };
            active.push(dispatch(
                id,
                request,
                &transport,
                &connected,
                &reconcile,
                &pending_logins,
            ));
        }
    });
    (sender, task)
}

async fn dispatch<T: super::PluginAuthTransport>(
    id: u64,
    request: Request,
    transport: &T,
    connected: &AtomicBool,
    reconcile: &mpsc::Sender<ReconciliationRequest>,
    pending_logins: &super::automation::PendingLogins,
) -> u64 {
    let Request {
        payload,
        account_scope,
        projection,
        ticket,
        mut reply,
    } = request;
    if reply.is_closed() || ticket.is_some_and(|ticket| ticket.has_changed().is_err()) {
        return id;
    }
    let scoped = transport.for_plugin(id, true);
    let action = payload["action"].as_str();
    let logout = (action == Some("logout")).then(|| {
        (
            pending_logins.revision(),
            payload["connector_slug"].as_str().map(str::to_owned),
        )
    });
    let read_only = action == Some("status");
    // Native login publishes registration while holding the write reservation.
    let login = (action == Some("login") && !scoped.uses_native_http())
        .then(|| payload["connector_slug"].as_str().map(str::to_owned))
        .flatten();
    let result =
        if transport.account_scope() != account_scope || scoped.account_scope() != account_scope {
            Err(AuthError("plugin_auth_execution_cancelled"))
        } else if !transport.available(connected.load(Ordering::Acquire)) {
            Err(AuthError("plugin_auth_backend_unavailable"))
        } else {
            let gateway = NativeAuthGateway::new(scoped);
            // A submitted login must finish before a subsequent logout can be sent.
            tokio::select! {
                _ = reply.closed(), if read_only => return id,
                result = tokio::time::timeout(Duration::from_secs(15), gateway.call(
                    "plugin.auth.local_lifecycle", payload
                )) => result.unwrap_or(Err(AuthError("plugin_auth_timeout"))),
            }
        };
    let result = if transport.account_scope() != account_scope {
        Err(AuthError("plugin_auth_execution_cancelled"))
    } else {
        result
    };
    if result.as_ref().is_ok_and(|result| result["status"] == "ok") {
        if let Some(slug) = login {
            pending_logins.submit(id, slug);
        }
        if let Some((revision, slug)) = logout {
            if let Some(slug) = slug {
                pending_logins.disconnect(revision, (id, slug));
            }
            let _ = reconcile.try_send(ReconciliationRequest::Target(id));
        }
    }
    let result = match (projection, result) {
        (Some(projection), Ok(response)) => projection.apply(id, response).await,
        (_, result) => result,
    };
    let _ = reply.send(result);
    id
}

/// Return None only for a connector without a managed account adapter.
pub async fn exchange(root: &Path, slug: &str, action: &str) -> Result<Option<Value>, AuthError> {
    exchange_target(root, slug, action, &Value::Null).await
}

pub async fn exchange_target(
    root: &Path,
    slug: &str,
    action: &str,
    target: &Value,
) -> Result<Option<Value>, AuthError> {
    let lookup = || exchange_once(root, slug, action, target);
    let Some((connector, status)) = lookup().await? else {
        return Ok(None);
    };
    if action != "status"
        || target["chatRecovery"] != true
        || target["purpose"] != "managed_recovery"
        || status["probeOutcome"] != "reauth_required"
        || (status["localSyncPending"] != true && !login_pending(root, slug))
    {
        return Ok(Some(status));
    }
    let wait_ms = target["chatSyncWaitMs"]
        .as_u64()
        .unwrap_or(45_000)
        .min(45_000);
    if wait_ms == 0 {
        let mut pending = status;
        pending["localSyncPending"] = json!(true);
        return Ok(Some(pending));
    }
    let Some((logins, revision)) = &connector.scope.epoch else {
        return Ok(Some(status));
    };
    // A local login may have committed while the provider was rejecting the
    // previous credential. Wait outside the broker queue, then check once.
    tokio::time::timeout(
        Duration::from_millis(wait_ms),
        logins.wait_for_chat_sync(*revision, connector.id, root, slug, || async {
            Ok(outbox::device_login(connector.id, slug)
                .await?
                .login_pending)
        }),
    )
    .await
    .map_err(|_| AuthError("plugin_auth_source_busy"))??;
    connector.scope.ensure_current()?;
    let Some((current, confirmed)) = lookup().await? else {
        return Err(AuthError("plugin_auth_package_sync_required"));
    };
    connector.scope.ensure_current()?;
    if current.id != connector.id {
        return Err(AuthError("plugin_auth_package_sync_required"));
    }
    Ok(Some(confirmed))
}

async fn exchange_once<'a>(
    root: &'a Path,
    slug: &'a str,
    action: &str,
    target: &Value,
) -> Result<Option<(ResolvedConnector<'a>, Value)>, AuthError> {
    bounded(async {
        let Some(connector) = resolve(root, slug, action == "logout", true).await? else {
            return Ok(None);
        };
        if action == "logout" {
            background::cancel(root, slug);
        }
        let mut status = connector.exchange(action, target, None).await?;
        if action == "status"
            && (super::broker::authorization_epoch()
                .is_some_and(|(logins, _)| logins.registering(connector.id, slug))
                || target["purpose"] == "managed_recovery"
                    && outbox::device_login(connector.id, slug)
                        .await
                        .is_ok_and(|device| device.login_pending))
        {
            status["localSyncPending"] = json!(true);
        }
        connector.scope.ensure_current()?;
        if action == "status"
            && target["purpose"] == "managed_recovery"
            && target["accountId"].is_null()
            && target["connectionId"].is_null()
            && target["sdkRejection"].is_null()
            && status["localSyncPending"] != true
            && status["probeOutcome"] == "confirmed"
        {
            if let Some((logins, revision)) = &connector.scope.epoch {
                logins.observe_connection(
                    *revision,
                    (connector.id, slug.to_owned()),
                    status["reasonCode"] == "plugin_auth_disconnected",
                );
            }
        }
        Ok(Some((connector, status)))
    })
    .await
}

async fn bounded<T>(
    operation: impl std::future::Future<Output = Result<T, AuthError>>,
) -> Result<T, AuthError> {
    tokio::time::timeout(Duration::from_secs(20), operation)
        .await
        .map_err(|_| AuthError("plugin_auth_backend_unavailable"))?
}

pub(crate) async fn register(
    root: &Path,
    slug: &str,
    target: &Value,
    proof: Option<&AuthorizedAttempt>,
    timeout: Duration,
) -> Result<Value, AuthError> {
    let deadline = tokio::time::Instant::now() + timeout;
    tokio::time::timeout_at(deadline, async {
        // The installation can change while the browser is open. Revalidate once at
        // handoff, then pin login, the registration receipt and status to that ID.
        let connector = bounded(async {
            let connector = resolve(root, slug, false, true)
                .await?
                .ok_or(AuthError("plugin_auth_package_sync_required"))?;
            let _hold = background::Delivery::hold(root, slug);
            let revision = outbox::revision(&connector.scope, connector.id, slug, true).await?;
            if proof.is_none() {
                authorization::mark_login(connector.id, slug, connector.scope.clone(), None)
                    .await?;
            }
            connector.exchange("login", target, proof).await?;
            outbox::clear(&connector.scope, revision).await?;
            Ok(connector)
        })
        .await?;
        connector
            .scope
            .wait_for_registration(connector.id, slug, deadline)
            .await?;
        bounded(connector.exchange("status", target, None)).await
    })
    .await
    .map_err(|_| AuthError("plugin_auth_timeout"))?
}

pub(crate) async fn revoke(
    root: &Path,
    slug: &str,
    scope: AuthorizationScope,
) -> Result<Option<(Value, bool)>, AuthError> {
    let revoked = bounded(async {
        let Some(connector) = resolve(root, slug, true, true).await? else {
            return Ok(None);
        };
        scope.ensure_current()?;
        let hold = background::Delivery::hold(root, slug);
        let revision = outbox::revision(&connector.scope, connector.id, slug, false).await?;
        let cleanup = authorization::prepare_disconnect(connector.id, slug, scope).await?;
        let response = connector.exchange("logout", &Value::Null, None).await?;
        Ok(Some((response, cleanup, connector.scope, revision, hold)))
    })
    .await?;
    let Some((response, cleanup, scope, revision, _hold)) = revoked else {
        return Ok(None);
    };
    // Keep the generation fenced until its binding has been retired.
    let unchanged = authorization::disconnect(cleanup).await?;
    if unchanged {
        outbox::clear(&scope, revision).await?;
    }
    Ok(Some((response, unchanged)))
}

struct ResolvedConnector<'a> {
    id: u64,
    root: &'a Path,
    slug: &'a str,
    scope: AuthorizationScope,
}

async fn resolve<'a>(
    root: &'a Path,
    slug: &'a str,
    revoking: bool,
    require_local_auth: bool,
) -> Result<Option<ResolvedConnector<'a>>, AuthError> {
    let scope = AuthorizationScope::capture();
    let account = scope.account.clone();
    let owned_root = root.to_owned();
    let owned_slug = slug.to_owned();
    let selected = authorization::blocking_target(root.to_owned(), move || {
        let shared = crate::services::workbench::workbench_root()
            .map_err(|_| AuthError("plugin_auth_invalid_package"))?
            .join("shared/plugins");
        installed_id_at_in_scope(
            &crate::local::capabilities::default_manifest_path(),
            &shared,
            &crate::agents::wework_codex_home().join("plugins"),
            &owned_root,
            &owned_slug,
            revoking,
            require_local_auth,
            account.as_ref(),
        )
    })
    .await?;
    scope.ensure_current()?;
    Ok(selected.map(|id| ResolvedConnector {
        id,
        root,
        slug,
        scope,
    }))
}

impl ResolvedConnector<'_> {
    async fn payload(
        &self,
        action: &str,
        target: &Value,
        proof: Option<&AuthorizedAttempt>,
    ) -> Result<Value, AuthError> {
        let (id, slug) = (self.id, self.slug);
        self.scope.ensure_current()?;
        // Registration may have activated a different account since the login request.
        let owned_slug = slug.to_owned();
        // Never combine the command's account with the default account's connection.
        let binding = if target["accountId"].is_null() && target["connectionId"].is_null() {
            authorization::blocking(move || authorization::binding(id, &owned_slug)).await?
        } else {
            None
        };
        self.scope.ensure_current()?;
        let mut payload = json!({"installed_plugin_id":id,"connector_slug":slug,"action":action});
        for (public, wire) in [
            ("accountId", "account_id"),
            ("connectionId", "connection_id"),
        ] {
            let value = target[public]
                .as_str()
                .or_else(|| binding.as_ref().and_then(|binding| binding[wire].as_str()));
            if let Some(value) = value.filter(|value| !value.is_empty() && value.len() <= 256) {
                payload[wire] = json!(value);
            }
        }
        if let Some(proof) = proof {
            proof.ensure_target(id, slug)?;
            payload["account_id"] = json!(proof.account_id());
            payload["authorization_attempt_id"] = json!(proof.attempt_id());
        }
        Ok(payload)
    }

    async fn exchange(
        &self,
        action: &str,
        target: &Value,
        proof: Option<&AuthorizedAttempt>,
    ) -> Result<Value, AuthError> {
        let response = if action == "status" && target.get("sdkRejection").is_some() {
            let rejection = super::broker::chat::resolve(self.id, self.slug, target)?;
            // A chat probe must not switch the device's saved account.
            let mut response = self.send(rejection.query(), None, false).await?;
            rejection.apply(&mut response)?;
            response
        } else {
            let payload = self.payload(action, target, proof).await?;
            self.send(payload, None, true).await?
        };
        project_managed_response(&response, action)
    }

    async fn send(
        &self,
        payload: Value,
        ticket: Option<watch::Receiver<()>>,
        remember_status: bool,
    ) -> Result<Value, AuthError> {
        self.scope.ensure_current()?;
        let sender = super::broker::lifecycle_sender()?;
        let (reply, result) = oneshot::channel();
        sender
            .try_send(Request {
                projection: (remember_status && payload["action"] == "status").then(|| {
                    StatusProjection {
                        scope: self.scope.clone(),
                        root: self.root.to_owned(),
                        slug: self.slug.to_owned(),
                        unbound_query: payload["account_id"].is_null()
                            && payload["connection_id"].is_null(),
                    }
                }),
                payload,
                account_scope: self.scope.account.clone(),
                ticket,
                reply,
            })
            .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
        let response = result
            .await
            .map_err(|_| AuthError("plugin_auth_backend_unavailable"))??;
        self.scope.ensure_current()?;
        Ok(response)
    }
}

fn project_managed_response(response: &Value, action: &str) -> Result<Value, AuthError> {
    match response["status"].as_str() {
        Some(
            "ok" | "need_login" | "refresh_required" | "refreshing" | "recovering"
            | "waiting_source" | "error",
        ) => {
            let mut projected = json!({"status":response["status"]});
            for field in ["managedState", "probeOutcome", "reasonCode", "actionScope"] {
                if let Some(value) = response.get(field) {
                    projected[field] = value.clone();
                }
            }
            for (wire, public) in [
                ("account_id", "accountId"),
                ("connection_id", "connectionId"),
                ("credential_expires_at", "credentialExpiresAt"),
            ] {
                if let Some(value) = response.get(wire) {
                    projected[public] = value.clone();
                }
            }
            Ok(projected)
        }
        None if action == "status" && response["status"].is_null() => {
            let mut result = json!({
                "status":"need_login", "managedState":"needs_auth",
                "probeOutcome":"reauth_required", "actionScope":"managed"
            });
            if let Some(account) = response["account_id"].as_str() {
                result["accountId"] = json!(account);
            }
            Ok(result)
        }
        _ => Err(AuthError("plugin_auth_invalid_response")),
    }
}

#[derive(Default)]
pub(crate) struct DeviceStatus<'a> {
    pub login_pending: bool,
    pub disconnected: bool,
    pub needs_reconnect: bool,
    transferred: Option<ResolvedConnector<'a>>,
}

impl DeviceStatus<'_> {
    // A completed transfer can leave only the managed binding. This is a
    // display and logout target, never proof for credential access.
    pub async fn transferred_account(&self) -> Result<Option<Value>, AuthError> {
        let Some(connector) = &self.transferred else {
            return Ok(None);
        };
        let binding = connector.payload("status", &Value::Null, None).await?;
        if binding["connection_id"].is_null() {
            return Ok(None);
        }
        let current = outbox::device_login(connector.id, connector.slug).await?;
        connector.scope.ensure_current()?;
        if current.revoking || current.login_pending {
            return Ok(None);
        }
        Ok(Some(json!({
            "status":"ok", "actionScope":"managed", "localAvailable":false,
            "accountId":binding["account_id"], "connectionId":binding["connection_id"]
        })))
    }
}

pub(crate) async fn device_state<'a>(
    root: &'a Path,
    slug: &'a str,
) -> Result<DeviceStatus<'a>, AuthError> {
    if AuthorizationScope::capture().account.is_none() {
        return Ok(Default::default());
    }
    let Some(connector) = resolve(root, slug, true, true).await? else {
        return Ok(Default::default());
    };
    let state = outbox::device_login(connector.id, slug).await?;
    connector.scope.ensure_current()?;
    Ok(DeviceStatus {
        login_pending: state.login_pending,
        disconnected: state.login == Some(false),
        needs_reconnect: !state.login_pending
            && connector
                .scope
                .epoch
                .as_ref()
                .is_some_and(|(logins, _)| logins.needs_reconnect(connector.id, slug)),
        transferred: (!state.login_pending && !state.revoking).then_some(connector),
    })
}

/// Resolve a managed installation ID for any connector with `accountAuth`,
/// without requiring `localAuth`.
pub(crate) async fn installed_plugin_id_for_connector(
    root: &Path,
    slug: &str,
) -> Result<Option<u64>, AuthError> {
    Ok(bounded(resolve(root, slug, false, false))
        .await?
        .map(|connector| connector.id))
}

#[cfg(test)]
fn installed_id_at(
    path: &Path,
    shared_plugins: &Path,
    codex_plugins: &Path,
    root: &Path,
    slug: &str,
    revoking: bool,
) -> Result<Option<u64>, AuthError> {
    installed_id_at_in_scope(
        path,
        shared_plugins,
        codex_plugins,
        root,
        slug,
        revoking,
        true,
        super::broker::account_scope().as_ref(),
    )
}

#[allow(clippy::too_many_arguments)]
fn installed_id_at_in_scope(
    path: &Path,
    shared_plugins: &Path,
    codex_plugins: &Path,
    root: &Path,
    slug: &str,
    revoking: bool,
    require_local_auth: bool,
    scope: Option<&Value>,
) -> Result<Option<u64>, AuthError> {
    let root = root
        .canonicalize()
        .map_err(|_| AuthError("plugin_auth_invalid_package"))?;
    let plugin: Value = read_json(&root.join(".codex-plugin/plugin.json"))?;
    if !plugin["connectors"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["slug"] == slug
                && item["accountAuth"].is_object()
                && (!require_local_auth || item["localAuth"].is_object())
        })
    }) {
        return Ok(None);
    }
    let capabilities = path
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    if !path
        .try_exists()
        .map_err(|_| AuthError("plugin_auth_invalid_package"))?
    {
        return Ok(None);
    }
    let snapshot = crate::local::capabilities::ManagedCapabilityManifest::new(path)
        .load_installed_snapshot()
        .map_err(|_| AuthError("plugin_auth_invalid_package"))?;
    if !snapshot.manifest()["plugins"].is_object() {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    let mut matched = None;
    for entry in snapshot.plugin_candidates(&root, codex_plugins, plugin["name"].as_str()) {
        // An author source remains local when this account does not own its link.
        if entry["materialization"] == "author_source"
            && super::author_source::require_scope(entry, scope).is_err()
        {
            continue;
        }
        let package_matches =
            crate::local::plugin_catalog::managed_plugin_root(capabilities, shared_plugins, entry)
                .ok()
                .as_ref()
                == Some(&root);
        let runtime_matches =
            !package_matches && registered_runtime(entry, codex_plugins).as_ref() == Some(&root);
        let author_matches = !package_matches
            && author_source_matches(
                path,
                shared_plugins,
                codex_plugins,
                entry,
                &root,
                &plugin,
                slug,
            )?;
        if !package_matches && !runtime_matches && !author_matches {
            continue;
        }
        if author_matches && entry["enabled"] != true {
            continue;
        }
        if entry["managed"] != true {
            return Ok(None);
        }
        if (!revoking && entry["enabled"] != true) || matched.is_some() {
            return Err(AuthError("plugin_auth_invalid_package"));
        }
        matched = Some(
            entry["installed_plugin_id"]
                .as_u64()
                .filter(|id| *id > 0)
                .ok_or(AuthError("plugin_auth_invalid_package"))?,
        );
    }
    if let Some(id) = matched {
        snapshot
            .installed_plugin(id)
            .map_err(|_| AuthError("plugin_auth_invalid_package"))?
            .ok_or(AuthError("plugin_auth_invalid_package"))?;
    }
    Ok(matched)
}

fn author_source_matches(
    manifest: &Path,
    shared_plugins: &Path,
    codex_plugins: &Path,
    entry: &Value,
    root: &Path,
    plugin: &Value,
    slug: &str,
) -> Result<bool, AuthError> {
    if entry["materialization"] != "author_source"
        || !entry["name"]
            .as_str()
            .zip(plugin["name"].as_str())
            .is_some_and(|(slug, name)| {
                crate::local::capabilities::personal_manifest_name_matches_slug(name, slug)
            })
    {
        return Ok(false);
    }
    let codex_home = codex_plugins
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    let Some(source) =
        crate::local::capabilities::read_personal_author_source(manifest, codex_home, entry)
            .map_err(|_| AuthError("plugin_auth_invalid_package"))?
    else {
        return Ok(false);
    };
    let owns_root = ["source_path", "runtime_path"].into_iter().any(|field| {
        source[field]
            .as_str()
            .and_then(|path| Path::new(path).canonicalize().ok())
            .as_deref()
            == Some(root)
    });
    if source["installed"] != true || !owns_root {
        return Ok(false);
    }
    // A disabled account link cannot publish credentials; ownership still permits local auth.
    if entry["enabled"] != true {
        return Ok(true);
    }
    let capabilities = manifest
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    let trusted =
        crate::local::plugin_catalog::managed_plugin_root(capabilities, shared_plugins, entry)
            .map_err(|_| AuthError("plugin_auth_package_sync_required"))?;
    if super::author_source::definition(root, slug)?
        != super::author_source::definition(&trusted, slug)?
    {
        return Err(AuthError("plugin_auth_definition_mismatch"));
    }
    Ok(true)
}

fn registered_runtime(entry: &Value, codex_plugins: &Path) -> Option<std::path::PathBuf> {
    if codex_plugins.file_name()? != "plugins" {
        return None;
    }
    crate::local::plugin_catalog::registered_codex_cache(
        codex_plugins.parent()?,
        entry["marketplace"].as_str()?,
        entry["name"].as_str()?,
        entry,
    )
}

fn read_json(path: &Path) -> Result<Value, AuthError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| AuthError("plugin_auth_invalid_package"))?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    serde_json::from_slice(&fs::read(path).map_err(|_| AuthError("plugin_auth_invalid_package"))?)
        .map_err(|_| AuthError("plugin_auth_invalid_package"))
}

#[cfg(test)]
mod tests;
