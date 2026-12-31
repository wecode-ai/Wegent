// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bound execution lookups shared by streaming and terminal observations.

use super::{
    ChatProjectionDevices, ExecutionRow, execution_conversation_task_id,
    streaming_candidate_statement,
};
use crate::execution_aggregate::CAPACITY_STATUSES;
use crate::sql_support::StatementArg;
use brz_mysql::{MysqlResult, MysqlTransaction};

/// Fields decoded by `ExecutionRow` for runtime event projection.
const RUNTIME_EXECUTION_COLUMNS: &str = "loop_item_executions.id AS loop_item_executions_id, \
    loop_item_executions.loop_item_id AS loop_item_executions_loop_item_id, \
    loop_item_executions.cloud_project_id AS loop_item_executions_cloud_project_id, \
    loop_item_executions.executor_owner_user_id AS loop_item_executions_executor_owner_user_id, \
    loop_item_executions.agent_id AS loop_item_executions_agent_id, \
    loop_item_executions.team_id AS loop_item_executions_team_id, \
    loop_item_executions.automation_run_id AS loop_item_executions_automation_run_id, \
    loop_item_executions.execution_environment AS loop_item_executions_execution_environment, \
    loop_item_executions.execution_device_id AS loop_item_executions_execution_device_id, \
    loop_item_executions.assigner_user_id AS loop_item_executions_assigner_user_id, \
    loop_item_executions.status AS loop_item_executions_status, \
    loop_item_executions.priority_weight AS loop_item_executions_priority_weight, \
    loop_item_executions.started_at AS loop_item_executions_started_at, \
    loop_item_executions.attempt_no AS loop_item_executions_attempt_no, \
    loop_item_executions.execution_scope AS loop_item_executions_execution_scope, \
    loop_item_executions.observed_state AS loop_item_executions_observed_state, \
    loop_item_executions.start_requested_at AS loop_item_executions_start_requested_at, \
    loop_item_executions.last_event_seq AS loop_item_executions_last_event_seq, \
    loop_item_executions.termination_reason AS loop_item_executions_termination_reason, \
    loop_item_executions.retry_attempt AS loop_item_executions_retry_attempt, \
    loop_item_executions.max_retries AS loop_item_executions_max_retries, \
    loop_item_executions.execution_note AS loop_item_executions_execution_note, \
    loop_item_executions.approval_status AS loop_item_executions_approval_status, \
    loop_item_executions.approved_by_user_id AS loop_item_executions_approved_by_user_id, \
    loop_item_executions.approved_at AS loop_item_executions_approved_at, \
    loop_item_executions.runtime_instance_id AS loop_item_executions_runtime_instance_id, \
    loop_item_executions.runtime_device_id AS loop_item_executions_runtime_device_id, \
    loop_item_executions.runtime_task_id AS loop_item_executions_runtime_task_id, \
    loop_item_executions.execution_payload AS loop_item_executions_execution_payload, \
    loop_item_executions.version AS loop_item_executions_version";

/// Continuing a conversation reuses the task id but receives a new execution
/// turn. Native turn ids are opaque. A queue turn, wherever it appears in
/// the event, must identify the same task and execution as the locked attempt.
pub(super) fn matches_claim_turn(
    row: &ExecutionRow,
    identity: &super::RuntimeIdentity<'_>,
) -> bool {
    let data = super::event_data(identity.payload);
    let request = data
        .and_then(|d| d.get("requestTurnId"))
        .and_then(|id| id.as_str());
    let native = data
        .and_then(|d| d.get("turnId"))
        .and_then(|id| id.as_str());
    [
        request,
        native,
        super::activity::runtime_turn_id(identity.payload),
    ]
    .into_iter()
    .flatten()
    .all(|turn| {
        let Some((task, id)) = turn.rsplit_once("-execution-") else {
            return true;
        };
        let Ok(id) = id.parse::<i64>() else {
            return true;
        };
        id == row.id
            && (Some(task) == row.runtime_task_id.as_deref() || task == identity.runtime_task_id)
    })
}

