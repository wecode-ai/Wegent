// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Metadata-derived loop-item views: tag/list normalization and the workflow/execution-config alias projections.

use super::*;

pub(in crate::loop_tasks) fn coordination_header(
    root: &Value,
    dispatch: &str,
    can_coordinate: bool,
) -> Value {
    let group = &root["group"];
    json!({
        "dispatchId":dispatch, "roundId":root["round"].as_i64().unwrap_or(1).to_string(),
        "leader":group["leader"], "members":group["members"], "stages":group["stages"],
        "canCoordinate":can_coordinate
    })
}

// Project only public comment references and the verified recipients. The
// coordination root also holds execution and delivery data private to the run.
pub(super) fn pending_reply(root: &Value) -> Option<Value> {
    let pending = root.get("pending_reply")?;
    let question_id = pending["question_id"].as_u64().filter(|id| *id > 0)?;
    // A follow-up still belongs to the original dispatch execution. Compare
    // the monotonic comment boundary, not the continuation's execution ID.
    if root["group"]["leader"]["kind"] != "agent"
        || root["manager_reply_comment_id"]
            .as_u64()
            .is_some_and(|id| id >= question_id)
    {
        return None;
    }
    question_view(pending)
}

fn question_view(pending: &Value) -> Option<Value> {
    let thread = pending["thread"].as_str().filter(|id| !id.is_empty())?;
    let question = pending["message_id"].as_str().filter(|id| !id.is_empty())?;
    let since = pending["waiting_since"].as_str()?;
    chrono::DateTime::parse_from_rfc3339(since).ok()?;
    let recipients = pending["recipients"]
        .as_array()?
        .iter()
        .map(|id| {
            let id = id.as_u64().filter(|id| *id > 0)?;
            let name = pending["recipient_names"].get(id.to_string())?.as_str()?;
            Some(json!({"id":id,"name":name}))
        })
        .collect::<Option<Vec<_>>>()?;
    (!recipients.is_empty()).then(|| {
        json!({
            "threadId":thread, "questionId":question, "recipients":recipients, "waitingSince":since
        })
    })
}

pub(in crate::loop_tasks) fn project_questions(
    view: &mut Value,
    root: &Value,
    members: &[Value],
) -> bool {
    let manager = pending_reply(root);
    let replies = members.iter().filter_map(question_view).collect::<Vec<_>>();
    if manager.is_none() && replies.is_empty() {
        return false;
    }
    if let Some(reply) = manager {
        view["pendingReply"] = reply;
    }
    if !replies.is_empty() {
        view["pendingMemberReplies"] = Value::Array(replies);
    }
    true
}

/// `normalize_tags`: trim, dedupe, and cap a metadata tag list.
pub(super) fn normalize_tags(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    let mut tags: Vec<String> = Vec::new();
    for item in items {
        let tag = match item {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            _ => continue,
        };
        let trimmed: String = tag.chars().take(32).collect();
        let trimmed = trimmed.trim().to_string();
        if !trimmed.is_empty() && !tags.contains(&trimmed) {
            tags.push(trimmed);
        }
        if tags.len() >= 20 {
            break;
        }
    }
    tags
}

/// A metadata value that is a JSON array, cloned; otherwise empty.
pub(super) fn json_array(value: Option<&Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    }
}

/// A metadata value that is a JSON object, cloned; otherwise `None`.
pub(super) fn json_object(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(object @ Value::Object(_)) => Some(object.clone()),
        _ => None,
    }
}

