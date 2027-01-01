// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Post-commit convergence for a local marketplace install, including an operation retry.
pub(super) mod routes;
use super::{
    desired_capabilities::capability_snapshot,
    online_route::{Destination, OnlineRouteResolution},
    plugin_sync_protocol::{
        VersionedSnapshotKind, WRITE_BUDGET, load_versioned_payload, supports_plugin_sync_v2,
    },
    sync_device::{self, DESIRED_STATE_SYNC_ATTEMPTS, SYNC_TIMEOUT_SECONDS},
};
use crate::{
    PluginState, device_identity,
    http_compat::FastApiError,
    plugins_marketplace::db::{InstalledKindRow, KIND_COLUMNS},
};
use brz_mysql::{MysqlIsolationLevel, MysqlResult, MysqlTransaction, MysqlTransactionOptions};
use serde_json::Value;
use std::collections::HashSet;
use tokio::time::Instant;
use wegent_devices::devices::list_devices_with_presence;

pub(super) fn schedule(
    state: &PluginState,
    user: i64,
    plugin: &Value,
    source: Option<String>,
) -> Result<(), FastApiError> {
    let label = &plugin["metadata"]["labels"]["id"];
    let id = label
        .as_i64()
        .or_else(|| label.as_str()?.parse().ok())
        .ok_or_else(FastApiError::unhandled)?;
    schedule_id(state, user, id, source);
    Ok(())
}

pub(super) fn schedule_id(state: &PluginState, user: i64, id: i64, source: Option<String>) {
    let state = state.clone();
    tokio::spawn(async move {
        if let Err(error) = broadcast(&state, user, id, source.as_deref()).await {
            tracing::warn!(%error,user,id,"cloud plugin sync deferred after local intent");
        }
    });
}

async fn broadcast(
    state: &PluginState,
    user: i64,
    id: i64,
    source: Option<&str>,
) -> MysqlResult<()> {
    let Some(devices) = state.devices.as_ref() else {
        return Ok(());
    };
    let read = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.user_id = {user} AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'"
    );
    let Some(installed) = state
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| tx.fetch_optional::<_, _, InstalledKindRow>(read, ()).await,
        )
        .await?
    else {
        return Ok(());
    };
    if !installed.is_active {
        return Ok(());
    }
    let source = if let Some(raw) = source.filter(|s| !s.is_empty()) {
        match routes::source(&mut &state.mysql, user, raw).await? {
            Some(logical) => Some(logical),
            None => {
                let rows: Vec<device_identity::DeviceKindRow> = state
                    .mysql
                    .fetch_all(device_identity::kinds_device_query(user), ())
                    .await?;
                if rows.iter().any(|r| {
                    device_identity::runtime_device_id(r) == raw
                        || device_identity::device_identity_ids(r)
                            .iter()
                            .any(|v| v == raw)
                }) {
                    return Ok(());
                }
                None
            }
        }
    } else {
        None
    };
    let user_id = i32::try_from(user)
        .map_err(|_| super::write_coordination::coordination_error("invalid_user_id"))?;
    let list = |include_offline| async move {
        list_devices_with_presence(devices, user_id, None, include_offline)
            .await
            .map_err(|_| super::write_coordination::coordination_error("device_list_unavailable"))
    };
    if let Some(release) = installed.json.0.to_value()["spec"]["releaseId"].as_i64() {
        let mut ids: Vec<_> = list(true)
            .await?
            .iter()
            .map(|d| d.execution_target_id().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(source) = &source {
            // Resolve the initiating alias separately. Snapshot keys belong to
            // persisted destinations and have different ambiguity rules.
            let excluded = match device_identity::resolve_runtime_route_identity_on(
                &mut &state.mysql,
                user,
                source,
            )
            .await?
            {
                Some(identity) if identity.device_type == device_identity::DeviceType::App => {
                    identity.runtime_device_id
                }
                Some(identity) => identity.logical_device_id,
                None => source.trim().to_owned(),
            };
            let index =
                wegent_plugin_store::plugin_device_snapshot(&mut &state.mysql, user).await?;
            ids.retain(|s| index.resolve_persisted_shared(user, s) != excluded);
        }
        if !ids.is_empty() {
            sync_device::prepare_broadcast(state, user, id, release, &ids).await?;
        }
    }
    broadcast_others(state, user, id, source).await
}

