// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `upsert_device_crd` for non-cloud devices: one owner-locked transaction.
//!
//! Source: `app/services/device_service.py::upsert_device_crd`, which commits
//! the authentication reads, then calls
//! `app/services/device/identity.py::find_registration_device`:
//!
//! 1. `lock_device_owner` takes the `users` row lock (`SELECT users.id ...
//!    FOR UPDATE`), serializing registration against deletion;
//! 2. the owned Device rows with this name are read **without** a Kind lock and
//!    **ordered by primary key** — the source relies on the owner lock and
//!    deliberately avoids an absent-range gap lock;
//! 3. the all-row/duplicate/ambiguity selection runs over every returned row;
//! 4. the create branch counts the user's active local devices for `isDefault`;
//! 5. the row write commits on the same transaction as the owner lock.

use brz_mysql::{MysqlResult, MysqlService, MysqlTransaction};
use serde_json::{Map, Value};

use super::device_error_text::ParamValue;
use wegent_device_identity::{lock_device_owner, record_id_from_route};
use wegent_devices::device_presence;
use wegent_python_compat::json_compat::python_json_value;

use super::device::{
    DeviceKindRow, DeviceType, RegisterPayload, RuntimeInstanceMismatch, UPDATE_DEVICE_JSON_QUERY,
    UPDATE_REGISTERED_DEVICE_QUERY, UPDATE_REGISTERED_DEVICE_REACTIVATE_QUERY,
    validate_runtime_instance,
};

/// `find_registration_device`'s owned-device read: every row with this name,
/// ordered by primary key, with no `FOR UPDATE` (the owner lock serializes).
const DEVICE_BY_NAME_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
     AND kinds.name = ? ORDER BY kinds.id";

/// Installation identity across names, including records with a derived Kind name.
const DEVICES_BY_RUNTIME_QUERY: &str = concat!(
    "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, ",
    "kinds.kind AS kinds_kind, kinds.name AS kinds_name, ",
    "kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, ",
    "kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, ",
    "kinds.updated_at AS kinds_updated_at FROM kinds ",
    "WHERE kinds.user_id = ? AND kinds.kind = 'Device' ",
    "AND kinds.namespace = 'default' ",
    "AND JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.runtimeInstanceId')) = 'STRING' ",
    "AND JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.runtimeInstanceId')) = ? ",
    "ORDER BY kinds.id",
);

/// `upsert_device_crd`'s create branch: the user's active Device rows used for
/// the `isDefault` decision (no name filter, no lock).
const EXISTING_DEVICES_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
     AND kinds.is_active = true";

/// Include soft-deleted managed candidates so they are resolved before debounce.
const CLOUD_DEVICES_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
     AND kinds.is_active IS NOT NULL AND CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), \
     '$.\"deviceType\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(\
     kinds.json, '$.\"spec\"'), '$.\"deviceType\"')) END = 'cloud' \
     AND (kinds.name = ? OR JSON_UNQUOTE(JSON_EXTRACT(kinds.json, \
     '$.spec.cloudConfig.deviceId')) = ?) ORDER BY kinds.id FOR UPDATE";

/// Server-provisioned identities are global; ordinary device names are owner-scoped.
/// The cloud device ID can differ from the Kind name and is matched byte-for-byte.
const FOREIGN_MANAGED_CLOUD_QUERY: &str = "SELECT kinds.id, kinds.user_id FROM kinds \
     WHERE kinds.user_id <> ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
     AND kinds.is_active IS true \
     AND BINARY JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.deviceType')) = 'cloud' \
     AND JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.cloudConfig.deviceId')) = 'STRING' \
     AND BINARY JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.cloudConfig.deviceId')) = CAST(? AS BINARY) \
     LIMIT 1";

/// `db.refresh(device_kind)` after the successful commit: `db.get(Kind, id)`
/// with the full mapped-column projection.
const DEVICE_BY_ID_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.id = ? AND kinds.user_id = ? AND kinds.kind = 'Device' \
     AND kinds.namespace = 'default'";

const INSERT_DEVICE_QUERY: &str = "INSERT INTO kinds (user_id, kind, name, namespace, json, \
     is_active, created_at, updated_at) VALUES (?, 'Device', ?, 'default', ?, 1, now(), now())";

