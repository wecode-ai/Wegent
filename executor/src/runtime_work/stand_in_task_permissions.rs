use serde::Deserialize;
use serde_json::Value;

use crate::protocol::StandInTaskPermissions;

use super::response::RuntimeTaskLink;
use super::util::{is_codex_runtime, runtime_origin};

pub(super) const TASK_PERMISSIONS: &str = "taskPermissions";
pub(super) const ASSISTANT_CHILD_CREATION: &str = "assistantChildCreation";
pub(super) const ASSISTANT_CHILD_INITIAL: &str = "assistantChildInitial";
pub(in crate::runtime_work) const ASSISTANT_CHILD_SCOPE: &str = "assistantChildScope";
pub(super) const ASSISTANT_CHILD_POLICY: &str = "assistantChildPolicy";

pub(in crate::runtime_work) fn assistant_child_parent(link: &RuntimeTaskLink) -> Option<&str> {
    if link.runtime_handle[ASSISTANT_CHILD_CREATION] != true {
        return None;
    }
    let origin = &link.runtime_handle["origin"];
    origin[ASSISTANT_CHILD_SCOPE]["parentTaskId"]
        .as_str()
        .or_else(|| origin["sourceTaskId"].as_str())
}

pub(in crate::runtime_work) fn assistant_scope_root(origin: &Value) -> Option<&str> {
    origin[ASSISTANT_CHILD_SCOPE]["rootTaskId"].as_str()
}

pub(super) fn assistant_source_accepts_children(origin: &Value, saved: &Value, task: &str) -> bool {
    let has_stand_in = origin["initiatedBy"] == "stand_in";
    if !origin["dispatchRole"].is_null() || !origin["dispatch_role"].is_null() {
        return false;
    }
    match origin["type"].as_str() {
        Some("issue_dispatch") => {
            has_stand_in
                && origin["runtimeTaskId"] == task
                && origin["standInId"].is_string()
                && origin["loopItemId"].is_string()
                && (origin["cloudProjectId"].is_string() || origin["projectStore"] == "independent")
        }
        Some("connection_work" | "dingtalk_work") => {
            has_stand_in
                && origin["standInId"].is_string()
                && origin["workId"].is_string()
                && saved["standInSourceBindings"]
                    .as_array()
                    .is_some_and(|rows| !rows.is_empty())
        }
        Some("stand_in_schedule") => {
            has_stand_in
                && origin["memoryReview"] != true
                && origin["weeklyReview"] != true
                && saved["standInSchedule"].is_object()
        }
        Some("stand_in_task") => {
            has_stand_in
                && origin["standInId"].is_string()
                && origin["sourceTaskId"].is_string()
                && (origin["roleDelegation"].is_object()
                    || saved["standInDelegation"]["readSources"].is_array())
                && origin["roleDelegation"]
                    .get("routineIssueOperation")
                    .is_none()
                && origin["sourceTaskId"] == saved["standInDelegation"]["sourceTaskId"]
                && origin["userId"] == saved["standInDelegation"]["userId"]
                && origin["roleDelegation"] == saved["standInDelegation"]["roleDelegation"]
        }
        Some("stand_in_identity") => {
            (saved["source"]["source"] == "im" || saved["standInSchedule"]["continuation"] == true)
                && origin["initiatedBy"] == "stand_in_identity"
                && origin["conversationScope"].is_null()
        }
        _ => false,
    }
}

pub(super) fn assistant_child_permissions(
    link: &RuntimeTaskLink,
) -> Option<StandInTaskPermissions> {
    let origin = &link.runtime_handle["origin"];
    if link.runtime_handle[ASSISTANT_CHILD_CREATION] == true {
        return task_permissions(link);
    }
    let policy = &link.runtime_handle[ASSISTANT_CHILD_POLICY];
    if policy["ownerIssueTurn"] == true {
        task_permissions(link)
            .or_else(|| StandInTaskPermissions::deserialize(&policy["permissions"]).ok())
    } else if origin["type"] == "stand_in_task"
        && (!policy.is_object() || policy["permissions"].is_object())
    {
        task_permissions(link)
    } else {
        None
    }
}

pub(super) fn assistant_child_origin(parent: &RuntimeTaskLink) -> Value {
    let mut origin = parent.runtime_handle["origin"].clone();
    let root = assistant_scope_root(&origin)
        .unwrap_or(&parent.local_task_id)
        .to_owned();
    let private = origin[ASSISTANT_CHILD_SCOPE]["privateDiscussion"] == true
        || parent.runtime_handle["executionRequest"]["conversationContext"] == "private_discussion";
    origin[ASSISTANT_CHILD_SCOPE] = serde_json::json!({"parentTaskId":parent.local_task_id,"rootTaskId":root,"privateDiscussion":private});
    origin
}

pub(super) fn same_assistant_source(left: &Value, right: &Value) -> bool {
    let (Some(left), Some(right)) = (left.as_object(), right.as_object()) else {
        return false;
    };
    let scoped = |key: &str| !matches!(key, ASSISTANT_CHILD_SCOPE | "askBeforeAct" | "manual");
    left.iter()
        .filter(|(key, _)| scoped(key))
        .eq(right.iter().filter(|(key, _)| scoped(key)))
}

