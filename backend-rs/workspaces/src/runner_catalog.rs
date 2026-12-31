// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/resources/execution-environments` — the authorized runner
//! catalog (`app.api.endpoints.workspaces.list_runner_catalog`, router prefix
//! `/v1/resources` under the app prefix `/api`) ->
//! `app.services.runner_catalog.environment_catalog`.
//!
//! The source pipeline runs on the request's SQLAlchemy session:
//!
//! 1. `get_current_user_jwt_apikey_tasktoken`: FastAPI caches
//!    `Depends(get_db)`, so the flexible dependency's labeled `users` by-name
//!    lookup is the first statement of the same transaction the handler uses.
//!    [`TransactionFlexibleUser`] defers that read to this handler;
//! 2. the optional `?project_id=` branch — `require_cloud_project_role`
//!    (`Viewer`) then `project_environment_ids` on that transaction;
//! 3. `visible_environment_ids`: the caller's active `Device` kinds rows, the
//!    `readable_workspace_ids` join, the approved `Device` grants of every
//!    readable workspace, and the project ids from step 2;
//! 4. the `kinds` rows for the union of those ids;
//! 5. `execution_environment_statuses`: one Redis `MGET` of the per-device
//!    online keys (`device:online:<owner>:<connection route>`) with the
//!    `matching_online_info` Runtime-instance check;
//! 6. `save_catalog`'s `db.refresh(json, with_for_update=True)` read for every
//!    online device. The persisted `spec.runnerCatalog` capability report is
//!    the device's current report (`runtime.tasks.pull` stores it), so the
//!    refreshed document is what the response renders;
//! 7. `db.commit()`.
//!
//! Connected devices refresh concurrently. Persist valid reports only after
//! reloading the latest configuration under a row lock.
use std::collections::{HashMap, HashSet};
use wegent_python_compat::py_set_order::SetOrder;

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, MysqlTransactionService};
use serde_json::{Map, Value, json};
use wegent_access::workspace_visibility::readable_workspace_ids_sql;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::flexible_auth::{TransactionFlexibleUser, flexible_user_in_transaction};
use wegent_python_compat::json_compat::{python_str, python_truthy};

use crate::http_compat::FastApiError;
use crate::{DevicePresence, ProjectEnvironments, WorkspaceState};

/// `kinds` projection rendered by `db.query(Kind)` (SQLAlchemy labels every
/// column `kinds_<name>`).
const KIND_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at";

/// `resource_members` projection rendered by `db.query(ResourceMember)`.
const RESOURCE_MEMBER_COLUMNS: &str = "resource_members.id AS resource_members_id, \
     resource_members.resource_type AS resource_members_resource_type, \
     resource_members.resource_id AS resource_members_resource_id, \
     resource_members.entity_type AS resource_members_entity_type, \
     resource_members.entity_id AS resource_members_entity_id, \
     resource_members.entity_display_name AS resource_members_entity_display_name, \
     resource_members.user_id AS resource_members_user_id, \
     resource_members.`role` AS resource_members_role, \
     resource_members.status AS resource_members_status, \
     resource_members.invited_by_user_id AS resource_members_invited_by_user_id, \
     resource_members.share_link_id AS resource_members_share_link_id, \
     resource_members.reviewed_by_user_id AS resource_members_reviewed_by_user_id, \
     resource_members.reviewed_at AS resource_members_reviewed_at, \
     resource_members.copied_resource_id AS resource_members_copied_resource_id, \
     resource_members.requested_at AS resource_members_requested_at, \
     resource_members.created_at AS resource_members_created_at, \
     resource_members.updated_at AS resource_members_updated_at";

/// `VALID_CLOUD_PROJECT_MEMBER_ROLES` (`cloud_project_visibility`).
pub(super) const VALID_WORKSPACE_MEMBER_ROLES: &str =
    "('Owner', 'Maintainer', 'Developer', 'Viewer', 'Reporter')";

/// `device_grants`' executable roles (`runner_routing.device_grants`).
const DEVICE_GRANT_ROLES: &str = "('Owner', 'Maintainer', 'Developer')";

/// The persisted device types (`app.schemas.device.DeviceType`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeviceKindType {
    Cloud,
    Local,
    App,
    Remote,
}

