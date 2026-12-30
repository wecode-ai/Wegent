// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project agents and their delegation roles use the same permissions, version checks and
//! execution policies as the native collaboration editor.

use super::*;
use crate::task_runtime::ChatAgent;
use reqwest::Method;
use std::collections::HashMap;

mod assignments;
mod roles;
pub(super) use assignments::Assignments;
pub(super) use roles::configure_backend_roles;
mod schema;
#[cfg(test)]
mod tests;

pub(super) use schema::{execution_policy_schema, model_identity_schema, tools};

const LIST_AGENTS: &str = "list_project_agents";
const CREATE_AGENT: &str = "create_project_agent";
const UPDATE_AGENT: &str = "update_project_agent";
const CONFIGURE_ROLES: &str = "configure_project_agent_roles";

pub(super) fn handles(name: &str) -> bool {
    matches!(
        name,
        LIST_AGENTS | CREATE_AGENT | UPDATE_AGENT | CONFIGURE_ROLES
    )
}

fn id<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    string_argument(args, key).map_err(|error| error.to_string())
}

/// The local queue compares against the runtime device ID verbatim. Cloud
/// environments instead use the Backend's canonical positive numeric ID.
pub(super) fn validate_execution_policy(space: &Value, policy: &Value) -> Result<(), String> {
    if policy["mode"] != "fixed" {
        return Ok(());
    }
    let environment = id(policy, "environment_id")?;
    if space["project_store"] == "backend" {
        if environment.starts_with('0') || !environment.bytes().all(|c| c.is_ascii_digit()) {
            return Err(
                "A Backend runner requires a positive numeric environment_id string".into(),
            );
        }
    } else if space["device_id"] != environment {
        return Err("A local runner requires the exact space.device_id as environment_id".into());
    }
    Ok(())
}

fn write_body(name: &str, args: &Value) -> Result<Value, String> {
    validate_execution_policy(&args["space"], &args["agent"]["execution_policy"])?;
    let mut body = args["agent"]
        .as_object()
        .filter(|patch| !patch.is_empty())
        .ok_or("Provide at least one agent field")?
        .clone();
    if body
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|s| s.trim().is_empty())
    {
        return Err("An agent name cannot be blank".into());
    }
    if name == UPDATE_AGENT {
        let version = args["expected_version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or("A positive expected_version is required")?;
        body.insert("version".into(), json!(version));
    } else if name == CREATE_AGENT {
        // A new reusable agent is unbound unless the user supplied a policy.
        for policy in ["execution_policy", "model_policy"] {
            body.entry(policy)
                .or_insert_with(|| json!({"mode":"user_select"}));
        }
        body.entry("workspace_policy")
            .or_insert_with(|| json!("git_worktree"));
    }
    Ok(Value::Object(body))
}

pub(super) fn local(
    runtime: &TaskRuntime,
    project_id: &str,
    name: &str,
    args: &Value,
    user_id: Option<i64>,
) -> Result<Value, String> {
    match name {
        LIST_AGENTS if args.get("agent_id").is_some() => {
            let agent = runtime
                .stand_in_store()
                .get_chat_agent(project_id, id(args, "agent_id")?)
                .map_err(|error| error.to_string())?;
            if agent.status != "active" {
                return Err("Project agent is inactive".into());
            }
            let mut project = runtime
                .get_project(project_id)
                .map_err(|error| error.to_string())?;
            let assignments = Assignments::local(runtime, &mut project)?;
            details(local_agent(agent, args), &assignments, project_id, args)
        }
        LIST_AGENTS => {
            let items = runtime
                .list_chat_agents(project_id)
                .map_err(|error| error.to_string())?
                .into_iter()
                .map(|agent| local_agent(agent, args))
                .collect();
            Ok(list(items))
        }
        CREATE_AGENT | UPDATE_AGENT => {
            let mut body = write_body(name, args)?;
            if let Some(display_name) = body.get("name") {
                body["display_name"] = display_name.clone();
            }
            let agent = if name == CREATE_AGENT {
                let mut input: crate::task_runtime::ChatAgentCreate =
                    serde_json::from_value(body).map_err(|error| error.to_string())?;
                input.created_by_user_id = user_id;
                runtime.create_chat_agent(project_id, input)
            } else {
                let input = serde_json::from_value(body).map_err(|error| error.to_string())?;
                runtime.update_chat_agent(project_id, id(args, "agent_id")?, input)
            }
            .map_err(|error| error.to_string())?;
            Ok(local_agent(agent, args))
        }
        CONFIGURE_ROLES => roles::local(runtime, project_id, args, user_id),
        _ => Err("Unknown project team tool".into()),
    }
}

