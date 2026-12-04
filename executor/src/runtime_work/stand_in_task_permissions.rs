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

pub(super) fn task_permissions(link: &RuntimeTaskLink) -> Option<StandInTaskPermissions> {
    let handle = &link.runtime_handle;
    let origin = runtime_origin(handle)?;
    let execution = handle
        .get("executionRequest")
        .or_else(|| handle.get("execution_request"))?;
    if link.ephemeral
        || link.parent.is_some()
        || !is_codex_runtime(&link.runtime)
        || !origin["userId"].is_i64()
        || origin["userId"] != execution["user_id"]
        || !origin["deviceId"].is_string()
        || is_git_source(origin)
    {
        return None;
    }

    let eligible = match origin["type"].as_str() {
        Some("stand_in_task") => {
            let delegation = execution.get("standInDelegation")?;
            origin["initiatedBy"] == "stand_in"
                && origin["userId"] == delegation["userId"]
                && origin["sourceTaskId"].is_string()
                && origin["sourceTaskId"] == delegation["sourceTaskId"]
        }
        Some("issue_dispatch" | "connection_work" | "dingtalk_work") => {
            origin["initiatedBy"] == "stand_in"
        }
        Some("stand_in_identity") => origin["initiatedBy"] == "stand_in_identity",
        _ => false,
    };
    if !eligible {
        return None;
    }

    if let Some(value) = handle.get(TASK_PERMISSIONS) {
        return StandInTaskPermissions::deserialize(value).ok();
    }
    Some(StandInTaskPermissions::default())
}
