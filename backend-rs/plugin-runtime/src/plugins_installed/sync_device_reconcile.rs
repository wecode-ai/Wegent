// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The `reconcile=true` branch of `POST /api/plugins/installed/sync-device`.
//!
//! Source: `app/api/endpoints/installed_plugins.py::reconcile_device_plugins`
//! -> `plugin_reconciliation.reconcile_device_plugins` ->
//! `plugin_device_installation_service.desired_plugins` /
//! `record_reconciliation_result`. The request-session reads and the dispatch
//! primitive stay in the parent module; this module owns the plugins-only
//! snapshot, the `scope="plugins"` acknowledgement requirements, and the
//! conditional persistence of an acknowledged snapshot.

use super::*;
use crate::device_identity::{DeviceBinding, resolve_plugin_runtime_binding_on};
use crate::plugins_installed::desired_capabilities::{BuildError, build_desired_plugins_on};
use crate::plugins_installed::online_route::{resolve_bound_online_route, supports_plugin_delta};
use crate::plugins_installed::plugin_sync_protocol::periodic;
use crate::plugins_installed::plugin_sync_protocol::{
    BoundPluginSnapshot, WRITE_BUDGET, load_versioned_plugins_payload, lock_plugin_sync_state,
    retry_plugin_receipt, retry_reconciliation_receipt, touch_desired_state,
};
use crate::plugins_installed::record_sync_result::SyncItem;
use crate::plugins_installed::write_coordination;

/// Outcome of the reconcile branch's request-session reads: the authenticated
/// user and the resolved runtime device, or the exact rejection.
enum ReconcileSession {
    Rejected(FastApiError),
    Resolved {
        user_id: i64,
        personal_key_id: Option<i64>,
        binding: Option<DeviceBinding>,
        request_id: String,
    },
}

