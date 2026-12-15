// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Explicit public Issue comment results, independent of the native transcript.

use brz_mysql::{MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::{project_authority, project_store};

use super::{
    ExecutionRow, Message, Projected, RuntimeIdentity, activity, final_text, projected_view,
};

const PUBLIC_REPLY: &str = "public_execution_reply";

pub(super) fn is_public_completion(
    user_id: i64,
    device_id: &str,
    execution: &ExecutionRow,
    identity: &RuntimeIdentity<'_>,
    message: &Message,
) -> bool {
    if identity.event_name != "response.completed"
        || !identity.payload["conversationContext"].is_null()
        || execution.status_or_empty() != "completed"
        || execution.executor_owner_user_id != Some(user_id)
        || execution.runtime_device_id.as_deref() != Some(device_id)
        || execution.runtime_task_id.as_deref() != Some(identity.runtime_task_id.as_str())
        || !matches_execution_turn(identity.payload, execution)
    {
        return false;
    }
    let origin = activity::execution_origin_context(execution);
    let Some(trigger) = origin
        .get("comment_trigger_message_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    execution.execution_scope.as_deref() == Some(format!("comment:{trigger}").as_str())
        && activity::client_message_id(identity.payload) == Some(trigger)
        && message.trigger_message_id == trigger
        && message.sender_type == "agent"
        && message.status == "completed"
        && !activity::is_subagent_activity(message)
        && execution.cloud_project_id.as_deref() == Some(message.project_id.as_str())
        && execution.loop_item_id.as_deref() == Some(message.task_id.as_str())
        && execution.agent_id.as_deref() == Some(message.agent_id.as_str())
        && message.runtime_device_id == device_id
        && message.runtime_task_id == identity.runtime_task_id
        && activity::raw_execution_id_matches(message, execution.id)
}

fn matches_execution_turn(payload: &Value, execution: &ExecutionRow) -> bool {
    let expected = activity::execution_runtime_turn_id(execution);
    let Some(turn) = activity::runtime_turn_id(payload) else {
        return false;
    };
    match payload.pointer("/data/requestTurnId") {
        Some(request_turn) => {
            request_turn.as_str() == Some(expected.as_str())
                && payload.pointer("/data/turnId").and_then(Value::as_str) == Some(turn)
        }
        None => turn == expected,
    }
}

async fn currently_authorized(
    tx: &mut impl MysqlTransaction,
    execution: &ExecutionRow,
    message: &Message,
) -> MysqlResult<bool> {
    let Some(assigner) = execution.assigner_user_id else {
        return Ok(false);
    };
    let Some(issue) = project_store::get_on(&mut &mut *tx, "task", &message.task_id).await? else {
        return Ok(false);
    };
    let Ok(access) =
        project_authority::execution_access_on(&mut &mut *tx, &message.project_id, assigner).await
    else {
        return Ok(false);
    };
    Ok(project_authority::require_issue_with_priority_on(
        &mut &mut *tx,
        &access.project,
        &issue,
        assigner,
        access.priority,
    )
    .await
    .is_ok())
}

pub(super) async fn record(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    device_id: &str,
    execution: &ExecutionRow,
    identity: &RuntimeIdentity<'_>,
    projected: &mut Projected,
) -> MysqlResult<()> {
    let Some((message, _)) = projected.terminal_activity.as_mut() else {
        return Ok(());
    };
    let skipped = |reason: &'static str| {
        if identity.event_name == "response.completed" && !message.trigger_message_id.is_empty() {
            tracing::info!(
                execution_id = execution.id,
                activity_id = message.id,
                reason,
                "Issue public reply skipped"
            );
        }
    };
    if !is_public_completion(user_id, device_id, execution, identity, message) {
        skipped("identity_or_scope");
        return Ok(());
    }
    let Some(text) = final_text(identity.payload).filter(|text| !text.trim().is_empty()) else {
        skipped("empty_final_text");
        return Ok(());
    };
    if !currently_authorized(tx, execution, message).await? {
        skipped("authorization");
        return Ok(());
    }
    // Compatibility replay can change the general activity text. The public
    // projection owns its own text so it never depends on that replay.
    tx.execute(
        "UPDATE project_chat_messages SET metadata=JSON_SET(metadata, '$.public_execution_reply', ?) WHERE id=?",
        (text.as_str(), message.id),
    )
    .await?;
    message.metadata.0[PUBLIC_REPLY] = json!(text);
    projected.message = projected_view(message);
    Ok(())
}
