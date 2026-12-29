// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist unversioned receipts after ownership, routing, and account fences.
use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) async fn record<Q: MysqlExecutor>(
    session: &mut Q,
    user_id: i64,
    canonical_id: &str,
    result: &SyncResult,
    guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
    installed_ids: Option<&[i64]>,
    devices: Option<&DeviceIdentitySnapshot>,
    snapshot_fence: Option<&crate::plugins_installed::plugin_sync_protocol::PluginSyncState>,
) -> MysqlResult<()> {
    let binding = result.device_binding.as_ref();
    let mut installs: Vec<InstalledKindRow> = match installed_ids {
        None => {
            session
                .fetch_all(DESIRED_INSTALLS_QUERY, (user_id,))
                .await?
        }
        Some([]) => Vec::new(),
        Some([id]) => {
            let base = DESIRED_INSTALLS_QUERY.replacen('?', &user_id.to_string(), 1);
            session
                .fetch_all(format!("{base} AND kinds.id IN ({id})"), ())
                .await?
        }
        Some(ids) => {
            let (filter, id_arguments) = crate::sql_support::id_in_clause("kinds.id", ids);
            let statement = format!("{DESIRED_INSTALLS_QUERY} AND {filter}");
            let mut arguments = vec![crate::sql_support::StatementArg::Int(user_id)];
            arguments.extend(id_arguments);
            session.fetch_all(statement, arguments).await?
        }
    };
    let hidden = crate::plugins_installed::builtin_cloud::hidden_for_target(
        session,
        user_id,
        canonical_id,
        installs
            .iter()
            .filter_map(crate::plugins_installed::builtin_cloud::marked_row)
            .collect(),
        binding,
        devices,
    )
    .await?;
    installs.retain(|row| !hidden.contains(&row.id));
    // Source `current_legacy_plugin_ids` fences a legacy acknowledgement: only
    // installs whose desired payload is byte-identical to the one dispatched
    // may be rewritten. The fence re-loads that payload by the dispatched
    // installed ids, so this read is a required member of the result session
    // (`_load_installed_plugins(only_ids=...)`).
    let confirmed = match &result.desired_plugin_snapshot {
        Some(snapshot) => Some(
            current_legacy_plugin_ids(
                session,
                user_id,
                canonical_id,
                snapshot,
                installed_ids,
                devices,
                binding,
            )
            .await?,
        ),
        None => None,
    };
    let mut flush = PendingFlush::default();
    let plugin_results: Vec<(i64, SyncItem)> = result
        .plugins
        .iter()
        .filter_map(|item| item.id.as_i64().map(|id| (id, item.clone())))
        .filter(|(id, _)| !hidden.contains(id))
        .collect();
    // Source `_record_removed_installs` receives `set(plugin_results)`: a
    // reported plugin item acknowledges its install attempt even when a newer
    // uninstall already removed it from the desired set.
    let retained_ids: Vec<i64> = installs
        .iter()
        .map(|installed| installed.id)
        .chain(plugin_results.iter().map(|(id, _)| *id))
        .collect();
    record_removed_installs(
        session,
        user_id,
        canonical_id,
        result,
        &retained_ids,
        &mut flush,
        installed_ids,
    )
    .await?;
    for installed in &installs {
        // Source: `if confirmed is not None and installed.id not in confirmed:
        // continue` — an install whose payload drifted since dispatch is not
        // rewritten by this acknowledgement.
        if confirmed
            .as_ref()
            .is_some_and(|confirmed| !confirmed.contains(&installed.id))
        {
            continue;
        }
        let item = plugin_results
            .iter()
            .find(|(id, _)| *id == installed.id)
            .map(|(_, item)| item.clone());
        record_desired_install(
            session,
            user_id,
            canonical_id,
            installed,
            result,
            item,
            &mut flush,
        )
        .await?;
    }
    // Source `record_reconciliation_result` assigns the state document back
    // (`state.json = deepcopy(state.json)`) after the device recording, so a
    // complete snapshot's single commit flush emits the strict revision CAS.
    // This flush is the only state writer on the legacy acknowledgement path.
    if let Some(state) = snapshot_fence {
        flush.assign_state(state.id, user_id, &state.json, false);
        flush.require_revision_fence();
    }
    // Source `before_flush`: one ownership check covers the session's single
    // dirty flush, before any of the collected DELETE/UPDATE/INSERT statements
    // reaches the database. The caller fences the installation revisions before commit.
    flush.flush_with_guard(session, guard).await
}

/// `current_legacy_plugin_ids`: fence a legacy acknowledgement with the exact
/// payload dispatched before the RPC.
///
/// Only installs whose current desired payload equals the dispatched one are
/// confirmed; an install that changed while the device was acknowledging is
/// left to the next sync. The read is `_load_installed_plugins(only_ids=...)`
/// over the dispatched installed ids, in the order the payload lists them.
async fn current_legacy_plugin_ids<Q: MysqlExecutor>(
    session: &mut Q,
    user_id: i64,
    device_id: &str,
    snapshot: &Value,
    installed_ids: Option<&[i64]>,
    devices: Option<&DeviceIdentitySnapshot>,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> MysqlResult<std::collections::HashSet<i64>> {
    let mut expected: Vec<(i64, &Value)> = Vec::new();
    for item in snapshot
        .get("plugins")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        if let Some(id) = item.get("installed_plugin_id").and_then(Value::as_i64)
            && installed_ids.is_none_or(|owned| owned.contains(&id))
        {
            expected.push((id, item));
        }
    }
    let only_ids: Vec<i64> = {
        let mut ids: Vec<i64> = expected.iter().map(|(id, _)| *id).collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    };
    if installed_ids.is_some() && only_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }
    let current = if devices.is_none() && matches!(installed_ids, Some([_])) {
        crate::plugins_installed::desired_capabilities::load_delta_plugins(
            session, user_id, device_id, &only_ids, binding, None,
        )
        .await
    } else {
        crate::plugins_installed::desired_capabilities::load_installed_plugins_for_ids_with_devices(
            session, user_id, device_id, &only_ids, devices, binding,
        )
        .await
    }
    .map_err(build_failure)?;
    Ok(current
        .iter()
        .filter_map(|item| {
            let id = item.get("installed_plugin_id").and_then(Value::as_i64)?;
            let dispatched = expected
                .iter()
                .find(|(expected_id, _)| *expected_id == id)
                .map(|(_, item)| *item)?;
            (stable_plugin(item) == stable_plugin(dispatched)).then_some(id)
        })
        .collect())
}
