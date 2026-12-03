// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlError, MysqlResult, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};

use super::{
    model::{Definition, Schedule, Target},
    run_store::{self, NewRun, Run},
};
use crate::device_identity::{DeviceKindRow, lock_device_owner, resolve_owned_device_alias_on};
use crate::{AppState, http_compat::FastApiError};

const COLUMNS: &str = "k.id,k.user_id,k.name,k.json, \
    CAST(k.json->>'$._internal.wework.deviceRecordId' AS SIGNED) AS device_record_id, \
    CAST(k.json->>'$._internal.wework.version' AS SIGNED) AS version, \
    CAST(k.json->>'$._internal.wework.executionVersion' AS SIGNED) AS execution_version, \
    k.created_at,k.updated_at,d.is_active AS device_active";
const FROM: &str = " FROM kinds k LEFT JOIN kinds d \
    ON d.id=CAST(k.json->>'$._internal.wework.deviceRecordId' AS SIGNED) AND d.user_id=k.user_id \
    AND d.kind='Device' AND d.namespace='default'";
const ACTIVE: &str = "k.kind='Subscription' AND k.namespace='wework-arrangements' AND k.is_active \
    AND COALESCE(k.json->>'$._internal.wework.transferPending','false')='false'";

#[derive(Debug, FromMysqlRow)]
pub(super) struct Arrangement {
    pub id: i64,
    pub user_id: i64,
    pub name: String,
    json: Json<Value>,
    pub device_record_id: i64,
    pub version: i64,
    pub execution_version: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    device_active: Option<bool>,
}

impl Arrangement {
    fn next_run_at(&self) -> Option<NaiveDateTime> {
        crate::background_jobs::subscription::model::datetime(
            &self.json.0["_internal"]["next_execution_time"],
        )
    }

    fn last_run_at(&self) -> Option<NaiveDateTime> {
        crate::background_jobs::subscription::model::datetime(
            &self.json.0["_internal"]["last_execution_time"],
        )
    }

    pub fn definition(&self) -> Result<Definition, FastApiError> {
        serde_json::from_value(self.json.0["_internal"]["wework"]["definition"].clone()).map_err(
            |error| {
                tracing::error!(automation_id = self.id, %error, "invalid stored cloud automation");
                crate::devices::internal_error()
            },
        )
    }

    pub fn response(&self, online: bool, deleted: bool) -> Value {
        json!({
            "id":self.name,"version":self.version,"definition":self.json.0["_internal"]["wework"]["definition"],
            "bindingStatus": if deleted || self.device_active != Some(true) {
                "needs_binding"
            } else if online {
                "ready"
            } else {
                "offline"
            },
            "nextRunAt":self.next_run_at().map(|at| at.and_utc()),
            "lastRunAt":self.last_run_at().map(|at| at.and_utc()),
            "createdAt":self.created_at.and_utc(),"updatedAt":self.updated_at.and_utc(),
            "legacyId":self.json.0["metadata"]["legacyId"],
            "legacyDeviceId":self.json.0["metadata"]["legacyDeviceId"]
        })
    }
}

pub(super) fn storage_error(error: MysqlError) -> FastApiError {
    tracing::error!(%error, "cloud automation storage failed");
    crate::devices::internal_error()
}

pub(super) fn missing() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Cloud automation not found")
}

pub(super) fn conflict(message: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, message)
}

pub(super) async fn list(app: &AppState, owner: i64, after: i64) -> MysqlResult<Vec<Arrangement>> {
    // The App and Web list the same account rows immediately after either side saves.
    app.mysql.with_transaction(async |tx| {
        tx.fetch_all(
            format!("SELECT {COLUMNS}{FROM} WHERE {ACTIVE} AND k.user_id=? AND k.id>? ORDER BY k.id LIMIT 100"),
            (owner, after),
        ).await
    }).await
}

pub(super) async fn get(
    app: &AppState,
    owner: i64,
    name: &str,
) -> Result<Arrangement, FastApiError> {
    app.mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                format!("SELECT {COLUMNS}{FROM} WHERE {ACTIVE} AND k.user_id=? AND k.name=?"),
                (owner, name),
            )
            .await
        })
        .await
        .map_err(storage_error)?
        .ok_or_else(missing)
}