/// Resolves and reactivates an owned managed cloud identity before cache reuse.
///
/// The submitted type cannot overwrite provisioning metadata. A mismatched
/// type is accepted only for the original, already-pinned Runtime.
///
/// # Errors
///
/// Returns [`RuntimeInstanceMismatch`] when the persisted device belongs to a
/// different Runtime installation.
pub async fn match_cloud_device(
    mysql: &MysqlService,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    allow_managed_cloud: bool,
) -> Result<Option<DeviceKindRow>, RuntimeInstanceMismatch> {
    let outcome = mysql
        .with_transaction(async |transaction| {
            match_cloud_registration(
                &mut *transaction,
                user_id,
                payload,
                runtime_transfer_host,
                allow_managed_cloud,
            )
            .await
        })
        .await;
    match outcome {
        Ok(CloudMatch::Matched(row)) => {
            // A reload failure must not create a replacement for an identity
            // whose managed Runtime pin has already been committed.
            let row_id = row.id;
            match mysql
                .fetch_optional(DEVICE_BY_ID_QUERY, (row_id, user_id))
                .await
            {
                Ok(Some(refreshed)) => Ok(Some(refreshed)),
                Ok(None) => Err(RuntimeInstanceMismatch(
                    "cloud device refresh failed".into(),
                )),
                Err(error) => {
                    tracing::error!(
                        %error,
                        user_id,
                        row_id,
                        "cloud device post-commit reload failed"
                    );
                    Err(RuntimeInstanceMismatch(
                        "cloud device refresh failed".into(),
                    ))
                }
            }
        }
        Ok(CloudMatch::None) => Ok(None),
        Ok(CloudMatch::Rejected(rejected)) => Err(rejected),
        Err(error) => {
            tracing::error!(%error, user_id, "cloud device runtime update failed");
            Err(RuntimeInstanceMismatch("cloud device update failed".into()))
        }
    }
}

/// Owner and managed-row locks span validation and the Runtime pin.
async fn match_cloud_registration<T>(
    transaction: &mut T,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    allow_managed_cloud: bool,
) -> MysqlResult<CloudMatch>
where
    T: MysqlTransaction + Send,
{
    lock_device_owner(transaction, user_id).await?;
    let foreign: Option<(i64, i64)> = transaction
        .fetch_optional(
            FOREIGN_MANAGED_CLOUD_QUERY,
            (user_id, payload.device_id.as_str()),
        )
        .await?;
    if foreign.is_some() {
        return Ok(CloudMatch::Rejected(managed_cloud_conflict()));
    }
    let rows: Vec<DeviceKindRow> = transaction
        .fetch_all(
            CLOUD_DEVICES_QUERY,
            (
                user_id,
                payload.device_id.as_str(),
                payload.device_id.as_str(),
            ),
        )
        .await?;
    let row = match select_managed_cloud(rows, payload, allow_managed_cloud) {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(CloudMatch::None),
        Err(rejected) => return Ok(CloudMatch::Rejected(rejected)),
    };
    let Some(json) = cloud_runtime_spec(&row.json, payload, runtime_transfer_host) else {
        return Ok(CloudMatch::Rejected(managed_cloud_conflict()));
    };
    if row.is_active == 0 {
        if let Some(error) = pre_transaction_rejection(payload) {
            return Ok(CloudMatch::Rejected(RuntimeInstanceMismatch(error)));
        }
        let same_name: Vec<DeviceKindRow> = transaction
            .fetch_all(DEVICE_BY_NAME_QUERY, (user_id, payload.device_id.as_str()))
            .await?;
        if !can_reactivate_managed_cloud(&same_name, &row, payload) {
            return Ok(CloudMatch::Rejected(managed_cloud_conflict()));
        }
        transaction
            .execute(
                UPDATE_REGISTERED_DEVICE_REACTIVATE_QUERY,
                (json, chrono::Local::now().naive_local(), row.id),
            )
            .await?;
    } else {
        transaction
            .execute(UPDATE_DEVICE_JSON_QUERY, (json, row.id))
            .await?;
    }
    Ok(CloudMatch::Matched(row))
}

/// Reject a competing registration target before restoring a managed row.
/// An empty name lookup is valid when the cloud device ID differs from the Kind name.
fn can_reactivate_managed_cloud(
    same_name: &[DeviceKindRow],
    managed: &DeviceKindRow,
    payload: &RegisterPayload,
) -> bool {
    if spec_string(&managed.json, "appDeviceId").is_some_and(|id| !id.is_empty()) {
        return false;
    }
    if same_name.is_empty() {
        return managed.name != payload.device_id;
    }
    matches!(
        select_registration_device(
            same_name,
            &[],
            &payload.device_id,
            payload.runtime_instance_id.as_deref(),
            payload.app_device_id.as_deref(),
            DeviceType::Cloud,
        ),
        RegistrationSelection::Existing(row) if row.id == managed.id
    )
}

