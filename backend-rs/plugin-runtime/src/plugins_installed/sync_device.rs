// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/plugins/installed/sync-device`.
//!
//! Source: `app/api/endpoints/installed_plugins.py::sync_installed_plugins_to_device`
//! (line 208) -> `plugin_marketplace_service.reconcile_stale_installed_catalog_refs`
//! -> `plugin_device_installation_service.ensure_pending_for_device` ->
//! `device_capability_sync_service.sync_current_device_capabilities` ->
//! `plugin_device_installation_service.record_device_sync_result`.
//!
//! The source's `sio.call("device:sync_capabilities", payload, to=socket_id,
//! namespace="/local-executor")` publishes an adapter `emit` with a callback
//! identity and awaits the device's acknowledgement on the process-wide
//! `socketio` Redis subscription. [`crate::socketio_rpc`] owns that
//! subscription for the Rust process; this handler publishes and correlates
//! the round trip.
//!
//! Unhandled failures use `FastApiError::unhandled()`, whose explicit CORS
//! decision crosses the private loopback server through the trusted gateway
//! origin. This preserves the source's outer `ServerErrorMiddleware` response:
//! no CORS headers or `Vary: Origin`. Ordinary business results keep CORS.

use brz_mysql::{MysqlError, MysqlIsolationLevel, MysqlResult, MysqlTransactionOptions};
use brz_redis::Redis;
use chrono::Local;
use serde_json::Value;
use tokio::time::Instant;

use crate::PluginState;
use crate::device_identity::DeviceIdentitySnapshot;
use crate::http_compat::FastApiError;
use crate::user_reader::UserRecord;
use brz_mysql::MysqlExecutor;
use wegent_plugin_store::PluginDeviceInstallationRow;

use super::EPOCH;
use super::auth;
use super::catalog_reconcile::reconcile_installed_catalog_refs;
use super::desired_capabilities::{BuildError, capability_snapshot};
use super::online_route::{OnlineRoute, OnlineRouteResolution, resolve_online_route};
use super::plugin_sync_protocol::{
    WRITE_BUDGET, load_versioned_registration_payload, register_plugin_snapshot_intent,
    supports_plugin_sync_v2, validate_plugin_ack,
};
use super::record_sync_result::{SyncResult, record_device_sync_result_for_installs};
use super::report::{DESIRED_INSTALLS_QUERY, DEVICE_ROW_QUERY, INSERT_INSTALLATION_QUERY};
use super::write_coordination::PluginWriteLease;

/// `PLUGIN_AUTO_UPDATE_FAILURE_LIMIT` (`app/core/constants.py`).
const AUTO_UPDATE_FAILURE_LIMIT: i64 = 3;

/// `SYNC_EVENT` (`app/services/device/capability_sync_service.py`).
const SYNC_EVENT: &str = "device:sync_capabilities";
/// `SYNC_NAMESPACE`.
const SYNC_NAMESPACE: &str = "/local-executor";
/// `SYNC_TIMEOUT_SECONDS`: the API-driven capability sync deadline.
pub(super) const SYNC_TIMEOUT_SECONDS: std::time::Duration =
    crate::socketio_emit::CAPABILITY_SYNC_ACK_TIMEOUT;
/// `DESIRED_STATE_SYNC_ATTEMPTS`.
pub(super) const DESIRED_STATE_SYNC_ATTEMPTS: usize = 3;
/// Reason text used to roll back the reconcile request-session transaction
/// after a successful read, reproducing the source's `db.close()` ROLLBACK.
pub(super) const ROLLBACK_REASON: &str = "reconcile_request_session_rollback";

/// Roll back the reconcile request-session transaction.
///
/// `verify_api_key`, `get_current_user`, and `resolve_plugin_runtime_device_id`
/// only read, and the source ends the session with `db.close()`, whose idle
/// transaction is discarded rather than committed. `with_transaction_options`
/// commits an `Ok`, so the callback returns this error to roll the group back.
pub(super) fn request_session_rollback() -> MysqlError {
    MysqlError::InvalidQuery {
        reason: ROLLBACK_REASON.to_string(),
    }
}

/// One active `InstalledPlugin` kinds row (`_desired_installs`), projected with
/// SQLAlchemy's labeled aliases.
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct DesiredInstalledKind {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_json")]
    json: Value,
}

