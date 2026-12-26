// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Post-registration execution reconciliation.
//!
//! Read active execution identities before requesting their current snapshots
//! from the registered Executor. Commit aggregate and activity changes together.

use std::collections::BTreeMap;
use std::future::Future;

use brz_json::adapters::python_truthy;
use brz_mysql::{MysqlResult, MysqlService, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use serde_json::Value;

use crate::ProjectionActivities;
use crate::device_online_state::read_online_state;
use crate::execution_aggregate::{
    AUTHORIZATION_REVOKED, DEFAULT_LEASE_SECONDS, EPOCH_TIME, ERROR_LIMIT, ExecutionRow,
    NOTE_LIMIT, set_automation_run_status, transition_terminal,
};
use crate::execution_intent::{retry_execution_payload, retry_runtime_task_id};
use crate::loop_tasks::loop_repository::EXECUTION_COLUMNS;
use crate::sql_support::StatementArg;
use wegent_runtime_work::RuntimeRpcServices;

use super::runtime_projection::{self, lifecycle::Effects};

mod snapshots;
use snapshots::read_snapshots;
#[cfg(test)]
use snapshots::{member_outcome, reported_snapshots};

/// `active_for_device_reconciliation`'s row bound.
const RECONCILE_LIMIT: usize = 100;

/// The `missing` snapshot of a `cancel_requested` execution.
const CANCELLED_SNAPSHOT_NOTE: &str = "Runtime no longer reports the cancelled task";

/// One queued post-registration or post-heartbeat reconciliation.
pub struct ReconcileJob {
    pub user_id: i64,
    pub device_id: String,
    /// The source keeps the two call sites distinguishable: registration uses
    /// `needs_confirmation_only=false`, heartbeat `true`.
    pub needs_confirmation_only: bool,
}

const MAX_RECONCILE_CURSORS: usize = 1024;
type CursorKey = (i64, String);

#[derive(Default)]
struct CursorPages {
    pages: BTreeMap<CursorKey, (i64, u64)>,
    activity: BTreeMap<u64, CursorKey>,
    sequence: u64,
}

/// Continue full pages on the next heartbeat. Evict the least recently
/// advanced page so that inactive devices cannot displace active ones.
#[derive(Default)]
pub struct ReconcileCursors(std::sync::Mutex<CursorPages>);

impl ReconcileCursors {
    fn after(&self, user: i64, device: &str) -> i64 {
        let cursors = self.0.lock().expect("reconciliation cursors");
        if cursors.pages.is_empty() {
            return 0;
        }
        cursors
            .pages
            .get(&(user, device.to_owned()))
            .map_or(0, |(id, _)| *id)
    }

    fn advance(&self, user: i64, device: &str, after: i64, next: Option<i64>) {
        if after == 0 && next.is_none() {
            return;
        }
        let mut cursors = self.0.lock().expect("reconciliation cursors");
        let key = (user, device.to_owned());
        let previous = cursors.pages.get(&key).copied();
        if previous.map_or(0, |(id, _)| id) != after {
            return;
        }
        if let Some((_, sequence)) = previous {
            cursors.activity.remove(&sequence);
        }
        let Some(next) = next else {
            cursors.pages.remove(&key);
            return;
        };
        if previous.is_none()
            && cursors.pages.len() >= MAX_RECONCILE_CURSORS
            && let Some((_, oldest)) = cursors.activity.pop_first()
        {
            cursors.pages.remove(&oldest);
        }
        cursors.sequence += 1;
        let sequence = cursors.sequence;
        cursors.activity.insert(sequence, key.clone());
        cursors.pages.insert(key, (next, sequence));
    }
}

pub struct ReconcileServices<'a> {
    pub cursors: &'a ReconcileCursors,
    pub mysql: &'a MysqlService,
    pub transport: RuntimeRpcServices<'a>,
}