/// `WorkflowExecutionConfig.workspace_binding`: the stored metadata object
/// re-serialized through `ProjectChatWorkspaceBinding`, whose `_to_camel`
/// alias generator renames the multi-word keys (`projectId`,
/// `deviceWorkspaceId`, `deviceId`, `runtimeProjectKey`) and whose field set
/// drops any extra stored keys (for example a stored `status`).
pub(super) fn workspace_binding_alias_view(binding: &Value) -> Value {
    let Some(map) = binding.as_object() else {
        return binding.clone();
    };
    let key = |name: &str, alias: &str| {
        map.get(name)
            .or_else(|| map.get(alias))
            .cloned()
            .unwrap_or(Value::Null)
    };
    serde_json::json!({
        "type": key("type", "type"),
        "projectId": key("project_id", "projectId"),
        "deviceWorkspaceId": key("device_workspace_id", "deviceWorkspaceId"),
        "deviceId": key("device_id", "deviceId"),
        "runtimeProjectKey": key("runtime_project_key", "runtimeProjectKey"),
    })
}

/// Apply the response defaults and workspace binding aliases from
/// `WorkflowExecutionConfig`.
pub(super) fn execution_config_view(value: Option<&Value>) -> Option<Value> {
    let mut map = value?.as_object()?.clone();
    if let Some(binding) = map.get("workspace_binding") {
        map.insert(
            "workspace_binding".to_string(),
            workspace_binding_alias_view(binding),
        );
    }
    for field in [
        "agent_id",
        "runtime",
        "runtime_profile_id",
        "execution_device_id",
        "model",
        "model_type",
        "system_prompt",
        "workspace_binding",
        "runtime_permission_mode",
        "execution",
        "initial_goal",
        "initial_supervisor",
        "additional_skills",
        "mcp_servers",
        "attachment_ids",
        "attachments",
        "project_plugins",
        "additional_context",
        "ephemeral",
    ] {
        map.entry(field.to_owned()).or_insert(Value::Null);
    }
    map.entry("model_options".to_owned())
        .or_insert_with(|| serde_json::json!({}));
    Some(Value::Object(map))
}

/// `IssueWorkflowInstance`: the stored `metadata_json["workflow"]` object
/// re-serialized through its Pydantic schema. Project the execution config and
/// materialize each node's defaulted `execution_error`.
pub(super) fn workflow_view(workflow: &Value) -> Value {
    let Some(map) = workflow.as_object() else {
        return workflow.clone();
    };
    let mut map = map.clone();
    if let Some(config) = map.get("execution_config") {
        map.insert(
            "execution_config".to_string(),
            execution_config_view(Some(config)).unwrap_or_else(|| config.clone()),
        );
    }
    if let Some(Value::Array(nodes)) = map.get("nodes") {
        let nodes: Vec<Value> = nodes.iter().map(workflow_node_view).collect();
        map.insert("nodes".to_string(), Value::Array(nodes));
    }
    Value::Object(map)
}

/// `WorkflowNodeInstance`: the stored node re-serialized through its schema.
/// Applies the nested `execution_config` alias view and materializes the
/// defaulted `execution_error` when the stored node omits it.
pub(super) fn workflow_node_view(node: &Value) -> Value {
    let Some(map) = node.as_object() else {
        return node.clone();
    };
    let mut map = map.clone();
    if let Some(config) = map.get("execution_config") {
        map.insert(
            "execution_config".to_string(),
            execution_config_view(Some(config)).unwrap_or_else(|| config.clone()),
        );
    }
    map.entry("execution_error").or_insert(Value::Null);
    Value::Object(map)
}

pub(super) fn history_user_ids(metadata: &ItemMetadata) -> impl Iterator<Item = i32> + '_ {
    let assignments = metadata
        .assignment_history
        .as_ref()
        .and_then(Value::as_array);
    let statuses = metadata.status_history.as_ref().and_then(Value::as_array);
    assignments
        .into_iter()
        .flatten()
        .chain(statuses.into_iter().flatten())
        .filter_map(|row| row.get("by_user_id")?.as_i64()?.try_into().ok())
        .chain(
            assignments
                .into_iter()
                .flatten()
                .filter_map(history_target_user_id),
        )
        .filter(|id| *id > 0)
}

fn history_target_user_id(row: &Value) -> Option<i32> {
    if row.get("to_type")?.as_str()? != "user" {
        return None;
    }
    row.get("to_id")?.as_str()?.parse().ok()
}
