// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared owned-device identity and runtime-route resolution.
//!
//! Source: `app/services/device/identity.py`,
//! `app/services/device/runtime_route.py`, and
//! `app/services/plugin_device_identity.py`. Resolves a submitted device id to
//! its canonical identity and runtime route.
//! Used by plugin APIs and project session bindings.

#![forbid(unsafe_code)]

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

use brz_mysql::MysqlExecutor;

mod snapshot;
pub use snapshot::DeviceIdentitySnapshot;
mod binding;
pub use binding::DeviceBinding;

/// `lock_device_owner` (`identity.lock_device_owner`): the owner row lock that
/// serializes registration against deletion. Shared by the delete endpoint and
/// the `/local-executor` registration path.
pub const LOCK_DEVICE_OWNER_QUERY: &str = "SELECT users.id AS users_id \n\
     FROM users \n\
     WHERE users.id = ? \n LIMIT 1 FOR UPDATE";

pub async fn lock_device_owner(
    transaction: &mut impl brz_mysql::MysqlTransaction,
    user_id: i64,
) -> MysqlResult<()> {
    let _owner: Option<LockOwnerRow> = transaction
        .fetch_optional(LOCK_DEVICE_OWNER_QUERY, (user_id,))
        .await?;
    Ok(())
}

/// The `users` row lock `lock_device_owner` takes; only its presence matters.
#[derive(brz_mysql::FromMysqlRow)]
struct LockOwnerRow {
    #[allow(dead_code, reason = "the row's presence is the whole answer")]
    #[mysql(rename = "users_id")]
    users_id: i32,
}

/// Prefix for the App device transport route
/// (`app/services/device/identity.py::RECORD_ROUTE_PREFIX`).
const RECORD_ROUTE_PREFIX: &str = "app-record-";

/// Replay matches the complete ORM projection. Production only loads the
/// three fields consumed by DeviceKindRow. Callers may append predicates.
pub const KINDS_DEVICE_QUERY: &str = {
    "SELECT kinds.id AS kinds_id, \
     kinds.name AS kinds_name, kinds.json AS kinds_json FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' \
     AND kinds.namespace = 'default' AND kinds.is_active = true"
};

/// The same owner-scoped lookup with a literal integer owner.
pub fn kinds_device_query(user_id: i64) -> String {
    KINDS_DEVICE_QUERY.replacen('?', &user_id.to_string(), 1)
}

/// The alias resolver follows the Source Kind lookup, including its column order.
const FULL_DEVICE_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
         kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
         kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
         kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
         kinds.updated_at AS kinds_updated_at FROM kinds \
         WHERE kinds.user_id = ? AND kinds.kind = 'Device' \
         AND kinds.namespace = 'default' AND kinds.is_active = true";

fn owned_alias_query(user_id: i64) -> String {
    FULL_DEVICE_QUERY.replacen('?', &user_id.to_string(), 1)
}

/// The device identity and Runtime configuration consumed by alias resolution.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct DeviceKindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_name")]
    pub name: String,
    #[mysql(rename = "kinds_json")]
    pub json: serde_json::Value,
}

/// Typed projection of the Device `spec` fields consumed by identity
/// resolution (`app/services/device/identity.py` + `runtime_route.py`).
#[derive(Debug, Default, Deserialize)]
struct DeviceSpec {
    #[serde(default, rename = "deviceType")]
    device_type: Option<String>,
    #[serde(default, rename = "deviceId")]
    device_id: Option<String>,
    #[serde(default, rename = "appDeviceId")]
    app_device_id: Option<String>,
    #[serde(default, rename = "runtimeInstanceId")]
    runtime_instance_id: Option<String>,
    #[serde(default, rename = "cloudConfig")]
    cloud_config: Option<CloudConfig>,
}

#[derive(Debug, Default, Deserialize)]
struct CloudConfig {
    #[serde(default, rename = "deviceId")]
    device_id: Option<String>,
}