fn select_managed_cloud(
    rows: Vec<DeviceKindRow>,
    payload: &RegisterPayload,
    allow_managed_cloud: bool,
) -> Result<Option<DeviceKindRow>, RuntimeInstanceMismatch> {
    let mut matched = None;
    for row in rows {
        match managed_cloud_registration(&row, payload) {
            Ok(false) => continue,
            Err(rejected) => return Err(rejected),
            Ok(true) if !allow_managed_cloud || matched.is_some() => {
                return Err(managed_cloud_conflict());
            }
            Ok(true) => matched = Some(row),
        }
    }
    Ok(matched)
}

fn managed_cloud_conflict() -> RuntimeInstanceMismatch {
    RuntimeInstanceMismatch("Managed cloud device identity conflict".into())
}

/// Only server provisioning pointers confer authority over a submitted type.
fn managed_cloud_registration(
    row: &DeviceKindRow,
    payload: &RegisterPayload,
) -> Result<bool, RuntimeInstanceMismatch> {
    if spec_string(&row.json, "deviceType") != Some("cloud") {
        return Ok(false);
    }
    let cloud = row
        .json
        .get("spec")
        .and_then(|spec| spec.get("cloudConfig"));
    let pointer = |key| {
        cloud
            .and_then(|cloud| cloud.get(key))
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
    };
    let server_id = pointer("deviceId");
    let sandbox_id = pointer("sandboxId");
    if server_id.is_none() && sandbox_id.is_none() {
        return Ok(false);
    }
    if row.name != payload.device_id && server_id != Some(payload.device_id.as_str()) {
        return Ok(false);
    }
    if (sandbox_id.is_none() && payload.device_type != DeviceType::Cloud)
        || server_id.is_some_and(|id| id != payload.device_id)
        || payload
            .app_device_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        || (payload.device_type != DeviceType::Cloud
            && (server_id.is_none()
                || spec_string(&row.json, "runtimeInstanceId")
                    .is_none_or(|id| id.trim().is_empty())
                || payload
                    .runtime_instance_id
                    .as_deref()
                    .is_none_or(|id| id.trim().is_empty())))
    {
        return Err(managed_cloud_conflict());
    }
    validate_runtime_instance(
        &row.json,
        payload.runtime_instance_id.as_deref(),
        &payload.device_id,
    )?;
    Ok(true)
}

/// One `_match_cloud_device_sync` outcome inside its single transaction.
enum CloudMatch {
    Matched(DeviceKindRow),
    None,
    Rejected(RuntimeInstanceMismatch),
}

/// The cloud row's `spec` after the Runtime pin, serialized for the update.
fn cloud_runtime_spec(
    json: &Value,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
) -> Option<String> {
    let mut updated = json.clone();
    let spec = updated
        .as_object_mut()
        .and_then(|object| object.get_mut("spec"))
        .and_then(Value::as_object_mut)?;
    if let Some(runtime) = payload.runtime_instance_id.as_deref() {
        spec.insert("runtimeInstanceId".into(), Value::String(runtime.into()));
    }
    if let Some(host) = runtime_transfer_host {
        spec.insert("runtimeTransferHost".into(), Value::String(host.into()));
    }
    spec.insert(
        "runtimeTransferPort".into(),
        payload
            .effective_transfer_port()
            .map(Value::from)
            .unwrap_or(Value::Null),
    );
    device_presence::mark_registered(&mut updated, chrono::Utc::now());
    Some(serde_json::to_string(&updated).expect("a JSON value serializes"))
}

