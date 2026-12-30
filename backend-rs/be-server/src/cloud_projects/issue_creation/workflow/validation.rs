// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn invalid(reason: &str) -> FastApiError {
    FastApiError::request_validation(json!([{
        "type":"value_error", "loc":["body","workflow"], "msg":format!("Value error, {reason}")
    }]))
}

pub(super) fn workspace(binding: &Value) -> Result<(), FastApiError> {
    let project = !binding["project_id"].is_null();
    let workspace = !binding["device_workspace_id"].is_null();
    let device = !binding["device_id"].is_null();
    let runtime = !binding["runtime_project_key"].is_null();
    if ["project_id", "device_workspace_id"]
        .iter()
        .any(|k| !binding[*k].is_null() && binding[*k].as_i64().is_none_or(|id| id < 1))
        || ["device_id", "runtime_project_key"]
            .iter()
            .any(|k| !binding[*k].is_null() && binding[*k].as_str().is_none_or(str::is_empty))
    {
        return Err(invalid("Invalid workspace identity"));
    }
    match binding["type"].as_str() {
        Some("standalone") if !(project || workspace || device || runtime) => Ok(()),
        Some("backend_project") if project && !runtime => Ok(()),
        Some("device_project") if device && runtime && !(project || workspace) => Ok(()),
        _ => Err(invalid("Invalid workspace binding")),
    }
}

fn list<'a>(parent: &'a Value, key: &str) -> Result<&'a [Value], FastApiError> {
    match parent.get(key) {
        None => Ok(&[]),
        Some(Value::Array(values)) if values.len() <= 50 => Ok(values),
        _ => Err(invalid(&format!("Invalid {key}"))),
    }
}

fn check_node(node: &Value, index: usize, ai: bool) -> Result<(), FastApiError> {
    let kind = node["node_type"].as_str().unwrap_or("task");
    if node["name"]
        .as_str()
        .is_none_or(|n| n.is_empty() || n.chars().count() > 100)
        || !matches!(
            kind,
            "task" | "event" | "loop" | "loop_start" | "branch" | "loop_end"
        )
        || node["id"].as_str().is_none_or(|id| {
            id.is_empty()
                || id.len() > 64
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
    {
        return Err(invalid("Invalid workflow node"));
    }
    if (kind == "event") != (node["role"] == "start")
        || (kind == "event" && (index != 0 || !list(node, "depends_on")?.is_empty()))
    {
        return Err(invalid("Invalid workflow start event"));
    }
    if (ai || matches!(kind, "loop" | "branch" | "loop_start" | "loop_end"))
        && (!node["execution_config"].is_null() || node["execution_config_override"] == true)
    {
        return Err(invalid("This workflow node cannot define execution"));
    }
    if node["automation_rule_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty())
        && (node["execution_mode"] == "human"
            || matches!(kind, "loop" | "loop_start" | "loop_end" | "branch"))
    {
        return Err(invalid("workflow automation rule requires robot execution"));
    }
    if node["required_assignee_type"].is_null() != node["required_assignee_id"].is_null() {
        return Err(invalid(
            "workflow stage assignee constraint requires both type and id",
        ));
    }
    Ok(())
}

pub(super) fn validate(raw: &Value) -> Result<(), FastApiError> {
    let ai = raw["advancement_policy"] == "ai";
    if !raw.is_object()
        || raw
            .get("stage_mode")
            .is_some_and(|v| v != "none" && v != "dag")
        || raw
            .get("advancement_policy")
            .is_some_and(|v| v != "manual" && !ai)
        || raw
            .get("approval_policy")
            .is_some_and(|v| v != "automatic" && v != "required")
        || ["version", "definition_version"].iter().any(|k| {
            raw.get(*k)
                .is_some_and(|v| v.as_i64().is_none_or(|n| n < 1))
        })
    {
        return Err(invalid("Invalid workflow definition"));
    }
    if ai
        && raw["ai_automation_rule_id"]
            .as_str()
            .is_none_or(str::is_empty)
    {
        return Err(invalid("AI advancement requires an AI automation rule"));
    }
    let mut by_id = BTreeMap::new();
    for (index, node) in list(raw, "nodes")?.iter().enumerate() {
        check_node(node, index, ai)?;
        if by_id.insert(node["id"].as_str().unwrap(), node).is_some() {
            return Err(invalid("workflow node ids must be unique"));
        }
    }
    let mut dependencies = BTreeMap::new();
    for (&id, &node) in &by_id {
        check_scope(id, node, &by_id)?;
        let mut deps = BTreeSet::new();
        for dep in list(node, "depends_on")? {
            let dep = dep.as_str().unwrap_or_default();
            if id == dep {
                return Err(invalid("workflow node cannot depend on itself"));
            }
            if !by_id.contains_key(dep) {
                return Err(invalid(&format!(
                    "workflow node dependencies do not exist: {dep}"
                )));
            }
            deps.insert(dep);
        }
        dependencies.insert(id, deps);
    }
    while !dependencies.is_empty() {
        let Some((&root, _)) = dependencies.iter().find(|(_, deps)| deps.is_empty()) else {
            return Err(invalid("workflow dependencies must be acyclic"));
        };
        dependencies.remove(root);
        for deps in dependencies.values_mut() {
            deps.remove(root);
        }
    }
    Ok(())
}

fn check_scope(id: &str, node: &Value, nodes: &BTreeMap<&str, &Value>) -> Result<(), FastApiError> {
    if let Some(parent) = node["loop_id"].as_str()
        && nodes.get(parent).is_none_or(|n| n["node_type"] != "loop")
    {
        return Err(invalid("workflow node references unknown loop"));
    }
    if node["node_type"] == "loop" {
        let body = list(node, "body_node_ids")?;
        if body.is_empty() {
            return Err(invalid("loop containers need a body"));
        }
        if !node["loop_id"].is_null() {
            return Err(invalid("loop containers cannot be nested"));
        }
        let mut starts = 0;
        for child in body {
            let Some(member) = nodes.get(child.as_str().unwrap_or_default()) else {
                return Err(invalid("loop body references unknown nodes"));
            };
            if member["loop_id"] != id
                || list(member, "depends_on")?
                    .iter()
                    .any(|dep| !body.contains(dep))
            {
                return Err(invalid("Invalid workflow loop scope"));
            }
            starts += usize::from(member["node_type"] == "loop_start");
        }
        if starts > 1 {
            return Err(invalid(
                "loop containers must contain at most one loop_start",
            ));
        }
    }
    if node["node_type"] == "branch" {
        let conditions = list(node, "branch_conditions")?;
        if conditions.is_empty() {
            return Err(invalid("branch nodes need at least one condition"));
        }
        let mut handlers = BTreeSet::new();
        let mut events = BTreeSet::new();
        for condition in conditions {
            if !events.insert((
                condition["source_type"].as_str(),
                condition["event_type"].as_str(),
            )) {
                return Err(invalid("Duplicate workflow branch event"));
            }
            for handler in list(condition, "handler_node_ids")? {
                let handler = handler.as_str().unwrap_or_default();
                if !handlers.insert(handler)
                    || nodes.get(handler).is_none_or(|target| {
                        target["loop_id"] != node["loop_id"]
                            || (node["loop_id"].is_null()
                                && target["node_type"].as_str().unwrap_or("task") != "task")
                    })
                {
                    return Err(invalid("Invalid workflow branch handler"));
                }
            }
        }
    }
    Ok(())
}