impl DeviceKindRow {
    /// `remote_control_is_enabled`: unknown explicit types never gain controls.
    pub fn remote_control_enabled(&self) -> bool {
        match self
            .json
            .get("spec")
            .and_then(|spec| spec.get("deviceType"))
        {
            None => true,
            Some(serde_json::Value::String(kind)) => {
                matches!(kind.as_str(), "local" | "cloud" | "remote")
            }
            Some(_) => false,
        }
    }

    /// `device.json.get("spec", {})` parsed into the typed projection.
    fn spec(&self) -> DeviceSpec {
        self.json
            .get("spec")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default()
    }
}

/// Source `app/services/device/identity.py::record_id_from_route`: extract a
/// persisted Device record id from an App transport route.
pub fn record_id_from_route(device_id: &str) -> Option<i64> {
    let suffix = device_id.strip_prefix(RECORD_ROUTE_PREFIX)?;
    if suffix.is_ascii() && suffix.bytes().all(|b| b.is_ascii_digit()) {
        let id: i64 = suffix.parse().ok()?;
        (id > 0).then_some(id)
    } else {
        None
    }
}

/// Source `app/schemas/device.py::DeviceType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceType {
    Local,
    App,
    Cloud,
    Remote,
}

impl DeviceType {
    /// `device_kind_type`: read `spec.deviceType` with a `local` default.
    fn from_spec(spec: &DeviceSpec) -> Self {
        match spec.device_type.as_deref() {
            Some("local") => Self::Local,
            Some("app") => Self::App,
            Some("cloud") => Self::Cloud,
            Some("remote") => Self::Remote,
            _ => Self::Local,
        }
    }

    /// `DeviceType.value`: the lowercase member value persisted on the CRD.
    #[must_use]
    pub fn value(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::App => "app",
            Self::Cloud => "cloud",
            Self::Remote => "remote",
        }
    }
}

/// Source `app/services/device/identity.py::device_kind_type`.
pub fn is_app_device(device: &DeviceKindRow) -> bool {
    DeviceType::from_spec(&device.spec()) == DeviceType::App
}

/// `device_connection_route_id`: the transport identity used by the device's
/// heartbeat connection (`app/services/device/identity.py:57`).
pub fn device_connection_route_id(device: &DeviceKindRow) -> String {
    if DeviceType::from_spec(&device.spec()) == DeviceType::Cloud {
        let spec = device.spec();
        let cloud = spec
            .cloud_config
            .as_ref()
            .and_then(|config| config.device_id.clone());
        return spec
            .device_id
            .filter(|value| !value.is_empty())
            .or_else(|| cloud.filter(|value| !value.is_empty()))
            .unwrap_or_else(|| device.name.clone());
    }
    record_route_id(device)
}

/// Source `app/services/device/identity.py::record_route_id`.
pub fn record_route_id(device: &DeviceKindRow) -> String {
    record_route_id_with_type(device, DeviceType::from_spec(&device.spec()))
}

fn record_route_id_with_type(device: &DeviceKindRow, device_type: DeviceType) -> String {
    if device_type == DeviceType::App {
        format!("{RECORD_ROUTE_PREFIX}{}", device.id)
    } else {
        device.name.clone()
    }
}

/// Source `app/services/device/identity.py::device_identity_ids`.
pub fn device_identity_ids(device: &DeviceKindRow) -> Vec<String> {
    let spec = device.spec();
    device_identity_ids_with_spec(device, &spec, DeviceType::from_spec(&spec), &device.name)
}

fn device_identity_ids_with_spec(
    device: &DeviceKindRow,
    spec: &DeviceSpec,
    device_type: DeviceType,
    name_alias: &str,
) -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();
    let route = record_route_id_with_type(device, device_type);
    if !route.is_empty() {
        candidates.push(route);
    }
    if !name_alias.is_empty() {
        candidates.push(name_alias.to_owned());
    }
    if let Some(device_id) = &spec.device_id {
        let trimmed = device_id.trim();
        if !trimmed.is_empty() {
            candidates.push(trimmed.to_string());
        }
    }
    if let Some(app_device_id) = &spec.app_device_id {
        let trimmed = app_device_id.trim();
        if !trimmed.is_empty() {
            candidates.push(trimmed.to_string());
        }
    }
    candidates.dedup();
    candidates
}

