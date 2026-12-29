//! Owner-scoped, durable handoff from a completed local login to the broker.
use super::{outbox::Intent, *};
use crate::plugin_account_auth::{automation, broker};

pub(crate) fn login_pending(root: &Path, slug: &str) -> bool {
    broker::authorization_epoch()
        .is_some_and(|(logins, _)| logins.local_pending(&(root.to_owned(), slug.to_owned())))
}

pub(super) fn cancel(root: &Path, slug: &str) {
    if let Some((logins, _)) = broker::authorization_epoch() {
        logins.finish_local(&(root.to_owned(), slug.to_owned()), None);
        logins.sync_ready.notify_one();
    }
}

pub(crate) struct PreparedLogin {
    scope: AuthorizationScope,
    probe: Option<automation::LocalProbe>,
}

// Reserve before running plugin code so logout can fence a late success.
// A missing broker only disables delivery, never the local login.
pub(crate) fn prepare_login(root: &Path, slug: &str, reuse: bool) -> PreparedLogin {
    let scope = AuthorizationScope::capture();
    let probe = scope.epoch.as_ref().and_then(|(logins, revision)| {
        logins.probe_local(*revision, (root.to_owned(), slug.to_owned()), reuse)
    });
    PreparedLogin { scope, probe }
}

pub(super) struct Delivery {
    scope: AuthorizationScope,
    key: (PathBuf, String),
    ticket: watch::Receiver<()>,
    foreground: bool,
}

impl Drop for Delivery {
    fn drop(&mut self) {
        if let Some((logins, _)) = &self.scope.epoch {
            logins.finish_local(&self.key, Some(&self.ticket));
            if self.foreground {
                logins.sync_ready.notify_one();
            }
        }
    }
}

impl PreparedLogin {
    fn reserve(self, logout: bool) -> Option<Delivery> {
        let probe = self.probe?;
        let (logins, revision) = self.scope.epoch.as_ref()?;
        self.scope.ensure_current().ok()?;
        self.scope.account.as_ref()?;
        let ticket = logins.begin_local(*revision, &probe, logout)?;
        Some(Delivery {
            scope: self.scope,
            key: probe.key.clone(),
            foreground: true,
            ticket,
        })
    }
}

// Acknowledge only the local transaction. No transport call runs on the UI request.
pub(crate) async fn queue_login(
    login: PreparedLogin,
    reuse: Option<authorization::Profile>,
) -> Result<(), AuthError> {
    let Some(delivery) = login.reserve(false) else {
        return Ok(());
    };
    // A probe that lost its reservation cannot invalidate an earlier logout.
    let _profile = match reuse {
        Some(profile) => Some(
            profile
                .confirm_reuse(delivery.scope.clone(), delivery.ticket.clone())
                .await?,
        ),
        None => None,
    };
    let result = stage_login(&delivery).await;
    tokio::spawn(async move {
        let mut staged = result;
        let mut failures = 0u32;
        while let Err(error) = staged {
            log_failure(error);
            if !retryable(error) {
                return;
            }
            failures = failures.saturating_add(1);
            let mut ticket = delivery.ticket.clone();
            tokio::select! {
                _ = ticket.changed()=>return,
                _ = tokio::time::sleep(automation::retry_delay(failures)) => {},
            }
            staged = stage_login(&delivery).await;
        }
    });
    result
}

async fn stage_login(delivery: &Delivery) -> Result<(), AuthError> {
    let (root, slug) = &delivery.key;
    let Some(connector) = resolve(root, slug, false, true).await? else {
        // Never replay a local-only login into a future managed installation.
        return Ok(());
    };
    delivery.scope.ensure_current()?;
    let target = if outbox::device_login(connector.id, slug).await?.revoking {
        Value::Null
    } else {
        connector.payload("login", &Value::Null, None).await?
    };
    let intent = Intent::new(&connector, false, target);
    intent
        .save(&delivery.scope, delivery.ticket.clone(), None)
        .await?;
    Ok(())
}

