// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use chrono::{DateTime, NaiveDateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    model::Definition,
    run_store::{self, NewRun, RunTarget},
    store::{self, Imported},
};
use crate::{
    AppState,
    device_identity::{DeviceKindRow, lock_device_owner, resolve_owned_device_alias},
    http_compat::FastApiError,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    items: Vec<Legacy>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Legacy {
    id: String,
    version: u64,
    definition: Definition,
    next_run_at: Option<DateTime<Utc>>,
    last_run_at: Option<DateTime<Utc>>,
    runs: Vec<LegacyRun>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyRun {
    id: String,
    scheduled_for: DateTime<Utc>,
    trigger: String,
    status: String,
    task_id: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

#[derive(FromMysqlRow)]
struct Count {
    count: i64,
}

pub(super) async fn device(
    app: &AppState,
    owner: i64,
    id: &str,
) -> Result<DeviceKindRow, FastApiError> {
    resolve_owned_device_alias(&app.mysql, owner, id)
        .await
        .map_err(store::storage_error)?
        .filter(|row| {
            matches!(
                row.json["spec"]["deviceType"].as_str(),
                Some("cloud" | "remote")
            )
        })
        .ok_or_else(|| store::conflict("The execution device is unavailable"))
}

pub(super) async fn impact(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
) -> Result<Value, FastApiError> {
    let schedules: Count = app.mysql.fetch_one(
        "SELECT COUNT(*) AS count FROM kinds WHERE kind='Subscription' AND namespace='wework-arrangements' \
         AND is_active AND user_id=? AND CAST(json->>'$._internal.wework.deviceRecordId' AS SIGNED)=? \
         AND json->>'$._internal.wework.transferPending'='false'",
        (owner, device.id),
    ).await.map_err(store::storage_error)?;
    let running: Count = app.mysql.fetch_one(
        "SELECT COUNT(*) AS count FROM kinds WHERE user_id=? AND kind='WeworkAutomationRun' AND namespace='default' \
         AND is_active AND CAST(json->>'$.deviceRecordId' AS SIGNED)=? AND json->>'$.status' IN ('dispatching','running')",
        (owner,device.id),
    ).await.map_err(store::storage_error)?;
    Ok(json!({"arrangements":schedules.count,"activeRuns":running.count}))
}

pub(super) async fn migrate(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
) -> Result<usize, FastApiError> {
    let mut versions = std::collections::HashMap::new();
    for mut legacy in transfer(app, owner, device, json!({"userId":owner}))
        .await?
        .items
    {
        validate_legacy(&mut legacy, device)?;
        stage_import(app, owner, device, &legacy).await?;
        versions.insert(legacy.id, legacy.version);
    }
    let payload = json!({"userId":owner,"versions":versions});
    let snapshot = transfer(app, owner, device, payload).await?;
    let imported = snapshot.items.len();
    for mut legacy in snapshot.items {
        validate_legacy(&mut legacy, device)?;
        import_one(app, owner, device, legacy).await?;
    }
    Ok(imported)
}

async fn transfer(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
    payload: Value,
) -> Result<Snapshot, FastApiError> {
    let snapshot = crate::background_jobs::project::runtime_rpc::call(
        app,
        owner,
        &device.name,
        "runtime.automations.transfer_cloud",
        payload,
        Duration::from_secs(10),
    )
    .await
    .map_err(|_| store::conflict("Could not read the device's previous arrangements"))?;
    serde_json::from_value(snapshot)
        .map_err(|_| store::conflict("Device could not transfer its previous arrangements"))
}

fn validate_legacy(legacy: &mut Legacy, device: &DeviceKindRow) -> Result<(), FastApiError> {
    let target = match &mut legacy.definition.execution {
        super::model::Execution::Independent { target }
        | super::model::Execution::ContinueThread { target, .. } => target,
    };
    target.device_id.clone_from(&device.name);
    if legacy.id.is_empty() || legacy.id.len() > 128 {
        return Err(store::conflict(
            "The device returned an invalid arrangement identity",
        ));
    }
    legacy.definition.validate()
}

fn imported_name(device: &DeviceKindRow, legacy: &Legacy) -> String {
    super::stable_name(&[&device.id.to_string(), &legacy.id])
}

async fn stage_import(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
    legacy: &Legacy,
) -> Result<(), FastApiError> {
    let name = imported_name(device, legacy);
    let origin = Imported {
        id: legacy.id.clone(),
        device_id: device.name.clone(),
    };
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        let existing: Option<(i64, bool)> = tx.fetch_optional(
            "SELECT id,is_active FROM kinds WHERE user_id=? AND kind='Subscription' AND namespace='wework-arrangements' AND name=?",
            (owner,name.as_str()),
        ).await?;
        let id = match existing {
            Some((_, false)) => return Ok(()),
            Some((id, true)) => id,
            None => store::insert(tx, owner, &name, &legacy.definition, device, None, Some(&origin)).await?,
        };
        let now = Utc::now().naive_utc();
        // Unfinished runs are captured after the executor freezes the schedule.
        for run in &legacy.runs {
            if matches!(run.status.as_str(), "succeeded" | "failed" | "skipped" | "cancelled") {
                import_run(tx, id, owner, device, now, run).await?;
            }
        }
        Ok(())
    }).await.map_err(store::storage_error)
}

async fn import_one(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
    legacy: Legacy,
) -> Result<(), FastApiError> {
    let now = Utc::now().naive_utc();
    let name = imported_name(device, &legacy);
    let imported =
        app.mysql
            .with_transaction(async |tx| {
                lock_device_owner(tx, owner).await?;
                let existing: Option<(i64, bool, Json<Value>)> = tx.fetch_optional(
            "SELECT id,is_active,json FROM kinds WHERE user_id=? AND kind='Subscription' \
             AND namespace='wework-arrangements' AND name=? FOR UPDATE",
            (owner,name.as_str()),
        ).await?;
                let Some((id, active, mut resource)) = existing else {
                    return Ok(false);
                };
                if !active {
                    return Ok(true);
                }
                for run in &legacy.runs {
                    import_run(tx, id, owner, device, now, run).await?;
                }
                if resource.0["_internal"]["wework"]["transferPending"] == true {
                    let next = legacy
                        .definition
                        .enabled
                        .then_some(legacy.next_run_at)
                        .flatten();
                    store::finish_import(
                        &mut resource.0,
                        &legacy.definition,
                        next.map(|at| at.naive_utc()),
                        legacy.last_run_at.map(|at| at.naive_utc()),
                    );
                    tx.execute(
                        "UPDATE kinds SET json=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                        (resource, id),
                    )
                    .await?;
                }
                Ok(true)
            })
            .await
            .map_err(store::storage_error)?;
    imported
        .then_some(())
        .ok_or_else(|| store::conflict("The device returned an arrangement that was not staged"))
}

async fn import_run(
    tx: &mut impl MysqlTransaction,
    automation_id: i64,
    owner: i64,
    device: &DeviceKindRow,
    now: NaiveDateTime,
    run: &LegacyRun,
) -> brz_mysql::MysqlResult<()> {
    let (status, reason) = match run.status.as_str() {
        "succeeded" => ("succeeded", None),
        "failed" => ("failed", Some("legacy_runtime_failed")),
        "skipped" => ("skipped", None),
        "cancelled" => ("cancelled", None),
        _ => (
            "needs_attention",
            Some("legacy_execution_requires_attention"),
        ),
    };
    let trigger = if run.trigger == "manual" {
        "manual"
    } else {
        "scheduled"
    };
    run_store::insert(
        tx,
        RunTarget {
            arrangement_id: automation_id,
            owner,
            device_record_id: device.id,
            device_id: &device.name,
            definition_version: 1,
        },
        NewRun {
            trigger,
            key: &format!("legacy:{}", run.id),
            scheduled_for: run.scheduled_for.naive_utc(),
            time: run.created_at.naive_utc().min(now),
            updated_at: Some(run.updated_at.naive_utc().min(now)),
            status,
            reason,
        },
        run.task_id.as_deref(),
    )
    .await?;
    Ok(())
}

async fn begin_device_deletion(
    app: &AppState,
    owner: i64,
    sandbox: &str,
    backup_verified: bool,
) -> Result<(), FastApiError> {
    let name = super::stable_name(&[sandbox]);
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        let existing: Option<(i64, Json<Value>)> = tx.fetch_optional(
            "SELECT id,json FROM kinds WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=?",
            (owner,name.as_str()),
        ).await?;
        let deadline = Utc::now().naive_utc() + chrono::Duration::minutes(2);
        if let Some((id, mut deletion)) = existing {
            if deletion.0["state"] == "deleting" {
                deletion.0["backupVerified"] = json!(backup_verified || deletion.0["backupVerified"] == true);
                deletion.0["checkAfter"] = json!(deadline);
                tx.execute("UPDATE kinds SET json=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?", (deletion,id)).await?;
            }
        } else {
            let deletion = Json(json!({"state":"deleting","sandboxId":sandbox,
                "backupVerified":backup_verified,"checkAfter":deadline}));
            tx.execute(
                "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) \
                 VALUES (?,'WeworkDeviceDeletion','default',?,?,true,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))",
                (owner,name.as_str(),deletion),
            ).await?;
        }
        Ok(())
    }).await.map_err(store::storage_error)
}