/// POST /api/plugins/installed/sync-device: push the account's desired plugins
/// to one device (source `sync_installed_plugins_to_device`).
#[brz_http_server::post("/api/plugins/installed/sync-device")]
#[allow(
    clippy::too_many_arguments,
    reason = "Breeze binds each optional query parameter separately"
)]
async fn sync_installed_plugins_to_device(
    #[inject(state)] state: &PluginState,
    #[auth] actor: auth::SyncDeviceUser,
    #[header("x-request-id")] request_id: Option<&str>,
    device_id: Option<String>,
    reconcile: Option<String>,
    trigger: Option<String>,
    applied_revision: Option<String>,
    healthy: Option<String>,
) -> Result<Value, FastApiError> {
    let flag = auth::reconcile_flag(reconcile.as_deref());
    let device_id = sync_query(device_id.as_deref(), flag);
    match flag {
        Ok(true) => {
            let started = Instant::now();
            let report = super::plugin_sync_protocol::periodic::Report::for_trigger(
                trigger.as_deref(),
                applied_revision,
                healthy,
            );
            let result =
                reconcile_device_plugins(state, &actor, device_id, request_id, report.as_ref())
                    .await;
            tracing::info!(
                periodic = report.is_some(),
                success = result.is_ok(),
                http_elapsed_ms = started.elapsed().as_millis() as u64,
                "plugin_reconcile_http"
            );
            result
        }
        Ok(false) => {
            let user_id = request_session_user(state, &actor.user_name).await?;
            sync_device(state, user_id, device_id?).await
        }
        Err(_) => Err(device_id.expect_err("invalid reconcile flag")),
    }
}

pub(super) fn sync_query<'a>(
    device_id: Option<&'a str>,
    reconcile: Result<bool, &str>,
) -> Result<&'a str, FastApiError> {
    if let (Some(device_id), Ok(_)) = (device_id, reconcile) {
        return Ok(device_id.trim());
    }
    let mut errors = Vec::new();
    let bool_error = reconcile.err().map(|input| {
        serde_json::json!({
            "type": "bool_parsing", "loc": ["query", "reconcile"],
            "msg": "Input should be a valid boolean, unable to interpret input", "input": input,
        })
    });
    errors.extend(bool_error.clone());
    if device_id.is_none() {
        errors.push(serde_json::json!({
            "type": "missing", "loc": ["query", "device_id"],
            "msg": "Field required", "input": null,
        }));
    }
    // FastAPI validates the flag in both the authentication dependency and endpoint.
    errors.extend(bool_error);
    Err(FastApiError::request_validation(errors))
}

/// Source `get_current_user` on the request session: the active `users` row,
/// or the exact rejection detail its failed branch raises.
pub(super) async fn session_user<Q>(
    session: &mut Q,
    user_name: &str,
) -> MysqlResult<Result<UserRecord, FastApiError>>
where
    Q: MysqlExecutor,
{
    match auth::find_user_row_by_name_on(session, user_name).await? {
        Some(user) if user.is_active => Ok(Ok(user)),
        Some(_) => Ok(Err(FastApiError::unauthorized(
            auth::USER_NOT_ACTIVATED_DETAIL,
        ))),
        None => Ok(Err(FastApiError::unauthorized(auth::UNAUTHORIZED_DETAIL))),
    }
}

