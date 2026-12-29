// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `runtime.tasks.pull` candidate selection
//! (`app/services/loop_item_executions/service.py::claim_next_for_device`,
//! `:1477-1538`).
//!
//! Pull reads a bounded set of execution IDs from the ready queue. A candidate
//! still needs current collaboration authority, project and workspace device
//! grants, and its Runner route or Issue affinity. The transaction rechecks
//! these facts before it reserves capacity and links the task to the Issue.

use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use std::collections::HashMap;
use wegent_project_notifications::IssueImRecipientResolver;

use brz_mysql::{FromMysqlRow, MysqlError, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};

use crate::background_jobs::project::{
    authority, routing, runner_failover, runner_recovery, store,
};
use crate::background_jobs::robot::{authority as robot_authority, model};
use crate::device_identity::{
    DeviceKindRow, owned_device_identity_ids, resolve_owned_device_alias_on,
};
use crate::sql_support::StatementArg;
#[cfg(test)]
use crate::state::AppState;

/// `assignment_pending` compiled by the source's hybrid property. The claim
/// queue applies `= 0` to exclude assignments still being prepared.
#[cfg(test)]
pub(super) const ASSIGNMENT_REQUEST_OBJECT_EXPR: &str = "coalesce(lower(json_type(JSON_EXTRACT(JSON_EXTRACT(CASE WHEN (json_valid(loop_item_executions.execution_payload) = 1) THEN loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'), '$.\"assignment_request\"'))) = 'object', 0)";

/// `uses_runner_routing` compiled by the source's hybrid property.
#[cfg(test)]
pub(super) const USES_RUNNER_ROUTING_EXPR: &str = "coalesce(lower(json_type(CASE WHEN (lower(json_type(JSON_EXTRACT(CASE WHEN (json_valid(loop_item_executions.execution_payload) = 1) THEN loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'))) = 'object') THEN JSON_EXTRACT(JSON_EXTRACT(CASE WHEN (json_valid(loop_item_executions.execution_payload) = 1) THEN loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'), '$.\"runner_routing\"') ELSE JSON_EXTRACT(CASE WHEN (json_valid(loop_item_executions.execution_payload) = 1) THEN loop_item_executions.execution_payload ELSE '{}' END, '$.\"runner_routing\"') END)) = 'object', 0) = 1";

/// `CAPACITY_STATUSES`: a scope whose previous attempt may still own a
/// Runtime process.
const CAPACITY_STATUSES: &str = "'claimed', 'running', 'cancel_requested'";

pub(crate) const QUEUE_EXECUTION_COLUMNS: &str = "id, loop_item_id, cloud_project_id, \
    executor_owner_user_id, assigner_user_id, agent_id, team_id, automation_run_id, \
    execution_environment, execution_device_id, runtime_device_id, runtime_task_id, status, observed_state, \
    approval_status, execution_payload, error_message, execution_note, version, \
    start_requested_at, completed_at, execution_scope";

/// The ready queue also needs the scope for its capacity check.
pub(crate) struct QueueExecutionRow {
    pub execution: model::Execution,
    pub execution_scope: String,
}

impl FromMysqlRow for QueueExecutionRow {
    fn from_mysql_row(row: brz_mysql::MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            execution_scope: row.get_required("execution_scope")?,
            execution: model::Execution::from_mysql_row(row)?,
        })
    }
}

pub(super) struct ClaimPreparation {
    pub(super) runtime_task_id: String,
    pub(super) runtime_turn_id: String,
    pub(super) intent: Value,
    pub(super) profile: Option<Value>,
    pub(super) runner: Option<i64>,
}

impl ClaimPreparation {
    pub(super) fn profile_template(task_id: String, execution_id: i64) -> Self {
        Self {
            runtime_turn_id: format!("{task_id}-execution-{execution_id}"),
            runtime_task_id: task_id,
            intent: Value::Null,
            profile: None,
            runner: None,
        }
    }

    fn assigned_title(&self) -> Option<&str> {
        self.intent["origin_context"]["workflow_task_title"]
            .as_str()
            .map(str::trim)
            .filter(|title| !title.is_empty())
    }

    fn binding_task_id(&self) -> String {
        if self.intent["runtime_selection"]["executor_kind"] == "collaboration_group_dispatch" {
            format!("{}-manager-initial", self.runtime_task_id)
        } else {
            self.runtime_task_id.clone()
        }
    }
}