pub(super) async fn by_id(app: &AppState, id: i64, owner: i64) -> MysqlResult<Option<Arrangement>> {
    app.mysql
        .fetch_optional(
            format!("SELECT {COLUMNS}{FROM} WHERE {ACTIVE} AND k.id=? AND k.user_id=?"),
            (id, owner),
        )
        .await
}

pub(super) async fn lock_arrangement(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    id: i64,
) -> MysqlResult<Option<Arrangement>> {
    tx.fetch_optional(
        format!("SELECT {COLUMNS}{FROM} WHERE {ACTIVE} AND k.id=? AND k.user_id=? FOR UPDATE"),
        (id, owner),
    )
    .await
}

pub(super) async fn bound_device(
    app: &AppState,
    owner: i64,
    record_id: i64,
) -> MysqlResult<Option<DeviceKindRow>> {
    app.mysql
        .fetch_optional(
            "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=? AND \
         user_id=? AND kind='Device' AND namespace='default' AND is_active",
            (record_id, owner),
        )
        .await
}

pub(super) fn sandbox(device: &DeviceKindRow) -> Option<&str> {
    device
        .json
        .pointer("/spec/cloudConfig/sandboxId")
        .and_then(Value::as_str)
}

pub(super) async fn deletion_state(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
) -> MysqlResult<Option<String>> {
    let Some(sandbox) = sandbox(device) else {
        return Ok(None);
    };
    let row: Option<(String,)> = app
        .mysql
        .fetch_optional(
            "SELECT CAST(json->>'$.state' AS CHAR CHARACTER SET utf8mb4) FROM kinds WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=?",
            (owner, super::stable_name(&[sandbox])),
        )
        .await?;
    Ok(row.map(|(state,)| state))
}

pub(super) async fn is_deleting(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    device: &DeviceKindRow,
) -> MysqlResult<bool> {
    let Some(sandbox) = sandbox(device) else {
        return Ok(false);
    };
    let deletion: Option<(String,)> = tx
        .fetch_optional(
            "SELECT CAST(json->>'$.state' AS CHAR CHARACTER SET utf8mb4) FROM kinds WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=?",
            (owner, super::stable_name(&[sandbox])),
        )
        .await?;
    Ok(deletion.is_some_and(|(state,)| matches!(state.as_str(), "deleting" | "deleted")))
}

async fn target(
    mut tx: &mut impl MysqlTransaction,
    owner: i64,
    device_id: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    let Some(device) = resolve_owned_device_alias_on(&mut tx, owner, device_id).await? else {
        return Ok(None);
    };
    if !matches!(
        device.json["spec"]["deviceType"].as_str(),
        Some("cloud" | "remote")
    ) || is_deleting(tx, owner, &device).await?
    {
        return Ok(None);
    }
    Ok(Some(device))
}

pub(super) async fn workspace<M: brz_mysql::Mysql>(
    mysql: &M,
    owner: i64,
    device: &DeviceKindRow,
    target: &Target,
) -> MysqlResult<Option<String>> {
    let Some(project_id) = target.project_id else {
        return Ok(target.workspace_path.clone());
    };
    let Some(route) = crate::device_identity::identity_from_device(device) else {
        return Ok(None);
    };
    let Some(workspace_id) = target.device_workspace_id else {
        let active: Option<(i64,)> = mysql
            .fetch_optional(
                "SELECT CAST(id AS SIGNED) FROM projects WHERE id=? AND user_id=? AND is_active",
                (project_id, owner),
            )
            .await?;
        return Ok(active.and_then(|_| target.workspace_path.clone()));
    };
    let row: Option<(String,)> = mysql.fetch_optional(
        "SELECT CAST(w.json->>'$.spec.workspacePath' AS CHAR CHARACTER SET utf8mb4) FROM kinds w \
         JOIN projects p ON p.id=? AND p.user_id=w.user_id AND p.is_active \
         WHERE w.id=? AND w.user_id=? AND w.kind='DeviceWorkspace' AND w.namespace='runtime-work' AND w.is_active \
         AND JSON_EXTRACT(w.json,'$.spec.projectId')=p.id \
         AND BINARY JSON_UNQUOTE(JSON_EXTRACT(w.json,'$.spec.deviceId')) IN (BINARY ?,BINARY ?)",
        (project_id, workspace_id, owner, device.name.as_str(), route.runtime_device_id.as_str()),
    ).await?;
    Ok(row.map(|(path,)| path))
}