/// Upserts a non-cloud device CRD (`upsert_device_crd` update/create branch).
pub async fn upsert_device(
    mysql: &MysqlService,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
) -> Result<DeviceKindRow, String> {
    if let Some(rejected) = pre_transaction_rejection(payload) {
        return Err(rejected);
    }
    // A rejected registration raises in the source, so `_db_session` rolls the
    // transaction back. Surface the rejection through the transaction's error
    // path for the same observable end state instead of committing nothing.
    let outcome = mysql
        .with_transaction(async |transaction| {
            upsert_registration(
                &mut *transaction,
                user_id,
                payload,
                runtime_transfer_host,
                client_ip,
            )
            .await
        })
        .await;
    let row_id = match outcome {
        Ok(row_id) => row_id,
        Err(error) => return Err(rejection_message(error)),
    };
    // `device_service.upsert_device_crd`: `db.commit(); db.refresh(device_kind)`
    // then the caller reads the fresh `displayName`/name and route. The refresh
    // is one request-owned read after the commit, never inside it.
    let refreshed: Option<DeviceKindRow> = mysql
        .fetch_optional(DEVICE_BY_ID_QUERY, (row_id, user_id))
        .await
        .map_err(|error| error.to_string())?;
    refreshed.ok_or_else(|| "device refresh returned no row".to_owned())
}

/// `find_registration_device` + the Device write on one transaction.
///
/// The owner lock, the owned-device read and the committed write all share this
/// handle, so the lock spans the write it guards. A rejected identity returns
/// the source message so the outer transaction finishes exactly as the source
/// session does (no write).
async fn upsert_registration<T>(
    transaction: &mut T,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
) -> MysqlResult<i64>
where
    T: MysqlTransaction + Send,
{
    // `find_registration_device` → `lock_device_owner`.
    lock_device_owner(transaction, user_id).await?;
    // `db.query(Kind).filter_by(...).populate_existing().order_by(Kind.id)`: no
    // Kind lock; the owner lock already serializes creation and removal.
    let devices: Vec<DeviceKindRow> = transaction
        .fetch_all(DEVICE_BY_NAME_QUERY, (user_id, payload.device_id.as_str()))
        .await?;
    let runtime = payload
        .runtime_instance_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let runtime_devices: Vec<DeviceKindRow> = match runtime {
        Some(runtime) => {
            transaction
                .fetch_all(DEVICES_BY_RUNTIME_QUERY, (user_id, runtime))
                .await?
        }
        None => Vec::new(),
    };
    // Managed rows are handled by the cloud resolver before the generic upsert.
    for row in devices.iter().chain(runtime_devices.iter()) {
        match managed_cloud_registration(row, payload) {
            Ok(false) => {}
            Ok(true) => return Err(rejection(managed_cloud_conflict().0)),
            Err(conflict) => return Err(rejection(conflict.0)),
        }
    }
    let selection = select_registration_device(
        &devices,
        &runtime_devices,
        &payload.device_id,
        payload.runtime_instance_id.as_deref(),
        payload.app_device_id.as_deref(),
        payload.device_type,
    );
    let row = match selection {
        RegistrationSelection::Existing(row) => row.clone(),
        RegistrationSelection::Create { name } => {
            return insert_registration(
                transaction,
                user_id,
                payload,
                runtime_transfer_host,
                client_ip,
                &name,
            )
            .await;
        }
    };
    if let Err(mismatch) = validate_runtime_instance(
        &row.json,
        payload.runtime_instance_id.as_deref(),
        &payload.device_id,
    ) {
        return Err(rejection(mismatch.0));
    }
    let json =
        match updated_device_json(row.json.clone(), payload, runtime_transfer_host, client_ip) {
            Ok(json) => json,
            Err(error) => return Err(rejection(error)),
        };
    let row_id = row.id;
    let reactivates = row.is_active == 0;
    // `device_kind.updated_at = datetime.now()`: the source binds a client-side
    // local timestamp, which overrides the model's `onupdate=func.now()`.
    let updated_at = chrono::Local::now().naive_local();
    transaction
        .execute(device_update_query(reactivates), (json, updated_at, row_id))
        .await?;
    Ok(row_id)
}

/// `upsert_device_crd`'s identity validations, which run before any
/// transaction: an empty id, an App registration without a persistent Runtime
/// ID and the reserved record-route prefix all raise before
/// `find_registration_device` takes the owner lock.
fn pre_transaction_rejection(payload: &RegisterPayload) -> Option<String> {
    if payload.device_id.trim().is_empty() {
        return Some("Device ID is required for registration".to_owned());
    }
    if payload.device_type == DeviceType::App
        && payload
            .runtime_instance_id
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
    {
        return Some("App registration requires a persistent Runtime ID".to_owned());
    }
    if payload.device_id.starts_with(RECORD_ROUTE_PREFIX) {
        return Some("Device ID uses a reserved routing prefix".to_owned());
    }
    None
}

/// `identity.RECORD_ROUTE_PREFIX`: ids reserved for record-scoped App routes.
const RECORD_ROUTE_PREFIX: &str = "app-record-";

