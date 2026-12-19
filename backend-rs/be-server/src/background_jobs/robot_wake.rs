//! Incremental dispatch from MySQL into per-device Redis queues.

use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::{collections::BTreeSet, time::Duration};

use super::super::project::{routing, runtime_rpc};
use super::{
    authority,
    model::{Execution, runner_routes},
    ready,
};
use crate::{
    AppState,
    device_identity::{DeviceKindRow, DeviceType, device_identity_ids, identity_from_device},
    socketio::{device_pull::workday, device_pull_claim as claim},
};

const BATCH_PER_ENVIRONMENT: usize = 32;

#[derive(FromMysqlRow)]
struct Device {
    id: i64,
    user_id: i64,
    name: String,
    json: Json<Value>,
}

struct Dispatch {
    priority_weight: i32,
    queued_at: Option<NaiveDateTime>,
    dispatch_device_id: i64,
    next_dispatch_at: NaiveDateTime,
}

pub(super) async fn retry_due(app: &AppState) -> Result<usize> {
    if app.redis.is_none() {
        return Ok(0);
    }
    let mut processed = 0;
    for environment in ["local", "cloud"] {
        let rows: Vec<(i64,)> = app.mysql.fetch_all(
            format!("SELECT id FROM loop_item_executions FORCE INDEX (idx_exec_dispatch_due) \
                WHERE status='queued' AND execution_environment=? AND next_dispatch_at<=UTC_TIMESTAMP(6) \
                ORDER BY next_dispatch_at,id LIMIT {BATCH_PER_ENVIRONMENT}"), (environment,),
        ).await?;
        for (id,) in rows {
            if let Err(error) = enqueue(app, id).await {
                tracing::warn!(%error, execution_id=id, "Runtime dispatch retry failed");
                app.mysql.execute(
                    "UPDATE loop_item_executions SET next_dispatch_at=TIMESTAMPADD(SECOND,15,UTC_TIMESTAMP(6)) \
                     WHERE id=? AND status='queued' AND next_dispatch_at<=UTC_TIMESTAMP(6)",
                    (id,),
                ).await?;
            }
            processed += 1;
        }
    }
    Ok(processed)
}

pub(super) async fn enqueue(app: &AppState, id: i64) -> Result<()> {
    let Some(redis) = app.redis.as_ref() else {
        return Ok(());
    };
    let Some((mut row, mut dispatch)) = read_due(app, id).await? else {
        return Ok(());
    };
    if row.execution().assignment_pending() {
        super::admission::prepare_one(app, row.execution()).await?;
        let Some(prepared) = read_due(app, id).await? else {
            return Ok(());
        };
        (row, dispatch) = prepared;
    }
    let execution = row.execution();
    let selection = execution.selection();
    let pending = selection["assignment_request"].is_object();
    let protocol = execution.context()["dispatch_protocol_version"]
        .as_u64()
        .unwrap_or(1);
    let decision = if pending {
        Decision::Blocked("assignment_pending", None)
    } else if protocol > 2 {
        Decision::Blocked("dispatch_protocol", None)
    } else {
        select_target(
            app,
            &row,
            &execution,
            dispatch.dispatch_device_id,
            &selection,
        )
        .await?
    };
    let device = match &decision {
        Decision::Selected(target) => target.device_id,
        Decision::Blocked(..) => 0,
    };
    let changed = dispatch.dispatch_device_id != device;
    // Retry shortly when preparation was skipped due to a transient Issue lock.
    let delay = if device == 0 {
        if pending { 1 } else { 15 }
    } else {
        60
    };
    let updated = app
        .mysql
        .execute(
            "UPDATE loop_item_executions SET dispatch_device_id=?, \
         next_dispatch_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)), version=version+? \
         WHERE id=? AND status='queued' AND version=? AND next_dispatch_at=?",
            (
                device,
                delay,
                i32::from(changed),
                row.id,
                row.version,
                dispatch.next_dispatch_at,
            ),
        )
        .await?;
    if updated.rows_affected == 0 {
        return Ok(());
    }
    if let Decision::Blocked(reason, candidate) = &decision {
        let route = &selection["runner_routing"];
        let fixed_device =
            super::super::project::authority::integer(&route["execution_policy"]["environment_id"]);
        let source = route["source"]
            .as_str()
            .filter(|value| {
                matches!(
                    *value,
                    "fixed"
                        | "project_pool"
                        | "project_agent"
                        | "execution_selection"
                        | "issue_binding"
                        | "personal_default"
                )
            })
            .unwrap_or("unspecified");

        tracing::debug!(
            execution_id = id,
            reason,
            candidate,
            fixed_device,
            source,
            "Runtime dispatch blocked"
        );
    }
    if let Decision::Selected(target) = decision {
        let version = row.version + i64::from(changed);
        let members = [member(
            &row,
            &dispatch,
            target.environment,
            protocol,
            version,
        )];
        ready::insert(redis, target.device_id, &members).await?;
        if changed {
            tracing::info!(
                execution_id = id,
                device_id = device,
                "Runtime dispatch ready"
            );
            notify(app, target.owner, &target.route).await?;
        }
    }
    if changed && dispatch.dispatch_device_id != 0 {
        ready::remove(
            redis,
            dispatch.dispatch_device_id,
            &members(&row, &dispatch, protocol, row.version),
        )
        .await?;
    }
    Ok(())
}