/// Resolve model identities without persisting credentials. The claim
/// transaction must still revalidate this candidate before reserving it.
pub(super) async fn prepare_candidate(
    mut lookup: ResourceLookup<'_>,
    execution: &model::Execution,
    coordinator: Option<i64>,
    runner: &DeviceKindRow,
    command: &super::device_pull::PullCommand<'_>,
) -> anyhow::Result<Option<ClaimPreparation>> {
    let mut intent = execution.intent();
    let route = model::runtime_selection(&intent);
    if route["runner_routing"].is_object() {
        let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
            &mut lookup.mysql,
            &execution.cloud_project_id,
            &execution.agent_id,
            &route["runner_routing"],
        )
        .await?
        else {
            return Ok(None);
        };
        let selected = match routing::runner_model_selection(
            lookup,
            execution.assigner_user_id,
            &runner.json,
            &route["runner_routing"]["model"],
            offer.model.as_ref(),
        )
        .await
        {
            Ok(Some(selected)) => selected,
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Ok(None) | Err(_) => return Ok(None),
        };
        // Keep the outer document intact for legacy, non-nested selections.
        let route = if intent["runtime_selection"].is_object() {
            intent["runtime_selection"].take()
        } else {
            intent.clone()
        };
        bind_model(
            &mut intent,
            route,
            selected,
            runner.id,
            command.runtime_device_id,
        );
    }
    // The reservation CAS advances this version once. Redelivery reads the
    // persisted marker, while reclaiming even on the same runner replaces it.
    if let Some(fields) = intent.as_object_mut() {
        fields.remove("model_coordinator");
    }
    if command.device_model_auth {
        if let Some(device) = coordinator {
            intent["model_coordinator"] = json!(device);
        }
        intent["model_claim"] = json!(
            execution
                .version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("Invalid execution version"))?
        );
    } else if let Some(fields) = intent.as_object_mut() {
        fields.remove("model_claim");
    }
    Ok(Some(claim_preparation(
        execution.id,
        intent,
        Some(runner.id),
    )))
}

fn claim_preparation(execution_id: i64, intent: Value, runner: Option<i64>) -> ClaimPreparation {
    let runtime_task_id = intent["origin_context"]["comment_continue_task_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("codex-queue-{execution_id}"));
    let runtime_turn_id = format!("{runtime_task_id}-execution-{execution_id}");
    ClaimPreparation {
        runtime_task_id,
        runtime_turn_id,
        intent,
        profile: None,
        runner,
    }
}

/// Resolve a group device only through the root agent's live project grant.
/// A revoked offer must not fall back to a personal device with the same alias.
pub(super) async fn resolve_claim_runner_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    execution: &model::Execution,
    owner: i64,
    alias: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    resolve_runner_on(
        query,
        execution,
        &execution.selection()["runner_routing"],
        owner,
        alias,
    )
    .await
}

async fn resolve_runner_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    execution: &model::Execution,
    routing: &Value,
    owner: i64,
    alias: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
        query,
        &execution.cloud_project_id,
        &execution.agent_id,
        routing,
    )
    .await?
    else {
        return Ok(None);
    };
    match offer.device {
        Some(device) => device.resolve_on(query, owner, alias).await,
        None => resolve_owned_device_alias_on(query, owner, alias).await,
    }
}