/// `reconcile_device_executions`. The active read runs on a pooled connection
/// and releases it before the online read, matching the source's closed
/// session boundary.
pub async fn reconcile_after_register<F, Fut>(
    state: &ReconcileServices<'_>,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    user_id: i64,
    device_id: &str,
    needs_confirmation_only: bool,
    mut on_effect: F,
) where
    F: FnMut(Effects) -> Fut,
    Fut: Future<Output = ()>,
{
    let rows = match read_reconciliation_rows(
        state.mysql,
        user_id,
        device_id,
        needs_confirmation_only.then_some(state.cursors),
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::error!(%error, user_id, device_id, "device execution reconcile read failed");
            return;
        }
    };
    let execution_refs = reconcile_execution_refs(&rows);
    if execution_refs.is_empty() {
        return;
    }
    let Some(socket_id) = online_socket_id(state, user_id, device_id).await else {
        return;
    };
    let Some(snapshots) =
        read_snapshots(state, user_id, device_id, &socket_id, &execution_refs).await
    else {
        return;
    };
    for reference in execution_refs {
        let snapshot = snapshots.get(&reference.id);
        let (runtime_status, running, turn_status) = snapshot
            .map(|snapshot| {
                (
                    snapshot.status.as_str(),
                    snapshot.running,
                    snapshot.turn_status.as_deref(),
                )
            })
            .unwrap_or(("missing", false, None));
        // Pending cancellations stay in the heartbeat batch until the device
        // confirms a stop. Avoid a write transaction on each live observation.
        if needs_confirmation_only
            && reference.cancel_requested
            && !confirms_stop(runtime_status, running, turn_status)
        {
            continue;
        }
        let member_result = snapshot.and_then(|snapshot| snapshot.member_result(&reference));
        match reconcile_one(
            state,
            activities,
            &reference,
            runtime_status,
            running,
            turn_status,
            member_result,
        )
        .await
        {
            Ok(Some(effects)) => on_effect(effects).await,
            Ok(None) => {}
            Err(error) => {
                // The source's exception escapes `reconcile_device_executions` and
                // ends the background task; later executions are not processed.
                tracing::error!(
                    %error,
                    user_id,
                    device_id,
                    execution = reference.id,
                    "device execution snapshot reconcile failed"
                );
                return;
            }
        }
    }
}

/// Dispatch envelopes span multiple conversations; manager decisions own completion.
#[derive(Debug, PartialEq, Eq)]
struct ReconcileExecution {
    id: i64,
    issue_id: Option<String>,
    task_id: String,
    owner_id: Option<i64>,
    device_id: Option<String>,
    attempt_no: Option<i64>,
    member_turn_id: Option<String>,
    cancel_requested: bool,
    revoked: bool,
}

impl ReconcileExecution {
    fn requested_outcome(&self) -> Option<&str> {
        self.member_turn_id.as_deref().filter(|_| !self.revoked)
    }

    fn matches(&self, row: &ExecutionRow) -> bool {
        row.loop_item_id == self.issue_id
            && row.runtime_task_id.as_deref() == Some(self.task_id.as_str())
            && row.executor_owner_user_id == self.owner_id
            && row.runtime_device_id == self.device_id
            && row.attempt_no == self.attempt_no
            && self.member_turn_id
                == runtime_projection::is_collaboration_member(row)
                    .then(|| runtime_projection::execution_runtime_turn_id(row))
    }
}

fn reconcile_execution_refs(executions: &[ExecutionRow]) -> Vec<ReconcileExecution> {
    executions
        .iter()
        .map(|row| ReconcileExecution {
            id: row.id,
            issue_id: row.loop_item_id.clone(),
            cancel_requested: row.status_or_empty() == "cancel_requested",
            revoked: row.authorization_revoked(),
            task_id: row.runtime_task_id.clone().unwrap_or_default(),
            owner_id: row.executor_owner_user_id,
            device_id: row.runtime_device_id.clone(),
            attempt_no: row.attempt_no,
            member_turn_id: runtime_projection::is_collaboration_member(row)
                .then(|| runtime_projection::execution_runtime_turn_id(row)),
        })
        .collect()
}

