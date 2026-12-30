// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Versioned device acknowledgements and snapshot watermarks.

use std::collections::HashMap;

use brz_mysql::MysqlResult;
use serde_json::{Map, Value};

use crate::device_identity::DeviceIdentitySnapshot;
use crate::plugins_installed::desired_capabilities::load_installed_plugins_for_ids_with_devices;
use crate::plugins_installed::plugin_sync_protocol::{self, PluginSyncState};
use crate::plugins_installed::write_coordination::{business_revision, coordination_error};
use crate::plugins_marketplace::db::{InstalledKindRow, KIND_COLUMNS};
use brz_mysql::MysqlExecutor;
use wegent_plugin_store::PluginDeviceInstallationRow;

use super::{
    PendingFlush, SyncItem, SyncResult, build_failure, fetch_device_rows_for_device,
    record_desired_install, removed_failed_assignments,
};

/// `record_versioned_result`: materialize only the acknowledged generation of
/// a versioned snapshot.
///
/// Source: `app/services/device/plugin_sync_recording.py`. A generation below
/// the device's watermark, an item the device never acknowledged, or a desired
/// plugin that changed after dispatch never rewrites rows. Removed plugins
/// follow the acknowledgement's `remove` outcome, and the per-device watermark
/// advances to the snapshot's generation.
#[allow(clippy::too_many_arguments)]
pub(super) async fn record_versioned_result<Q>(
    session: &mut Q,
    user_id: i64,
    device_id: &str,
    result: &SyncResult,
    payload: &Value,
    guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
    installed_ids: Option<&[i64]>,
    devices: Option<&DeviceIdentitySnapshot>,
    initial_version: (Option<i64>, i64),
    snapshot_fence: Option<&PluginSyncState>,
    delta: bool,
) -> MysqlResult<()>
where
    Q: MysqlExecutor,
{
    let Some(metadata) = payload.get("plugin_sync") else {
        return Ok(());
    };
    let generation = metadata
        .get("generation")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let complete = metadata.get("complete") == Some(&Value::Bool(true));
    // Source `record_versioned_result` opens with `lock_plugin_sync_state` and
    // only checks the lease again at its `before_flush`/`before_commit`
    // boundaries; there is no ownership probe before this read.
    let mut sync_state = plugin_sync_protocol::lock_plugin_sync_state(session, user_id).await?;
    // Under READ COMMITTED a dispatch can advance the watermark between the
    // two reads. Return a retryable conflict before filtering stale entries,
    // even if that filter would leave no writes to trigger the commit CAS.
    if sync_state.version()? != initial_version {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let expected = expected_plugins(payload);
    let mut removed_ids = removed_plugin_ids(payload);
    let rows: Vec<PluginDeviceInstallationRow> =
        fetch_device_rows_for_device(session, user_id, device_id, installed_ids).await?;
    if complete {
        for row in &rows {
            if !expected.iter().any(|(id, _)| *id == row.installed_kind_id) {
                removed_ids.push(row.installed_kind_id);
            }
        }
    }
    let mut ids = expected.iter().map(|(id, _)| *id).collect::<Vec<_>>();
    ids.extend(removed_ids.iter().copied());
    ids.sort_unstable();
    ids.dedup();
    ids.retain(|id| installed_ids.is_none_or(|owned| owned.contains(id)));
    let (filter, id_arguments) = crate::sql_support::id_in_clause("kinds.id", &ids);
    let statement = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = \
         'InstalledPlugin' AND kinds.namespace = 'default' AND {filter} ORDER BY kinds.id"
    );
    let mut arguments = vec![crate::sql_support::StatementArg::Int(user_id)];
    arguments.extend(id_arguments);
    let installs: Vec<InstalledKindRow> = session.fetch_all(&statement, arguments).await?;
    let current = if delta {
        crate::plugins_installed::desired_capabilities::load_delta_plugins(
            session,
            user_id,
            device_id,
            &ids,
            result.device_binding.as_ref(),
            None,
        )
        .await
    } else {
        load_installed_plugins_for_ids_with_devices(
            session,
            user_id,
            device_id,
            &ids,
            devices,
            result.device_binding.as_ref(),
        )
        .await
    }
    .map_err(build_failure)?;
    let current: HashMap<i64, Value> = current
        .into_iter()
        .filter_map(|item| {
            item.get("installed_plugin_id")
                .and_then(Value::as_i64)
                .map(|id| (id, item))
        })
        .collect();
    let acknowledgements: HashMap<String, SyncItem> = result
        .plugins
        .iter()
        .map(|item| (SyncItem::text(&item.id).unwrap_or_default(), item.clone()))
        .collect();
    let mut flush = PendingFlush::default();
    let mut acknowledged = Vec::new();
    for installed in &installs {
        if generation
            < plugin_sync_protocol::plugin_snapshot_watermark(
                &sync_state.json,
                device_id,
                installed.id,
            )
        {
            continue;
        }
        let item = acknowledgements.get(&installed.id.to_string()).cloned();
        if item
            .as_ref()
            .is_some_and(|item| item.status_text() == "superseded")
        {
            continue;
        }
        let desired = current.get(&installed.id);
        let previous = expected
            .iter()
            .find(|(id, _)| *id == installed.id)
            .map(|(_, item)| item);
        if let (Some(previous), Some(desired)) = (previous, desired) {
            if stable_plugin(desired) != stable_plugin(previous) {
                continue;
            }
            acknowledged.push((device_id, installed.id, generation));
            record_desired_install(
                session, user_id, device_id, installed, result, item, &mut flush,
            )
            .await?;
        } else if removed_ids.contains(&installed.id) && desired.is_none() {
            let Some(row) = rows
                .iter()
                .find(|row| row.installed_kind_id == installed.id)
            else {
                continue;
            };
            acknowledged.push((device_id, installed.id, generation));
            if result.success
                && item
                    .as_ref()
                    .is_none_or(|item| item.status_text() == "removed")
            {
                flush.push_delete(row.id);
            } else if !result.success
                || item
                    .as_ref()
                    .is_some_and(|item| item.status_text() == "failed")
            {
                let error = result
                    .error
                    .as_deref()
                    .unwrap_or("Device rejected plugin removal");
                flush.push_update(row.id, removed_failed_assignments(row, error));
            }
        }
    }
    let mut document = sync_state.json.clone();
    plugin_sync_protocol::advance_plugin_snapshot_watermark(
        &mut document,
        device_id,
        generation,
        complete,
        &ids,
    );
    if delta {
        if let Some(guard) = guard {
            guard.check().await?;
        }
        plugin_sync_protocol::flush_acknowledgement(
            session,
            user_id,
            &mut sync_state,
            &document,
            &acknowledged,
        )
        .await?;
        return flush.flush_with_guard(session, None).await;
    }
    // Assigning the state document dirties the row even when every value is
    // unchanged, so the source's `before_flush` lease check runs before the
    // (possibly empty) flush.
    if snapshot_fence.is_some() && complete {
        plugin_sync_protocol::periodic::acknowledge(&mut document, result, payload);
    }
    let changed = document != sync_state.json;
    if let Some(fence) = snapshot_fence {
        // Source `require_snapshot_revision` pins the revision read before the
        // desired-state build; the strict flush writes the latest document
        // under that initial expected revision, so a concurrent change since
        // the fence read still fails the CAS.
        let expected = fenced_state_revision(&sync_state, fence)?;
        set_document_revision(&mut document, expected)?;
    }
    flush.assign_state(sync_state.id, user_id, &document, changed);
    if snapshot_fence.is_some() {
        // A complete reconcile's transaction commits its revision fence even
        // when the acknowledged document matches the stored one.
        flush.require_revision_fence();
    }
    flush.flush_with_guard(session, guard).await
}

