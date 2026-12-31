// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/cloud-projects/{project_id}/executions` — the project
//! execution queue read.
//!
//! Mirrors `app.api.endpoints.loop_item_executions.list_executions`:
//! 1. `security.get_current_user` — the JWT user session principal;
//! 2. `require_cloud_project_role(db, project_id, user_id, Viewer)` — the
//!    point `project_access_query` plus the permission-source reads. No
//!    permission source is `404 "Cloud project not found"`; a role below
//!    `Viewer` is `403 "Insufficient permission"`;
//! 3. `db.get(CloudProject, str(project_id))` — the project entity whose
//!    `workspace_id` column property feeds every row; its metadata (read with
//!    the access row) selects the task provider and the default issue
//!    security;
//! 4. `loop_item_execution_service.list_queue` — the queue rows ordered by
//!    `priority_weight DESC, queued_at ASC, id ASC`, limited to the active
//!    statuses unless `status` or `include_terminal` selects otherwise;
//! 5. task display fields — the live external provider for `github`/`gitlab`
//!    projects, otherwise the visible `resource_type='task'` rows;
//! 6. `runner_catalog.annotate_queue` — every queue row's execution entity is
//!    reloaded with the full-entity `id` read and its persisted runner-routing
//!    intent is projected on routed rows. A routed `queued` row additionally
//!    resolves its candidate devices and the eligible-runner wait explanation
//!    in [`super::runner_annotation`].
use std::collections::HashMap;

use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ProjectState;
use crate::board_snapshot::repository::{
    BoardSnapshotRepository, BotConfig, ProjectRow, has_permission,
};
use crate::cloud_projects::{LOOP_ITEMS_COLUMNS, parse_project_id};
use crate::http_compat::FastApiError;
use crate::loop_item_pages::PageIssue;
use crate::loop_item_pages::projection::{LoopItemResponse, issue_response_for_caller};
use crate::loop_tasks::item_response::{isoformat, isoformat_model_unset};
use crate::loop_tasks::loop_repository::{EXECUTION_COLUMNS, visible_item_filter_sql};

use super::runner_annotation;

mod annotation;
mod selected_issue;
pub(super) use annotation::QueueExecution;
use annotation::annotate_queue;
#[cfg(test)]
use annotation::execution_get_statement;

/// `list_queue`'s default `limit`.
const QUEUE_LIMIT: usize = 200;

/// `ACTIVE_STATUSES` (`app.services.loop_item_executions.service`).
pub const ACTIVE_STATUSES: [&str; 6] = [
    "waiting_runtime",
    "pending_approval",
    "queued",
    "claimed",
    "running",
    "cancel_requested",
];

/// Query parameters of the source endpoint. FastAPI parses `project_id` as an
/// `int` and `include_terminal` as a boolean; both are validated here so a
/// malformed value renders the pydantic 422 body instead of a silent default.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ExecutionListQuery {
    loop_item_id: Option<String>,
    agent_id: Option<String>,
    assigner_user_id: Option<String>,
    status: Option<String>,
    include_terminal: Option<String>,
}

/// Validated form of [`ExecutionListQuery`]. The source keeps `agent_id` and
/// `status` falsy when empty and filters only a present `assigner_user_id`.
#[derive(Debug, Default)]
struct QueueFilters {
    loop_item_id: Option<String>,
    agent_id: Option<String>,
    assigner_user_id: Option<i64>,
    status: Option<String>,
    include_terminal: bool,
}

/// `Query(assigner_user_id: Optional[int])`. A present value that is not an
/// integer is the pydantic `int_parsing` 422.
fn parse_assigner_user_id(raw: Option<&str>) -> Result<Option<i64>, FastApiError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    value.parse::<i64>().map(Some).map_err(|_| {
        FastApiError::request_validation(json!([{
            "type": "int_parsing",
            "loc": ["query", "assigner_user_id"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": value,
        }]))
    })
}

fn parse_filters(query: &ExecutionListQuery) -> Result<QueueFilters, FastApiError> {
    let include_terminal = match query.include_terminal.as_deref() {
        None => false,
        Some(value) => crate::query_bool("include_terminal", value)?,
    };
    selected_issue::validate(query.loop_item_id.as_deref())?;
    Ok(QueueFilters {
        loop_item_id: query.loop_item_id.clone(),
        agent_id: query.agent_id.clone().filter(|value| !value.is_empty()),
        assigner_user_id: parse_assigner_user_id(query.assigner_user_id.as_deref())?,
        status: query.status.clone().filter(|value| !value.is_empty()),
        include_terminal,
    })
}