/// The source's `get_current_user` read on the `get_plugin_db` request session.
///
/// `configure_plugin_session` pins that session to READ COMMITTED before its
/// first query, so this read is one short READ COMMITTED transaction that the
/// endpoint's `db.close()` then rolls back. Emitting the isolation setup here
/// keeps the recorded session shape instead of sending the `users` read as a
/// bare pool query.
async fn request_session_user(state: &PluginState, user_name: &str) -> Result<i64, FastApiError> {
    let mut slot: Option<Result<i64, FastApiError>> = None;
    let result = state
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |transaction| {
                let mut session = &mut *transaction;
                slot = Some(match session_user(&mut session, user_name).await? {
                    Ok(user) => Ok(user.id),
                    Err(rejection) => Err(rejection),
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
            tracing::error!(%error, user_name, "sync-device request session read failed");
            Err(FastApiError::unhandled())
        }
        Ok(()) => unreachable!("the request-session transaction always rolls back"),
    }
}

/// Source `sync_installed_plugins_to_device`'s non-reconcile branch.
///
/// The source runs this branch as sequential sessions: request-session user
/// validation, per-plugin pending preparation, capability sync RPC, and
/// per-plugin receipt persistence. Isolating each plugin (or duplicate catalog
/// identity group) to its own Redis lease and short transaction ensures a
/// blocked installation row cannot hold unrelated plugins' leases.
async fn sync_device(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
) -> Result<Value, FastApiError> {
    if device_id.trim().is_empty() {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "device_id is required",
        ));
    }
    let prepare_deadline = Instant::now() + WRITE_BUDGET;
    let pending_count =
        prepare_device_plugins_until(state, user_id, device_id, prepare_deadline, false)
            .await
            .map_err(|error| {
                // Source `PluginWriteError` is an `HTTPException(503, code)` raised out
                // of `run_plugin_operation`, so a busy or unavailable lease surfaces as
                // its code rather than an unhandled 500. Transport and statement
                // failures keep the unhandled mapping.
                if super::write_coordination::is_plugin_write_error(&error) {
                    tracing::warn!(%error, user_id, "sync-device pending refresh deferred");
                    return super::write_coordination::http_error(error);
                }
                tracing::error!(%error, user_id, "sync-device pending refresh failed");
                FastApiError::unhandled()
            })?;

    let result = sync_latest_device_capabilities(state, user_id, device_id).await?;
    record_sync_result(state, user_id, &result).await?;

    let mut response = serde_json::Map::new();
    response.insert("reconciled".to_string(), Value::Bool(false));
    response.insert("deviceId".to_string(), Value::String(device_id.to_string()));
    response.insert("pendingCount".to_string(), Value::from(pending_count));
    response.insert("sync".to_string(), result.response("replace"));
    Ok(Value::Object(response))
}

/// Record the round trip in fresh per-installation sessions so a blocked
/// installation row never holds peer plugins' write leases or account state.
async fn record_sync_result(
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
) -> Result<(), FastApiError> {
    let ids = sync_result_installation_ids(result);
    let deadline = Instant::now() + WRITE_BUDGET;
    record_sync_result_until(state, user_id, result, ids.as_deref(), deadline)
        .await
        .map_err(|error| {
            if super::write_coordination::is_plugin_write_error(&error) {
                tracing::warn!(%error, user_id, "sync-device result persistence deferred");
                return super::write_coordination::http_error(error);
            }
            tracing::error!(%error, user_id, "sync-device result persistence failed");
            FastApiError::unhandled()
        })?;
    let _ = state.mysql.execute("ROLLBACK", ()).await;
    Ok(())
}

fn sync_result_installation_ids(result: &SyncResult) -> Option<Vec<i64>> {
    let snapshot = result.desired_plugin_snapshot.as_ref()?;
    if snapshot.get("mode").and_then(Value::as_str) == Some("replace")
        || snapshot.pointer("/plugin_sync/complete") == Some(&Value::Bool(true))
    {
        return None;
    }
    Some(super::plugin_sync_protocol::payload_plugin_ids(snapshot))
}

async fn acquire_sync_installations<'a>(
    state: &'a PluginState,
    user_id: i64,
    installed_ids: Option<&[i64]>,
) -> MysqlResult<PluginWriteLease<'a, brz_redis::RedisService>> {
    let started = tokio::time::Instant::now();
    super::plugin_sync_protocol::ensure_sync_state(&state.mysql, state.redis.as_ref(), user_id)
        .await
        .inspect_err(|error| {
            super::write_coordination::log_write_stage_error(
                error,
                user_id,
                "sync_installations",
                "sync_state",
                started,
                None,
            );
        })?;
    PluginWriteLease::acquire_installed(&state.mysql, state.redis.as_ref(), user_id, installed_ids)
        .await
}

/// Source `sync_current_device_capabilities` -> `sync_latest_device_capabilities`:
/// dispatch the desired snapshot and re-load it after the acknowledgement.
///
/// A device that advertises the versioned plugin protocol receives a
/// `plugin_sync` snapshot for every build and reload of this round trip; every
/// other device keeps the legacy desired-state payload.
pub(super) async fn sync_latest_device_capabilities(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
) -> Result<SyncResult, FastApiError> {
    sync_latest_on_route(state, user_id, device_id, false).await
}