/// The strict flush's expected revision for a complete reconcile.
///
/// Source `require_snapshot_revision` pins the revision read before the
/// desired-state build and `remember_sync_revision` keeps it (the later merge
/// read uses `setdefault`), so the commit CAS uses the initial value. A
/// replaced row identity aborts with the same conflict class.
pub(super) fn fenced_state_revision(
    sync_state: &PluginSyncState,
    fence: &PluginSyncState,
) -> MysqlResult<i64> {
    if sync_state.id != fence.id {
        return Err(coordination_error("plugin_write_conflict"));
    }
    business_revision(&fence.json)
}

/// Overwrite the flushed document's `spec.revision` with the expected value;
/// `write_sync_state_document` then writes `expected + 1` under that predicate.
fn set_document_revision(document: &mut Value, revision: i64) -> MysqlResult<()> {
    let Some(spec) = document.get_mut("spec").and_then(Value::as_object_mut) else {
        return Err(coordination_error("plugin_write_conflict"));
    };
    spec.insert("revision".to_string(), Value::from(revision));
    Ok(())
}

/// `payload["plugins"]` keyed by `installed_plugin_id`.
fn expected_plugins(payload: &Value) -> Vec<(i64, Value)> {
    payload
        .get("plugins")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("installed_plugin_id")
                        .and_then(Value::as_i64)
                        .map(|id| (id, item.clone()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `{item["installed_plugin_id"] for item in payload["removed_plugins"]}`.
fn removed_plugin_ids(payload: &Value) -> Vec<i64> {
    payload
        .get("removed_plugins")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("installed_plugin_id").and_then(Value::as_i64))
                .collect()
        })
        .unwrap_or_default()
}

/// Compare dispatch and reload projections without generated download fields.
/// For a package-free plugin, HTTP omits the checksum while the socket payload
/// carries null. Normalize only that difference, after protocol validation.
pub(super) fn stable_plugin(plugin: &Value) -> Value {
    let Value::Object(object) = plugin else {
        return plugin.clone();
    };
    let mut projected = Map::new();
    for (key, value) in object {
        if matches!(key.as_str(), "download_path" | "download_url_expires_at")
            || (key == "checksum" && value.is_null() && !object.contains_key("download_path"))
        {
            continue;
        }
        projected.insert(key.clone(), value.clone());
    }
    Value::Object(projected)
}