/// A registration the source rejects by raising. Carried as a transaction error
/// so the wrapper rolls back instead of committing an empty transaction.
fn rejection(message: String) -> brz_mysql::MysqlError {
    brz_mysql::MysqlError::InvalidQuery { reason: message }
}

/// The source message for a rolled-back registration, or the database error.
fn rejection_message(error: brz_mysql::MysqlError) -> String {
    match error {
        brz_mysql::MysqlError::InvalidQuery { reason } => reason,
        error => error.to_string(),
    }
}

/// The UPDATE that also reactivates an inactive row. SQLAlchemy only emits
/// `is_active` when the assignment changes the value, so an already-active row
/// keeps the plain `json`/`updated_at` profile. Both profiles bind the
/// `upsert_device_crd` client-side `updated_at`, never the `onupdate` clock.
fn device_update_query(reactivates: bool) -> &'static str {
    if reactivates {
        UPDATE_REGISTERED_DEVICE_REACTIVATE_QUERY
    } else {
        UPDATE_REGISTERED_DEVICE_QUERY
    }
}

/// `SQLAlchemy`'s compiled create-branch INSERT: named placeholders, with
/// `kind`/`namespace` bound like every other column.
const INSERT_DEVICE_ORM_SQL: &str = "INSERT INTO kinds (user_id, kind, name, namespace, json, \
     is_active, created_at, updated_at) VALUES (%(user_id)s, %(kind)s, %(name)s, %(namespace)s, \
     %(json)s, %(is_active)s, now(), now())";

/// `str(SQLAlchemy IntegrityError)` for the create branch's INSERT.
fn device_insert_error(
    error: &brz_mysql::MysqlError,
    user_id: i64,
    device_id: &str,
    json: &str,
) -> String {
    let brz_mysql::MysqlError::Database {
        code: Some(code),
        message,
        ..
    } = error
    else {
        return error.to_string();
    };
    let code = i64::from(*code);
    super::device_error_text::sqlalchemy_dbapi_error(
        code,
        message,
        INSERT_DEVICE_ORM_SQL,
        &[
            ("user_id", ParamValue::Int(user_id)),
            ("kind", ParamValue::Text("Device".into())),
            ("name", ParamValue::Text(device_id.to_owned())),
            ("namespace", ParamValue::Text("default".into())),
            ("json", ParamValue::Text(json.to_owned())),
            ("is_active", ParamValue::Int(1)),
        ],
    )
}

/// One registration selection: reuse an owned record or create a free name.
enum RegistrationSelection<'a> {
    Existing(&'a DeviceKindRow),
    Create { name: String },
}

/// Reuse the installation record when possible, otherwise allocate a free name.
///
/// Order: exact Runtime and IPC identity, the same Runtime with a changed IPC
/// identity, a legacy record without Runtime identity, then a new record.
fn select_registration_device<'a>(
    devices: &'a [DeviceKindRow],
    runtime_devices: &'a [DeviceKindRow],
    device_id: &str,
    runtime_instance_id: Option<&str>,
    app_device_id: Option<&str>,
    device_type: DeviceType,
) -> RegistrationSelection<'a> {
    let runtime = runtime_instance_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let app = app_device_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let candidates = || runtime_devices.iter().chain(devices.iter());

    if device_type == DeviceType::Cloud {
        return best_registration_row_named(
            candidates()
                .filter(|row| runtime_matches(&row.json, runtime) && app_matches(&row.json, app)),
            device_id,
        )
        .map_or_else(
            || RegistrationSelection::Create {
                name: device_id.to_owned(),
            },
            RegistrationSelection::Existing,
        );
    }

    let compatible = |json: &Value| match device_type {
        DeviceType::App => can_restore_as_app(json),
        DeviceType::Cloud => true,
        _ => !is_cloud_device(json),
    };
    if let Some(row) = best_registration_row_named(
        candidates().filter(|row| {
            compatible(&row.json)
                && runtime_matches(&row.json, runtime)
                && app_matches(&row.json, app)
        }),
        device_id,
    ) {
        return RegistrationSelection::Existing(row);
    }
    if runtime.is_some()
        && let Some(row) = best_registration_row_named(
            runtime_devices
                .iter()
                .filter(|row| compatible(&row.json) && runtime_matches(&row.json, runtime)),
            device_id,
        )
    {
        return RegistrationSelection::Existing(row);
    }
    if let Some(row) = sole_registration_row(
        devices
            .iter()
            .filter(|row| compatible(&row.json) && runtime_is_empty(&row.json)),
    ) {
        return RegistrationSelection::Existing(row);
    }
    RegistrationSelection::Create {
        name: create_registration_name(device_id, runtime, app, devices.is_empty()),
    }
}

