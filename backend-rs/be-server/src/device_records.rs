// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `DELETE /api/devices/records/{record_id}`: record-scoped removal of one
//! owned Device registration.
//! The admin route resolves the owner by record ID, requires offline and idle
//! registrations for non-cloud devices, and delegates cloud removal to the
//! configured provider.
//!
//! Mirrors `app.api.endpoints.devices.delete_device_by_record`, which runs
//! `app.services.device.record_operations.delete_device_record` inside
//! `app.services.device.record_operations.device_identity_lock`:
//!
//! 1. the Redis identity lock `device:identity-lock:{user_id}` covering the
//!    database-to-online transition — `redis.asyncio` `Lock` with
//!    `timeout=30`, `blocking_timeout=10`, acquired with
//!    `SET key <owner-token> PX 30000 NX` and released through the redis-py
//!    `Lock.LUA_RELEASE_SCRIPT` by SHA1;
//! 2. `lock_device_owner` — `SELECT users.id ... FOR UPDATE`, serializing
//!    registration and deletion without a new schema constraint;
//! 3. the owned active `Device` Kind row, selected `FOR UPDATE`;
//! 4. for non-cloud or offline-only removal, `_require_offline_and_idle`: the two
//!    `device:online:{user_id}:{route}` reads plus
//!    `subtask_store.has_active_by_executor_names`;
//! 5. `is_active = False`, then `db.commit()`.
//!
//! The endpoint maps `DeviceIdentityConflictError` to 409, a `RedisError` to
//! 503, an absent record to 404, and renders
//! `{"message": "Device registration removed"}` on success. The delete runs on
//! one transaction connection because the `FOR UPDATE` row lock has to span
//! the `UPDATE` that ends it.

use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use std::sync::LazyLock;

use brz_mysql::{MysqlError, MysqlTransaction};
use brz_redis::{Redis, RedisBytes};
use chrono::{NaiveDateTime, Utc};
use serde_json::Value;
use wegent_runtime_execution::execution_aggregate::CAPACITY_STATUSES;

use crate::auth::SessionUser;
use crate::cloud_device_deletion::delete_cloud_device;
use crate::device_identity::{DeviceKindRow, device_connection_route_id, runtime_device_id};
use crate::device_identity_lock::{IDENTITY_LOCK_BODY_TIMEOUT, IdentityLock};
use crate::devices::{internal_error, online_key};
use crate::http_compat::FastApiError;

use wegent_identity::auth::AdminUser;

#[cfg(test)]
use crate::device_identity::LOCK_DEVICE_OWNER_QUERY;
pub(crate) use crate::device_identity::lock_device_owner;

pub(crate) mod retention;

/// `DeviceType.CLOUD.value` (`app.schemas.device`).
const CLOUD_DEVICE_TYPE: &str = "cloud";

/// The endpoint's success body.
const REMOVED_MESSAGE: &str = "Device registration removed";

/// `DeviceIdentityConflictError`'s message for a registration that is still
/// online or busy.
const IDENTITY_CONFLICT_MESSAGE: &str = "Device is online or busy; disconnect it before removal";

/// The owned active Device record the delete acts on
/// (`db.query(Kind).filter_by(...).with_for_update().one_or_none()`): every
/// mapped `Kind` column with its SQLAlchemy `kinds_<column>` alias.
const DEVICE_RECORD_FOR_UPDATE_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.id = ? AND kinds.user_id = ? AND kinds.namespace = 'default' \
     AND kinds.kind = 'Device' AND kinds.is_active = true FOR UPDATE";

const ADMIN_DEVICE_RECORD_QUERY: &str = "SELECT user_id, json FROM kinds \
     WHERE id = ? AND namespace = 'default' AND kind = 'Device' AND is_active = true";

#[derive(brz_mysql::FromMysqlRow)]
struct AdminDeviceRecord {
    user_id: i32,
    json: Value,
}

/// Probe each physical subtask table when the deployment shards by task ID.
const ACTIVE_SUBTASK_BY_EXECUTOR_QUERY: &str = "SELECT subtasks.id AS subtasks_id \n\
     FROM {table} AS subtasks \n\
     WHERE subtasks.user_id = ? \
     AND subtasks.executor_name IN (?, ?) \
     AND subtasks.status IN ('PENDING', 'RUNNING') \n LIMIT 1";