/// Render one MySQL string literal the way SQLAlchemy does (single quotes are
/// doubled). The source inlines every filter value as a literal.
fn sql_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// `loop_item_execution_service.list_queue`: the queue projection with the
/// caller's optional filters and the source's fixed ordering and limit.
fn queue_statement(project_id: i64, filters: &QueueFilters) -> String {
    let mut sql = format!(
        "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
         WHERE loop_item_executions.cloud_project_id = '{project_id}'"
    );
    if let Some(item) = &filters.loop_item_id {
        sql.push_str(&format!(
            " AND loop_item_executions.loop_item_id = {}",
            wegent_backend_persistence::sql_support::quote_sql_literal(item)
        ));
    }
    if let Some(agent_id) = filters.agent_id.as_deref() {
        sql.push_str(&format!(
            " AND loop_item_executions.agent_id = {}",
            sql_literal(agent_id)
        ));
    }
    if let Some(assigner_user_id) = filters.assigner_user_id {
        sql.push_str(&format!(
            " AND loop_item_executions.assigner_user_id = {assigner_user_id}"
        ));
    }
    if let Some(status) = filters.status.as_deref() {
        sql.push_str(&format!(
            " AND loop_item_executions.status = {}",
            sql_literal(status)
        ));
    } else if !filters.include_terminal {
        let statuses = ACTIVE_STATUSES
            .iter()
            .map(|status| sql_literal(status))
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(&format!(" AND loop_item_executions.status IN ({statuses})"));
    }
    sql.push_str(&format!(
        " ORDER BY loop_item_executions.priority_weight DESC, \
         loop_item_executions.queued_at ASC, loop_item_executions.id ASC \n LIMIT {QUEUE_LIMIT}"
    ));
    sql
}

/// One labeled `loop_item_executions` row. The statement selects the source's
/// full entity projection (`EXECUTION_COLUMNS`); only the response fields and
/// the runtime intent are decoded.
#[derive(Debug, FromMysqlRow)]
pub struct ExecutionRow {
    #[mysql(rename = "loop_item_executions_id")]
    id: i64,
    #[mysql(rename = "loop_item_executions_loop_item_id")]
    loop_item_id: Option<String>,
    #[mysql(rename = "loop_item_executions_cloud_project_id")]
    cloud_project_id: Option<String>,
    #[mysql(rename = "loop_item_executions_executor_owner_user_id")]
    executor_owner_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_agent_id")]
    agent_id: Option<String>,
    #[mysql(rename = "loop_item_executions_team_id")]
    team_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_backend_task_id")]
    backend_task_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_automation_run_id")]
    automation_run_id: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_environment")]
    execution_environment: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_device_id")]
    execution_device_id: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_instance_id")]
    runtime_instance_id: Option<String>,
    #[mysql(rename = "loop_item_executions_assigner_user_id")]
    assigner_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_status")]
    status: Option<String>,
    #[mysql(rename = "loop_item_executions_priority_weight")]
    priority_weight: Option<i32>,
    #[mysql(rename = "loop_item_executions_queued_at")]
    queued_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_started_at")]
    started_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_completed_at")]
    completed_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_lease_expires_at")]
    lease_expires_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_heartbeat_at")]
    heartbeat_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_claimed_at")]
    claimed_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_start_requested_at")]
    start_requested_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_observed_at")]
    observed_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_cancel_requested_at")]
    cancel_requested_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_attempt_no")]
    attempt_no: Option<i64>,
    #[mysql(rename = "loop_item_executions_previous_execution_id")]
    previous_execution_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_execution_scope")]
    execution_scope: Option<String>,
    #[mysql(rename = "loop_item_executions_observed_state")]
    observed_state: Option<String>,
    #[mysql(rename = "loop_item_executions_sync_state")]
    sync_state: Option<String>,
    #[mysql(rename = "loop_item_executions_last_event_seq")]
    last_event_seq: Option<i64>,
    #[mysql(rename = "loop_item_executions_termination_reason")]
    termination_reason: Option<String>,
    #[mysql(rename = "loop_item_executions_retry_attempt")]
    retry_attempt: Option<i64>,
    #[mysql(rename = "loop_item_executions_error_message")]
    error_message: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_note")]
    execution_note: Option<String>,
    #[mysql(rename = "loop_item_executions_approval_status")]
    approval_status: Option<String>,
    #[mysql(rename = "loop_item_executions_approved_by_user_id")]
    approved_by_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_rejected_reason")]
    rejected_reason: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_device_id")]
    runtime_device_id: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_task_id")]
    runtime_task_id: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_payload")]
    execution_payload: Option<String>,
    #[mysql(rename = "loop_item_executions_version")]
    version: Option<i32>,
    #[mysql(rename = "loop_item_executions_created_at")]
    created_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_updated_at")]
    updated_at: Option<NaiveDateTime>,
}

