//! Terminal result identity shared by the Runtime store and delivery handler.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::response::RuntimeTaskLink;

pub(crate) fn completion_generation(handle: &Value) -> Value {
    let request = &handle["executionRequest"];
    json!({"nativeTurnId":handle["lastTurnId"],
        "commandId":request["runtime_command_id"],
        "clientUserMessageId":request["client_user_message_id"],
        "userId":request["user_id"],"sourceTaskId":handle["origin"]["sourceTaskId"],
        "delegation":request["standInDelegation"],"reportTo":request["standInReportTo"]})
}

pub(crate) fn stand_in_result_command(
    child: &RuntimeTaskLink,
    completed: i64,
    status: &str,
) -> String {
    format!(
        "stand-in-result:{:x}",
        Sha256::digest(
            json!([
                child.local_task_id,
                completed,
                status,
                completion_generation(&child.runtime_handle)
            ])
            .to_string()
            .as_bytes()
        )
    )
}

pub(crate) fn is_stand_in_result_command(command: &Value) -> bool {
    command.as_str().is_some_and(|id| {
        id.starts_with("stand-in-result:") || id.starts_with("stand-in-role-result:")
    })
}

pub(crate) fn stand_in_result_completion(child: &RuntimeTaskLink) -> Option<(&str, i64)> {
    let recorded = &child.runtime_handle["standInResult"];
    let (status, completed) = if let Some(status) = recorded["status"].as_str() {
        // A newer command can exist before Codex publishes its next native turn ID.
        if recorded["generation"] != completion_generation(&child.runtime_handle) {
            return None;
        }
        (status, recorded["completedAt"].as_i64()?)
    } else {
        (child.status.as_str(), child.completed_at?)
    };
    // Reporting a stopped connection task would start a new assistant turn.
    match (status, child.runtime_handle["origin"]["type"].as_str()) {
        ("cancelled", Some("connection_work" | "dingtalk_work")) => None,
        ("done" | "failed" | "cancelled", _) => Some((status, completed)),
        _ => None,
    }
}

pub(super) fn has_result_recipient(link: &RuntimeTaskLink) -> bool {
    let request = &link.runtime_handle["executionRequest"];
    link.runtime_handle["origin"]["type"] == "stand_in_task"
        || request["standInDelegation"].is_object()
        || request["standInReportTo"].is_object()
}

// Immediate reports keep newest-first ordering. Future checks sort after all
// reports by ascending due time so a batch never visits the deferred suffix.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum PendingAt {
    Immediate(std::cmp::Reverse<i64>),
    FollowUp(i64),
}

pub(super) fn pending_updated_at(task: &RuntimeTaskLink) -> Option<PendingAt> {
    let origin = &task.runtime_handle["origin"];
    let result = &task.runtime_handle["standInResult"];
    // Responsibility reviews have no parent conversation. Their completion goes
    // through the coordinator work-state event, never through the reply queue.
    if origin["planningEvent"].is_string() && origin["sourceTaskId"].is_null() {
        return None;
    }
    if (result["reportOnly"] == true && !result["followUpAt"].is_i64())
        || task.status == "archived"
        || task.interaction_status.is_some()
        || crate::task_runtime::memory_policy::isolated_review_tools(origin).is_some()
        || !has_result_recipient(task)
    {
        return None;
    }
    let (status, completed) = stand_in_result_completion(task)?;
    if let Some(at) = result["followUpAt"].as_i64() {
        return Some(PendingAt::FollowUp(at));
    }
    (task.runtime_handle["standInResultReceipt"]
        != stand_in_result_command(task, completed, status))
    .then_some(PendingAt::Immediate(std::cmp::Reverse(task.updated_at)))
}

pub(super) fn delivery_snapshot(task: &RuntimeTaskLink) -> RuntimeTaskLink {
    let handle = &task.runtime_handle;
    let saved = &handle["executionRequest"];
    task.with_runtime_handle(json!({
        "origin":handle["origin"],
        "standInResult":handle["standInResult"],
        "standInResultReceipt":handle["standInResultReceipt"],
        "lastTurnId":handle["lastTurnId"],
        "executionRequest":{
            "runtime_command_id":saved["runtime_command_id"],
            "client_user_message_id":saved["client_user_message_id"],
            "user_id":saved["user_id"],
            "standInDelegation":saved["standInDelegation"],
            "standInReportTo":saved["standInReportTo"]
        }
    }))
}