async fn read_due(app: &AppState, id: i64) -> Result<Option<(claim::QueueExecutionRow, Dispatch)>> {
    // Writers call this after commit. Read the primary to avoid replica lag.
    Ok(app.mysql.with_transaction(async |tx| {
        let row: Option<MysqlRow> = tx.fetch_optional(
            format!("SELECT {},priority_weight,queued_at,dispatch_device_id,next_dispatch_at              FROM loop_item_executions WHERE id=? AND status='queued'              AND execution_environment IN ('local','cloud') AND next_dispatch_at<=UTC_TIMESTAMP(6)", claim::QUEUE_EXECUTION_COLUMNS),
            (id,),
        ).await?;
        row.map(|row| {
            let dispatch = Dispatch {
                priority_weight: row.get_required("priority_weight")?,
                queued_at: row.get("queued_at")?,
                dispatch_device_id: row.get_required("dispatch_device_id")?,
                next_dispatch_at: row.get_required("next_dispatch_at")?,
            };
            Ok((claim::QueueExecutionRow::from_mysql_row(row)?, dispatch))
        }).transpose()
    }).await?)
}

fn members(
    row: &claim::QueueExecutionRow,
    dispatch: &Dispatch,
    protocol: u64,
    version: i64,
) -> Vec<String> {
    ["local", "cloud"]
        .into_iter()
        .map(|environment| member(row, dispatch, environment, protocol, version))
        .collect()
}

fn member(
    row: &claim::QueueExecutionRow,
    dispatch: &Dispatch,
    environment: &str,
    protocol: u64,
    version: i64,
) -> String {
    ready::member(
        environment,
        protocol,
        dispatch.priority_weight,
        dispatch.queued_at.unwrap_or_default(),
        row.id,
        version,
    )
}

struct Target {
    device_id: i64,
    owner: i64,
    route: String,
    environment: &'static str,
}

