// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlError, MysqlResult, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};

use super::model::{Definition, Schedule, Target};
use crate::device_identity::{DeviceKindRow, lock_device_owner, resolve_owned_device_alias_on};
use crate::{AppState, http_compat::FastApiError};

const COLUMNS: &str = "k.id,k.user_id,k.name,k.json,s.device_record_id,s.version,s.execution_version, \
    s.next_run_at,s.last_run_at,k.created_at,k.updated_at,d.is_active AS device_active";
const FROM: &str = " FROM wework_automation_schedules s JOIN kinds k ON k.id=s.automation_id \
    AND k.user_id=s.user_id AND k.kind='WeworkAutomation' AND k.namespace='default' AND k.is_active \
    LEFT JOIN kinds d ON d.id=s.device_record_id AND d.user_id=s.user_id AND d.kind='Device' \
    AND d.namespace='default'";
pub(super) const RUN_COLUMNS: &str = "id,automation_id,user_id,device_record_id,device_id, \
    definition_version,trigger_type,scheduled_for,task_id,runtime_instance_id,status,reason,created_at,updated_at";

#[derive(Debug, FromMysqlRow)]
pub(super) struct Arrangement {
    pub id: i64,
    pub user_id: i64,
    pub name: String,
    json: Json<Value>,
    pub device_record_id: i64,
    pub version: i64,
    pub execution_version: i64,
    pub next_run_at: Option<NaiveDateTime>,
    pub last_run_at: Option<NaiveDateTime>,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    device_active: Option<bool>,
}

#[derive(Debug, FromMysqlRow)]
pub(super) struct Run {
    pub id: i64,
    pub automation_id: i64,
    pub user_id: i64,
    pub device_record_id: i64,
    pub device_id: String,
    pub definition_version: i64,
    pub trigger_type: String,
    pub scheduled_for: NaiveDateTime,
    pub task_id: Option<String>,
    pub runtime_instance_id: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
}

impl Arrangement {
    pub fn definition(&self) -> Result<Definition, FastApiError> {
        serde_json::from_value(self.json.0["spec"].clone()).map_err(|error| {
            tracing::error!(automation_id = self.id, %error, "invalid stored cloud automation");
            crate::devices::internal_error()
        })
    }

    pub fn response(&self, online: bool, deleted: bool) -> Value {
        json!({
            "id":self.name,"version":self.version,"definition":self.json.0["spec"],
            "bindingStatus": if deleted || self.device_active != Some(true) {
                "needs_binding"
            } else if online {
                "ready"
            } else {
                "offline"
            },
            "nextRunAt":self.next_run_at.map(|at| at.and_utc()),
            "lastRunAt":self.last_run_at.map(|at| at.and_utc()),
            "createdAt":self.created_at.and_utc(),"updatedAt":self.updated_at.and_utc(),
            "legacyId":self.json.0["metadata"]["legacyId"],
            "legacyDeviceId":self.json.0["metadata"]["legacyDeviceId"]
        })
    }
}

impl Run {
    pub fn response(&self, name: &str) -> Value {
        json!({
            "id":self.id.to_string(),"automationId":name,"source":"cloud",
            "scheduledFor":self.scheduled_for.and_utc(),"trigger":self.trigger_type,
            "status":if self.status == "dispatching" { "pending" } else { &self.status },"taskId":self.task_id,"deviceId":self.device_id,
            "error":self.reason,"createdAt":self.created_at.and_utc(),"updatedAt":self.updated_at.and_utc()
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
    app.mysql.fetch_all(
        format!("SELECT {COLUMNS}{FROM} WHERE s.user_id=? AND s.automation_id>? ORDER BY s.automation_id LIMIT 100"),
        (owner, after),
    ).await
}

pub(super) async fn get(
    app: &AppState,
    owner: i64,
    name: &str,
) -> Result<Arrangement, FastApiError> {
    app.mysql
        .fetch_optional(
            format!("SELECT {COLUMNS}{FROM} WHERE s.user_id=? AND k.name=?"),
            (owner, name),
        )
        .await
        .map_err(storage_error)?
        .ok_or_else(missing)
}

pub(super) async fn by_id(app: &AppState, id: i64, owner: i64) -> MysqlResult<Option<Arrangement>> {
    app.mysql
        .fetch_optional(
            format!("SELECT {COLUMNS}{FROM} WHERE s.automation_id=? AND s.user_id=?"),
            (id, owner),
        )
        .await
}

async fn lock_arrangement(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    id: i64,
) -> MysqlResult<Option<Arrangement>> {
    tx.fetch_optional(
        format!("SELECT {COLUMNS}{FROM} WHERE s.automation_id=? AND s.user_id=? FOR UPDATE"),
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
            "SELECT state FROM wework_automation_device_deletions WHERE user_id=? AND sandbox_id=?",
            (owner, sandbox),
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
            "SELECT state FROM wework_automation_device_deletions WHERE user_id=? AND sandbox_id=?",
            (owner, sandbox),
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
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(w.json,'$.spec.workspacePath')) FROM kinds w \
         JOIN projects p ON p.id=? AND p.user_id=w.user_id AND p.is_active \
         WHERE w.id=? AND w.user_id=? AND w.kind='DeviceWorkspace' AND w.namespace='runtime-work' AND w.is_active \
         AND JSON_EXTRACT(w.json,'$.spec.projectId')=p.id \
         AND BINARY JSON_UNQUOTE(JSON_EXTRACT(w.json,'$.spec.deviceId')) IN (BINARY ?,BINARY ?)",
        (project_id, workspace_id, owner, device.name.as_str(), route.runtime_device_id.as_str()),
    ).await?;
    Ok(row.map(|(path,)| path))
}

fn resource(name: &str, definition: &Definition, origin: Option<&Imported>) -> Json<Value> {
    Json(json!({
        "apiVersion":"agent.wecode.io/v1","kind":"WeworkAutomation",
        "metadata":{"name":name,"namespace":"default","legacyId":origin.map(|o| &o.id),
            "legacyDeviceId":origin.map(|o| &o.device_id)},
        "spec":definition
    }))
}

pub(super) struct Imported {
    pub record_id: i64,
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
    let inserted = app
        .mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, owner).await?;
            let Some(device) = target(tx, owner, &definition.execution.target().device_id).await?
            else {
                return Ok(false);
            };
            insert(tx, owner, &name, &definition, device.id, next, None).await?;
            Ok(true)
        })
        .await
        .map_err(storage_error)?;
    if !inserted {
        return Err(conflict("Choose an available execution device"));
    }
    get(app, owner, &name).await
}

