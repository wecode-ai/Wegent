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

use std::collections::HashMap;

use brz_mysql::{FromMysqlRow, MysqlError, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};

use crate::background_jobs::project::{
    authority, routing, runner_failover, runner_recovery, store,
};
use crate::background_jobs::robot::{authority as robot_authority, model};
use crate::device_identity::{
    DeviceKindRow, owned_device_identity_ids, resolve_owned_device_alias_on,
};
use crate::sql_support::StatementArg;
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

/// One queued execution row, limited to the fields used for selection and delivery.
#[derive(FromMysqlRow)]
pub(crate) struct QueueExecutionRow {
    pub id: i64,
    pub loop_item_id: String,
    pub cloud_project_id: String,
    pub executor_owner_user_id: i64,
    pub assigner_user_id: i64,
    pub agent_id: String,
    pub team_id: i64,
    pub automation_run_id: String,
    pub execution_environment: String,
    pub execution_device_id: String,
    pub runtime_device_id: String,
    pub runtime_task_id: String,
    pub status: String,
    pub observed_state: Option<String>,
    pub approval_status: String,
    pub execution_payload: String,
    pub error_message: String,
    pub execution_note: String,
    pub version: i64,
    pub start_requested_at: Option<NaiveDateTime>,
    pub completed_at: Option<NaiveDateTime>,
    pub execution_scope: String,
}

impl QueueExecutionRow {
    /// The durable facts the claimability checks read. Queue status is only
    /// `queued`, so `start_requested_at`/`completed_at` keep the row's values.
    pub(crate) fn execution(&self) -> model::Execution {
        model::Execution {
            id: self.id,
            loop_item_id: self.loop_item_id.clone(),
            cloud_project_id: self.cloud_project_id.clone(),
            executor_owner_user_id: self.executor_owner_user_id,
            assigner_user_id: self.assigner_user_id,
            agent_id: self.agent_id.clone(),
            team_id: self.team_id,
            automation_run_id: self.automation_run_id.clone(),
            execution_environment: self.execution_environment.clone(),
            execution_device_id: self.execution_device_id.clone(),
            runtime_device_id: self.runtime_device_id.clone(),
            runtime_task_id: self.runtime_task_id.clone(),
            status: self.status.clone(),
            observed_state: self.observed_state.clone(),
            approval_status: self.approval_status.clone(),
            execution_payload: self.execution_payload.clone(),
            error_message: self.error_message.clone(),
            execution_note: self.execution_note.clone(),
            version: self.version,
            start_requested_at: self.start_requested_at,
            completed_at: self.completed_at,
        }
    }
}

pub(super) struct ClaimPreparation {
    pub(super) runtime_task_id: String,
    pub(super) runtime_turn_id: String,
    pub(super) intent: Value,
    runner: Option<i64>,
}