impl From<ExecutionRow> for crate::project_execution::Execution {
    fn from(row: ExecutionRow) -> Self {
        Self {
            id: row.id,
            loop_item_id: row.loop_item_id.unwrap_or_default(),
            cloud_project_id: row.cloud_project_id.unwrap_or_default(),
            executor_owner_user_id: row.executor_owner_user_id.unwrap_or_default(),
            assigner_user_id: row.assigner_user_id.unwrap_or_default(),
            agent_id: row.agent_id.unwrap_or_default(),
            team_id: row.team_id.unwrap_or_default(),
            automation_run_id: row.automation_run_id.unwrap_or_default(),
            execution_environment: row.execution_environment.unwrap_or_default(),
            execution_device_id: row.execution_device_id.unwrap_or_default(),
            runtime_device_id: row.runtime_device_id.unwrap_or_default(),
            runtime_task_id: row.runtime_task_id.unwrap_or_default(),
            status: row.status.unwrap_or_default(),
            observed_state: row.observed_state,
            approval_status: row.approval_status.unwrap_or_default(),
            execution_payload: row.execution_payload.unwrap_or_default(),
            error_message: row.error_message.unwrap_or_default(),
            execution_note: row.execution_note.unwrap_or_default(),
            version: i64::from(row.version.unwrap_or_default()),
            start_requested_at: row.start_requested_at,
            completed_at: row.completed_at,
        }
    }
}

impl ExecutionRow {
    pub(super) fn id(&self) -> i64 {
        self.id
    }

    pub fn lease_expires_at(&self) -> Option<NaiveDateTime> {
        self.lease_expires_at
    }

    pub(super) fn get_statement(id: i64) -> String {
        annotation::execution_get_statement(id)
    }

    /// The stored `execution_payload` decoded as a JSON object.
    fn intent(&self) -> Value {
        self.execution_payload
            .as_deref()
            .filter(|payload| !payload.is_empty())
            .and_then(|payload| serde_json::from_str::<Value>(payload).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}))
    }

    /// `LoopItemExecution.execution_intent` then `runtime_selection`: V1 rows
    /// stored the selection dictionary directly, so a non-object
    /// `runtime_selection` key leaves the whole intent as the selection.
    fn runtime_selection(&self) -> Value {
        let intent = self.intent();
        match intent.get("runtime_selection") {
            Some(selection) if selection.is_object() => selection.clone(),
            _ => intent,
        }
    }
}

/// `_optional_text(value)`: an empty string is absent.
fn optional_text(value: Option<&str>) -> Option<String> {
    value.filter(|value| !value.is_empty()).map(str::to_string)
}

/// `execution_display_state`: the single user-facing state derived from
/// execution truth.
fn display_state(status: &str, observed_state: Option<&str>, sync_state: Option<&str>) -> String {
    match status {
        "completed" => return "succeeded".to_string(),
        "failed" | "cancelled" => return status.to_string(),
        _ => {}
    }
    if matches!(sync_state, Some("stale" | "diverged")) {
        return "unknown".to_string();
    }
    match status {
        "pending_approval" => "waiting_approval",
        "waiting_runtime" => "waiting_runtime",
        "queued" => "queued",
        "cancel_requested" => "cancelling",
        "claimed" => "starting",
        "running" if observed_state == Some("running") => "running",
        _ => "waiting_runtime",
    }
    .to_string()
}

/// `LoopItemExecution.executor_type`: the configured transport role, otherwise
/// the persisted assignment shape.
fn executor_type(selection: &Value, agent_id: Option<&str>, team_id: Option<i64>) -> String {
    if let Some(kind) = selection.get("executor_kind").and_then(Value::as_str)
        && matches!(kind, "generic_robot" | "collaboration_group_dispatch")
    {
        return kind.to_string();
    }
    if agent_id.is_some() {
        return "project_robot".to_string();
    }
    if team_id.is_some() {
        return "wegent_team".to_string();
    }
    "generic_robot".to_string()
}

