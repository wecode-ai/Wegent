// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_automation::{next_run_after_checked, scheduled_dispatch_allowed, AutomationSchedule};

pub(super) fn next_schedule(
    rule: &Value,
    after: chrono::DateTime<Utc>,
) -> Result<chrono::DateTime<Utc>, TaskRuntimeError> {
    next_run_after_checked(
        &AutomationSchedule::Cron {
            expression: text(rule, "cronExpression").into(),
            workday_only: rule["enabled"] != false
                && rule["workdayOnly"].as_bool().unwrap_or(false),
        },
        text(rule, "timezone"),
        after,
    )
    .map_err(TaskRuntimeError::Invalid)?
    .ok_or_else(|| TaskRuntimeError::Invalid("invalid automation schedule or timezone".into()))
}

pub(super) fn rule_dispatch_allowed(
    rule: &Value,
    at: chrono::DateTime<Utc>,
) -> Result<bool, TaskRuntimeError> {
    scheduled_dispatch_allowed(
        &AutomationSchedule::Cron {
            expression: String::new(),
            workday_only: rule["workdayOnly"] == true,
        },
        at,
    )
    .map_err(TaskRuntimeError::Invalid)
}

fn execution_workday_allowed(
    connection: &Connection,
    execution: &LocalExecution,
    at: chrono::DateTime<Utc>,
) -> Result<bool, TaskRuntimeError> {
    let Some(run_id) = execution
        .execution_payload
        .as_ref()
        .and_then(|payload| payload["automation_run_id"].as_str())
    else {
        return Ok(true);
    };
    let Some(run) = get_item_from(connection, run_id, "automation_run")? else {
        return Ok(true);
    };
    if run.metadata["trigger"] == "scheduled" {
        return rule_dispatch_allowed(&run.metadata, at);
    }
    Ok(true)
}

pub(in crate::task_runtime) enum WorkdayBlock {
    Holiday { id: i64, weight: i64 },
    CalendarUnavailable { id: i64, error: String },
}

impl WorkdayBlock {
    pub(in crate::task_runtime) fn apply(
        self,
        connection: &rusqlite::Transaction<'_>,
    ) -> Result<(), TaskRuntimeError> {
        match self {
            Self::Holiday { id, weight } => {
                let timestamp = now();
                let reason = "scheduled execution skipped on a China non-workday";
                let changed = connection.execute(
                    "UPDATE loop_item_executions
                     SET status='cancelled', observed_state='cancelled', sync_state='in_sync',
                         observed_at=?1, termination_reason='cancelled_before_start',
                         error_message=?4, execution_note=?4, lease_expires_at=NULL,
                         completed_at=?1, updated_at=?1, priority_weight=?3, version=version+1
                     WHERE id=?2 AND status IN ('queued','claimed') AND start_requested_at IS NULL",
                    params![timestamp, id, weight, reason],
                )?;
                if changed == 1 {
                    update_agent_comment(connection, id, "cancelled", reason, &timestamp)?;
                }
            }
            Self::CalendarUnavailable { id, error } => {
                // Preserve pending work until an offline calendar update covers this date.
                connection.execute(
                    "UPDATE loop_item_executions
                     SET status='queued', error_message=?1, updated_at=?2, version=version+1
                     WHERE id=?3 AND status IN ('queued','claimed') AND start_requested_at IS NULL",
                    params![error, now(), id],
                )?;
            }
        }
        Ok(())
    }
}

pub(in crate::task_runtime) fn workday_block(
    connection: &Connection,
    execution: &LocalExecution,
    at: chrono::DateTime<Utc>,
) -> Result<Option<WorkdayBlock>, TaskRuntimeError> {
    let id = execution.id;
    match execution_workday_allowed(connection, execution, at) {
        Ok(true) => Ok(None),
        Ok(false) => Ok(Some(WorkdayBlock::Holiday {
            id,
            weight: execution.priority_weight,
        })),
        Err(TaskRuntimeError::Invalid(error)) => {
            Ok(Some(WorkdayBlock::CalendarUnavailable { id, error }))
        }
        Err(error) => Err(error),
    }
}

pub(in crate::task_runtime) fn enforce_execution_workday(
    connection: &rusqlite::Transaction<'_>,
    execution: &LocalExecution,
    at: chrono::DateTime<Utc>,
) -> Result<bool, TaskRuntimeError> {
    let Some(block) = workday_block(connection, execution, at)? else {
        return Ok(true);
    };
    block.apply(connection)?;
    Ok(false)
}