/// One `kinds` Device row with the fields this endpoint consumes.
#[derive(Debug, FromMysqlRow)]
pub struct DeviceKindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_user_id")]
    pub user_id: i32,
    #[mysql(rename = "kinds_name")]
    pub name: String,
    #[mysql(rename = "kinds_json")]
    pub json: Json<Value>,
}

impl DeviceKindRow {
    pub fn connection_route(&self) -> String {
        connection_route_id(self.id, &self.name, spec_of(document_of(&self.json.0)))
    }

    pub fn online_status(&self, info: Option<&Value>) -> &'static str {
        let document = document_of(&self.json.0);
        let spec = spec_of(document);
        let info = match device_kind_type(spec) {
            DeviceKindType::Local | DeviceKindType::App => matching_online_info(spec, info),
            DeviceKindType::Cloud | DeviceKindType::Remote => info,
        };
        if matches!(raw_status(info), Some("online" | "busy")) {
            "online"
        } else {
            "offline"
        }
    }
}

/// One owned-device `kinds` row (`db.query(Kind).filter_by(...)`).
#[derive(Debug, FromMysqlRow)]
struct OwnedDeviceRow {
    #[mysql(rename = "kinds_id")]
    id: i64,
}

/// One readable-workspace id (`select(Kind.id)`).
#[derive(Debug, FromMysqlRow)]
struct WorkspaceIdRow {
    id: i64,
}

/// One approved `Device` grant (`db.query(ResourceMember)`).
#[derive(Debug, FromMysqlRow)]
struct DeviceGrantRow {
    #[mysql(rename = "resource_members_resource_id")]
    resource_id: i64,
}

/// `SELECT kinds.json ... FOR UPDATE`'s single column.
#[derive(Debug, FromMysqlRow)]
struct DeviceJsonRow {
    json: Json<Value>,
}

/// `RunnerCatalog` (`app.schemas.runner_routing`) entries in the source schema
/// field order: snowflake ids serialize as strings.
#[derive(Debug, serde::Serialize)]
struct RunnerCatalogEntry {
    id: String,
    device_key: String,
    name: String,
    owner_type: String,
    owner_id: String,
    status: String,
    project_authorized: bool,
    catalog_error: Option<String>,
    models: Vec<Value>,
    runtimes: Vec<Value>,
}

/// The source returns a bare JSON array (`async def list_runner_catalog` has no
/// `response_model`).
#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
struct RunnerCatalogResponse(Vec<RunnerCatalogEntry>);

/// `list_runner_catalog` query parameters: `project_id: str | None = None`.
#[derive(Debug, Default, serde::Deserialize)]
pub struct RunnerCatalogQuery {
    #[serde(default)]
    pub project_id: Option<String>,
    pub device_id: Option<String>,
}

/// FastAPI's unhandled-exception response.
fn internal_error() -> FastApiError {
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// A dependency failure logged before the source's generic 500 mapping.
fn dependency_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "resources execution-environments dependency failure");
    internal_error()
}

fn catalog_failure() -> FastApiError {
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// `db.query(Kind).filter_by(user_id=..., namespace="default", kind="Device",
/// is_active=True)`.
fn owned_devices_sql(user_id: i32) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = {user_id} AND kinds.namespace = 'default' AND kinds.kind = 'Device' AND kinds.is_active = true"
    )
}

/// `runner_routing.device_grants(db, "workspace", str(workspace_id))`.
fn workspace_device_grants_sql(workspace_id: i64) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Device' AND resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace_id}' AND resource_members.status = 'approved' AND resource_members.`role` IN {DEVICE_GRANT_ROLES}"
    )
}

/// `db.query(Kind).filter(Kind.id.in_(ids), Kind.is_active.is_(True))`: the
/// id list is bound, and an empty set keeps SQLAlchemy's always-false guard.
fn devices_by_ids_sql(
    ids: &[i64],
) -> (
    String,
    Vec<wegent_backend_persistence::sql_support::StatementArg>,
) {
    let (filter, arguments) =
        wegent_backend_persistence::sql_support::id_in_clause("kinds.id", ids);
    (
        format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {filter} AND kinds.is_active IS true"),
        arguments,
    )
}