fn best_registration_row_named<'a>(
    rows: impl Iterator<Item = &'a DeviceKindRow>,
    device_id: &str,
) -> Option<&'a DeviceKindRow> {
    let rows: Vec<&DeviceKindRow> = rows.collect();
    best_registration_row(rows.iter().copied().filter(|row| row.name == device_id))
        .or_else(|| best_registration_row(rows.into_iter()))
}

fn best_registration_row<'a>(
    rows: impl Iterator<Item = &'a DeviceKindRow>,
) -> Option<&'a DeviceKindRow> {
    let rows: Vec<&DeviceKindRow> = rows.collect();
    rows.iter()
        .copied()
        .filter(|row| row.is_active != 0)
        .min_by_key(|row| row.id)
        .or_else(|| rows.into_iter().min_by_key(|row| row.id))
}

fn sole_registration_row<'a>(
    rows: impl Iterator<Item = &'a DeviceKindRow>,
) -> Option<&'a DeviceKindRow> {
    let rows: Vec<&DeviceKindRow> = rows.collect();
    let active: Vec<&DeviceKindRow> = rows
        .iter()
        .copied()
        .filter(|row| row.is_active != 0)
        .collect();
    match active.as_slice() {
        [row] => Some(*row),
        [] if rows.len() == 1 => rows.first().copied(),
        _ => None,
    }
}

fn runtime_matches(json: &Value, runtime: Option<&str>) -> bool {
    spec_string(json, "runtimeInstanceId")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        == runtime
}

fn runtime_is_empty(json: &Value) -> bool {
    spec_string(json, "runtimeInstanceId")
        .map(str::trim)
        .is_none_or(str::is_empty)
}

fn app_matches(json: &Value, app: Option<&str>) -> bool {
    spec_string(json, "appDeviceId")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        == app
}

fn create_registration_name(
    device_id: &str,
    runtime: Option<&str>,
    app: Option<&str>,
    name_available: bool,
) -> String {
    if name_available {
        return device_id.to_owned();
    }
    let identity = runtime.or(app).unwrap_or(device_id);
    unique_device_name(device_id, identity, 0)
}

fn unique_device_name(device_id: &str, identity: &str, attempt: u8) -> String {
    let suffix = short_identity_suffix(&format!("{identity}:{attempt}"));
    let base = truncate_chars(device_id, 100usize.saturating_sub(suffix.len() + 1));
    format!("{base}-{suffix}")
}

fn truncate_chars(value: &str, max_chars: usize) -> &str {
    value
        .char_indices()
        .nth(max_chars)
        .map_or(value, |(index, _)| &value[..index])
}

fn short_identity_suffix(value: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")[..12].to_owned()
}

fn can_restore_as_app(json: &Value) -> bool {
    is_local_device(json) || matches!(spec_string(json, "deviceType"), Some("app" | "remote"))
}

fn is_cloud_device(json: &Value) -> bool {
    spec_string(json, "deviceType") == Some("cloud")
}

/// Upserts a non-cloud device CRD create branch.
async fn insert_registration<T>(
    transaction: &mut T,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
    registration_name: &str,
) -> MysqlResult<i64>
where
    T: MysqlTransaction + Send,
{
    let existing: Vec<DeviceKindRow> = transaction
        .fetch_all(EXISTING_DEVICES_QUERY, (user_id,))
        .await?;
    let local_count = existing
        .iter()
        .filter(|device| is_local_device(&device.json))
        .count();
    let is_first_device = payload.device_type == DeviceType::Local && local_count == 0;
    let identity = payload
        .runtime_instance_id
        .as_deref()
        .or(payload.app_device_id.as_deref())
        .unwrap_or(&payload.device_id);
    let mut name = registration_name.to_owned();
    for attempt in 0..=3 {
        let json = create_device_json(
            payload,
            runtime_transfer_host,
            client_ip,
            is_first_device,
            &name,
        );
        match transaction
            .execute(INSERT_DEVICE_QUERY, (user_id, name.clone(), json.clone()))
            .await
        {
            Ok(inserted) => {
                let inserted_id = i64::try_from(inserted.last_insert_id).map_err(|_| {
                    brz_mysql::MysqlError::InvalidQuery {
                        reason: "device insert id overflow".into(),
                    }
                })?;
                if inserted_id == 0 {
                    return Err(brz_mysql::MysqlError::InvalidQuery {
                        reason: "device insert returned no id".into(),
                    });
                }
                return Ok(inserted_id);
            }
            Err(error) if is_duplicate_key(&error) && attempt < 3 => {
                name = unique_device_name(&payload.device_id, identity, attempt + 1);
            }
            Err(error) => {
                return Err(rejection(device_insert_error(
                    &error, user_id, &name, &json,
                )));
            }
        }
    }
    unreachable!("the bounded duplicate-name retry returns on every path")
}