enum Decision {
    Selected(Target),
    Blocked(&'static str, Option<i64>),
}

async fn select_target(
    app: &AppState,
    row: &claim::QueueExecutionRow,
    execution: &Execution,
    previous: i64,
    selection: &Value,
) -> Result<Decision> {
    if !row.execution_scope.is_empty()
        && !claim::occupied_execution_scopes(app, std::slice::from_ref(&row.execution_scope))
            .await?
            .is_empty()
    {
        return Ok(Decision::Blocked("scope_busy", None));
    }
    let mut devices = candidate_devices(app, execution, selection).await?;
    if devices.is_empty() {
        return Ok(Decision::Blocked("no_candidates", None));
    }
    let mut blocked = Decision::Blocked("no_matching_online_device", None);
    // Give another eligible device a turn when a delivery goes unclaimed.
    // Fixed routing and a live Issue binding are still checked below.
    devices.sort_unstable_by_key(|device| (device.id == previous, device.id));
    let reads = super::super::project::authority::ProjectReads::default();
    let redis = app
        .redis
        .as_ref()
        .context("Runtime dispatch requires Redis")?;
    for device in devices {
        let kind = DeviceKindRow {
            id: device.id,
            name: device.name,
            json: device.json.0,
        };
        if !row.execution_device_id.is_empty()
            && !device_identity_ids(&kind).contains(&row.execution_device_id)
        {
            continue;
        }
        let Some(identity) = identity_from_device(&kind) else {
            continue;
        };
        let environment = match identity.device_type {
            DeviceType::Cloud | DeviceType::Remote => "cloud",
            _ => "local",
        };
        if !row.execution_device_id.is_empty() && row.execution_environment != environment {
            continue;
        }
        if !matches!(crate::device_online_state::read_online_state_with(
            redis, device.user_id, &identity.runtime_device_id,
        ).await, Ok(Some(ref state)) if state["socket_id"].as_str().is_some_and(|id| !id.is_empty()))
        {
            continue;
        }
        if let Some(reason) = claim::claim_blocker(
            app,
            device.user_id,
            &identity.runtime_device_id,
            &kind,
            execution,
            &reads,
            claim::CandidateSource::Queue,
        )
        .await?
        {
            blocked = Decision::Blocked(reason, Some(kind.id));
            continue;
        }
        if !workday::eligible(app, execution).await? {
            return Ok(Decision::Blocked("workday", Some(kind.id)));
        }
        return Ok(Decision::Selected(Target {
            device_id: device.id,
            owner: device.user_id,
            route: identity.runtime_device_id,
            environment,
        }));
    }
    Ok(blocked)
}

async fn candidate_devices(
    app: &AppState,
    execution: &Execution,
    selection: &Value,
) -> Result<Vec<Device>> {
    const DEVICES: &str = "SELECT id,user_id,name,json FROM kinds WHERE kind='Device' AND namespace='default' AND is_active=true";
    if !selection["runner_routing"].is_object() {
        let devices = app
            .mysql
            .fetch_all(
                format!("{DEVICES} AND user_id=?"),
                (execution.executor_owner_user_id,),
            )
            .await?;
        return Ok(devices);
    }
    if !authority::authorized(app, execution).await? {
        return Ok(Vec::new());
    }
    let ids = match routed_candidates(app, execution, selection).await {
        Ok(ids) => ids,
        Err(error) if authority::infrastructure(&error) => return Err(error),
        Err(_) => return Ok(Vec::new()),
    };
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let args: Vec<_> = ids
        .into_iter()
        .map(crate::sql_support::StatementArg::Int)
        .collect();
    Ok(app
        .mysql
        .fetch_all(format!("{DEVICES} AND id IN ({placeholders})"), args)
        .await?)
}

pub(super) async fn notify(app: &AppState, owner: i64, device: &str) -> Result<()> {
    let redis = app
        .socketio_redis
        .as_ref()
        .or(app.redis.as_ref())
        .context("Robot queue notification requires Redis")?;
    let room = format!("execution-target:{owner}:{device}");
    crate::socketio::runtime::deliver_local_emit(
        "/local-executor",
        "runtime.tasks.available",
        &room,
        None,
        &json!({}),
    )
    .await;
    let message = crate::socketio_emit::emit_message(
        "runtime.tasks.available",
        "[{}]",
        "/local-executor",
        &room,
    );
    redis
        .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
        .await?;
    Ok(())
}

// Narrow the devices before the shared eligibility check. A manually fixed
// personal device can be eligible without an explicit sharing grant.
async fn routed_candidates(
    app: &AppState,
    row: &Execution,
    selection: &Value,
) -> Result<BTreeSet<i64>> {
    let mut result: Option<BTreeSet<i64>> = None;
    for (agent, route) in runner_routes(&row.agent_id, selection) {
        let policy = &route["execution_policy"];
        let fixed = super::super::project::authority::integer(&policy["environment_id"]);
        let mut allowed =
            routing::allowed_for_route_on(&mut &app.mysql, &row.cloud_project_id, agent, route)
                .await?;
        if policy["mode"] == "fixed" {
            allowed.retain(|id| Some(*id) == fixed);
            if !row.automatic() {
                allowed.extend(fixed);
            }
        }
        result = Some(match result {
            None => allowed,
            Some(current) => current.intersection(&allowed).copied().collect(),
        });
    }
    Ok(result.unwrap_or_default())
}

#[derive(Default)]
struct CancellationTargets(std::collections::HashSet<(i64, String, String)>);

impl CancellationTargets {
    fn insert<'a>(
        &mut self,
        owner: i64,
        device: &'a str,
        runtime_device: &'a str,
        task: &'a str,
    ) -> Option<&'a str> {
        let target = if device.is_empty() {
            runtime_device
        } else {
            device
        };
        if owner == 0 || task.is_empty() || target.is_empty() {
            return None;
        }
        self.0
            .insert((owner, target.to_owned(), task.to_owned()))
            .then_some(target)
    }
}

// Queue immutable RPC routes only. A full channel leaves the outstanding
// stops in the existing durable queue until the single post-scan read.
type CancellationRoute = (i64, i64, String, String, String);

async fn pending_stops(app: &AppState) -> Result<Vec<CancellationRoute>> {
    Ok(app
        .mysql
        .fetch_all(
            "SELECT id, COALESCE(executor_owner_user_id,0), COALESCE(execution_device_id,''), \
         COALESCE(runtime_device_id,''), COALESCE(runtime_task_id,'') \
         FROM loop_item_executions WHERE status='cancel_requested'",
            (),
        )
        .await?)
}