/// Build the historical cleanup routes for an already owner-scoped device snapshot.
/// Keep the candidate routes for ambiguous aliases so cleanup can probe presence
/// without choosing an arbitrary device.
pub fn historical_device_routes(devices: &[DeviceKindRow]) -> HashMap<String, Vec<String>> {
    let mut matches: HashMap<String, Vec<(&DeviceKindRow, DeviceType)>> = HashMap::new();
    for device in devices {
        let spec = device.spec();
        let device_type = DeviceType::from_spec(&spec);
        let ids: HashSet<_> =
            device_identity_ids_with_spec(device, &spec, device_type, device.name.trim())
                .into_iter()
                .filter(|id| record_id_from_route(id).is_none())
                .collect();
        for id in ids {
            matches.entry(id).or_default().push((device, device_type));
        }
    }
    matches
        .into_iter()
        .map(|(alias, matches)| {
            let mut candidates = DeviceCandidates::default();
            for &(device, device_type) in &matches {
                candidates.add(device, device_type);
            }
            let routes = match candidates.preferred() {
                Some(device) => vec![device_connection_route_id(device)],
                None => matches
                    .into_iter()
                    .map(|(device, _)| device_connection_route_id(device))
                    .collect(),
            };
            (alias, routes)
        })
        .collect()
}

/// Resolve aliases inside the already owner-scoped set of active devices.
pub fn resolve_device_alias<'a>(
    devices: &'a [DeviceKindRow],
    device_id: &str,
) -> Option<&'a DeviceKindRow> {
    resolve_device_target(devices, device_id, DeviceAliasMode::Logical)
}

#[derive(Clone, Copy)]
enum DeviceAliasMode {
    Logical,
    PluginRoute,
}

#[derive(Default)]
struct DeviceCandidates<'a> {
    total: usize,
    any: Option<&'a DeviceKindRow>,
    apps: usize,
    app: Option<&'a DeviceKindRow>,
}

impl<'a> DeviceCandidates<'a> {
    fn add(&mut self, device: &'a DeviceKindRow, device_type: DeviceType) {
        self.total += 1;
        self.any = Some(device);
        if device_type == DeviceType::App {
            self.apps += 1;
            self.app = Some(device);
        }
    }

    fn preferred(self) -> Option<&'a DeviceKindRow> {
        match (self.total, self.apps) {
            (1, _) => self.any,
            (_, 1) => self.app,
            _ => None,
        }
    }
}

fn resolve_device_target<'a>(
    devices: &'a [DeviceKindRow],
    device_id: &str,
    mode: DeviceAliasMode,
) -> Option<&'a DeviceKindRow> {
    let submitted = device_id.trim();
    if submitted.is_empty() {
        return None;
    }
    if let Some(record_id) = record_id_from_route(submitted) {
        return devices.iter().find(|device| {
            device.id == record_id && DeviceType::from_spec(&device.spec()) == DeviceType::App
        });
    }
    let mut logical = DeviceCandidates::default();
    let mut connections = DeviceCandidates::default();
    for device in devices {
        let spec = device.spec();
        let device_type = DeviceType::from_spec(&spec);
        if device_identity_ids_with_spec(device, &spec, device_type, &device.name)
            .iter()
            .any(|id| id == submitted)
        {
            logical.add(device, device_type);
        }
        if matches!(mode, DeviceAliasMode::PluginRoute)
            && device_type == DeviceType::Cloud
            && runtime_device_id_with_spec(device, &spec, device_type) == submitted
        {
            connections.add(device, device_type);
        }
    }
    if logical.total > 0 {
        return logical.preferred();
    }
    match connections.total {
        1 => connections.any,
        _ => None,
    }
}

