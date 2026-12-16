// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Device listing for `GET /api/devices`.
//!
//! Mirrors `app.api.endpoints.devices.get_all_devices`, which calls
//! `device_service.get_all_devices`: every registered device provider lists
//! its devices for the current user and the results are concatenated in
//! provider registration order — `cloud` (registered first by
//! the configured store), then `local`, `app`, and `remote`
//! (the configured store plus the factory defaults).
//!
//! - cloud devices (the configured store):
//!   one `kinds` query, then per device two Redis `GET`s of
//!   `device:online:<uid>:<device_id>` (online info, then slot usage), one
//!   routed `tasks` read of the online payload's `running_task_ids`, and one
//!   `GET executor:latest_version`;
//! - local and app devices (`LocalDeviceProvider.list_devices`): one `kinds`
//!   query, one batched Redis `MGET` of the online keys, then one
//!   `GET executor:latest_version`;
//! - remote devices (`RemoteDeviceProvider.list_devices`): one `kinds`
//!   query, one batched `MGET`, then one `GET executor:latest_version`.
//!
//! All Redis failures degrade to "offline" devices (source `cache_manager`
//! swallows Redis errors), and an empty provider group returns before the
//! `executor:latest_version` lookup.
//!
//! Every `executor:latest_version` read goes through
//! [`crate::executor_version`], which also owns the process-local refresh the
//! source starts when that key is missing.
use brz_json::RawJson;
#[cfg(test)]
use brz_json::raw_json;
use brz_json::{JsonProjection, OpaqueJson};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;

use crate::DevicesState;
use crate::auth::RuntimeAccount;
use crate::cloud_upgrade_threshold::CloudUpgradeReminder;
pub use crate::device_online_state::{cache_manager_get, cache_manager_mget, online_key};
use crate::device_running_tasks::{RunningTask, list_running_tasks};
use crate::executor_version::EXECUTOR_LATEST_VERSION_DEFAULT;
use crate::http_compat::FastApiError;

/// A device Kind row (`kinds` table), selected with the full labeled source
/// column list; only `id`, `name`, and `json` are consumed. The result
/// columns carry the `kinds_<column>` aliases, so every field is renamed.
#[derive(Debug, brz_mysql::FromMysqlRow)]
pub struct DeviceKindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_name")]
    pub name: String,
    #[mysql(rename = "kinds_json")]
    json: brz_mysql::Json<JsonProjection<DeviceDocumentInput>>,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_user_id")]
    pub user_id: i32,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_kind")]
    pub kind: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_namespace")]
    pub namespace: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_is_active")]
    pub is_active: i8,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_created_at")]
    pub created_at: chrono::NaiveDateTime,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "kinds_updated_at")]
    pub updated_at: chrono::NaiveDateTime,
}

/// Device type discriminant (`spec.deviceType`, default `local`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceType {
    Cloud,
    Local,
    App,
    Remote,
}

impl DeviceType {
    pub fn from_spec(spec: &DeviceSpecInput) -> Self {
        match spec.device_type.as_deref() {
            Some("cloud") => Self::Cloud,
            Some("app") => Self::App,
            Some("remote") => Self::Remote,
            _ => Self::Local,
        }
    }
}

/// The source `kinds` query for one provider's listing (`Kind` model filter).
/// The projection mirrors the source SQLAlchemy labeled rendering
/// (`kinds.<column> AS kinds_<column>`) so the prepared statement matches the
/// recorded exchange.
const KINDS_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' \
     AND kinds.namespace = 'default' AND kinds.is_active = true";

const DELETED_DEVICE_LOOKUP_BATCH_SIZE: usize = 100;
const MAX_DELETED_DEVICE_IDS_PER_REQUEST: usize = 256;

#[derive(Debug, Clone)]
enum DeletedLookupArg {
    I32(i32),
    I64(i64),
    Str(String),
}

impl brz_mysql::MysqlValue for DeletedLookupArg {
    fn write(self, writer: &mut brz_mysql::MysqlValueWriter) -> brz_mysql::MysqlResult<()> {
        match self {
            Self::I32(value) => writer.push(value),
            Self::I64(value) => writer.push(value),
            Self::Str(value) => writer.push(value),
        }
    }

    fn encoded_size_hint(&self) -> usize {
        match self {
            Self::I32(_) => std::mem::size_of::<i32>(),
            Self::I64(_) => std::mem::size_of::<i64>(),
            Self::Str(value) => value.len() + 4,
        }
    }
}

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct DeletedDeviceKindRow {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_name")]
    name: String,
    #[mysql(rename = "kinds_json")]
    json: brz_mysql::Json<JsonProjection<DeviceDocumentInput>>,
}

#[derive(Default, serde::Deserialize)]
struct DevicesQuery {
    #[serde(default)]
    deleted_device_ids: Option<String>,
    #[serde(default)]
    deleted_only: bool,
}

/// Source `record_route_id`: App devices use `app-record-<id>` as the transport
/// identity (Redis key, execution_target_id, socket_device_id); all other device
/// types use the Kind `name` (the logical device_id).
pub fn record_route_id(row: &DeviceKindRow, device_type: DeviceType) -> String {
    match device_type {
        DeviceType::App => format!("app-record-{}", row.id),
        _ => row.name.clone(),
    }
}