/// Read active native executions using the existing device and execution columns.
async fn read_reconciliation_rows(
    mysql: &MysqlService,
    user_id: i64,
    device_id: &str,
    heartbeat: Option<&ReconcileCursors>,
) -> MysqlResult<Vec<ExecutionRow>> {
    let after = heartbeat.map_or(0, |cursors| cursors.after(user_id, device_id));
    let confirmation = if heartbeat.is_some() {
        "AND (sync_state='stale' OR status='cancel_requested' OR (status='claimed' AND observed_state='accepted'))"
    } else {
        ""
    };
    let rows: Vec<ExecutionRow> = mysql.fetch_all(
        format!(
            "SELECT {EXECUTION_COLUMNS} FROM loop_item_executions
             WHERE executor_owner_user_id=? AND runtime_device_id=? AND id>?
             AND status IN ('running','claimed','cancel_requested') AND runtime_task_id<>''
             AND CAST(COALESCE(JSON_UNQUOTE(
                 CASE WHEN JSON_TYPE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),
                     execution_payload,'{{}}'),'$.runtime_selection'))='OBJECT'
                 THEN JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),
                     '$.runtime_selection.executor_kind')
                 ELSE JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),
                     '$.executor_kind') END),'') AS BINARY) <> CAST('collaboration_group_dispatch' AS BINARY)
             {confirmation} ORDER BY id LIMIT {RECONCILE_LIMIT}"
        ),
        (user_id, device_id, after),
    ).await?;
    if let Some(cursors) = heartbeat {
        // A lookahead can scan the entire remaining history for one extra row.
        let next = (rows.len() == RECONCILE_LIMIT).then(|| rows[RECONCILE_LIMIT - 1].id);
        cursors.advance(user_id, device_id, after, next);
    }
    Ok(rows)
}

/// `device_service.get_device_online_info` followed by the truthy
/// `socket_id` guard. A read failure is the source's unhandled background-task
/// error, so it only stops this job.
async fn online_socket_id(
    state: &ReconcileServices<'_>,
    user_id: i64,
    device_id: &str,
) -> Option<String> {
    match read_online_state::<Value>(state.transport.redis, user_id, device_id).await {
        Ok(Some(Value::Object(online))) => online
            .get("socket_id")
            .filter(|value| python_truthy(value))
            .and_then(Value::as_str)
            .map(str::to_owned),
        Ok(_) => None,
        Err(error) => {
            tracing::error!(
                ?error,
                user_id,
                device_id,
                "device execution reconcile online read failed"
            );
            None
        }
    }
}

/// One `reconcile_runtime_snapshot` call on its own transaction.
async fn reconcile_one(
    state: &ReconcileServices<'_>,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    reference: &ReconcileExecution,
    runtime_status: &str,
    running: bool,
    turn_status: Option<&str>,
    member_result: Option<&str>,
) -> MysqlResult<Option<Effects>> {
    state
        .mysql
        .with_transaction(async |transaction| {
            runtime_projection::lifecycle::lock_issue_version(
                transaction,
                reference.issue_id.as_deref(),
            )
            .await?;
            let Some(row) = runtime_projection::reload_execution(transaction, reference.id).await?
            else {
                return Ok(None);
            };
            if !reference.matches(&row) {
                return Ok(None);
            }
            apply_runtime_observation(
                transaction,
                activities,
                &row,
                runtime_status,
                running,
                turn_status,
                member_result,
            )
            .await
        })
        .await
}

/// `is_capacity_status`: the aggregate still accepts runtime observations.
fn is_capacity_status(status: Option<&str>) -> bool {
    matches!(status, Some("running" | "claimed" | "cancel_requested"))
}

/// `reconcile_runtime_snapshot`'s branch selection and transitions.
pub async fn apply_snapshot<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    runtime_status: &str,
    running: bool,
    turn_status: Option<&str>,
) -> MysqlResult<Option<Effects>> {
    apply_runtime_observation(
        transaction,
        activities,
        row,
        runtime_status,
        running,
        turn_status,
        None,
    )
    .await
}

