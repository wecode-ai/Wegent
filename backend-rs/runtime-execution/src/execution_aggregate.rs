// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The `LoopItemExecution` aggregate's durable transitions.
//!
//! Source: `app/services/loop_item_executions/service.py`'s
//! `_transition_terminal`, `_set_automation_run_status`, the terminal-projection
//! activity half and the acceptance rules around the execution row. The
//! `runtime:event` projection ([`super::runtime_projection`]) and the
//! registration-time execution reconciliation
//! ([`super::device_reconcile`]) share one aggregate implementation, exactly
//! like the source service they both call.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use std::sync::LazyLock;

use crate::sql_support::StatementArg;
pub use wegent_project_coordination::project_execution::AUTHORIZATION_REVOKED;
use wegent_project_coordination::project_execution::manager_reply::ManagerAnswer;
use wegent_project_coordination::project_execution::{STALL_NOTE, revoked_cancellation};

/// `CAPACITY_STATUSES`: the execution statuses that still accept events.
pub const CAPACITY_STATUSES: &str = "'running', 'claimed', 'cancel_requested'";

/// `PROJECT_CHAT_TERMINAL_RUN_STATUSES`.
pub const TERMINAL_RUN_STATUSES: [&str; 4] = ["completed", "failed", "cancelled", "canceled"];
/// `DEFAULT_LEASE_SECONDS` (`app/services/loop_item_executions/service.py:235`).
/// `handle_runtime_event` and the reconcile's accepted observation both use
/// the source default of five minutes; no caller overrides it.
pub const DEFAULT_LEASE_SECONDS: i64 = 5 * 60;
/// `EPOCH_TIME` (`datetime(1970, 1, 1)`).
pub const EPOCH_TIME: &str = "1970-01-01 00:00:00";
/// `_error_text(...)[:2000]` bound.
pub const ERROR_LIMIT: usize = 2000;
/// `_execution_note(note)[:500]` bound.
pub const NOTE_LIMIT: usize = 500;
/// `_set_automation_run_status`'s guard: an already terminal run is never
/// rewritten. This is the automation-run status set, not
/// `PROJECT_CHAT_TERMINAL_RUN_STATUSES`.
pub const AUTOMATION_RUN_TERMINAL_STATUSES: [&str; 3] = ["succeeded", "failed", "cancelled"];

/// One execution row resolved by `execution_for_runtime`.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct ExecutionRow {
    #[mysql(rename = "loop_item_executions_id")]
    pub id: i64,
    #[mysql(rename = "loop_item_executions_loop_item_id")]
    pub loop_item_id: Option<String>,
    #[mysql(rename = "loop_item_executions_cloud_project_id")]
    pub cloud_project_id: Option<String>,
    #[mysql(rename = "loop_item_executions_executor_owner_user_id")]
    pub executor_owner_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_agent_id")]
    pub agent_id: Option<String>,
    #[mysql(rename = "loop_item_executions_team_id")]
    pub team_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_automation_run_id")]
    pub automation_run_id: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_environment")]
    pub execution_environment: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_device_id")]
    pub execution_device_id: Option<String>,
    #[mysql(rename = "loop_item_executions_assigner_user_id")]
    pub assigner_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_status")]
    pub status: Option<String>,
    #[mysql(rename = "loop_item_executions_priority_weight")]
    pub priority_weight: Option<i64>,
    #[mysql(rename = "loop_item_executions_started_at")]
    pub started_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_attempt_no")]
    pub attempt_no: Option<i64>,
    #[mysql(rename = "loop_item_executions_execution_scope")]
    pub execution_scope: Option<String>,
    #[mysql(rename = "loop_item_executions_observed_state")]
    pub observed_state: Option<String>,
    #[mysql(rename = "loop_item_executions_start_requested_at")]
    pub start_requested_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_last_event_seq")]
    pub last_event_seq: Option<i64>,
    #[mysql(rename = "loop_item_executions_termination_reason")]
    pub termination_reason: Option<String>,
    #[mysql(rename = "loop_item_executions_retry_attempt")]
    pub retry_attempt: Option<i64>,
    #[mysql(rename = "loop_item_executions_max_retries")]
    pub max_retries: Option<i64>,
    #[mysql(rename = "loop_item_executions_execution_note")]
    pub execution_note: Option<String>,
    #[mysql(rename = "loop_item_executions_approval_status")]
    pub approval_status: Option<String>,
    #[mysql(rename = "loop_item_executions_approved_by_user_id")]
    pub approved_by_user_id: Option<i64>,
    #[mysql(rename = "loop_item_executions_approved_at")]
    pub approved_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_item_executions_runtime_instance_id")]
    pub runtime_instance_id: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_device_id")]
    pub runtime_device_id: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_task_id")]
    pub runtime_task_id: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_payload")]
    pub execution_payload: Option<String>,
    #[mysql(rename = "loop_item_executions_version")]
    pub version: Option<i64>,
}