fn is_duplicate_key(error: &brz_mysql::MysqlError) -> bool {
    matches!(
        error,
        brz_mysql::MysqlError::Database {
            code: Some(1062),
            ..
        }
    )
}
/// `device.json.get("spec", {}).get("deviceType", "local") == "local"`.
fn is_local_device(json: &Value) -> bool {
    match json.get("spec").and_then(|spec| spec.get("deviceType")) {
        None => true,
        Some(Value::String(value)) => value == "local",
        Some(_) => false,
    }
}

/// One `spec.<key>` string value, matching Python's `.get(key)`.
fn spec_string<'a>(json: &'a Value, key: &str) -> Option<&'a str> {
    json.get("spec")
        .and_then(|spec| spec.get(key))
        .and_then(Value::as_str)
}

/// `upsert_device_crd`'s create-branch document.
///
/// `_register_device` calls the service with `update_runtime_transfer_port=True`
/// and never forwards `capabilities`, so those keys are always present (the
/// latter as the source's explicit `null`).
fn create_device_json(
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
    is_first_device: bool,
    registration_name: &str,
) -> String {
    let optional =
        |value: Option<&str>| value.map_or(Value::Null, |value| Value::String(value.to_owned()));
    let mut spec = Map::new();
    spec.insert("deviceId".into(), Value::String(payload.device_id.clone()));
    spec.insert(
        "deviceType".into(),
        Value::String(payload.device_type.value().to_owned()),
    );
    spec.insert("connectionMode".into(), Value::String("websocket".into()));
    spec.insert(
        "bindShell".into(),
        Value::String(payload.bind_shell.value().to_owned()),
    );
    spec.insert("isDefault".into(), Value::Bool(is_first_device));
    spec.insert("capabilities".into(), Value::Null);
    // `_register_device` forwards the connection peer (`REMOTE_ADDR`), not the
    // executor-reported `payload.client_ip`.
    spec.insert("clientIp".into(), optional(client_ip));
    spec.insert(
        "runtimeTransferHost".into(),
        optional(runtime_transfer_host),
    );
    spec.insert(
        "runtimeInstanceId".into(),
        optional(payload.runtime_instance_id.as_deref()),
    );
    spec.insert(
        "appDeviceId".into(),
        optional(payload.app_device_id.as_deref()),
    );
    spec.insert(
        "runtimeTransferPort".into(),
        payload
            .effective_transfer_port()
            .map_or(Value::Null, Value::from),
    );
    let mut metadata = Map::new();
    metadata.insert("name".into(), Value::String(registration_name.to_owned()));
    metadata.insert("namespace".into(), Value::String("default".into()));
    let mut document = Map::new();
    document.insert(
        "apiVersion".into(),
        Value::String("agent.wecode.io/v1".into()),
    );
    document.insert("kind".into(), Value::String("Device".into()));
    document.insert("metadata".into(), Value::Object(metadata));
    document.insert("spec".into(), Value::Object(spec));
    document.insert("status".into(), serde_json::json!({"state": "Available"}));
    let mut json = Value::Object(document);
    set_device_display_name(&mut json, &payload.name);
    device_presence::mark_registered(&mut json, chrono::Utc::now());
    python_json_value(&json)
}

