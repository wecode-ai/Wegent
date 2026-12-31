//! Incremental dispatch from MySQL into per-device Redis queues.

use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use brz_redis::RedisService;
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::{collections::BTreeSet, time::Duration};
use wegent_project_notifications::IssueImRecipientResolver;

use super::super::project::routing;
use super::{
    authority,
    model::{Execution, runner_routes, runtime_selection},
    ready,
};
use crate::{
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

pub(super) async fn retry_due(queue: &QueueContext) -> Result<usize> {
    if queue.redis.is_none() {
        return Ok(0);
    }
    let mut processed = 0;
    for environment in ["local", "cloud"] {
        let rows: Vec<(i64,)> = queue.mysql.fetch_all(
            format!("SELECT id FROM loop_item_executions \
                WHERE status='queued' AND execution_environment=? AND next_dispatch_at<=UTC_TIMESTAMP(6) \
                ORDER BY next_dispatch_at,id LIMIT {BATCH_PER_ENVIRONMENT}"), (environment,),
        ).await?;
        for (id,) in rows {
            if let Err(error) = enqueue(queue, id).await {
                tracing::warn!(%error, execution_id=id, "Runtime dispatch retry failed");
                queue.mysql.execute(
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

pub(super) async fn enqueue(queue: &QueueContext, id: i64) -> Result<()> {
    let Some(redis) = queue.redis.as_ref() else {
        return Ok(());
    };
    let Some((mut row, mut dispatch)) = read_due(&queue.mysql, id).await? else {
        return Ok(());
    };
    let mut intent = row.execution.intent();
    if runtime_selection(&intent)["assignment_request"].is_object() {
        super::admission::prepare_one(
            queue.resource_lookup(),
            &queue.auth,
            &queue.erp,
            queue.recipient.as_deref(),
            row.execution,
        )
        .await?;
        let Some(prepared) = read_due(&queue.mysql, id).await? else {
            return Ok(());
        };
        (row, dispatch) = prepared;
        intent = row.execution.intent();
    }
    let execution = row.execution;
    let selection = runtime_selection(&intent);
    let pending = selection["assignment_request"].is_object();
    let protocol = intent["origin_context"]["dispatch_protocol_version"]
        .as_u64()
        .unwrap_or(1);
    let decision = if pending {
        Decision::Blocked("assignment_pending", None)
    } else if protocol > 2 {
        Decision::Blocked("dispatch_protocol", None)
    } else {
        select_target(
            queue.resource_lookup(),
            &queue.auth,
            queue.recipient.as_deref(),
            &row.execution_scope,
            &execution,
            dispatch.dispatch_device_id,
            selection,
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
    let updated = &queue
        .mysql
        .execute(
            "UPDATE loop_item_executions SET dispatch_device_id=?, \
         next_dispatch_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)), version=version+? \
         WHERE id=? AND status='queued' AND version=? AND next_dispatch_at=?",
            (
                device,
                delay,
                i32::from(changed),
                execution.id,
                execution.version,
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
        let version = execution.version + i64::from(changed);
        let members = [member(
            &execution,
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
            notify(
                queue.redis.as_ref(),
                queue.socketio_redis.as_ref(),
                target.owner,
                &target.route,
            )
            .await?;
        }
    }
    if changed && dispatch.dispatch_device_id != 0 {
        ready::remove(
            redis,
            dispatch.dispatch_device_id,
            &members(&execution, &dispatch, protocol, execution.version),
        )
        .await?;
    }
    Ok(())
}

async fn read_due(
    mysql: &MysqlService,
    id: i64,
) -> Result<Option<(claim::QueueExecutionRow, Dispatch)>> {
    // Writers call this after commit. Read the primary to avoid replica lag.
    Ok(mysql.with_transaction(async |tx| {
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

fn members(row: &Execution, dispatch: &Dispatch, protocol: u64, version: i64) -> Vec<String> {
    ["local", "cloud"]
        .into_iter()
        .map(|environment| member(row, dispatch, environment, protocol, version))
        .collect()
}

fn member(
    row: &Execution,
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
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    execution_scope: &str,
    execution: &Execution,
    previous: i64,
    selection: &Value,
) -> Result<Decision> {
    if !execution_scope.is_empty()
        && !claim::occupied_execution_scopes(lookup.mysql, &[execution_scope])
            .await?
            .is_empty()
    {
        return Ok(Decision::Blocked("scope_busy", None));
    }
    let mut devices = candidate_devices(lookup, auth_config, execution, selection).await?;
    if devices.is_empty() {
        return Ok(Decision::Blocked("no_candidates", None));
    }
    let mut blocked = Decision::Blocked("no_matching_online_device", None);
    // Give another eligible device a turn when a delivery goes unclaimed.
    // Fixed routing and a live Issue binding are still checked below.
    devices.sort_unstable_by_key(|device| (device.id == previous, device.id));
    let reads = super::super::project::authority::ProjectReads::default();
    let redis = lookup.redis.context("Runtime dispatch requires Redis")?;
    for device in devices {
        let kind = DeviceKindRow {
            id: device.id,
            name: device.name,
            json: device.json.0,
        };
        if !execution.execution_device_id.is_empty()
            && !device_identity_ids(&kind).contains(&execution.execution_device_id)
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
        if !execution.execution_device_id.is_empty()
            && execution.execution_environment != environment
        {
            continue;
        }
        if !matches!(crate::device_online_state::read_online_state_with(
            redis, device.user_id, &identity.runtime_device_id,
        ).await, Ok(Some(ref state)) if state["socket_id"].as_str().is_some_and(|id| !id.is_empty()))
        {
            continue;
        }
        if let claim::Eligibility::Blocked(reason) = claim::eligibility(
            lookup,
            auth_config,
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
        if !workday::eligible(lookup.mysql, lookup.redis, issue_im_recipient, execution).await? {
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
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    execution: &Execution,
    selection: &Value,
) -> Result<Vec<Device>> {
    const DEVICES: &str = "SELECT id,user_id,name,json FROM kinds WHERE kind='Device' AND namespace='default' AND is_active=true";
    if !selection["runner_routing"].is_object() {
        let devices = lookup
            .mysql
            .fetch_all(
                format!("{DEVICES} AND user_id=?"),
                (execution.executor_owner_user_id,),
            )
            .await?;
        return Ok(devices);
    }
    if !authority::authorized(lookup, &auth_config.jwt_key, execution).await? {
        return Ok(Vec::new());
    }
    let ids = match routed_candidates(lookup.mysql, execution, selection).await {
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
    Ok(lookup
        .mysql
        .fetch_all(format!("{DEVICES} AND id IN ({placeholders})"), args)
        .await?)
}

/// Each scan uses one write-only Socket.IO manager. The server adapter
/// delivers local messages from Redis, so there is no separate local emit.
pub(super) async fn publish_scan(
    redis: Option<&impl Redis>,
    devices: BTreeSet<(i64, String)>,
) -> Result<()> {
    use crate::socketio_emit::{SOCKETIO_CHANNEL, emit_from_writer, uuid4_hex};
    if devices.is_empty() {
        return Ok(());
    }
    let redis = redis.context("Robot queue notification requires Redis")?;
    let writer = uuid4_hex();
    for (owner, device) in devices {
        let room = format!("execution-target:{owner}:{device}");
        let message = emit_from_writer(
            &writer,
            "runtime.tasks.available",
            "[{}]",
            "/local-executor",
            &room,
        );
        redis.publish(SOCKETIO_CHANNEL, message).await?;
    }
    Ok(())
}

pub(super) async fn notify(
    optional_redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
    owner: i64,
    device: &str,
) -> Result<()> {
    let redis = socketio_redis
        .or(optional_redis)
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
    mut mysql: &MysqlService,
    row: &Execution,
    selection: &Value,
) -> Result<BTreeSet<i64>> {
    let mut result: Option<BTreeSet<i64>> = None;
    for (agent, route) in runner_routes(&row.agent_id, selection) {
        let policy = &route["execution_policy"];
        let fixed = super::super::project::authority::integer(&policy["environment_id"]);
        let mut allowed =
            routing::allowed_for_route_on(&mut mysql, &row.cloud_project_id, agent, route).await?;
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
struct CancellationTargets(std::collections::HashSet<(i64, String, String, Option<i64>)>);

impl CancellationTargets {
    fn insert<'a>(
        &mut self,
        owner: i64,
        device: &'a str,
        runtime_device: &'a str,
        task: &str,
        execution_id: Option<i64>,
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
            .insert((owner, target.to_owned(), task.to_owned(), execution_id))
            .then_some(target)
    }
}

fn cancellation_url(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    let prefix = if base.ends_with("/api") { "" } else { "/api" };
    format!("{base}{prefix}/internal/robot-queue/emit-runtime-rpc")
}

#[derive(serde::Serialize)]
struct CancelRequest<'a> {
    user_id: i64,
    device_id: &'a str,
    method: &'static str,
    payload: CancelPayload<'a>,
    wait_ack: bool,
    ack_timeout_seconds: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CancelPayload<'a> {
    task_id: String,
    device_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    collaboration_dispatch_task_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    execution_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_execution_id: Option<i64>,
}

impl<'a> CancelPayload<'a> {
    fn new(task_id: String, device_id: &'a str) -> Self {
        Self {
            task_id,
            device_id,
            collaboration_dispatch_task_id: None,
            execution_id: None,
            dispatch_id: None,
            dispatch_execution_id: None,
        }
    }

    fn for_execution(row: &'a Execution) -> Option<Self> {
        let intent = row.intent();
        let origin = &intent["origin_context"];
        let mut payload = Self::new(row.conversation_id_for(&intent), &row.runtime_device_id);
        // A comment resumes the same manager session under a distinct queue turn.
        // Never downgrade an incomplete manager binding to a generic task stop.
        let base = if payload.task_id != row.runtime_task_id {
            row.runtime_task_id.as_str()
        } else if origin["dispatch_role"] == "manager" {
            payload.dispatch_execution_id = Some(
                super::super::project::authority::integer(
                    &origin["collaboration_dispatch_execution_id"],
                )
                .filter(|id| *id > 0)?,
            );
            row.runtime_task_id.strip_suffix("-manager-initial")?
        } else {
            return Some(payload);
        };
        payload.collaboration_dispatch_task_id = Some(base);
        payload.execution_id = Some(row.id);
        payload.dispatch_id = origin["dispatch_id"].as_str().map(str::to_owned);
        Some(payload)
    }
}

#[derive(serde::Deserialize)]
struct CancelAcknowledgement {
    #[serde(default)]
    accepted: bool,
    reason: Option<String>,
    #[serde(default)]
    outcome_unknown: bool,
}

enum CancelOutcome {
    Accepted,
    Rejected { status: u16, reason: &'static str },
}

impl CancelAcknowledgement {
    fn outcome(self) -> CancelOutcome {
        if self.accepted && !self.outcome_unknown {
            return CancelOutcome::Accepted;
        }
        // Runtime error bodies may contain user content. Only expose known categories.
        let reason = if self.reason.as_deref() == Some("device_offline") {
            "device_offline"
        } else if self.outcome_unknown {
            "outcome_unknown"
        } else {
            "runtime_rejected"
        };
        CancelOutcome::Rejected {
            status: 200,
            reason,
        }
    }
}

pub(crate) async fn cancel_binding(
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    user_id: i64,
    device_id: &str,
    runtime_device_id: &str,
    task_id: &str,
) -> Result<bool> {
    let base = crate::config::env_or_dotenv("BACKEND_INTERNAL_URL")
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "http://localhost:8000".to_owned());
    cancel_rpc(
        attachment_http,
        internal_chat,
        &cancellation_url(&base),
        user_id,
        device_id,
        CancelPayload::new(task_id.to_owned(), runtime_device_id),
    )
    .await
    .map(|outcome| matches!(outcome, CancelOutcome::Accepted))
}

async fn cancel_rpc(
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    url: &str,
    user_id: i64,
    device_id: &str,
    payload: CancelPayload<'_>,
) -> Result<CancelOutcome> {
    let token = internal_chat
        .internal_service_token
        .as_deref()
        .context("Missing internal service credential")?;
    let response = attachment_http
        .post(url)?
        .header("authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(5))
        .json(&CancelRequest {
            user_id,
            device_id,
            method: "runtime.tasks.cancel",
            payload,
            wait_ack: true,
            ack_timeout_seconds: 15,
        })
        .send()
        .await?;
    let status = response.status().as_u16();
    if status != 200 {
        return Ok(CancelOutcome::Rejected {
            status,
            reason: "http_error",
        });
    }
    let ack: CancelAcknowledgement = response.json().await?;
    Ok(ack.outcome())
}

pub(super) async fn cancels(
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    rows: &[Execution],
    source: &'static str,
) {
    if rows.is_empty() {
        return;
    }
    let base = crate::config::env_or_dotenv("BACKEND_INTERNAL_URL")
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "http://localhost:8000".into());
    let url = cancellation_url(&base);
    let mut seen = CancellationTargets::default();
    use futures_util::stream::{FuturesUnordered, StreamExt};
    let mut requests = FuturesUnordered::new();
    for row in rows {
        if row.runtime_task_id.is_empty() {
            continue;
        }
        let Some(payload) = CancelPayload::for_execution(row) else {
            tracing::warn!(
                execution_id = row.id,
                "Incomplete manager cancellation binding"
            );
            continue;
        };
        let Some(target) = seen.insert(
            row.executor_owner_user_id,
            &row.execution_device_id,
            &row.runtime_device_id,
            &payload.task_id,
            payload.execution_id,
        ) else {
            continue;
        };
        requests.push(send_cancel(
            attachment_http,
            internal_chat,
            &url,
            row,
            target,
            payload,
            source,
        ));
        if requests.len() == 6 {
            requests.next().await;
        }
    }
    while requests.next().await.is_some() {}
}

async fn send_cancel(
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    url: &str,
    row: &Execution,
    target: &str,
    payload: CancelPayload<'_>,
    source: &'static str,
) {
    // The caller's deadline is shorter than the RPC acknowledgement window.
    // A timeout leaves the durable cancellation request for the next sweep.
    match cancel_rpc(
        attachment_http,
        internal_chat,
        url,
        row.executor_owner_user_id,
        target,
        payload,
    )
    .await
    {
        Ok(CancelOutcome::Accepted) => {
            // An ACK accepts the request; it is not proof the process ended.
            tracing::info!(
                execution_id = row.id,
                "Robot cancellation request accepted by Runtime"
            );
        }
        Ok(CancelOutcome::Rejected { status, reason }) => tracing::warn!(
            execution_id = row.id,
            source,
            status,
            reason,
            "Robot cancellation request was not accepted"
        ),
        Err(_) => tracing::warn!(
            execution_id = row.id,
            source,
            "Robot cancellation transport failed; durable intent retained"
        ),
    }
}
#[cfg(test)]
mod cancellation_tests {
    use super::{CancelPayload, CancellationTargets, cancellation_url};
    use crate::socketio::runtime_projection::ProjectActivities;
    use brz_mysql::MysqlTransaction;
    use serde_json::json;
    use wegent_project_coordination::{
        loop_item_executions::cancel_archived,
        project_execution::{COLUMNS, Execution, stop_reason},
    };
    use wegent_runtime_execution::runtime_projection::{RuntimeIdentity, project};

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
    async fn archived_stale_manager_requires_a_bound_stop_event() -> anyhow::Result<()> {
        use crate::migrations::mysql_tests::{isolated, seed_collaboration};
        isolated(async |mysql| {
            seed_collaboration(mysql).await?;
            let id = mysql.execute(
                "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,sync_state,lease_expires_at,runtime_device_id,runtime_task_id,execution_payload,error_message)
                 VALUES ('root','1001','agent',7,'running','accepted','stale',UTC_TIMESTAMP()-INTERVAL 1 DAY,'device','queue',JSON_OBJECT('runtime_selection',JSON_OBJECT('executor_kind','collaboration_group_dispatch'),'origin_context',JSON_OBJECT('dispatch_id','dispatch')),'')",
                (),
            ).await?.last_insert_id as i64;
            let (pending, terminal) = mysql.with_transaction(async |tx| {
                let row: Execution = tx.fetch_one(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"), (id,)).await?;
                Ok(cancel_archived(tx, row, stop_reason::ARCHIVED).await?.unwrap())
            }).await?;
            assert!(!terminal);
            assert_eq!(pending.status, "cancel_requested");
            let payload = CancelPayload::for_execution(&pending).unwrap();
            assert_eq!(serde_json::to_value(&payload)?, serde_json::json!({
                "taskId":"queue-manager-initial","deviceId":"device",
                "collaborationDispatchTaskId":"queue","dispatchId":"dispatch","executionId":id
            }));
            for (device, kind, expected) in [
                ("other", "cancelled", "cancel_requested"),
                ("device", "completed", "cancel_requested"),
                ("device", "cancelled", "cancelled"),
                ("device", "cancelled", "cancelled"),
            ] {
                let data = serde_json::json!({"eventSeq":3,"data":{"type":kind,"requestTurnId":format!("queue-execution-{id}")}});
                let event = RuntimeIdentity {
                    event_name: if kind == "cancelled" { "response.incomplete" } else { "response.completed" },
                    runtime_task_id: payload.task_id.clone(),
                    payload: &data,
                };
                project(mysql, &ProjectActivities, 7, device, &event).await?;
                let (status,): (String,) = mysql.fetch_one("SELECT status FROM loop_item_executions WHERE id=?", (id,)).await?;
                assert_eq!(status, expected);
            }
            verify_archived_manager_continuation(mysql).await
        }).await
    }

    async fn verify_archived_manager_continuation(
        mysql: &brz_mysql::MysqlService,
    ) -> anyhow::Result<()> {
        let task = "shared-manager-initial";
        let insert = "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_scope,execution_payload,error_message)
            VALUES ('root','1001','agent',7,'running','accepted','device',?,?,?,'')";
        let dispatch = json!({"runtime_selection":{"executor_kind":"collaboration_group_dispatch"},
            "origin_context":{"dispatch_id":"shared-dispatch","dispatch_role":"manager"}});
        let parent = mysql
            .execute(insert, ("shared", "group", brz_mysql::Json(dispatch)))
            .await?
            .last_insert_id as i64;
        let continuation = json!({"runtime_selection":{"assignment_request":{}},
            "origin_context":{"dispatch_id":"shared-dispatch","dispatch_role":"manager",
                "comment_continue_task_id":task,"collaboration_dispatch_execution_id":parent}});
        let reply = mysql
            .execute(
                insert,
                (task, "comment:reply", brz_mysql::Json(continuation)),
            )
            .await?
            .last_insert_id as i64;
        let rows = mysql.with_transaction(async |tx| {
            let rows: Vec<Execution> = tx.fetch_all(format!(
                "SELECT {COLUMNS} FROM loop_item_executions WHERE id IN (?,?) ORDER BY id FOR UPDATE"
            ), (parent, reply)).await?;
            let mut pending = Vec::new();
            for row in rows {
                let (row, terminal) = cancel_archived(tx, row, stop_reason::ARCHIVED).await?.unwrap();
                assert!(!terminal);
                assert_eq!(row.status, "cancel_requested");
                pending.push(row);
            }
            Ok(pending)
        }).await?;
        assert_eq!(rows.len(), 2);
        let mut seen = CancellationTargets::default();
        for row in &rows {
            let payload = CancelPayload::for_execution(row).unwrap();
            let mut expected = json!({"taskId":task,"deviceId":"device","collaborationDispatchTaskId":"shared",
                "dispatchId":"shared-dispatch","executionId":row.id});
            if row.id == reply {
                expected["dispatchExecutionId"] = json!(parent);
            }
            assert_eq!(serde_json::to_value(&payload)?, expected);
            assert_eq!(
                seen.insert(7, "", "device", &payload.task_id, payload.execution_id),
                Some("device")
            );
            assert_eq!(
                seen.insert(7, "", "device", &payload.task_id, payload.execution_id),
                None
            );
        }
        // The older execution can stop first. Duplicate or mismatched receipts
        // must not fall through to the most recent turn of the shared session.
        let pending = "cancel_requested";
        for (owner, target, subtask, expected) in [
            (8, parent, parent, [pending, pending]),
            (7, parent, reply, [pending, pending]),
            (7, parent, parent, ["cancelled", pending]),
            (7, parent, parent, ["cancelled", pending]),
            (7, reply, reply, ["cancelled", "cancelled"]),
        ] {
            let data = json!({"eventSeq":3,"subtaskId":format!("{task}-execution-{subtask}"),
                "data":{"type":"cancelled","requestTurnId":format!("{task}-execution-{target}")}});
            let event = RuntimeIdentity {
                event_name: "response.incomplete",
                runtime_task_id: task.into(),
                payload: &data,
            };
            project(mysql, &ProjectActivities, owner, "device", &event).await?;
            let states: Vec<String> = mysql
                .fetch_all(
                    "SELECT status FROM loop_item_executions WHERE id IN (?,?) ORDER BY id",
                    (parent, reply),
                )
                .await?;
            assert_eq!(states, expected);
        }
        Ok(())
    }

    #[test]
    fn cancellation_acknowledgement_classifies_failures_without_exposing_payloads() {
        use super::{CancelAcknowledgement, CancelOutcome};
        for (body, expected) in [
            (
                r#"{"emitted":false,"reason":"device_offline"}"#,
                "device_offline",
            ),
            (
                r#"{"accepted":false,"outcome_unknown":true,"error":"private"}"#,
                "outcome_unknown",
            ),
            (
                r#"{"accepted":true,"outcome_unknown":true}"#,
                "outcome_unknown",
            ),
            (
                r#"{"accepted":false,"reason":"private"}"#,
                "runtime_rejected",
            ),
        ] {
            let ack: CancelAcknowledgement = serde_json::from_str(body).unwrap();
            assert!(
                matches!(ack.outcome(), CancelOutcome::Rejected {status: 200, reason} if reason == expected)
            );
        }
    }

    #[test]
    fn internal_cancel_keeps_the_runtime_device_and_exact_api_prefix() {
        for base in [
            "https://service",
            "https://service/api/",
            "https://service/",
        ] {
            assert_eq!(
                cancellation_url(base),
                "https://service/api/internal/robot-queue/emit-runtime-rpc"
            );
        }
        let payload = CancelPayload::new("run".into(), "runtime");
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({"taskId":"run", "deviceId":"runtime"})
        );
    }

    #[test]
    fn cancellation_deduplicates_before_lookup_by_owner_transport_and_task() {
        let mut seen = CancellationTargets::default();
        assert_eq!(
            seen.insert(1, "route", "runtime", "task", None),
            Some("route")
        );
        assert_eq!(seen.insert(1, "route", "other", "task", None), None);
        assert_eq!(seen.insert(1, "", "route", "task", None), None);
        assert_eq!(seen.insert(1, "", "runtime", "task", None), Some("runtime"));
        assert_eq!(
            seen.insert(2, "route", "runtime", "task", None),
            Some("route")
        );
        assert_eq!(
            seen.insert(1, "route", "runtime", "other", None),
            Some("route")
        );
        assert_eq!(seen.insert(0, "route", "runtime", "task", None), None);
        assert_eq!(seen.insert(1, "", "", "task", None), None);
        assert_eq!(seen.insert(1, "route", "runtime", "", None), None);
    }
}

#[cfg(test)]
mod publish_tests {
    use super::*;
    use wegent_execution_emission::test_support::RecordingRedis;

    #[tokio::test]
    async fn writer_is_shared_within_a_nonempty_scan_only() {
        publish_scan(None::<&RecordingRedis>, BTreeSet::new())
            .await
            .unwrap();

        let redis = RecordingRedis::default();
        let devices = BTreeSet::from([(5, "desktop".to_owned()), (2, "agent".to_owned())]);
        publish_scan(Some(&redis), devices.clone()).await.unwrap();
        publish_scan(Some(&redis), devices).await.unwrap();

        let state = redis.state.lock().unwrap();
        assert_eq!(state.published.len(), 4);
        for batch in state.published.as_chunks::<2>().0 {
            let writer = batch[0]["host_id"].as_str().unwrap();
            assert_eq!(writer.len(), 32);
            assert!(writer.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert_eq!(batch[1]["host_id"], writer);
            assert_eq!(batch[0]["room"], "execution-target:2:agent");
            assert_eq!(batch[1]["room"], "execution-target:5:desktop");
            for message in batch {
                assert_eq!(message["namespace"], "/local-executor");
                assert_eq!(message["event"], "runtime.tasks.available");
                assert_eq!(message["data"], json!([{}]));
            }
        }
        assert_ne!(state.published[0]["host_id"], state.published[2]["host_id"]);
    }
}
