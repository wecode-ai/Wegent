use serde::Deserialize;

use crate::protocol::StandInTaskPermissions;

use super::response::RuntimeTaskLink;
use super::util::{is_codex_runtime, runtime_origin};

pub(super) const TASK_PERMISSIONS: &str = "taskPermissions";
pub(super) const ASSISTANT_CHILD_CREATION: &str = "assistantChildCreation";
pub(super) const ASSISTANT_CHILD_INITIAL: &str = "assistantChildInitial";

pub(super) fn assistant_child_of(
    child: &RuntimeTaskLink,
    parent: &RuntimeTaskLink,
    device: &str,
) -> bool {
    let origin = &child.runtime_handle["origin"];
    child.runtime_handle[ASSISTANT_CHILD_CREATION] == true
        && origin["sourceTaskId"] == parent.local_task_id
        && origin["userId"] == parent.runtime_handle["origin"]["userId"]
        && task_permissions(child).is_some()
        && origin["deviceId"] == device
        && crate::workbench_control::is_assistant_creation_delegation(
            origin,
            &child.runtime_handle["executionRequest"]["standInDelegation"],
            true,
        )
        && assistant_child_creation_allowed(parent, device)
}

pub(super) fn assistant_child_initial_authorized(
    child: &RuntimeTaskLink,
    parent: &RuntimeTaskLink,
    device: &str,
) -> bool {
    assistant_child_of(child, parent, device)
        && assistant_child_creation_allowed(child, device)
        && task_permissions(child) == task_permissions(parent)
}

pub(super) fn assistant_child_creation_allowed(link: &RuntimeTaskLink, device: &str) -> bool {
    let handle = &link.runtime_handle;
    let origin = &handle["origin"];
    let delegation = &handle["executionRequest"]["standInDelegation"];
    origin["deviceId"] == device
        && !matches!(link.status.as_str(), "archived" | "cancelled")
        && crate::workbench_control::is_assistant_creation_delegation(
            origin,
            delegation,
            handle[ASSISTANT_CHILD_CREATION] == true,
        )
}

pub(super) fn task_permissions(link: &RuntimeTaskLink) -> Option<StandInTaskPermissions> {
    let handle = &link.runtime_handle;
    let origin = runtime_origin(handle)?;
    let execution = handle
        .get("executionRequest")
        .or_else(|| handle.get("execution_request"))?;
    if super::conversation_sessions::is_stand_in_issue_origin(origin) {
        return StandInTaskPermissions::deserialize(handle.get(TASK_PERMISSIONS)?).ok();
    }
    let delegation = execution.get("standInDelegation")?;
    if link.ephemeral
        || link.parent.is_some()
        || !is_codex_runtime(&link.runtime)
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
        || !origin["cloudProjectId"].is_null()
        || !origin["loopItemId"].is_null()
        || !delegation["sourceMessageId"].is_null()
    {
        return None;
    }

    if let Some(value) = handle.get(TASK_PERMISSIONS) {
        return StandInTaskPermissions::deserialize(value).ok();
    }
    // Existing specialist work was always created with the read-only policy.
    (origin["roleDelegation"].is_object()
        && origin["roleDelegation"] == delegation["roleDelegation"])
        .then(StandInTaskPermissions::default)
}