/// One `LoopItemExecutionView` row (`app.schemas.project_chat`), in the
/// schema's declaration order. The source model sets
/// `alias_generator=_to_camel`, so every field serializes as its lower-camel
/// alias. `workspace_id` is a `SnowflakeId`, so a present id serializes as its
/// decimal string.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionView {
    runner_routing: Option<Value>,
    id: i64,
    workspace_id: Option<String>,
    loop_item_id: String,
    cloud_project_id: String,
    task_title: String,
    task_status: Option<String>,
    task_priority: Option<String>,
    executor_type: String,
    agent_id: Option<String>,
    team_id: Option<i64>,
    backend_task_id: Option<i64>,
    automation_run_id: String,
    executor_owner_user_id: i64,
    assigner_user_id: i64,
    execution_environment: String,
    execution_device_id: Option<String>,
    runtime_instance_id: Option<String>,
    status: String,
    display_state: String,
    observed_state: String,
    sync_state: String,
    priority_weight: i32,
    queued_at: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    lease_expires_at: Option<String>,
    heartbeat_at: Option<String>,
    claimed_at: Option<String>,
    start_requested_at: Option<String>,
    observed_at: Option<String>,
    cancel_requested_at: Option<String>,
    attempt_no: i32,
    previous_execution_id: Option<i64>,
    execution_scope: String,
    last_event_seq: i64,
    termination_reason: String,
    retry_attempt: i32,
    error_message: String,
    execution_note: String,
    approval_status: Option<String>,
    approved_by_user_id: Option<i64>,
    rejected_reason: Option<String>,
    runtime_device_id: Option<String>,
    runtime_task_id: Option<String>,
    agent_max_concurrent_executions: i32,
    runtime_profile_id: Option<String>,
    runtime_source: Option<String>,
    can_select_runtime: bool,
    waiting_runtime_reason: Option<String>,
    runtime_payload: Option<Value>,
    version: i32,
    created_at: Option<String>,
    updated_at: Option<String>,
}

impl ExecutionView {
    /// Project one queue row. `workspace_id` is the project's column property
    /// (the source re-reads the identity-mapped project row per execution).
    fn project(
        row: &ExecutionRow,
        workspace_id: Option<i64>,
        agent_limits: &HashMap<String, i32>,
        viewer_user_id: i32,
    ) -> Self {
        let selection = row.runtime_selection();
        let routed = selection
            .get("runner_routing")
            .is_some_and(Value::is_object);
        let agent_id = optional_text(row.agent_id.as_deref());
        // `optional_team_id` / `optional_backend_task_id` hide the zero
        // sentinel the table stores for "none".
        let team_id = row.team_id.filter(|value| *value != 0);
        let backend_task_id = row.backend_task_id.filter(|value| *value != 0);
        let status = row.status.clone().unwrap_or_default();
        let executor_owner_user_id = row.executor_owner_user_id.unwrap_or(0);
        let agent_max = row
            .agent_id
            .as_deref()
            .and_then(|id| agent_limits.get(id).copied())
            .unwrap_or(1);
        // `can_select_runtime` and `waiting_runtime_reason` read the status
        // before it moves into the response body.
        let can_select_runtime = executor_owner_user_id == i64::from(viewer_user_id)
            && !routed
            && matches!(status.as_str(), "waiting_runtime" | "queued");
        let waiting_runtime_reason =
            (status == "waiting_runtime").then(|| row.execution_note.clone().unwrap_or_default());
        Self {
            runner_routing: routed
                .then(|| super::runner_annotation::routing_view(selection.clone())),
            id: row.id,
            workspace_id: workspace_id
                .filter(|value| *value != 0)
                .map(|value| value.to_string()),
            loop_item_id: row.loop_item_id.clone().unwrap_or_default(),
            cloud_project_id: row.cloud_project_id.clone().unwrap_or_default(),
            task_title: String::new(),
            task_status: None,
            task_priority: None,
            executor_type: executor_type(&selection, agent_id.as_deref(), team_id),
            agent_id,
            team_id,
            backend_task_id,
            automation_run_id: row.automation_run_id.clone().unwrap_or_default(),
            executor_owner_user_id,
            assigner_user_id: row.assigner_user_id.unwrap_or(0),
            execution_environment: row.execution_environment.clone().unwrap_or_default(),
            execution_device_id: optional_text(row.execution_device_id.as_deref()),
            runtime_instance_id: optional_text(row.runtime_instance_id.as_deref()),
            display_state: display_state(
                &status,
                row.observed_state.as_deref(),
                row.sync_state.as_deref(),
            ),
            observed_state: row
                .observed_state
                .clone()
                .unwrap_or_else(|| "unconfirmed".to_string()),
            sync_state: row
                .sync_state
                .clone()
                .unwrap_or_else(|| "pending".to_string()),
            status,
            priority_weight: row.priority_weight.unwrap_or(0),
            queued_at: isoformat_model_unset(row.queued_at),
            started_at: isoformat_model_unset(row.started_at),
            completed_at: isoformat_model_unset(row.completed_at),
            lease_expires_at: isoformat_model_unset(row.lease_expires_at),
            heartbeat_at: isoformat_model_unset(row.heartbeat_at),
            claimed_at: isoformat_model_unset(row.claimed_at),
            start_requested_at: isoformat_model_unset(row.start_requested_at),
            observed_at: isoformat_model_unset(row.observed_at),
            cancel_requested_at: isoformat_model_unset(row.cancel_requested_at),
            attempt_no: row.attempt_no.unwrap_or(1) as i32,
            previous_execution_id: row.previous_execution_id.filter(|value| *value != 0),
            execution_scope: row.execution_scope.clone().unwrap_or_default(),
            last_event_seq: row.last_event_seq.unwrap_or(0),
            termination_reason: row.termination_reason.clone().unwrap_or_default(),
            retry_attempt: row.retry_attempt.unwrap_or(0) as i32,
            error_message: row.error_message.clone().unwrap_or_default(),
            execution_note: row.execution_note.clone().unwrap_or_default(),
            approval_status: optional_text(row.approval_status.as_deref()),
            approved_by_user_id: row.approved_by_user_id.filter(|value| *value != 0),
            rejected_reason: optional_text(row.rejected_reason.as_deref()),
            runtime_device_id: optional_text(row.runtime_device_id.as_deref()),
            runtime_task_id: optional_text(row.runtime_task_id.as_deref()),
            agent_max_concurrent_executions: agent_max,
            runtime_profile_id: selection
                .get("runtime_profile_id")
                .and_then(Value::as_str)
                .map(str::to_string),
            runtime_source: selection
                .get("runtime_source")
                .and_then(Value::as_str)
                .map(str::to_string),
            can_select_runtime,
            waiting_runtime_reason,
            runtime_payload: None,
            version: row.version.unwrap_or(1),
            created_at: isoformat(row.created_at),
            updated_at: isoformat(row.updated_at),
        }
    }