pub(crate) async fn finish_device_deletion(
    app: &AppState,
    owner: i64,
    sandbox: &str,
) -> Result<(), FastApiError> {
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        tx.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.state','deleted','$.checkAfter',NULL), \
             is_active=false,updated_at=UTC_TIMESTAMP(6) WHERE user_id=? AND kind='WeworkDeviceDeletion' \
             AND namespace='default' AND name=?",
            (owner,super::stable_name(&[sandbox])),
        ).await?;
        let devices: Vec<(i64,)> = tx.fetch_all(
            "SELECT id FROM kinds WHERE user_id=? AND kind='Device' AND namespace='default' \
             AND BINARY (json->>'$.spec.cloudConfig.sandboxId')=BINARY ?",
            (owner,sandbox),
        ).await?;
        for (id,) in devices {
            tx.execute(
                "UPDATE kinds SET json=JSON_SET(json,'$._internal.next_execution_time',NULL) \
                 WHERE user_id=? AND kind='Subscription' AND namespace='wework-arrangements' \
                 AND is_active AND CAST(json->>'$._internal.wework.deviceRecordId' AS SIGNED)=?",
                (owner,id),
            ).await?;
            run_store::remove_device(tx,owner,id).await?;
        }
        Ok(())
    }).await.map_err(store::storage_error)
}

