// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

use super::{
    migration,
    model::{Definition, Execution, Schedule},
    store::{self, Run},
};
use crate::{
    AppState,
    auth::UserRow,
    background_jobs::{BackgroundJobRegistry, JobContext, with_lock_watchdog},
    device_identity::{DeviceKindRow, identity_from_device, lock_device_owner},
    http_compat::FastApiError,
    user_reader::USER_BY_ID_QUERY,
};

pub(crate) const SCAN: &str = "wework_cloud_automations";
const EXECUTE_METHOD: &str = "runtime.automations.execute_cloud";
const RECEIPT_METHOD: &str = "runtime.tasks.commands.get";
const RPC_TIMEOUT: Duration = Duration::from_secs(8);
const CHECK_BATCH_SIZE: usize = 32;

pub(crate) fn register(registry: &mut BackgroundJobRegistry, app: Arc<AppState>) -> Result<()> {
    registry.register(SCAN, move |context, _| {
        let app = Arc::clone(&app);
        async move { scan(&app, &context).await }
    })?;
    registry.max_failures(SCAN, 1)?;
    registry.timeout(SCAN, None)?;
    registry.interval(SCAN, Duration::from_secs(15), true)
}

#[derive(FromMysqlRow)]
struct Check {
    id: i64,
}

#[derive(FromMysqlRow)]
struct DueCheck {
    id: i64,
    check_after: NaiveDateTime,
}

async fn scan(app: &AppState, context: &JobContext) -> Result<Value> {
    Ok(with_lock_watchdog(
        &app.background_jobs,
        context,
        "wegent:lock:wework_cloud_automations",
        Duration::from_secs(60),
        async { scan_inner(app, context).await },
    )
    .await?
    .unwrap_or_else(|| json!({"status":"busy"})))
}

async fn scan_inner(app: &AppState, context: &JobContext) -> Result<Value> {
    super::migration::reconcile_deletions(app).await?;
    let now = Utc::now().naive_utc();
    for candidate in store::due(app, now).await? {
        if context.cancellation.is_cancelled() {
            break;
        }
        let Some(row) = store::by_id(app, candidate.automation_id, candidate.user_id).await? else {
            continue;
        };
        let ready = match store::bound_device(app, row.user_id, row.device_record_id).await? {
            Some(device)
                if store::deletion_state(app, row.user_id, &device)
                    .await?
                    .is_some() =>
            {
                continue;
            }
            Some(device) => match online(app, row.user_id, &device).await {
                Ok(ready) => ready,
                Err(_) => continue,
            },
            None => false,
        };
        if store::scheduled(app, &row, ready, now).await.is_err() {
            tracing::warn!(
                automation_id = row.id,
                "cloud automation occurrence could not be recorded"
            );
        }
    }

    drain_checks(app, context, now).await?;
    Ok(json!({"status":"ok"}))
}

async fn drain_checks(app: &AppState, context: &JobContext, cutoff: NaiveDateTime) -> Result<()> {
    let mut cursor_time = NaiveDateTime::new(
        chrono::NaiveDate::from_ymd_opt(1000, 1, 1).unwrap(),
        chrono::NaiveTime::MIN,
    );
    let mut cursor_id = 0_i64;
    while !context.cancellation.is_cancelled() {
        let checks: Vec<DueCheck> = app
            .mysql
            .fetch_all(
                "SELECT id,check_after FROM wework_automation_runs WHERE check_after<=? AND \
             (check_after>? OR (check_after=? AND id>?)) ORDER BY check_after,id LIMIT ?",
                (
                    cutoff,
                    cursor_time,
                    cursor_time,
                    cursor_id,
                    CHECK_BATCH_SIZE as i64,
                ),
            )
            .await?;
        let Some(last) = checks.last() else { break };
        (cursor_time, cursor_id) = (last.check_after, last.id);
        let full = checks.len() == CHECK_BATCH_SIZE;
        stream::iter(checks).for_each_concurrent(8, |check| async move {
            if !context.cancellation.is_cancelled() && let Err(error) = check_run(app, check.id).await {
                tracing::warn!(run_id=check.id, error=%error, "cloud automation dispatch check failed");
            }
        }).await;
        if !full {
            break;
        }
    }
    Ok(())
}