    fn mark_task(&mut self, title: String, status: Option<String>, priority: Option<String>) {
        self.task_title = title;
        self.task_status = status;
        self.task_priority = priority;
    }
}

/// Render one write-back with the same private-agent and Issue visibility as the queue.
pub async fn execution_response(
    mysql: &impl Mysql,
    project: i64,
    id: i64,
    user: i32,
) -> Result<Value, FastApiError> {
    let row: ExecutionRow = mysql
        .fetch_optional(ExecutionRow::get_statement(id), ())
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Execution not found"))?;
    if row.cloud_project_id.as_deref() != Some(project.to_string().as_str()) {
        return Err(FastApiError::not_found("Execution not found"));
    }
    let access = BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role(project, user)
        .await
        .map_err(internal)?;
    if access.is_none() && row.executor_owner_user_id != Some(i64::from(user)) {
        return Err(cloud_project_not_found());
    }
    let mut limits = HashMap::new();
    let mut owners = HashMap::new();
    if let Some(id) = row.agent_id.as_deref().filter(|id| !id.is_empty()) {
        let agent:Option<ChatAgentRow>=mysql.fetch_optional("SELECT id AS loop_items_id,metadata AS loop_items_metadata,created_by_user_id AS loop_items_created_by_user_id FROM loop_items WHERE id=? AND resource_type='chat_agent'",(id,)).await.map_err(internal)?;
        if let Some(agent) = agent {
            let metadata = agent.metadata.as_ref().and_then(|v| v.0.as_object());
            if metadata
                .and_then(|v| v.get("visibility"))
                .and_then(Value::as_str)
                == Some("private")
            {
                owners.insert(agent.id.clone(), agent.created_by_user_id.unwrap_or(0));
            }
            limits.insert(
                agent.id,
                BotConfig::from_metadata(metadata).max_concurrent_executions(),
            );
        }
    }
    let mut items = vec![ExecutionView::project(
        &row,
        access.as_ref().and_then(|a| a.workspace_id),
        &limits,
        user,
    )];
    redact_private_agents(&mut items, &owners, user);
    if let Some(access) = access {
        annotate_local_tasks(mysql, &mut items, &access.project, &access.role, user).await?;
    }
    serde_json::to_value(items.pop()).map_err(|_| FastApiError::internal())
}