pub(super) async fn sync_latest_on_route(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    persisted: bool,
) -> Result<SyncResult, FastApiError> {
    // Reuse the protocol route read to pin the snapshot to its owned Device.
    // Runtime aliases can differ from the canonical name before the first receipt.
    let (versioned, binding) = match if persisted {
        super::online_route::resolve_persisted_route(state, user_id, device_id).await?
    } else {
        resolve_online_route(state, user_id, device_id).await?
    } {
        OnlineRouteResolution::Ready(route) => (
            supports_plugin_sync_v2(route.online.get("runtime_features")),
            Some(route.binding),
        ),
        OnlineRouteResolution::Unavailable(_) => (false, None),
    };
    let snapshot_device_id = binding
        .as_ref()
        .map_or(device_id, |binding| binding.canonical_id());
    let mut keys = super::desired_capabilities::PackageKeys::default();
    let mut payload = load_capabilities_payload(
        state,
        user_id,
        snapshot_device_id,
        versioned,
        binding.as_ref(),
        persisted,
        &mut keys,
    )
    .await
    .map_err(|error| {
        log_build_error(user_id, &error);
        FastApiError::unhandled()
    })?;
    let mut last: Option<SyncResult> = None;
    for _attempt in 1..=DESIRED_STATE_SYNC_ATTEMPTS {
        keys.on_dispatch(device_id, &mut payload)
            .await
            .map_err(|error| {
                log_build_error(user_id, &error);
                FastApiError::unhandled()
            })?;
        let result = sync_routed_payload(
            state,
            user_id,
            device_id,
            &payload,
            None,
            SYNC_TIMEOUT_SECONDS,
            binding.as_ref(),
            persisted,
        )
        .await?;
        if !result.acknowledged {
            return Ok(result);
        }
        let latest = match load_capabilities_payload(
            state,
            user_id,
            snapshot_device_id,
            versioned,
            binding.as_ref(),
            persisted,
            &mut keys,
        )
        .await
        {
            Ok(latest) => latest,
            // A concurrent plugin writer holds the account lease and will
            // deliver its own newer snapshot; the acknowledged snapshot stands.
            Err(BuildError::Mysql(error))
                if super::write_coordination::is_plugin_write_error(&error) =>
            {
                return Ok(result);
            }
            Err(error) => {
                log_build_error(user_id, &error);
                return Err(FastApiError::unhandled());
            }
        };
        if capability_snapshot(&latest) == capability_snapshot(&payload)
            && !result
                .plugins
                .iter()
                .any(|item| item.status.as_str() == Some("superseded"))
        {
            return Ok(result);
        }
        tracing::warn!(
            user_id,
            device_id,
            "capability desired state changed during sync; retrying latest snapshot"
        );
        payload = latest;
        last = Some(result);
    }
    Ok(SyncResult::failure(
        device_id,
        last,
        "Capability desired state kept changing during synchronization",
    )
    .with_binding(binding.as_ref()))
}

/// `load_payload` for `sync_current_device_capabilities`.
async fn load_capabilities_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    versioned: bool,
    binding: Option<&crate::device_identity::DeviceBinding>,
    persisted: bool,
    keys: &mut super::desired_capabilities::PackageKeys,
) -> Result<Value, BuildError> {
    if versioned {
        load_versioned_registration_payload(state, user_id, device_id, true, true, binding).await
    } else if persisted {
        super::desired_capabilities::build_persisted(
            &mut &state.mysql,
            user_id,
            device_id,
            binding,
            keys,
        )
        .await
    } else {
        super::desired_capabilities::build_desired_capabilities_on(
            &mut &state.mysql,
            user_id,
            device_id,
            "replace",
            binding,
        )
        .await
    }
}

pub(super) fn log_build_error(user_id: i64, error: &BuildError) {
    tracing::error!(%error, user_id, "sync-device desired-state build failed");
}

