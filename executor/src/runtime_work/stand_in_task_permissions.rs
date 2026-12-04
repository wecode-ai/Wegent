use serde::Deserialize;
use serde_json::Value;

use crate::protocol::StandInTaskPermissions;

use super::response::RuntimeTaskLink;
use super::util::{is_codex_runtime, runtime_origin};

pub(super) const TASK_PERMISSIONS: &str = "taskPermissions";

fn is_git_source(origin: &Value) -> bool {
    matches!(
        origin["sourceProvider"].as_str(),
        Some("@wegent/dsh-connection-git/github" | "@wegent/dsh-connection-git/gitlab")
    )
}

pub(super) fn explicit_role_task_permissions(role: &Value) -> Option<StandInTaskPermissions> {
    role.get(TASK_PERMISSIONS)
        .filter(|value| !value.is_null())
        .and_then(|value| StandInTaskPermissions::deserialize(value).ok())
}

pub(super) fn is_permission_editable(link: &RuntimeTaskLink) -> bool {
    let handle = &link.runtime_handle;
    let Some(origin) = runtime_origin(handle) else {
        return false;
    };
    let Some(execution) = handle
        .get("executionRequest")
        .or_else(|| handle.get("execution_request"))
    else {
        return false;
    };
    if link.ephemeral
        || link.parent.is_some()
        || !is_codex_runtime(&link.runtime)
        || !origin["userId"].is_i64()
        || origin["userId"] != execution["user_id"]
        || !origin["deviceId"].is_string()
        || is_git_source(origin)
    {
        return false;
    }

    match origin["type"].as_str() {
        Some("stand_in_task") => {
            let Some(delegation) = execution.get("standInDelegation") else {
                return false;
            };
            origin["initiatedBy"] == "stand_in"
                && origin["userId"] == delegation["userId"]
                && origin["sourceTaskId"].is_string()
                && origin["sourceTaskId"] == delegation["sourceTaskId"]
        }
        Some("connection_work" | "dingtalk_work") => origin["initiatedBy"] == "stand_in",
        Some("stand_in_identity") => origin["initiatedBy"] == "stand_in_identity",
        _ => false,
    }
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
    if !is_permission_editable(link) {
        return None;
    }
    if let Some(value) = handle
        .get(TASK_PERMISSIONS)
        .filter(|value| !value.is_null())
    {
        return StandInTaskPermissions::deserialize(value).ok();
    }
    let delegation = execution.get("standInDelegation")?;
    // Existing owner-delegated specialist work always defaulted to read-only.
    // Other stand-in origins (direct assistant chats, connection workers, and
    // source-created tasks) keep their native execution profiles until explicit
    // taskPermissions are configured on the role or task.
    (origin["type"] == "stand_in_task"
        && origin["workId"].is_null()
        && origin["sourceProvider"].is_null()
        && origin["cloudProjectId"].is_null()
        && origin["loopItemId"].is_null()
        && delegation["sourceMessageId"].is_null()
        && origin["roleDelegation"].is_object()
        && origin["roleDelegation"] == delegation["roleDelegation"])
        .then(StandInTaskPermissions::default)
}