/// `GET /api/v1/cloud-projects/{project_id}/executions`, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/executions", group = project_coordination)]
async fn list_executions(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] current_user: crate::auth::SessionUser,
    query: brz_http_server::Query<ExecutionListQuery>,
) -> Result<Value, FastApiError> {
    let project_number = parse_project_id(project_id)?;
    let filters = parse_filters(&query)?;
    executions(state, project_number, &current_user.0, &filters).await
}

/// Handler body for the execution queue read.
async fn executions(
    state: &ProjectState,
    project_number: i64,
    viewer: &wegent_identity::auth::UserRow,
    filters: &QueueFilters,
) -> Result<Value, FastApiError> {
    let user_id = viewer.id;
    let repository = BoardSnapshotRepository::new(&state.mysql);

    // `require_cloud_project_role(db, project_id, user_id, Viewer)`: the point
    // access statement and its permission-source reads. `check` runs before
    // the project entity read, and the caller's role is compared afterwards.
    let access = repository
        .require_cloud_project_role(project_number, user_id)
        .await
        .map_err(internal)?
        .ok_or_else(cloud_project_not_found)?;

    // `db.get(CloudProject, str(cloud_project_id))`: the entity read that
    // supplies the project's `workspace_id`.
    let project = repository
        .project_entity(project_number)
        .await
        .map_err(internal)?;

    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let Some(project) = project else {
        // A missing entity after a successful access check would raise
        // `AttributeError` in the source's projection.
        return Err(FastApiError::unhandled());
    };
    let workspace_id = project.workspace_id;

    let rows: Vec<ExecutionRow> = state
        .mysql
        .fetch_all(queue_statement(project_number, filters), ())
        .await
        .map_err(internal)?;

    let agent_limits = agent_limits(&state.mysql, &rows).await.map_err(internal)?;
    let mut items: Vec<ExecutionView> = rows
        .iter()
        .map(|row| ExecutionView::project(row, workspace_id, &agent_limits, user_id))
        .collect();

    // `list_queue`'s private-agent visibility scan repeats the chat-agent
    // entity read, then drops private-agent run details the viewer does not
    // own. It runs before the task display annotation.
    let private_owners = private_agent_owners(&state.mysql, &items)
        .await
        .map_err(internal)?;
    redact_private_agents(&mut items, &private_owners, user_id);

    let project_row = &access.project;
    let issues = if matches!(project_row.task_provider().as_str(), "github" | "gitlab") {
        if filters.loop_item_id.is_none() || !items.is_empty() {
            annotate_external_tasks(
                state,
                &mut items,
                project_number,
                &access.role,
                viewer,
                filters.loop_item_id.as_deref(),
            )
            .await?;
        }
        HashMap::new()
    } else {
        annotate_local_tasks(&state.mysql, &mut items, project_row, &access.role, user_id).await?
    };

    // `runner_catalog.annotate_queue`: reload each surviving queue row's
    // execution entity, project its persisted runner-routing intent, and
    // resolve the eligible-runner wait explanation of routed queued rows.
    annotate_queue(
        &state.mysql,
        state.device_presence.as_ref(),
        state.redis.as_ref(),
        state.cloud_models.as_ref(),
        &mut items,
        &issues,
        viewer,
    )
    .await
    .map_err(internal)?;

    let total = items.len();
    Ok(json!({ "items": items, "total": total }))
}

/// `404 "Cloud project not found"` from `require_cloud_project_role`.
fn cloud_project_not_found() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::NOT_FOUND,
        "Cloud project not found",
    )
}

/// The source's uncaught exception body for a dependency failure.
fn internal(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "execution queue dependency failure");
    FastApiError::unhandled()
}

/// One configured `ProjectChatAgent` entity. `_agent_limits` and the private
/// visibility scan issue the identical chat-agent SELECT, so both decode this
/// shared row.
#[derive(Debug, FromMysqlRow)]
struct ChatAgentRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_created_by_user_id")]
    created_by_user_id: Option<i64>,
}

/// The `ProjectChatAgent` entity read shared by `_agent_limits` and the private
/// visibility scan: the labeled `chat_agent` projection for the page's agent
/// ids. The query is skipped for an empty set.
async fn chat_agent_rows<M: Mysql>(
    mysql: &M,
    agent_ids: &[String],
) -> MysqlResult<Vec<ChatAgentRow>> {
    if agent_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids = agent_ids
        .iter()
        .map(|agent_id| sql_literal(agent_id))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id IN ({ids}) AND loop_items.resource_type IN ('chat_agent')"
    );
    mysql.fetch_all(sql, ()).await
}