async fn send_fresh(app: &AppState, mut seen: CancellationTargets) -> Result<()> {
    let (stops, mut fresh) = tokio::sync::mpsc::channel::<CancellationRoute>(100);
    let revalidate = async move {
        let mut overflow = false;
        authority::sweep(app, |row| {
            let route = (
                row.id,
                row.executor_owner_user_id,
                row.execution_device_id,
                row.runtime_device_id,
                row.runtime_task_id,
            );
            overflow |= stops.try_send(route).is_err();
        })
        .await?;
        Ok::<_, anyhow::Error>(overflow)
    };
    let deliver = async {
        while let Some(route) = fresh.recv().await {
            seen.send_route(app, route).await;
        }
    };
    let (overflow, _) = tokio::join!(revalidate, deliver);
    if overflow? {
        for route in pending_stops(app).await? {
            seen.send_route(app, route).await;
        }
    }
    Ok(())
}

pub(super) async fn sweep_cancellations(app: &AppState) -> Result<()> {
    let rows = pending_stops(app).await?;
    let mut seen = CancellationTargets::default();
    let mut pending = Vec::new();
    for (id, owner, device, runtime_device, task) in &rows {
        if let Some(target) = seen.insert(*owner, device, runtime_device, task) {
            pending.push((*id, *owner, target, runtime_device, task));
        }
    }
    let replay = async {
        for (id, owner, target, runtime_device, task) in pending {
            send_cancel(app, id, owner, target, runtime_device, task).await;
        }
    };
    let (_, result) = tokio::join!(replay, send_fresh(app, seen));
    result
}

pub(super) async fn cancels(app: &AppState, rows: &[Execution]) {
    CancellationTargets::default().send_new(app, rows).await;
}

impl CancellationTargets {
    async fn send_route(&mut self, app: &AppState, route: CancellationRoute) {
        let (id, owner, device, runtime_device, task) = route;
        if let Some(target) = self.insert(owner, &device, &runtime_device, &task) {
            send_cancel(app, id, owner, target, &runtime_device, &task).await;
        }
    }

    async fn send_new(mut self, app: &AppState, rows: &[Execution]) {
        for row in rows {
            if let Some(target) = self.insert(
                row.executor_owner_user_id,
                &row.execution_device_id,
                &row.runtime_device_id,
                &row.runtime_task_id,
            ) {
                send_cancel(
                    app,
                    row.id,
                    row.executor_owner_user_id,
                    target,
                    &row.runtime_device_id,
                    &row.runtime_task_id,
                )
                .await;
            }
        }
    }
}

async fn send_cancel(
    app: &AppState,
    id: i64,
    owner: i64,
    target: &str,
    runtime_device: &str,
    task: &str,
) {
    // The caller's deadline is shorter than the RPC acknowledgement window.
    // A timeout leaves the durable cancellation request for the next sweep.
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        runtime_rpc::call(
            app,
            owner,
            target,
            "runtime.tasks.cancel",
            json!({"taskId":task,"deviceId":runtime_device}),
            Duration::from_secs(15),
        ),
    )
    .await;
    match result {
        Ok(Ok(value)) if value["accepted"] == true || value["success"] == true => {
            // An ACK accepts the request; it is not proof the process ended.
            tracing::info!(
                execution_id = id,
                "Robot cancellation request accepted by Runtime"
            );
        }
        Ok(Ok(_)) => tracing::warn!(
            execution_id = id,
            "Robot cancellation request was not accepted"
        ),
        Err(_) | Ok(Err(_)) => tracing::warn!(
            execution_id = id,
            "Robot cancellation transport failed; durable intent retained"
        ),
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::CancellationTargets;

    #[test]
    fn cancellation_deduplicates_before_lookup_by_owner_transport_and_task() {
        let mut seen = CancellationTargets::default();
        assert_eq!(seen.insert(1, "route", "runtime", "task"), Some("route"));
        assert_eq!(seen.insert(1, "route", "other", "task"), None);
        assert_eq!(seen.insert(1, "", "route", "task"), None);
        assert_eq!(seen.insert(1, "", "runtime", "task"), Some("runtime"));
        assert_eq!(seen.insert(2, "route", "runtime", "task"), Some("route"));
        assert_eq!(seen.insert(1, "route", "runtime", "other"), Some("route"));
        assert_eq!(seen.insert(0, "route", "runtime", "task"), None);
        assert_eq!(seen.insert(1, "", "", "task"), None);
        assert_eq!(seen.insert(1, "route", "runtime", ""), None);
    }
}