fn subscription_spec(definition: &Definition, device_type: &str) -> Value {
    let (trigger_type, config) = match &definition.schedule {
        Schedule::Cron {
            expression,
            workday_only,
        } => (
            "cron",
            json!({
                "expression":expression,"timezone":definition.timezone,"workday_only":workday_only
            }),
        ),
        Schedule::Interval { value, unit } => ("interval", json!({"value":value,"unit":unit})),
        Schedule::OneTime { execute_at } => ("one_time", json!({"execute_at":execute_at})),
    };
    let mut trigger =
        json!({"type":trigger_type,"cron":null,"interval":null,"one_time":null,"event":null});
    trigger[trigger_type] = config;
    json!({
        "displayName":definition.name,"description":definition.description,"visibility":"private",
        "trigger":trigger,"promptTemplate":definition.prompt,
        "enabled":definition.enabled,
        "executionTarget":{"type":device_type,"device_id":definition.execution.target().device_id}
    })
}

fn resource(
    name: &str,
    definition: &Definition,
    device: &DeviceKindRow,
    next: Option<NaiveDateTime>,
    origin: Option<&Imported>,
) -> Json<Value> {
    let spec = subscription_spec(
        definition,
        device.json["spec"]["deviceType"]
            .as_str()
            .unwrap_or("remote"),
    );
    Json(json!({
        "apiVersion":"agent.wecode.io/v1","kind":"Subscription",
        "metadata":{"name":name,"namespace":"wework-arrangements","legacyId":origin.map(|o| &o.id),
            "legacyDeviceId":origin.map(|o| &o.device_id)},
        "_internal":{
            "trigger_type":spec["trigger"]["type"],"enabled":definition.enabled,
            "next_execution_time":next,"last_execution_time":Value::Null,
            "wework":{"definition":definition,"deviceRecordId":device.id,"version":1,
                "executionVersion":1,"transferPending":origin.is_some()}
        },
        "spec":spec,
    }))
}

pub(super) fn finish_import(
    resource: &mut Value,
    definition: &Definition,
    next: Option<NaiveDateTime>,
    last: Option<NaiveDateTime>,
) {
    let device_type = resource["spec"]["executionTarget"]["type"]
        .as_str()
        .unwrap_or("remote");
    let spec = subscription_spec(definition, device_type);
    let internal = &mut resource["_internal"];
    internal["trigger_type"] = spec["trigger"]["type"].clone();
    internal["enabled"] = json!(definition.enabled);
    internal["next_execution_time"] = json!(next);
    internal["last_execution_time"] = json!(last);
    internal["wework"]["definition"] = json!(definition);
    internal["wework"]["transferPending"] = json!(false);
    resource["spec"] = spec;
}

pub(super) struct Imported {
    pub id: String,
    pub device_id: String,
}

pub(super) async fn create(
    app: &AppState,
    owner: i64,
    definition: Definition,
) -> Result<Arrangement, FastApiError> {
    let now = Utc::now().naive_utc();
    definition.validate()?;
    let next = next_if_enabled(&definition, now, false)?;
    let name = super::random_id().map_err(|_| crate::devices::internal_error())?;
    app.mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, owner).await?;
            let Some(device) = target(tx, owner, &definition.execution.target().device_id).await?
            else {
                return Ok(None);
            };
            let id = insert(tx, owner, &name, &definition, &device, next, None).await?;
            lock_arrangement(tx, owner, id).await
        })
        .await
        .map_err(storage_error)?
        .ok_or_else(|| conflict("Choose an available execution device"))
}