async fn apply_runtime_observation<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    runtime_status: &str,
    running: bool,
    turn_status: Option<&str>,
    member_result: Option<&str>,
) -> MysqlResult<Option<Effects>> {
    if !is_capacity_status(row.status.as_deref()) {
        return Ok(None);
    }
    let now = Utc::now().naive_utc();
    let normalized = runtime_status.to_lowercase().trim().to_owned();
    let normalized_turn = turn_status.unwrap_or("").to_lowercase().trim().to_owned();
    if row.authorization_revoked() {
        if !confirms_stop(&normalized, running, Some(&normalized_turn)) {
            return Ok(None);
        }
        let observed = match terminal_status(&normalized, &normalized_turn) {
            Some("completed") => "succeeded",
            Some("failed") => "failed",
            _ => "cancelled",
        };
        return terminal(
            transaction,
            activities,
            row,
            "cancelled",
            "",
            None,
            None,
            row.version,
            AUTHORIZATION_REVOKED,
            observed,
            now,
        )
        .await;
    }
    if normalized == "missing" && row.status.as_deref() == Some("cancel_requested") {
        return confirm_runtime_cancelled(transaction, activities, row, now).await;
    }
    if normalized == "missing" && is_unconfirmed_start(row) {
        requeue_unconfirmed_start(transaction, row, now).await?;
        return Ok(None);
    }
    if running || matches!(normalized.as_str(), "running" | "in_progress") {
        observe_running(transaction, row, now).await?;
        let effects = restore_active_activity(transaction, activities, row.id).await?;
        return Ok(effects);
    }
    match terminal_status(&normalized, &normalized_turn) {
        Some("completed") => {
            let member = runtime_projection::is_collaboration_member(row);
            if member && member_result.is_none() {
                // A status-only snapshot has no member report. Keep the attempt
                // active until its terminal event or an exact outcome read arrives.
                transaction.execute(
                    "UPDATE loop_item_executions SET sync_state='stale' WHERE id=? AND version=? AND status IN ('claimed','running','cancel_requested') AND NOT(sync_state <=> 'stale')",
                    (row.id, row.version.unwrap_or(0)),
                ).await?;
                return Ok(None);
            }
            let result = member.then_some(member_result.unwrap_or_default());
            return terminal(
                transaction,
                activities,
                row,
                "completed",
                "",
                result.or(Some("Runtime reconciled")),
                Some(result.unwrap_or_default()),
                Some(row.version.unwrap_or(0)),
                "runtime_succeeded",
                "succeeded",
                now,
            )
            .await;
        }
        Some("failed") => {
            return fail_reconciled(transaction, activities, row, now).await;
        }
        Some(_) => {
            return terminal(
                transaction,
                activities,
                row,
                "cancelled",
                "",
                Some("Runtime reconciled cancellation"),
                Some("AI execution was cancelled."),
                Some(row.version.unwrap_or(0)),
                "runtime_reconciled_cancelled",
                "cancelled",
                now,
            )
            .await;
        }
        None => {}
    }
    if matches!(
        normalized.as_str(),
        "accepted" | "active" | "pending" | "queued" | "starting"
    ) {
        observe_accepted(transaction, row, now).await?;
        let effects = restore_active_activity(transaction, activities, row.id).await?;
        return Ok(effects);
    }
    observe_diverged(transaction, row, runtime_status, now).await?;
    Ok(None)
}

async fn restore_active_activity<T: MysqlTransaction>(
    tx: &mut T,
    activities: &impl ProjectionActivities<T>,
    execution_id: i64,
) -> MysqlResult<Option<Effects>> {
    let Some(row) = runtime_projection::reload_execution(tx, execution_id).await? else {
        return Ok(None);
    };
    let before = runtime_projection::lifecycle::item_version(tx, Some(&row)).await?;
    let messages = runtime_projection::open_runtime_activity(tx, activities, &row)
        .await?
        .into_iter()
        .collect();
    let changed = runtime_projection::lifecycle::item_version(tx, Some(&row)).await? != before;
    Ok(Some(Effects {
        matched: Some(row),
        changed,
        detail: String::new(),
        messages,
        settled_reply: None,
    }))
}

fn confirms_stop(status: &str, running: bool, turn: Option<&str>) -> bool {
    let status = status.trim().to_ascii_lowercase();
    if running || matches!(status.as_str(), "running" | "in_progress") {
        return false;
    }
    status == "missing"
        || terminal_status(
            &status,
            &turn.unwrap_or_default().trim().to_ascii_lowercase(),
        )
        .is_some()
}

/// `terminal_observations` mapping: the first matching family wins.
fn terminal_status(normalized: &str, normalized_turn: &str) -> Option<&'static str> {
    let observed = [normalized, normalized_turn];
    if observed
        .iter()
        .any(|value| matches!(*value, "failed" | "error"))
    {
        return Some("failed");
    }
    if observed
        .iter()
        .any(|value| matches!(*value, "cancelled" | "canceled" | "interrupted" | "aborted"))
    {
        return Some("cancelled");
    }
    if observed
        .iter()
        .any(|value| matches!(*value, "completed" | "succeeded"))
    {
        return Some("completed");
    }
    None
}