/// Source `reconcile_device_plugins`: dispatch the plugins-only payload and
/// require the executor's `scope="plugins"` acknowledgement.
pub(in crate::plugins_installed) async fn reconcile_device_plugins(
    state: &PluginState,
    actor: &auth::SyncDeviceUser,
    device_id: Result<&str, FastApiError>,
    correlation_id: Option<&str>,
    periodic_report: Option<&periodic::Report>,
) -> Result<Value, FastApiError> {
    // `current_user` is the auth dependency's row, read on the same request
    // session the endpoint receives. A device key resolves through
    // `verify_api_key` (`api_keys` + its active owner); the JWT path reads the
    // active `users` row. The source's `get_plugin_db` cache hands both the
    // endpoint and this dependency the same READ COMMITTED session, so the auth
    // reads and the device resolution reads form one transaction on one
    // connection. `with_transaction_options` opens it with the source's NEXT
    // scope `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, which shares this
    // session's recorded Level; the read-only group is then closed by the
    // transaction's own end.
    let resolved = {
        // A read-only group still ends as the source's `db.close()` ROLLBACK,
        // not a commit. `with_transaction_options` commits an `Ok`, so capture
        // the outcome and return a sentinel error to roll this transaction back.
        let mut slot: Option<ReconcileSession> = None;
        let result = state
            .mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |transaction| {
                    let mut session = &mut *transaction;
                    let (user_id, personal_key_id) = match actor {
                        auth::SyncDeviceUser::DeviceKey { key: api_key, .. } => {
                            match auth::verify_personal_api_key_on(&mut session, api_key).await? {
                                Some((user, id)) => (user.id, Some(id)),
                                None => {
                                    slot = Some(ReconcileSession::Rejected(
                                        FastApiError::unauthorized(auth::INVALID_API_KEY_DETAIL),
                                    ));
                                    return Err(request_session_rollback());
                                }
                            }
                        }
                        auth::SyncDeviceUser::Session(identity) => {
                            match session_user(&mut session, identity).await? {
                                Ok(id) => (id, None),
                                Err(rejection) => {
                                    slot = Some(ReconcileSession::Rejected(rejection));
                                    return Err(request_session_rollback());
                                }
                            }
                        }
                    };
                    let normalized_device_id = match device_id {
                        Ok(id) if !id.is_empty() => id,
                        result => {
                            slot = Some(ReconcileSession::Rejected(result.err().unwrap_or_else(
                                || {
                                    FastApiError::detail(
                                        brz_http_server::StatusCode::BAD_REQUEST,
                                        "device_id is required",
                                    )
                                },
                            )));
                            return Err(request_session_rollback());
                        }
                    };
                    // `resolve_plugin_runtime_device_id` on the request session (`kinds` reads).
                    let binding = resolve_plugin_runtime_binding_on(
                        &mut session,
                        user_id,
                        normalized_device_id,
                    )
                    .await?;
                    slot = Some(ReconcileSession::Resolved {
                        user_id,
                        personal_key_id,
                        binding,
                        request_id: normalized_device_id.to_owned(),
                    });
                    Err(request_session_rollback())
                },
            )
            .await;
        match result {
            Err(MysqlError::InvalidQuery { reason }) if reason == ROLLBACK_REASON => {
                slot.expect("the request-session transaction recorded its outcome")
            }
            Err(error) => {
                tracing::error!(%error, "plugin reconcile session reads failed");
                return Err(FastApiError::unhandled());
            }
            Ok(()) => unreachable!("the request-session transaction always rolls back"),
        }
    };
    let (user_id, personal_key_id, binding, request_id) = match resolved {
        ReconcileSession::Rejected(rejection) => return Err(rejection),
        ReconcileSession::Resolved {
            user_id,
            personal_key_id,
            binding,
            request_id,
        } => (user_id, personal_key_id, binding, request_id),
    };
    let Some(binding) = binding else {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Device not found",
        ));
    };
    let device_id = binding.canonical_id().to_owned();
    // Reconcile builtin intent before any installation lease or payload snapshot.
    // Older Runtimes already call this entry on their ordinary periodic timer.
    let builtin = crate::plugins_installed::builtin_cloud::reconcile_state_bound(
        state,
        user_id,
        &binding,
        correlation_id.unwrap_or_default(),
    )
    .await;
    if let Err(error) = &builtin {
        tracing::warn!(user_id, %error, "automatic builtin reconciliation failed; continuing account plugin sync");
    }
    let legacy = periodic::Report::default();
    let (report, versioned) = match personal_key_id.filter(|_| actor.legacy_candidate()) {
        Some(key_id) => {
            let (supported, eligibility) =
                legacy_timer_binding(state, user_id, &binding, &request_id, key_id).await;
            match eligibility {
                Ok(()) => (Some(&legacy), Some(supported)),
                Err(reason) => {
                    tracing::info!(
                        source = source(),
                        hit = false,
                        reason,
                        "plugin_periodic_reconcile"
                    );
                    (None, Some(supported))
                }
            }
        }
        None => (periodic_report, None),
    };
    if let Some(report) = report
        && periodic::hit(
            &mut &state.mysql,
            user_id,
            &binding,
            report,
            builtin.as_ref().is_ok_and(|result| !result.deferred),
        )
        .await
    {
        return Ok(periodic::unchanged(&device_id));
    }
    let versioned = match versioned {
        Some(value) => value,
        None => supports_plugin_delta(state, user_id, &request_id).await,
    };
    // Repair catalog references before taking the ordered complete snapshot.
    if versioned {
        desired_plugins(state, user_id, &binding).await?;
    }
    let mut snapshot = load_plugins_payload(state, user_id, &binding, versioned).await?;
    for _attempt in 0..DESIRED_STATE_SYNC_ATTEMPTS {
        let result = sync_device_payload(
            state,
            user_id,
            &request_id,
            &snapshot.payload,
            None,
            SYNC_TIMEOUT_SECONDS,
            Some(&snapshot.binding),
        )
        .await?;
        let failed = result
            .plugin_failure
            .as_ref()
            .map(|failure| &result.plugins[failure.index]);
        if !result.success || !result.errors.is_empty() || failed.is_some() {
            let (error, reason) = reconciliation_failure(&result, failed);
            let failed_plugin_count = result
                .plugin_failure
                .as_ref()
                .map_or(0, |failure| failure.count);
            tracing::warn!(
                request_id_hash = %crate::plugins_installed::builtin_cloud::request_id_hash(correlation_id.unwrap_or_default()),
                device_record_id = binding.record_id(),
                source = source(),
                versioned,
                acknowledged = result.acknowledged || result.versioned_rejection,
                success = result.success,
                top_level_error_count = result.errors.len(),
                failed_plugin_count,
                package_failure = error.detail_reason(),
                installed_plugin_id = failed.and_then(|item| sync_device_writes::parse_int(&item.id)),
                retryable = failed.and_then(|item| item.retryable.as_bool()),
                reason,
                "plugin_reconcile_failed"
            );
            return Err(error);
        }
        if result.scope.as_str() != Some("plugins") {
            return Err(FastApiError::detail(
                brz_http_server::StatusCode::CONFLICT,
                "Update the desktop runtime to reconcile plugins",
            ));
        }
        let (latest, result) = record_reconciliation_result(
            state,
            user_id,
            &snapshot.binding,
            snapshot.payload,
            result,
        )
        .await?;
        if let Some(latest) = latest {
            snapshot = if versioned {
                load_plugins_payload(state, user_id, &binding, true).await?
            } else {
                BoundPluginSnapshot {
                    payload: latest,
                    binding: binding.clone(),
                }
            };
            continue;
        }
        let mut response = serde_json::Map::new();
        response.insert("reconciled".to_string(), Value::Bool(true));
        response.insert("deviceId".to_string(), Value::String(device_id.clone()));
        response.insert("pendingCount".to_string(), Value::from(0));
        response.insert("sync".to_string(), result.response("merge"));
        return Ok(Value::Object(response));
    }
    Err(FastApiError::detail(
        brz_http_server::StatusCode::CONFLICT,
        "Plugin installations changed during reconciliation; refresh again",
    ))
}