/// One device response item (`DeviceInfo` serialized by pydantic).
///
/// Field order follows the source model; missing keys use the same defaults
/// pydantic applies.
#[derive(serde::Serialize)]
pub struct DeviceItem {
    id: i64,
    execution_target_id: Option<String>,
    device_id: String,
    name: String,
    status: String,
    is_default: bool,
    last_heartbeat: Option<RawJson>,
    last_seen_at: Option<String>,
    device_type: DeviceType,
    connection_mode: String,
    capabilities: Option<RawJson>,
    slot_used: i64,
    slot_max: i64,
    running_tasks: Vec<RunningTask>,
    executor_version: Option<String>,
    latest_version: Option<String>,
    update_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloud_upgrade_reminder: Option<CloudUpgradeReminder>,
    client_ip: Option<RawJson>,
    runtime_transfer_host: Option<RawJson>,
    runtime_instance_id: Option<RawJson>,
    app_device_id: Option<RawJson>,
    socket_device_id: Option<String>,
    runtime_features: Option<RuntimeFeatures>,
    cloud_config: Option<RawJson>,
    remote_config: Option<RawJson>,
    bind_shell: String,
}

#[derive(serde::Serialize)]
struct DeviceListResponse {
    items: Vec<ManagedDeviceItem>,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    deleted_device_ids: Option<Vec<String>>,
}

#[derive(serde::Serialize)]
struct ManagedDeviceItem {
    #[serde(flatten)]
    device: DeviceItem,
    workspace_ids: Vec<String>,
}

#[derive(brz_mysql::FromMysqlRow)]
struct DeviceWorkspaceReference {
    device_id: i64,
    workspace_id: String,
}

/// One response `runtime_features` object (`DeviceInfo.runtime_features`
/// serialized by pydantic).
///
/// The source model emits every known member, so `runtimeTaskCreate`,
/// `interactiveSessions`, and `worktrees` are JSON null when the stored
/// document omits them. `pluginSync` is omitted unless a valid protocol is
/// advertised. `projectEditing` is omitted when unadvertised so verified
/// legacy runtimes retain their version contract. `extensions` carries the members a distribution
/// registers through `register_runtime_feature_normalizer` (the source
/// extension schema registers `desktop`); any other stored member is
/// dropped, exactly like the model's registered-extension filter.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFeatures {
    pub schema_version: i64,
    pub runtime_task_create: Option<RawJson>,
    pub interactive_sessions: Option<RawJson>,
    pub worktrees: Option<RawJson>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_editing: Option<RuntimeProjectEditingFeatures>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_sync: Option<RuntimeProtocolFeatures>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_events: Option<RuntimeProtocolFeatures>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_task_close: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_task_access: Option<RuntimeRemoteTaskAccessFeatures>,
    #[serde(flatten)]
    pub extensions: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProjectEditingFeatures {
    pub multi_roots: Option<bool>,
    pub ai_settings: Option<bool>,
    pub default_project_space: Option<bool>,
    pub plugins: Option<bool>,
}

