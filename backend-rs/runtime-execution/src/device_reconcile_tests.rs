#![cfg(test)]

use std::sync::{Arc, Mutex as StdMutex};

use brz_mysql::{
    FromMysqlRow, MysqlArgs, MysqlError, MysqlExecution, MysqlResult, MysqlTransaction,
};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};

use super::*;
use crate::execution_aggregate::{ExecutionRow, transition_terminal};

#[test]
fn active_pages_survive_inactive_cursor_churn_and_stale_updates() {
    let cursors = ReconcileCursors::default();
    cursors.advance(1, "active", 0, Some(100));
    for id in 2..=MAX_RECONCILE_CURSORS as i64 {
        cursors.advance(id, "inactive", 0, Some(100));
    }
    cursors.advance(1, "active", 100, Some(200));
    cursors.advance(1, "active", 100, None);
    cursors.advance(1, "other", 0, Some(100));
    assert_eq!(cursors.after(1, "active"), 200);
    assert_eq!(cursors.after(2, "inactive"), 0);
    assert_eq!(cursors.after(1, "other"), 100);
    cursors.advance(1, "active", 200, None);
    assert_eq!(cursors.after(1, "active"), 0);
}

fn requested_at() -> NaiveDateTime {
    NaiveDateTime::parse_from_str("2026-10-29 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap()
}

fn row(status: &str, observed: &str, reason: Option<&str>) -> ExecutionRow {
    ExecutionRow {
            id: 7,
            loop_item_id: Some("issue-1".into()),
            cloud_project_id: Some("project-1".into()),
            executor_owner_user_id: Some(3),
            agent_id: Some("agent-1".into()),
            team_id: Some(0),
            automation_run_id: Some("run-1".into()),
            execution_environment: Some("cloud".into()),
            execution_device_id: Some("device-1".into()),
            assigner_user_id: Some(3),
            status: Some(status.into()),
            priority_weight: Some(20),
            started_at: None,
            attempt_no: Some(1),
            execution_scope: Some("scope-1".into()),
            observed_state: Some(observed.into()),
            start_requested_at: reason.map(|_| requested_at()),
            last_event_seq: None,
            termination_reason: reason.map(str::to_owned),
            retry_attempt: Some(0),
            max_retries: Some(1),
            execution_note: Some("previous note".into()),
            approval_status: Some(String::new()),
            approved_by_user_id: None,
            approved_at: None,
            runtime_instance_id: Some("instance-1".into()),
            runtime_device_id: Some("device-1".into()),
            runtime_task_id: Some("codex-queue-7".into()),
            execution_payload: Some(
                r#"{"schema_version":2,"runtime_selection":{"executor_kind":"local"},"origin_context":{}}"#
                    .into(),
            ),
            version: Some(4),
        }
}

#[test]
fn member_outcome_requires_the_exact_completed_turn_and_accepts_empty_content() {
    let outcome =
        json!({"turnId":"task-execution-7","executionId":7,"status":"completed","content":""});
    assert_eq!(member_outcome(&outcome, 7, "task-execution-7"), Some(""));
    assert_eq!(member_outcome(&outcome, 8, "task-execution-7"), None);
    assert_eq!(member_outcome(&outcome, 7, "task-execution-8"), None);
    let mut unconfirmed = outcome;
    unconfirmed["content"] = Value::Null;
    assert_eq!(member_outcome(&unconfirmed, 7, "task-execution-7"), None);
}

#[test]
fn capacity_statuses_match_the_source_set() {
    for status in ["running", "claimed", "cancel_requested"] {
        assert!(is_capacity_status(Some(status)), "{status}");
    }
    for status in ["completed", "queued", "failed", ""] {
        assert!(!is_capacity_status(Some(status)), "{status}");
    }
    assert!(!is_capacity_status(None));
}

#[test]
fn terminal_families_prefer_failed_then_cancelled_then_completed() {
    assert_eq!(terminal_status("failed", ""), Some("failed"));
    assert_eq!(terminal_status("error", ""), Some("failed"));
    assert_eq!(terminal_status("running", "interrupted"), Some("cancelled"));
    assert_eq!(terminal_status("canceled", ""), Some("cancelled"));
    assert_eq!(terminal_status("succeeded", ""), Some("completed"));
    assert_eq!(terminal_status("weird", "completed"), Some("completed"));
    assert_eq!(terminal_status("weird", ""), None);
    // The whole observation set decides, so a failed turn wins over a
    // completed status.
    assert_eq!(terminal_status("completed", "failed"), Some("failed"));
}

#[test]
fn unconfirmed_start_requires_the_whole_source_predicate() {
    assert!(is_unconfirmed_start(&row(
        "claimed",
        "unconfirmed",
        Some("start_confirmation_timeout")
    )));
    assert!(!is_unconfirmed_start(&row(
        "running",
        "unconfirmed",
        Some("start_confirmation_timeout")
    )));
    assert!(!is_unconfirmed_start(&row(
        "claimed",
        "accepted",
        Some("start_confirmation_timeout")
    )));
    assert!(!is_unconfirmed_start(&row("claimed", "unconfirmed", None)));
    let mut epoch = row("claimed", "unconfirmed", Some("start_confirmation_timeout"));
    epoch.start_requested_at = Some(chrono::DateTime::<Utc>::UNIX_EPOCH.naive_utc());
    assert!(!is_unconfirmed_start(&epoch));
}

#[test]
fn manager_completion_requires_the_exact_execution_turn() {
    let mut active = row("running", "running", None);
    active.execution_payload=Some(json!({"origin_context":{"dispatch_role":"manager","comment_continue_task_id":"codex-queue-7"}}).to_string());
    let refs = reconcile_execution_refs(std::slice::from_ref(&active));
    let turn = "codex-queue-7-execution-7";
    assert_eq!(refs[0].requested_outcome(), Some(turn));
    for (reported, valid) in [("codex-queue-7-execution-6", false), (turn, true)] {
        let payload = json!({"success":true,"tasks":[{"executionId":7,"taskId":"codex-queue-7","status":"completed","running":false,
            "executionOutcome":{"executionId":7,"turnId":reported,"status":"completed"}}]});
        let snapshots = reported_snapshots(payload, &refs).unwrap();
        assert_eq!(snapshots[&7].confirms_turn(turn, "completed"), valid);
        assert!(snapshots[&7].member_result(&refs[0]).is_none());
    }
    active.status = Some("cancel_requested".into());
    assert!(!refs[0].matches(&active));
    assert!(reconcile_execution_refs(&[active]).is_empty());
}

#[test]
fn snapshots_are_scoped_to_the_requested_execution_and_task() {
    let first = row("running", "running", None);
    let mut second = first.clone();
    second.id = 8;
    let references = reconcile_execution_refs(&[first, second]);
    let payload = json!({"success":true,"tasks":[
        {"executionId":7,"taskId":"codex-queue-7","status":"running","running":true},
        {"executionId":8,"taskId":"codex-queue-7","status":"completed","running":false,"turnStatus":"completed"}
    ]});
    let snapshots = reported_snapshots(payload.clone(), &references).unwrap();
    assert!(snapshots[&7].running);
    assert_eq!(snapshots[&8].turn_status.as_deref(), Some("completed"));

    for (key, value) in [
        ("executionId", json!(9)),
        ("taskId", json!("other")),
        ("executionId", json!(7)),
    ] {
        let mut wrong_scope = payload.clone();
        wrong_scope["tasks"][1][key] = value;
        assert!(reported_snapshots(wrong_scope, &references).is_none());
    }
}

#[test]
fn invalid_batches_do_not_turn_into_missing_observations() {
    for response in [
        json!({"success":false,"tasks":[]}),
        json!({"tasks":[]}),
        json!({"success":true}),
        json!({"success":true,"tasks":null}),
        json!({"success":true,"tasks":[{}]}),
        json!({"success":true,"workspaces":[]}),
        Value::Null,
    ] {
        assert!(reported_snapshots(response, &[]).is_none());
    }
    assert!(
        reported_snapshots(json!({"success":true,"tasks":[]}), &[])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_snapshot_cannot_reconcile_a_new_attempt_reusing_the_runtime_task() {
    let mut active = row("running", "running", None);
    let references = reconcile_execution_refs(std::slice::from_ref(&active));
    active.status = Some("cancel_requested".into());
    assert!(references[0].matches(&active));
    active.attempt_no = Some(2);
    assert!(!references[0].matches(&active));
}

#[test]
fn revoked_member_reconciliation_requests_status_without_the_private_report() {
    let mut active = row("cancel_requested", "running", None);
    active.execution_payload = Some(r#"{"origin_context":{"dispatch_role":"member"}}"#.into());
    let initial = reconcile_execution_refs(std::slice::from_ref(&active));
    assert!(initial[0].requested_outcome().is_some());
    active.execution_note =
        Some("Collaboration authorization revoked: issue_or_resource_unavailable".into());
    let revoked = reconcile_execution_refs(std::slice::from_ref(&active));
    assert!(revoked[0].matches(&active));
    assert!(revoked[0].requested_outcome().is_none());
}

#[test]
fn cancellation_requires_a_stopped_runtime_snapshot() {
    assert!(!confirms_stop("completed", true, None));
    assert!(!confirms_stop("running", false, Some("completed")));
    assert!(!confirms_stop("accepted", false, None));
    assert!(!confirms_stop("unknown", false, None));
    assert!(confirms_stop("missing", false, None));
    assert!(confirms_stop("completed", false, None));
    assert!(confirms_stop("idle", false, Some("cancelled")));
}

#[test]
fn the_accepted_lease_uses_the_source_five_minutes() {
    assert_eq!(DEFAULT_LEASE_SECONDS, 300);
    let now = NaiveDateTime::parse_from_str("2026-10-29 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
    let expected =
        NaiveDateTime::parse_from_str("2026-10-29 00:05:00", "%Y-%m-%d %H:%M:%S").unwrap();
    assert_eq!(accepted_lease_expires_at(now), expected);
}

#[test]
fn the_reported_start_rewrites_the_epoch_sentinels() {
    let now = NaiveDateTime::parse_from_str("2026-10-29 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
    let started =
        NaiveDateTime::parse_from_str("2026-10-29 00:00:05", "%Y-%m-%d %H:%M:%S").unwrap();
    let mut execution = row("running", "running", None);
    execution.started_at = Some(started);
    assert_eq!(observed_started_at(&execution, now), started);
    for sentinel in [
        chrono::DateTime::<Utc>::UNIX_EPOCH.naive_utc(),
        chrono::DateTime::<Utc>::UNIX_EPOCH.naive_utc() + chrono::Duration::seconds(1),
    ] {
        execution.started_at = Some(sentinel);
        assert_eq!(observed_started_at(&execution, now), now, "{sentinel}");
    }
    execution.started_at = None;
    assert_eq!(observed_started_at(&execution, now), now);
}

#[test]
fn cancellation_ack_preserves_only_the_current_server_stop() {
    use wegent_project_coordination::project_execution::STALL_NOTE;
    let mut execution = row("cancel_requested", "running", None);
    execution.execution_note = Some(STALL_NOTE.to_owned());
    assert_eq!(execution.stall_note("cancelled"), Some(STALL_NOTE));
    assert_eq!(execution.stop_note("completed"), None);
    execution.execution_note = Some("manual stop".into());
    assert_eq!(execution.stop_note("cancelled"), Some("manual stop"));
    assert_eq!(execution.stall_note("cancelled"), None);
    execution.status = Some("running".into());
    assert_eq!(execution.stop_note("cancelled"), None);
}

#[test]
fn the_stall_snapshot_separates_the_transition_note_from_the_content() {
    let mut execution = row("cancel_requested", "running", Some("stall_timeout"));
    execution.execution_note = Some(String::new());
    assert_eq!(
        cancelled_snapshot_text(&execution),
        (
            CANCELLED_SNAPSHOT_NOTE.to_owned(),
            "Runtime execution stalled".to_owned()
        )
    );
    execution.execution_note = Some("stalled at tool call".into());
    assert_eq!(
        cancelled_snapshot_text(&execution),
        (
            CANCELLED_SNAPSHOT_NOTE.to_owned(),
            "stalled at tool call".to_owned()
        )
    );
    let ordinary = row("cancel_requested", "running", None);
    assert_eq!(
        cancelled_snapshot_text(&ordinary),
        (
            CANCELLED_SNAPSHOT_NOTE.to_owned(),
            CANCELLED_SNAPSHOT_NOTE.to_owned()
        )
    );
}

/// A transaction that records every `execute` statement and its argument count.
#[derive(Clone, Default)]
struct RecordingTransaction {
    statements: Arc<StdMutex<Vec<(String, usize)>>>,
}

impl RecordingTransaction {
    fn statements(&self) -> Vec<(String, usize)> {
        self.statements.lock().unwrap().clone()
    }
}

impl MysqlTransaction for RecordingTransaction {
    async fn execute<S, A>(&mut self, sql: S, args: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        let sql = sql
            .as_ref()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        self.statements.lock().unwrap().push((sql, args.len()));
        Ok(MysqlExecution {
            rows_affected: 1,
            last_insert_id: 0,
        })
    }

    async fn fetch_optional<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        Ok(None)
    }

    async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        Err(MysqlError::RowNotFound)
    }

    fn fetch<'a, S, A, T>(
        &'a mut self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
    where
        S: AsRef<str> + Send + 'a,
        A: MysqlArgs + Send + 'a,
        T: FromMysqlRow + Send + 'a,
    {
        futures_util::stream::empty()
    }

    async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        Ok(Vec::new())
    }
}

#[tokio::test]
async fn cancel_confirmation_has_no_version_predicate() {
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let execution = row("cancel_requested", "running", None);
    confirm_runtime_cancelled(
        &mut transaction,
        &crate::TestActivities,
        &execution,
        requested_at(),
    )
    .await
    .expect("the confirmation runs");
    let statements = recorder.statements();
    let (sql, args) = statements.first().expect("one execution update");
    // The source's `confirm_runtime_cancelled` passes `expected_status` only.
    assert!(sql.contains("WHERE id=? AND status=?"), "{sql}");
    assert!(!sql.contains("AND version=?"), "{sql}");
    // SET status/completed_at/lease/observed_state/observed_at/reason/error,
    // the execution note, then updated_at/id/status; no version argument.
    assert_eq!(*args, 11, "{sql}");
}

#[tokio::test]
async fn a_heartbeat_version_bump_does_not_defeat_the_cancel_confirmation() {
    // The row was read at version 4; a heartbeat advanced it to 5 before the
    // confirmation ran. Because the confirmation's statement carries no
    // version predicate, it still elects the row instead of silently
    // updating zero rows.
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let read_row = row("cancel_requested", "running", None);
    assert_eq!(read_row.version, Some(4));
    confirm_runtime_cancelled(
        &mut transaction,
        &crate::TestActivities,
        &read_row,
        requested_at(),
    )
    .await
    .expect("the confirmation runs");
    let statements = recorder.statements();
    let (sql, _) = statements.first().expect("one execution update");
    assert!(
        !sql.contains("version=?"),
        "a version bump after the read must not defeat the confirmation: {sql}"
    );
    assert!(sql.contains("status=?"), "{sql}");
}

#[tokio::test]
async fn a_snapshot_terminal_keeps_the_version_predicate() {
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let execution = row("running", "running", None);
    transition_terminal(
        &mut transaction,
        &execution,
        "completed",
        "",
        Some("Runtime reconciled"),
        Some(execution.version.unwrap_or(0)),
        None,
        "runtime_succeeded",
        "succeeded",
        requested_at(),
    )
    .await
    .expect("the terminal update runs");
    let statements = recorder.statements();
    let (sql, args) = statements.first().expect("one execution update");
    assert!(sql.contains("AND version=?"), "{sql}");
    // SET (7 + note) + updated_at/id/status/version.
    assert_eq!(*args, 12, "{sql}");
}