/// `normalized == "missing" and row.status == "claimed" and
/// row.observed_state == "unconfirmed" and
/// row.termination_reason == "start_confirmation_timeout" and
/// not loop_datetime_value_is_unset(row.start_requested_at)`.
fn is_unconfirmed_start(row: &ExecutionRow) -> bool {
    row.status.as_deref() == Some("claimed")
        && row.observed_state.as_deref() == Some("unconfirmed")
        && row.termination_reason.as_deref() == Some("start_confirmation_timeout")
        && row
            .start_requested_at
            .is_some_and(|value| !datetime_is_unset(value))
}

/// `loop_datetime_value_is_unset`: NULL or one of the epoch sentinels.
fn datetime_is_unset(value: NaiveDateTime) -> bool {
    let epoch = chrono::DateTime::<Utc>::UNIX_EPOCH.naive_utc();
    value == epoch || value == epoch + chrono::Duration::seconds(1)
}

/// The `(note, content/error)` pair `confirm_runtime_cancelled` computes for a
/// `missing` snapshot.
///
/// `stall_timeout` keeps the passed note for the transition note while the
/// persisted execution note (or its default) supplies `content`/`error`; the
/// ordinary cancellation uses the passed note for both.
fn cancelled_snapshot_text(row: &ExecutionRow) -> (String, String) {
    if row.termination_reason.as_deref() != Some("stall_timeout") {
        return (
            CANCELLED_SNAPSHOT_NOTE.to_owned(),
            CANCELLED_SNAPSHOT_NOTE.to_owned(),
        );
    }
    let stored_note = row
        .execution_note
        .as_deref()
        .filter(|value| !value.is_empty());
    let content = stored_note
        .unwrap_or("Runtime execution stalled")
        .to_owned();
    let note = Some(CANCELLED_SNAPSHOT_NOTE)
        .filter(|value| !value.is_empty())
        .or(stored_note)
        .unwrap_or_default()
        .to_owned();
    (note, content)
}

/// `confirm_runtime_cancelled` for the `missing` snapshot of a
/// `cancel_requested` execution.
async fn confirm_runtime_cancelled<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<Option<Effects>> {
    let (note, content) = cancelled_snapshot_text(row);
    if row.termination_reason.as_deref() == Some("stall_timeout") {
        return terminal(
            transaction,
            activities,
            row,
            "failed",
            &content,
            Some(&note),
            Some(&content),
            None,
            "stall_timeout",
            "cancelled",
            now,
        )
        .await;
    }
    terminal(
        transaction,
        activities,
        row,
        "cancelled",
        "",
        Some(&note),
        // `content=note or "AI execution was cancelled."`; this call site's
        // note is the fixed non-empty text.
        Some(CANCELLED_SNAPSHOT_NOTE),
        // `confirm_runtime_cancelled` passes `expected_status` only; the
        // source adds no version predicate, so a heartbeat-driven version
        // bump after this row was read must not defeat the confirmation.
        None,
        "runtime_cancel_acknowledged",
        "cancelled",
        now,
    )
    .await
}

/// `if loop_datetime_value_is_unset(row.started_at): started_at = now`: the
/// epoch sentinels count as unset, so they are never kept as a real start.
fn observed_started_at(row: &ExecutionRow, now: NaiveDateTime) -> NaiveDateTime {
    row.started_at
        .filter(|value| !datetime_is_unset(*value))
        .unwrap_or(now)
}

/// The `running` / `in_progress` observation.
async fn observe_running<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<()> {
    let next_status = if row.status.as_deref() == Some("cancel_requested") {
        "cancel_requested"
    } else {
        "running"
    };
    let started_at = observed_started_at(row, now);
    let version = row.version.unwrap_or(0) + 1;
    transaction
        .execute(
            "UPDATE loop_item_executions SET status=?, observed_state='running', \
             sync_state='in_sync', error_message='', termination_reason='', observed_at=?, \
             started_at=?, version=?, updated_at=? WHERE id=?",
            (next_status, now, started_at, version, now, row.id),
        )
        .await?;
    set_automation_run_status(
        transaction,
        row.automation_run_id.as_deref(),
        "running",
        Some(started_at),
    )
    .await
}

/// `row.lease_expires_at = now + timedelta(seconds=DEFAULT_LEASE_SECONDS)` for
/// the accepted observation.
fn accepted_lease_expires_at(now: NaiveDateTime) -> NaiveDateTime {
    now + chrono::Duration::seconds(DEFAULT_LEASE_SECONDS)
}