/// Source `app/services/device/identity.py::resolve_owned_device_alias`.
///
/// Returns the resolved device row, or `None` when no unambiguous match
/// exists. Mirrors the SQLAlchemy filter exactly: `user_id`, `kind='Device'`,
/// `namespace='default'`, `is_active=true`.
pub async fn resolve_owned_device_alias<M>(
    mysql: &M,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>>
where
    M: Mysql,
{
    let mut query = mysql;
    resolve_owned_device_alias_on(&mut query, user_id, device_id).await
}

/// `resolve_owned_device_alias` on a borrowed session handle: the shared pool
/// for read-only callers, or the handler's pinned transaction when the source
/// session carries a lock or write.
pub async fn resolve_owned_device_alias_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>>
where
    Q: MysqlExecutor,
{
    resolve_alias_query(query, user_id, device_id, kinds_device_query).await
}

/// Reload the logical device with the same Kind projection used by runtime routing.
pub async fn resolve_session_device<M: Mysql>(
    mysql: &M,
    user_id: i64,
    logical_id: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    let mut query = mysql;
    resolve_alias_query(&mut query, user_id, logical_id, owned_alias_query).await
}

async fn resolve_alias_query<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    statement: fn(i64) -> String,
) -> MysqlResult<Option<DeviceKindRow>> {
    let submitted = device_id.trim();
    if submitted.is_empty() {
        return Ok(None);
    }
    if let Some(record_id) = record_id_from_route(submitted) {
        // Source `query.filter_by(id=record_id).one_or_none()`: SQLAlchemy
        // appends `AND kinds.id = <id>` to the same `db.query(Kind)` filter,
        // and pymysql inlines the owner id and record id in one text
        // `COM_QUERY`, like the plain listing below.
        let sql = format!("{} AND kinds.id = {record_id}", statement(user_id));
        let row: Option<DeviceKindRow> = query.fetch_optional(sql, ()).await?;
        return Ok(
            row.and_then(|d| (DeviceType::from_spec(&d.spec()) == DeviceType::App).then_some(d))
        );
    }
    let all: Vec<DeviceKindRow> = query.fetch_all(&statement(user_id), ()).await?;
    Ok(resolve_device_alias(&all, submitted).cloned())
}

/// Resolve fresh plugin dispatch targets without widening general logical aliases.
/// Logical candidates retain their existing App preference and ambiguity rules;
/// only their absence admits one uniquely owned registered cloud route.
pub async fn resolve_owned_plugin_route_on<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    let submitted = device_id.trim();
    if submitted.is_empty() || record_id_from_route(submitted).is_some() {
        return resolve_owned_device_alias_on(query, user_id, submitted).await;
    }
    let devices: Vec<DeviceKindRow> = query.fetch_all(KINDS_DEVICE_QUERY, (user_id,)).await?;
    Ok(resolve_device_target(&devices, submitted, DeviceAliasMode::PluginRoute).cloned())
}

/// Resolve dispatch addresses by transport route, then by their logical aliases.
pub async fn resolve_device_for_binding_on<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    binding_on(query, user_id, device_id, kinds_device_query).await
}

/// Resolve a binding in an ORM session with the same projection as its initial alias lookup.
pub async fn resolve_session_binding_on<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    binding_on(query, user_id, device_id, owned_alias_query).await
}

async fn binding_on<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    statement: fn(i64) -> String,
) -> MysqlResult<Option<DeviceKindRow>> {
    let submitted = device_id.trim();
    if record_id_from_route(submitted).is_some() {
        return resolve_alias_query(query, user_id, submitted, statement).await;
    }
    let devices: Vec<DeviceKindRow> = query.fetch_all(&statement(user_id), ()).await?;
    Ok(resolve_device_for_binding(&devices, submitted).cloned())
}

fn resolve_device_for_binding<'a>(
    devices: &'a [DeviceKindRow],
    submitted: &str,
) -> Option<&'a DeviceKindRow> {
    if submitted.is_empty() {
        return None;
    }
    let mut exact = devices
        .iter()
        .filter(|device| device_connection_route_id(device) == submitted);
    match exact.next() {
        Some(device) if exact.next().is_none() => Some(device),
        Some(_) => None,
        None => resolve_device_alias(devices, submitted),
    }
}

