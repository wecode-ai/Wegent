// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Registration-time capability follow-up.
//!
//! Source: `app/api/ws/device_namespace.py::
//! _sync_global_capabilities_to_registered_device` ->
//! `plugin_marketplace_service.reconcile_stale_installed_catalog_refs` ->
//! `plugin_device_installation_service.ensure_pending_for_device` ->
//! `device_capability_sync_service.sync_current_device_capabilities` ->
//! `_record_registration_sync_result`.
//!
//! The HTTP sync-device endpoint owns the request-scoped path in
//! [`super::sync_device`]; this module reuses its desired-state builder, route
//! resolution and result persistence for the socket-owned follow-up.

use std::time::Duration;
use tokio::time::Instant;

use serde_json::Value;

use crate::PluginState;

use super::desired_capabilities::{
    build_desired_capabilities_for_registration, capability_snapshot,
};
use super::online_route::{OnlineRouteResolution, resolve_online_route, supports_plugin_delta};
use super::record_sync_result::SyncResult;
use super::sync_device::{DESIRED_STATE_SYNC_ATTEMPTS, ack_argument, log_build_error};

/// `REGISTER_CAPABILITY_SYNC_TIMEOUT_SECONDS`: the registration-time deadline.
pub(crate) const REGISTER_CAPABILITY_SYNC_TIMEOUT_SECONDS: Duration = Duration::from_secs(120);

/// `_prepare_plugins_for_registered_device`'s outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginPreparation {
    /// Plugin coordination succeeded; the desired state includes plugins.
    Ready,
    /// The source's `PluginWriteError` category defers plugins to a later sync.
    Deferred,
    /// Any other failure aborts the best-effort follow-up.
    Failed,
}

/// Source `_prepare_plugins_for_registered_device`: reconcile catalog refs and
/// pending installs in one committed session before loading desired state.
pub async fn prepare_plugins_for_registered_device(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
) -> PluginPreparation {
    prepare_plugins_for_registered_device_until(
        state,
        user_id,
        device_id,
        Instant::now() + super::plugin_sync_protocol::WRITE_BUDGET,
    )
    .await
}

pub async fn prepare_plugins_for_registered_device_until(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    deadline: Instant,
) -> PluginPreparation {
    let outcome =
        super::sync_device::prepare_device_plugins_until(state, user_id, device_id, deadline, true)
            .await;
    match outcome {
        Ok(_) => PluginPreparation::Ready,
        Err(error) if super::write_coordination::is_plugin_write_error(&error) => {
            tracing::warn!(
                %error,
                user_id,
                device_id,
                "Plugin coordination deferred after registration; syncing Skills/MCP only"
            );
            PluginPreparation::Deferred
        }
        Err(error) => {
            tracing::error!(%error, user_id, device_id, "Registration plugin preparation failed");
            PluginPreparation::Failed
        }
    }
}

/// Source `_record_registration_sync_result`: persist the round trip in a
/// fresh committed session after the device acknowledged the snapshot.
pub async fn record_registration_sync_result(
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
) {
    let deadline = Instant::now() + super::plugin_sync_protocol::WRITE_BUDGET;
    if let Err(error) =
        record_registration_sync_result_until(state, user_id, result, deadline).await
    {
        tracing::error!(%error, user_id, device_id=result.device_id,
            "Registration capability sync result persistence failed");
    }
}

/// Share the receipt budget without cancelling a writer during lease cleanup.
pub async fn record_registration_sync_result_until(
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
    deadline: Instant,
) -> brz_mysql::MysqlResult<()> {
    super::sync_device::record_sync_result_until(state, user_id, result, None, deadline).await
}