/// `db.refresh(device, attribute_names=["json"], with_for_update=True)`.
fn locked_document_sql(device_id: i64) -> String {
    format!("SELECT kinds.json \nFROM kinds \nWHERE kinds.id = {device_id} FOR UPDATE")
}

/// `device_kind_type`: `spec.deviceType` with a `local` default; an unknown or
/// non-string value also falls back to `local`.
fn device_kind_type(spec: &Value) -> DeviceKindType {
    match spec.get("deviceType") {
        Some(Value::String(text)) => match text.as_str() {
            "cloud" => DeviceKindType::Cloud,
            "app" => DeviceKindType::App,
            "remote" => DeviceKindType::Remote,
            _ => DeviceKindType::Local,
        },
        _ => DeviceKindType::Local,
    }
}

/// `spec.get("deviceId") or cloudConfig.get("deviceId")` by Python truthiness.
fn spec_device_id(spec: &Value) -> Option<&Value> {
    spec.get("deviceId")
        .filter(|value| python_truthy(value))
        .or_else(|| {
            spec.get("cloudConfig")
                .and_then(|cloud| cloud.get("deviceId"))
                .filter(|value| python_truthy(value))
        })
}

/// `runtime_device_route_id`: App devices use `app-record-<id>`; every other
/// type keeps `str(spec.deviceId or cloudConfig.deviceId or name).strip()`.
fn runtime_device_route_id(device_id: i64, name: &str, spec: &Value) -> String {
    if device_kind_type(spec) == DeviceKindType::App {
        return format!("app-record-{device_id}");
    }
    match spec_device_id(spec) {
        Some(value) => python_str(value).trim().to_string(),
        None => name.to_string(),
    }
}

/// `device_connection_route_id`: cloud devices connect under
/// `spec.deviceId` / `cloudConfig.deviceId` / `name`; every other type keeps
/// its record route.
fn connection_route_id(device_id: i64, name: &str, spec: &Value) -> String {
    match device_kind_type(spec) {
        DeviceKindType::Cloud => spec_device_id(spec)
            .map(python_str)
            .unwrap_or_else(|| name.to_string()),
        DeviceKindType::App => format!("app-record-{device_id}"),
        DeviceKindType::Local | DeviceKindType::Remote => name.to_string(),
    }
}

/// Python's `value.get(key)` where a JSON null reads as `None`.
fn python_get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|value| !value.is_null())
}

/// `matching_online_info`: a shared Redis key is not proof that this database
/// Runtime is online. A missing document never matches; `app` devices without
/// a persisted `runtimeInstanceId` never match; a device whose persisted id
/// differs from the observed one (or that persisted one while the document
/// reports another) does not match.
fn matching_online_info<'a>(spec: &Value, online: Option<&'a Value>) -> Option<&'a Value> {
    let online = online?;
    let persisted = python_get(spec, "runtimeInstanceId");
    let observed = python_get(online, "runtime_instance_id");
    let is_app = spec.get("deviceType").and_then(Value::as_str) == Some("app");
    if is_app && !persisted.is_some_and(python_truthy) {
        return None;
    }
    if persisted != observed && (persisted.is_some_and(python_truthy) || is_app) {
        return None;
    }
    Some(online)
}

/// `online_info.get("status", "online") if online_info else "offline"`.
fn raw_status(online: Option<&Value>) -> Option<&str> {
    let online = online?;
    match online.get("status") {
        None => Some("online"),
        Some(Value::String(text)) => Some(text.as_str()),
        Some(_) => None,
    }
}

