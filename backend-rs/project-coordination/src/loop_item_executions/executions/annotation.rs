// SPDX-License-Identifier: Apache-2.0

//! Runner routing and eligibility for execution queue rows.
use std::collections::{HashMap, HashSet};

use brz_mysql::{Mysql, MysqlResult};
use serde_json::{Value, json};
use wegent_resource_store::kind_rows::KindRow;

use crate::loop_tasks::loop_repository::EXECUTION_COLUMNS;

use super::{ExecutionRow, ExecutionView, runner_annotation};

/// `runner_catalog.annotate_queue`: reload every queue row's execution entity
/// with `db.get(LoopItemExecution, id)`, project its persisted intent, and
/// resolve the waiting explanation of a routed `queued` row.
pub(super) async fn annotate_queue<M: Mysql>(
    mysql: &M,
    presence: &dyn crate::DevicePresence,
    redis: Option<&brz_redis::RedisService>,
    cloud_models: &dyn crate::RunnerCloudModels,
    items: &mut [ExecutionView],
    issues: &HashMap<String, runner_annotation::IssueMeta>,
    viewer: &wegent_identity::auth::UserRow,
) -> MysqlResult<()> {
    // `annotate_queue` accumulates every routed queued row's eligible
    // candidates, then resolves their online statuses in one request-wide read
    // before assigning each row's wait reason (`statuses` and the second row
    // loop in the source).
    let mut pending: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut devices: Vec<KindRow> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for item in items.iter_mut() {
        let execution: Option<ExecutionRow> = mysql
            .fetch_optional(execution_get_statement(item.id), ())
            .await?;
        let Some(execution) = execution else {
            continue;
        };
        let annotation = runner_annotation::annotate(
            mysql,
            redis,
            cloud_models,
            &QueueExecution::from_row(&execution),
            issues,
            viewer,
        )
        .await?;
        if let Some(routing) = annotation.runner_routing {
            item.runner_routing = Some(routing);
        }
        if let Some(message) = annotation.error_message {
            item.error_message = message;
        }
        if !annotation.candidates.is_empty() {
            pending.insert(
                item.id,
                annotation
                    .candidates
                    .iter()
                    .map(|device| device.id)
                    .collect(),
            );
            for device in annotation.candidates {
                if seen.insert(device.id) {
                    devices.push(device);
                }
            }
        }
    }
    if devices.is_empty() {
        return Ok(());
    }
    let statuses = runner_annotation::execution_environment_statuses(presence, &devices).await;
    for item in items.iter_mut() {
        let Some(candidate_ids) = pending.get(&item.id) else {
            continue;
        };
        let reason = if candidate_ids
            .iter()
            .all(|id| statuses.get(id).map(String::as_str) != Some("online"))
        {
            "RUNNER_OFFLINE: waiting for the authorized runner to reconnect"
        } else {
            "RUNNER_BUSY: waiting for an eligible runner to claim an available slot"
        };
        item.waiting_runtime_reason = Some(reason.to_string());
        item.execution_note = reason.to_string();
    }
    Ok(())
}

/// `db.get(LoopItemExecution, row["id"])`: the full-entity primary-key read.
pub(super) fn execution_get_statement(id: i64) -> String {
    format!(
        "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
         WHERE loop_item_executions.id = {id}"
    )
}

/// One reloaded execution's routing inputs consumed by `runner_annotation`.
/// Mirrors the `LoopItemExecution` fields and runtime intent the source reads.
pub(in super::super) struct QueueExecution {
    pub id: i64,
    pub loop_item_id: String,
    pub cloud_project_id: String,
    pub executor_owner_user_id: i64,
    pub agent_id: Option<String>,
    pub team_id: Option<i64>,
    pub assigner_user_id: i32,
    pub status: String,
    pub execution_environment: String,
    pub execution_device_id: Option<String>,
    pub runtime_device_id: Option<String>,
    pub automation_run_id: Option<String>,
    pub selection: Value,
    pub origin: Value,
    pub runtime_request: Value,
}

impl QueueExecution {
    pub(in super::super) fn from_row(row: &ExecutionRow) -> Self {
        let intent = row.intent();
        let selection = intent
            .get("runtime_selection")
            .filter(|selection| selection.is_object());
        Self {
            id: row.id,
            loop_item_id: row.loop_item_id.clone().unwrap_or_default(),
            cloud_project_id: row.cloud_project_id.clone().unwrap_or_default(),
            executor_owner_user_id: row.executor_owner_user_id.unwrap_or(0),
            agent_id: row.agent_id.clone().filter(|value| !value.is_empty()),
            team_id: row.team_id,
            assigner_user_id: i32::try_from(row.assigner_user_id.unwrap_or(0)).unwrap_or(0),
            status: row.status.clone().unwrap_or_default(),
            execution_environment: row.execution_environment.clone().unwrap_or_default(),
            execution_device_id: row
                .execution_device_id
                .clone()
                .filter(|value| !value.is_empty()),
            runtime_device_id: row
                .runtime_device_id
                .clone()
                .filter(|value| !value.is_empty()),
            automation_run_id: row
                .automation_run_id
                .clone()
                .filter(|value| !value.is_empty()),
            selection: selection.unwrap_or(&intent).clone(),
            origin: intent
                .get("origin_context")
                .cloned()
                .unwrap_or_else(|| json!({})),
            runtime_request: intent["runtime_request"].clone(),
        }
    }

    /// `automatic_execution`: an automation run id or a routed origin run id.
    pub(in super::super) fn automatic(&self) -> bool {
        self.automation_run_id.is_some() || origin_truthy(&self.origin["run_id"])
    }

    /// `assignment_pending`: an admitted assignment whose runtime selection is
    /// not yet prepared.
    pub(in super::super) fn assignment_pending(&self) -> bool {
        self.selection
            .get("assignment_request")
            .is_some_and(Value::is_object)
    }
}

/// `python_truthy` for the routing origin.
fn origin_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::Array(values) => !values.is_empty(),
        Value::Object(values) => !values.is_empty(),
    }
}