pub(super) async fn backend(
    context: &BackendToolContext<'_>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    match name {
        LIST_AGENTS if args.get("agent_id").is_some() => {
            let selected = id(args, "agent_id")?;
            let mut assignments = Assignments::catalog(context, args).await?;
            let row = assignments
                .agents
                .remove(selected)
                .ok_or("Project agent is unavailable")?;
            details(row, &assignments, context.project_id, args)
        }
        LIST_AGENTS => Ok(list(cloud_agents(context, args).await?)),
        CREATE_AGENT | UPDATE_AGENT => {
            let mut path = vec!["chat-agents"];
            let method = if name == UPDATE_AGENT {
                path.push(id(args, "agent_id")?);
                Method::PATCH
            } else {
                Method::POST
            };
            let body = write_body(name, args)?;
            let row = project_config::request(context, method, &path, Some(&body)).await?;
            Ok(cloud_agent(row, args))
        }
        CONFIGURE_ROLES => configure_backend_roles(context, args, None).await,
        _ => Err("Unknown project team tool".into()),
    }
}

async fn cloud_agents(
    context: &BackendToolContext<'_>,
    args: &Value,
) -> Result<Vec<Value>, String> {
    let response = project_config::request(context, Method::GET, &["chat-agents"], None).await?;
    let Value::Array(rows) = response else {
        return Err("Unexpected project agent list".into());
    };
    Ok(rows.into_iter().map(|row| cloud_agent(row, args)).collect())
}

fn details(
    mut agent: Value,
    assignments: &Assignments,
    project_id: &str,
    args: &Value,
) -> Result<Value, String> {
    let selected = id(&agent, "id")?;
    let roles = assignments
        .for_agent(selected)
        .map(|row| {
            let bound = row["leader"]["id"]
                .as_str()
                .is_some_and(|key| assignments.canonical(key) == selected);
            let mut assigned = roles::view(
                row,
                project_id,
                bound && args["include_instructions"] == true,
                assignments,
            );
            if !bound {
                assigned["agent_id"] = json!(selected);
                assigned["can_configure_roles"] = json!(false);
            }
            assigned
        })
        .collect();
    agent["assignments"] = Value::Array(roles);
    Ok(list(vec![agent]))
}

fn list(items: Vec<Value>) -> Value {
    let mut result = json!({});
    result["items"] = Value::Array(items);
    result
}

// Never expose the complete ChatAgent or AgentView. They may include MCP
// credentials and provider options. Visibility also does not imply run access.
fn local_agent(agent: ChatAgent, args: &Value) -> Value {
    let editable = agent.source_project_id == agent.project_id;
    let mut item = json!({
        "id":agent.id,"version":agent.version,"name":agent.display_name,
        "runtime":agent.runtime,"status":agent.status,
        "can_edit":editable,"can_use":agent.status=="active",
        "capability_description":agent.capability_description,
        "execution_mode":agent.execution_mode,"workspace_policy":agent.workspace_policy,
        "max_concurrent_executions":agent.max_concurrent_executions,"visibility":agent.visibility
    });
    project_policies(
        &mut item,
        agent.execution_policy.unwrap_or_default(),
        agent.model_policy.unwrap_or_default(),
    );
    if editable && args["include_instructions"] == true {
        item["system_prompt"] = Value::String(agent.system_prompt);
    }
    item
}

fn cloud_agent(mut row: Value, args: &Value) -> Value {
    let mut item = json!({});
    for (wire, key) in [
        ("id", "id"),
        ("name", "name"),
        ("version", "version"),
        ("runtime", "runtime"),
        ("status", "status"),
        ("visibility", "visibility"),
        ("canUse", "can_use"),
        ("canEdit", "can_edit"),
        ("unavailableReason", "unavailable_reason"),
        ("capabilityDescription", "capability_description"),
        ("workspacePolicy", "workspace_policy"),
        ("executionMode", "execution_mode"),
        ("maxConcurrentExecutions", "max_concurrent_executions"),
        ("wegentTeamId", "wegent_team_id"),
    ] {
        if let Some(value) = row
            .get_mut(wire)
            .filter(|value| !value.is_object() && !value.is_array())
        {
            item[key] = value.take();
        }
    }
    project_policies(
        &mut item,
        row.get_mut("executionPolicy")
            .map(Value::take)
            .unwrap_or_default(),
        row.get_mut("modelPolicy")
            .map(Value::take)
            .unwrap_or_default(),
    );
    if item["can_edit"] == true
        && args["include_instructions"] == true
        && row["systemPrompt"].is_string()
    {
        item["system_prompt"] = row["systemPrompt"].take();
    }
    item
}

fn project_policies(item: &mut Value, execution: Value, mut policy: Value) {
    let mut selection = json!({});
    selection["execution_policy"] = execution;
    if let Some(model) = policy.get_mut("model") {
        selection["model"] = model.take();
    }
    let mut safe = project_rules::runner_selection(&selection);
    item["execution_policy"] = safe["execution_policy"].take();
    item["model_policy"] = if let Some(mode) = policy["mode"].as_str() {
        let mut projected = json!({"mode":mode});
        if let Some(model) = safe.get_mut("model") {
            projected["model"] = model.take();
        }
        projected
    } else {
        Value::Null
    };
}
