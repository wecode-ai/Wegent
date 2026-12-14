use serde::Deserialize;

use crate::protocol::StandInTaskPermissions;

use super::response::RuntimeTaskLink;
use super::util::{is_codex_runtime, runtime_origin};

pub(super) const TASK_PERMISSIONS: &str = "taskPermissions";
pub(super) const TASK_PERMISSION_REVISION: &str = "taskPermissionRevision";

pub(super) fn task_permission_revision(link: &RuntimeTaskLink) -> Option<uuid::Uuid> {
    match link.runtime_handle.get(TASK_PERMISSION_REVISION) {
        Some(value) => uuid::Uuid::parse_str(value.as_str()?).ok(),
        None => Some(uuid::Uuid::nil()),
    }
}

pub(super) fn save_task_permissions(
    link: &mut RuntimeTaskLink,
    permissions: StandInTaskPermissions,
    revision: uuid::Uuid,
) {
    link.runtime_handle[TASK_PERMISSIONS] = serde_json::json!(permissions);
    link.runtime_handle[TASK_PERMISSION_REVISION] = serde_json::json!(revision.to_string());
}

pub(super) fn task_permissions(link: &RuntimeTaskLink) -> Option<StandInTaskPermissions> {
    task_permission_state(link).0
}

// Report the policy requirement even when the grant was never stored or cannot be decoded.
pub(super) fn task_permission_state(
    link: &RuntimeTaskLink,
) -> (Option<StandInTaskPermissions>, bool) {
    let saved = link.runtime_handle.get(TASK_PERMISSIONS);
    let handle = &link.runtime_handle;
    let origin = runtime_origin(handle);
    let execution = handle
        .get("executionRequest")
        .or_else(|| handle.get("execution_request"));
    let policy_required = saved.is_some()
        || origin.is_some_and(|origin| {
            origin["type"] == "stand_in_task"
                && origin["initiatedBy"] == "stand_in"
                && (origin["roleDelegation"].is_object() || origin["askBeforeAct"] == true)
        });
    let Some((origin, execution)) = origin.zip(execution) else {
        return (None, policy_required);
    };
    if origin["type"] == "stand_in_schedule" && saved.is_some() {
        use crate::protocol::{StandInCommandApproval, StandInPermissionMode};

        let schedule = &execution["standInSchedule"];
        let permissions = saved
            .and_then(|value| StandInTaskPermissions::deserialize(value).ok())
            .filter(|permissions| {
                !link.ephemeral
                    && link.parent.is_none()
                    && origin["initiatedBy"] == "stand_in"
                    && origin["askBeforeAct"] == true
                    && origin["deviceId"].is_string()
                    && origin["userId"].is_i64()
                    && origin["userId"] == execution["user_id"]
                    && origin["userId"] == schedule["userId"]
                    && origin["standInId"].is_string()
                    && origin["standInId"] == schedule["roleId"]
                    && origin["automationId"].is_string()
                    && origin["automationId"] == schedule["id"]
                    && schedule["runId"].is_string()
                    && schedule["askBeforeAct"] == true
                    && schedule["continuation"] == false
                    && task_permission_revision(link).is_some_and(|revision| !revision.is_nil())
                    && permissions.permission_mode == StandInPermissionMode::ReadOnly
                    && permissions.command_approval == Some(StandInCommandApproval::Manual)
            });
        return (permissions, true);
    }
    if super::conversation_sessions::is_stand_in_issue_origin(origin) {
        let permissions = saved.and_then(|value| StandInTaskPermissions::deserialize(value).ok());
        return (permissions, policy_required);
    }
    let Some(delegation) = owner_delegation(link, origin, execution) else {
        return (None, policy_required);
    };
    let role = origin["roleDelegation"].is_object();
    let project_bound = !origin["cloudProjectId"].is_null();
    let policy_required = policy_required || project_bound || delegation["askBeforeAct"] == true;
    if origin["roleDelegation"] != delegation["roleDelegation"] {
        return (None, policy_required);
    }

    if project_bound
        && (!matches!(origin["projectStore"].as_str(), Some("local" | "cloud"))
            || origin["cloudProjectId"].as_str().is_none_or(str::is_empty)
            || !crate::task_runtime::personal_stand_in::supports_task_derivation(origin))
    {
        return (None, policy_required);
    }
    let permissions = match saved {
        Some(value) => StandInTaskPermissions::deserialize(value).ok(),
        // Existing Codex specialist work was created with the read-only policy.
        None if role && !project_bound && is_codex_runtime(&link.runtime) => {
            Some(StandInTaskPermissions::default())
        }
        None => None,
    };
    (permissions, policy_required)
}

fn owner_delegation<'a>(
    link: &RuntimeTaskLink,
    origin: &serde_json::Value,
    execution: &'a serde_json::Value,
) -> Option<&'a serde_json::Value> {
    let delegation = execution.get("standInDelegation")?;
    if link.ephemeral
        || link.parent.is_some()
        || origin["type"] != "stand_in_task"
        || origin["initiatedBy"] != "stand_in"
        || !origin["userId"].is_i64()
        || origin["userId"] != execution["user_id"]
        || origin["userId"] != delegation["userId"]
        || !origin["deviceId"].is_string()
        || !origin["sourceTaskId"].is_string()
        || origin["sourceTaskId"] != delegation["sourceTaskId"]
        || !origin["workId"].is_null()
        || !origin["sourceProvider"].is_null()
        || !origin["loopItemId"].is_null()
        || !delegation["sourceMessageId"].is_null()
    {
        return None;
    }

    Some(delegation)
}
