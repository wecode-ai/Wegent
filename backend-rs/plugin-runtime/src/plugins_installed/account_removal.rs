// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist deletion work alongside the account change and dispatch only after commit.
use super::*;
use crate::device_identity::{
    DeviceIdentitySnapshot, DeviceKindRow, DeviceType, KINDS_DEVICE_QUERY, identity_from_device,
};
use crate::plugins_installed::{marketplace_broadcast::routes, removal_sync};
use crate::plugins_marketplace::db::DEVICE_COLUMNS;
use chrono::Local;
use std::collections::{HashMap, HashSet};
use wegent_plugin_store::PluginDeviceInstallationRow;

pub(super) async fn excluded(
    state: &PluginState,
    user: i64,
    request: &Mutation,
) -> Result<Option<String>, FastApiError> {
    let Some(source) = request.source.as_deref() else {
        return Ok(None);
    };
    let missing = || FastApiError::not_found("Device not found");
    let target = request
        .device
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(missing)?;
    let source = routes::source(&mut &state.mysql, user, source)
        .await
        .map_err(error)?
        .ok_or_else(missing)?;
    if routes::source(&mut &state.mysql, user, target)
        .await
        .map_err(error)?
        .as_deref()
        != Some(&source)
    {
        return Err(missing());
    }
    let snapshot = wegent_plugin_store::plugin_device_snapshot(&mut &state.mysql, user)
        .await
        .map_err(error)?;
    Ok(Some(snapshot.resolve_shared(user, &source)))
}

pub(super) fn destinations(rows: &[DeviceKindRow], cloud_only: bool) -> Vec<String> {
    rows.iter()
        .filter_map(|row| {
            let identity = identity_from_device(row);
            if cloud_only
                && !matches!(
                    row.json["spec"]["deviceType"].as_str(),
                    Some("cloud" | "remote")
                )
            {
                return None;
            }
            let id = match identity {
                Some(route) if route.device_type == DeviceType::App => route.runtime_device_id,
                Some(route) => route.logical_device_id,
                None => row.name.trim().to_string(),
            };
            (!id.is_empty()).then_some(id)
        })
        .collect()
}

pub(super) async fn stage(
    tx: &mut MysqlTransactionService,
    user: i64,
    id: i64,
    doc: &Value,
) -> MysqlResult<()> {
    let devices: Vec<DeviceKindRow> = tx.fetch_all(KINDS_DEVICE_QUERY, (user,)).await?;
    let targets = destinations(
        &devices,
        doc["spec"]["sourcePayload"]["builtinCloud"] == true,
    );
    let index = DeviceIdentitySnapshot::from_devices_by_user(HashMap::from([(user, devices)]));
    let mut rows:Vec<PluginDeviceInstallationRow>=tx.fetch_all(format!(
        "SELECT {DEVICE_COLUMNS} FROM plugin_device_installations WHERE plugin_device_installations.user_id = ? AND plugin_device_installations.installed_kind_id = ?"
    ),(user,id)).await?;
    let mut existing: HashSet<_> = rows
        .iter()
        .map(|row| index.resolve_persisted_shared(user, &row.device_id))
        .collect();
    for device in targets {
        if existing.insert(device.clone()) {
            let now = Local::now();
            tx.execute("INSERT INTO plugin_device_installations (installed_kind_id, user_id, device_id, desired_release_id, actual_release_id, state, error_code, error_message, attempt_count, last_sync_at, updated_at) VALUES (?, ?, ?, 0, 0, 'uninstalling', '', '', 0, '1970-01-01 00:00:00', ?)",(id,user,device,now.naive_local())).await?;
        }
    }
    rows.sort_by_key(|row| row.id);
    for row in rows {
        if row.state != "uninstalling"
            || !row.error_code.is_empty()
            || !row.error_message.is_empty()
        {
            let now = Local::now();
            tx.execute("UPDATE plugin_device_installations SET state='uninstalling', error_code='', error_message='', updated_at=? WHERE plugin_device_installations.id = ?",(now.naive_local(),row.id)).await?;
        }
    }
    Ok(())
}

pub(in crate::plugins_installed::marketplace_install::local_mutation) fn schedule(
    app: &PluginState,
    user: i64,
    id: i64,
    excluded: Option<String>,
    local: bool,
) {
    let app = app.clone();
    tokio::spawn(async move {
        if drain(&app, user, id, excluded.as_deref(), local)
            .await
            .is_err()
        {
            tracing::warn!(user, id, "pending plugin removal deferred to heartbeat");
        }
    });
}

pub(super) async fn drain(
    app: &PluginState,
    user: i64,
    id: i64,
    excluded: Option<&str>,
    local: bool,
) -> MysqlResult<()> {
    if local && protocol::retry_reconciliation_receipt(|| prepare_local(app, user, id)).await? {
        marketplace_broadcast::schedule_id(app, user, id, None);
        return Ok(());
    }
    let work = removal_sync::due(&app.mysql, user, true).await?;
    if work.is_empty() {
        return Ok(());
    }
    let snapshot = wegent_plugin_store::plugin_device_snapshot(&mut &app.mysql, user).await?;
    let mut targets = std::collections::BTreeMap::<String, std::collections::BTreeSet<i64>>::new();
    for (device, installed) in work {
        let target = snapshot.resolve_persisted_shared(user, &device);
        if Some(target.as_str()) != excluded {
            targets.entry(target).or_default().insert(installed);
        }
    }
    futures_util::future::join_all(targets.into_iter().map(|(target, ids)| async move {
        for installed in ids {
            if marketplace_broadcast::deliver(app, user, installed, &target)
                .await
                .is_err()
            {
                tracing::warn!(user, installed, "plugin removal deferred to heartbeat");
            }
        }
    }))
    .await;

    Ok(())
}

/// A reinstall can win after a local uninstall commits. Check ownership and
/// activity again under the installation lease before queuing device cleanup.
async fn prepare_local(app: &PluginState, user: i64, id: i64) -> MysqlResult<bool> {
    let mut held = None;
    let outcome = app
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                let name = installed_write_name(tx, user, id).await?;
                let lease = held.insert(
                    PluginWriteLease::acquire_names(app.redis.as_ref(), user, vec![name]).await?,
                );
                let revisions = lease.install_revisions(tx).await?;
                let row: Option<InstalledKindRow> = tx
                    .fetch_optional(
                        CURRENT_RESULT_QUERY.replace("{cols}", KIND_COLUMNS),
                        (id, user),
                    )
                    .await?;
                let Some(row) = row else { return Ok(false) };
                if row.is_active {
                    return Ok(true);
                }
                if !lease.owns_name(&row.name) || !revisions.iter().any(|r| r.id == id) {
                    return Err(conflict());
                }
                lease.verify_owned().await?;
                stage(tx, user, id, &row.json.0.to_value()).await?;
                lease.commit_plugin_revisions(tx, revisions).await?;
                Ok(false)
            },
        )
        .await;
    if let Some(lease) = held {
        lease.release().await
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn builtin_cloud_does_not_materialize_on_local_hosts() {
        let rows = vec![
            DeviceKindRow {
                id: 1,
                name: "local".into(),
                json: json!({"spec":{"deviceType":"local"}}),
            },
            DeviceKindRow {
                id: 2,
                name: "remote".into(),
                json: json!({"spec":{"deviceType":"remote"}}),
            },
        ];
        assert_eq!(destinations(&rows, true), ["remote"]);
        assert_eq!(destinations(&rows, false), ["local", "remote"]);
    }
}