/// Unset sentinel timestamps matching Python's `loop_datetime_is_unset`.
const UNSET_LEASE_DATETIMES: &str = "'1970-01-01 00:00:00', '1970-01-01 00:00:01'";

static ACTIVE_PROJECT_EXECUTION_WITH_INSTANCE_QUERY: LazyLock<String> =
    LazyLock::new(|| build_active_project_execution_query(true));
static ACTIVE_PROJECT_EXECUTION_WITHOUT_INSTANCE_QUERY: LazyLock<String> =
    LazyLock::new(|| build_active_project_execution_query(false));

fn build_active_project_execution_query(has_instance: bool) -> String {
    let non_capacity_statuses = crate::loop_item_executions::ACTIVE_STATUSES
        .iter()
        .map(|status| format!("'{status}'"))
        .filter(|quoted| !CAPACITY_STATUSES.contains(quoted.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    let instance_filter = if has_instance {
        " AND runtime_instance_id IN ('', ?)"
    } else {
        ""
    };
    format!(
        "SELECT id FROM loop_item_executions WHERE executor_owner_user_id = ? \
        AND runtime_device_id IN (?, ?) AND runtime_device_id <> ''{instance_filter} \
        AND (status IN ({non_capacity_statuses}) \
            OR (status IN ({CAPACITY_STATUSES}) \
                AND (lease_expires_at IS NULL \
                    OR lease_expires_at IN ({UNSET_LEASE_DATETIMES}) \
                    OR lease_expires_at >= ?))) \
        LIMIT 1"
    )
}

fn active_project_execution_query(has_instance: bool) -> &'static str {
    if has_instance {
        ACTIVE_PROJECT_EXECUTION_WITH_INSTANCE_QUERY.as_str()
    } else {
        ACTIVE_PROJECT_EXECUTION_WITHOUT_INSTANCE_QUERY.as_str()
    }
}

async fn has_active_project_execution(
    transaction: &mut impl MysqlTransaction,
    user_id: i64,
    device: &DeviceKindRow,
    now: NaiveDateTime,
) -> Result<bool, MysqlError> {
    let route = runtime_device_id(device);
    let connection = device_connection_route_id(device);
    if route.is_empty() && connection.is_empty() {
        return Ok(false);
    }
    let instance = device.json["spec"]["runtimeInstanceId"]
        .as_str()
        .unwrap_or_default();
    let row: Option<(i64,)> = if instance.is_empty() {
        transaction
            .fetch_optional(
                active_project_execution_query(false),
                (user_id, route.as_str(), connection.as_str(), now),
            )
            .await?
    } else {
        transaction
            .fetch_optional(
                active_project_execution_query(true),
                (user_id, route.as_str(), connection.as_str(), instance, now),
            )
            .await?
    };
    Ok(row.is_some())
}

pub(crate) async fn lock_online_device_for_binding<T: MysqlTransaction>(
    transaction: &mut T,
    redis: &impl Redis,
    user_id: i64,
    device_id: &str,
    subscription: bool,
) -> Result<Option<DeviceKindRow>, MysqlError> {
    lock_device_owner(transaction, user_id).await?;
    let mut query = &mut *transaction;
    let registration = if subscription {
        crate::device_identity::resolve_session_binding_on(&mut query, user_id, device_id).await?
    } else {
        crate::device_identity::resolve_device_for_binding_on(&mut query, user_id, device_id)
            .await?
    };
    let Some(device) = registration else {
        return Ok(None);
    };
    let route = device_connection_route_id(&device);
    let online = crate::device_online_state::read_online_state_with(redis, user_id, &route)
        .await
        .map_err(|_| MysqlError::InvalidQuery {
            reason: "Device online state is unavailable".into(),
        })?;
    Ok(online
        .filter(|value| matches_online_registration(&device, value))
        .map(|_| device))
}

fn matches_online_registration(device: &DeviceKindRow, online: &Value) -> bool {
    let spec = &device.json["spec"];
    let runtime = spec["runtimeInstanceId"]
        .as_str()
        .filter(|id| !id.is_empty());
    online.as_object().is_some_and(|info| !info.is_empty())
        && match runtime {
            Some(id) => online["runtime_instance_id"].as_str() == Some(id),
            None => !crate::device_identity::is_app_device(device),
        }
}

/// `db.commit()`'s flush of the dirty `Kind` row: `is_active` and the
/// database-side `onupdate=func.now()` expression.
const UPDATE_DEVICE_INACTIVE_QUERY: &str =
    "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.id = ?";

/// The endpoint's success body (`{"message": "Device registration removed"}`).
#[derive(serde::Serialize)]
struct DeviceRecordRemoved {
    message: &'static str,
}

#[brz_http_server::delete("/api/devices/:device_id")]
async fn delete_device(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    device_id: String,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let user_id = i64::from(user.id);
    let device = wegent_devices::device_upgrade::owned_active_device_with_conflict(
        mysql,
        user_id,
        &device_id,
        || FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            format!("Duplicate active device identity {device_id}; select a device record explicitly"),
        ),
    )
    .await?
    .ok_or_else(|| device_not_found(&device_id))?;
    let result = delete_device_record(
        mysql,
        redis.as_ref(),
        task_store,
        user_id,
        device.id,
        Removal::Owner,
    )
    .await;
    device_deletion_response(&device_id, result)
}