/// Source `sync_device_payload`: resolve the online Runtime route, fence and
/// publish the adapter `emit`, and map the acknowledgement.
pub(crate) async fn sync_device_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    payload: &Value,
    live_socket_id: Option<&str>,
    timeout: std::time::Duration,
    expected_binding: Option<&crate::device_identity::DeviceBinding>,
) -> Result<SyncResult, FastApiError> {
    sync_routed_payload(
        state,
        user_id,
        device_id,
        payload,
        live_socket_id,
        timeout,
        expected_binding,
        payload["scope"] == "plugin_delta",
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_routed_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    payload: &Value,
    live_socket_id: Option<&str>,
    timeout: std::time::Duration,
    expected_binding: Option<&crate::device_identity::DeviceBinding>,
    persisted: bool,
) -> Result<SyncResult, FastApiError> {
    // `snapshot = payload if "plugins" in payload else None`: the versioned
    // recorder needs the dispatched desired state for every outcome.
    let snapshot = payload.get("plugins").is_some().then(|| payload.clone());
    let resolution = if persisted {
        super::online_route::resolve_persisted_route(state, user_id, device_id).await?
    } else {
        resolve_online_route(state, user_id, device_id).await?
    };
    let route = match resolution {
        OnlineRouteResolution::Ready(route) => route,
        OnlineRouteResolution::Unavailable(reason) => {
            return Ok(
                snapshot_failure(device_id, &snapshot, reason).with_binding(expected_binding)
            );
        }
    };
    if expected_binding.is_some_and(|binding| binding != &route.binding) {
        return Ok(snapshot_failure(
            device_id,
            &snapshot,
            "Device binding changed; retry synchronization",
        )
        .with_binding(expected_binding));
    }
    let binding = Some(&route.binding);
    let versioned = payload.get("plugin_sync").is_some();
    if versioned && !supports_plugin_sync_v2(route.online.get("runtime_features")) {
        return Ok(snapshot_failure(
            device_id,
            &snapshot,
            "Device plugin sync capability changed; retry synchronization",
        )
        .with_binding(binding));
    }
    let runtime_device_id = route.runtime_device_id.clone();
    // The register-time caller addresses the session that just wrote the online
    // document instead of the value read back from it.
    let socket_id = live_socket_id
        .map(str::trim)
        .filter(|socket_id| !socket_id.is_empty())
        .unwrap_or(&route.socket_id);
    let mut dispatch = payload.clone();
    if let Value::Object(object) = &mut dispatch {
        object.insert(
            "device_id".to_string(),
            Value::String(runtime_device_id.clone()),
        );
    }
    // `register_plugin_snapshot_intent` fences older acknowledgements before
    // this snapshot leaves for the device. A lease conflict aborts the request
    // exactly like the source's unhandled `PluginWriteError`.
    if versioned {
        register_plugin_snapshot_intent(state, user_id, device_id, payload, binding)
            .await
            .map_err(|error| {
                tracing::error!(%error, user_id, "sync-device intent registration failed");
                FastApiError::unhandled()
            })?;
    }
    let Some(rpc) = state.socketio_rpc.as_ref() else {
        return Ok(snapshot_failure(
            device_id,
            &snapshot,
            "Socket.IO Redis adapter is unavailable",
        )
        .with_binding(binding));
    };
    // The adapter owns its own Redis connection: publishing on the shared
    // plugin-write session would let one flow's dispatch block another flow's
    // lease reads.
    let Some(redis) = state.socketio_redis.as_ref() else {
        return Ok(snapshot_failure(
            device_id,
            &snapshot,
            "Socket.IO Redis adapter is unavailable",
        )
        .with_binding(binding));
    };
    // `sio.call` keeps waiting for the device acknowledgement after a
    // `runtime_peer_closed` advisory in the source's Python adapter, which
    // ignores adapter methods it does not know. Only the acknowledgement, the
    // dispatch deadline, or a route change settles the call.
    let call = rpc
        .begin_ignoring_peer_close(socket_id, SYNC_NAMESPACE)
        .map_err(|error| {
            tracing::error!(%error, user_id, "sync-device callback registration failed");
            FastApiError::unhandled()
        })?;
    let data = serde_json::to_string(&Value::Array(vec![dispatch.clone()]))
        .expect("a JSON value serializes");
    let message = crate::socketio_emit::emit_message_with_callback(
        SYNC_EVENT,
        &data,
        SYNC_NAMESPACE,
        socket_id,
        Some((socket_id, call.id())),
    );
    tracing::info!(retry = false, "plugin_sync_rpc_publish");
    if let Err(error) = redis
        .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
        .await
    {
        tracing::error!(%error, user_id, "sync-device RPC publish failed");
        return Ok(snapshot_failure(
            device_id,
            &snapshot,
            "Socket.IO Redis adapter is unavailable",
        )
        .with_binding(binding));
    }
    // `call_capability_sync`: the acknowledgement is awaited while a 1-second
    // route check watches for a reconnect, and a confirmed reconnect
    // re-dispatches the same payload under the total deadline.
    let ack_started = Instant::now();
    let outcome =
        await_acknowledgement(state, user_id, &route, call, timeout, &dispatch, versioned).await;
    tracing::info!(
        ack_elapsed_ms = ack_started.elapsed().as_millis() as u64,
        received = outcome.is_ok(),
        "plugin_sync_rpc_ack"
    );
    match outcome {
        Ok(args) => {
            let ack = ack_argument(&args);
            if versioned && let Some(error) = validate_plugin_ack(payload, ack) {
                return Ok(snapshot_failure(device_id, &snapshot, error).with_binding(binding));
            }
            let mut result = SyncResult::from_ack(device_id, ack);
            result.desired_plugin_snapshot = snapshot;
            Ok(result.with_binding(binding))
        }
        Err(error) => {
            tracing::warn!(%error, user_id, device_id, "sync-device RPC failed");
            Ok(snapshot_failure(device_id, &snapshot, error_text(&error)).with_binding(binding))
        }
    }
}

/// Source `plugin_device_installation_service.ensure_pending_for_device`.
///
/// Runs on the caller's request-session handle so the reconcile lock, the
/// identity reads, the alias rewrites, and the pending upserts share one
/// connection and commit together. The source mutates ORM objects during
/// iteration and emits every INSERT/UPDATE only at the `db.commit()` flush, so
/// the write statements are collected here and flushed through `PendingFlush`.
#[cfg(test)]
pub(super) async fn ensure_pending_for_device<Q>(
    session: &mut Q,
    user_id: i64,
    device_id: &str,
    guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
) -> MysqlResult<usize>
where
    Q: MysqlExecutor,
{
    ensure_pending_for_installs(session, user_id, device_id, guard, None, None).await
}

pub(super) async fn ensure_pending_for_installs<Q>(
    session: &mut Q,
    user_id: i64,
    device_id: &str,
    guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
    installed_ids: Option<&[i64]>,
    devices: Option<&DeviceIdentitySnapshot>,
) -> MysqlResult<usize>
where
    Q: MysqlExecutor,
{
    // Resolve the caller's alias once, then preserve that record through alias cleanup.
    let binding = if devices.is_none() {
        crate::device_identity::resolve_owned_device_alias_on(session, user_id, device_id)
            .await?
            .as_ref()
            .and_then(|device| {
                crate::device_identity::DeviceBinding::from_owned_record(user_id, device)
            })
    } else {
        None
    };
    let normalized_device_id = binding.as_ref().map_or_else(
        || {
            devices.map_or_else(
                || device_id.trim().to_owned(),
                |snapshot| snapshot.resolve_shared(user_id, device_id),
            )
        },
        |binding| binding.canonical_id().to_owned(),
    );
    let identity_map =
        wegent_plugin_store::reconcile_plugin_device_rows_for_installs_with_snapshot_on::<
            _,
            PluginDeviceInstallationRow,
        >(session, user_id, guard, installed_ids, devices)
        .await?;
    if normalized_device_id.is_empty() {
        return Ok(0);
    }
    let mut desired: Vec<DesiredInstalledKind> = match installed_ids {
        None => {
            session
                .fetch_all(DESIRED_INSTALLS_QUERY, (user_id,))
                .await?
        }
        Some([]) => Vec::new(),
        Some(ids) => {
            let (filter, id_arguments) = crate::sql_support::id_in_clause("kinds.id", ids);
            let statement = format!("{DESIRED_INSTALLS_QUERY} AND {filter}");
            let mut arguments = vec![crate::sql_support::StatementArg::Int(user_id)];
            arguments.extend(id_arguments);
            session.fetch_all(statement, arguments).await?
        }
    };
    let hidden = super::builtin_cloud::hidden_for_target(
        session,
        user_id,
        &normalized_device_id,
        desired
            .iter()
            .filter_map(|row| super::builtin_cloud::marked_value(row.id, &row.json))
            .collect(),
        binding.as_ref(),
        devices,
    )
    .await?;
    desired.retain(|row| !hidden.contains(&row.id));
    let mut changed = 0usize;
    // The session's identity map is seeded by `reconcile_plugin_device_rows`'s
    // leading read (primary-key ascending), so the flush emits the UPDATE
    // statements in that load order, not in the iteration order of the desired
    // installs even when iteration visits a later identity-map row first.
    let mut identity_map = identity_map;
    let mut flush = PendingFlush::default();
    for installed in &desired {
        changed += ensure_desired_install_pending(
            session,
            user_id,
            &normalized_device_id,
            installed,
            &mut identity_map,
            &mut flush,
            InstallIntent::Reconcile,
        )
        .await?;
    }
    // The pending row mutations flush (`before_flush` -> `_Lease.check()`)
    // before they reach the database, including rows mutated on an early
    // `return 0` branch and new-row INSERTs.
    flush
        .flush_with_guard(session, &identity_map, guard)
        .await?;
    Ok(changed)
}

#[path = "sync_device_ack.rs"]
mod sync_device_ack;
pub(crate) use sync_device_ack::ack_argument;

#[path = "sync_device_reconcile.rs"]
mod sync_device_reconcile;
#[cfg(test)]
use sync_device_ack::{MAX_ROUTE_CHANGES, ROUTE_CHECK_INTERVAL, route_changed};
use sync_device_ack::{await_acknowledgement, error_text, snapshot_failure};
#[cfg(test)]
pub(super) use sync_device_reconcile::load_plugins_payload;
pub(super) use sync_device_reconcile::reconcile_device_plugins;
#[cfg(test)]
use sync_device_reconcile::reconciliation_failure_detail;

#[path = "sync_device_flush.rs"]
mod sync_device_flush;
#[cfg(test)]
use sync_device_flush::pending_row_times;
use sync_device_flush::*;

#[path = "sync_device_writes.rs"]
mod sync_device_writes;
#[cfg(test)]
use sync_device_writes::{
    MAX_CONCURRENT_INSTALLATION_WRITES, group_preparation_installations,
    run_bounded_installation_writes,
};
pub(super) use sync_device_writes::{
    prepare_bound_device_plugins_until, prepare_device_plugins_until, record_sync_result_until,
};

#[derive(Clone, Copy)]
enum InstallIntent {
    Reconcile,
    Prepare { reset_failures: bool },
}

impl InstallIntent {
    fn resets_attempts(self, row: &PluginDeviceInstallationRow, release: i64) -> bool {
        self.reinstalling(row, release)
            || row.desired_release_id != release
            || matches!(
                self,
                Self::Prepare {
                    reset_failures: true
                }
            )
    }

    fn reinstalling(self, row: &PluginDeviceInstallationRow, release: i64) -> bool {
        matches!(self, Self::Prepare { .. })
            && (row.state == "uninstalling"
                || (row.state == "failed" && row.actual_release_id == release))
    }
}

/// Source `_ensure_desired_install_pending`. Returns 1 when a new row is
/// materialized or an existing row is (re)queued, 0 otherwise. The dirty fields
/// are collected into `flush` (emitted at the source's `db.commit()`), exactly
/// like the source's ORM flush.
#[allow(clippy::too_many_arguments)]
async fn ensure_desired_install_pending<Q>(
    session: &mut Q,
    user_id: i64,
    device_id: &str,
    installed: &DesiredInstalledKind,
    identity_map: &mut Vec<PluginDeviceInstallationRow>,
    flush: &mut PendingFlush,
    intent: InstallIntent,
) -> MysqlResult<usize>
where
    Q: MysqlExecutor,
{
    let Some(release_id) = integer_release_id(&installed.json) else {
        return Ok(0);
    };
    let row: Option<PluginDeviceInstallationRow> = session
        .fetch_optional(DEVICE_ROW_QUERY, (installed.id, device_id))
        .await?;
    // Both db.add and assigning the existing desired release trigger the
    // before_flush lease check, even if no column actually changes.
    flush.assigned = true;
    let Some(row) = row else {
        // `db.add(...)`: the INSERT reaches MySQL only at the flush.
        flush.inserts.push(DesiredInsert {
            installed_kind_id: installed.id,
            user_id,
            device_id: device_id.to_string(),
            release_id,
        });
        return Ok(1);
    };

    // Keep a stable reference to the row for primary-key ordered flush.
    let index = match identity_map.iter().position(|known| known.id == row.id) {
        Some(index) => index,
        None => {
            identity_map.push(row.clone());
            identity_map.len() - 1
        }
    };
    let desired_changed = row.desired_release_id != release_id;
    let mut assigns: Vec<String> = Vec::new();
    if desired_changed {
        assigns.push(format!("desired_release_id={release_id}"));
    }
    let reinstalling = intent.reinstalling(&row, release_id);
    let reset_attempts = intent.resets_attempts(&row, release_id) && row.attempt_count != 0;
    let queued = row.state == "pending"
        && row.error_code.is_empty()
        && row.error_message.is_empty()
        && (row.actual_release_id == 0 || row.actual_release_id == release_id);
    let preserved_source = row.state == "source"
        && !desired_changed
        && super::personal_source::owned_install(session, user_id, &installed.json).await?;
    let terminal = if matches!(intent, InstallIntent::Prepare { .. }) {
        preserved_source
            || (!reinstalling && row.actual_release_id == release_id)
            || (!reset_attempts && auto_update_blocked(&row, release_id))
    } else {
        (row.state == "installed" && row.actual_release_id == release_id)
            || preserved_source
            || row.state == "uninstalling"
            || auto_update_blocked(&row, release_id)
            || queued
    };
    // Emit changed columns in PluginDeviceInstallation mapper order.
    if !terminal {
        if row.state != "pending" {
            assigns.push("state='pending'".to_string());
        }
        if !row.error_code.is_empty() {
            assigns.push("error_code=''".to_string());
        }
        if !row.error_message.is_empty() {
            assigns.push("error_message=''".to_string());
        }
    }
    if reset_attempts {
        assigns.push("attempt_count=0".to_string());
    }
    if !assigns.is_empty() {
        flush.updates.push((index, assigns));
    }
    if terminal {
        return Ok(0);
    }
    Ok(1)
}

/// Source `PluginDeviceInstallationService._auto_update_blocked`.
pub(super) fn auto_update_blocked(
    row: &PluginDeviceInstallationRow,
    desired_release_id: i64,
) -> bool {
    row.state == "failed"
        && row.attempt_count >= AUTO_UPDATE_FAILURE_LIMIT
        && row.actual_release_id != 0
        && row.actual_release_id != desired_release_id
        && row.desired_release_id == desired_release_id
}

/// `spec.releaseId` when it is an integer (`isinstance(release_id, int)`).
fn integer_release_id(json: &Value) -> Option<i64> {
    json.get("spec")
        .and_then(|spec| spec.get("releaseId"))
        .and_then(Value::as_i64)
}

#[cfg(test)]
#[path = "sync_device_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sync_device_guard_tests.rs"]
mod guard_tests;

/// Re-read the owner and release under one installation lease after device enumeration.
pub(super) async fn prepare_broadcast(
    state: &PluginState,
    user: i64,
    id: i64,
    release: i64,
    targets: &[String],
) -> MysqlResult<()> {
    prepare_installation_on_devices(state, user, id, release, targets, true).await
}

pub(super) async fn prepare_installation_on_devices(
    state: &PluginState,
    user: i64,
    id: i64,
    release: i64,
    targets: &[String],
    reset_failures: bool,
) -> MysqlResult<()> {
    use super::write_coordination::{coordination_error, installed_write_name};
    use crate::plugins_marketplace::db::{InstalledKindRow, KIND_COLUMNS};
    // Keep the lease alive until the transaction commits or rolls back.
    let mut acquired = None;
    let result = state.mysql.with_transaction_options(
        MysqlTransactionOptions::default().with_isolation_level(MysqlIsolationLevel::ReadCommitted),
        async |tx| {
            let name = installed_write_name(tx, user, id).await?;
            let lease = &*acquired.insert(PluginWriteLease::acquire_names(
                state.redis.as_ref(), user, vec![name.clone()]
            ).await?.for_installations(vec![id]));
            let revisions = lease.read_plugin_revisions(tx).await?;
            if installed_write_name(tx,user,id).await? != name {
                return Err(coordination_error("plugin_write_conflict"));
            }
            let mut session = &mut *tx;
            let read = format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.user_id = {user} AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.is_active = true LIMIT 1");
            let row: Option<InstalledKindRow> = session.fetch_optional(read,()).await?;
            let Some(row) = row else { return Ok(()) };
            if row.name != name || row.json.0.to_value()["spec"]["releaseId"] != release {
                return Ok(());
            }
            let mut rows = wegent_plugin_store::reconcile_plugin_device_rows_for_installs_on::<_,PluginDeviceInstallationRow>(&mut session,user,Some(lease),Some(&[id])).await?;
            let index = wegent_plugin_store::plugin_device_snapshot(&mut session,user).await?;
            let mut seen = std::collections::HashSet::new();
            let desired = DesiredInstalledKind{id,json:row.json.0.to_value()};
            let mut flush = PendingFlush::default();
            for target in targets {
                let device = index.resolve_persisted_shared(user,target);
                if device.is_empty() || !seen.insert(device.clone()) { continue; }
                if super::builtin_cloud::marked_row(&row).is_some() && !index.is_cloud_shared(user,&device) { continue; }
                ensure_desired_install_pending(&mut session,user,&device,&desired,&mut rows,&mut flush,InstallIntent::Prepare { reset_failures }).await?;
            }
            flush.flush_with_guard(&mut session,&rows,Some(lease)).await?;
            let [revision] = revisions.as_slice() else {
                return Err(coordination_error("plugin_write_conflict"));
            };
            lease.commit_plugin_revision(tx,revision).await
        },
    ).await;
    if let Some(lease) = acquired {
        lease.release().await;
    }
    result
}