/// `execution_environment_statuses` (one Redis `MGET` with deduplicated keys,
/// `matching_online_info` for `local`/`app` devices).
async fn execution_environment_statuses(
    presence: &dyn DevicePresence,
    devices: &[DeviceKindRow],
) -> Vec<String> {
    let mut unique: Vec<(i32, String)> = Vec::with_capacity(devices.len());
    let mut seen = HashSet::with_capacity(devices.len());
    for device in devices {
        let route = device.connection_route();
        if seen.insert((device.user_id, route.clone())) {
            unique.push((device.user_id, route));
        }
    }
    let online = presence.online_info(&unique).await;
    let mut by_key: HashMap<String, Option<Value>> = HashMap::with_capacity(unique.len());
    for ((owner, route), info) in unique.into_iter().zip(online) {
        by_key.insert(format!("device:online:{owner}:{route}"), info);
    }
    devices
        .iter()
        .map(|device| {
            let key = format!(
                "device:online:{}:{}",
                device.user_id,
                device.connection_route()
            );
            device
                .online_status(by_key.get(&key).and_then(Option::as_ref))
                .to_owned()
        })
        .collect()
}

/// The shared empty JSON object used by the source's `or {}` fallbacks.
fn empty_object() -> &'static Value {
    static EMPTY: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    EMPTY.get_or_init(|| Value::Object(Map::new()))
}

/// `device.json or {}`: a falsy document is the empty object.
fn document_of(document: &Value) -> &Value {
    if python_truthy(document) {
        document
    } else {
        empty_object()
    }
}

/// `(device.json or {}).get("spec") or {}`.
fn spec_of(document: &Value) -> &Value {
    match document.get("spec") {
        Some(spec) if python_truthy(spec) => spec,
        _ => empty_object(),
    }
}

/// `runner_routing.catalog(device)`: validate `spec.runnerCatalog` with
/// pydantic's field order and defaults (`{"models": []}` when absent).
fn validated_catalog(spec: &Value) -> Option<Value> {
    let default = json!({"models": []});
    let effective = match python_get(spec, "runnerCatalog") {
        Some(value) if python_truthy(value) => value,
        _ => &default,
    };
    wegent_devices::runner_catalog::normalize(effective)
}