fn device_not_found(device_id: &str) -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::NOT_FOUND,
        format!("Device '{device_id}' not found"),
    )
}

fn device_deletion_response(
    device_id: &str,
    result: Result<DeviceRecordRemoved, FastApiError>,
) -> Result<Value, FastApiError> {
    match result {
        Ok(_) => Ok(serde_json::json!({"message": format!("Device '{device_id}' deleted")})),
        Err(error) if error.status() == brz_http_server::StatusCode::NOT_FOUND => {
            Err(device_not_found(device_id))
        }
        Err(error) => Err(error),
    }
}

#[derive(serde::Deserialize)]
struct RemovalQuery {
    offline_only: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Removal {
    Owner,
    OfflineOnly,
    AdminNonCloud,
}

impl RemovalQuery {
    fn mode(&self) -> Result<Removal, FastApiError> {
        match self.offline_only.as_deref() {
            Some(raw) if crate::http_compat::validation::query_bool("offline_only", raw)? => {
                Ok(Removal::OfflineOnly)
            }
            _ => Ok(Removal::Owner),
        }
    }
}

/// DELETE /api/devices/records/{record_id}: the delete free function,
/// injecting the process-lifetime application state.
#[brz_http_server::delete("/api/devices/records/:record_id")]
async fn delete_device_by_record(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    record_id: i64,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<RemovalQuery>,
) -> Result<DeviceRecordRemoved, FastApiError> {
    delete_device_record(
        mysql,
        redis.as_ref(),
        task_store,
        i64::from(user.id),
        record_id,
        query.0.mode()?,
    )
    .await
}

#[brz_http_server::delete("/api/admin/device-monitor/devices/records/:record_id")]
async fn delete_admin_device_record(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(cloud_device_destroyer)] cloud_device_destroyer: &Option<
        Arc<dyn crate::cloud_device_deletion::CloudDeviceDestroyer>,
    >,
    record_id: i64,
    #[auth] admin: AdminUser,
) -> Result<DeviceRecordRemoved, FastApiError> {
    let device: AdminDeviceRecord = mysql
        .with_transaction(async |transaction| {
            transaction
                .fetch_optional(ADMIN_DEVICE_RECORD_QUERY, (record_id,))
                .await
        })
        .await
        .map_err(|error| {
            tracing::error!(%error, record_id, "device record owner lookup failed");
            internal_error()
        })?
        .ok_or_else(record_not_found)?;
    let user_id = i64::from(device.user_id);
    let spec = &device.json["spec"];
    let device_type = match spec["deviceType"].as_str() {
        Some(device_type @ (CLOUD_DEVICE_TYPE | "app" | "remote" | "local")) => device_type,
        None => "local",
        _ => "unknown",
    };
    let message = if device_type == CLOUD_DEVICE_TYPE {
        delete_cloud_device(
            mysql,
            redis.as_ref(),
            cloud_device_destroyer,
            user_id,
            record_id,
            spec,
        )
        .await?;
        "Cloud device deleted"
    } else {
        delete_device_record(
            mysql,
            redis.as_ref(),
            task_store,
            user_id,
            record_id,
            Removal::AdminNonCloud,
        )
        .await?
        .message
    };
    tracing::info!(
        admin_id = admin.0.id,
        owner_id = user_id,
        record_id,
        device_type,
        "admin removed device registration"
    );
    Ok(DeviceRecordRemoved { message })
}