/// `_agent_limits(db, agent_ids)`: `bot_max_concurrent_executions` for every
/// configured agent of the page.
async fn agent_limits<M: Mysql>(
    mysql: &M,
    rows: &[ExecutionRow],
) -> MysqlResult<HashMap<String, i32>> {
    let agent_ids = page_agent_ids(rows);
    let agents = chat_agent_rows(mysql, &agent_ids).await?;
    Ok(agents
        .into_iter()
        .map(|agent| {
            let metadata = agent.metadata.as_ref().and_then(|json| json.0.as_object());
            (
                agent.id,
                BotConfig::from_metadata(metadata).max_concurrent_executions(),
            )
        })
        .collect())
}

/// `private_agent_owners`: the created-by user of every private agent on the
/// page, so private run details can be redacted from non-owners.
async fn private_agent_owners<M: Mysql>(
    mysql: &M,
    items: &[ExecutionView],
) -> MysqlResult<HashMap<String, i64>> {
    let mut agent_ids = PyStrSetOrder::new();
    for item in items {
        if let Some(agent_id) = item.agent_id.as_deref().filter(|id| !id.is_empty()) {
            agent_ids.add(agent_id);
        }
    }
    let agents = chat_agent_rows(mysql, &agent_ids.order()).await?;
    Ok(agents
        .into_iter()
        .filter_map(|agent| {
            let metadata = agent.metadata.as_ref().and_then(|json| json.0.as_object());
            let visibility = metadata
                .and_then(|metadata| metadata.get("visibility"))
                .and_then(Value::as_str);
            (visibility == Some("private"))
                .then(|| (agent.id, agent.created_by_user_id.unwrap_or(0)))
        })
        .collect())
}

fn page_agent_ids(rows: &[ExecutionRow]) -> Vec<String> {
    let mut agent_ids = PyStrSetOrder::new();
    for row in rows {
        if let Some(agent_id) = row.agent_id.as_deref().filter(|id| !id.is_empty()) {
            agent_ids.add(agent_id);
        }
    }
    agent_ids.order()
}

/// The source clears every private-agent run detail when the viewer neither
/// owns the execution nor created the agent.
fn redact_private_agents(
    items: &mut [ExecutionView],
    private_owners: &HashMap<String, i64>,
    viewer_user_id: i32,
) {
    let viewer = i64::from(viewer_user_id);
    for item in items.iter_mut() {
        let Some(agent_id) = item.agent_id.as_deref() else {
            continue;
        };
        let Some(owner) = private_owners.get(agent_id).copied() else {
            continue;
        };
        if item.executor_owner_user_id == viewer || owner == viewer {
            continue;
        }
        item.backend_task_id = None;
        item.execution_device_id = None;
        item.runtime_device_id = None;
        item.runtime_task_id = None;
        item.runtime_instance_id = None;
        item.runtime_profile_id = None;
        item.runtime_source = None;
        item.waiting_runtime_reason = None;
        item.error_message.clear();
        item.execution_note.clear();
        item.termination_reason.clear();
    }
}

/// One `loop_items` task row consumed by the display annotation and by the
/// `_require_issue` / `issue_binding` identity-map lookups.
#[derive(Debug, FromMysqlRow)]
struct TaskAnnotationRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_cloud_project_id")]
    cloud_project_id: String,
    #[mysql(rename = "loop_items_name")]
    name: Option<String>,
    #[mysql(rename = "loop_items_title")]
    title: Option<String>,
    #[mysql(rename = "loop_items_status")]
    status: Option<String>,
    #[mysql(rename = "loop_items_priority")]
    priority: Option<String>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<Value>>,
}

impl TaskAnnotationRow {
    /// `item.title or item.name or ""`.
    fn display_title(&self) -> String {
        self.title
            .clone()
            .filter(|value| !value.is_empty())
            .or_else(|| self.name.clone().filter(|value| !value.is_empty()))
            .unwrap_or_default()
    }
}

/// `db.query(LoopItem).filter(LoopItem.id.in_(item_ids))` with the source's
/// visibility predicate for callers below `Maintainer`.
async fn task_annotation_rows<M: Mysql>(
    mysql: &M,
    item_ids: &[String],
    visibility: Option<&str>,
) -> MysqlResult<Vec<TaskAnnotationRow>> {
    let ids = item_ids
        .iter()
        .map(|item_id| sql_literal(item_id))
        .collect::<Vec<_>>()
        .join(", ");
    let visibility = visibility.unwrap_or_default();
    let sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id IN ({ids}){visibility} \
         AND loop_items.resource_type IN ('task')"
    );
    mysql.fetch_all(sql, ()).await
}