pub(crate) async fn queue_logout(
    root: &Path,
    slug: &str,
    scope: AuthorizationScope,
    profile: &authorization::Profile,
) -> Result<Option<String>, AuthError> {
    let Some(connector) = resolve(root, slug, true, true).await? else {
        return Ok(None);
    };
    scope.ensure_current()?;
    cancel(root, slug);
    let delivery = prepare_login(root, slug, false)
        .reserve(true)
        .ok_or(AuthError("plugin_auth_owner_unavailable"))?;
    let intent = Intent::new(&connector, true, Value::Null);
    intent
        .save(
            &scope,
            delivery.ticket.clone(),
            Some(profile.generation.clone()),
        )
        .await?;
    if let (Some(home), Some(account)) = (&scope.home, &scope.account) {
        admission::invalidate(&authorization::directory(home, account), connector.id, slug);
    }
    if let Some((logins, revision)) = &scope.epoch {
        logins.disconnect(*revision, (connector.id, slug.to_owned()));
    }
    // Escrow and isolated attempts must survive until the server accepts revocation.
    Ok(Some(intent.revision))
}

impl Delivery {
    pub(super) fn hold(root: &Path, slug: &str) -> Option<Self> {
        prepare_login(root, slug, false).reserve(false)
    }

    fn resume(scope: &AuthorizationScope, intent: &Intent) -> Option<Self> {
        let key = (intent.root.clone(), intent.slug.clone());
        let (logins, revision) = scope.epoch.as_ref()?;
        let ticket = logins.resume_local(*revision, &key, intent.logout)?;
        Some(Self {
            key,
            scope: scope.clone(),
            foreground: false,
            ticket,
        })
    }

    async fn run(mut self, intent: Intent, wave: i64) -> Result<(), AuthError> {
        let ticket = self.ticket.clone();
        let attempt = deliver(&intent, &self.scope, &ticket);
        let outcome = tokio::select! {
            biased;
            _ = self.ticket.changed() => return Ok(()),
            result = tokio::time::timeout(Duration::from_secs(35), attempt) =>
                result.unwrap_or(Err(AuthError("plugin_auth_timeout"))),
        };
        if let Err(error) = outcome {
            if intent.logout {
                log_failure(error);
            } else {
                crate::logging::log_executor_event(
                    "plugin auth background login failed",
                    &[("code", error.0.to_owned())],
                );
            }
            if error == AuthError("plugin_auth_transfer_pending") {
                broker::request_reconcile(Some(intent.id));
            }
            if retryable(error) {
                let delay = automation::retry_delay(intent.failures.saturating_add(1));
                return intent.reschedule(&self.scope, wave, delay).await;
            }
        }
        intent.finish(&self.scope).await
    }
}