#[tracing::instrument(name = "device.record.delete", skip(mysql, optional_redis, task_store))]
async fn delete_device_record(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    user_id: i64,
    record_id: i64,
    removal: Removal,
) -> Result<DeviceRecordRemoved, FastApiError> {
    // `cache_manager._get_client()` needs the application Redis service; the
    // endpoint renders every Redis failure as its 503.
    let Some(redis) = optional_redis else {
        tracing::error!("device identity lock unavailable: no Redis service");
        return Err(status_unavailable());
    };
    let lock = match IdentityLock::acquire(redis, user_id).await {
        Ok(Some(lock)) => lock,
        // `Lock.__aenter__` raises `LockError` when the blocking budget
        // expires, and `acquire` propagates a request failure unchanged.
        Ok(None) => {
            tracing::warn!(user_id, "device identity lock is held by another worker");
            return Err(status_unavailable());
        }
        Err(error) => {
            tracing::error!(%error, user_id, "device identity lock acquisition failed");
            return Err(status_unavailable());
        }
    };

    let subtask_tables = task_store.subtask_tables();
    let outcome = tokio::time::timeout(
        IDENTITY_LOCK_BODY_TIMEOUT,
        mysql.with_transaction(async |transaction| {
            delete_record_in(
                transaction,
                redis,
                user_id,
                record_id,
                removal,
                &subtask_tables,
                Utc::now().naive_utc(),
            )
            .await
        }),
    )
    .await;

    // Preserve the owner endpoint's error mapping. Report a committed admin
    // removal as successful even if releasing the lease fails.
    if let Err(error) = lock.release().await {
        tracing::error!(%error, user_id, "device identity lock release failed");
        if removal != Removal::AdminNonCloud || !matches!(&outcome, Ok(Ok(RecordDeletion::Deleted)))
        {
            return Err(status_unavailable());
        }
    }

    let outcome = outcome.map_err(|_| {
        tracing::warn!(user_id, record_id, "device record deletion timed out");
        status_unavailable()
    })?;

    match outcome {
        Ok(RecordDeletion::Deleted) => Ok(DeviceRecordRemoved {
            message: REMOVED_MESSAGE,
        }),
        Ok(RecordDeletion::NotFound) => Err(record_not_found()),
        Ok(RecordDeletion::Conflict) => Err(FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            IDENTITY_CONFLICT_MESSAGE,
        )),
        Ok(RecordDeletion::StatusUnavailable) => Err(status_unavailable()),
        Ok(RecordDeletion::Undecodable) => {
            // The source's `json.loads` of an online-state payload surfaces an
            // unhandled `ValueError` through the framework's 500 handler.
            tracing::error!(user_id, "device online-state payload is not JSON");
            Err(internal_error())
        }
        Err(error) => {
            tracing::error!(%error, "device record deletion dependency failure");
            Err(internal_error())
        }
    }
}

/// The three observable results of the guarded delete, plus the two failure
/// modes whose responses the endpoint owns.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
enum RecordDeletion {
    /// `delete_device_record` returned `True`.
    Deleted,
    /// `one_or_none()` found no owned active record.
    NotFound,
    /// `DeviceIdentityConflictError`: the registration is online or busy.
    Conflict,
    /// A Redis read failed inside the guard.
    StatusUnavailable,
    /// An online-state payload could not be decoded.
    Undecodable,
}

