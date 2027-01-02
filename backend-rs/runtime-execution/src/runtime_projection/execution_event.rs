// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Accept a sequenced Runtime event for the bound execution attempt.

use super::{
    IssueEvent, RuntimeIdentity, activity, error_text, event_data, event_seq, execution_lookup,
    is_collaboration_member, non_binding_runtime_event, reload_execution, terminal_status,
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
use std::borrow::Cow;

pub(crate) async fn record_member_result(
    tx: &mut impl MysqlTransaction,
    row: &ExecutionRow,
    result: &str,
) -> MysqlResult<()> {
    wegent_project_coordination::project_store::save_member_result(
        tx,
        row.cloud_project_id.as_deref().unwrap_or_default(),
        row.loop_item_id.as_deref().unwrap_or_default(),
        row.id,
        result,
    )
    .await
}

// Tool-first runtimes may have no response.created before the first work.
pub(super) fn starts_dispatch(
    message: &Message,
    data: Option<&serde_json::Map<String, Value>>,
) -> bool {
    message.status == "pending"
        && super::activity_preview::is_dispatch(&message.metadata.0)
        && data
            .and_then(|data| data.get("block"))
            .is_some_and(is_output_block)
}

fn is_output_block(block: &Value) -> bool {
    match block["type"].as_str() {
        Some("tool") => {
            block["id"].as_str().is_some_and(|id| !id.is_empty())
                && block["tool_name"].as_str().is_some_and(|name| {
                    !matches!(name, "" | "runtime_reconnecting" | "context_compaction")
                })
        }
        Some("text") => {
            block["process_kind"] == "assistant_message"
                && block["content"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
        }
        _ => false,
    }
}

fn first_runtime_output(
    intent: &mut Value,
    id: i64,
    event: &str,
    data: Option<&serde_json::Map<String, Value>>,
) -> Option<MysqlResult<String>> {
    use wegent_project_coordination::project_execution::progress;
    if progress::has_output(&intent["origin_context"], id)
        || !matches!(
            intent["origin_context"]["dispatch_role"].as_str(),
            Some("member" | "manager")
        )
    {
        return None;
    }
    let data = data?;
    let text = |key: &str| {
        data.get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    };
    let meaningful = match event {
        "response.output_text.delta" | "response.refusal.delta" => text("delta"),
        "response.output_text.done" => text("text") || text("value") || text("output_text"),
        "response.block.created" => data.get("block").is_some_and(is_output_block),
        _ => false,
    };
    if !meaningful {
        return None;
    }
    intent["origin_context"]["runtime_output_execution_id"] = json!(id);
    Some(wegent_project_coordination::project_execution::dispatch::encode(intent))
}

#[test]
fn output_evidence_is_once_per_attempt_and_never_derived_from_liveness() {
    let mut intent = json!({"origin_context":{"dispatch_role":"member"}});
    for (event, data) in [
        ("response.created", json!({})),
        ("response.output_text.delta", json!({"delta":"  "})),
        (
            "response.block.created",
            json!({"block":{"type":"text","process_kind":"status","content":"starting"}}),
        ),
    ] {
        assert!(first_runtime_output(&mut intent, 7, event, data.as_object()).is_none());
    }
    for name in ["runtime_reconnecting", "context_compaction"] {
        let status = json!({"block":{"type":"tool","id":"status","tool_name":name}});
        assert!(
            first_runtime_output(&mut intent, 7, "response.block.created", status.as_object())
                .is_none()
        );
    }
    let output = json!({"delta":"verified"});
    let event = "response.output_text.delta";
    assert!(first_runtime_output(&mut intent, 7, event, output.as_object()).is_some());
    assert!(first_runtime_output(&mut intent, 7, event, output.as_object()).is_none());
    assert!(first_runtime_output(&mut intent, 8, event, output.as_object()).is_some());
    assert_eq!(intent["origin_context"]["runtime_output_execution_id"], 8);
}

/// `handle_runtime_event`: the execution aggregate's acceptance rules and
/// transitions. Returns the elected row when the event was accepted.
pub async fn handle_runtime_event<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    identity: &RuntimeIdentity<'_>,
    messages: &mut Vec<Message>,
) -> MysqlResult<Option<ExecutionRow>> {
    accept_runtime_event(
        transaction,
        activities,
        row,
        &identity.for_issue(),
        messages,
        None,
    )
    .await
}

pub(super) async fn accept_runtime_event<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    row: &ExecutionRow,
    identity: &IssueEvent<'_>,
    messages: &mut Vec<Message>,
    decoded: Option<Value>,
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
            identity.final_text().map(Cow::Borrowed),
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
                (!error.is_empty()).then_some(Cow::Owned(error)),
                "runtime_cancelled",
                "cancelled",
            )
        }
        None => {
            let mut intent = decoded.unwrap_or_else(|| super::execution_intent(row));
            let first_output =
                if wegent_project_coordination::project_execution::progress::can_record_output(
                    &intent,
                    row.execution_payload.as_ref().map_or(0, String::len),
                ) {
                    first_runtime_output(&mut intent, row.id, identity.event_name, data)
                        .transpose()?
                } else {
                    None
                };
            let origin = &intent["origin_context"];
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
            // Same guarded update as the event sequence. No public message,
            // extra transaction, or copy of the tool arguments is required.
            let updated = accept_observation(
                transaction,
                row,
                sequence,
                now,
                first_output.as_deref(),
                &intent,
            )
            .await?;
            if updated != 1 {
                return Ok(None);
            }
            // Streaming updates after the first running observation only need
            // the status projection. Do not process the event snapshot again.
            let first_start = (row.observed_state.as_deref() != Some("running")
                || row.last_event_seq.unwrap_or_default() == 0)
                .then(|| row.observed_start(now));
            let streaming = super::activity_preview::is_dispatch(origin)
                && matches!(
                    identity.event_name,
                    "response.output_text.delta" | "response.refusal.delta"
                );
            if !streaming || first_start.is_some() {
                set_automation_run_status(
                    transaction,
                    row.automation_run_id.as_deref(),
                    "running",
                    first_start,
                )
                .await?;
            }
            if !streaming || first_start.is_some() || first_output.is_some() {
                let turn_id = identity
                    .payload
                    .get("subtaskId")
                    .or_else(|| identity.payload.get("subtask_id"))
                    .and_then(Value::as_str);
                bind_activity_runtime_turn(transaction, row, turn_id).await?;
            }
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
            let mut accepted = row.clone();
            if first_output.is_some() {
                accepted.execution_payload = first_output;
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
                ..accepted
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
            Some(Cow::Borrowed(stall)),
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
        record_member_result(transaction, row, note.as_deref().unwrap_or_default()).await?;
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
        note.as_deref()
            .or_else(|| (!error.is_empty()).then_some(error.as_str())),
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