/// Reserve one execution only after its Runtime payload is ready. The Issue
/// lock serializes affinity and capacity with other claims and assignment prep.
pub(super) async fn reserve(
    lookup: ResourceLookup<'_>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    command: &super::device_pull::PullCommand<'_>,
    candidate: &model::Execution,
    prepared: &ClaimPreparation,
    canonical_device: &str,
) -> MysqlResult<bool> {
    let Ok(encoded) =
        wegent_project_coordination::project_execution::dispatch::encode(&prepared.intent)
    else {
        crate::background_jobs::robot::fail_preparation(
            lookup.mysql,
            lookup.redis,
            issue_im_recipient,
            candidate,
            "Execution configuration exceeds the storage limit",
        )
        .await
        .map_err(claim_error)?;
        return Ok(false);
    };
    let blocker = lookup.mysql.with_transaction(async |tx| {
        crate::device_records::lock_device_owner(tx, command.owner_user_id).await?;
        let Some(issue) = store::locked(tx, "task", &candidate.loop_item_id).await? else {
            return Ok(Some("issue_missing"));
        };
        let row: Option<QueueExecutionRow> = tx.fetch_optional(
            format!("SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),
            (candidate.id,),
        ).await?;
        let Some(QueueExecutionRow { execution: row, execution_scope }) = row.filter(|row| row.execution.version == candidate.version && row.execution.status == "queued") else {
            return Ok(Some("stale_execution"));
        };
        let selection = row.selection();
        if selection["assignment_request"].is_object() {
            return Ok(Some("assignment_pending"));
        }
        let mut query = &mut *tx;
        let runner = resolve_runner_on(
            &mut query, &row, &selection["runner_routing"], command.owner_user_id, command.execution_target_id,
        ).await?;
        let Some(runner) = runner.filter(|runner| Some(runner.id) == prepared.runner) else {
            return Ok(Some("runner_changed"));
        };
        if runner.json["spec"]["runtimeInstanceId"].as_str() != Some(command.runtime_instance_id) {
            return Ok(Some("instance_changed"));
        }
        let Some(grant) = robot_authority::authorized_for_claim_on(
            lookup,
            query,
            &row,
            &issue,
            robot_authority::ClaimingDevice { owner_id: command.owner_user_id, record: &runner },
        ).await.map_err(claim_error)? else {
            return Ok(Some("authorization"));
        };
        if command.device_model_auth && grant.coordinator != prepared.intent["model_coordinator"].as_i64() {
            return Ok(Some("coordinator_changed"));
        }
        if !runner_recovery::session_matches_on(&mut query, &row, runner.id).await.map_err(claim_error)? {
            return Ok(Some("session"));
        }
        let runner_id = runner.id.to_string();
        let binding = match routing::issue_binding_on(&mut query, &issue).await {
            Ok(binding) => binding,
            Err(error) if robot_authority::infrastructure(&error) => return Err(claim_error(error)),
            Err(_) => return Ok(Some("binding_unavailable")),
        };
        if let Some(bound) = binding.as_ref()
            && bound != &runner_id
            && !runner_recovery::original_session(&row)
            && !runner_recovery::permits_on(&mut query, &row, bound).await.map_err(claim_error)?
            && !runner_failover::permits_on(lookup.redis, &mut query, &row, bound).await.map_err(claim_error)?
        {
            return Ok(Some("issue_binding"));
        }
        if selection["runner_routing"].is_object() {
            let automatic = row.automatic();
            for (agent, snapshot) in model::runner_routes(&row.agent_id, &selection) {
                if !routing::runner_matches_snapshot_on(
                    &mut query, &row.cloud_project_id, agent, snapshot,
                    row.assigner_user_id, automatic, (command.owner_user_id, &runner),
                ).await.map_err(claim_error)? {
                    return Ok(Some("route_mismatch"));
                }
            }
        }
        // Recheck the persisted occurrence after authorization under the claim lock.
        if !matches!(
            super::device_pull::workday::check_on(
                &mut query,
                &row,
                chrono::Utc::now().naive_utc(),
            ).await?,
            Ok(true)
        ) {
            return Ok(Some("workday"));
        }
        if !execution_scope.is_empty() {
            let occupied: Option<(i64,)> = tx.fetch_optional(
                format!("SELECT id FROM loop_item_executions WHERE execution_scope=? AND status IN ({CAPACITY_STATUSES}) LIMIT 1 FOR UPDATE"),
                (execution_scope.as_str(),),
            ).await?;
            if occupied.is_some() {
                return Ok(Some("scope_busy"));
            }
        }
        let updated = tx.execute(
            "UPDATE loop_item_executions SET status='claimed',
             execution_device_id=COALESCE(NULLIF(execution_device_id,''),?),
             execution_environment=?, executor_owner_user_id=?, runtime_device_id=?,
             runtime_instance_id=?, runtime_task_id=?, execution_payload=?,
             claimed_at=UTC_TIMESTAMP(6), heartbeat_at=UTC_TIMESTAMP(6),
             lease_expires_at=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 300 SECOND),
             version=version+1 WHERE id=? AND status='queued' AND version=?",
            (canonical_device, command.environment, command.owner_user_id,
             command.runtime_device_id, command.runtime_instance_id,
             prepared.runtime_task_id.as_str(), encoded,
             row.id, row.version),
        ).await?;
        if updated.rows_affected != 1 {
            return Ok(Some("concurrent_update"));
        }
        if let Some(profile)=&prepared.profile {
            store::save_execution_data(tx,&row.cloud_project_id,&row.loop_item_id,
                &format!("execution-profile-{}",row.id),"execution_profile",profile).await?;
        }
        if !runner_recovery::original_session(&row)
            && binding.as_ref() != Some(&runner_id)
        {
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(
                   IF(JSON_TYPE(metadata)='OBJECT',metadata,JSON_OBJECT()),
                   '$.runner_binding', JSON_OBJECT('environment_id', ?))
                 WHERE id=?",
                (runner_id, issue.id.as_str()),
            ).await?;
        }
        bind_issue_task(tx, command, &issue, &row, prepared, canonical_device).await?;
        Ok(None)
    }).await?;
    if let Some(reason) = blocker {
        tracing::info!(
            execution_id = candidate.id,
            device_id = prepared.runner,
            reason,
            "Runtime reservation skipped"
        );
    }
    Ok(blocker.is_none())
}