pub(super) fn same_assistant_turn_origin(submitted: &Value, saved: &Value) -> bool {
    same_assistant_source(submitted, saved)
        && submitted[ASSISTANT_CHILD_SCOPE] == saved[ASSISTANT_CHILD_SCOPE]
}

pub(super) fn assistant_child_of(
    child: &RuntimeTaskLink,
    parent: &RuntimeTaskLink,
    device: &str,
) -> bool {
    let origin = &child.runtime_handle["origin"];
    child.runtime_handle[ASSISTANT_CHILD_CREATION] == true
        && assistant_child_parent(child) == Some(parent.local_task_id.as_str())
        && origin["userId"] == parent.runtime_handle["origin"]["userId"]
        && origin["deviceId"] == device
        && assistant_child_creation_allowed(parent, device)
        && if assistant_scope_root(origin).is_some() {
            assistant_scope_root(origin)
                == Some(
                    assistant_scope_root(&parent.runtime_handle["origin"])
                        .unwrap_or(&parent.local_task_id),
                )
                && same_assistant_source(origin, &parent.runtime_handle["origin"])
        } else {
            task_permissions(child).is_some()
                && crate::workbench_control::is_assistant_creation_delegation(
                    origin,
                    &child.runtime_handle["executionRequest"]["standInDelegation"],
                    true,
                )
        }
}

pub(super) fn assistant_child_initial_authorized(
    child: &RuntimeTaskLink,
    parent: &RuntimeTaskLink,
    device: &str,
) -> bool {
    assistant_child_of(child, parent, device)
        && assistant_child_creation_allowed(child, device)
        && (assistant_scope_root(&child.runtime_handle["origin"]).is_none() || {
            let expected = assistant_child_origin(parent);
            let origin = &child.runtime_handle["origin"];
            same_assistant_turn_origin(origin, &expected)
                && (expected["askBeforeAct"] != true || origin["askBeforeAct"] == true)
        })
        && assistant_child_permissions(child) == assistant_child_permissions(parent)
        && child.runtime_handle[ASSISTANT_CHILD_POLICY]
            == parent.runtime_handle[ASSISTANT_CHILD_POLICY]
}

pub(super) fn assistant_root_allows(
    child: &RuntimeTaskLink,
    root: &RuntimeTaskLink,
    device: &str,
) -> bool {
    let origin = &child.runtime_handle["origin"];
    let root_origin = &root.runtime_handle["origin"];
    if assistant_scope_root(origin) != Some(root.local_task_id.as_str())
        || !assistant_child_creation_allowed(root, device)
        || !same_assistant_source(origin, root_origin)
        || (root_origin["askBeforeAct"] == true && origin["askBeforeAct"] != true)
    {
        return false;
    }
    match (
        assistant_child_permissions(child),
        assistant_child_permissions(root),
    ) {
        (None, None) => true,
        (Some(child), Some(root)) => {
            use crate::protocol::{
                StandInCommandApproval as Approval, StandInPermissionMode as Access,
            };
            let access = |mode| match mode {
                Access::ReadOnly => 0,
                Access::WorkspaceWrite => 1,
                Access::FullAccess => 2,
            };
            let approval = |mode| match mode {
                None | Some(Approval::Manual) => 0,
                Some(Approval::Ai) => 1,
                Some(Approval::Automatic) => 2,
            };
            access(child.permission_mode) <= access(root.permission_mode)
                && approval(child.command_approval) <= approval(root.command_approval)
        }
        _ => false,
    }
}

pub(super) fn assistant_child_creation_allowed(link: &RuntimeTaskLink, device: &str) -> bool {
    let handle = &link.runtime_handle;
    let origin = &handle["origin"];
    let delegation = &handle["executionRequest"]["standInDelegation"];
    origin["deviceId"] == device
        && origin["userId"].is_i64()
        && origin["userId"] == handle["executionRequest"]["user_id"]
        && !link.ephemeral
        && link.parent.is_none()
        && is_codex_runtime(&link.runtime)
        && !matches!(link.status.as_str(), "archived" | "cancelled")
        && (if assistant_scope_root(origin).is_some() {
            handle[ASSISTANT_CHILD_CREATION] == true && assistant_child_parent(link).is_some()
        } else {
            assistant_source_accepts_children(
                origin,
                &handle["executionRequest"],
                &link.local_task_id,
            )
        } || crate::workbench_control::is_assistant_creation_delegation(
            origin,
            delegation,
            handle[ASSISTANT_CHILD_CREATION] == true,
        ))
}

pub(super) fn task_permissions(link: &RuntimeTaskLink) -> Option<StandInTaskPermissions> {
    let handle = &link.runtime_handle;
    let origin = runtime_origin(handle)?;
    let execution = handle
        .get("executionRequest")
        .or_else(|| handle.get("execution_request"))?;
    if assistant_scope_root(origin).is_some() {
        return (handle[ASSISTANT_CHILD_CREATION] == true)
            .then(|| StandInTaskPermissions::deserialize(handle.get(TASK_PERMISSIONS)?).ok())
            .flatten();
    }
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