/// The catalog's `models` / `runtimes` arrays as `RunnerCatalog.model_dump()`
/// renders them.
fn catalog_arrays(catalog: &Value) -> (Vec<Value>, Vec<Value>) {
    let array = |key: &str| {
        catalog
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    (array("models"), array("runtimes"))
}

/// `errors.get(device.id) or ", ".join(catalog(device).errors) or None`; this
/// port never records a refresh failure, so only the persisted errors apply.
fn catalog_error(catalog: &Value) -> Option<String> {
    let errors = catalog
        .get("errors")
        .and_then(Value::as_array)
        .map(|errors| {
            errors
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    (!errors.is_empty()).then_some(errors)
}

/// `owner_type` / `owner_id`: a workspace-owned device reports its workspace
/// id, otherwise the Kind owner's user id.
fn owner_values(spec: &Value, device: &DeviceKindRow) -> (String, String) {
    match python_get(spec, "workspaceOwnerId").filter(|value| python_truthy(value)) {
        Some(owner) => ("workspace".to_string(), python_str(owner)),
        None => ("user".to_string(), device.user_id.to_string()),
    }
}

/// Project candidates only, unless an automation picker also needs the user's readable devices.
pub async fn selection_environments(
    mysql: &impl brz_mysql::Mysql,
    include_readable_for: Option<i32>,
    project_devices: &[i64],
    allowed: &HashSet<i64>,
) -> Result<Vec<Value>, FastApiError> {
    let (filter, args) =
        wegent_backend_persistence::sql_support::id_in_clause("d.id", project_devices);
    let scope = if let Some(user_id) = include_readable_for {
        let readable = readable_workspace_ids_sql(user_id);
        format!(
            "d.user_id={user_id} OR ({filter}) OR d.id IN (SELECT g.resource_id FROM resource_members g \
        JOIN ({readable}) AS w ON g.entity_id=CAST(w.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
        WHERE g.resource_type='Device' AND g.entity_type='workspace' AND g.status='approved' AND g.`role` IN {DEVICE_GRANT_ROLES})"
        )
    } else {
        filter
    };
    let devices: Vec<DeviceKindRow>=mysql.fetch_all(format!(
        "SELECT d.id AS kinds_id, d.user_id AS kinds_user_id, d.name AS kinds_name, d.json AS kinds_json \
        FROM kinds d WHERE d.kind='Device' AND d.namespace='default' AND d.is_active=1 AND ({scope})"
    ),args).await.map_err(dependency_error)?;
    picker_entries(&devices, allowed)
}

pub async fn personal_selection_environments(
    mysql: &impl brz_mysql::Mysql,
    user_id: i32,
) -> Result<Vec<Value>, FastApiError> {
    let mut devices: Vec<DeviceKindRow> = mysql
        .fetch_all(owned_devices_sql(user_id), ())
        .await
        .map_err(dependency_error)?;
    devices.retain(|device| !python_truthy(&device.json.0["spec"]["workspaceOwnerId"]));
    picker_entries(&devices, &HashSet::new())
}

pub fn picker_entries(
    devices: &[DeviceKindRow],
    allowed: &HashSet<i64>,
) -> Result<Vec<Value>, FastApiError> {
    devices
        .iter()
        .map(|device| {
            let entry = catalog_entry(device, &device.json.0, "unknown", Some(allowed))?;
            let mut value = serde_json::to_value(entry).map_err(|_| internal_error())?;
            value.as_object_mut().unwrap().remove("catalog_error");
            Ok(value)
        })
        .collect()
}

/// One response row, built from the (refreshed) device document and status.
fn catalog_entry(
    device: &DeviceKindRow,
    document: &Value,
    status: &str,
    project_ids: Option<&HashSet<i64>>,
) -> Result<RunnerCatalogEntry, FastApiError> {
    if !document.is_object() {
        return Err(catalog_failure());
    }
    let spec = spec_of(document);
    if !spec.is_object() {
        return Err(catalog_failure());
    }
    let catalog = validated_catalog(spec).ok_or_else(catalog_failure)?;
    let (owner_type, owner_id) = owner_values(spec, device);
    let name = spec
        .get("displayName")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or(&device.name)
        .to_string();
    let (models, runtimes) = catalog_arrays(&catalog);
    Ok(RunnerCatalogEntry {
        id: device.id.to_string(),
        device_key: runtime_device_route_id(device.id, &device.name, spec),
        name,
        owner_type,
        owner_id,
        status: status.to_string(),
        project_authorized: project_ids.is_some_and(|ids| ids.contains(&device.id)),
        catalog_error: catalog_error(&catalog),
        models,
        runtimes,
    })
}

/// `environment_catalog(db, user_id, project_id)` on the request transaction.
async fn runner_catalog_rows(
    mysql: &mut MysqlTransactionService,
    presence: &dyn DevicePresence,
    projects: &dyn ProjectEnvironments,
    user_id: i32,
    project_id: Option<&str>,
    device_id: Option<&str>,
) -> Result<Vec<RunnerCatalogEntry>, FastApiError> {
    // `require_cloud_project_role` + `project_environment_ids`, computed on the
    // request session. The source recomputes the id set for
    // `project_authorized`; the values are identical within one transaction.
    let project_ids = match project_id {
        Some(project_id) => match projects
            .readable_project_environment_ids(mysql, user_id, project_id)
            .await
            .map_err(dependency_error)?
        {
            Some(ids) => Some(ids),
            None => {
                return Err(FastApiError::detail(
                    StatusCode::NOT_FOUND,
                    "Cloud project not found",
                ));
            }
        },
        None => None,
    };

    // `visible_environment_ids`: owned devices plus every readable workspace's
    // approved Device grants.
    let owned: Vec<OwnedDeviceRow> = mysql
        .fetch_all(owned_devices_sql(user_id), ())
        .await
        .map_err(dependency_error)?;
    let owned: SetOrder = owned.iter().map(|row| row.id).collect();
    let mut shared = SetOrder::new();
    let workspaces: Vec<WorkspaceIdRow> = mysql
        .fetch_all(readable_workspace_ids_sql(user_id), ())
        .await
        .map_err(dependency_error)?;
    let workspace_ids: SetOrder = workspaces.iter().map(|row| row.id).collect();
    for workspace_id in workspace_ids.order() {
        let grants: Vec<DeviceGrantRow> = mysql
            .fetch_all(workspace_device_grants_sql(workspace_id), ())
            .await
            .map_err(dependency_error)?;
        shared.update(&grants.iter().map(|grant| grant.resource_id).collect());
    }
    if let Some(project_ids) = &project_ids {
        shared.update(&project_ids.iter().copied().collect());
    }

    let (sql, arguments) = devices_by_ids_sql(&owned.union(&shared).order());
    let sql = wegent_backend_persistence::sql_support::render_source_text(&sql, &arguments)
        .map_err(dependency_error)?;
    let mut devices: Vec<DeviceKindRow> =
        mysql.fetch_all(sql, ()).await.map_err(dependency_error)?;

    let route = |device: &DeviceKindRow| {
        runtime_device_route_id(
            device.id,
            &device.name,
            spec_of(document_of(&device.json.0)),
        )
    };
    if let Some(filter) = device_id {
        devices.retain(|device| device.id.to_string() == filter || route(device) == filter);
        if devices.is_empty() {
            return Err(FastApiError::detail(
                brz_http_server::StatusCode::NOT_FOUND,
                "Execution environment not found",
            ));
        }
    }
    let statuses = execution_environment_statuses(presence, &devices).await;
    let reports =
        futures_util::future::join_all(devices.iter().zip(&statuses).map(|(device, status)| {
            let key = route(device);
            let owner = device.user_id;
            let online = status == "online";
            async move {
                if !online {
                    return None;
                }
                Some(
                    presence
                        .refresh_catalog(owner, &key)
                        .await
                        .and_then(|report| {
                            if report["success"] == false {
                                return Err(report["code"]
                                    .as_str()
                                    .filter(|v| !v.is_empty())
                                    .unwrap_or("runtime_rpc_invalid_response")
                                    .to_owned());
                            }
                            wegent_devices::runner_catalog::normalize(&report)
                                .ok_or_else(|| "runner_catalog_invalid".to_string())
                        }),
                )
            }
        }))
        .await;
    let mut entries = Vec::with_capacity(devices.len());
    for ((device, status), report) in devices.iter().zip(statuses).zip(reports) {
        let mut document = &device.json.0;
        let mut locked;
        let mut error = None;
        match report {
            Some(Ok(catalog)) => {
                let row: Option<DeviceJsonRow> = mysql
                    .fetch_optional(locked_document_sql(device.id), ())
                    .await
                    .map_err(dependency_error)?;
                locked = row.ok_or_else(internal_error)?.json.0;
                if locked["spec"]["runnerCatalog"] != catalog {
                    locked["spec"]["runnerCatalog"] = catalog;
                    mysql
                        .execute(
                            "UPDATE kinds SET json=? WHERE kinds.id = ?",
                            (Json(&locked), device.id),
                        )
                        .await
                        .map_err(dependency_error)?;
                }
                document = &locked;
            }
            Some(Err(code)) => error = Some(code),
            None => {}
        }
        let mut entry = catalog_entry(device, document, &status, project_ids.as_ref())?;
        if error.is_some() {
            entry.catalog_error = error;
        }
        entries.push(entry);
    }
    Ok(entries)
}

/// `GET /api/v1/resources/execution-environments`: the endpoint free function,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/resources/execution-environments")]
async fn list_runner_catalog(
    #[inject(state)] state: &WorkspaceState,
    #[auth] user: TransactionFlexibleUser,
    query: brz_http_server::Query<RunnerCatalogQuery>,
) -> Result<RunnerCatalogResponse, FastApiError> {
    // `if project_id:` — an empty query value is treated as absent.
    let project_id = query
        .0
        .project_id
        .as_deref()
        .filter(|value| !value.is_empty());
    let entries = transaction_outcome::run(
        &state.mysql,
        async |transaction| {
            let user = flexible_user_in_transaction(transaction, user)
                .await
                .map_err(wegent_identity::auth::session_auth_error)?;
            let entries = runner_catalog_rows(
                transaction,
                state.device_presence.as_ref(),
                state.project_environments.as_ref(),
                user.id,
                project_id,
                query.0.device_id.as_deref().filter(|id| !id.is_empty()),
            )
            .await?;
            Ok(Completion::Commit(entries))
        },
        internal_error,
    )
    .await?;
    Ok(RunnerCatalogResponse(entries))
}

#[cfg(test)]
#[path = "runner_catalog_tests.rs"]
mod tests;