// Reuse the full path's protocol lookup on misses. Revalidate the owned row
// by primary key instead of resolving the submitted alias a second time.
async fn legacy_timer_binding(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
    requested: &str,
    key_id: i64,
) -> (bool, Result<(), &'static str>) {
    let Ok(OnlineRouteResolution::Ready(route)) =
        resolve_bound_online_route(state, user_id, binding).await
    else {
        return (false, Err("route_unavailable"));
    };
    let supported = supports_plugin_sync_v2(route.online.get("runtime_features"));
    (
        supported,
        validate_legacy_route(requested, key_id, &route, supported),
    )
}

pub(super) fn validate_legacy_route(
    requested: &str,
    key_id: i64,
    route: &OnlineRoute,
    supported: bool,
) -> Result<(), &'static str> {
    if requested != route.runtime_device_id || route.runtime_instance_id.is_none() {
        return Err("legacy_route_mismatch");
    }
    if route.online["personal_key_id"].as_i64() != Some(key_id) {
        return Err("legacy_key_mismatch");
    }
    if !supported {
        return Err("legacy_protocol");
    }
    Ok(())
}

/// `load_payload` of `reconcile_device_plugins`: the versioned loader bumps the
/// ordered snapshot generation; every other device takes the legacy desired
/// state.
pub(crate) async fn load_plugins_payload(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
    versioned: bool,
) -> Result<BoundPluginSnapshot, FastApiError> {
    if versioned {
        let tracker = std::sync::Arc::clone(&state.write_tracker);
        let state = state.clone();
        let binding = binding.clone();
        write_coordination::complete_plugin_write(&tracker, async move {
            Ok(load_versioned_plugins_payload(&state, user_id, &binding).await)
        })
        .await
        .unwrap_or_else(|error| Err(BuildError::from(error)))
        .map_err(|error| {
            log_build_error(user_id, &error);
            FastApiError::unhandled()
        })
    } else {
        desired_plugins(state, user_id, binding)
            .await
            .map(|payload| BoundPluginSnapshot {
                payload,
                binding: binding.clone(),
            })
    }
}

/// Source `record_reconciliation_result`: validate the acknowledged snapshot
/// under one write lease and persist the device rows only when it is current.
///
/// Returns the freshly built desired state when installations changed while the
/// device was acknowledging; the caller retries with the newer snapshot.
async fn record_reconciliation_result(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
    payload: Value,
    result: SyncResult,
) -> Result<(Option<Value>, SyncResult), FastApiError> {
    let tracker = std::sync::Arc::clone(&state.write_tracker);
    let state = state.clone();
    let binding = binding.clone();
    write_coordination::complete_plugin_write(&tracker, async move {
        let latest = retry_reconciliation_receipt(|| {
            persist_reconciliation_result(&state, user_id, &binding, &payload, &result)
        })
        .await?;
        Ok((latest, result))
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, user_id, "reconcile result recording failed");
        if write_coordination::is_lease_http_error(&error) {
            return write_coordination::http_error(error);
        }
        FastApiError::unhandled()
    })
}