/// Device/task identities are bound; only placeholder counts are structural.
pub fn execution_statement(
    device_count: usize,
    task_count: usize,
    owner: bool,
    limit: bool,
) -> String {
    let device_placeholders = vec!["?"; device_count].join(", ");
    let task_placeholders = vec!["?"; task_count].join(", ");
    let owner = if owner {
        " AND loop_item_executions.executor_owner_user_id = ?"
    } else {
        ""
    };
    let limit = if limit { " \n LIMIT 1" } else { "" };
    format!(
        "SELECT {RUNTIME_EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
         WHERE loop_item_executions.runtime_device_id IN ({device_placeholders}) \
         AND loop_item_executions.runtime_task_id IN ({task_placeholders}) \
         AND loop_item_executions.status IN ({CAPACITY_STATUSES}){owner} \
         ORDER BY loop_item_executions.id DESC{limit}"
    )
}

pub fn execution_args(
    device_ids: &[String],
    task_ids: &[String],
    owner: Option<i64>,
) -> Vec<StatementArg> {
    let mut args = device_ids
        .iter()
        .cloned()
        .map(StatementArg::Str)
        .collect::<Vec<_>>();
    args.extend(task_ids.iter().cloned().map(StatementArg::Str));
    if let Some(owner) = owner {
        args.push(StatementArg::Int(owner));
    }
    args
}

pub fn runtime_task_ids(task_id: &str, include_initial_manager: bool) -> Vec<String> {
    let mut task_ids = vec![task_id.to_owned()];
    if include_initial_manager && let Some(base) = task_id.strip_suffix("-manager-initial") {
        task_ids.push(base.to_owned());
    }
    task_ids
}

// An acknowledgement, revocation or public reply can win between lookup and lock.
// Accept the same attempt's terminal observation against the locked row.
// A revoked row can only settle as cancelled, irrespective of Runtime success.
pub(super) fn can_finish_lookup(before: &ExecutionRow, locked: &ExecutionRow) -> bool {
    if locked.last_event_seq != before.last_event_seq {
        return false;
    }
    if locked.version == before.version {
        return locked.status == before.status;
    }
    let Some((old, new)) = before.version.zip(locked.version) else {
        return false;
    };
    if !same_attempt(before, locked) {
        return false;
    }
    let accepted = before.status_or_empty() == "claimed"
        && locked.status == before.status
        && locked.observed_state.as_deref() == Some("accepted");
    if locked.execution_payload == before.execution_payload {
        let revoked =
            locked.status_or_empty() == "cancel_requested" && locked.authorization_revoked();
        return (accepted || revoked) && old.checked_add(1) == Some(new);
    }
    // The ACK may have created the member activity immediately before the reply.
    let updates = if before.observed_state == locked.observed_state {
        1
    } else if accepted && before.observed_state.as_deref() == Some("unconfirmed") {
        2
    } else {
        return false;
    };
    old.checked_add(updates) == Some(new) && recorded_member_output(before, locked)
}

fn same_attempt(before: &ExecutionRow, locked: &ExecutionRow) -> bool {
    locked.id == before.id
        && locked.executor_owner_user_id == before.executor_owner_user_id
        && locked.runtime_device_id == before.runtime_device_id
        && locked.runtime_instance_id == before.runtime_instance_id
        && locked.runtime_task_id == before.runtime_task_id
        && locked.attempt_no == before.attempt_no
        && locked.retry_attempt == before.retry_attempt
        && locked.cloud_project_id == before.cloud_project_id
        && locked.loop_item_id == before.loop_item_id
        && locked.execution_scope == before.execution_scope
        && locked.agent_id == before.agent_id
        && locked.team_id == before.team_id
        && locked.assigner_user_id == before.assigner_user_id
        && locked.automation_run_id == before.automation_run_id
        && locked.execution_device_id == before.execution_device_id
        && locked.execution_environment == before.execution_environment
}