/// Legacy installs have already prepared desired state and synced the current
/// device. Only resolve the remaining online destinations in this phase.
pub(super) async fn broadcast_others(
    state: &PluginState,
    user: i64,
    id: i64,
    source: Option<String>,
) -> MysqlResult<()> {
    let Some(devices) = state.devices.as_ref() else {
        return Ok(());
    };
    let user_id = i32::try_from(user)
        .map_err(|_| super::write_coordination::coordination_error("invalid_user_id"))?;
    let online = list_devices_with_presence(devices, user_id, None, false)
        .await
        .map_err(|_| super::write_coordination::coordination_error("device_list_unavailable"))?;
    let mut excluded = HashSet::new();
    if let Some(raw) = source {
        let Some(current) = routes::source(&mut &state.mysql, user, &raw).await? else {
            return Ok(());
        };
        excluded.insert(raw);
        excluded.insert(current.clone());
        if let Some((_, route)) = routes::route(&mut &state.mysql, user, &current).await? {
            excluded.insert(route.runtime_device_id);
        }
    }
    let mut targets = Vec::new();
    for item in &online {
        let target = item.execution_target_id();
        if target.is_empty() || excluded.contains(target) {
            continue;
        }
        if let Some((_, route)) = routes::route(&mut &state.mysql, user, target).await? {
            add_target(
                &mut targets,
                &excluded,
                &route.runtime_device_id,
                route.logical_device_id,
            );
        }
    }
    // Source schedules one independent delivery per logical device. A slow
    // acknowledgement on one device must not prevent sending to the others.
    let deliveries = targets.into_iter().map(|target| async move {
        if deliver(state, user, id, &target).await.is_err() {
            tracing::warn!(user, id, "device did not receive plugin change");
        }
    });
    futures_util::future::join_all(deliveries).await;
    Ok(())
}

pub(super) async fn deliver(
    state: &PluginState,
    user: i64,
    id: i64,
    device: &str,
) -> Result<(), FastApiError> {
    sync_destination(state, user, id, device, Destination::Persisted)
        .await
        .map(|_| ())
}

pub(super) async fn sync_one_plugin(
    state: &PluginState,
    user: i64,
    id: i64,
    device: &str,
) -> Result<Option<super::record_sync_result::SyncResult>, FastApiError> {
    sync_destination(state, user, id, device, Destination::Current).await
}

pub(super) async fn deliver_bound(
    state: &PluginState,
    user: i64,
    id: i64,
    binding: &device_identity::DeviceBinding,
) -> Result<(), FastApiError> {
    sync_destination(
        state,
        user,
        id,
        binding.canonical_id(),
        Destination::Bound(binding),
    )
    .await
    .map(|_| ())
}

fn merge_payload(plugins: Vec<Value>) -> Value {
    let mut payload = serde_json::json!({"mode":"merge","skills":[]});
    if !plugins.is_empty() {
        payload["plugins"] = Value::Array(plugins);
    }
    payload
}

async fn sync_destination(
    state: &PluginState,
    user: i64,
    id: i64,
    device: &str,
    destination: Destination<'_>,
) -> Result<Option<super::record_sync_result::SyncResult>, FastApiError> {
    let Some(result) = dispatch(state, user, id, device, destination).await? else {
        return Ok(None);
    };
    record_delivery(state, user, id, destination, &result)
        .await
        .map_err(super::write_coordination::http_error)?;
    Ok(Some(result))
}