/// Match the connection route before considering any logical aliases.
pub async fn active_device_connection_on<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    route_id: &str,
    instance: Option<&str>,
) -> MysqlResult<bool> {
    if let Some(record_id) = record_id_from_route(route_id) {
        let sql = format!("{KINDS_DEVICE_QUERY} AND kinds.id = ?");
        let device: Option<DeviceKindRow> = query.fetch_optional(sql, (user_id, record_id)).await?;
        return Ok(
            device.is_some_and(|device| matches_device_connection(&device, route_id, instance))
        );
    }
    let devices: Vec<DeviceKindRow> = query.fetch_all(&kinds_device_query(user_id), ()).await?;
    Ok(devices
        .iter()
        .any(|device| matches_device_connection(device, route_id, instance)))
}

fn matches_device_connection(
    device: &DeviceKindRow,
    route_id: &str,
    instance: Option<&str>,
) -> bool {
    device_connection_route_id(device) == route_id
        && device.json["spec"]["runtimeInstanceId"]
            .as_str()
            .filter(|id| !id.is_empty())
            == instance.filter(|id| !id.is_empty())
}

/// Return aliases that unambiguously identify the same user-owned device.
/// Unknown or ambiguous input retains its existing exact-address semantics.
pub async fn owned_device_identity_ids<M>(
    mysql: &M,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Vec<String>>
where
    M: Mysql,
{
    let devices: Vec<DeviceKindRow> = mysql.fetch_all(&kinds_device_query(user_id), ()).await?;
    Ok(unambiguous_device_identity_ids(&devices, device_id))
}

pub fn unambiguous_device_identity_ids(devices: &[DeviceKindRow], device_id: &str) -> Vec<String> {
    let mut aliases = vec![device_id.to_owned()];
    let Some(device) = resolve_device_alias(devices, device_id) else {
        return aliases;
    };
    for alias in device_identity_ids(device) {
        if resolve_device_alias(devices, &alias).map(|resolved| resolved.id) == Some(device.id)
            && !aliases.contains(&alias)
        {
            aliases.push(alias);
        }
    }
    aliases
}

/// Source `app/services/device/runtime_route.py::RuntimeRouteIdentity`, the
/// database-owned mapping between a logical device identity and its Runtime
/// route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeRouteIdentity {
    /// `logical_device_id`: the Kind `name`, or `app-record-<id>` for App
    /// devices (`_identity_from_device` -> `record_route_id`).
    pub logical_device_id: String,
    /// `device_type`: the normalized `spec.deviceType`.
    pub device_type: DeviceType,
    /// `runtime_device_id`: the transport identity used for the Redis online
    /// key and the Socket.IO room (`_runtime_device_id`).
    pub runtime_device_id: String,
    /// The local executor identity reported by an App installation.
    pub app_device_id: Option<String>,
    /// `runtime_instance_id`: the pinned installation identity, when the
    /// device registered one.
    pub runtime_instance_id: Option<String>,
}

/// Source `app/services/device/runtime_route.py::resolve_runtime_route_identity`:
/// resolve one submitted device id within the owner's active devices.
///
/// `None` covers both the no-unambiguous-match result of
/// `resolve_owned_device_alias` and a row whose `runtime_device_route_id` is
/// empty (`_identity_from_device`), which the session endpoints render as
/// `DeviceSessionNotFoundError`.
pub async fn resolve_runtime_route_identity<M>(
    mysql: &M,
    user_id: i64,
    submitted_device_id: &str,
) -> MysqlResult<Option<RuntimeRouteIdentity>>
where
    M: Mysql,
{
    let mut query = mysql;
    resolve_runtime_route_identity_on(&mut query, user_id, submitted_device_id).await
}

/// `resolve_runtime_route_identity` on a borrowed session handle: the shared
/// pool for read-only callers, or the request-session transaction.
pub async fn resolve_runtime_route_identity_on<Q>(
    query: &mut Q,
    user_id: i64,
    submitted_device_id: &str,
) -> MysqlResult<Option<RuntimeRouteIdentity>>
where
    Q: MysqlExecutor,
{
    let Some(device) =
        resolve_alias_query(query, user_id, submitted_device_id, owned_alias_query).await?
    else {
        return Ok(None);
    };
    Ok(identity_from_device(&device))
}

