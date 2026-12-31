// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Plugin broadcasts accept aliases from the caller but dispatch to persisted targets.
use super::super::sql_text::quote;
use crate::device_identity::{
    DeviceBinding, DeviceKindRow, DeviceType, RuntimeRouteIdentity, device_identity_ids,
    identity_from_device, is_app_device, record_id_from_route, resolve_device_alias,
};
use crate::plugins_marketplace::db::KIND_COLUMNS;
use brz_mysql::MysqlExecutor;
use brz_mysql::MysqlResult;

fn owned(user: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = {user} AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active = true"
    )
}

/// Resolve all owned records in one pass. A cloud runtime alias shared by
/// two records is unsafe even when only one of them is currently online.
pub(in crate::plugins_installed) fn batch_bindings(
    owner: i64,
    records: &[DeviceKindRow],
) -> Vec<DeviceBinding> {
    use std::collections::HashMap;
    let mut aliases = HashMap::new();
    let mut canonical = HashMap::new();
    for row in records {
        for alias in device_identity_ids(row).into_iter().chain(
            row.json["spec"]["cloudConfig"]["deviceId"]
                .as_str()
                .map(str::to_owned),
        ) {
            aliases
                .entry(alias)
                .and_modify(|id| {
                    if *id != Some(row.id) {
                        *id = None
                    }
                })
                .or_insert(Some(row.id));
        }
        if let Some(binding) = DeviceBinding::from_owned_record(owner, row) {
            let key = binding.canonical_id();
            if key.is_empty() || (record_id_from_route(key).is_some() && !is_app_device(row)) {
                continue;
            }
            canonical
                .entry(key.to_owned())
                .and_modify(|entry| *entry = None)
                .or_insert(Some(binding));
        }
    }
    canonical
        .into_values()
        .flatten()
        .filter(|binding| {
            !binding.is_cloud()
                || aliases.get(&binding.runtime_identity().runtime_device_id)
                    == Some(&Some(binding.record_id()))
        })
        .collect()
}

fn unique_runtime(rows: &[DeviceKindRow], id: i64, route: &str) -> bool {
    let mut matching = rows.iter().filter(|row| {
        device_identity_ids(row).iter().any(|s| s == route)
            || row.json["spec"]["cloudConfig"]["deviceId"] == route
    });
    matching.next().is_some_and(|row| row.id == id) && matching.next().is_none()
}

async fn alias<Q: MysqlExecutor>(
    q: &mut Q,
    user: i64,
    target: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    if let Some(id) = record_id_from_route(target) {
        let row = q
            .fetch_optional(format!("{} AND kinds.id = {id}", owned(user)), ())
            .await?;
        return Ok(row.filter(is_app_device));
    }
    let rows: Vec<DeviceKindRow> = q.fetch_all(owned(user), ()).await?;
    Ok(resolve_device_alias(&rows, target).cloned())
}

pub(in crate::plugins_installed) async fn source<Q: MysqlExecutor>(
    q: &mut Q,
    user: i64,
    target: &str,
) -> MysqlResult<Option<String>> {
    let target = target.trim();
    let rows: Vec<DeviceKindRow> = q.fetch_all(owned(user), ()).await?;
    for row in &rows {
        if let Some(identity) = identity_from_device(row)
            && identity.device_type == DeviceType::Cloud
            && identity.runtime_device_id == target
        {
            let unique = unique_runtime(&rows, row.id, target)
                && rows
                    .iter()
                    .filter(|d| {
                        crate::device_identity::record_route_id(d) == identity.logical_device_id
                    })
                    .count()
                    == 1;
            return Ok(unique.then_some(identity.logical_device_id));
        }
    }
    Ok(alias(q, user, target)
        .await?
        .as_ref()
        .and_then(identity_from_device)
        .map(|r| r.logical_device_id))
}

pub(in crate::plugins_installed) async fn persisted<Q: MysqlExecutor>(
    q: &mut Q,
    user: i64,
    target: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    if record_id_from_route(target).is_some() {
        return alias(q, user, target).await;
    }
    let rows: Vec<DeviceKindRow> = q
        .fetch_all(
            format!("{} AND kinds.name = {}", owned(user), quote(target)),
            (),
        )
        .await?;
    let mut canonical = rows.into_iter().filter(|r| !is_app_device(r));
    let Some(row) = canonical.next() else {
        return alias(q, user, target).await;
    };
    Ok(canonical.next().is_none().then_some(row))
}

pub(in crate::plugins_installed) async fn route<Q: MysqlExecutor>(
    q: &mut Q,
    user: i64,
    target: &str,
) -> MysqlResult<Option<(DeviceKindRow, RuntimeRouteIdentity)>> {
    let Some(row) = persisted(q, user, target).await? else {
        return Ok(None);
    };
    let Some(identity) = identity_from_device(&row) else {
        return Ok(None);
    };
    if matches!(identity.device_type, DeviceType::Cloud | DeviceType::Remote) {
        let rows: Vec<DeviceKindRow> = q.fetch_all(owned(user), ()).await?;
        if !unique_runtime(&rows, row.id, &identity.runtime_device_id) {
            return Ok(None);
        }
    }
    Ok(Some((row, identity)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_runtime_shared_by_two_owned_devices() {
        let device = |id| DeviceKindRow {
            id,
            name: format!("node-{id}"),
            json: serde_json::json!({"spec":{"deviceType":"cloud","cloudConfig":{"deviceId":"runtime"}}}),
        };
        assert!(unique_runtime(&[device(1)], 1, "runtime"));
        assert_eq!(batch_bindings(7, &[device(1)]).len(), 1);
        assert!(batch_bindings(7, &[device(1), device(2)]).is_empty());
        assert!(!unique_runtime(&[device(1), device(2)], 1, "runtime"));
    }
}
