// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request-local owned-device resolution with one database read.
use super::{
    DeviceKindRow, canonical_device_id, device_identity_ids, is_app_device, record_id_from_route,
};
use brz_mysql::{FromMysqlRow, MysqlResult};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use wegent_backend_persistence::sql_support::StatementArg;

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;

#[derive(FromMysqlRow)]
struct SnapshotDeviceRow {
    #[mysql(rename = "kinds_user_id")]
    user_id: i64,
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_name")]
    name: String,
    #[mysql(rename = "kinds_json")]
    json: serde_json::Value,
}

/// A snapshot is scoped to this request and partitioned by device owner.
#[derive(Default)]
pub struct DeviceIdentitySnapshot {
    canonical_ids: HashSet<(i64, String)>,
    devices_by_user: HashMap<i64, Vec<DeviceKindRow>>,
    identities: HashMap<(i64, String), String>,
    cloud_targets: HashMap<(i64, String), bool>,
}

impl DeviceIdentitySnapshot {
    pub(super) fn pin_bound_identity(
        &mut self,
        owner: i64,
        id: &str,
        canonical: &str,
        cloud: bool,
    ) {
        self.identities
            .insert((owner, id.to_owned()), canonical.to_owned());
        self.cloud_targets
            .insert((owner, canonical.to_owned()), cloud);
    }
    pub async fn load<M: brz_mysql::Mysql>(
        mysql: &M,
        identities: Vec<(i64, String)>,
    ) -> MysqlResult<Self> {
        Self::load_on(&mut &*mysql, identities).await
    }

    pub async fn load_on<Q: wegent_backend_persistence::mysql_query::MysqlQuery>(
        mysql: &mut Q,
        identities: Vec<(i64, String)>,
    ) -> MysqlResult<Self> {
        let mut scopes: BTreeMap<i64, Option<BTreeSet<i64>>> = BTreeMap::new();
        for (user, submitted) in identities {
            let submitted = submitted.trim();
            if submitted.is_empty() {
                continue;
            }
            let scope = scopes.entry(user).or_insert_with(|| Some(BTreeSet::new()));
            if let Some(ids) = scope {
                match record_id_from_route(submitted) {
                    Some(id) => {
                        ids.insert(id);
                    }
                    None => *scope = None,
                }
            }
        }
        if scopes.is_empty() {
            return Ok(Self::default());
        }
        let mut clauses = Vec::new();
        let mut arguments = Vec::new();
        for (user, ids) in scopes {
            arguments.push(StatementArg::Int(user));
            let mut clause = "kinds.user_id = ?".to_string();
            if let Some(ids) = ids {
                let placeholders = vec!["?"; ids.len()].join(", ");
                clause.push_str(&format!(" AND kinds.id IN ({placeholders})"));
                arguments.extend(ids.into_iter().map(StatementArg::Int));
            }
            clauses.push(format!("({clause})"));
        }
        let sql = format!(
            "SELECT kinds.user_id AS kinds_user_id, kinds.id AS kinds_id, \
             kinds.name AS kinds_name, kinds.json AS kinds_json FROM kinds \
             WHERE ({}) AND kinds.kind = 'Device' \
             AND kinds.namespace = 'default' AND kinds.is_active = true",
            clauses.join(" OR ")
        );
        let rows: Vec<SnapshotDeviceRow> = mysql.fetch_all(sql, arguments).await?;
        let mut snapshot = Self::default();
        for row in rows {
            let device = DeviceKindRow {
                id: row.id,
                name: row.name,
                json: row.json,
            };
            let is_cloud = matches!(
                device.json["spec"]["deviceType"].as_str(),
                Some("cloud" | "remote")
            );
            snapshot
                .canonical_ids
                .insert((row.user_id, canonical_device_id(&device)));
            let targets = std::iter::once(canonical_device_id(&device)).chain(
                super::identity_from_device(&device).map(|identity| identity.runtime_device_id),
            );
            for target in targets {
                snapshot
                    .cloud_targets
                    .entry((row.user_id, target))
                    .and_modify(|existing| *existing &= is_cloud)
                    .or_insert(is_cloud);
            }
            snapshot
                .devices_by_user
                .entry(row.user_id)
                .or_default()
                .push(device);
        }
        snapshot.index_aliases();
        Ok(snapshot)
    }

    fn index_aliases(&mut self) {
        #[derive(Default)]
        struct Candidates {
            total: usize,
            any: String,
            apps: usize,
            app: String,
        }
        let mut aliases: HashMap<(i64, String), Candidates> = HashMap::new();
        for (owner, devices) in &self.devices_by_user {
            for device in devices {
                let canonical = canonical_device_id(device);
                let app = is_app_device(device);
                self.canonical_ids.insert((*owner, canonical.clone()));
                self.cloud_targets
                    .entry((*owner, canonical.clone()))
                    .or_insert_with(|| {
                        matches!(
                            device.json["spec"]["deviceType"].as_str(),
                            Some("cloud" | "remote")
                        )
                    });
                let mut device_aliases = device_identity_ids(device);
                device_aliases.sort_unstable();
                device_aliases.dedup();
                for alias in device_aliases {
                    if let Some(id) = record_id_from_route(&alias)
                        && (!app || id != device.id)
                    {
                        continue;
                    }
                    let entry = aliases.entry((*owner, alias)).or_default();
                    entry.total += 1;
                    entry.any = canonical.clone();
                    if app {
                        entry.apps += 1;
                        entry.app = canonical.clone();
                    }
                }
            }
        }
        for (key, candidates) in aliases {
            let canonical = if candidates.total == 1 {
                candidates.any
            } else if candidates.apps == 1 {
                candidates.app
            } else {
                key.1.clone()
            };
            self.identities.insert(key, canonical);
        }
    }

    /// Cache misses as well as resolved aliases; a repeated unknown ID is cheap.
    pub fn resolve(&mut self, user_id: i64, device_id: &str) -> String {
        let key = (user_id, device_id.to_string());
        self.identities
            .entry((key.0, key.1.trim().to_owned()))
            .or_insert_with(|| device_id.trim().to_owned())
            .clone()
    }

    pub fn device_count(&self) -> usize {
        self.devices_by_user.values().map(Vec::len).sum()
    }

    /// Receipt keys are canonical database identities, unlike request aliases.
    /// Only legacy keys without a canonical record require alias resolution.
    pub fn resolve_persisted(&mut self, owner: i64, device_id: &str) -> String {
        let key = (owner, device_id.to_owned());
        if self.canonical_ids.contains(&key) {
            return key.1;
        }
        self.resolve(owner, device_id)
    }

    /// Device views address canonical records; transport aliases remain accepted
    /// only when they resolve to a known record in this same owner scope.
    pub fn read_target(&mut self, owner: i64, device_id: &str) -> Option<(String, bool)> {
        let canonical = self.resolve_persisted(owner, device_id);
        if !self.canonical_ids.contains(&(owner, canonical.clone())) {
            return None;
        }
        self.cloud_targets
            .get(&(owner, canonical.clone()))
            .copied()
            .map(|cloud| (canonical, cloud))
    }

    /// Reuse the resolved target and its already loaded Device document.
    pub fn is_cloud(&mut self, user_id: i64, device_id: &str) -> bool {
        let canonical = self.resolve(user_id, device_id);
        self.cloud_targets
            .get(&(user_id, canonical))
            .copied()
            .unwrap_or(false)
    }
}