fn binding_metadata(intent: &Value, workspace_device_id: &str) -> Value {
    let selection = &intent["runtime_selection"];
    let mut metadata = json!({"workspace_device_id": workspace_device_id});
    if selection["model"]
        .as_str()
        .is_some_and(|model| !model.is_empty())
    {
        metadata["model_selection"] = json!({
            "modelName": selection["model"], "modelType": selection["model_type"],
            "options": selection["model_options"]
        });
    }
    let context = &intent["origin_context"];
    if context["dispatch_role"] == "member" {
        for (source, target) in [
            ("dispatch_id", "dispatch_id"),
            ("coordination_round_id", "dispatch_round_id"),
            ("assignment_id", "assignment_id"),
        ] {
            if let Some(value) = context[source].as_str().filter(|id| !id.is_empty()) {
                metadata[target] = json!(value);
            }
        }
    }
    metadata
}

async fn bind_issue_task(
    tx: &mut impl MysqlTransaction,
    command: &super::device_pull::PullCommand<'_>,
    issue: &store::Node,
    row: &model::Execution,
    prepared: &ClaimPreparation,
    canonical_device: &str,
) -> MysqlResult<()> {
    bind_runtime(
        tx,
        command.owner_user_id,
        command.runtime_device_id,
        issue,
        &row.execution_device_id,
        prepared,
        canonical_device,
    )
    .await
}

pub(crate) async fn bind_requested(
    tx: &mut impl MysqlTransaction,
    issue: &store::Node,
    row: &model::Execution,
) -> MysqlResult<()> {
    if row.runtime_device_id.is_empty() || row.runtime_task_id.is_empty() {
        return Ok(());
    }
    let prepared = claim_preparation(row.id, row.intent(), None);
    bind_runtime(
        tx,
        row.executor_owner_user_id,
        &row.runtime_device_id,
        issue,
        &row.execution_device_id,
        &prepared,
        &row.runtime_device_id,
    )
    .await
}

async fn bind_runtime(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    runtime: &str,
    issue: &store::Node,
    execution_device: &str,
    prepared: &ClaimPreparation,
    canonical_device: &str,
) -> MysqlResult<()> {
    let task_id = prepared.binding_task_id();
    let existing: Option<(String, String)> = tx.fetch_optional(
        format!("SELECT id, loop_item_id FROM loop_items WHERE resource_type='execution'
                 AND task_user_id=? AND device_id=? AND task_id=? AND {}
                 AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
                 ORDER BY id DESC LIMIT 1 FOR UPDATE", store::LIVE),
        (owner, runtime, task_id.as_str()),
    ).await?;
    let metadata = binding_metadata(
        &prepared.intent,
        if execution_device.is_empty() {
            canonical_device
        } else {
            execution_device
        },
    );
    if let Some((id, item)) = existing {
        if item != issue.id {
            return Err(MysqlError::InvalidQuery {
                reason: "Runtime task already belongs to another Issue".to_owned(),
            });
        }
        tx.execute(
            "UPDATE loop_items SET task_title=COALESCE(?, NULLIF(task_title,''), ?), metadata=JSON_MERGE_PATCH(
                    IF(JSON_TYPE(metadata)='OBJECT',metadata,JSON_OBJECT()), CAST(? AS JSON))
                    WHERE id=?",
            (prepared.assigned_title(), issue.title.as_str(), metadata.to_string(), id),
        )
        .await?;
        return Ok(());
    }
    store::insert(
        tx,
        "execution",
        json!({
            "cloud_project_id": issue.cloud_project_id, "loop_item_id": issue.id,
            "task_user_id": owner, "device_id": runtime,
            "task_id": task_id, "task_title": prepared.assigned_title().unwrap_or(&issue.title),
            "linked_by_user_id": owner,
            "linked_at": chrono::Utc::now().naive_utc().format("%Y-%m-%d %H:%M:%S%.6f").to_string(),
            "metadata": metadata
        }),
    )
    .await?;
    Ok(())
}