// The first public reply advances the version to invalidate stale watchdog
// cancellations. It must not invalidate the same turn's completion. Compare
// the full intent with just that marker applied, including the dispatch scope.
fn recorded_member_output(before: &ExecutionRow, locked: &ExecutionRow) -> bool {
    if !matches!(before.status_or_empty(), "claimed" | "running") || before.status != locked.status
    {
        return false;
    }
    let mut expected = super::execution_intent(before);
    if expected["origin_context"]["dispatch_role"] != "member"
        || expected["origin_context"]["public_output_execution_id"] == before.id
    {
        return false;
    }
    expected["origin_context"]["public_output_execution_id"] = before.id.into();
    expected == super::execution_intent(locked)
}

pub fn execution_matches_runtime_task(row: &ExecutionRow, runtime_task_id: &str) -> bool {
    row.runtime_task_id.as_deref() == Some(runtime_task_id)
        || execution_conversation_task_id(row) == runtime_task_id
}

impl super::RuntimeIdentity<'_> {
    // A manager's successful planning turn leaves its dispatch active for member work.
    // Stopping that same conversation during planning ends the dispatch.
    pub(super) fn cancels_initial_manager(&self) -> bool {
        self.runtime_task_id.ends_with("-manager-initial")
            && super::terminal_status(self.event_name, self.payload) == Some("cancelled")
    }

    pub(super) fn manager_stop_execution_id(&self) -> Option<i64> {
        if !self.cancels_initial_manager() {
            return None;
        }
        [
            self.payload["data"]["requestTurnId"].as_str(),
            self.payload["data"]["turnId"].as_str(),
            super::activity::runtime_turn_id(self.payload),
        ]
        .into_iter()
        .flatten()
        .find_map(|turn| turn.rsplit_once("-execution-")?.1.parse().ok())
    }
}

/// A dispatch and its comment continuations can be cancelling together on
/// the same task. A stop receipt names one queue turn, never the newest row.
async fn manager_stop_execution(
    tx: &mut impl MysqlTransaction,
    devices: &[String],
    owner: i64,
    identity: &super::RuntimeIdentity<'_>,
    execution_id: i64,
) -> MysqlResult<Option<ExecutionRow>> {
    if devices.is_empty() || execution_id <= 0 {
        return Ok(None);
    }
    let markers = vec!["?"; devices.len()].join(", ");
    let mut args = execution_args(devices, &[], Some(owner));
    args.push(StatementArg::Int(execution_id));
    let row: Option<ExecutionRow> = tx
        .fetch_optional(
            format!(
                "SELECT {RUNTIME_EXECUTION_COLUMNS} FROM loop_item_executions
            WHERE runtime_device_id IN ({markers}) AND executor_owner_user_id=? AND id=?
              AND status IN ({CAPACITY_STATUSES})"
            ),
            args,
        )
        .await?;
    Ok(row.filter(|row| {
        row.runtime_device_id
            .as_ref()
            .is_some_and(|id| devices.contains(id))
            && row
                .runtime_task_id
                .as_ref()
                .is_some_and(|id| !id.is_empty())
            && execution_matches_runtime_task(row, &identity.runtime_task_id)
            && matches_claim_turn(row, identity)
    }))
}