pub(super) async fn insert(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    name: &str,
    definition: &Definition,
    device_record_id: i64,
    next: Option<NaiveDateTime>,
    origin: Option<&Imported>,
) -> MysqlResult<i64> {
    let result = tx
        .execute(
            "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) \
         VALUES (?,'WeworkAutomation','default',?,?,true,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))",
            (owner, name, resource(name, definition, origin)),
        )
        .await?;
    let id = result.last_insert_id as i64;
    tx.execute(
        "INSERT INTO wework_automation_schedules (automation_id,user_id,device_record_id, \
         next_run_at,imported_device_id,imported_automation_id) VALUES (?,?,?,?,?,?)",
        (
            id,
            owner,
            device_record_id,
            next,
            origin.map(|o| o.record_id),
            origin.map(|o| o.id.as_str()),
        ),
    )
    .await?;
    Ok(id)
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
    let updated = app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, current.user_id).await?;
        let Some(row) = lock_arrangement(tx, current.user_id, current.id).await? else { return Ok(false) };
        if row.version != expected || row.version != current.version {
            return Ok(false);
        }
        let once_finished = !rescheduled && row.last_run_at.is_some() && matches!(old.schedule, Schedule::OneTime { .. });
        let next = if keep_due { row.next_run_at } else if once_finished { None } else { next };
        let record_id = if device_required {
            let Some(device) = target(tx, current.user_id, &definition.execution.target().device_id).await? else {
                return Ok(false);
            };
            device.id
        } else {
            current.device_record_id
        };
        tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec',CAST(? AS JSON)),updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (Json(json!(definition)), current.id)).await?;
        tx.execute("UPDATE wework_automation_schedules SET version=version+1,execution_version=execution_version+?,device_record_id=?,next_run_at=?, \
            last_run_at=IF(?,NULL,last_run_at) WHERE automation_id=?",
            (i32::from(execution_changed), record_id, next, rescheduled, current.id)).await?;
        if execution_changed {
            supersede_pending(tx, current.id).await?;
        }
        Ok(true)
    }).await.map_err(storage_error)?;
    if !updated {
        return Err(conflict(
            "Arrangement changed or its execution device is unavailable",
        ));
    }
    get(app, current.user_id, &current.name).await
}

async fn supersede_pending(tx: &mut impl MysqlTransaction, id: i64) -> MysqlResult<()> {
    tx.execute(
        "UPDATE wework_automation_runs SET status='cancelled',reason='configuration_changed', \
        check_after=NULL,updated_at=UTC_TIMESTAMP(6) WHERE automation_id=? AND status='pending'",
        (id,),
    )
    .await?;
    Ok(())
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
            tx.execute(
                "UPDATE wework_automation_schedules SET next_run_at=NULL WHERE automation_id=?",
                (row.id,),
            )
            .await?;
            supersede_pending(tx, row.id).await?;
            Ok(true)
        })
        .await
        .map_err(storage_error)?;
    if !deleted {
        return Err(conflict("Arrangement changed. Refresh and try again"));
    }
    Ok(())
}

pub(super) async fn runs(app: &AppState, row: &Arrangement, before: i64) -> MysqlResult<Vec<Run>> {
    app.mysql.fetch_all(
        format!("SELECT {RUN_COLUMNS} FROM wework_automation_runs WHERE automation_id=? AND user_id=? AND id<? ORDER BY id DESC LIMIT 100"),
        (row.id, row.user_id, before),
    ).await
}