impl RuntimeProjectEditingFeatures {
    /// An invalid schema can disable features, but cannot enable them.
    pub fn from_value(editing: &Value, valid_header: bool) -> Self {
        let flag = |name| {
            editing
                .get(name)
                .and_then(Value::as_bool)
                .filter(|enabled| valid_header || !enabled)
        };
        Self {
            multi_roots: flag("multiRoots"),
            ai_settings: flag("aiSettings"),
            default_project_space: flag("defaultProjectSpace"),
            plugins: flag("plugins"),
        }
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProtocolFeatures {
    pub protocol_version: i64,
}

impl RuntimeProtocolFeatures {
    /// Keep only an explicitly advertised positive integer protocol version.
    pub fn from_value(value: &serde_json::Value) -> Option<Self> {
        value
            .get("protocolVersion")?
            .as_i64()
            .filter(|version| *version >= 1)
            .map(|protocol_version| Self { protocol_version })
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRemoteTaskAccessFeatures {
    pub version: i64,
    pub enabled: bool,
    pub task_creation: bool,
}

impl RuntimeRemoteTaskAccessFeatures {
    /// Project only the explicitly typed consent advertised by the runtime.
    pub fn from_value(value: &serde_json::Value) -> Option<Self> {
        let version = value
            .get("version")?
            .as_i64()
            .filter(|version| *version == 1)?;
        Some(Self {
            version,
            enabled: value.get("enabled")?.as_bool()?,
            task_creation: match value.get("taskCreation") {
                Some(value) => value.as_bool()?,
                None => false,
            },
        })
    }
}

/// The configured cloud device store's contribution to one listing entry:
/// `CloudDeviceProvider.list_devices` adds this member to its device dict.
///
/// The cloud group of `GET /api/devices` models the application's store. The
/// public default adds nothing, mirroring the store this endpoint was migrated
/// from; a distribution whose store projects the cached Runtime feature
/// document installs its own implementation before route construction.
pub trait CloudRuntimeFeatures: Send + Sync {
    /// `spec` is the device CRD `spec` object and `online` the decoded Redis
    /// online-state document, absent while the device is offline. The result
    /// is the response entry's `runtime_features` member.
    fn project(
        &self,
        _spec: &DeviceSpecInput,
        _online: Option<&OnlineStateInput>,
    ) -> Option<RuntimeFeatures> {
        None
    }
}

/// The public default: the configured store contributes no
/// `runtime_features` member, so the response renders null.
pub struct NoCloudRuntimeFeatures;

impl CloudRuntimeFeatures for NoCloudRuntimeFeatures {}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
struct DeviceDocumentInput {
    spec: Option<DeviceSpecInput>,
    status: Option<OpaqueJson>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
struct DeviceStatusInput {
    #[serde(rename = "lastSeenAt")]
    last_seen_at: Option<String>,
}
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct DeviceSpecInput {
    #[serde(rename = "deviceType")]
    device_type: Option<String>,
    #[serde(rename = "displayName")]
    display_name: Option<String>,
    #[serde(rename = "isDefault")]
    is_default: Option<bool>,
    capabilities: Option<OpaqueJson>,
    /// `spec.cloudConfig`. The cloud provider reads its `sandboxId` when it
    /// decides whether a connected Runtime advertises the desktop capability.
    #[serde(rename = "cloudConfig")]
    pub cloud_config: Option<OpaqueJson>,
    #[serde(rename = "remoteConfig")]
    remote_config: Option<OpaqueJson>,
    #[serde(rename = "bindShell")]
    bind_shell: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    #[serde(rename = "connectionMode")]
    connection_mode: Option<String>,
    #[serde(rename = "clientIp")]
    client_ip: Option<OpaqueJson>,
    #[serde(rename = "runtimeTransferHost")]
    runtime_transfer_host: Option<OpaqueJson>,
    #[serde(rename = "runtimeInstanceId")]
    runtime_instance_id: Option<OpaqueJson>,
    #[serde(rename = "appDeviceId")]
    app_device_id: Option<OpaqueJson>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
pub struct OnlineStateInput {
    executor_version: Option<String>,
    status: Option<String>,
    last_heartbeat: Option<OpaqueJson>,
    running_task_ids: Option<Vec<OpaqueJson>>,
    /// The connected Runtime's feature document, as stored by registration
    /// and heartbeat.
    pub runtime_features: Option<OpaqueJson>,
    runtime_capacity: Option<RuntimeCapacityInput>,
}

impl OnlineStateInput {
    /// The raw `status` reported by the online-state document.
    pub fn status_value(&self) -> Option<&str> {
        self.status.as_deref()
    }
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct RuntimeFeatureInput {
    #[serde(rename = "schemaVersion")]
    schema_version: Option<OpaqueJson>,
    #[serde(rename = "runtimeTaskCreate")]
    runtime_task_create: Option<OpaqueJson>,
    #[serde(rename = "interactiveSessions")]
    interactive_sessions: Option<OpaqueJson>,
    worktrees: Option<OpaqueJson>,
    #[serde(
        rename = "projectEditing",
        deserialize_with = "present_project_editing"
    )]
    project_editing: Option<OpaqueJson>,
    #[serde(rename = "pluginSync")]
    plugin_sync: Option<OpaqueJson>,
    #[serde(rename = "connectionEvents")]
    connection_events: Option<OpaqueJson>,
    #[serde(rename = "projectTaskClose")]
    project_task_close: Option<OpaqueJson>,
    #[serde(rename = "remoteTaskAccess")]
    remote_task_access: Option<OpaqueJson>,
}

fn present_project_editing<'de, D>(deserializer: D) -> Result<Option<OpaqueJson>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    <OpaqueJson as serde::Deserialize>::deserialize(deserializer).map(Some)
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct RuntimeCapacityInput {
    active: Option<i64>,
    limit: Option<i64>,
    active_task_ids: Option<Vec<String>>,
}

/// Runtime capacity slot values (`runtime_capacity_slot_values`): both the
/// active count and the limit are only trusted when the whole capacity
/// payload is internally consistent; otherwise slots are zero.
fn runtime_capacity_slot_values(
    online_info: Option<&JsonProjection<OnlineStateInput>>,
) -> (i64, i64) {
    let slots = || {
        let capacity = online_info?.value.as_ref()?.runtime_capacity.as_ref()?;
        let active = capacity.active?;
        let limit = capacity.limit?;
        let ids = capacity.active_task_ids.as_ref()?;
        if active < 0
            || !(1..=20).contains(&limit)
            || ids.len() as i64 != active
            || ids.iter().any(|id| id.is_empty())
        {
            return None;
        }
        if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
            return None;
        }
        Some((active, limit))
    };
    slots().unwrap_or((0, 0))
}

/// `_is_update_available`: absent current version means an update is
/// available; otherwise compare semantically and treat parse failures as no
/// update.
fn is_update_available(current: Option<&str>, latest: Option<&str>) -> bool {
    let Some(current) = current else {
        return true;
    };
    let Some(latest) = latest else {
        return false;
    };
    match (semver_parts(current), semver_parts(latest)) {
        (Some(current), Some(latest)) => current < latest,
        _ => false,
    }
}

/// Numeric semantic-version core (`packaging.version.parse` core numeric
/// comparison for the dotted versions used by the executor).
fn semver_parts(version: &str) -> Option<Vec<i64>> {
    let core = version.split(['-', '+']).next()?;
    let mut parts = Vec::new();
    for part in core.split('.') {
        parts.push(part.trim().parse::<i64>().ok()?);
    }
    Some(parts)
}

/// One Redis `GET device:online:<user_id>:<device_id>` decoded as JSON,
/// matching `LocalDeviceProvider._get_online_info`.
async fn get_online_info(
    state: &DevicesState,
    user_id: i64,
    device_id: &str,
) -> Option<JsonProjection<OnlineStateInput>> {
    cache_manager_get(state.redis.as_ref(), &online_key(user_id, device_id)).await
}

/// Cloud listing (`application CloudDeviceProvider.list_devices`).
///
/// Per device: `GET` online info, `GET` online info again inside
/// `get_slot_usage` followed by the routed running-task read, then
/// `GET executor:latest_version`. Slot usage is derived from the second
/// online payload: `used` is the number of running task IDs and `max` is
/// always 0 (`cloud device slot limit`).
async fn list_cloud_devices(
    state: &DevicesState,
    user_id: i64,
    kinds: &[DeviceKindRow],
    request_id: Option<&str>,
) -> Result<Vec<DeviceItem>, FastApiError> {
    let cloud: Vec<&DeviceKindRow> = kinds
        .iter()
        .filter(|row| DeviceType::from_spec(&spec(row)) == DeviceType::Cloud)
        .collect();
    let mut result = Vec::new();
    for row in cloud {
        let spec = spec(row);
        let device_id = row.name.clone();
        let online = get_online_info(state, user_id, &device_id).await;
        let online_state = online.as_ref().and_then(|info| info.value.as_ref());
        // get_slot_usage re-reads the online payload from Redis, then loads
        // the reported running tasks from the routed task table.
        let slot_online = get_online_info(state, user_id, &device_id).await;
        let slot_used = slot_online.as_ref().map_or(0, online_running_count);
        let running_tasks = match slot_online.as_ref() {
            Some(info) => {
                list_running_tasks(&*state.task_store, user_id, online_running_task_ids(info))
                    .await
                    .map_err(running_tasks_error)?
            }
            None => Vec::new(),
        };
        let executor_version = online_state
            .as_ref()
            .and_then(|info| info.executor_version.clone());
        let published_version = state
            .executor_version
            .latest_published_version(request_id)
            .await;
        let cloud_upgrade_reminder = executor_version
            .as_deref()
            .zip(published_version.as_deref())
            .and_then(|(current, published)| {
                state
                    .executor_version
                    .cloud_upgrade_threshold
                    .reminder(current, published)
            });
        let latest_version =
            published_version.or_else(|| Some(EXECUTOR_LATEST_VERSION_DEFAULT.to_string()));
        let update_available =
            is_update_available(executor_version.as_deref(), latest_version.as_deref());
        let status = online_status(online.as_ref());
        result.push(DeviceItem {
            id: row.id,
            execution_target_id: None,
            device_id,
            name: spec
                .display_name
                .clone()
                .unwrap_or_else(|| row.name.clone()),
            status,
            is_default: spec.is_default.unwrap_or(false),
            last_seen_at: last_seen_at(row.json.0.value.as_ref(), online_state),
            last_heartbeat: online_state
                .as_ref()
                .and_then(|info| info.last_heartbeat.as_ref().map(OpaqueJson::to_raw_value)),
            device_type: DeviceType::Cloud,
            connection_mode: "websocket".to_string(),
            capabilities: spec.capabilities.as_ref().map(OpaqueJson::to_raw_value),
            slot_used,
            slot_max: 0,
            running_tasks,
            executor_version,
            latest_version,
            update_available,
            cloud_upgrade_reminder,
            socket_device_id: None,
            runtime_features: state
                .cloud_runtime_features
                .project(&spec, online_state)
                .or_else(|| online_state.and_then(project_runtime_features)),
            cloud_config: spec.cloud_config.as_ref().map(OpaqueJson::to_raw_value),
            remote_config: None,
            client_ip: spec.client_ip.as_ref().map(OpaqueJson::to_raw_value),
            runtime_transfer_host: spec
                .runtime_transfer_host
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            runtime_instance_id: spec
                .runtime_instance_id
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            app_device_id: spec.app_device_id.as_ref().map(OpaqueJson::to_raw_value),
            bind_shell: spec
                .bind_shell
                .clone()
                .unwrap_or_else(|| "claudecode".to_string()),
        });
    }
    Ok(result)
}

/// A failed running-task read is a database failure of the device listing,
/// which the source propagates out of `list_devices`.
fn running_tasks_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "running task lookup failure");
    internal_error()
}

/// The deployed cloud provider's slot `used` value: the length of the
/// reported `running_task_ids` list (`get_slot_usage`).
fn online_running_count(info: &JsonProjection<OnlineStateInput>) -> i64 {
    info.value
        .as_ref()
        .and_then(|info| info.running_task_ids.as_ref())
        .map(|ids| ids.len() as i64)
        .unwrap_or(0)
}

/// The running task ids of one online payload (`get_slot_usage` passes the
/// reported list straight to `task_store.list_by_ids`); an entry that is not
/// an integer cannot select a task and is dropped.
fn online_running_task_ids(info: &JsonProjection<OnlineStateInput>) -> Vec<i64> {
    info.value
        .as_ref()
        .and_then(|info| info.running_task_ids.as_ref())
        .map(|ids| ids.iter().filter_map(OpaqueJson::project::<i64>).collect())
        .unwrap_or_default()
}

fn online_status(online: Option<&JsonProjection<OnlineStateInput>>) -> String {
    if online.is_some() {
        online
            .and_then(|info| info.value.as_ref())
            .and_then(|info| info.status.as_deref())
            .unwrap_or("online")
            .to_string()
    } else {
        "offline".to_string()
    }
}

/// Local/app/remote shared listing (`LocalDeviceProvider.list_devices`).
///
/// One batched `MGET` across the group's devices, then one
/// `executor:latest_version` lookup.
async fn list_mget_devices(
    state: &DevicesState,
    user_id: i64,
    kinds: &[DeviceKindRow],
    device_type: DeviceType,
    request_id: Option<&str>,
) -> Vec<DeviceItem> {
    let group: Vec<&DeviceKindRow> = kinds
        .iter()
        .filter(|row| DeviceType::from_spec(&spec(row)) == device_type)
        .collect();
    if group.is_empty() {
        return Vec::new();
    }
    // Source `LocalDeviceProvider.list_devices` uses `record_route_id` for the
    // Redis online key: `app-record-<id>` for App devices, `Kind.name` otherwise.
    let route_ids: Vec<String> = group
        .iter()
        .map(|row| record_route_id(row, device_type))
        .collect();
    let keys: Vec<String> = route_ids
        .iter()
        .map(|rid| online_key(user_id, rid))
        .collect();
    let online_map: Vec<Option<JsonProjection<OnlineStateInput>>> =
        cache_manager_mget(state.redis.as_ref(), keys.clone()).await;
    let latest_version = state.executor_version.latest_version(request_id).await;
    let mut result = Vec::new();
    for (row, online) in group.iter().zip(online_map.iter()) {
        let spec = spec(row);
        let online = online.as_ref();
        let online_state = online.and_then(|info| info.value.as_ref());
        let (slot_used, slot_max) = runtime_capacity_slot_values(online);
        let executor_version = online_state
            .as_ref()
            .and_then(|info| info.executor_version.clone());
        let update_available =
            is_update_available(executor_version.as_deref(), latest_version.as_deref());
        let status = online_status(online);
        // Source `LocalDeviceProvider.list_devices` sets execution_target_id and
        // socket_device_id to `record_route_id` for App devices, None otherwise.
        // Remote registrations route by the persisted record name, which can
        // differ from the reported deviceId after an identity collision.
        let (execution_target_id, socket_device_id, cloud_config, remote_config) = match device_type
        {
            DeviceType::App => {
                let rid = record_route_id(row, device_type);
                (Some(rid.clone()), Some(rid), None, None)
            }
            DeviceType::Remote => (
                None,
                Some(row.name.clone()),
                None,
                spec.remote_config.as_ref().map(OpaqueJson::to_raw_value),
            ),
            DeviceType::Cloud => (
                None,
                Some(spec.device_id.clone().unwrap_or_else(|| row.name.clone())),
                spec.cloud_config.as_ref().map(OpaqueJson::to_raw_value),
                None,
            ),
            _ => (None, None, None, None),
        };
        result.push(DeviceItem {
            id: row.id,
            execution_target_id,
            device_id: row.name.clone(),
            name: spec
                .display_name
                .clone()
                .unwrap_or_else(|| row.name.clone()),
            status,
            is_default: spec.is_default.unwrap_or(false),
            last_seen_at: last_seen_at(row.json.0.value.as_ref(), online_state),
            last_heartbeat: online_state
                .as_ref()
                .and_then(|info| info.last_heartbeat.as_ref().map(OpaqueJson::to_raw_value)),
            device_type,
            connection_mode: spec
                .connection_mode
                .clone()
                .unwrap_or_else(|| "websocket".to_string()),
            capabilities: spec.capabilities.as_ref().map(OpaqueJson::to_raw_value),
            slot_used,
            slot_max,
            // `LocalDeviceProvider.list_devices` and
            // `RemoteDeviceProvider.list_devices` report no running tasks;
            // only the cloud provider resolves them from the task table.
            running_tasks: Vec::new(),
            executor_version,
            latest_version: latest_version.clone(),
            update_available,
            cloud_upgrade_reminder: None,
            client_ip: spec.client_ip.as_ref().map(OpaqueJson::to_raw_value),
            runtime_transfer_host: spec
                .runtime_transfer_host
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            runtime_instance_id: spec
                .runtime_instance_id
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            app_device_id: spec.app_device_id.as_ref().map(OpaqueJson::to_raw_value),
            socket_device_id,
            runtime_features: online_state.and_then(project_runtime_features),
            cloud_config,
            remote_config,
            bind_shell: spec
                .bind_shell
                .clone()
                .unwrap_or_else(|| "claudecode".to_string()),
        });
    }
    result
}

/// Extract the `spec` object from a Kind row's JSON column.
pub fn spec(row: &DeviceKindRow) -> DeviceSpecInput {
    row.json
        .0
        .value
        .as_ref()
        .and_then(|document| document.spec.clone())
        .unwrap_or_default()
}

fn last_seen_at(
    document: Option<&DeviceDocumentInput>,
    online: Option<&OnlineStateInput>,
) -> Option<String> {
    let stored = document
        .and_then(|document| document.status.as_ref())
        .and_then(OpaqueJson::project::<DeviceStatusInput>)
        .and_then(|status| status.last_seen_at);
    let observed = online
        .and_then(|info| info.last_heartbeat.as_ref())
        .and_then(OpaqueJson::project::<String>);
    crate::device_presence::latest_online_time(stored.as_deref(), observed.as_deref())
}

/// Reproduce the source `DeviceInfo` projection of the Redis online-state
/// `runtime_features` dict for a provider whose dict carries it verbatim.
///
/// The stored dict is `RuntimeFeatures.model_dump(by_alias=True,
/// exclude_none=True)`, so it may carry `schemaVersion`, `runtimeTaskCreate`,
/// `interactiveSessions`, `worktrees`, and `projectEditing`. The endpoint's `DeviceInfo` model
/// re-validates through `RuntimeFeatures` and FastAPI serializes the response
/// with `by_alias=True` (the framework default):
/// - `schemaVersion` is required (ge=1); invalid envelopes stay absent unless
///   explicit project editing metadata must retain conservative write denials.
/// - `runtimeTaskCreate`, `interactiveSessions`, and `worktrees` are always
///   emitted: the stored value round-trips, or null when absent (the model's
///   Optional defaults).
/// - `projectEditing` is omitted when absent. Explicit malformed advertisements
///   retain a conservative object; only actual booleans authorize writes.
/// - `pluginSync` preserves an explicit positive integer protocol version;
///   absent or malformed advertisements never opt a legacy device in.
/// - Any other stored key is dropped unless the distribution registers it as
///   an extension feature.
fn project_runtime_features(info: &OnlineStateInput) -> Option<RuntimeFeatures> {
    let features = info
        .runtime_features
        .as_ref()?
        .project::<RuntimeFeatureInput>()?;
    let valid_schema_version = features
        .schema_version
        .as_ref()
        .and_then(|value| value.to_value().as_i64())
        .filter(|version| *version >= 1);
    let valid_header = valid_schema_version.is_some();
    let schema_version =
        valid_schema_version.or_else(|| features.project_editing.as_ref().map(|_| 1))?;
    Some(RuntimeFeatures {
        schema_version,
        runtime_task_create: features
            .runtime_task_create
            .as_ref()
            .filter(|_| valid_header)
            .map(OpaqueJson::to_raw_value),
        interactive_sessions: features
            .interactive_sessions
            .as_ref()
            .filter(|_| valid_header)
            .map(OpaqueJson::to_raw_value),
        worktrees: features
            .worktrees
            .as_ref()
            .filter(|_| valid_header)
            .map(OpaqueJson::to_raw_value),
        project_editing: features.project_editing.as_ref().map(|value| {
            RuntimeProjectEditingFeatures::from_value(&value.to_value(), valid_header)
        }),
        plugin_sync: features
            .plugin_sync
            .as_ref()
            .filter(|_| valid_header)
            .and_then(|value| RuntimeProtocolFeatures::from_value(&value.to_value())),
        connection_events: features
            .connection_events
            .as_ref()
            .filter(|_| valid_header)
            .and_then(|value| RuntimeProtocolFeatures::from_value(&value.to_value())),
        project_task_close: features
            .project_task_close
            .as_ref()
            .filter(|_| valid_header)
            .and_then(|value| value.to_value().as_bool()),
        extensions: serde_json::Map::new(),
        remote_task_access: features
            .remote_task_access
            .as_ref()
            .filter(|_| valid_header)
            .and_then(|value| RuntimeRemoteTaskAccessFeatures::from_value(&value.to_value())),
    })
}

impl DeviceItem {
    /// Route selected by an IM client, including record-scoped App identities.
    pub fn execution_target_id(&self) -> &str {
        self.execution_target_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.device_id)
            .trim()
    }

    /// The logical `device_id` the source listing dict carries.
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// The `name` the source listing dict carries.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The `device_type` discriminator the source listing dict carries.
    pub fn device_type(&self) -> DeviceType {
        self.device_type
    }

    /// The `status` the source listing dict carries.
    pub fn status(&self) -> &str {
        &self.status
    }
}

fn raw_json_string(value: Option<&RawJson>) -> Option<String> {
    let serialized = serde_json::to_value(value?).ok()?;
    let trimmed = serialized.as_str()?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn opaque_json_string(value: Option<&OpaqueJson>) -> Option<String> {
    let projected = value?.project::<String>()?;
    let trimmed = projected.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn parse_candidate_deleted_device_ids(raw: Option<&str>) -> Result<Vec<String>, FastApiError> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut unique = std::collections::BTreeSet::<String>::new();
    for segment in raw.split(',') {
        let trimmed = segment.trim();
        if !trimmed.is_empty() {
            unique.insert(trimmed.to_owned());
            if unique.len() > MAX_DELETED_DEVICE_IDS_PER_REQUEST {
                return Err(FastApiError::detail(
                    brz_http_server::StatusCode::BAD_REQUEST,
                    serde_json::json!({
                        "detail": format!(
                            "deleted_device_ids supports at most {MAX_DELETED_DEVICE_IDS_PER_REQUEST} ids per request"
                        )
                    })
                    .to_string(),
                ));
            }
        }
    }
    Ok(unique.into_iter().collect())
}

fn parse_app_record_id(candidate: &str) -> Option<i64> {
    let suffix = candidate.strip_prefix("app-record-")?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    suffix.parse::<i64>().ok().filter(|&id| id > 0)
}

fn sql_placeholders(count: usize) -> String {
    let mut result = String::with_capacity(count.saturating_mul(3));
    for index in 0..count {
        if index > 0 {
            result.push_str(", ");
        }
        result.push('?');
    }
    result
}

async fn fetch_deleted_device_kind_rows<M: brz_mysql::Mysql + ?Sized>(
    mysql: &M,
    user_id: i32,
    candidate_ids: &[String],
) -> brz_mysql::MysqlResult<Vec<DeletedDeviceKindRow>> {
    if candidate_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut device_names = Vec::<String>::new();
    let mut app_record_ids = Vec::<i64>::new();
    for candidate in candidate_ids {
        if let Some(record_id) = parse_app_record_id(candidate) {
            app_record_ids.push(record_id);
        } else {
            device_names.push(candidate.clone());
        }
    }

    let mut rows = Vec::<DeletedDeviceKindRow>::new();
    let mut seen_row_ids = std::collections::HashSet::<i64>::new();

    // Uses idx_kinds_name_kind_ns_active(name, kind, namespace, is_active) so
    // lookup cost depends only on the requested candidates, not deletion history.
    for batch in device_names.chunks(DELETED_DEVICE_LOOKUP_BATCH_SIZE) {
        let sql = format!(
            "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.json AS kinds_json \
             FROM kinds \
             WHERE kinds.name IN ({}) AND kinds.kind = 'Device' \
             AND kinds.namespace = 'default' AND kinds.is_active = false \
             AND kinds.user_id = ?",
            sql_placeholders(batch.len()),
        );
        let mut params = Vec::with_capacity(batch.len() + 1);
        for name in batch {
            params.push(DeletedLookupArg::Str(name.clone()));
        }
        params.push(DeletedLookupArg::I32(user_id));
        let batch_rows: Vec<DeletedDeviceKindRow> = mysql.fetch_all(&sql, params).await?;
        for row in batch_rows {
            if seen_row_ids.insert(row.id) {
                rows.push(row);
            }
        }
    }

    // Uses PRIMARY KEY(id) for app-record-<id> route identifiers.
    for batch in app_record_ids.chunks(DELETED_DEVICE_LOOKUP_BATCH_SIZE) {
        let sql = format!(
            "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.json AS kinds_json \
             FROM kinds \
             WHERE kinds.id IN ({}) AND kinds.user_id = ? AND kinds.kind = 'Device' \
             AND kinds.namespace = 'default' AND kinds.is_active = false",
            sql_placeholders(batch.len()),
        );
        let mut params = Vec::with_capacity(batch.len() + 1);
        for &id in batch {
            params.push(DeletedLookupArg::I64(id));
        }
        params.push(DeletedLookupArg::I32(user_id));
        let batch_rows: Vec<DeletedDeviceKindRow> = mysql.fetch_all(&sql, params).await?;
        for row in batch_rows {
            if seen_row_ids.insert(row.id) {
                rows.push(row);
            }
        }
    }

    Ok(rows)
}

fn collect_active_device_aliases(active_items: &[DeviceItem]) -> std::collections::HashSet<String> {
    let mut active_aliases = std::collections::HashSet::<String>::new();
    let mut record_active = |candidate: Option<&str>| {
        if let Some(trimmed) = candidate.map(str::trim).filter(|value| !value.is_empty()) {
            active_aliases.insert(trimmed.to_owned());
        }
    };
    for item in active_items {
        record_active(Some(&item.device_id));
        record_active(item.execution_target_id.as_deref());
        record_active(item.socket_device_id.as_deref());
        let app_id = raw_json_string(item.app_device_id.as_ref());
        record_active(app_id.as_deref());
        let runtime_id = raw_json_string(item.runtime_instance_id.as_ref());
        record_active(runtime_id.as_deref());
    }
    active_aliases
}

fn collect_deleted_remote_device_ids_with_active(
    deleted_rows: &[DeletedDeviceKindRow],
    active_aliases: &std::collections::HashSet<String>,
) -> Vec<String> {
    let mut deleted_ids = std::collections::BTreeSet::<String>::new();
    let mut record_deleted = |candidate: Option<&str>| {
        if let Some(trimmed) = candidate
            .map(str::trim)
            .filter(|value| !value.is_empty() && !active_aliases.contains(*value))
        {
            deleted_ids.insert(trimmed.to_owned());
        }
    };
    for row in deleted_rows {
        let spec = row
            .json
            .0
            .value
            .as_ref()
            .and_then(|document| document.spec.clone())
            .unwrap_or_default();
        let device_type = DeviceType::from_spec(&spec);
        if !matches!(
            device_type,
            DeviceType::Cloud | DeviceType::Remote | DeviceType::App
        ) {
            continue;
        }
        record_deleted(Some(&row.name));
        record_deleted(spec.device_id.as_deref());
        let app_id = opaque_json_string(spec.app_device_id.as_ref());
        record_deleted(app_id.as_deref());
        let runtime_id = opaque_json_string(spec.runtime_instance_id.as_ref());
        record_deleted(runtime_id.as_deref());
        if device_type == DeviceType::App {
            let route_id = format!("app-record-{}", row.id);
            record_deleted(Some(&route_id));
        }
    }
    deleted_ids.into_iter().collect()
}

#[cfg(test)]
fn collect_deleted_remote_device_ids(
    deleted_rows: &[DeletedDeviceKindRow],
    active_items: &[DeviceItem],
) -> Vec<String> {
    let active_aliases = collect_active_device_aliases(active_items);
    collect_deleted_remote_device_ids_with_active(deleted_rows, &active_aliases)
}

/// GET /api/devices: the devices free function, injecting the process-lifetime
/// application state.
#[brz_http_server::get("/api/devices")]
async fn get_all_devices(
    #[inject(state)] state: &DevicesState,
    #[header("x-request-id")] request_id: Option<String>,
    #[auth] user: RuntimeAccount,
    query: brz_http_server::Query<DevicesQuery>,
) -> Result<DeviceListResponse, FastApiError> {
    let candidate_deleted_ids =
        parse_candidate_deleted_device_ids(query.deleted_device_ids.as_deref())?;
    if query.deleted_only {
        if candidate_deleted_ids.is_empty() {
            return Ok(DeviceListResponse {
                items: Vec::new(),
                total: 0,
                deleted_device_ids: Some(Vec::new()),
            });
        }
        let deleted_rows =
            fetch_deleted_device_kind_rows(&state.mysql, user.id, &candidate_deleted_ids)
                .await
                .map_err(|error| {
                    tracing::error!(%error, "deleted device kinds lookup failed");
                    internal_error()
                })?;
        let deleted_ids = if deleted_rows.is_empty() {
            Vec::new()
        } else {
            collect_deleted_remote_device_ids_with_active(
                &deleted_rows,
                &std::collections::HashSet::new(),
            )
        };
        return Ok(DeviceListResponse {
            items: Vec::new(),
            total: 0,
            deleted_device_ids: Some(deleted_ids),
        });
    }
    let items = list_all_devices(state, user.id, request_id.as_deref()).await?;
    let deleted_future = async {
        if candidate_deleted_ids.is_empty() {
            return Ok(None);
        }
        let active_aliases = collect_active_device_aliases(&items);
        let unresolved_candidates: Vec<String> = candidate_deleted_ids
            .iter()
            .filter(|id| !active_aliases.contains(id.as_str()))
            .cloned()
            .collect();
        if unresolved_candidates.is_empty() {
            return Ok(Some(Vec::new()));
        }
        let deleted_rows =
            fetch_deleted_device_kind_rows(&state.mysql, user.id, &unresolved_candidates)
                .await
                .map_err(|error| {
                    tracing::error!(%error, "deleted device kinds lookup failed");
                    internal_error()
                })?;
        if deleted_rows.is_empty() {
            return Ok(Some(Vec::new()));
        }
        Ok::<Option<Vec<String>>, FastApiError>(Some(
            collect_deleted_remote_device_ids_with_active(&deleted_rows, &active_aliases),
        ))
    };
    let references_future = async {
        if items.is_empty() {
            return Ok::<Vec<DeviceWorkspaceReference>, FastApiError>(Vec::new());
        }
        state
            .mysql
            .fetch_all(
                "SELECT DISTINCT device.id AS device_id, membership.entity_id AS workspace_id \
                 FROM resource_members membership JOIN kinds device ON device.id = membership.resource_id \
                 WHERE device.user_id = ? AND device.kind = 'Device' AND device.namespace = 'default' \
                 AND device.is_active = true AND membership.resource_type = 'Device' \
                 AND membership.entity_type = 'workspace' AND membership.status = 'approved'",
                (user.id,),
            )
            .await
            .map_err(|error| {
                tracing::error!(%error, "device workspace reference lookup failed");
                internal_error()
            })
    };
    let (deleted_device_ids, references) = tokio::try_join!(deleted_future, references_future)?;
    let mut workspaces = std::collections::HashMap::<i64, Vec<String>>::new();
    for reference in references {
        workspaces
            .entry(reference.device_id)
            .or_default()
            .push(reference.workspace_id);
    }
    Ok(DeviceListResponse {
        total: items.len(),
        items: items
            .into_iter()
            .map(|device| ManagedDeviceItem {
                workspace_ids: workspaces.remove(&device.id).unwrap_or_default(),
                device,
            })
            .collect(),
        deleted_device_ids,
    })
}

/// `device_service.get_all_devices`: every registered provider lists its
/// devices for the user and the results are concatenated in provider
/// registration order (cloud, local, app, remote). Shared by `GET /api/devices`
/// and `GET /api/v1/runtime-profiles`, whose source both call this listing.
pub async fn list_all_devices(
    state: &DevicesState,
    user_id: i32,
    request_id: Option<&str>,
) -> Result<Vec<DeviceItem>, FastApiError> {
    // Source queries `kinds` once per provider in registration order:
    // cloud, local, app, remote.
    let mut items: Vec<DeviceItem> = Vec::new();
    for device_type in [
        DeviceType::Cloud,
        DeviceType::Local,
        DeviceType::App,
        DeviceType::Remote,
    ] {
        let kinds: Result<Vec<DeviceKindRow>, _> =
            state.mysql.fetch_all(KINDS_QUERY, (user_id,)).await;
        let kinds = match kinds {
            Ok(rows) => rows,
            Err(error) => {
                tracing::error!(%error, "kinds database dependency failure");
                return Err(internal_error());
            }
        };
        match device_type {
            DeviceType::Cloud => {
                items.extend(list_cloud_devices(state, user_id.into(), &kinds, request_id).await?)
            }
            other => items
                .extend(list_mget_devices(state, user_id.into(), &kinds, other, request_id).await),
        }
    }
    Ok(items)
}

/// Source `python_exception_handler` 500 response shape.
pub fn internal_error() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
        serde_json::json!({"error_code": 500, "detail": "Internal server error"}).to_string(),
    )
}

#[cfg(test)]
#[path = "devices_tests.rs"]
mod tests;