/// `upsert_device_crd`'s update branch.
fn updated_device_json(
    mut json: Value,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
) -> Result<String, String> {
    // `persisted_app_id and app_device_id != persisted_app_id`.
    let display_name = resolve_device_display_name(&json, &payload.name);
    set_device_display_name(&mut json, &display_name);
    let spec = json
        .as_object_mut()
        .and_then(|object| object.get_mut("spec"))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "device json has no spec".to_owned())?;
    spec.insert(
        "deviceType".into(),
        Value::String(payload.device_type.value().to_owned()),
    );
    spec.entry("connectionMode")
        .or_insert_with(|| Value::String("websocket".into()));
    // The source reads `client_ip` from the session and only writes it when
    // the connection peer is known.
    if let Some(client_ip) = client_ip {
        spec.insert("clientIp".into(), Value::String(client_ip.into()));
    }
    if let Some(host) = runtime_transfer_host {
        spec.insert("runtimeTransferHost".into(), Value::String(host.into()));
    }
    // The registration caller always passes `update_runtime_transfer_port=True`.
    spec.insert(
        "runtimeTransferPort".into(),
        payload
            .effective_transfer_port()
            .map_or(Value::Null, Value::from),
    );
    if let Some(runtime) = payload.runtime_instance_id.as_deref() {
        spec.insert("runtimeInstanceId".into(), Value::String(runtime.into()));
    }
    if let Some(app) = payload.app_device_id.as_deref() {
        spec.insert("appDeviceId".into(), Value::String(app.into()));
    }
    // `_register_device` never forwards `capabilities`, so this path keeps the
    // persisted caps (the create branch always persists the source's null).
    // The caller always provides `bind_shell`; a provided value overrides the
    // persisted binding.
    spec.insert(
        "bindShell".into(),
        Value::String(payload.bind_shell.value().to_owned()),
    );
    device_presence::mark_registered(&mut json, chrono::Utc::now());
    Ok(python_json_value(&json))
}

/// `app/services/device/display_name.py::resolve_device_display_name`.
fn resolve_device_display_name(json: &Value, fallback: &str) -> String {
    spec_string(json, "displayName")
        .filter(|value| !value.is_empty())
        .or_else(|| {
            json.get("metadata")
                .and_then(|metadata| metadata.get("displayName"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(fallback)
        .to_owned()
}

/// `app/services/device/display_name.py::set_device_display_name`.
fn set_device_display_name(json: &mut Value, display_name: &str) {
    let Some(object) = json.as_object_mut() else {
        return;
    };
    for key in ["spec", "metadata"] {
        let entry = object
            .entry(key.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(map) = entry.as_object_mut() {
            map.insert("displayName".into(), Value::String(display_name.to_owned()));
        }
    }
}

pub(super) const PERSIST_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

pub(super) async fn persist_observation(
    mysql: &MysqlService,
    user_id: i64,
    route_id: &str,
    instance_id: Option<&str>,
    observed_at: chrono::DateTime<chrono::Utc>,
    force: bool,
) {
    let record_id = record_id_from_route(route_id);
    let timestamp = observed_at.to_rfc3339_opts(chrono::SecondsFormat::Micros, false);
    let cutoff = if force {
        observed_at - chrono::TimeDelta::microseconds(1)
    } else {
        observed_at - chrono::TimeDelta::seconds(PERSIST_INTERVAL.as_secs() as i64)
    }
    .to_rfc3339_opts(chrono::SecondsFormat::Micros, false);
    let sql = "UPDATE kinds SET json=JSON_SET(
                   IF(JSON_TYPE(JSON_EXTRACT(json, '$.status')) = 'OBJECT', json,
                      JSON_SET(json, '$.status', JSON_OBJECT())),
                   '$.status.lastSeenAt', ?)
               WHERE user_id=? AND kind='Device' AND namespace='default' AND is_active IS true
                 AND (id=? OR (? IS NULL AND name=?))
                 AND (CASE WHEN JSON_TYPE(JSON_EXTRACT(json, '$.spec.runtimeInstanceId')) = 'STRING'
                           THEN JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.runtimeInstanceId'))
                      END) <=> ?
                 AND (JSON_TYPE(JSON_EXTRACT(json, '$.status.lastSeenAt')) IS NULL
                      OR JSON_TYPE(JSON_EXTRACT(json, '$.status.lastSeenAt')) <> 'STRING'
                      OR JSON_UNQUOTE(JSON_EXTRACT(json, '$.status.lastSeenAt')) <= ?)";
    if let Err(error) = mysql
        .execute(
            sql,
            (
                timestamp.as_str(),
                user_id,
                record_id,
                record_id,
                route_id,
                instance_id,
                cutoff.as_str(),
            ),
        )
        .await
    {
        tracing::warn!(%error, user_id, route_id, "failed to persist device presence");
    }
}

#[cfg(test)]
#[path = "device_upsert_tests.rs"]
mod tests;