pub(super) async fn online(
    app: &AppState,
    owner: i64,
    device: &DeviceKindRow,
) -> Result<bool, FastApiError> {
    let Some(route) = identity_from_device(device) else {
        return Ok(false);
    };
    let state = crate::device_online_state::read_online_state::<Value>(
        app.redis.as_ref(),
        owner,
        &route.runtime_device_id,
    )
    .await?;
    Ok(state.is_some_and(|state| state["socket_id"].as_str().is_some_and(|id| !id.is_empty())))
}

fn command_id(run: &Run) -> String {
    format!("wework-automation-{}", run.id)
}

pub(super) async fn validate_binding(
    app: &AppState,
    owner: i64,
    definition: &Definition,
) -> Result<(), FastApiError> {
    let target = definition.execution.target();
    let device = migration::device(app, owner, &target.device_id).await?;
    let workspace = store::workspace(&app.mysql, owner, &device, target)
        .await
        .map_err(store::storage_error)?;
    if target.project_id.is_some() && workspace.is_none() {
        return Err(store::conflict(
            "The project workspace is unavailable on the selected device",
        ));
    }
    let task = match &definition.execution {
        Execution::ContinueThread { task_id, .. } => Some(task_id.as_str()),
        Execution::Independent { .. } => target.source_task_id.as_deref(),
    };
    if task.is_none() && workspace.is_none() && target.runtime_project_key.is_none() {
        return Ok(());
    }
    let result = crate::background_jobs::project::runtime_rpc::call(
        app,
        owner,
        &device.name,
        "runtime.automations.validate_target",
        json!({"userId":owner,"taskId":task,"workspacePath":workspace,"runtimeProjectKey":target.runtime_project_key}),
        RPC_TIMEOUT,
    ).await;
    match result {
        Ok(payload) if payload["valid"] == true => Ok(()),
        _ => Err(store::conflict(
            "Select an available workspace or conversation on the replacement device",
        )),
    }
}

async fn check_run(app: &AppState, id: i64) -> Result<()> {
    let Some(run) = store::run(app, id).await? else {
        return Ok(());
    };
    let Some(device) = store::bound_device(app, run.user_id, run.device_record_id).await? else {
        return status(app, &run, "needs_attention", Some("device_removed"), false).await;
    };
    match store::deletion_state(app, run.user_id, &device)
        .await?
        .as_deref()
    {
        Some("deleting") => return recheck(app, &run).await,
        Some("deleted") => {
            return status(app, &run, "needs_attention", Some("device_removed"), false).await;
        }
        _ => {}
    }
    let Some(route) = identity_from_device(&device) else {
        return status(
            app,
            &run,
            "needs_attention",
            Some("invalid_device_identity"),
            false,
        )
        .await;
    };
    if run.status == "pending" {
        return match online(app, run.user_id, &device).await {
            Ok(true) => start(app, &run, &device).await,
            Ok(false) => offline_pending(app, &run).await,
            Err(_) => recheck(app, &run).await,
        };
    }
    if matches!(run.status.as_str(), "dispatching" | "running") {
        if run.runtime_instance_id.as_deref() != route.runtime_instance_id.as_deref() {
            return status(
                app,
                &run,
                "needs_attention",
                Some("device_instance_changed"),
                false,
            )
            .await;
        }
        let receipt = crate::background_jobs::project::runtime_rpc::call(
            app,
            run.user_id,
            &device.name,
            RECEIPT_METHOD,
            json!({"userId":run.user_id,"taskId":run.task_id,"commandId":command_id(&run)}),
            RPC_TIMEOUT,
        )
        .await;
        match receipt {
            Ok(receipt) if apply_receipt(app, &run, &receipt).await? => return Ok(()),
            _ if (Utc::now().naive_utc() - run.updated_at) >= chrono::Duration::hours(24) => {
                return status(
                    app,
                    &run,
                    "needs_attention",
                    Some("execution_result_unknown"),
                    false,
                )
                .await;
            }
            _ if run.status == "dispatching"
                && matches!(online(app, run.user_id, &device).await, Ok(true)) =>
            {
                return start(app, &run, &device).await;
            }
            _ => return recheck(app, &run).await,
        }
    }
    Ok(())
}

