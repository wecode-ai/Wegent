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

use brz_mysql::FromMysqlRow;
use serde_json::Value;

use crate::PluginState;

use super::desired_capabilities::capability_snapshot;
use super::online_route::{OnlineRouteResolution, resolve_online_route};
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
    let outcome = super::plugin_sync_protocol::retry_plugin_receipt(deadline, || {
        prepare_registration_plugins(state, user_id, device_id, deadline)
    })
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

async fn prepare_registration_plugins(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    deadline: Instant,
) -> brz_mysql::MysqlResult<()> {
    // Catalog repair and pending device rows share the selected installation
    // leases and commit their parent revisions in one short transaction.
    let started = Instant::now();
    ensure_registration_state(state, user_id, deadline)
        .await
        .inspect_err(|error| {
            super::write_coordination::log_write_stage_error(
                error,
                user_id,
                "registration_prepare",
                "sync_state",
                started,
                Some(deadline),
            );
        })?;
    let started = Instant::now();
    let mut lease = super::write_coordination::PluginWriteLease::acquire_installed_until(
        &state.mysql,
        state.redis.as_ref(),
        user_id,
        None,
        deadline,
    )
    .await
    .inspect_err(|error| {
        super::write_coordination::log_write_stage_error(
            error,
            user_id,
            "registration_prepare",
            "installation_acquire",
            started,
            Some(deadline),
        );
    })?;
    lease.deadline = lease.deadline.min(deadline);
    let started = Instant::now();
    let outcome = tokio::time::timeout_at(
        deadline,
        state.mysql.with_transaction_options(
            brz_mysql::MysqlTransactionOptions::default()
                .with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted),
            async |transaction| {
                let mut session = &mut *transaction;
                let revisions = lease.read_plugin_revisions(&mut *session).await?;
                lease.verify_owned().await?;
                let changed = super::catalog_reconcile::reconcile_installed_catalog_refs(
                    &mut session,
                    state.redis.as_ref(),
                    &state.entity_resolvers,
                    user_id,
                    lease.installation_ids(),
                )
                .await?;
                // `ensure_pending_for_device` enters
                // `reconcile_plugin_device_rows`, whose reentrant acquire only
                // checks ownership again (no second SET).
                lease.verify_owned().await?;
                super::sync_device::ensure_pending_for_installs(
                    &mut session,
                    user_id,
                    device_id,
                    Some(&lease),
                    lease.installation_ids(),
                )
                .await?;
                if changed > 0 {
                    super::plugin_sync_protocol::touch_desired_state(&mut session, user_id).await?;
                }
                lease
                    .commit_plugin_revisions(&mut *session, revisions)
                    .await
            },
        ),
    )
    .await
    .unwrap_or_else(|_| {
        Err(super::write_coordination::coordination_error(
            "plugin_write_busy",
        ))
    });
    if let Err(error) = &outcome {
        super::write_coordination::log_write_stage_error(
            error,
            user_id,
            "registration_prepare",
            "catalog_pending_transaction",
            started,
            Some(deadline),
        );
    }
    lease.release().await;
    outcome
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
    ensure_registration_state(state, user_id, deadline).await?;
    #[derive(FromMysqlRow)]
    struct InstallationId {
        id: i64,
    }
    let installations: Vec<InstallationId> = tokio::time::timeout_at(deadline, state.mysql.fetch_all(
        "SELECT kinds.id FROM kinds WHERE kinds.user_id=? AND kinds.kind='InstalledPlugin' AND kinds.namespace='default' AND (kinds.is_active=true OR EXISTS (SELECT 1 FROM plugin_device_installations WHERE user_id=? AND installed_kind_id=kinds.id)) ORDER BY kinds.id",
        (user_id, user_id),
    )).await.unwrap_or_else(|_| Err(super::write_coordination::coordination_error("plugin_write_busy")))?;
    // The MySQL pool bounds transaction concurrency; lease waits own no pool
    // slot. Poll all receipts so a contended plugin cannot consume its peers'
    // shared budget. join_all also drains cleanup after individual failures.
    let writes = installations.iter().map(|installed| async {
        let outcome = super::plugin_sync_protocol::retry_plugin_receipt(deadline, || {
            persist_registration_result(state, user_id, result, installed.id, deadline)
        })
        .await;
        (installed.id, outcome)
    });
    let mut failure = None;
    for (installed_id, outcome) in futures_util::future::join_all(writes).await {
        if let Err(error) = outcome {
            tracing::error!(%error, user_id, installed_id, device_id=result.device_id,
                "Registration plugin acknowledgement remains pending");
            failure = Some(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

async fn ensure_registration_state(
    state: &PluginState,
    user_id: i64,
    deadline: Instant,
) -> brz_mysql::MysqlResult<()> {
    // Pool waits share the budget too. No installation lease is held here;
    // uncertain first initialization retains its bootstrap fence until expiry.
    tokio::time::timeout_at(
        deadline,
        super::plugin_sync_protocol::ensure_sync_state(&state.mysql, state.redis.as_ref(), user_id),
    )
    .await
    .unwrap_or_else(|_| {
        Err(super::write_coordination::coordination_error(
            "plugin_write_busy",
        ))
    })
}

async fn persist_registration_result(
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
    installed_id: i64,
    deadline: Instant,
) -> brz_mysql::MysqlResult<()> {
    // A complete ACK still commits one installation at a time. Other plugins
    // stay writable while this one waits for a foreground writer. Each retry
    // revalidates current state without replaying the executed device RPC.
    let mut lease = super::write_coordination::PluginWriteLease::acquire_installed_until(
        &state.mysql,
        state.redis.as_ref(),
        user_id,
        Some(&[installed_id]),
        deadline,
    )
    .await?;
    lease.deadline = lease.deadline.min(deadline);
    let outcome = tokio::time::timeout_at(
        deadline,
        state.mysql.with_transaction_options(
            brz_mysql::MysqlTransactionOptions::default()
                .with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted),
            async |transaction| {
                let mut session = &mut *transaction;
                // Wait for this installation before the ACK locks shared account state.
                // Both the revision and receipt roll back if the write loses its lease.
                let revisions = lease.read_plugin_revisions(&mut *session).await?;
                lease
                    .commit_plugin_revisions(&mut *session, revisions)
                    .await?;
                super::record_sync_result::record_device_sync_result_for_installs(
                    &mut session,
                    user_id,
                    result,
                    Some(&lease),
                    lease.installation_ids(),
                )
                .await?;
                lease.verify_owned().await
            },
        ),
    )
    .await
    .unwrap_or_else(|_| {
        Err(super::write_coordination::coordination_error(
            "plugin_write_busy",
        ))
    });
    lease.release().await;
    outcome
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
    // Reuse the resolved record identity for snapshot projection: a Runtime
    // alias need not equal its Device name, including before its first receipt.
    let (versioned, binding) = if include_plugins {
        let route = match resolve_online_route(state, user_id, device_id).await {
            Ok(OnlineRouteResolution::Ready(route)) => route,
            Ok(OnlineRouteResolution::Unavailable(reason)) => {
                return Some(SyncResult::failure(device_id, None, reason));
            }
            Err(error) => {
                tracing::error!(?error, user_id, "registration capability route read failed");
                return None;
            }
        };
        (
            super::plugin_sync_protocol::supports_plugin_sync_v2(
                route.online.get("runtime_features"),
            ),
            Some(route.binding),
        )
    } else {
        (false, None)
    };
    let snapshot_device_id = binding
        .as_ref()
        .map_or(device_id, |binding| binding.canonical_id());
    let mut payload = match build_registration_payload(
        state,
        user_id,
        snapshot_device_id,
        include_plugins,
        versioned,
        binding.as_ref(),
    )
    .await
    {
        Ok(payload) => payload,
        Err(()) => return None,
    };
    let mut last: Option<SyncResult> = None;
    for _attempt in 1..=DESIRED_STATE_SYNC_ATTEMPTS {
        // Payload preparation can span a reconnect; dispatch only to a fresh socket.
        let route = match resolve_online_route(state, user_id, device_id).await {
            Ok(OnlineRouteResolution::Ready(route)) => route,
            Ok(OnlineRouteResolution::Unavailable(reason)) => {
                return Some(snapshot_failure(
                    device_id,
                    &payload,
                    versioned,
                    reason,
                    binding.as_ref(),
                ));
            }
            Err(error) => {
                tracing::error!(?error, user_id, "registration capability route read failed");
                return None;
            }
        };
        if binding
            .as_ref()
            .is_some_and(|binding| binding != &route.binding)
        {
            return Some(snapshot_failure(
                device_id,
                &payload,
                versioned,
                "Device binding changed; retry synchronization",
                binding.as_ref(),
            ));
        }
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
                binding.as_ref(),
            ));
        }
        if versioned
            && let Err(error) = super::plugin_sync_protocol::register_plugin_snapshot_intent(
                state,
                user_id,
                device_id,
                &payload,
                binding.as_ref(),
            )
            .await
        {
            tracing::error!(
                %error,
                user_id,
                device_id = %snapshot_device_id,
                "plugin snapshot intent registration failed"
            );
            return Some(snapshot_failure(
                device_id,
                &payload,
                versioned,
                &error.to_string(),
                binding.as_ref(),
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
                    return Some(snapshot_failure(
                        device_id,
                        &payload,
                        versioned,
                        error,
                        binding.as_ref(),
                    ));
                }
                SyncResult::from_ack(device_id, ack).with_binding(binding.as_ref())
            }
            DispatchOutcome::Failure(reason) => {
                SyncResult::failure(device_id, None, reason).with_binding(binding.as_ref())
            }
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
        let latest = match build_registration_payload(
            state,
            user_id,
            snapshot_device_id,
            include_plugins,
            versioned,
            binding.as_ref(),
        )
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
    Some(
        SyncResult::failure(
            device_id,
            last,
            "Capability desired state kept changing during synchronization",
        )
        .with_binding(binding.as_ref()),
    )
}

/// One failed versioned round trip; the source keeps the desired snapshot so
/// the result recording can still fence the acknowledged generation.
fn snapshot_failure(
    device_id: &str,
    payload: &Value,
    versioned: bool,
    error: &str,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> SyncResult {
    let mut result = SyncResult::failure(device_id, None, error).with_binding(binding);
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
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> Result<Value, ()> {
    let built = if versioned {
        super::plugin_sync_protocol::load_versioned_registration_payload(
            state,
            user_id,
            device_id,
            include_plugins,
            true,
            binding,
        )
        .await
    } else {
        super::desired_capabilities::build_desired_capabilities_for_registration_on(
            &mut &state.mysql,
            user_id,
            device_id,
            include_plugins,
            binding,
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