impl ExecutionRow {
    pub async fn restore_manager_question(
        &self,
        tx: &mut impl MysqlTransaction,
    ) -> MysqlResult<()> {
        if !self
            .execution_scope
            .as_deref()
            .is_some_and(|scope| scope.starts_with("comment:"))
        {
            return Ok(());
        }
        let intent = crate::execution_intent::execution_intent(self.execution_payload.as_deref());
        if let Some(answer) = ManagerAnswer::from_origin(self.id, &intent["origin_context"]) {
            answer.restore(tx).await?;
        }
        Ok(())
    }

    /// Only a server-requested stop can replace the generic Runtime ACK.
    pub(crate) fn stop_note(&self, status: &str) -> Option<&str> {
        self.execution_note.as_deref().filter(|s| {
            self.status_or_empty() == "cancel_requested"
                && status == "cancelled"
                && !s.trim().is_empty()
                && !self.authorization_revoked()
        })
    }

    pub(crate) fn stall_note(&self, status: &str) -> Option<&str> {
        self.stop_note(status).filter(|s| *s == STALL_NOTE)
    }

    pub fn status_or_empty(&self) -> &str {
        self.status.as_deref().unwrap_or("")
    }

    pub fn is_terminal(&self) -> bool {
        TERMINAL_RUN_STATUSES.contains(&self.status_or_empty())
    }

    /// Only a server-recorded revocation suppresses delivery. Ordinary user
    /// cancellations and stalled executions keep their existing semantics.
    pub fn authorization_revoked(&self) -> bool {
        revoked_cancellation(
            self.status_or_empty(),
            self.execution_note.as_deref().unwrap_or_default(),
        )
    }

    pub fn observed_start(&self, now: NaiveDateTime) -> NaiveDateTime {
        self.started_at
            .filter(|start| start.and_utc().timestamp() > 1)
            .unwrap_or(now)
    }
}

/// `LoopItemExecutionService._transition_terminal`'s conditional update.
///
/// `expected_version` chooses whether the source's optional `version`
/// predicate is present. `None` matches the call sites that pass
/// `expected_status` without `expected_version` (the source then updates any
/// row still in that status).
#[allow(clippy::too_many_arguments)]
pub async fn transition_terminal<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    status: &str,
    error: &str,
    note: Option<&str>,
    expected_version: Option<i64>,
    seq: Option<i64>,
    reason: &str,
    observed_state: &str,
    now: NaiveDateTime,
) -> MysqlResult<u64> {
    let note = row.stop_note(status).or(note);
    // Only the fixed timeout message is safe to expose to the manager.
    let stall = row.stall_note(status);
    let reason = if stall.is_some() {
        "stall_timeout"
    } else {
        reason
    };
    let error = if let Some(text) = stall {
        text.to_owned()
    } else if status == "failed" {
        error.chars().take(ERROR_LIMIT).collect::<String>()
    } else {
        String::new()
    };
    let mut sql = "UPDATE loop_item_executions SET status=?, completed_at=?, lease_expires_at=?, \
         version=version+1, observed_state=?, sync_state='in_sync', observed_at=?, \
         termination_reason=?, error_message=?"
        .to_string();
    if note.is_some_and(|note| !note.is_empty()) {
        sql.push_str(", execution_note=?");
    }
    if seq.is_some() {
        sql.push_str(", last_event_seq=?");
    }
    sql.push_str(", updated_at=? WHERE id=? AND status=?");
    if expected_version.is_some() {
        sql.push_str(" AND version=?");
    }
    if seq.is_some() {
        sql.push_str(" AND last_event_seq < ?");
    }
    let mut args = vec![
        StatementArg::Str(status.to_owned()),
        StatementArg::DateTime(now),
        StatementArg::Str(EPOCH_TIME.to_owned()),
        StatementArg::Str(observed_state.to_owned()),
        StatementArg::DateTime(now),
        StatementArg::Str(reason.to_owned()),
        StatementArg::Str(error),
    ];
    if let Some(note) = note.filter(|note| !note.is_empty()) {
        args.push(StatementArg::Str(note.chars().take(NOTE_LIMIT).collect()));
    }
    if let Some(seq) = seq {
        args.push(StatementArg::Int(seq));
    }
    args.push(StatementArg::DateTime(Utc::now().naive_utc()));
    args.push(StatementArg::Int(row.id));
    args.push(StatementArg::Str(row.status_or_empty().to_owned()));
    if let Some(version) = expected_version {
        args.push(StatementArg::Int(version));
    }
    if let Some(seq) = seq {
        args.push(StatementArg::Int(seq));
    }
    let execution = transaction.execute(sql, args).await?;
    Ok(execution.rows_affected)
}