impl ClaimPreparation {
    pub(super) fn profile_template(task_id: String, execution_id: i64) -> Self {
        Self {
            runtime_turn_id: format!("{task_id}-execution-{execution_id}"),
            runtime_task_id: task_id,
            intent: Value::Null,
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
    app: &AppState,
    row: &QueueExecutionRow,
    runner: &DeviceKindRow,
    runtime_device_id: &str,
) -> anyhow::Result<Option<ClaimPreparation>> {
    let execution = row.execution();
    let mut intent = execution.intent();
    if execution.routed() {
        let route = execution.selection();
        let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
            &mut &app.mysql,
            &execution.cloud_project_id,
            &execution.agent_id,
            &route["runner_routing"],
        )
        .await?
        else {
            return Ok(None);
        };
        let selected = match routing::runner_model_selection(
            app,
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
        bind_model(&mut intent, route, selected, runner.id, runtime_device_id);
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
        runner,
    }
}

/// Resolve a group device only through the root agent's live project grant.
/// A revoked offer must not fall back to a personal device with the same alias.
pub(super) async fn resolve_claim_runner_on(
    query: &mut impl wegent_backend_persistence::mysql_query::MysqlQuery,
    execution: &model::Execution,
    owner: i64,
    alias: &str,
) -> MysqlResult<Option<DeviceKindRow>> {
    let selection = execution.selection();
    let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
        query,
        &execution.cloud_project_id,
        &execution.agent_id,
        &selection["runner_routing"],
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
    app: &AppState,
    command: &super::device_pull::PullCommand<'_>,
    candidate: &QueueExecutionRow,
    prepared: &ClaimPreparation,
    canonical_device: &str,
) -> MysqlResult<bool> {
    let reserved = app.mysql.with_transaction(async |tx| {
        crate::device_records::lock_device_owner(tx, command.owner_user_id).await?;
        let Some(issue) = store::locked(tx, "task", &candidate.loop_item_id).await? else {
            return Ok(false);
        };
        let row: Option<QueueExecutionRow> = tx.fetch_optional(
            format!("SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),
            (candidate.id,),
        ).await?;
        let Some(row) = row.filter(|row| row.version == candidate.version && row.status == "queued") else {
            return Ok(false);
        };
        let execution = row.execution();
        if execution.assignment_pending() {
            return Ok(false);
        }
        let mut query = &mut *tx;
        let runner = resolve_claim_runner_on(
            &mut query, &execution, command.owner_user_id, command.execution_target_id,
        ).await?;
        let Some(runner) = runner.filter(|runner| Some(runner.id) == prepared.runner) else {
            return Ok(false);
        };
        if runner.json["spec"]["runtimeInstanceId"].as_str() != Some(command.runtime_instance_id) {
            return Ok(false);
        }
        if !robot_authority::authorized_for_claim_on(
            app,
            &mut query,
            &execution,
            Some(&issue),
            None,
            robot_authority::ClaimingDevice { owner_id: command.owner_user_id, record: &runner },
        ).await.map_err(claim_error)? {
            return Ok(false);
        }
        if !runner_recovery::session_matches_on(&mut query, &execution, runner.id).await.map_err(claim_error)? {
            return Ok(false);
        }
        let runner_id = runner.id.to_string();
        let binding = match routing::issue_binding_on(&mut query, &issue).await {
            Ok(binding) => binding,
            Err(error) if robot_authority::infrastructure(&error) => return Err(claim_error(error)),
            Err(_) => return Ok(false),
        };
        if let Some(bound) = binding.as_ref()
            && bound != &runner_id
            && !runner_recovery::original_session(&execution)
            && !runner_recovery::permits_on(&mut query, &execution, bound).await.map_err(claim_error)?
            && !runner_failover::permits_on(app, &mut query, &execution, bound).await.map_err(claim_error)?
        {
            return Ok(false);
        }
        if execution.routed() {
            for (agent, snapshot) in model::runner_routes(&row.agent_id, &execution.selection()) {
                if !routing::runner_matches_snapshot_on(
                    &mut query, &row.cloud_project_id, agent, snapshot,
                    execution.assigner_user_id, execution.automatic(), (command.owner_user_id, &runner),
                ).await.map_err(claim_error)? {
                    return Ok(false);
                }
            }
        }
        // Recheck the persisted occurrence after authorization under the claim lock.
        if !matches!(
            super::device_pull::workday::check_on(
                &mut query,
                &execution,
                chrono::Utc::now().naive_utc(),
            ).await?,
            Ok(true)
        ) {
            return Ok(false);
        }
        if !row.execution_scope.is_empty() {
            let occupied: Option<(i64,)> = tx.fetch_optional(
                format!("SELECT id FROM loop_item_executions WHERE execution_scope=? AND status IN ({CAPACITY_STATUSES}) LIMIT 1 FOR UPDATE"),
                (row.execution_scope.as_str(),),
            ).await?;
            if occupied.is_some() {
                return Ok(false);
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
             prepared.runtime_task_id.as_str(), prepared.intent.to_string(),
             row.id, row.version),
        ).await?;
        if updated.rows_affected != 1 {
            return Ok(false);
        }
        if !runner_recovery::original_session(&execution)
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
        Ok(true)
    }).await?;
    if reserved {
        app.invalidate_unbound_projection(&prepared.runtime_task_id)
            .await;
    }
    Ok(reserved)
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
    row: &QueueExecutionRow,
    prepared: &ClaimPreparation,
    canonical_device: &str,
) -> MysqlResult<()> {
    let task_id = prepared.binding_task_id();
    let existing: Option<(String, String)> = tx.fetch_optional(
        format!("SELECT id, loop_item_id FROM loop_items WHERE resource_type='execution'
                 AND task_user_id=? AND device_id=? AND task_id=? AND {}
                 AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
                 ORDER BY id DESC LIMIT 1 FOR UPDATE", store::LIVE),
        (command.owner_user_id, command.runtime_device_id, task_id.as_str()),
    ).await?;
    let metadata = binding_metadata(
        &prepared.intent,
        if row.execution_device_id.is_empty() {
            canonical_device
        } else {
            &row.execution_device_id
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
            "task_user_id": command.owner_user_id, "device_id": command.runtime_device_id,
            "task_id": task_id, "task_title": prepared.assigned_title().unwrap_or(&issue.title),
            "linked_by_user_id": command.owner_user_id,
            "linked_at": chrono::Utc::now().naive_utc().format("%Y-%m-%d %H:%M:%S%.6f").to_string(),
            "metadata": metadata
        }),
    )
    .await?;
    Ok(())
}

pub(super) fn redelivery_preparation(row: &QueueExecutionRow) -> Option<ClaimPreparation> {
    if row.runtime_task_id.is_empty() {
        return None;
    }
    Some(ClaimPreparation {
        runtime_task_id: row.runtime_task_id.clone(),
        runtime_turn_id: format!("{}-execution-{}", row.runtime_task_id, row.id),
        intent: row.execution().intent(),
        runner: None,
    })
}

pub(super) async fn renew_redelivery(
    app: &AppState,
    command: &super::device_pull::PullCommand<'_>,
    row: &QueueExecutionRow,
) -> MysqlResult<bool> {
    app.mysql
        .with_transaction(async |tx| {
            let Some(issue) = store::locked(tx, "task", &row.loop_item_id).await? else {
                return Ok(false);
            };
            let mut query = &mut *tx;
            if !robot_authority::authorized_on(app, &mut query, &row.execution(), Some(&issue))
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

fn claim_error(error: anyhow::Error) -> MysqlError {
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
    app: &AppState,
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
    let rows: Vec<QueueExecutionRow> = app.mysql.with_transaction(async |tx| {
        tx.fetch_all(format!(
            "SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE status='queued' AND dispatch_device_id=? AND id IN ({placeholders})"
        ), args).await
    }).await?;
    let mut by_id: HashMap<_, _> = rows.into_iter().map(|row| (row.id, row)).collect();
    Ok(executions
        .into_iter()
        .filter_map(|(id, version)| by_id.remove(&id).filter(|row| row.version == version))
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

#[derive(Clone, Copy)]
pub(crate) enum CandidateSource {
    ReadyIndex,
    Queue,
}

/// Return the first claimable execution in priority/FIFO order.
pub(super) async fn select_claimable(
    app: &AppState,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: Option<&DeviceKindRow>,
    rows: Vec<QueueExecutionRow>,
    source: CandidateSource,
) -> anyhow::Result<Option<QueueExecutionRow>> {
    let Some(runner) = runner else {
        return Ok(None);
    };
    let scopes = rows
        .iter()
        .map(|row| row.execution_scope.clone())
        .filter(|scope| !scope.is_empty())
        .collect::<Vec<_>>();
    let occupied = occupied_execution_scopes(app, &scopes).await?;
    let mut project_reads = HashMap::<_, authority::ProjectReads>::new();
    for row in rows {
        if occupied.contains(&row.execution_scope) {
            continue;
        }
        let reads = project_reads
            .entry(row.cloud_project_id.clone())
            .or_default();
        if claimable_by_device(
            app,
            owner_user_id,
            execution_target_id,
            runner,
            &row,
            reads,
            source,
        )
        .await?
            && super::device_pull::workday::eligible(app, &row.execution()).await?
        {
            return Ok(Some(row));
        }
    }
    Ok(None)
}

/// `_execution_is_claimable_by_device` (`service.py:473-525`): current
/// execution authority, the project/environment device set, and then either
/// the Runner route or the Issue's device affinity.
pub(crate) async fn claimable_by_device(
    app: &AppState,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: &DeviceKindRow,
    row: &QueueExecutionRow,
    project_reads: &authority::ProjectReads,
    source: CandidateSource,
) -> anyhow::Result<bool> {
    let execution = row.execution();
    if execution.assignment_pending()
        || !matches!(execution.execution_environment.as_str(), "local" | "cloud")
    {
        return Ok(false);
    }
    if !robot_authority::authorized_for_claim_on(
        app,
        &mut &app.mysql,
        &execution,
        None,
        Some(project_reads),
        robot_authority::ClaimingDevice {
            owner_id: owner_user_id,
            record: runner,
        },
    )
    .await?
    {
        return Ok(false);
    }
    if execution.routed() {
        return eligible_runner(app, &execution, owner_user_id, runner, source).await;
    }
    matches_issue_device_affinity(app, owner_user_id, execution_target_id, runner, &execution).await
}

/// `runner_routing.eligible_runner` (`runner_routing.py:492-528`): the bound
/// Runner wins, then every route's candidate set and cloud model must accept
/// this device.
async fn eligible_runner(
    app: &AppState,
    execution: &model::Execution,
    owner_user_id: i64,
    runner: &DeviceKindRow,
    source: CandidateSource,
) -> anyhow::Result<bool> {
    if !runner_recovery::session_matches_on(&mut &app.mysql, execution, runner.id).await? {
        return Ok(false);
    }
    let selection = execution.selection();
    // The projector checked affinity. The reservation checks it again
    // under the Issue lock before changing the binding.
    if matches!(source, CandidateSource::Queue) {
        let bound = match load_issue_binding(app, &execution.loop_item_id).await {
            Ok(bound) => bound,
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Err(_) => return Ok(false),
        };
        if let Some(bound) = bound
            && bound != runner.id.to_string()
            && !runner_recovery::original_session(execution)
            && !runner_recovery::permits_on(&mut &app.mysql, execution, &bound).await?
            && !runner_failover::permits_on(app, &mut &app.mysql, execution, &bound).await?
        {
            return Ok(false);
        }
    }
    if let Some(resolved) = selection["resolved_environment_id"].as_str()
        && resolved != runner.id.to_string()
    {
        return Ok(false);
    }
    for (agent_id, route) in model::runner_routes(&execution.agent_id, &selection) {
        match routing::runner_matches_snapshot_on(
            &mut &app.mysql,
            &execution.cloud_project_id,
            agent_id,
            route,
            execution.assigner_user_id,
            execution.automatic(),
            (owner_user_id, runner),
        )
        .await
        {
            Ok(true) => {}
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Ok(false) | Err(_) => return Ok(false),
        }
        let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
            &mut &app.mysql,
            &execution.cloud_project_id,
            agent_id,
            route,
        )
        .await?
        else {
            return Ok(false);
        };
        match routing::runner_model_selection(
            app,
            execution.assigner_user_id,
            &runner.json,
            &route["model"],
            offer.model.as_ref(),
        )
        .await
        {
            Ok(Some(_)) => {}
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Ok(None) | Err(_) => return Ok(false),
        }
    }
    Ok(true)
}

/// `_matches_issue_device_affinity` (`service.py:436-470`): an Issue keeps
/// running on its bound Runner, else on the device that claimed it last.
async fn matches_issue_device_affinity(
    app: &AppState,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: &DeviceKindRow,
    execution: &model::Execution,
) -> anyhow::Result<bool> {
    if runner_recovery::original_session(execution) {
        let runner = resolve_claim_runner_on(
            &mut &app.mysql,
            execution,
            owner_user_id,
            execution_target_id,
        )
        .await?;
        let Some(runner) = runner else {
            return Ok(false);
        };
        return runner_recovery::session_matches_on(&mut &app.mysql, execution, runner.id).await;
    }
    let bound = match load_issue_binding(app, &execution.loop_item_id).await {
        Ok(bound) => bound,
        Err(error) if robot_authority::infrastructure(&error) => return Err(error),
        Err(_) => return Ok(false),
    };
    if let Some(bound) = bound {
        return Ok(runner.id.to_string() == bound);
    }
    let affinity_device_id =
        issue_runtime_device(app, &execution.loop_item_id, execution.id).await?;
    if affinity_device_id.is_empty() {
        return Ok(true);
    }
    same_runtime_device(app, owner_user_id, &affinity_device_id, execution_target_id).await
}

/// `runner_routing.issue_binding` (`runner_routing.py:211-216`): the Issue
/// row's historical Runner binding, when one exists.
async fn load_issue_binding(app: &AppState, loop_item_id: &str) -> anyhow::Result<Option<String>> {
    let Some(issue) = store::get(&app.mysql, "task", loop_item_id).await? else {
        return Ok(None);
    };
    routing::issue_binding(app, &issue).await
}

/// `_issue_runtime_device` (`service.py:414-433`): the latest device that
/// claimed this Issue, excluding the row under test.
async fn issue_runtime_device(
    app: &AppState,
    loop_item_id: &str,
    exclude_execution_id: i64,
) -> MysqlResult<String> {
    let row: Option<(String,)> = app
        .mysql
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
pub(super) async fn same_runtime_device(
    app: &AppState,
    owner_user_id: i64,
    left_device_id: &str,
    right_device_id: &str,
) -> anyhow::Result<bool> {
    let left = owned_device_identity_ids(&app.mysql, owner_user_id, left_device_id).await?;
    let right = owned_device_identity_ids(&app.mysql, owner_user_id, right_device_id).await?;
    Ok(left.iter().any(|id| right.contains(id)))
}

/// `_occupied_execution_scopes` (`service.py:348-365`): scopes whose previous
/// attempt may still own a Runtime process. An empty scope set skips the read.
pub(crate) async fn occupied_execution_scopes(
    app: &AppState,
    execution_scopes: &[String],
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
        .map(|scope| StatementArg::Str(scope.clone()))
        .collect::<Vec<_>>();
    let rows: Vec<Row> = app
        .mysql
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
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
    async fn device_queue_accepts_device_teams_and_excludes_managed_teams() -> anyhow::Result<()> {
        crate::migrations::mysql_tests::isolated(async |mysql| {
            crate::migrations::mysql_tests::seed_collaboration(mysql).await?;
            for (id, environment, team) in [(1,"local",0), (2,"wegent",42), (3,"cloud",42)] {
                mysql.execute("INSERT INTO loop_item_executions(id,loop_item_id,cloud_project_id,executor_owner_user_id,status,execution_environment,execution_device_id,team_id,execution_payload,error_message) VALUES (?,'root','1001',7,'queued',?,'',?,'{}','')",(id,environment,team)).await?;
            }
            let rows: Vec<QueueExecutionRow> = mysql.fetch_all(queue_sql("?"),(7,"device","local")).await?;
            assert_eq!(rows.iter().map(|row|row.execution().id).collect::<Vec<_>>(),vec![1,3]);
            Ok(())
        }).await
    }

    #[test]
    fn a_queued_reply_reuses_its_task_and_gets_its_own_turn() {
        let root = claim_preparation(17, json!({}), None);
        assert_eq!(root.runtime_task_id, "codex-queue-17");
        assert_eq!(root.runtime_turn_id, "codex-queue-17-execution-17");
        let reply = claim_preparation(
            18,
            json!({
                "origin_context": {"comment_continue_task_id": "codex-queue-17"}
            }),
            None,
        );
        assert_eq!(reply.runtime_task_id, root.runtime_task_id);
        assert_eq!(reply.runtime_turn_id, "codex-queue-17-execution-18");
    }

    #[test]
    fn member_binding_retains_the_delivery_source_assignment() {
        let intent = json!({"origin_context":{"dispatch_role":"member","dispatch_id":"dispatch",
            "coordination_round_id":"round","assignment_id":"assignment",
            "workflow_task_title":"Collect runtime evidence"}});
        let prepared = claim_preparation(17, intent.clone(), None);
        assert_eq!(prepared.assigned_title(), Some("Collect runtime evidence"));
        assert_eq!(
            binding_metadata(&intent, "runner"),
            json!({"workspace_device_id":"runner",
            "dispatch_id":"dispatch","dispatch_round_id":"round","assignment_id":"assignment"})
        );
    }

    #[test]
    fn group_dispatch_binds_the_initial_manager_conversation() {
        let prepared = claim_preparation(
            17,
            json!({"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}}),
            None,
        );
        assert_eq!(prepared.runtime_task_id, "codex-queue-17");
        assert_eq!(prepared.binding_task_id(), "codex-queue-17-manager-initial");
    }

    #[test]
    fn pull_payload_uses_the_stable_task_and_the_compiled_execution_identity() {
        let prepared = claim_preparation(17, json!({}), None);
        let wire = super::super::device_pull_payload::wire_request(
            json!({"taskId":"old","runtime":"codex","message":"hello",
                   "projectInstructions":"task rules","modelConfig":{"api_key":"fixture"}}),
            json!({"task_id":prepared.runtime_task_id,"subtask_id":prepared.runtime_turn_id,
                   "user_id":42}),
            &prepared,
        );
        assert_eq!(wire["taskId"], "codex-queue-17");
        assert_eq!(
            wire["executionRequest"]["subtask_id"],
            "codex-queue-17-execution-17"
        );
        assert_eq!(wire["executionRequest"]["system_prompt"], "task rules");
        assert_eq!(wire["executionRequest"]["user_id"], 42);
        assert!(wire.get("modelConfig").is_none());
    }

    #[test]
    fn claiming_rebinds_model_identity_without_persisting_provider_configuration() {
        let mut intent = json!({
            "runtime_request": {"deviceId":"old", "modelConfig":{"credential":"fixture"}, "message":"hello"}
        });
        bind_model(
            &mut intent,
            json!({"runner_routing":{"mode":"fixed"}}),
            json!({
                "model":"codex-native", "model_type":"runtime",
                "model_options":{"runnerModelProvider":"codex"}, "account_label":"account"
            }),
            42,
            "app-record-42",
        );
        assert_eq!(intent["runtime_selection"]["resolved_environment_id"], "42");
        assert_eq!(
            intent["runtime_selection"]["runner_routing"]["mode"],
            "fixed"
        );
        let request = &intent["runtime_request"];
        assert_eq!(request["deviceId"], "app-record-42");
        assert_eq!(request["modelSelection"]["modelName"], "codex-native");
        assert_eq!(request["message"], "hello");
        assert!(request.get("modelConfig").is_none());
    }
    use serde_json::json;

    fn row(id: i64, scope: &str) -> QueueExecutionRow {
        QueueExecutionRow {
            id,
            loop_item_id: "PRJ-1".into(),
            cloud_project_id: "1112169888680727447".into(),
            executor_owner_user_id: 86,
            assigner_user_id: 86,
            agent_id: "6218611767877217315".into(),
            team_id: 0,
            automation_run_id: String::new(),
            execution_environment: "local".into(),
            execution_device_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: String::new(),
            status: "queued".into(),
            approval_status: "pending".into(),
            execution_payload: String::new(),
            error_message: String::new(),
            execution_note: String::new(),
            version: 1,
            observed_state: None,
            start_requested_at: None,
            completed_at: None,
            execution_scope: scope.into(),
        }
    }

    /// `_next_claimable_candidate` keeps a row without a scope, and skips a
    /// row whose scope another attempt still occupies.
    #[test]
    fn the_first_unoccupied_scope_wins() {
        let rows = [row(1, "project_robot:A"), row(2, "project_robot:B")];
        let occupied = ["project_robot:A".to_string()];
        let candidate = rows
            .iter()
            .find(|row| row.execution_scope.is_empty() || !occupied.contains(&row.execution_scope));
        assert_eq!(candidate.map(|row| row.id), Some(2));
        let unscoped = [row(3, "")];
        let occupied: [String; 0] = [];
        assert_eq!(
            unscoped
                .iter()
                .find(|row| row.execution_scope.is_empty()
                    || !occupied.contains(&row.execution_scope))
                .map(|row| row.id),
            Some(3)
        );
    }

    /// The occupancy SQL keeps the source's capacity statuses, its non-empty
    /// scope predicate, and the requested scope set.
    #[test]
    fn occupancy_uses_the_capacity_statuses() {
        let sql = occupied_scopes_sql("?,?");
        assert!(sql.contains("status IN ('claimed', 'running', 'cancel_requested')"));
        assert!(sql.contains("execution_scope != ''"));
        assert!(sql.contains("execution_scope IN (?,?)"));
    }

    /// `uses_runner_routing` follows the request's `runner_routing` object.
    #[test]
    fn runner_routing_is_detected_from_the_selection() {
        let mut queued = row(1, "project_robot:A");
        queued.execution_payload = json!({"runner_routing": {"execution_policy": {}}}).to_string();
        assert!(queued.execution().routed());
        queued.execution_payload =
            json!({"schema_version": 2, "runtime_selection": {}}).to_string();
        assert!(!queued.execution().routed());
    }

    #[test]
    fn routed_group_requires_the_root_and_every_member_route() {
        let selection = json!({
            "runner_routing": {"model": "leader"},
            "group_runner_requirements": {
                "member-a": {"model": "a"},
                "member-b": {"model": "b"},
            },
        });
        let routes = model::runner_routes("root", &selection)
            .map(|(agent, route)| (agent, route["model"].as_str().unwrap()))
            .collect::<Vec<_>>();
        assert_eq!(
            routes,
            [("root", "leader"), ("member-a", "a"), ("member-b", "b")]
        );
    }

    /// The queue SQL keeps the source's predicates and ordering.
    #[test]
    fn the_queue_filter_uses_the_source_properties() {
        assert!(ASSIGNMENT_REQUEST_OBJECT_EXPR.contains("'$.\"assignment_request\"'"));
        assert!(ASSIGNMENT_REQUEST_OBJECT_EXPR.ends_with("= 'object', 0)"));
        assert!(USES_RUNNER_ROUTING_EXPR.contains("'$.\"runner_routing\"'"));
        assert!(USES_RUNNER_ROUTING_EXPR.ends_with("= 1"));

        let queue = queue_sql("?,?,?");
        assert!(queue.contains("execution_device_id IN (?,?,?)"));
        assert!(queue.contains("= 'object', 0) = 0"));
        assert!(!queue.contains("= 1 = 0"));
    }
}