async fn offline_pending(app: &AppState, run: &Run) -> Result<()> {
    let Some(arrangement) = store::by_id(app, run.automation_id, run.user_id).await? else {
        return status(app, run, "cancelled", Some("arrangement_deleted"), false).await;
    };
    if arrangement.execution_version != run.definition_version {
        return status(app, run, "cancelled", Some("configuration_changed"), false).await;
    }
    let definition = arrangement
        .definition()
        .map_err(|_| anyhow::anyhow!("invalid automation definition"))?;
    let (state, reason) = match (run.trigger_type.as_str(), definition.schedule) {
        ("manual", _) => ("needs_attention", "device_offline"),
        (_, Schedule::OneTime { .. }) => ("needs_attention", "device_offline"),
        _ => ("skipped", "device_offline"),
    };
    status(app, run, state, Some(reason), false).await
}

async fn start(app: &AppState, run: &Run, device: &DeviceKindRow) -> Result<()> {
    let Some(arrangement) = store::by_id(app, run.automation_id, run.user_id).await? else {
        return status(app, run, "cancelled", Some("arrangement_deleted"), false).await;
    };
    if arrangement.execution_version != run.definition_version {
        return status(app, run, "cancelled", Some("configuration_changed"), false).await;
    }
    let definition = arrangement
        .definition()
        .map_err(|_| anyhow::anyhow!("invalid automation definition"))?;
    let route = identity_from_device(device).context("unavailable device identity")?;
    let owner: UserRow = app
        .mysql
        .fetch_one(USER_BY_ID_QUERY, (run.user_id,))
        .await?;
    let task_id = definition.execution.task_id(run.id);
    let target = definition.execution.target();
    let workspace_path = store::workspace(&app.mysql, run.user_id, device, target).await?;
    if target.project_id.is_some() && workspace_path.is_none() {
        return status(
            app,
            run,
            "needs_attention",
            Some("project_workspace_unavailable"),
            false,
        )
        .await;
    }
    let selection = target.model.as_ref().map(super::model::Model::selection);
    let mut execution_request =
        match crate::background_jobs::project::runtime_rpc::direct_execution(
            app,
            &owner,
            &task_id,
            &route.runtime_device_id,
            &definition.prompt,
            selection.as_ref(),
            None,
            false,
        )
        .await
        {
            Ok(request) => request,
            Err(_) => {
                return status(
                    app,
                    run,
                    "needs_attention",
                    Some("execution_configuration_unavailable"),
                    false,
                )
                .await;
            }
        };
    execution_request["runtime_permission_profile"] = json!(":workspace");
    execution_request["task_title"] = json!(definition.name);
    let token = super::random_id()?;
    let reserved = app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, run.user_id).await?;
        if store::is_deleting(tx, run.user_id, device).await? {
            return Ok(false);
        }
        let result = tx.execute(
            "UPDATE wework_automation_runs SET status='dispatching',task_id=?,runtime_instance_id=?,admission_token=?, \
             check_after=UTC_TIMESTAMP(6)+INTERVAL 30 SECOND WHERE id=? AND status=?",
            (task_id.as_str(),route.runtime_instance_id.as_deref(),token.as_str(),run.id,run.status.as_str()),
        ).await?;
        Ok(result.rows_affected == 1)
    }).await?;
    if !reserved {
        return recheck(app, run).await;
    }

    let payload = json!({
        "runId":run.id.to_string(),"admissionToken":token,"automationId":arrangement.name,
        "mode":definition.execution.mode(),"commandId":command_id(run),"scheduledFor":run.scheduled_for.and_utc(),
        "sourceTaskId":target.source_task_id,
        "intent":{
            "schemaVersion":2,"userId":run.user_id,"taskId":task_id,"deviceId":route.runtime_device_id,
            "runtime":"codex","title":definition.name,"message":definition.prompt,
            "workspacePath":workspace_path,"runtimeProjectKey":target.runtime_project_key,
            "modelSelection":selection,"inheritModelConfiguration":true,"executionRequest":execution_request,
            "standaloneChatWorkspace": matches!(definition.execution, Execution::Independent { .. })
                && workspace_path.is_none() && target.runtime_project_key.is_none() && target.project_id.is_none(),
            "initialGoal":target.initial_goal.then(|| json!({"objective":definition.prompt})),
        }
    });
    match crate::background_jobs::project::runtime_rpc::call(
        app,
        run.user_id,
        &device.name,
        EXECUTE_METHOD,
        payload,
        RPC_TIMEOUT,
    )
    .await
    {
        Ok(receipt) => {
            let Some(current) = store::run(app, run.id).await? else {
                return Ok(());
            };
            if !apply_receipt(app, &current, &receipt).await?
                && (receipt["accepted"] == false
                    || receipt["success"] == false
                    || receipt["code"].is_string())
            {
                status(
                    app,
                    &current,
                    "needs_attention",
                    Some("execution_rejected"),
                    false,
                )
                .await?;
            }
        }
        Err(_) => {
            // A transport error does not establish whether the executor accepted the command.
            // The next scan checks the journal before replaying the same command ID.
        }
    }
    Ok(())
}