pub(super) fn redelivery_preparation(row: &model::Execution) -> Option<ClaimPreparation> {
    if row.runtime_task_id.is_empty() {
        return None;
    }
    Some(ClaimPreparation {
        runtime_task_id: row.runtime_task_id.clone(),
        runtime_turn_id: format!("{}-execution-{}", row.runtime_task_id, row.id),
        intent: row.intent(),
        profile: None,
        runner: None,
    })
}

pub(super) async fn renew_redelivery(
    lookup: ResourceLookup<'_>,
    command: &super::device_pull::PullCommand<'_>,
    row: &model::Execution,
) -> MysqlResult<bool> {
    lookup
        .mysql
        .with_transaction(async |tx| {
            let Some(issue) = store::locked(tx, "task", &row.loop_item_id).await? else {
                return Ok(false);
            };
            if !robot_authority::authorized_on(lookup, tx, row, &issue)
                .await
                .map_err(claim_error)?
            {
                return Ok(false);
            }
            let changed = tx
                .execute(
                    "UPDATE loop_item_executions SET heartbeat_at=UTC_TIMESTAMP(6),
               lease_expires_at=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 300 SECOND)
             WHERE id=? AND version=? AND status='claimed'
               AND executor_owner_user_id=? AND runtime_device_id=? AND runtime_instance_id=?
               AND (start_requested_at IS NULL OR start_requested_at IN
                    ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
                    (
                        row.id,
                        row.version,
                        command.owner_user_id,
                        command.runtime_device_id,
                        command.runtime_instance_id,
                    ),
                )
                .await?;
            Ok(changed.rows_affected == 1)
        })
        .await
}

pub(super) fn claim_error(error: anyhow::Error) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: error.to_string(),
    }
}

fn bind_model(
    intent: &mut Value,
    mut selection: Value,
    selected: Value,
    runner_id: i64,
    runtime_device_id: &str,
) {
    selection["model"] = selected["model"].clone();
    selection["model_type"] = selected["model_type"].clone();
    selection["model_options"] = selected["model_options"].clone();
    selection["resolved_environment_id"] = json!(runner_id.to_string());
    selection["account_label"] = selected["account_label"].clone();
    intent["runtime_selection"] = selection;
    if let Some(request) = intent["runtime_request"].as_object_mut() {
        if !request.is_empty() {
            request.insert("deviceId".into(), json!(runtime_device_id));
            request.insert("modelId".into(), selected["model"].clone());
            request.insert("modelType".into(), selected["model_type"].clone());
            request.insert("modelOptions".into(), selected["model_options"].clone());
            request.insert(
                "modelSelection".into(),
                json!({
                    "modelName": selected["model"],
                    "modelType": selected["model_type"],
                    "options": selected["model_options"],
                }),
            );
        }
        request.shift_remove("modelConfig");
        request.shift_remove("model_config");
    }
}

pub(super) async fn indexed_rows(
    mysql: &MysqlService,
    window: &crate::background_jobs::robot::ready::Window,
) -> MysqlResult<Vec<QueueExecutionRow>> {
    let executions: Vec<_> = window.executions().collect();
    if executions.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; executions.len()].join(",");
    let mut args = vec![StatementArg::Int(window.device())];
    args.extend(executions.iter().map(|(id, _)| StatementArg::Int(*id)));
    // A newly published execution may be missing on the read replica.
    let rows: Vec<QueueExecutionRow> = mysql.with_transaction(async |tx| {
        tx.fetch_all(format!(
            "SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE status='queued' AND dispatch_device_id=? AND id IN ({placeholders})"
        ), args).await
    }).await?;
    let mut by_id: HashMap<_, _> = rows
        .into_iter()
        .map(|row| (row.execution.id, row))
        .collect();
    Ok(executions
        .into_iter()
        .filter_map(|(id, version)| {
            by_id
                .remove(&id)
                .filter(|row| row.execution.version == version)
        })
        .collect())
}