/// `handle_runtime_event`'s accepted non-terminal observation.
pub async fn accept_observation<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    seq: i64,
    now: NaiveDateTime,
    first_output: Option<&str>,
    intent: &serde_json::Value,
) -> MysqlResult<u64> {
    let next_status = if row.status_or_empty() == "cancel_requested" {
        "cancel_requested"
    } else {
        "running"
    };
    let started_at = row.observed_start(now);
    let lease_expires_at = now + chrono::Duration::seconds(DEFAULT_LEASE_SECONDS);
    let execution = transaction
        .execute(
            "UPDATE loop_item_executions SET status=?, observed_state='running', \
             sync_state='in_sync', error_message='', termination_reason='', observed_at=?, \
             started_at=?, heartbeat_at=?, lease_expires_at=?, last_event_seq=?, \
             execution_payload=COALESCE(?,execution_payload), version=version+1, updated_at=? \
             WHERE id=? AND version=? AND status IN \
             ('running', 'claimed', 'cancel_requested') AND last_event_seq < ?",
            (
                next_status,
                now,
                started_at,
                now,
                lease_expires_at,
                seq,
                first_output,
                now,
                row.id,
                row.version.unwrap_or(0),
                seq,
            ),
        )
        .await?;
    if execution.rows_affected > 0 {
        record_profile_start(transaction, row, started_at, Some(intent)).await?;
    }
    Ok(execution.rows_affected)
}

// Only the transition out of the unset sentinel is a use. The execution
// history stores selection in unindexed TEXT, so keep the latest confirmed
// start on the owned profile without touching its configuration version.
pub(crate) async fn record_profile_start<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    started_at: NaiveDateTime,
    decoded: Option<&serde_json::Value>,
) -> MysqlResult<()> {
    if row
        .started_at
        .is_some_and(|value| value.and_utc().timestamp() > 1)
    {
        return Ok(());
    }
    let Some(owner) = row.executor_owner_user_id.filter(|id| *id > 0) else {
        return Ok(());
    };
    let parsed;
    let intent = if let Some(value) = decoded {
        value
    } else {
        parsed = crate::execution_intent::execution_intent(row.execution_payload.as_deref());
        &parsed
    };
    let selection = intent
        .get("runtime_selection")
        .filter(|v| v.is_object())
        .unwrap_or(intent);
    let Some(id) = selection["runtime_profile_id"]
        .as_str()
        .filter(|id| !id.is_empty())
    else {
        return Ok(());
    };
    let at = started_at.format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string();
    transaction.execute(
        "UPDATE loop_items SET metadata=JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.last_used_at',?)
         WHERE id=? AND user_id=? AND resource_type='runtime_profile' AND status='active'
         AND (deleted_at IS NULL OR deleted_at <= '1970-01-01 00:00:01')
         AND COALESCE(metadata->>'$.last_used_at','') < ?",
        (at.as_str(),id,owner,at.as_str())
    ).await?;
    Ok(())
}

fn automation_update(extra: &str) -> String {
    let terminal = AUTOMATION_RUN_TERMINAL_STATUSES
        .iter()
        .map(|value| format!("'{value}'"))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "UPDATE loop_items SET status=?, version=version+1, updated_at=UTC_TIMESTAMP(6){extra} \
         WHERE id=? AND resource_type='automation_run' AND status NOT IN ({terminal})"
    )
}

/// `_set_automation_run_status` / `_update_project_automation_run`.
pub async fn set_automation_run_status<T: MysqlTransaction>(
    transaction: &mut T,
    run_id: Option<&str>,
    status: &str,
    observed_start: Option<NaiveDateTime>,
) -> MysqlResult<()> {
    let Some(run_id) = run_id.filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    static STATUS: LazyLock<String> = LazyLock::new(|| automation_update(""));
    static FIRST_OBSERVATION: LazyLock<String> = LazyLock::new(|| {
        // A queue admission alone cannot establish a start. JSON_INSERT
        // retains the original observation across retries and reconciliation.
        automation_update(
            ", metadata=IF(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event.type'))='task.created' \
             AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event.source'))='wework', \
             JSON_INSERT(metadata,'$.first_started_at',?),metadata)",
        )
    });
    if let Some(start) = observed_start {
        transaction
            .execute(
                FIRST_OBSERVATION.as_str(),
                (status, start.and_utc().to_rfc3339(), run_id),
            )
            .await?;
    } else {
        transaction
            .execute(STATUS.as_str(), (status, run_id))
            .await?;
    }
    Ok(())
}

/// `_bind_activity_runtime_turn`: identify the current turn on the open
/// activity, if one is linked.
pub async fn bind_activity_runtime_turn<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    turn_id: Option<&str>,
) -> MysqlResult<()> {
    let (Some(device_id), Some(task_id), Some(turn_id)) = (
        row.runtime_device_id.as_deref(),
        row.runtime_task_id.as_deref(),
        turn_id,
    ) else {
        return Ok(());
    };
    transaction
        .execute(
            "UPDATE project_chat_messages SET metadata=JSON_SET(metadata, '$.runtime_turn_id', ?), \
             updated_at=CURRENT_TIMESTAMP(6) \
             WHERE runtime_device_id=? AND runtime_task_id=? AND sender_type='agent' \
             AND status IN ('pending','streaming') \
             AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))",
            (turn_id, device_id, task_id),
        )
        .await?;
    Ok(())
}