async fn persist_reconciliation_result(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
    payload: &Value,
    result: &SyncResult,
) -> MysqlResult<Option<Value>> {
    let ids = sync_result_installation_ids(result);
    let lease = acquire_sync_installations(state, user_id, ids.as_deref()).await?;
    let outcome = state
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |transaction| {
                let mut session = &mut *transaction;
                let revisions = lease.read_plugin_revisions(&mut *session).await?;
                let sync_state = lock_plugin_sync_state(&mut session, user_id).await?;
                if !binding.validate_on(&mut session, user_id).await? {
                    return Err(write_coordination::coordination_error(
                        "device_binding_changed",
                    ));
                }
                let latest = match build_desired_plugins_on(
                    &mut session,
                    user_id,
                    binding.canonical_id(),
                    Some(binding),
                )
                .await
                {
                    Ok(latest) => latest,
                    Err(BuildError::Mysql(error)) => return Err(error),
                    Err(error) => {
                        log_build_error(user_id, &error);
                        return Err(write_coordination::coordination_error(
                            "plugin_sync_desired_state_failed",
                        ));
                    }
                };
                let outdated = plugin_snapshot(&latest) != plugin_snapshot(payload)
                    || result
                        .plugins
                        .iter()
                        .any(|item| item.status.as_str() == Some("superseded"));
                if outdated {
                    return Ok(Some(latest));
                }
                record_device_sync_result_for_installs(
                    &mut session,
                    user_id,
                    result,
                    Some(&lease),
                    lease.installation_ids(),
                    Some(&sync_state),
                )
                .await?;
                lease
                    .commit_plugin_revisions(&mut *session, revisions)
                    .await?;
                Ok(None)
            },
        )
        .await;
    lease.release().await;
    outcome
}

/// Source `desired_plugins`: repair catalog refs under the account write lease,
/// then build the plugins-only merge payload in the same session.
async fn desired_plugins(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
) -> Result<Value, FastApiError> {
    let deadline = tokio::time::Instant::now() + WRITE_BUDGET;
    let tracker = std::sync::Arc::clone(&state.write_tracker);
    let state = state.clone();
    let binding = binding.clone();
    write_coordination::complete_plugin_write(&tracker, async move {
        retry_plugin_receipt(deadline, || {
            refresh_catalog_snapshot(&state, user_id, &binding)
        })
        .await
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, user_id, "reconcile catalog refresh failed");
        if write_coordination::is_lease_http_error(&error) {
            return write_coordination::http_error(error);
        }
        FastApiError::unhandled()
    })
}

async fn refresh_catalog_snapshot(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
) -> MysqlResult<Value> {
    let lease = acquire_sync_installations(state, user_id, None).await?;
    let mut build_error: Option<BuildError> = None;
    let outcome = state
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |transaction| {
                let mut session = &mut *transaction;
                let revisions = lease.read_plugin_revisions(&mut *session).await?;
                let changed = reconcile_installed_catalog_refs(
                    &mut session,
                    state.redis.as_ref(),
                    &state.entity_resolvers,
                    user_id,
                    lease.installation_ids(),
                )
                .await?;
                if !binding.validate_on(&mut session, user_id).await? {
                    return Err(write_coordination::coordination_error(
                        "device_binding_changed",
                    ));
                }
                let payload = match build_desired_plugins_on(
                    &mut session,
                    user_id,
                    binding.canonical_id(),
                    Some(binding),
                )
                .await
                {
                    Ok(payload) => payload,
                    Err(error) => {
                        build_error = Some(error);
                        return Err(write_coordination::coordination_error(
                            "plugin_sync_desired_state_failed",
                        ));
                    }
                };
                if changed.count > 0 {
                    lease
                        .commit_plugin_revisions(&mut *session, revisions)
                        .await?;
                    if !changed.renamed_names.is_empty() {
                        super::super::builtin_cloud::history_cache::invalidate(
                            &mut session,
                            user_id,
                            &changed.renamed_names,
                        )
                        .await?;
                    } else {
                        touch_desired_state(&mut session, user_id).await?;
                    }
                }
                Ok(payload)
            },
        )
        .await;
    lease.release().await;
    if let Some(error) = build_error {
        log_build_error(user_id, &error);
    }
    outcome
}