/// Read prepared executions eligible for this device's queue.
#[cfg(test)]
pub(super) async fn queue_rows(
    app: &AppState,
    owner_user_id: i64,
    execution_device_ids: &[String],
    environment: &str,
) -> MysqlResult<Vec<QueueExecutionRow>> {
    let placeholders = std::iter::repeat_n("?", execution_device_ids.len())
        .collect::<Vec<_>>()
        .join(",");
    let sql = queue_sql(&placeholders);
    let mut args = Vec::with_capacity(execution_device_ids.len() + 2);
    args.push(StatementArg::Int(owner_user_id));
    args.extend(
        execution_device_ids
            .iter()
            .map(|device_id| StatementArg::Str(device_id.clone())),
    );
    args.push(StatementArg::Str(environment.to_owned()));
    app.mysql.fetch_all(sql, args).await
}

#[cfg(test)]
fn queue_sql(placeholders: &str) -> String {
    format!(
        "SELECT {QUEUE_EXECUTION_COLUMNS} \
         FROM loop_item_executions \
         WHERE (loop_item_executions.executor_owner_user_id = ? \
                OR {USES_RUNNER_ROUTING_EXPR}) \
         AND (loop_item_executions.execution_device_id IN ({placeholders}) \
              AND loop_item_executions.execution_environment = ? \
              OR loop_item_executions.execution_device_id = '') \
         AND loop_item_executions.status = 'queued' \
         AND loop_item_executions.execution_environment IN ('local','cloud') \
         AND {ASSIGNMENT_REQUEST_OBJECT_EXPR} = 0 \
         ORDER BY loop_item_executions.priority_weight DESC, \
                  loop_item_executions.queued_at ASC, loop_item_executions.id ASC"
    )
}

mod eligibility;
pub(crate) use eligibility::{Eligibility, eligibility};

#[derive(Clone, Copy)]
pub(crate) enum CandidateSource {
    ReadyIndex,
    Queue,
}

/// Return the first claimable execution in priority/FIFO order.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn select_claimable(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: Option<&DeviceKindRow>,
    rows: Vec<QueueExecutionRow>,
    source: CandidateSource,
) -> anyhow::Result<Option<(model::Execution, Option<i64>)>> {
    let Some(runner) = runner else {
        return Ok(None);
    };
    let scopes = rows
        .iter()
        .map(|row| row.execution_scope.as_str())
        .filter(|scope| !scope.is_empty())
        .collect::<Vec<_>>();
    let occupied = occupied_execution_scopes(lookup.mysql, &scopes).await?;
    let mut project_reads = HashMap::<_, authority::ProjectReads>::new();
    for QueueExecutionRow {
        execution,
        execution_scope,
    } in rows
    {
        if occupied.contains(&execution_scope) {
            tracing::debug!(
                execution_id = execution.id,
                device_id = runner.id,
                reason = "scope_busy",
                "Runtime pull skipped"
            );
            continue;
        }
        let reads = project_reads
            .entry(execution.cloud_project_id.clone())
            .or_default();
        let eligibility = eligibility(
            lookup,
            auth_config,
            owner_user_id,
            execution_target_id,
            runner,
            &execution,
            reads,
            source,
        )
        .await?;
        let reason = match eligibility {
            Eligibility::Blocked(reason) => reason,
            Eligibility::Ready { .. }
                if !super::device_pull::workday::eligible(
                    lookup.mysql,
                    lookup.redis,
                    issue_im_recipient,
                    &execution,
                )
                .await? =>
            {
                "workday"
            }
            Eligibility::Ready { coordinator } => return Ok(Some((execution, coordinator))),
        };
        tracing::debug!(
            execution_id = execution.id,
            device_id = runner.id,
            reason,
            "Runtime pull skipped"
        );
    }
    Ok(None)
}