pub(super) async fn insert(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    name: &str,
    definition: &Definition,
    device: &DeviceKindRow,
    next: Option<NaiveDateTime>,
    origin: Option<&Imported>,
) -> MysqlResult<i64> {
    let result = tx
        .execute(
            "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) \
         VALUES (?,'Subscription','wework-arrangements',?,?,true,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))",
            (owner, name, resource(name, definition, device, next, origin)),
        )
        .await?;
    Ok(result.last_insert_id as i64)
}

fn next_if_enabled(
    definition: &Definition,
    now: NaiveDateTime,
    fired: bool,
) -> Result<Option<NaiveDateTime>, FastApiError> {
    if !definition.enabled {
        return Ok(None);
    }
    definition
        .schedule
        .next(now, &definition.timezone, fired)
        .map_err(super::model::invalid)
}

#[derive(Clone, Copy)]
pub(super) enum Change {
    Edit,
    Rebind,
    Toggle,
}

pub(super) async fn update(
    app: &AppState,
    current: &Arrangement,
    expected: i64,
    definition: Definition,
    change: Change,
) -> Result<Arrangement, FastApiError> {
    let now = Utc::now().naive_utc();
    definition.validate()?;
    let old = current.definition()?;
    let rescheduled = old.timezone != definition.timezone || old.schedule != definition.schedule;
    let target_changed =
        old.execution.target().device_id != definition.execution.target().device_id;
    if target_changed && !matches!(change, Change::Rebind) {
        return Err(conflict("Change the execution device using rebind"));
    }
    let keep_due =
        !rescheduled && old.enabled && definition.enabled && !matches!(change, Change::Rebind);
    let next = if keep_due {
        None
    } else {
        next_if_enabled(&definition, now, false)?
    };
    let device_required = matches!(change, Change::Rebind) || !old.enabled && definition.enabled;
    let execution_changed = rescheduled
        || old.enabled != definition.enabled
        || old.prompt != definition.prompt
        || old.execution != definition.execution
        || matches!(change, Change::Rebind);
    app.mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, current.user_id).await?;
            let Some(row) = lock_arrangement(tx, current.user_id, current.id).await? else {
                return Ok(None);
            };
            if row.version != expected || row.version != current.version {
                return Ok(None);
            }
            let once_finished = !rescheduled
                && row.last_run_at().is_some()
                && matches!(old.schedule, Schedule::OneTime { .. });
            let next = if keep_due {
                row.next_run_at()
            } else if once_finished {
                None
            } else {
                next
            };
            let mut device_type = row.json.0["spec"]["executionTarget"]["type"]
                .as_str()
                .unwrap_or("remote")
                .to_owned();
            let record_id = if device_required {
                let Some(device) = target(
                    tx,
                    current.user_id,
                    &definition.execution.target().device_id,
                )
                .await?
                else {
                    return Ok(None);
                };
                if let Some(value) = device.json["spec"]["deviceType"].as_str() {
                    device_type = value.to_owned();
                }
                device.id
            } else {
                current.device_record_id
            };
            let mut resource = row.json.0;
            let spec = subscription_spec(&definition, &device_type);
            let internal = &mut resource["_internal"];
            internal["trigger_type"] = spec["trigger"]["type"].clone();
            internal["enabled"] = json!(definition.enabled);
            internal["next_execution_time"] = json!(next);
            if rescheduled {
                internal["last_execution_time"] = Value::Null;
            }
            let wework = &mut internal["wework"];
            wework["definition"] = json!(definition);
            wework["deviceRecordId"] = json!(record_id);
            wework["version"] = json!(row.version + 1);
            wework["executionVersion"] =
                json!(row.execution_version + i64::from(execution_changed));
            resource["spec"] = spec;
            tx.execute(
                "UPDATE kinds SET json=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                (Json(resource), current.id),
            )
            .await?;
            if execution_changed {
                run_store::supersede_pending(tx, current.id).await?;
            }
            lock_arrangement(tx, current.user_id, current.id).await
        })
        .await
        .map_err(storage_error)?
        .ok_or_else(|| conflict("Arrangement changed or its execution device is unavailable"))
}