/// The transaction body: everything the source runs between acquiring the
/// identity lock and `db.commit()`.
async fn delete_record_in<T, R>(
    transaction: &mut T,
    redis: &R,
    user_id: i64,
    record_id: i64,
    removal: Removal,
    subtask_tables: &[String],
    now: NaiveDateTime,
) -> Result<RecordDeletion, MysqlError>
where
    T: MysqlTransaction,
    R: Redis,
{
    lock_device_owner(transaction, user_id).await?;

    let Some(device) = transaction
        .fetch_optional::<_, _, DeviceKindRow>(DEVICE_RECORD_FOR_UPDATE_QUERY, (record_id, user_id))
        .await?
    else {
        // `db.rollback(); return False`.
        return Ok(RecordDeletion::NotFound);
    };

    let is_cloud = device.json["spec"]["deviceType"].as_str() == Some(CLOUD_DEVICE_TYPE);
    if removal == Removal::AdminNonCloud && is_cloud {
        return Ok(RecordDeletion::Conflict);
    }
    if !is_cloud || removal == Removal::OfflineOnly {
        match require_offline_and_idle(transaction, redis, user_id, &device, subtask_tables).await?
        {
            GuardDecision::Offline => {}
            GuardDecision::Online => return Ok(RecordDeletion::Conflict),
            GuardDecision::Unavailable => return Ok(RecordDeletion::StatusUnavailable),
            GuardDecision::Undecodable => return Ok(RecordDeletion::Undecodable),
        }
        if has_active_project_execution(transaction, user_id, &device, now).await? {
            return Ok(RecordDeletion::Conflict);
        }
    }

    // `device.is_active = False; db.commit()`.
    transaction
        .execute(UPDATE_DEVICE_INACTIVE_QUERY, (device.id,))
        .await?;
    Ok(RecordDeletion::Deleted)
}

/// `_require_offline_and_idle`'s decision.
enum GuardDecision {
    /// Nothing reports the registration as online or busy.
    Offline,
    /// Online, running, or matched by the legacy online payload.
    Online,
    /// The online-state read failed.
    Unavailable,
    /// An online-state payload is not JSON.
    Undecodable,
}

/// An older running server may still publish under the logical
/// device name, so both the record-scoped route and the name are read.
async fn require_offline_and_idle<T, R>(
    transaction: &mut T,
    redis: &R,
    user_id: i64,
    device: &DeviceKindRow,
    subtask_tables: &[String],
) -> Result<GuardDecision, MysqlError>
where
    T: MysqlTransaction,
    R: Redis,
{
    let route_id = device_connection_route_id(device);
    let keys = vec![
        online_key(user_id, &route_id),
        online_key(user_id, &device.name),
    ];
    let values = match redis.mget::<_, RedisBytes>(keys).await {
        Ok(values) => values,
        Err(error) => {
            // "Read strictly: a cache failure is not evidence that deletion is
            // safe." The endpoint maps the `RedisError` to 503.
            tracing::error!(%error, user_id, "device online-state read failed");
            return Ok(GuardDecision::Unavailable);
        }
    };
    let online = match decode_online_document(values.first().and_then(Option::as_ref)) {
        Ok(value) => value,
        Err(()) => return Ok(GuardDecision::Undecodable),
    };
    let legacy = match decode_online_document(values.get(1).and_then(Option::as_ref)) {
        Ok(value) => value,
        Err(()) => return Ok(GuardDecision::Undecodable),
    };
    let runtime = device.json["spec"].get("runtimeInstanceId");

    let online_reported = online.as_ref().is_some_and(python_truthy);
    // `legacy.get("runtime_instance_id")` names this record's Runtime, or the
    // legacy document predates the field (`not runtime`).
    let legacy_conflict = legacy
        .as_ref()
        .filter(|value| python_truthy(value))
        .is_some_and(|legacy| legacy_matches_runtime(legacy, runtime));
    if online_reported || legacy_conflict {
        return Ok(GuardDecision::Online);
    }
    for table in subtask_tables {
        if active_subtask_by_executor(transaction, table, user_id, &route_id, &device.name).await? {
            return Ok(GuardDecision::Online);
        }
    }
    Ok(GuardDecision::Offline)
}

/// `legacy and (not runtime or legacy.get("runtime_instance_id") == runtime)`.
fn legacy_matches_runtime(legacy: &Value, runtime: Option<&Value>) -> bool {
    match runtime {
        Some(runtime) if python_truthy(runtime) => {
            legacy.get("runtime_instance_id") == Some(runtime)
        }
        _ => true,
    }
}

/// `subtask_store.has_active_by_executor_names`: whether the user has a
/// pending or running subtask on either identity of the device.
async fn active_subtask_by_executor<T: MysqlTransaction>(
    transaction: &mut T,
    table: &str,
    user_id: i64,
    route_id: &str,
    name: &str,
) -> Result<bool, MysqlError> {
    let executor_names = [format!("device-{route_id}"), format!("device-{name}")];
    let row: Option<ActiveSubtaskRow> = transaction
        .fetch_optional(
            ACTIVE_SUBTASK_BY_EXECUTOR_QUERY.replace("{table}", table),
            (
                user_id,
                executor_names[0].as_str(),
                executor_names[1].as_str(),
            ),
        )
        .await?;
    Ok(row.is_some())
}

