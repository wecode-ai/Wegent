//! Native-only bridge for the existing local login UI. Never a model capability.

use super::{broker::ReconciliationRequest, AuthError, NativeAuthGateway};
#[cfg(test)]
use crate::local::backend::LocalBackendTransport;
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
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

pub(super) struct Request {
    payload: Value,
    account_scope: Option<Value>,
    reply: oneshot::Sender<Result<Value, AuthError>>,
}

pub(super) fn start<T: super::PluginAuthTransport>(
    transport: T,
    connected: Arc<AtomicBool>,
    mut cancelled: watch::Receiver<bool>,
    reconcile: mpsc::Sender<ReconciliationRequest>,
    pending_logins: Arc<super::automation::PendingLogins>,
) -> (mpsc::Sender<Request>, JoinHandle<()>) {
    let (sender, mut receiver) = mpsc::channel::<Request>(16);
    let task = tokio::spawn(async move {
        loop {
            let mut request = tokio::select! {
                _ = cancelled.changed() => break,
                request = receiver.recv() => match request { Some(value) => value, None => break },
            };
            if request.reply.is_closed() {
                continue;
            }
            if transport.account_scope() != request.account_scope {
                let _ = request
                    .reply
                    .send(Err(AuthError("plugin_auth_execution_cancelled")));
                continue;
            }
            let installed_id = request.payload["installed_plugin_id"].as_u64();
            let action = request.payload["action"].as_str();
            let scoped = if let Some(id) = installed_id {
                transport.for_plugin(id, true)
            } else {
                transport.clone()
            };
            // Native login publishes its targeted registration while holding the write reservation.
            let target = installed_id.filter(|_| action == Some("logout"));
            let login_target =
                installed_id.filter(|_| action == Some("login") && !scoped.uses_native_http());
            let login_slug = request.payload["connector_slug"]
                .as_str()
                .map(str::to_owned);
            let result = if transport.account_scope() != request.account_scope
                || scoped.account_scope() != request.account_scope
            {
                Err(AuthError("plugin_auth_execution_cancelled"))
            } else if !transport.available(connected.load(Ordering::Acquire)) {
                Err(AuthError("plugin_auth_backend_unavailable"))
            } else {
                let gateway = NativeAuthGateway::new(scoped);
                tokio::select! {
                    biased;
                    _ = cancelled.changed() => break,
                    _ = request.reply.closed() => continue,
                    result = gateway.call(
                        "plugin.auth.local_lifecycle", request.payload
                    ) => result,
                }
            };
            let result = if transport.account_scope() != request.account_scope {
                Err(AuthError("plugin_auth_execution_cancelled"))
            } else {
                result
            };
            if result.as_ref().is_ok_and(|result| result["status"] == "ok") {
                if let (Some(id), Some(slug)) = (login_target, login_slug) {
                    pending_logins.submit(id, slug);
                }
                if let Some(id) = target {
                    let _ = reconcile.try_send(ReconciliationRequest::Target(id));
                }
            }
            let _ = request.reply.send(result);
        }
    });
    (sender, task)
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
    exchange_inner(root, slug, action, target, None).await
}

/// Only a verified host-owned authorization attempt can attest a fresh OAuth login.
pub(crate) async fn exchange_authorized(
    root: &Path,
    slug: &str,
    target: &Value,
    proof: &super::authorization::AuthorizedAttempt,
) -> Result<Option<Value>, AuthError> {
    proof.ensure_current()?;
    exchange_inner(root, slug, "login", target, Some(proof)).await
}