async fn deliver(
    intent: &Intent,
    scope: &AuthorizationScope,
    ticket: &watch::Receiver<()>,
) -> Result<(), AuthError> {
    scope.ensure_current()?;
    if !intent.current(scope).await? {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    if intent.logout || intent.revoke_first {
        // The recorded installation still needs revocation if the package moved or was removed.
        let connector = ResolvedConnector {
            id: intent.id,
            root: &intent.root,
            slug: &intent.slug,
            scope: scope.clone(),
        };
        let cleanup =
            authorization::prepare_disconnect(intent.id, &intent.slug, scope.clone()).await?;
        let payload =
            json!({"installed_plugin_id":intent.id,"connector_slug":intent.slug,"action":"logout"});
        send(&connector, payload, ticket).await?;
        if !intent.current(scope).await? || !authorization::disconnect(cleanup).await? {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        if intent.logout {
            return Ok(());
        }
        intent.revoked(scope).await?;
    }
    let Some(connector) = resolve(&intent.root, &intent.slug, false, true).await? else {
        return Err(AuthError("plugin_auth_package_sync_required"));
    };
    scope.ensure_current()?;
    if connector.id != intent.id {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    let mut target =
        json!({"installed_plugin_id":intent.id, "connector_slug":intent.slug,"action":"login"});
    for field in ["account_id", "connection_id"] {
        if let Some(value) = intent.target[field].as_str() {
            target[field] = json!(value);
        }
    }
    let target = login_payload(&connector, target).await?;
    intent.pin(scope, &target).await?;
    authorization::mark_login(intent.id, &intent.slug, scope.clone(), Some(ticket.clone())).await?;
    send(&connector, target, ticket).await
}

async fn send(
    connector: &ResolvedConnector<'_>,
    target: Value,
    ticket: &watch::Receiver<()>,
) -> Result<(), AuthError> {
    let response = connector.send(target, Some(ticket.clone()), false).await?;
    if response["status"] != "ok" {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    Ok(())
}

async fn login_payload(
    connector: &ResolvedConnector<'_>,
    mut payload: Value,
) -> Result<Value, AuthError> {
    if payload["account_id"].is_string()
        || payload["connection_id"].is_string()
        || broker::authorization_epoch()
            .is_some_and(|(logins, _)| logins.take_unbound(connector.id, connector.slug))
    {
        return Ok(payload);
    }
    payload["action"] = json!("status");
    let status = connector.send(payload.clone(), None, true).await?;
    if status["reasonCode"] == "plugin_auth_account_selection_required" {
        return Err(AuthError("plugin_auth_account_selection_required"));
    }
    project_managed_response(&status, "status")?;
    payload["action"] = json!("login");
    for wire in ["account_id", "connection_id"] {
        if let Some(id) = status[wire].as_str() {
            payload[wire] = json!(id);
        }
    }
    Ok(payload)
}

// Scope changes drop the entire set of active requests before opening the next owner's queue.
pub(in crate::plugin_account_auth) async fn resume(
    logins: Arc<automation::PendingLogins>,
    available: impl Fn() -> bool,
) {
    let mut owner = logins.subscribe_owner();
    loop {
        let revision = *owner.borrow_and_update();
        let scope = AuthorizationScope::capture();
        let current = scope
            .epoch
            .as_ref()
            .is_some_and(|(active, epoch)| Arc::ptr_eq(active, &logins) && *epoch == revision);
        // A cached profile can stage local work before either transport is ready.
        // Wait for registration or native authorization before consuming a retry.
        if !current || scope.account.is_none() {
            tokio::select! {
                _ = owner.changed() => continue,
                _ = logins.sync_ready.notified() => continue,
                _ = tokio::time::sleep(Duration::from_secs(30)) => continue,
            }
        }
        let remote = async {
            while !available() {
                tokio::select! {
                    _ = logins.sync_ready.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(30)) => {},
                }
            }
            run_owner(&scope, &logins).await
        };
        tokio::select! {
            _ = owner.changed() => continue,
            result = remote => if let Err(error) = result { log_failure(error); },
            result = outbox::cleanup::run(&scope, &logins) => if let Err(error) = result { log_failure(error); },
        }
        tokio::select! {
            _ = owner.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(30)) => {},
        }
    }
}

async fn run_owner(
    scope: &AuthorizationScope,
    logins: &Arc<automation::PendingLogins>,
) -> Result<(), AuthError> {
    use futures_util::{stream::FuturesUnordered, StreamExt};
    const CONCURRENCY: usize = 4;
    let mut jobs = FuturesUnordered::new();
    let mut retry = logins.retry_local.subscribe();
    let mut wave = outbox::now_ms();
    loop {
        let mut wait = None;
        if let Some(excluded) = (jobs.len() < CONCURRENCY)
            .then(|| logins.replay_exclusions())
            .flatten()
        {
            if let Some(intent) = outbox::next(scope, excluded).await? {
                let delay = intent.due.saturating_sub(outbox::now_ms());
                if intent.wave >= wave && delay > 0 {
                    wait = Some(Duration::from_millis((delay as u64).min(300_000)));
                } else if let Some(delivery) = Delivery::resume(scope, &intent) {
                    scope.ensure_current()?;
                    jobs.push(delivery.run(intent, wave));
                    continue;
                } else {
                    // A foreground reservation won after selection. Re-select without
                    // changing the durable retry count or delaying unrelated connectors.
                    continue;
                }
            }
        }
        tokio::select! {
            Some(result) = jobs.next(), if !jobs.is_empty() => result?,
            _ = retry.changed() => wave = outbox::now_ms().max(wave+1),
            _ = logins.sync_ready.notified() => {},
            _ = tokio::time::sleep(wait.unwrap_or_default()), if wait.is_some()=>{},
        }
    }
}

fn retryable(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_backend_unavailable"
            | "plugin_auth_broker_unavailable"
            | "plugin_auth_timeout"
            | "plugin_auth_busy_retry_later"
            | "plugin_auth_background_deferred"
            | "plugin_auth_package_sync_required"
            | "plugin_auth_exchange_failed"
            | "plugin_auth_transfer_pending"
            | "plugin_auth_source_busy"
            | "plugin_auth_source_unavailable"
            | "plugin_auth_device_not_registered"
            | "plugin_auth_owner_unavailable"
            | "plugin_auth_stale_device_socket"
            | "plugin_write_busy"
            | "plugin_write_unavailable"
            | "plugin_write_conflict"
    )
}

fn log_failure(error: AuthError) {
    crate::logging::log_executor_event(
        "plugin auth background synchronization failed",
        &[("code", error.0.to_owned())],
    );
}
