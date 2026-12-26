// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Accept a sequenced Runtime event for the bound execution attempt.

use super::{
    RuntimeIdentity, activity, error_text, event_data, event_seq, execution_lookup, final_text,
    is_collaboration_member, non_binding_runtime_event, record_member_result, reload_execution,
    terminal_status,
};
use crate::ProjectionActivities;
use crate::execution_aggregate::{
    AUTHORIZATION_REVOKED, ExecutionRow, accept_observation, bind_activity_runtime_turn,
    set_automation_run_status, transition_terminal,
};
use crate::project_chat_message::Message;
use brz_mysql::{MysqlResult, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};

/// `handle_runtime_event`: the execution aggregate's acceptance rules and
/// transitions. Returns the elected row when the event was accepted.
pub async fn handle_runtime_event<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    identity: &RuntimeIdentity<'_>,
    messages: &mut Vec<Message>,
) -> MysqlResult<Option<ExecutionRow>> {
    // `handle_runtime_event`'s first rule (`service.py:3243-3248`): thread
    // metadata, Goal and lifecycle notifications can retain the previous
    // request's turn identity while a continuation starts, so they never bind
    // the execution aggregate — even with a valid sequence.
    if non_binding_runtime_event(identity.event_name) {
        return Ok(None);
    }
    // The socket projection calls `handle_runtime_event` with
    // `allow_unsequenced_terminal=False`, so any event without an event
    // sequence is rejected, terminal or not.
    let Some(sequence) = event_seq(identity.payload) else {
        tracing::warn!(
            execution = row.id,
            task = identity.runtime_task_id,
            event = identity.event_name,
            "Rejected Runtime event without sequence"
        );
        return Ok(None);
    };
    if sequence <= row.last_event_seq.unwrap_or(0) {
        return Ok(None);
    }
    if row.is_terminal() || !execution_lookup::matches_claim_turn(row, identity) {
        return Ok(None);
    }
    // After revocation only a terminal parent observation may settle capacity.
    // No further output, tool actions or answer acknowledgements are published.
    if row.authorization_revoked()
        && (identity.event_name == "response.subagent.activity"
            || terminal_status(identity.event_name, identity.payload).is_none())
    {
        return Ok(None);
    }
    if identity.event_name == "response.subagent.activity" {
        // A child activity shares the task's sequence but cannot bind a parent turn.
        let updated = transaction
            .execute(
                "UPDATE loop_item_executions SET last_event_seq=? \
                 WHERE id=? AND version=? AND status IN ('running', 'claimed', 'cancel_requested') \
                 AND last_event_seq < ?",
                (sequence, row.id, row.version.unwrap_or(0), sequence),
            )
            .await?;
        return Ok((updated.rows_affected == 1).then(|| ExecutionRow {
            last_event_seq: Some(sequence),
            ..row.clone()
        }));
    }
    let seq = Some(sequence);
    let now = Utc::now().naive_utc();
    let terminal = terminal_status(identity.event_name, identity.payload);
    let data = event_data(identity.payload);
    let (status, error, note, reason, observed_state) = match terminal {
        Some("completed") => (
            "completed",
            String::new(),
            final_text(identity.payload),
            "runtime_succeeded",
            "succeeded",
        ),
        Some("failed") if row.status_or_empty() != "cancel_requested" => {
            let value = identity
                .payload
                .get("error")
                .or_else(|| data.and_then(|data| data.get("error")))
                .cloned()
                .unwrap_or_else(|| json!("Runtime task ended with failed"));
            (
                "failed",
                error_text(&value),
                None,
                "runtime_failed",
                "failed",
            )
        }
        Some(_) => {
            let value = identity
                .payload
                .get("error")
                .or_else(|| data.and_then(|data| data.get("error")));
            let error = value.map(error_text).unwrap_or_default();
            (
                "cancelled",
                error.clone(),
                (!error.is_empty()).then_some(error),
                "runtime_cancelled",
                "cancelled",
            )
        }
        None => {
            let origin = activity::execution_origin_context(row);
            let answer = origin
                .get("human_request_id")
                .and_then(Value::as_str)
                .zip(
                    origin
                        .get("comment_trigger_message_id")
                        .and_then(Value::as_str),
                )
                .filter(|(_, message)| {
                    activity::client_message_id(identity.payload) == Some(*message)
                });
            let locked_issue = if answer.is_some() {
                if let Some(issue_id) = row.loop_item_id.as_deref() {
                    crate::project_store::locked(transaction, "task", issue_id).await?
                } else {
                    None
                }
            } else {
                None
            };
            let updated = accept_observation(transaction, row, sequence, now).await?;
            if updated != 1 {
                return Ok(None);
            }
            // Streaming updates after the first running observation only need
            // the status projection. Do not process the event snapshot again.
            let first_start = (row.observed_state.as_deref() != Some("running")
                || row.last_event_seq.unwrap_or_default() == 0)
                .then(|| row.observed_start(now));
            set_automation_run_status(
                transaction,
                row.automation_run_id.as_deref(),
                "running",
                first_start,
            )
            .await?;
            let turn_id = identity
                .payload
                .get("subtaskId")
                .or_else(|| identity.payload.get("subtask_id"))
                .and_then(Value::as_str);
            bind_activity_runtime_turn(transaction, row, turn_id).await?;
            if let Some((request, message)) = answer
                && let Some(issue) = locked_issue.filter(|issue| {
                    Some(issue.cloud_project_id.as_str()) == row.cloud_project_id.as_deref()
                })
            {
                crate::project_chat_message::settle_human_reply(
                    transaction,
                    issue,
                    request,
                    message,
                )
                .await?;
            }
            return Ok(Some(ExecutionRow {
                status: Some(if row.status_or_empty() == "cancel_requested" {
                    "cancel_requested".to_owned()
                } else {
                    "running".to_owned()
                }),
                version: row.version.map(|version| version + 1),
                last_event_seq: seq,
                started_at: Some(row.observed_start(now)),
                ..row.clone()
            }));
        }
    };
    let Some(locked) = reload_execution(transaction, row.id).await? else {
        return Ok(None);
    };
    if !execution_lookup::can_finish_lookup(row, &locked) {
        return Ok(None);
    }
    let row = &locked;
    let revoked = row.authorization_revoked();
    let (status, error, note, reason, observed_state) = if revoked {
        let observed = if terminal == Some("failed") {
            "failed"
        } else {
            observed_state
        };
        (
            "cancelled",
            String::new(),
            None,
            AUTHORIZATION_REVOKED,
            observed,
        )
    } else if let Some(stall) = row.stall_note(status) {
        (
            status,
            stall.to_owned(),
            Some(stall.to_owned()),
            "stall_timeout",
            observed_state,
        )
    } else {
        (status, error, note, reason, observed_state)
    };
    if !revoked && activity::linked_activity(transaction, row).await?.is_none() {
        activity::open_runtime_activity(transaction, activities, row).await?;
    }
    let updated = transition_terminal(
        transaction,
        row,
        status,
        &error,
        note.as_deref(),
        Some(row.version.unwrap_or(0)),
        seq,
        reason,
        observed_state,
        now,
    )
    .await?;
    if updated != 1 {
        return Ok(None);
    }
    if matches!(status, "failed" | "cancelled") {
        row.restore_manager_question(transaction).await?;
    }
    if status == "completed" && is_collaboration_member(row) {
        record_member_result(transaction, row.id, note.as_deref().unwrap_or_default()).await?;
    }
    let run_status = match status {
        "completed" => "succeeded",
        "failed" => "failed",
        _ => "cancelled",
    };
    set_automation_run_status(
        transaction,
        row.automation_run_id.as_deref(),
        run_status,
        None,
    )
    .await?;
    *messages = activity::finish_runtime_activity(
        transaction,
        activities,
        row,
        status,
        note.as_deref().unwrap_or(&error),
        seq,
        None,
    )
    .await?;
    Ok(Some(ExecutionRow {
        status: Some(status.to_owned()),
        observed_state: Some(observed_state.to_owned()),
        termination_reason: Some(reason.to_owned()),
        version: row.version.map(|version| version + 1),
        last_event_seq: seq,
        ..row.clone()
    }))
}