/// The `accepted` / `active` / `pending` / `queued` / `starting` observation.
async fn observe_accepted<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<()> {
    let lease_expires_at = accepted_lease_expires_at(now);
    let version = row.version.unwrap_or(0) + 1;
    transaction
        .execute(
            "UPDATE loop_item_executions SET observed_state='accepted', sync_state='in_sync', \
             error_message='', termination_reason='', observed_at=?, heartbeat_at=?, \
             lease_expires_at=?, version=?, updated_at=? WHERE id=?",
            (now, now, lease_expires_at, version, now, row.id),
        )
        .await?;
    Ok(())
}

/// The unrecognized snapshot status.
async fn observe_diverged<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    runtime_status: &str,
    now: NaiveDateTime,
) -> MysqlResult<()> {
    let reported = if runtime_status.is_empty() {
        "missing"
    } else {
        runtime_status
    };
    let message: String = format!("Runtime returned unrecognized status '{reported}'")
        .chars()
        .take(ERROR_LIMIT)
        .collect();
    let version = row.version.unwrap_or(0) + 1;
    transaction
        .execute(
            "UPDATE loop_item_executions SET sync_state='diverged', error_message=?, \
             version=?, updated_at=? WHERE id=?",
            (message, version, now, row.id),
        )
        .await?;
    Ok(())
}

/// `fail(requeue_infra=True)` for a claimed attempt whose start never
/// confirmed: the row returns to `queued` without consuming a retry.
async fn requeue_unconfirmed_start<T: MysqlTransaction>(
    transaction: &mut T,
    row: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<()> {
    let error = "Runtime confirmed that the task does not exist after start \
                 confirmation timed out";
    let note: String = "Runtime task was missing after an unconfirmed start"
        .chars()
        .take(NOTE_LIMIT)
        .collect();
    let version = row.version.unwrap_or(0) + 1;
    transaction
        .execute(
            "UPDATE loop_item_executions SET status='queued', queued_at=?, lease_expires_at=?, \
             error_message=?, start_requested_at=?, observed_state='unconfirmed', observed_at=?, \
             sync_state='pending', termination_reason='', execution_note=?, version=?, updated_at=? \
             WHERE id=? AND status='claimed' AND version=?",
            (
                now,
                EPOCH_TIME,
                error,
                EPOCH_TIME,
                EPOCH_TIME,
                note,
                version,
                now,
                row.id,
                row.version.unwrap_or(0),
            ),
        )
        .await?;
    Ok(())
}

/// `fail(requeue=True, termination_reason="runtime_reconciled_failed")`: the
/// elected failure, then a new retry attempt while retries remain.
async fn fail_reconciled<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<Option<Effects>> {
    let error = "Runtime reported a failed task during reconciliation";
    let updated = transition_terminal(
        transaction,
        row,
        "failed",
        error,
        None,
        Some(row.version.unwrap_or(0)),
        None,
        "runtime_reconciled_failed",
        "failed",
        now,
    )
    .await?;
    if updated != 1 {
        return Ok(None);
    }
    let effects = project_terminal(transaction, activities, row, "failed", error, now).await?;
    if row.status_or_empty() != "cancel_requested"
        && row.retry_attempt.unwrap_or(0) < row.max_retries.unwrap_or(0)
    {
        let retry_id = insert_retry_attempt(transaction, row, now).await?;
        set_automation_run_status(
            transaction,
            row.automation_run_id.as_deref(),
            "queued",
            None,
        )
        .await?;
        let runtime_task_id = retry_runtime_task_id(row.execution_payload.as_deref(), retry_id);
        transaction
            .execute(
                "UPDATE loop_item_executions SET runtime_task_id=? WHERE id=?",
                (runtime_task_id, retry_id),
            )
            .await?;
    }
    Ok(Some(effects))
}

/// `_new_retry_attempt`: one isolated queued attempt after Runtime proved the
/// previous one ended.
async fn insert_retry_attempt<T: MysqlTransaction>(
    transaction: &mut T,
    previous: &ExecutionRow,
    now: NaiveDateTime,
) -> MysqlResult<i64> {
    let payload = retry_execution_payload(previous.execution_payload.as_deref());
    let args: Vec<Option<StatementArg>> = vec![
        previous.loop_item_id.clone().map(StatementArg::Str),
        previous.cloud_project_id.clone().map(StatementArg::Str),
        previous.executor_owner_user_id.map(StatementArg::Int),
        previous.agent_id.clone().map(StatementArg::Str),
        previous.team_id.map(StatementArg::Int),
        previous.automation_run_id.clone().map(StatementArg::Str),
        previous
            .execution_environment
            .clone()
            .map(StatementArg::Str),
        previous.execution_device_id.clone().map(StatementArg::Str),
        previous.assigner_user_id.map(StatementArg::Int),
        previous.priority_weight.map(StatementArg::Int),
        Some(StatementArg::DateTime(now)),
        Some(StatementArg::Int(previous.attempt_no.unwrap_or(0) + 1)),
        Some(StatementArg::Int(previous.id)),
        previous.execution_scope.clone().map(StatementArg::Str),
        previous.execution_note.clone().map(StatementArg::Str),
        Some(StatementArg::Str(
            if previous
                .approval_status
                .as_deref()
                .is_some_and(|value| !value.is_empty())
            {
                "approved".to_owned()
            } else {
                String::new()
            },
        )),
        previous.approved_by_user_id.map(StatementArg::Int),
        previous.approved_at.map(StatementArg::DateTime),
        Some(StatementArg::Str(payload)),
        Some(StatementArg::Int(previous.retry_attempt.unwrap_or(0) + 1)),
        Some(StatementArg::Int(previous.max_retries.unwrap_or(0))),
    ];
    let inserted = transaction
        .execute(
            "INSERT INTO loop_item_executions (loop_item_id, cloud_project_id, \
             executor_owner_user_id, agent_id, team_id, automation_run_id, execution_environment, \
             execution_device_id, assigner_user_id, status, priority_weight, queued_at, attempt_no, \
             previous_execution_id, execution_scope, execution_note, approval_status, \
             approved_by_user_id, approved_at, execution_payload, retry_attempt, max_retries, \
             observed_state, sync_state, error_message) \
             VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?,'unconfirmed','pending','')",
            args,
        )
        .await?;
    Ok(inserted.last_insert_id as i64)
}

/// One terminal outcome: the elected execution update plus its automation-run
/// and linked-activity projections.
#[allow(clippy::too_many_arguments)]
async fn terminal<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    status: &str,
    error: &str,
    note: Option<&str>,
    content: Option<&str>,
    expected_version: Option<i64>,
    reason: &str,
    observed_state: &str,
    now: NaiveDateTime,
) -> MysqlResult<Option<Effects>> {
    let updated = transition_terminal(
        transaction,
        row,
        status,
        error,
        note,
        expected_version,
        None,
        reason,
        observed_state,
        now,
    )
    .await?;
    if updated != 1 {
        return Ok(None);
    }
    if status == "completed" && runtime_projection::is_collaboration_member(row) {
        runtime_projection::record_member_result(transaction, row.id, content.unwrap_or_default())
            .await?;
    }
    let effects = project_terminal(
        transaction,
        activities,
        row,
        status,
        row.stall_note(status).or(content).unwrap_or(error),
        now,
    )
    .await?;
    Ok(Some(effects))
}