/// `json.loads(value)`: `None` for a missing key, the decoded document
/// otherwise. A payload that is not JSON is the `ValueError` the source does
/// not catch.
fn decode_online_document(value: Option<&RedisBytes>) -> Result<Option<Value>, ()> {
    let Some(value) = value else {
        return Ok(None);
    };
    serde_json::from_slice(value.as_ref())
        .map(Some)
        .map_err(|_| ())
}

/// Python truthiness of a decoded JSON value (`bool(value)`).
use brz_json::adapters::python_truthy;

fn record_not_found() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::NOT_FOUND,
        "Device record not found",
    )
}

/// The endpoint's 503 (`HTTPException(503, "Device status is temporarily
/// unavailable")`).
fn status_unavailable() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
        "Device status is temporarily unavailable",
    )
}

/// The `subtasks` probe row; only its presence matters.
#[derive(brz_mysql::FromMysqlRow)]
struct ActiveSubtaskRow {
    #[allow(dead_code, reason = "the row's presence is the whole answer")]
    #[mysql(rename = "subtasks_id")]
    subtasks_id: i64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn device_online_match_accepts_legacy_local_but_requires_app_runtime() {
        let mut device = DeviceKindRow {
            id: 1,
            name: "device".into(),
            json: json!({"spec": {"deviceType": "local", "runtimeInstanceId": ""}}),
        };
        let online = json!({"socket_id": "sid"});
        assert!(matches_online_registration(&device, &online));
        device.json["spec"]["deviceType"] = json!("app");
        assert!(!matches_online_registration(&device, &online));
        device.json["spec"]["runtimeInstanceId"] = json!("runtime");
        assert!(!matches_online_registration(&device, &online));
        assert!(matches_online_registration(
            &device,
            &json!({"socket_id": "sid", "runtime_instance_id": "runtime"}),
        ));
    }

    #[test]
    fn delete_by_id_preserves_messages_and_dependency_errors() {
        let success = DeviceRecordRemoved {
            message: REMOVED_MESSAGE,
        };
        assert_eq!(
            device_deletion_response("abc", Ok(success)).unwrap(),
            json!({"message": "Device 'abc' deleted"})
        );
        let missing = device_deletion_response("abc", Err(record_not_found())).unwrap_err();
        assert_eq!(missing.status(), brz_http_server::StatusCode::NOT_FOUND);
        assert_eq!(missing.detail_message(), Some("Device 'abc' not found"));
        let unavailable = device_deletion_response("abc", Err(status_unavailable())).unwrap_err();
        assert_eq!(
            unavailable.status(),
            brz_http_server::StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[test]
    fn owner_record_removal_respects_offline_only_and_rejects_invalid_flags() {
        let mode = |offline_only| RemovalQuery { offline_only }.mode();
        assert_eq!(mode(None).unwrap(), Removal::Owner);
        assert_eq!(mode(Some("false".into())).unwrap(), Removal::Owner);
        assert_eq!(mode(Some("true".into())).unwrap(), Removal::OfflineOnly);
        assert_eq!(mode(Some("1".into())).unwrap(), Removal::OfflineOnly);
        assert!(mode(Some("invalid".into())).is_err());
    }

    #[test]
    fn delete_by_id_is_registered() {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|route| route.path == "/api/devices/:device_id" && route.methods & 1 != 0)
        );
    }