pub(super) async fn run(app: &AppState, id: i64) -> MysqlResult<Option<Run>> {
    app.mysql
        .fetch_optional(
            format!("SELECT {RUN_COLUMNS} FROM wework_automation_runs WHERE id=?"),
            (id,),
        )
        .await
}

#[derive(FromMysqlRow)]
pub(super) struct Due {
    pub automation_id: i64,
    pub user_id: i64,
}

pub(super) async fn due(app: &AppState, now: NaiveDateTime) -> MysqlResult<Vec<Due>> {
    app.mysql
        .fetch_all(
            "SELECT s.automation_id,s.user_id FROM wework_automation_schedules s \
             JOIN kinds d ON d.id=s.device_record_id AND d.user_id=s.user_id \
             WHERE s.next_run_at<=? AND (s.last_run_at IS NULL OR s.last_run_at<s.next_run_at \
               OR s.last_run_at<=UTC_TIMESTAMP(6)-INTERVAL 5 MINUTE) \
             AND NOT EXISTS (SELECT 1 FROM wework_automation_device_deletions f \
               WHERE f.user_id=s.user_id AND f.sandbox_id=JSON_UNQUOTE(JSON_EXTRACT(d.json,'$.spec.cloudConfig.sandboxId'))) \
             ORDER BY s.next_run_at,s.automation_id LIMIT 50",
            (now,),
        )
        .await
}

pub(super) struct NewRun<'a> {
    pub trigger: &'a str,
    pub key: &'a str,
    pub scheduled_for: NaiveDateTime,
    pub time: NaiveDateTime,
    pub status: &'a str,
    pub reason: Option<&'a str>,
}

pub(super) async fn insert_run(
    tx: &mut impl MysqlTransaction,
    arrangement: &Arrangement,
    device_id: &str,
    run: NewRun<'_>,
) -> MysqlResult<i64> {
    #[derive(FromMysqlRow)]
    struct Active {
        #[mysql(rename = "id")]
        _id: i64,
    }
    let overlapping: Option<Active> = tx.fetch_optional(
        "SELECT id FROM wework_automation_runs WHERE automation_id=? AND status IN ('pending','dispatching','running') LIMIT 1",
        (arrangement.id,),
    ).await?;
    let (status, reason) = if overlapping.is_some() && run.status == "pending" {
        ("skipped", Some("previous_run_active"))
    } else {
        (run.status, run.reason)
    };
    let result = tx.execute(
        "INSERT INTO wework_automation_runs (automation_id,user_id,device_record_id,device_id, \
         definition_version,request_key,trigger_type,scheduled_for,status,reason,created_at,updated_at,check_after) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,IF(?='pending',?,NULL)) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)",
        (arrangement.id,arrangement.user_id,arrangement.device_record_id,device_id,arrangement.execution_version,
            run.key,run.trigger,run.scheduled_for,status,reason,run.time,run.time,status,run.time),
    ).await?;
    Ok(result.last_insert_id as i64)
}

pub(super) async fn manual(
    app: &AppState,
    row: &Arrangement,
    key: &str,
) -> Result<Run, FastApiError> {
    let now = Utc::now().naive_utc();
    let definition = row.definition()?;
    let key = format!("manual:{key}");
    let result = app
        .mysql
        .with_transaction(async |tx| {
            lock_device_owner(tx, row.user_id).await?;
            let Some(current) = lock_arrangement(tx, row.user_id, row.id).await? else {
                return Ok(None);
            };
            let existing: Option<(i64,)> = tx.fetch_optional(
                "SELECT id FROM wework_automation_runs WHERE automation_id=? AND user_id=? AND request_key=?",
                (row.id, row.user_id, key.as_str()),
            ).await?;
            if let Some((id,)) = existing {
                return Ok(Some(id));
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
            let id = insert_run(
                tx,
                row,
                &device.name,
                NewRun {
                    trigger: "manual",
                    key: &key,
                    scheduled_for: now,
                    time: now,
                    status: "pending",
                    reason: None,
                },
            )
            .await?;
            Ok(Some(id))
        })
        .await
        .map_err(storage_error)?
        .ok_or_else(|| conflict("Arrangement changed or needs a device"))?;
    run(app, result)
        .await
        .map_err(storage_error)?
        .ok_or_else(missing)
}

pub(super) async fn scheduled(
    app: &AppState,
    row: &Arrangement,
    ready: bool,
    now: NaiveDateTime,
) -> Result<(), FastApiError> {
    let definition = row.definition()?;
    let Some(at) = row.next_run_at else {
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
    app.mysql.with_transaction(async |tx| {
        let Some(current) = lock_arrangement(tx, row.user_id, row.id).await? else { return Ok(()) };
        if current.version != row.version || current.next_run_at != Some(at) || at > now || !definition.enabled {
            return Ok(());
        }
        insert_run(tx, row, &definition.execution.target().device_id, NewRun {
            trigger:"scheduled",key:&key,scheduled_for:at,time:now,status,reason,
        }).await?;
        tx.execute("UPDATE wework_automation_schedules SET next_run_at=?,last_run_at=? WHERE automation_id=?",
            (next, now, row.id)).await?;
        Ok(())
    }).await.map_err(storage_error)
}