pub(super) async fn admit(
    app: &AppState,
    owner: i64,
    id: i64,
    token: &str,
    runtime_device_id: &str,
) -> Result<bool, FastApiError> {
    let Some(run) = store::run(app, id).await.map_err(store::storage_error)? else {
        return Ok(false);
    };
    if run.user_id != owner {
        return Ok(false);
    }
    app.mysql.with_transaction(async |tx| {
        lock_device_owner(tx, owner).await?;
        let Some(device) = device_for_admission(tx, owner, run.device_record_id).await? else { return Ok(false) };
        if store::is_deleting(tx, owner, &device).await? { return Ok(false) }
        let Some(route) = identity_from_device(&device) else { return Ok(false) };
        if route.runtime_device_id != runtime_device_id || route.runtime_instance_id != run.runtime_instance_id {
            return Ok(false);
        }
        // Retain dispatching until the Executor's journal confirms the command exists.
        let allowed: Option<Check> = tx.fetch_optional(
            "SELECT r.id FROM wework_automation_runs r JOIN wework_automation_schedules s ON s.automation_id=r.automation_id \
             JOIN kinds k ON k.id=r.automation_id AND k.is_active AND k.kind='WeworkAutomation' AND k.namespace='default' \
             WHERE r.id=? AND r.user_id=? AND r.admission_token=? AND r.status='dispatching' \
             AND s.execution_version=r.definition_version AND s.device_record_id=r.device_record_id",
            (id, owner, token),
        ).await?;
        Ok(allowed.is_some())
    }).await.map_err(store::storage_error)
}

async fn device_for_admission(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    device_id: i64,
) -> brz_mysql::MysqlResult<Option<DeviceKindRow>> {
    tx.fetch_optional(
        "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds \
         WHERE id=? AND user_id=? AND namespace='default' AND kind='Device' AND is_active FOR UPDATE",
        (device_id, owner),
    ).await
}

async fn apply_receipt(app: &AppState, run: &Run, receipt: &Value) -> Result<bool> {
    if receipt["commandId"].as_str() != Some(command_id(run).as_str())
        || receipt["taskId"].as_str() != run.task_id.as_deref()
    {
        return Ok(false);
    }
    let (state, reason) = match receipt["state"].as_str() {
        Some("settled") => ("succeeded", None),
        Some("failed") => ("failed", Some("runtime_failed")),
        Some("cancelled" | "abandoned") => ("cancelled", Some("runtime_cancelled")),
        Some("awaiting_user" | "recovery_required") => {
            ("needs_attention", Some("runtime_requires_attention"))
        }
        Some("queued" | "dispatching" | "started") => {
            if run.status == "dispatching" {
                status(app, run, "running", None, true).await?;
            } else {
                recheck(app, run).await?;
            }
            return Ok(true);
        }
        _ => return Ok(false),
    };
    status(app, run, state, reason, false).await?;
    Ok(true)
}

async fn recheck(app: &AppState, run: &Run) -> Result<()> {
    app.mysql.execute(
        "UPDATE wework_automation_runs SET check_after=UTC_TIMESTAMP(6)+INTERVAL 30 SECOND WHERE id=? AND status=?",
        (run.id, run.status.as_str()),
    ).await?;
    Ok(())
}

async fn status(
    app: &AppState,
    run: &Run,
    state: &str,
    reason: Option<&str>,
    recheck: bool,
) -> Result<()> {
    app.mysql.execute(
        "UPDATE wework_automation_runs SET status=?,reason=?,check_after=IF(?,UTC_TIMESTAMP(6)+INTERVAL 30 SECOND,NULL), \
         updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status=?",
        (state, reason, recheck, run.id, run.status.as_str()),
    ).await?;
    Ok(())
}