/// One capability-sync dispatch outcome for a registration-time caller.
pub enum DispatchOutcome {
    /// The device acknowledged with the source's positional argument list.
    Ack(Value),
    /// The dispatch never reached or never answered the device; the value is
    /// the source's `str(exc)` replacement.
    Failure(&'static str),
    /// Shutdown interrupted the source's pending callback wait, so the source
    /// never produces (or persists) a sync result for this registration.
    Cancelled,
}

/// Dispatch one `device:sync_capabilities` payload to a live socket.
///
/// Registration owns the socket itself, so it delivers locally and publishes
/// the adapter message; the HTTP sync-device path keeps the process-owned
/// Redis RPC. Both share the resolve/build/retry/record pipeline below.
#[async_trait::async_trait]
pub trait CapabilityDispatch: Sync {
    async fn dispatch(
        &self,
        socket_id: &str,
        payload: &Value,
        timeout: Duration,
    ) -> DispatchOutcome;
}

/// Source `sync_current_device_capabilities` for the registration follow-up:
/// build desired state, dispatch, and reload until the snapshot is stable.
///
/// Returns `None` when a desired-state build failed (the source's outer
/// best-effort handler logs and stops); `include_plugins` chooses the payload
/// shape and whether the round trip is persisted. A device that advertises the
/// versioned plugin protocol receives a `plugin_sync` snapshot instead of the
/// legacy desired-state payload.
pub async fn sync_registration_capabilities(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    include_plugins: bool,
    dispatch: &dyn CapabilityDispatch,
) -> Option<SyncResult> {
    // `sync_current_device_capabilities`: the route is resolved once before
    // the build to negotiate the plugin protocol; the result selects the
    // versioned loader for every build and reload in this round trip.
    let versioned = include_plugins && supports_plugin_delta(state, user_id, device_id).await;
    let mut payload =
        match build_registration_payload(state, user_id, device_id, include_plugins, versioned)
            .await
        {
            Ok(payload) => payload,
            Err(()) => return None,
        };
    let mut last: Option<SyncResult> = None;
    for _attempt in 1..=DESIRED_STATE_SYNC_ATTEMPTS {
        let route = match resolve_online_route(state, user_id, device_id).await {
            Ok(OnlineRouteResolution::Ready(route)) => route,
            Ok(OnlineRouteResolution::Unavailable(reason)) => {
                return Some(snapshot_failure(device_id, &payload, versioned, reason));
            }
            Err(error) => {
                tracing::error!(?error, user_id, "registration capability route read failed");
                return None;
            }
        };
        if versioned
            && !super::plugin_sync_protocol::supports_plugin_sync_v2(
                route.online.get("runtime_features"),
            )
        {
            return Some(snapshot_failure(
                device_id,
                &payload,
                versioned,
                "Device plugin sync capability changed; retry synchronization",
            ));
        }
        if versioned
            && let Err(error) = super::plugin_sync_protocol::register_plugin_snapshot_intent(
                state, user_id, device_id, &payload,
            )
            .await
        {
            tracing::error!(
                %error,
                user_id,
                device_id,
                "plugin snapshot intent registration failed"
            );
            return Some(snapshot_failure(
                device_id,
                &payload,
                versioned,
                &error.to_string(),
            ));
        }
        let mut dispatch_payload = payload.clone();
        if let Value::Object(object) = &mut dispatch_payload {
            object.insert(
                "device_id".to_string(),
                Value::String(route.runtime_device_id),
            );
        }
        let mut result = match dispatch
            .dispatch(
                &route.socket_id,
                &dispatch_payload,
                REGISTER_CAPABILITY_SYNC_TIMEOUT_SECONDS,
            )
            .await
        {
            DispatchOutcome::Ack(args) => {
                let ack = ack_argument(&args);
                if versioned
                    && let Some(error) =
                        super::plugin_sync_protocol::validate_plugin_ack(&payload, ack)
                {
                    return Some(snapshot_failure(device_id, &payload, versioned, error));
                }
                SyncResult::from_ack(device_id, ack)
            }
            DispatchOutcome::Failure(reason) => SyncResult::failure(device_id, None, reason),
            // The process is stopping, so the source's callback wait never
            // reaches a result and nothing may be persisted.
            DispatchOutcome::Cancelled => return None,
        };
        if versioned {
            result.desired_plugin_snapshot = Some(payload.clone());
        }
        if !result.acknowledged {
            return Some(result);
        }
        let latest =
            match build_registration_payload(state, user_id, device_id, include_plugins, versioned)
                .await
            {
                Ok(payload) => payload,
                Err(()) => return None,
            };
        if capability_snapshot(&latest) == capability_snapshot(&payload) {
            return Some(result);
        }
        tracing::warn!(
            user_id,
            device_id,
            "capability desired state changed during registration sync; retrying latest snapshot"
        );
        payload = latest;
        last = Some(result);
    }
    Some(SyncResult::failure(
        device_id,
        last,
        "Capability desired state kept changing during synchronization",
    ))
}

/// One failed versioned round trip; the source keeps the desired snapshot so
/// the result recording can still fence the acknowledged generation.
fn snapshot_failure(device_id: &str, payload: &Value, versioned: bool, error: &str) -> SyncResult {
    let mut result = SyncResult::failure(device_id, None, error);
    if versioned {
        result.desired_plugin_snapshot = Some(payload.clone());
    }
    result
}

/// One registration-time desired-state build; a failure stops the follow-up.
async fn build_registration_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    include_plugins: bool,
    versioned: bool,
) -> Result<Value, ()> {
    let built = if versioned {
        super::plugin_sync_protocol::load_versioned_registration_payload(
            state,
            user_id,
            device_id,
            include_plugins,
            true,
        )
        .await
    } else {
        build_desired_capabilities_for_registration(
            &state.mysql,
            user_id,
            device_id,
            include_plugins,
        )
        .await
    };
    match built {
        Ok(payload) => Ok(payload),
        Err(error) => {
            log_build_error(user_id, &error);
            Err(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn acknowledgement_persistence_retries_metadata_conflicts() {
        let mut attempts = 0;
        super::super::plugin_sync_protocol::retry_plugin_receipt(
            Instant::now() + super::super::plugin_sync_protocol::WRITE_BUDGET,
            || {
                attempts += 1;
                std::future::ready(if attempts == 1 {
                    Err(super::super::write_coordination::coordination_error(
                        "plugin_write_conflict",
                    ))
                } else {
                    Ok(())
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(attempts, 2);
    }

    #[tokio::test]
    async fn acknowledgement_persistence_rejects_lease_failures_without_retry() {
        for (code, expected_attempts) in [
            ("plugin_write_unavailable", 1),
            ("plugin_write_lease_lost", 1),
        ] {
            let mut attempts = 0;
            let error = super::super::plugin_sync_protocol::retry_plugin_receipt(
                Instant::now() + super::super::plugin_sync_protocol::WRITE_BUDGET,
                || {
                    attempts += 1;
                    std::future::ready(Err::<(), _>(
                        super::super::write_coordination::coordination_error(code),
                    ))
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                super::super::write_coordination::plugin_write_error_code(&error),
                Some(code)
            );
            assert_eq!(attempts, expected_attempts);
        }
    }

    #[test]
    fn plugin_preparation_outcomes_are_distinct() {
        assert_ne!(PluginPreparation::Ready, PluginPreparation::Deferred);
        assert_ne!(PluginPreparation::Deferred, PluginPreparation::Failed);
    }

    #[test]
    fn registration_timeout_matches_the_source_constant() {
        assert_eq!(
            REGISTER_CAPABILITY_SYNC_TIMEOUT_SECONDS,
            Duration::from_secs(120)
        );
    }
}