pub(super) fn reconciliation_failure<'a>(
    result: &SyncResult,
    failed: Option<&'a SyncItem>,
) -> (FastApiError, &'a str) {
    use brz_http_server::StatusCode;

    let detail = reconciliation_failure_detail(result, failed);
    if let Some((category, explanation)) = failed.and_then(package_integrity_failure) {
        return (
            FastApiError::detail_with_reason(
                StatusCode::BAD_GATEWAY,
                format!("{detail} ({explanation})"),
                Some(category),
            ),
            "PLUGIN_PACKAGE_INTEGRITY_FAILED",
        );
    }
    // A failed snapshot must never reach receipt persistence. Mixed failures
    // retain the gateway error even if the first plugin has a local conflict.
    if !result.success
        && result.acknowledged
        && result.scope == "plugins"
        && result.errors.is_empty()
        && result
            .desired_plugin_snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot["plugin_sync"]["complete"] == true)
        && let Some((reason, explanation)) = result
            .plugin_failure
            .as_ref()
            .and_then(|failure| failure.conflict)
    {
        return (
            FastApiError::detail(StatusCode::CONFLICT, format!("{detail} ({explanation})")),
            reason,
        );
    }
    (
        FastApiError::detail(StatusCode::BAD_GATEWAY, detail),
        failure_reason(result, failed),
    )
}

// Shared-store executors report several failures under one code. Only translate
// known, path-free messages. Never echo arbitrary device or filesystem details.
fn package_integrity_failure(item: &SyncItem) -> Option<(&'static str, &'static str)> {
    if item.operation != "upsert"
        || item.stage != "package"
        || item.error_code != "PLUGIN_PACKAGE_INTEGRITY_FAILED"
        || item.retryable != false
    {
        return None;
    }
    let message = item.error.as_str()?;
    match message {
        "Invalid package SHA256 digest" => {
            return Some(("invalid_digest", "The expected SHA256 digest is invalid"));
        }
        "Package archive SHA256 mismatch" => {
            return Some((
                "checksum_mismatch",
                "The downloaded archive does not match its SHA256 digest",
            ));
        }
        _ => {}
    }
    // A checksummed archive is extracted again during recovery. Only collapse
    // the two errors if publication and recovery rejected it identically.
    const RECOVERY: &str = "; package recovery failed: ";
    const LONGEST: &str = "Published package integrity check failed; refusing to rewrite it";
    if message.len() > 2 * LONGEST.len() + RECOVERY.len() {
        return None;
    }
    let reason = match message.split_once(RECOVERY) {
        Some((first, second)) if first == second => first,
        Some(_) => return None,
        None => message,
    };
    match reason {
        "Unsafe archive entry path"
        | "Archive links and special files are not permitted"
        | "Duplicate archive entry path" => Some((
            "unsafe_archive",
            "The archive contains unsafe or duplicate entries",
        )),
        "Package contains too many entries" | "Expanded package is too large" => Some((
            "archive_limit",
            "The archive exceeds package extraction limits",
        )),
        "Package is missing its skill or plugin manifest"
        | "Package has ambiguous manifest roots" => Some((
            "invalid_manifest",
            "The archive must contain one unambiguous plugin root",
        )),
        "Package records must be regular files"
        | "Published package record identity mismatch"
        | LONGEST => Some((
            "invalid_cache",
            "The local package or its publication record failed verification",
        )),
        _ => None,
    }
}

/// Source `plugin_snapshot`: signed URLs and expirations are excluded, and
/// plugins are ordered by installed id.
fn plugin_snapshot(payload: &Value) -> Value {
    let mut plugins: Vec<Value> = payload
        .get("plugins")
        .and_then(Value::as_array)
        .map(|plugins| {
            plugins
                .iter()
                .map(|plugin| {
                    let mut object = serde_json::Map::new();
                    if let Value::Object(source) = plugin {
                        for (key, value) in source {
                            if key == "download_path" || key == "download_url_expires_at" {
                                continue;
                            }
                            object.insert(key.clone(), value.clone());
                        }
                    }
                    Value::Object(object)
                })
                .collect()
        })
        .unwrap_or_default();
    plugins.sort_by_key(|plugin| {
        plugin
            .get("installed_plugin_id")
            .map(python_text)
            .unwrap_or_default()
    });
    Value::Array(plugins)
}