/// A planning event does not update the parent aggregate. Only a direct
/// binding or a stop on its parent needs full identity and intent validation.
pub(super) async fn event_execution(
    tx: &mut impl MysqlTransaction,
    devices: &[String],
    owner: i64,
    identity: &super::RuntimeIdentity<'_>,
    manager_stop: Option<i64>,
) -> MysqlResult<Option<ExecutionRow>> {
    if let Some(id) = manager_stop {
        return manager_stop_execution(tx, devices, owner, identity, id).await;
    }
    let task = identity.runtime_task_id.as_str();
    if let Some(base) = task.strip_suffix("-manager-initial")
        && !identity.cancels_initial_manager()
    {
        let markers = vec!["?"; devices.len()].join(", ");
        let mut args = devices
            .iter()
            .cloned()
            .map(StatementArg::Str)
            .collect::<Vec<_>>();
        args.extend([
            StatementArg::Int(owner),
            StatementArg::Str(task.to_owned()),
            StatementArg::Str(base.to_owned()),
        ]);
        let candidate: Option<i64> = tx
            .fetch_optional(
                format!(
                    "SELECT id FROM loop_item_executions
                     WHERE runtime_device_id IN ({markers}) AND executor_owner_user_id=?
                     AND ((runtime_task_id=? AND status IN ({CAPACITY_STATUSES}))
                          OR (runtime_task_id=? AND status='cancel_requested')) LIMIT 1"
                ),
                args,
            )
            .await?;
        if candidate.is_none() {
            return Ok(None);
        }
    }
    execution_for_runtime(
        tx,
        devices,
        task,
        Some(owner),
        task.ends_with("-manager-initial"),
    )
    .await
}

pub async fn execution_for_runtime<T: MysqlTransaction>(
    transaction: &mut T,
    device_ids: &[String],
    task_id: &str,
    owner: Option<i64>,
    include_initial_manager: bool,
) -> MysqlResult<Option<ExecutionRow>> {
    let task_ids = runtime_task_ids(task_id, include_initial_manager);
    let statement = execution_statement(
        device_ids.len(),
        task_ids.len(),
        owner.is_some(),
        !include_initial_manager,
    );
    let args = execution_args(device_ids, &task_ids, owner);
    if !include_initial_manager {
        return transaction.fetch_optional(statement, args).await;
    }
    let rows: Vec<ExecutionRow> = transaction.fetch_all(statement, args).await?;
    Ok(rows
        .into_iter()
        .find(|row| execution_matches_runtime_task(row, task_id)))
}

// Check the unfiltered SQL result: a collation-only match can be rejected later.
// Creation and completion may settle a reply or restore an activity before recovery.
pub(super) fn can_reuse_miss(
    identity: &super::RuntimeIdentity<'_>,
    first: Option<&ExecutionRow>,
) -> bool {
    first.is_none()
        && !super::non_binding_runtime_event(identity.event_name)
        && !identity.runtime_task_id.ends_with("-manager-initial")
        && !matches!(
            identity.event_name,
            "response.created" | "response.completed"
        )
        && identity.transaction_options().isolation_level.is_none()
}

impl ChatProjectionDevices<'_> {
    pub(super) async fn streaming_candidate(
        &self,
        tx: &mut impl MysqlTransaction,
        task: &str,
        missed_ids: Option<&[String]>,
    ) -> MysqlResult<(Option<i64>, bool)> {
        let args = self
            .chat_ids
            .iter()
            .cloned()
            .chain(std::iter::once(task.to_owned()))
            .map(StatementArg::Str)
            .collect::<Vec<_>>();
        let sql = streaming_candidate_statement(self.chat_ids.len());
        // Only record routes have already revalidated ownership and all aliases.
        if missed_ids.is_none() || self.owner_ids.as_deref() != missed_ids {
            return Ok((tx.fetch_optional(sql, args).await?, false));
        }
        // project() starts a root transaction. With no per-transaction override
        // it inherits this session's isolation. The scalar subquery returns the
        // isolation even on a miss, without an extra database round trip.
        let candidate: Option<(Option<i64>, String)> = tx
            .fetch_optional(
                format!("SELECT ({sql}) AS candidate_id, @@session.transaction_isolation AS session_isolation"),
                args,
            )
            .await?;
        Ok(match candidate {
            Some((id, isolation)) => (id, isolation == "REPEATABLE-READ"),
            None => (None, false),
        })
    }
}