    #[test]
    fn admin_delete_is_registered() {
        const DELETE: u16 = 1;
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| {
            route.path == "/api/admin/device-monitor/devices/records/:record_id"
                && route.methods & DELETE != 0
        });
        assert!(registered);
    }

    #[test]
    fn python_truthiness_follows_the_source_booleans() {
        assert!(!python_truthy(&Value::Null));
        assert!(!python_truthy(&json!(false)));
        assert!(!python_truthy(&json!(0)));
        assert!(!python_truthy(&json!(0.0)));
        assert!(!python_truthy(&json!("")));
        assert!(!python_truthy(&json!([])));
        assert!(!python_truthy(&json!({})));
        assert!(python_truthy(&json!(true)));
        assert!(python_truthy(&json!(1)));
        assert!(python_truthy(&json!("x")));
        assert!(python_truthy(&json!(["x"])));
        assert!(python_truthy(&json!({"a": 1})));
    }

    #[test]
    fn legacy_online_document_conflicts_on_the_same_runtime() {
        // `not runtime`: a pre-`runtimeInstanceId` record always conflicts.
        assert!(legacy_matches_runtime(&json!({}), None));
        assert!(legacy_matches_runtime(&json!({}), Some(&Value::Null)));
        // A different installation's live registration does not.
        assert!(!legacy_matches_runtime(
            &json!({"runtime_instance_id": "other"}),
            Some(&json!("mine"))
        ));
        assert!(legacy_matches_runtime(
            &json!({"runtime_instance_id": "mine"}),
            Some(&json!("mine"))
        ));
    }

    #[test]
    fn online_payloads_decode_or_report_the_source_value_error() {
        let bytes = RedisBytes::from(b"{\"status\": \"online\"}".to_vec());
        assert_eq!(
            decode_online_document(Some(&bytes)),
            Ok(Some(json!({"status": "online"})))
        );
        assert_eq!(decode_online_document(None), Ok(None));
        let broken = RedisBytes::from(b"not-json".to_vec());
        assert_eq!(decode_online_document(Some(&broken)), Err(()));
    }

    /// The recorded statement shapes: every `kinds`/`users`/`subtasks`
    /// projection keeps its SQLAlchemy `<table>_<column>` alias, and the
    /// delete's row locks and write match the source rendering.
    #[test]
    fn statements_keep_the_source_sqlalchemy_rendering() {
        assert!(
            LOCK_DEVICE_OWNER_QUERY.starts_with("SELECT users.id AS users_id"),
            "{LOCK_DEVICE_OWNER_QUERY}"
        );
        assert!(LOCK_DEVICE_OWNER_QUERY.ends_with("LIMIT 1 FOR UPDATE"));
        assert!(DEVICE_RECORD_FOR_UPDATE_QUERY.contains("kinds.json AS kinds_json"));
        assert!(DEVICE_RECORD_FOR_UPDATE_QUERY.contains("kinds.is_active = true"));
        assert!(DEVICE_RECORD_FOR_UPDATE_QUERY.contains("kinds.kind = 'Device'"));
        assert!(DEVICE_RECORD_FOR_UPDATE_QUERY.ends_with("FOR UPDATE"));
        assert!(!DEVICE_RECORD_FOR_UPDATE_QUERY.contains("LIMIT"));
        assert_eq!(
            UPDATE_DEVICE_INACTIVE_QUERY,
            "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.id = ?"
        );
        assert!(
            ACTIVE_SUBTASK_BY_EXECUTOR_QUERY.contains("subtasks.executor_name IN (?, ?)"),
            "{ACTIVE_SUBTASK_BY_EXECUTOR_QUERY}"
        );
        assert!(
            ACTIVE_SUBTASK_BY_EXECUTOR_QUERY.contains("subtasks.status IN ('PENDING', 'RUNNING')"),
            "{ACTIVE_SUBTASK_BY_EXECUTOR_QUERY}"
        );
        let with_instance = active_project_execution_query(true);
        assert!(
            with_instance.contains("AND runtime_instance_id IN ('', ?)"),
            "{with_instance}"
        );
        assert!(
            with_instance.contains(&format!(
                "AND (status IN ('waiting_runtime', 'pending_approval', 'queued') \
                OR (status IN ({CAPACITY_STATUSES}) \
                AND (lease_expires_at IS NULL \
                OR lease_expires_at IN ({UNSET_LEASE_DATETIMES}) \
                OR lease_expires_at >= ?)))"
            )),
            "{with_instance}"
        );
        let without_instance = active_project_execution_query(false);
        assert!(
            !without_instance.contains("runtime_instance_id"),
            "{without_instance}"
        );
    }

    #[test]
    fn success_body_matches_the_recorded_response() {
        assert_eq!(
            serde_json::to_string(&DeviceRecordRemoved {
                message: REMOVED_MESSAGE
            })
            .unwrap(),
            "{\"message\":\"Device registration removed\"}"
        );
    }

    #[test]
    fn unavailable_body_matches_the_source_503() {
        let error = status_unavailable();
        assert_eq!(
            error.status(),
            brz_http_server::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            error.detail_message(),
            Some("Device status is temporarily unavailable")
        );
    }
}