async fn project_terminal<T: MysqlTransaction>(
    tx: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    status: &str,
    detail: &str,
    now: NaiveDateTime,
) -> MysqlResult<Effects> {
    let before = runtime_projection::lifecycle::item_version(tx, Some(row)).await?;
    if !row.authorization_revoked()
        && runtime_projection::linked_activity(tx, row)
            .await?
            .is_none()
    {
        runtime_projection::open_accepted_activity(tx, row.id, false).await?;
    }
    let run_status = match status {
        "completed" => "succeeded",
        "failed" => "failed",
        _ => "cancelled",
    };
    set_automation_run_status(tx, row.automation_run_id.as_deref(), run_status, None).await?;
    let messages = runtime_projection::finish_runtime_activity(
        tx,
        activities,
        row,
        status,
        detail,
        row.last_event_seq,
        (status == "completed").then_some(now),
    )
    .await?;
    let changed = runtime_projection::lifecycle::item_version(tx, Some(row)).await? != before;
    Ok(Effects {
        matched: runtime_projection::reload_execution(tx, row.id).await?,
        changed,
        detail: detail.to_owned(),
        messages,
        settled_reply: None,
    })
}

#[cfg(feature = "test-support")]
#[path = "device_reconcile_mysql.rs"]
mod mysql_tests;
#[cfg(test)]
#[path = "device_reconcile_tests.rs"]
mod tests;
#[cfg(feature = "test-support")]
pub use mysql_tests::verify_reconnect_projection;