/// `str(value)` for the snapshot sort key.
fn python_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(value) => (if *value { "True" } else { "False" }).to_string(),
        Value::String(value) => value.clone(),
        other => other.to_string(),
    }
}

// Device errors, names and even code fields may contain arbitrary private text.
pub(super) fn failure_reason<'a>(result: &SyncResult, failed: Option<&'a SyncItem>) -> &'a str {
    if let Some(item) = failed {
        return match item.error_code.as_str() {
            Some(
                code @ ("INVALID_CODEX_CONFIG"
                | "PLUGIN_RUNTIME_METADATA_FAILED"
                | "PLUGIN_PACKAGE_BUSY"
                | "PLUGIN_DOWNLOAD_FAILED"
                | "PLUGIN_CHECKSUM_MISMATCH"
                | "PLUGIN_PACKAGE_INTEGRITY_FAILED"
                | "PLUGIN_PACKAGE_EXTRACT_FAILED"
                | "PLUGIN_PACKAGE_PREPARE_FAILED"
                | "PLUGIN_PACKAGE_UNAVAILABLE"),
            ) => code,
            _ => "plugin_failed",
        };
    }
    if result.acknowledged || result.versioned_rejection {
        return if result.success {
            "device_errors"
        } else {
            "device_rejected"
        };
    }
    match result.error.as_deref() {
        Some("Device returned invalid plugin acknowledgement success") => "invalid_ack_success",
        Some("Device returned an invalid personal source acknowledgement") => {
            "invalid_personal_source"
        }
        Some("Device returned invalid plugin acknowledgement items") => "invalid_ack_items",
        Some("Device returned unexpected plugin acknowledgement items") => "unexpected_ack_items",
        Some("Device returned an invalid plugin acknowledgement status") => "invalid_ack_status",
        Some("Device returned a mismatched plugin operation") => "operation_mismatch",
        Some("Device plugin sync capability changed; retry synchronization") => {
            "capability_changed"
        }
        Some("device is offline") => "offline",
        Some("connection closed") => "connection_closed",
        Some("device not found or access denied") => "device_unavailable",
        Some("Device binding changed; retry synchronization") => "binding_changed",
        Some("Device returned a mismatched plugin snapshot acknowledgement") => "snapshot_mismatch",
        Some("Device returned a mismatched plugin package acknowledgement") => "package_mismatch",
        Some("Device returned a mismatched plugin removal acknowledgement") => "removal_mismatch",
        Some("Device returned an obsolete plugin acknowledgement") => "obsolete_ack",
        Some("Device did not acknowledge every requested plugin") => "incomplete_ack",
        Some("Capability sync RPC returned invalid data") => "invalid_rpc_data",
        Some("Device capability sync acknowledgement timed out") => "ack_timeout",
        Some("Socket.IO Redis adapter is unavailable") => "adapter_unavailable",
        _ => "unacknowledged",
    }
}

/// Source `reconciliation_failure_detail`.
pub(super) fn reconciliation_failure_detail(
    result: &SyncResult,
    failed: Option<&SyncItem>,
) -> String {
    if let Some(failed) = failed {
        let identity = failed
            .name
            .as_str()
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .or_else(|| {
                failed
                    .id
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| failed.id.as_i64().map(|id| id.to_string()))
            })
            .unwrap_or_else(|| "plugin".to_string());
        let reason = failed
            .error_code
            .as_str()
            .filter(|code| !code.is_empty())
            .or_else(|| failed.stage.as_str().filter(|stage| !stage.is_empty()))
            .or_else(|| failed.error.as_str().filter(|error| !error.is_empty()))
            .unwrap_or("device_sync_failed");
        return format!("Plugin reconciliation failed for {identity}: {reason}");
    }
    match &result.error {
        Some(error) if !error.is_empty() => format!("Plugin reconciliation failed: {error}"),
        _ => "Plugin reconciliation failed on the current device".to_string(),
    }
}