/// Fills the task display fields from the project's visible task rows, drops
/// executions whose task is not visible to a non-maintainer, and returns the
/// loaded issue rows as the request identity map the annotation chain reads.
async fn annotate_local_tasks<M: Mysql>(
    mysql: &M,
    items: &mut Vec<ExecutionView>,
    project: &ProjectRow,
    role: &str,
    user_id: i32,
) -> Result<HashMap<String, runner_annotation::IssueMeta>, FastApiError> {
    let item_ids: Vec<String> = items.iter().map(|item| item.loop_item_id.clone()).collect();
    if item_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let maintainer = has_permission(role, "Maintainer");
    let visibility =
        (!maintainer).then(|| visible_item_filter_sql(user_id, project.default_issue_security()));
    let rows = task_annotation_rows(mysql, &item_ids, visibility.as_deref())
        .await
        .map_err(internal)?;
    let by_id: HashMap<&str, &TaskAnnotationRow> =
        rows.iter().map(|row| (row.id.as_str(), row)).collect();
    if !maintainer {
        items.retain(|item| by_id.contains_key(item.loop_item_id.as_str()));
    }
    for item in items.iter_mut() {
        match by_id.get(item.loop_item_id.as_str()) {
            Some(row) => item.mark_task(
                row.display_title(),
                row.status.clone(),
                row.priority.clone(),
            ),
            None => item.mark_task(String::new(), None, None),
        }
    }
    Ok(rows
        .into_iter()
        .map(|row| {
            (
                row.id,
                runner_annotation::IssueMeta {
                    cloud_project_id: row.cloud_project_id,
                    metadata: row
                        .metadata
                        .map(|metadata| metadata.0)
                        .unwrap_or_else(|| json!({})),
                },
            )
        })
        .collect())
}

/// `external_loop_item_provider.list(db, project_id, user_id)`: re-run the
/// access check, list the project's provider issues, and retain the visible
/// ones. The source then reads the issue title, status, and priority.
async fn annotate_external_tasks(
    state: &ProjectState,
    items: &mut Vec<ExecutionView>,
    project_number: i64,
    role: &str,
    viewer: &wegent_identity::auth::UserRow,
    item_id: Option<&str>,
) -> Result<(), FastApiError> {
    let repository = BoardSnapshotRepository::new(&state.mysql);
    // `external_loop_item_provider.list` calls `require_cloud_project_role`
    // again before listing issues.
    let access = repository
        .require_cloud_project_role(project_number, viewer.id)
        .await
        .map_err(internal)?
        .ok_or_else(cloud_project_not_found)?;
    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }

    let project = &access.project;
    let values = if let Some(item) = item_id {
        selected_issue::get(state, project, item).await?
    } else {
        crate::board_snapshot::external_provider::list_issue_values(
            &state
                .attachment_http
                .with_context(&brz_http_server::Context::current()),
            &state.jwt_key,
            project,
        )
        .await
        .map_err(|error| {
            FastApiError::detail(
                brz_http_server::StatusCode::BAD_GATEWAY,
                format!(
                    "{}{error}",
                    crate::board_snapshot::external_provider::PROVIDER_REQUEST_FAILED_PREFIX
                ),
            )
        })?
    };

    let maintainer = has_permission(role, "Maintainer");
    let mut visible = Vec::with_capacity(values.len());
    for value in values {
        let Ok(issue) = serde_json::from_value::<PageIssue>(value) else {
            continue;
        };
        let response = issue_response_for_caller(
            &state.mysql,
            project,
            &access.role,
            viewer.id,
            &viewer.user_name,
            &issue,
        )
        .await
        .map_err(internal)?;
        if response.can_view_detail() {
            visible.push(response);
        }
    }
    let visible = if item_id.is_none() {
        LoopItemResponse::attach_badges(&state.mysql, visible)
            .await
            .map_err(internal)?
    } else {
        visible
    };
    let issues: HashMap<_, _> = visible
        .into_iter()
        .map(|response| {
            let item = response.into_loop_items();
            (item.id, (item.title, item.status, item.priority))
        })
        .collect();
    if !maintainer {
        items.retain(|item| issues.contains_key(&item.loop_item_id));
    }
    for item in items.iter_mut() {
        match issues.get(&item.loop_item_id) {
            Some((title, status, priority)) => {
                item.mark_task(title.clone(), Some(status.clone()), Some(priority.clone()))
            }
            None => item.mark_task(String::new(), None, None),
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "executions_tests.rs"]
mod tests;
