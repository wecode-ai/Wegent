//! Owner-scoped, in-memory handoff from a completed local login to the broker.
use super::*;
use crate::plugin_account_auth::{automation, broker};

pub(crate) fn login_pending(root: &Path, slug: &str) -> bool {
    broker::authorization_epoch()
        .is_some_and(|(logins, _)| logins.local_pending(&(root.to_owned(), slug.to_owned())))
}

pub(super) fn cancel(root: &Path, slug: &str) {
    if let Some((logins, _)) = broker::authorization_epoch() {
        logins.finish_local(&(root.to_owned(), slug.to_owned()), None);
    }
}

pub(crate) fn prepare_reuse(
    root: &Path,
    slug: &str,
    scope: AuthorizationScope,
) -> Option<impl FnOnce()> {
    let (logins, revision) = broker::authorization_epoch()?;
    scope.ensure_current().ok()?;
    let key = (root.to_owned(), slug.to_owned());
    let probe = logins.probe_local(revision, key.clone())?;
    Some(move || enqueue(key, scope, Some(&probe)))
}

pub(crate) fn queue_login(root: &Path, slug: &str, scope: AuthorizationScope) {
    enqueue((root.to_owned(), slug.to_owned()), scope, None);
}

fn enqueue(
    key: (PathBuf, String),
    scope: AuthorizationScope,
    probe: Option<&automation::LocalProbe>,
) {
    let Ok(sender) = broker::lifecycle_sender() else {
        return;
    };
    let Some((logins, revision)) = broker::authorization_epoch() else {
        return;
    };
    if scope.ensure_current().is_err() || scope.account.is_none() {
        return;
    }
    let Some(mut ticket) = logins.begin_local(revision, key.clone(), probe) else {
        if probe.is_none() {
            log_failure(AuthError("plugin_auth_broker_unavailable"));
        }
        return;
    };
    let mut retry = logins.retry_local.subscribe();
    tokio::spawn(async move {
        let mut installation = None;
        let mut login = None;
        let mut failures = 0_u32;
        loop {
            retry.borrow_and_update();
            let current = ticket.clone();
            let attempt = deliver(
                &key.0,
                &key.1,
                &scope,
                &current,
                &mut installation,
                &mut login,
            );
            let result = tokio::time::timeout(Duration::from_secs(15), attempt);
            let outcome = tokio::select! {
                biased;
                _ = sender.closed() => break,
                _ = ticket.changed() => break,
                result = result => result.unwrap_or(Err(AuthError("plugin_auth_timeout"))),
            };
            let Err(error) = outcome else { break };
            log_failure(error);
            if !retryable(error) {
                break;
            }
            failures = failures.saturating_add(1);
            tokio::select! {
                _ = ticket.changed() => break,
                _ = sender.closed() => break,
                _ = retry.changed() => {},
                _ = tokio::time::sleep(automation::retry_delay(failures)) => {},
            }
        }
        logins.finish_local(&key, Some(&ticket));
    });
}

async fn deliver(
    root: &Path,
    slug: &str,
    scope: &AuthorizationScope,
    ticket: &watch::Receiver<()>,
    installation: &mut Option<u64>,
    login: &mut Option<Value>,
) -> Result<(), AuthError> {
    scope.ensure_current()?;
    let Some(connector) = resolve(root, slug, false, true).await? else {
        // There is no managed installation for this owner. Do not replay a
        // local-only login into a future installation.
        return Ok(());
    };
    scope.ensure_current()?;
    if *installation.get_or_insert(connector.id) != connector.id {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    let payload = match login {
        Some(payload) => payload,
        None => {
            let payload = login_payload(&connector).await?;
            authorization::mark_login(connector.id, slug, scope.clone(), Some(ticket.clone()))
                .await?;
            login.insert(payload)
        }
    };
    // Retry the original public target, never a different account discovered later.
    scope.ensure_current()?;
    let response = connector
        .send(payload.clone(), Some(ticket.clone()))
        .await?;
    if response["status"] != "ok" {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    Ok(())
}

async fn login_payload(connector: &ResolvedConnector<'_>) -> Result<Value, AuthError> {
    let mut payload = connector.payload("login", &Value::Null, None).await?;
    if payload["account_id"].is_string()
        || payload["connection_id"].is_string()
        || broker::authorization_epoch()
            .is_some_and(|(logins, _)| logins.take_unbound(connector.id, connector.slug))
    {
        return Ok(payload);
    }
    // The UI probe may still be outstanding when local login finishes.
    payload["action"] = json!("status");
    let status = connector.send(payload.clone(), None).await?;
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
        "plugin auth background login failed",
        &[("code", error.0.to_owned())],
    );
}