pub(super) async fn reconcile_deletions(app: &AppState) -> anyhow::Result<()> {
    let (Some(provider), Some(redis)) = (&app.cloud_device_destroyer, &app.redis) else {
        return Ok(());
    };
    #[derive(brz_mysql::FromMysqlRow)]
    struct Check {
        user_id: i64,
        sandbox_id: String,
    }
    let checks: Vec<Check> = app
        .mysql
        .fetch_all(
            "SELECT user_id,CAST(json->>'$.sandboxId' AS CHAR CHARACTER SET utf8mb4) AS sandbox_id FROM kinds WHERE kind='WeworkDeviceDeletion' \
             AND namespace='default' AND is_active AND CAST(json->>'$.checkAfter' AS DATETIME(6))<=UTC_TIMESTAMP(6) ORDER BY id LIMIT 4",
            (),
        )
        .await?;
    for check in checks {
        app.mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.checkAfter',UTC_TIMESTAMP(6)+INTERVAL 2 MINUTE) \
             WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=? AND is_active",
            (check.user_id, super::stable_name(&[&check.sandbox_id])),
        ).await?;
        if !matches!(
            tokio::time::timeout(
                std::time::Duration::from_secs(3),
                provider.is_absent(&check.sandbox_id)
            )
            .await,
            Ok(Ok(true))
        ) {
            continue;
        }
        if let Err(error) = crate::cloud_device_deletion::complete_deleted_sandbox(
            app,
            redis,
            check.user_id,
            0,
            &check.sandbox_id,
        )
        .await
        {
            tracing::warn!(
                user_id = check.user_id,
                status = error.status().as_u16(),
                "cloud sandbox deletion cleanup will retry"
            );
        }
    }
    Ok(())
}

pub(super) async fn finish_deleted_device(
    app: &AppState,
    owner: i64,
    device_id: &str,
) -> Result<(), FastApiError> {
    let deleted: Option<DeviceKindRow> = app.mysql.fetch_optional(
        "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds          WHERE user_id=? AND namespace='default' AND kind='Device' AND name=? AND NOT is_active          ORDER BY id DESC LIMIT 1", (owner,device_id),
    ).await.map_err(store::storage_error)?;
    let sandbox = deleted
        .as_ref()
        .and_then(store::sandbox)
        .ok_or_else(|| store::conflict("Cloud device registration must be removed first"))?;
    finish_device_deletion(app, owner, sandbox).await
}

pub(crate) async fn prepare_admin_deletion(
    app: &AppState,
    owner: i64,
    record_id: i64,
    sandbox: &str,
    allow_unverified: bool,
) -> Result<(), FastApiError> {
    let device = store::bound_device(app, owner, record_id)
        .await
        .map_err(store::storage_error)?
        .ok_or_else(|| store::conflict("The execution device is unavailable"))?;
    if store::sandbox(&device) != Some(sandbox) {
        return Err(store::conflict("The execution device changed"));
    }
    prepare_device_deletion(app, owner, &device, sandbox, allow_unverified).await
}

pub(super) async fn prepare_device_deletion(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
    sandbox: &str,
    allow_unverified: bool,
) -> Result<(), FastApiError> {
    if !allow_unverified {
        let backup_verified: Option<(bool,)> = app.mysql.fetch_optional(
            "SELECT (json->>'$.backupVerified')='true' FROM kinds WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=?",
            (owner, super::stable_name(&[sandbox])),
        )
            .await
            .map_err(store::storage_error)?;
        if !matches!(backup_verified, Some((true,))) {
            snapshot_for_deletion(app, owner, device).await?;
        }
    }
    begin_device_deletion(app, owner, sandbox, !allow_unverified).await
}

async fn snapshot_for_deletion(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
) -> Result<(), FastApiError> {
    migrate(app, owner, device)
        .await
        .map(|_| ())
        .map_err(|error| {
            tracing::warn!(
                device_record_id = device.id,
                status = error.status().as_u16(),
                "cloud arrangement export could not be verified"
            );
            FastApiError::json_body(
                brz_http_server::StatusCode::CONFLICT,
                json!({"detail":{"code":"cloud_automation_backup_unverified"}}),
            )
        })
}

pub(crate) async fn abort_device_deletion(
    app: &AppState,
    owner: i64,
    sandbox: &str,
) -> Result<(), FastApiError> {
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        tx.execute("DELETE FROM kinds WHERE user_id=? AND kind='WeworkDeviceDeletion' AND namespace='default' AND name=? AND is_active",
            (owner,super::stable_name(&[sandbox]))).await?;
        Ok(())
    }).await.map_err(store::storage_error)
}
