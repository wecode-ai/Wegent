// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request-local owned-device resolution with one database read.
use super::{
    DeviceCandidates, DeviceKindRow, DeviceType, KINDS_DEVICE_QUERY, RuntimeRouteIdentity,
    canonical_device_id, device_connection_route_id, device_identity_ids,
    device_identity_ids_with_spec, identity_from_device, is_app_device, record_id_from_route,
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

#[derive(Default)]
struct UserAliasIndex {
    app_records: HashMap<i64, String>,
    aliases: HashMap<String, String>,
}

struct AliasMatchCounts {
    total: usize,
    first_canonical: String,
    app_total: usize,
    first_app_canonical: Option<String>,
}

impl UserAliasIndex {
    fn from_devices(devices: &[DeviceKindRow]) -> Self {
        let mut app_records = HashMap::new();
        let mut candidates: HashMap<String, AliasMatchCounts> = HashMap::new();
        for device in devices {
            let is_app = is_app_device(device);
            let canonical = canonical_device_id(device);
            if is_app {
                app_records
                    .entry(device.id)
                    .or_insert_with(|| canonical.clone());
            }
            let mut ids = device_identity_ids(device);
            ids.sort_unstable();
            ids.dedup();
            for alias in ids {
                let entry = candidates.entry(alias).or_insert_with(|| AliasMatchCounts {
                    total: 0,
                    first_canonical: canonical.clone(),
                    app_total: 0,
                    first_app_canonical: None,
                });
                entry.total += 1;
                if is_app {
                    entry.app_total += 1;
                    if entry.first_app_canonical.is_none() {
                        entry.first_app_canonical = Some(canonical.clone());
                    }
                }
            }
        }
        let mut aliases = HashMap::with_capacity(candidates.len());
        for (alias, counts) in candidates {
            if counts.total == 1 {
                aliases.insert(alias, counts.first_canonical);
            } else if counts.app_total == 1
                && let Some(canonical) = counts.first_app_canonical
            {
                aliases.insert(alias, canonical);
            }
        }
        Self {
            app_records,
            aliases,
        }
    }

    fn resolve(&self, device_id: &str) -> String {
        let submitted = device_id.trim();
        if submitted.is_empty() {
            return String::new();
        }
        if let Some(record_id) = record_id_from_route(submitted) {
            return self
                .app_records
                .get(&record_id)
                .cloned()
                .unwrap_or_else(|| submitted.to_string());
        }
        self.aliases
            .get(submitted)
            .cloned()
            .unwrap_or_else(|| submitted.to_string())
    }
}

/// A snapshot is scoped to this request and partitioned by device owner.
#[derive(Default)]
pub struct DeviceIdentitySnapshot {
    canonical_ids: HashSet<(i64, String)>,
    devices_by_user: HashMap<i64, Vec<DeviceKindRow>>,
    index_by_user: HashMap<i64, UserAliasIndex>,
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
        self.canonical_ids.insert((owner, canonical.to_owned()));
        self.identities
            .insert((owner, id.to_owned()), canonical.to_owned());
        self.cloud_targets
            .insert((owner, canonical.to_owned()), cloud);
    }

    pub fn from_devices_by_user(devices_by_user: HashMap<i64, Vec<DeviceKindRow>>) -> Self {
        let mut snapshot = Self {
            devices_by_user,
            ..Self::default()
        };
        snapshot.rebuild_indices();
        snapshot
    }

    pub async fn load<M: brz_mysql::Mysql>(
        mysql: &M,
        identities: Vec<(i64, String)>,
    ) -> MysqlResult<Self> {
        Self::load_on(&mut &*mysql, identities).await
    }

    pub async fn load_for_user<M: brz_mysql::Mysql>(mysql: &M, user_id: i64) -> MysqlResult<Self> {
        Self::load_for_user_on(&mut &*mysql, user_id).await
    }

    pub async fn load_for_user_on<Q: brz_mysql::MysqlExecutor>(
        mysql: &mut Q,
        user_id: i64,
    ) -> MysqlResult<Self> {
        let rows: Vec<DeviceKindRow> = mysql.fetch_all(KINDS_DEVICE_QUERY, (user_id,)).await?;
        let mut devices_by_user = HashMap::new();
        if !rows.is_empty() {
            devices_by_user.insert(user_id, rows);
        }
        Ok(Self::from_devices_by_user(devices_by_user))
    }

    pub async fn load_on<Q: brz_mysql::MysqlExecutor>(
        mysql: &mut Q,
        identities: Vec<(i64, String)>,
    ) -> MysqlResult<Self> {
        let mut snapshot = Self {
            devices_by_user: Self::load_devices_on(mysql, identities).await?,
            ..Self::default()
        };
        snapshot.rebuild_indices();
        Ok(snapshot)
    }

    async fn load_devices_on<Q: brz_mysql::MysqlExecutor>(
        mysql: &mut Q,
        identities: Vec<(i64, String)>,
    ) -> MysqlResult<HashMap<i64, Vec<DeviceKindRow>>> {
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
            return Ok(HashMap::new());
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
        let mut devices_by_user = HashMap::<i64, Vec<DeviceKindRow>>::new();
        for row in rows {
            let device = DeviceKindRow {
                id: row.id,
                name: row.name,
                json: row.json,
            };
            devices_by_user.entry(row.user_id).or_default().push(device);
        }
        Ok(devices_by_user)
    }

    fn rebuild_indices(&mut self) {
        self.index_by_user = self
            .devices_by_user
            .iter()
            .map(|(&user_id, devices)| (user_id, UserAliasIndex::from_devices(devices)))
            .collect();
        self.canonical_ids.clear();
        self.cloud_targets.clear();
        for (&owner, devices) in &self.devices_by_user {
            for device in devices {
                let canonical = canonical_device_id(device);
                let cloud = matches!(
                    device.json["spec"]["deviceType"].as_str(),
                    Some("cloud" | "remote")
                );
                self.canonical_ids.insert((owner, canonical.clone()));
                self.cloud_targets
                    .entry((owner, canonical))
                    .and_modify(|value| *value &= cloud)
                    .or_insert(cloud);
            }
        }
    }

    /// Resolve an alias using an immutable shared snapshot without database I/O.
    pub fn resolve_shared(&self, user_id: i64, device_id: &str) -> String {
        let submitted = device_id.trim();
        if let Some(resolved) = self.identities.get(&(user_id, submitted.to_owned())) {
            return resolved.clone();
        }
        self.index_by_user
            .get(&user_id)
            .map(|index| index.resolve(submitted))
            .unwrap_or_else(|| submitted.to_owned())
    }

    /// Cache misses as well as resolved aliases; a repeated unknown ID is cheap.
    pub fn resolve(&mut self, user_id: i64, device_id: &str) -> String {
        let key = (user_id, device_id.trim().to_owned());
        if let Some(resolved) = self.identities.get(&key) {
            return resolved.clone();
        }
        let resolved = self.resolve_shared(user_id, &key.1);
        self.identities.insert(key, resolved.clone());
        resolved
    }

    /// Check active device ownership for a batch of role binding destinations.
    pub async fn binding_routes_on<Q: brz_mysql::MysqlExecutor>(
        mysql: &mut Q,
        user_id: i64,
        bindings: BTreeSet<&str>,
    ) -> MysqlResult<Option<HashMap<String, String>>> {
        let snapshot = Self::load_on(
            mysql,
            bindings
                .iter()
                .map(|device| (user_id, (*device).into()))
                .collect(),
        )
        .await?;
        let devices = snapshot
            .devices_by_user
            .get(&user_id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        Ok(binding_routes(devices, &bindings))
    }

    pub fn device_count(&self) -> usize {
        self.devices_by_user.values().map(Vec::len).sum()
    }

    /// Receipt keys are canonical database identities, unlike request aliases.
    /// Only legacy keys without a canonical record require alias resolution.
    pub fn resolve_persisted(&mut self, owner: i64, device_id: &str) -> String {
        self.resolve_persisted_shared(owner, device_id)
    }

    pub fn resolve_persisted_shared(&self, owner: i64, device_id: &str) -> String {
        let key = (owner, device_id.trim().to_owned());
        if self.canonical_ids.contains(&key) {
            return key.1;
        }
        self.resolve_shared(owner, &key.1)
    }

    /// Device views address canonical records; transport aliases remain accepted
    /// only when they resolve to a known record in this same owner scope.
    pub fn read_target(&mut self, owner: i64, device_id: &str) -> Option<(String, bool)> {
        self.read_target_shared(owner, device_id)
    }

    pub fn read_target_shared(&self, owner: i64, device_id: &str) -> Option<(String, bool)> {
        let canonical = self.resolve_persisted_shared(owner, device_id);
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
        self.is_cloud_shared(user_id, device_id)
    }

    pub fn is_cloud_shared(&self, user_id: i64, device_id: &str) -> bool {
        let canonical = self.resolve_shared(user_id, device_id);
        self.cloud_targets
            .get(&(user_id, canonical))
            .copied()
            .unwrap_or(false)
    }
}

#[derive(Default)]
struct LegacyBindingRoutes {
    matches: usize,
    apps: usize,
    first: Option<String>,
    app: Option<String>,
}

impl LegacyBindingRoutes {
    fn add(&mut self, route: &str, app: bool) {
        self.matches += 1;
        if self.matches == 1 {
            self.first = Some(route.into());
        }
        if app {
            self.apps += 1;
            if self.apps == 1 {
                self.app = Some(route.into());
            }
        }
    }

    fn unique(&self) -> Option<&str> {
        match (self.matches, self.apps) {
            (1, _) => self.first.as_deref(),
            (_, 1) => self.app.as_deref(),
            _ => None,
        }
    }
}

fn binding_routes(
    devices: &[DeviceKindRow],
    bindings: &BTreeSet<&str>,
) -> Option<HashMap<String, String>> {
    let canonical: HashMap<_, _> = devices
        .iter()
        .filter(|device| is_app_device(device))
        .map(|device| (device.id, device_connection_route_id(device)))
        .collect();
    let aliases: HashSet<_> = bindings
        .iter()
        .map(|device| device.trim())
        .filter(|device| record_id_from_route(device).is_none())
        .collect();
    let mut transports = HashMap::<String, usize>::new();
    let mut legacy = HashMap::<String, LegacyBindingRoutes>::new();
    if !aliases.is_empty() {
        for device in devices {
            let route = device_connection_route_id(device);
            if aliases.contains(route.as_str()) {
                *transports.entry(route.clone()).or_default() += 1;
            }
            let app = is_app_device(device);
            let candidate_ids: HashSet<_> = device_identity_ids(device).into_iter().collect();
            for alias in candidate_ids {
                if aliases.contains(alias.as_str()) {
                    legacy.entry(alias).or_default().add(&route, app);
                }
            }
        }
    }
    bindings
        .iter()
        .map(|device| {
            let submitted = device.trim();
            let route = if let Some(id) = record_id_from_route(submitted) {
                canonical.get(&id).map(String::as_str)
            } else if submitted.is_empty() {
                None
            } else {
                match transports.get(submitted) {
                    Some(1) => Some(submitted),
                    Some(_) => None,
                    None => legacy.get(submitted).and_then(LegacyBindingRoutes::unique),
                }
            }?;
            Some(((*device).to_owned(), route.to_owned()))
        })
        .collect()
}

/// Resolve submitted aliases in one owner-scoped read, omitting missing and
/// ambiguous identities. Keep the caller's keys even for normalized record IDs.
pub async fn owned_runtime_routes<M: brz_mysql::Mysql>(
    mysql: &M,
    user_id: i64,
    ids: Vec<String>,
) -> MysqlResult<HashMap<String, RuntimeRouteIdentity>> {
    let keys = ids.iter().map(|id| (user_id, id.clone())).collect();
    let rows = DeviceIdentitySnapshot::load_devices_on(&mut &*mysql, keys).await?;
    Ok(match rows.get(&user_id) {
        Some(devices) => runtime_routes(devices, ids),
        None => HashMap::new(),
    })
}

fn runtime_routes(
    devices: &[DeviceKindRow],
    ids: Vec<String>,
) -> HashMap<String, RuntimeRouteIdentity> {
    let mut records = HashMap::new();
    let mut aliases = HashMap::<String, DeviceCandidates<DeviceKindRow>>::new();
    for device in devices {
        let spec = device.spec();
        let kind = DeviceType::from_spec(&spec);
        if kind == DeviceType::App {
            records.insert(device.id, device);
        }
        let mut names = device_identity_ids_with_spec(device, &spec, kind);
        names.sort_unstable();
        names.dedup();
        for name in names {
            aliases
                .entry(name)
                .or_default()
                .add(device, kind == DeviceType::App);
        }
    }
    ids.into_iter()
        .filter_map(|id| {
            let submitted = id.trim();
            let device = match record_id_from_route(submitted) {
                Some(key) => *records.get(&key)?,
                None => aliases.get(submitted)?.preferred()?,
            };
            Some((id, identity_from_device(device)?))
        })
        .collect()
}