pub(super) async fn delete(
    app: &AppState,
    row: &Arrangement,
    version: i64,
) -> Result<(), FastApiError> {
    let deleted = app
        .mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, row.user_id).await?;
            let current = lock_arrangement(tx, row.user_id, row.id).await?;
            if current.is_none_or(|current| current.version != version) {
                return Ok(false);
            }
            tx.execute(
                "UPDATE kinds SET is_active=false,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                (row.id,),
            )
            .await?;
            run_store::supersede_pending(tx, row.id).await?;
            Ok(true)
        })
        .await
        .map_err(storage_error)?;
    if !deleted {
        return Err(conflict("Arrangement changed. Refresh and try again"));
    }
    Ok(())
}

pub(super) async fn manual(
    app: &AppState,
    row: &Arrangement,
    key: &str,
) -> Result<Run, FastApiError> {
    let now = Utc::now().naive_utc();
    let definition = row.definition()?;
    let key = format!("manual:{key}");
    app.mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, row.user_id).await?;
            let Some(current) = lock_arrangement(tx, row.user_id, row.id).await? else {
                return Ok(None);
            };
            if let Some(id) = run_store::existing(tx, row.id, row.user_id, &key).await? {
                return run_store::run_on(tx, id).await;
            }
            if current.version != row.version {
                return Ok(None);
            }
            let Some(device) =
                target(tx, row.user_id, &definition.execution.target().device_id).await?
            else {
                return Ok(None);
            };
            if device.id != row.device_record_id {
                return Ok(None);
            }
            let id = run_store::insert_run(
                tx,
                row,
                &device.name,
                NewRun {
                    trigger: "manual",
                    key: &key,
                    scheduled_for: now,
                    time: now,
                    updated_at: None,
                    status: "pending",
                    reason: None,
                },
            )
            .await?;
            run_store::run_on(tx, id).await
        })
        .await
        .map_err(storage_error)?
        .ok_or_else(|| conflict("Arrangement changed or needs a device"))
}

pub(super) async fn scheduled(
    app: &AppState,
    row: &Arrangement,
    ready: bool,
    now: NaiveDateTime,
) -> Result<(), FastApiError> {
    let definition = row.definition()?;
    let Some(at) = row.next_run_at() else {
        return Ok(());
    };
    let once = matches!(definition.schedule, Schedule::OneTime { .. });
    let next = definition
        .schedule
        .next(now, &definition.timezone, true)
        .unwrap_or_else(|reason| {
            tracing::warn!(
                automation_id = row.id,
                reason,
                "next cloud automation occurrence unavailable"
            );
            // Keep the cursor for calendar recovery. The occurrence key makes retries idempotent.
            Some(at)
        });
    let (status, reason) = match (ready, at + chrono::Duration::minutes(1) < now, once) {
        (_, true, true) => ("needs_attention", Some("missed_one_time")),
        (false, _, true) => ("needs_attention", Some("device_unavailable")),
        (false, _, false) => ("skipped", Some("device_unavailable")),
        (_, true, false) => ("skipped", Some("missed_occurrence")),
        _ => ("pending", None),
    };
    let key = format!("scheduled:{}", at.and_utc().timestamp_micros());
    let cursor = next.map(crate::background_jobs::subscription::model::iso);
    let last = crate::background_jobs::subscription::model::iso(now);
    app.mysql
        .with_transaction(async |tx| {
            let Some(current) = lock_arrangement(tx, row.user_id, row.id).await? else {
                return Ok(());
            };
            if current.version != row.version
                || current.next_run_at() != Some(at)
                || at > now
                || !definition.enabled
            {
                return Ok(());
            }
            run_store::insert_run(
                tx,
                row,
                &definition.execution.target().device_id,
                NewRun {
                    trigger: "scheduled",
                    key: &key,
                    scheduled_for: at,
                    time: now,
                    updated_at: None,
                    status,
                    reason,
                },
            )
            .await?;
            tx.execute(
                "UPDATE kinds SET json=JSON_SET(json,'$._internal.next_execution_time',?, \
             '$._internal.last_execution_time',?),updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                (cursor, last, row.id),
            )
            .await?;
            Ok(())
        })
        .await
        .map_err(storage_error)
}
