//! The Issue parent retains the authority established by a verified dispatch.
//! An individual direct assignment carries its own immutable membership.
use super::super::stand_in_execution::{assignment_wake_command, latest_issue_assignment};
use super::super::stand_in_proposal_continuations::ISSUE_COORDINATION_COMMAND;
use super::*;

fn operations(scope: Value) -> Value {
    json!({"scope":scope,"operations":["status","continue"]})
}

/// Only the host stamps an owner command or an authenticated assignment wake.
/// Old direct assignments may be selected lazily, without a migration or a
/// scan of the entire conversation. A later result cannot widen the cutoff.
pub(in crate::runtime_work::handler) fn retain_issue_coordination_grant(
    handle: &mut Value,
    request: &ExecutionRequest,
) {
    let Some(command) = request
        .extra
        .get(ISSUE_COORDINATION_COMMAND)
        .and_then(Value::as_str)
    else {
        return;
    };
    if request
        .extra
        .get("runtime_command_id")
        .and_then(Value::as_str)
        != Some(command)
        || request
            .extra
            .get("standInRoleResultRoot")
            .is_some_and(Value::is_string)
        || handle[ISSUE_GRANT]["command"] == command
    {
        return;
    }
    if let Some(scope) = request
        .extra
        .get("origin")
        .and_then(issue_coordination_scope)
    {
        let mut grant = operations(scope);
        grant["command"] = json!(command);
        grant["historyThrough"] = json!(chrono::Utc::now().to_rfc3339());
        handle[ISSUE_GRANT] = grant;
    }
}

pub(super) fn trusted_issue_dispatch(actor: &RuntimeTaskLink, caller: Option<&str>) -> bool {
    caller.is_some_and(|command| {
        continuation::matches_delegation_command(actor, caller, true)
            && actor.runtime_handle["executionRequest"][ISSUE_COORDINATION_COMMAND] == command
            && issue_coordination_scope(&actor.runtime_handle["origin"]).is_some()
    })
}

// An assignment may authorize coordination without authorizing a new repository.
// A direct owner message has its own stamped command, even on an older Issue.
pub(super) fn trusted_ci_dispatch(
    actor: &RuntimeTaskLink,
    caller: Option<&str>,
    issue: &Value,
) -> bool {
    if !trusted_issue_dispatch(actor, caller) {
        return false;
    }
    let origin = &actor.runtime_handle["origin"];
    let request = &actor.runtime_handle["executionRequest"];
    let wake = assignment_wake_command(&actor.local_task_id, &origin["humanAssignmentId"]);
    if caller != Some(&wake) || origin["trigger"] == "manual" {
        return request.get("standInAutomatic").is_none() && request["source"]["source"] != "im";
    }
    origin["trigger"] == "assignment"
        && origin["assignedByOwner"] == true
        && latest_issue_assignment(issue).is_some_and(|last| {
            last["by_user_id"].is_i64() && last["by_user_id"] == origin["userId"]
        })
}

pub(super) fn trusted_task_grant(
    actor: &RuntimeTaskLink,
    caller: Option<&str>,
    id: &str,
) -> Option<Value> {
    if !trusted_issue_dispatch(actor, caller) {
        return None;
    }
    let mut grant = operations(issue_coordination_scope(&actor.runtime_handle["origin"])?);
    grant["taskId"] = json!(id);
    Some(grant)
}

pub(super) fn latest_assignment_start(issue: &Value) -> Option<&str> {
    latest_issue_assignment(issue)
        .and_then(|last| last["at"].as_str())
        .or_else(|| issue["metadata"]["assigned_at"].as_str())
}

/// Only a live, verified assignment can place an unbound task inside the
/// parent's existing history window. Never move the dispatch cutoff on a result.
pub(super) fn history_authority(actor: &RuntimeTaskLink, issue: &Value) -> Value {
    let mut grant = actor.runtime_handle[ISSUE_GRANT].clone();
    if let Some(start) = latest_assignment_start(issue).filter(|_| grant["command"].is_string()) {
        grant["historyFrom"] = Value::String(start.to_owned());
    }
    grant
}

pub(super) fn result_task_grant(
    actor: &RuntimeTaskLink,
    id: &str,
    intent: &Value,
) -> Result<Value, AppIpcError> {
    let scope = issue_coordination_scope(&actor.runtime_handle["origin"]).ok_or_else(denied)?;
    if actor.runtime_handle[ISSUE_GRANT]["scope"] != scope {
        return Err(denied());
    }
    // A result cannot replace an existing membership or add operations.
    if let Some(existing) = intent[ISSUE_GRANT]
        .get("coordination")
        .filter(|value| !value.is_null())
    {
        return (existing["scope"] == scope && existing["taskId"] == id)
            .then(|| existing.clone())
            .ok_or_else(denied);
    }
    let mut grant =
        json!({"scope":scope,"operations":actor.runtime_handle[ISSUE_GRANT]["operations"]});
    grant["taskId"] = json!(id);
    Ok(grant)
}

pub(super) fn bind_task_grant(
    intent: &mut Value,
    user: i64,
    source: &str,
    root: &str,
    binding: Value,
) -> Result<(), AppIpcError> {
    if intent.get(OWNER_GRANT).is_some()
        || intent["roleDelegation"]["ancestors"] != json!([source])
        || intent["roleDelegation"]["team"] == true
    {
        return Err(denied());
    }
    if let Some(grant) = intent.get(ISSUE_GRANT) {
        if grant["userId"] != user || grant["rootTaskId"] != source || grant["root"] != root {
            return Err(denied());
        }
        // Even a new owner command cannot reassign or widen a bound specialist.
        let existing = &grant["coordination"];
        if !existing.is_null() {
            return (existing["scope"] == binding["scope"]
                && existing["taskId"] == binding["taskId"])
                .then_some(())
                .ok_or_else(denied);
        }
    } else {
        intent[ISSUE_GRANT] = json!({"userId":user,"rootTaskId":source,"root":root});
    }
    intent[ISSUE_GRANT]["coordination"] = binding;
    Ok(())
}