pub(super) async fn dispatch(
    state: &PluginState,
    user: i64,
    id: i64,
    device: &str,
    destination: Destination<'_>,
) -> Result<Option<super::record_sync_result::SyncResult>, FastApiError> {
    let resolution = destination.resolve(state, user, device).await?;
    let route = match resolution {
        OnlineRouteResolution::Ready(route) => Some(route),
        OnlineRouteResolution::Unavailable(_) if destination != Destination::Current => {
            return Ok(None);
        }
        OnlineRouteResolution::Unavailable(_) => None,
    };
    let binding = route.as_ref().map(|r| &r.binding);
    let versioned = route
        .as_ref()
        .is_some_and(|r| supports_plugin_sync_v2(r.online.get("runtime_features")));
    let result = if !versioned {
        if destination == Destination::Current {
            let plugins = super::desired_capabilities::load_installed_plugins_for_ids(
                &mut &state.mysql,
                user,
                device,
                &[id],
                binding,
            )
            .await
            .map_err(|err| {
                sync_device::log_build_error(user, &err);
                FastApiError::unhandled()
            })?;
            sync_device::sync_device_payload(
                state,
                user,
                device,
                &merge_payload(plugins),
                None,
                SYNC_TIMEOUT_SECONDS,
                binding,
            )
            .await?
        } else {
            sync_device::sync_latest_on_route(state, user, device, destination).await?
        }
    } else {
        let load = |dispatch: bool| async move {
            let clock = super::desired_capabilities::DispatchClock::new();
            let dispatch = dispatch.then_some(&clock);
            load_versioned_payload(
                state,
                user,
                device,
                VersionedSnapshotKind::Delta { id, dispatch },
                false,
                if matches!(destination, Destination::Bound(_)) {
                    binding
                } else {
                    None
                },
            )
            .await
            .map_err(|err| {
                sync_device::log_build_error(user, &err);
                FastApiError::unhandled()
            })
        };
        let mut result = None;
        for _ in 0..DESIRED_STATE_SYNC_ATTEMPTS {
            let payload = load(true).await?;
            let reply = sync_device::sync_routed_payload(
                state,
                user,
                device,
                &payload,
                None,
                SYNC_TIMEOUT_SECONDS,
                binding,
                destination,
            )
            .await?;
            if !reply.acknowledged
                || (capability_snapshot(&load(false).await?) == capability_snapshot(&payload)
                    && !reply
                        .plugins
                        .iter()
                        .any(|p| p.status.as_str() == Some("superseded")))
            {
                result = Some(reply);
                break;
            }
        }
        result.ok_or_else(FastApiError::unhandled)?
    };
    Ok(Some(result))
}

pub(super) async fn record_delivery(
    state: &PluginState,
    user: i64,
    id: i64,
    destination: Destination<'_>,
    result: &super::record_sync_result::SyncResult,
) -> MysqlResult<()> {
    if destination != Destination::Current
        && result
            .desired_plugin_snapshot
            .as_ref()
            .is_some_and(|p| p["mode"] == "replace" && p.get("plugin_sync").is_none())
    {
        super::record_sync_result::delta::record_replacement(state, user, result).await?;
    } else if result
        .desired_plugin_snapshot
        .as_ref()
        .is_some_and(|p| p["scope"] == "plugin_delta" && p.get("plugin_sync").is_some())
    {
        super::record_sync_result::delta::record(state, user, id, result).await?;
    } else {
        sync_device::record_sync_result_until(
            state,
            user,
            result,
            Some(&[id]),
            Instant::now() + WRITE_BUDGET,
        )
        .await?;
    }
    Ok(())
}

fn add_target(
    targets: &mut Vec<String>,
    excluded: &HashSet<String>,
    runtime: &str,
    logical: String,
) {
    if !excluded.contains(runtime) && !excluded.contains(&logical) && !targets.contains(&logical) {
        targets.push(logical);
    }
}

#[test]
fn broadcast_skips_initiator_aliases_and_preserves_unique_target_order() {
    let mut targets = Vec::new();
    let excluded = HashSet::from(["source".to_string(), "source-runtime".to_string()]);
    for (runtime, logical) in [
        ("source-runtime", "alias"),
        ("runtime", "source"),
        ("b", "b"),
        ("a", "a"),
        ("second", "b"),
    ] {
        add_target(&mut targets, &excluded, runtime, logical.to_string());
    }
    assert_eq!(targets, ["b", "a"]);
}

#[test]
fn current_device_merge_does_not_replace_unrelated_capabilities() {
    use serde_json::json;
    let item = json!({"installed_plugin_id":42});
    assert_eq!(
        merge_payload(vec![item.clone()]),
        json!({"mode":"merge","skills":[],"plugins":[item]})
    );
    assert_eq!(
        merge_payload(Vec::new()),
        json!({"mode":"merge","skills":[]})
    );
}
