// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_mysql::{FromMysqlRow, MysqlTransaction};
use chrono::{DateTime, NaiveDateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    model::Definition,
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
struct Existing {
    automation_id: i64,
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
        "SELECT COUNT(*) AS count FROM wework_automation_schedules s JOIN kinds k ON k.id=s.automation_id \
         WHERE s.user_id=? AND s.device_record_id=? AND k.is_active",
        (owner, device.id),
    ).await.map_err(store::storage_error)?;
    let running: Count = app.mysql.fetch_one(
        "SELECT COUNT(*) AS count FROM wework_automation_runs WHERE user_id=? AND device_record_id=? AND status IN ('dispatching','running')",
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

async fn import_one(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
    legacy: Legacy,
) -> Result<(), FastApiError> {
    let now = Utc::now().naive_utc();
    let name = super::random_id().map_err(|_| crate::devices::internal_error())?;
    let origin = Imported {
        record_id: device.id,
        id: legacy.id,
        device_id: device.name.clone(),
    };
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        let existing: Option<Existing> = tx.fetch_optional(
            "SELECT automation_id FROM wework_automation_schedules WHERE user_id=? AND imported_device_id=? AND imported_automation_id=?",
            (owner,device.id,origin.id.as_str()),
        ).await?;
        let id = match existing {
            Some(existing) => existing.automation_id,
            None => {
                let next = legacy.definition.enabled.then(|| legacy.next_run_at.map(|at| at.naive_utc())).flatten();
                let id = store::insert(tx, owner, &name, &legacy.definition, device.id, next, Some(&origin)).await?;
                tx.execute("UPDATE wework_automation_schedules SET last_run_at=? WHERE automation_id=?",
                    (legacy.last_run_at.map(|at| at.naive_utc()), id)).await?;
                id
            }
        };
        for run in &legacy.runs {
            import_run(tx, id, owner, device, now, run).await?;
        }
        Ok(())
    }).await.map_err(store::storage_error)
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
    tx.execute(
        "INSERT IGNORE INTO wework_automation_runs (automation_id,user_id,device_record_id,device_id,definition_version, \
         request_key,trigger_type,scheduled_for,task_id,status,reason,created_at,updated_at) VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?)",
        (automation_id,owner,device.id, device.name.as_str(),format!("legacy:{}",run.id),trigger,
            run.scheduled_for.naive_utc(),run.task_id.as_deref(),status,reason,run.created_at.naive_utc().min(now),
            run.updated_at.naive_utc().min(now)),
    ).await?;
    Ok(())
}

async fn begin_device_deletion(
    app: &AppState,
    owner: i64,
    sandbox: &str,
    backup_verified: bool,
) -> Result<(), FastApiError> {
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        tx.execute("INSERT INTO wework_automation_device_deletions (user_id,sandbox_id,state,backup_verified,created_at,check_after) \
            VALUES (?,?,'deleting',?,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6)+INTERVAL 2 MINUTE) \
            ON DUPLICATE KEY UPDATE backup_verified=backup_verified OR VALUES(backup_verified), \
              check_after=IF(state='deleting',VALUES(check_after),NULL)",
            (owner,sandbox,backup_verified)).await?;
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
        tx.execute("UPDATE wework_automation_device_deletions SET state='deleted',check_after=NULL WHERE user_id=? AND sandbox_id=?",
            (owner,sandbox)).await?;
        const DEVICE_MATCH: &str = "d.user_id=? AND d.kind='Device' AND d.namespace='default' \
            AND JSON_UNQUOTE(JSON_EXTRACT(d.json,'$.spec.cloudConfig.sandboxId'))=?";
        tx.execute(format!("UPDATE wework_automation_schedules s JOIN kinds d ON d.id=s.device_record_id AND d.user_id=s.user_id \
            SET s.next_run_at=NULL WHERE {DEVICE_MATCH}"), (owner,sandbox)).await?;
        tx.execute(format!("UPDATE wework_automation_runs r JOIN kinds d ON d.id=r.device_record_id AND d.user_id=r.user_id \
            SET r.status=IF(r.status='pending','cancelled','needs_attention'),r.reason='device_removed', \
            r.check_after=NULL,r.updated_at=UTC_TIMESTAMP(6) WHERE {DEVICE_MATCH} AND r.status IN ('pending','dispatching','running')"),
            (owner,sandbox)).await?;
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
            "SELECT user_id,sandbox_id FROM wework_automation_device_deletions \
         WHERE check_after<=UTC_TIMESTAMP(6) ORDER BY check_after LIMIT 4",
            (),
        )
        .await?;
    for check in checks {
        app.mysql.execute(
            "UPDATE wework_automation_device_deletions SET check_after=UTC_TIMESTAMP(6)+INTERVAL 2 MINUTE \
             WHERE user_id=? AND sandbox_id=? AND state='deleting'",
            (check.user_id, check.sandbox_id.as_str()),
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
            "SELECT backup_verified FROM wework_automation_device_deletions WHERE user_id=? AND sandbox_id=?",
            (owner, sandbox),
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
        tx.execute("DELETE FROM wework_automation_device_deletions WHERE user_id=? AND sandbox_id=? AND state='deleting'",
            (owner,sandbox)).await?;
        Ok(())
    }).await.map_err(store::storage_error)
}