async fn exchange_inner(
    root: &Path,
    slug: &str,
    action: &str,
    target: &Value,
    proof: Option<&super::authorization::AuthorizedAttempt>,
) -> Result<Option<Value>, AuthError> {
    let operation_scope = super::authorization::AuthorizationScope::capture();
    let account_scope = super::broker::account_scope();
    let runtime_home = super::broker::runtime_home();
    let current = || operation_scope.ensure_current();
    let shared_plugins = crate::services::workbench::workbench_root()
        .map_err(|_| AuthError("plugin_auth_invalid_package"))?
        .join("shared/plugins");
    let owned_root = root.to_owned();
    let owned_slug = slug.to_owned();
    let lookup_scope = account_scope.clone();
    let revoking = action == "logout";
    let selected = super::authorization::blocking_target(
        crate::local::capabilities::default_manifest_path(),
        move || {
            let id = installed_id_at_in_scope(
                &crate::local::capabilities::default_manifest_path(),
                &shared_plugins,
                &crate::agents::wework_codex_home().join("plugins"),
                &owned_root,
                &owned_slug,
                revoking,
                true,
                lookup_scope.as_ref(),
            )?;
            id.map(|id| Ok((id, super::authorization::binding(id, &owned_slug)?)))
                .transpose()
        },
    )
    .await?;
    current()?;
    let Some((id, binding)) = selected else {
        return Ok(None);
    };
    let sender = super::broker::lifecycle_sender()?;
    let (reply, result) = oneshot::channel();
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
    current()?;
    if let Some(proof) = proof {
        proof.ensure_current()?;
        payload["account_id"] = json!(proof.account_id());
        payload["authorization_attempt_id"] = json!(proof.attempt_id());
    }
    sender
        .try_send(Request {
            payload,
            account_scope: account_scope.clone(),
            reply,
        })
        .map_err(|_| AuthError("plugin_auth_broker_unavailable"))?;
    let response = tokio::time::timeout(Duration::from_secs(20), result)
        .await
        .map_err(|_| AuthError("plugin_auth_backend_unavailable"))?
        .map_err(|_| AuthError("plugin_auth_backend_unavailable"))??;
    current()?;
    let projected = project_managed_response(&response, action)?;
    if response["probeOutcome"] == "confirmed" && response["managedState"] != "disabled" {
        if let (Some(home), Some(scope)) = (&runtime_home, &account_scope) {
            let (home, scope, root, slug, response) = (
                home.clone(),
                scope.clone(),
                root.to_owned(),
                slug.to_owned(),
                response.clone(),
            );
            super::authorization::blocking(move || {
                super::authorization::remember(id, &slug, &root, &response, &home, &scope)
            })
            .await?;
            current()?;
        }
    }
    Ok(Some(projected))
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
        None if action == "status" && response["status"].is_null() => Ok(json!({
            "status":"need_login", "managedState":"needs_auth",
            "probeOutcome":"reauth_required", "actionScope":"managed"
        })),
        _ => Err(AuthError("plugin_auth_invalid_response")),
    }
}

/// Resolve a managed installation ID for any connector with `accountAuth`,
/// without requiring `localAuth`.
pub(crate) async fn installed_plugin_id_for_connector(
    root: &Path,
    slug: &str,
) -> Result<Option<u64>, AuthError> {
    installed_plugin_id_for_action_async(root, slug, false).await
}

pub(crate) async fn installed_plugin_id_for_logout(
    root: &Path,
    slug: &str,
) -> Result<Option<u64>, AuthError> {
    installed_plugin_id_for_action_async(root, slug, true).await
}

async fn installed_plugin_id_for_action_async(
    root: &Path,
    slug: &str,
    revoking: bool,
) -> Result<Option<u64>, AuthError> {
    let scope = super::authorization::AuthorizationScope::capture();
    let root = root.to_owned();
    let slug = slug.to_owned();
    let id = super::authorization::blocking_target(
        crate::local::capabilities::default_manifest_path(),
        move || installed_plugin_id_for_action(&root, &slug, revoking),
    )
    .await?;
    scope.ensure_current()?;
    Ok(id)
}

fn installed_plugin_id_for_action(
    root: &Path,
    slug: &str,
    revoking: bool,
) -> Result<Option<u64>, AuthError> {
    let shared_plugins = crate::services::workbench::workbench_root()
        .map_err(|_| AuthError("plugin_auth_invalid_package"))?
        .join("shared/plugins");
    installed_id_at_in_scope(
        &crate::local::capabilities::default_manifest_path(),
        &shared_plugins,
        &crate::agents::wework_codex_home().join("plugins"),
        root,
        slug,
        revoking,
        false,
        super::broker::account_scope().as_ref(),
    )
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
    let manifest = read_json(path)?;
    let entries = manifest["plugins"]
        .as_object()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    let mut matched = None;
    for entry in entries.values() {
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
        if entries
            .values()
            .filter(|entry| entry["installed_plugin_id"].as_u64() == Some(id))
            .count()
            != 1
        {
            return Err(AuthError("plugin_auth_invalid_package"));
        }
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