/// `_matches_issue_device_affinity` (`service.py:436-470`): an Issue keeps
/// running on its bound Runner, else on the device that claimed it last.
async fn matches_issue_device_affinity(
    mut mysql: &MysqlService,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: &DeviceKindRow,
    execution: &model::Execution,
) -> anyhow::Result<bool> {
    if runner_recovery::original_session(execution) {
        let runner =
            resolve_claim_runner_on(&mut mysql, execution, owner_user_id, execution_target_id)
                .await?;
        let Some(runner) = runner else {
            return Ok(false);
        };
        return runner_recovery::session_matches_on(&mut mysql, execution, runner.id).await;
    }
    let bound = match load_issue_binding(mysql, &execution.loop_item_id).await {
        Ok(bound) => bound,
        Err(error) if robot_authority::infrastructure(&error) => return Err(error),
        Err(_) => return Ok(false),
    };
    if let Some(bound) = bound {
        return Ok(runner.id.to_string() == bound);
    }
    let affinity_device_id =
        issue_runtime_device(mysql, &execution.loop_item_id, execution.id).await?;
    if affinity_device_id.is_empty() {
        return Ok(true);
    }
    same_runtime_device(
        mysql,
        owner_user_id,
        &affinity_device_id,
        execution_target_id,
    )
    .await
}

/// `runner_routing.issue_binding` (`runner_routing.py:211-216`): the Issue
/// row's historical Runner binding, when one exists.
async fn load_issue_binding(
    mysql: &MysqlService,
    loop_item_id: &str,
) -> anyhow::Result<Option<String>> {
    let Some(issue) = store::get(mysql, "task", loop_item_id).await? else {
        return Ok(None);
    };
    routing::issue_binding(mysql, &issue).await
}

/// `_issue_runtime_device` (`service.py:414-433`): the latest device that
/// claimed this Issue, excluding the row under test.
async fn issue_runtime_device(
    mysql: &MysqlService,
    loop_item_id: &str,
    exclude_execution_id: i64,
) -> MysqlResult<String> {
    let row: Option<(String,)> = mysql
        .fetch_optional(
            "SELECT runtime_device_id \
                 FROM loop_item_executions \
                 WHERE loop_item_executions.loop_item_id = ? \
                 AND loop_item_executions.id != ? \
                 AND loop_item_executions.runtime_device_id != '' \
                 ORDER BY loop_item_executions.id DESC \
                 LIMIT 1",
            (loop_item_id, exclude_execution_id),
        )
        .await?;
    Ok(row.map(|(device,)| device).unwrap_or_default())
}

/// `_same_runtime_device` (`service.py:164-187`): the two Runtime identities
/// name one device when their alias sets intersect.
pub(crate) async fn same_runtime_device(
    mysql: &MysqlService,
    owner_user_id: i64,
    left_device_id: &str,
    right_device_id: &str,
) -> anyhow::Result<bool> {
    let left = owned_device_identity_ids(mysql, owner_user_id, left_device_id).await?;
    let right = owned_device_identity_ids(mysql, owner_user_id, right_device_id).await?;
    Ok(left.iter().any(|id| right.contains(id)))
}

/// `_occupied_execution_scopes` (`service.py:348-365`): scopes whose previous
/// attempt may still own a Runtime process. An empty scope set skips the read.
pub(crate) async fn occupied_execution_scopes(
    mysql: &MysqlService,
    execution_scopes: &[&str],
) -> MysqlResult<std::collections::BTreeSet<String>> {
    if execution_scopes.is_empty() {
        return Ok(std::collections::BTreeSet::new());
    }
    #[derive(FromMysqlRow)]
    struct Row {
        #[mysql(rename = "loop_item_executions_execution_scope")]
        execution_scope: String,
    }
    let placeholders = std::iter::repeat_n("?", execution_scopes.len())
        .collect::<Vec<_>>()
        .join(",");
    let args = execution_scopes
        .iter()
        .map(|scope| StatementArg::Str((*scope).to_owned()))
        .collect::<Vec<_>>();
    let rows: Vec<Row> = mysql
        .fetch_all(occupied_scopes_sql(&placeholders), args)
        .await?;
    Ok(rows.into_iter().map(|row| row.execution_scope).collect())
}

fn occupied_scopes_sql(placeholders: &str) -> String {
    format!(
        "SELECT loop_item_executions.execution_scope \
         AS loop_item_executions_execution_scope \
         FROM loop_item_executions \
         WHERE loop_item_executions.status IN ({CAPACITY_STATUSES}) \
         AND loop_item_executions.execution_scope != '' \
         AND loop_item_executions.execution_scope IN ({placeholders})"
    )
}

#[cfg(test)]
mod tests;