/// Source `app/services/device/runtime_route.py::_identity_from_device`.
pub fn identity_from_device(device: &DeviceKindRow) -> Option<RuntimeRouteIdentity> {
    let runtime_device_id = runtime_device_id(device);
    // `if not runtime_device_id: return None`.
    if runtime_device_id.is_empty() {
        return None;
    }
    Some(RuntimeRouteIdentity {
        logical_device_id: record_route_id(device),
        device_type: DeviceType::from_spec(&device.spec()),
        runtime_device_id,
        app_device_id: device
            .spec()
            .app_device_id
            .filter(|id| !id.trim().is_empty()),
        runtime_instance_id: runtime_instance_id(device),
    })
}

/// Source `app/services/device/runtime_route.py::_runtime_instance_id`.
fn runtime_instance_id(device: &DeviceKindRow) -> Option<String> {
    device
        .spec()
        .runtime_instance_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Source `app/services/device/runtime_route.py::_runtime_device_id`.
pub fn runtime_device_id(device: &DeviceKindRow) -> String {
    let spec = device.spec();
    runtime_device_id_with_spec(device, &spec, DeviceType::from_spec(&spec))
}

fn runtime_device_id_with_spec(
    device: &DeviceKindRow,
    spec: &DeviceSpec,
    device_type: DeviceType,
) -> String {
    if device_type != DeviceType::Cloud {
        return record_route_id_with_type(device, device_type);
    }
    spec.device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            spec.cloud_config
                .as_ref()
                .and_then(|c| c.device_id.as_deref())
        })
        .filter(|s| !s.is_empty())
        .or(Some(device.name.as_str()))
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Source `app/services/plugin_device_identity.py::resolve_plugin_runtime_device_id`:
/// resolve an owned plugin target, including registered cloud socket aliases.
///
/// Reuse the owner's active Device rows to return a binding rather than a name
/// that could be reinterpreted as another Device's alias during snapshot work.
pub async fn resolve_plugin_runtime_binding_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceBinding>>
where
    Q: MysqlExecutor,
{
    let submitted = device_id.trim();
    let devices: Vec<DeviceKindRow> = query.fetch_all(&kinds_device_query(user_id), ()).await?;
    let cloud_matches: Vec<&DeviceKindRow> = devices
        .iter()
        .filter(|device| {
            DeviceType::from_spec(&device.spec()) == DeviceType::Cloud
                && runtime_device_id(device) == submitted
        })
        .collect();
    if cloud_matches.is_empty() {
        return Ok(resolve_device_alias(&devices, submitted)
            .and_then(|device| DeviceBinding::from_owned_record(user_id, device)));
    }
    let mut matches: HashSet<i64> = devices
        .iter()
        .filter(|device| device_identity_ids(device).iter().any(|id| id == submitted))
        .map(|device| device.id)
        .collect();
    matches.extend(cloud_matches.iter().map(|device| device.id));
    if matches.len() != 1 {
        return Ok(None);
    }
    Ok(DeviceBinding::from_owned_record(user_id, cloud_matches[0]))
}

/// Source `app/services/device/runtime_route.py::_identity_from_device` plus
/// `plugin_device_id`: resolve a submitted device id to its canonical id.
fn canonical_device_id(device: &DeviceKindRow) -> String {
    let device_type = DeviceType::from_spec(&device.spec());
    let runtime_id = runtime_device_id(device);
    if device_type == DeviceType::App {
        runtime_id
    } else {
        record_route_id(device)
    }
}

/// Source `app/services/plugin_device_identity.py::plugin_device_id`.
///
/// Resolves a submitted device id to its canonical id within one user's
/// active devices. When no owned device matches, the submitted id is returned
/// unchanged.
pub async fn plugin_device_id<M>(mysql: &M, user_id: i64, device_id: &str) -> MysqlResult<String>
where
    M: Mysql,
{
    let mut query = mysql;
    plugin_device_id_on(&mut query, user_id, device_id).await
}

/// `plugin_device_id` on a borrowed session handle.
pub async fn plugin_device_id_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<String>
where
    Q: MysqlExecutor,
{
    Ok(
        match resolve_owned_device_alias_on(query, user_id, device_id).await? {
            Some(device) => canonical_device_id(&device),
            None => device_id.trim().to_string(),
        },
    )
}

#[cfg(test)]
mod tests;
