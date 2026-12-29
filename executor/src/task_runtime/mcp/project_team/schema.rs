// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub fn tools() -> Vec<Value> {
    vec![
        tool(
            LIST_AGENTS,
            "List project agents and versions. Supply agent_id to inspect the agent’s delegation roles, assignment IDs and versions. Check can_use and unavailable_reason before delegation. Only include instructions when reviewing editable prompts.",
            object(json!({"space":project_config::space_schema(),"agent_id":{"type":"string","minLength":1},"include_instructions":{"type":"boolean"}}), &["space"]),
        ),
        tool(
            CREATE_AGENT,
            "Create one independent project agent. Omitted device and model policies defer selection to delegation. Use explicit runnable policies for unattended work. Use the returned ID to configure this agent’s roles or delegate work.",
            agent_schema(true),
        ),
        tool(
            UPDATE_AGENT,
            "Patch an editable agent at its current version. Omit fields to retain existing device, model and workspace policies. Leaves shared team bindings intact.",
            agent_schema(false),
        ),
        tool(
            CONFIGURE_ROLES,
            "Configure roles under a project agent. First read list_project_agents with agent_id. Use expected_version 0 and operation_key for the first setup, otherwise supply the assignment version and assignment_id if ambiguous. Omit role_id to add a role. Supply a role_id to edit it. Unmentioned roles, device and model bindings stay intact. Optional stages, leader_responsibility and required_tags configure the initial workflow. Stages and roles together cannot exceed 50.",
            roles_schema(),
        ),
    ]
}

fn object(properties: Value, required: &[&str]) -> Value {
    let mut shape = json!({"type":"object","required":required,"additionalProperties":false});
    shape["properties"] = properties;
    shape
}

fn agent_schema(create: bool) -> Value {
    let mut properties = json!({"space":project_config::space_schema(),"agent":agent(create)});
    if create {
        object(properties, &["space", "agent"])
    } else {
        properties["agent_id"] = json!({"type":"string","minLength":1});
        properties["expected_version"] = json!({"type":"integer","minimum":1});
        object(
            properties,
            &["space", "agent", "agent_id", "expected_version"],
        )
    }
}

fn runtime() -> Value {
    json!({"type":"string","enum":["codex","claude_code","acp"]})
}

pub fn model_identity_schema() -> Value {
    let cloud = object(
        json!({
            "name":{"type":"string","minLength":1,"maxLength":255},
            "namespace":{"type":"string","minLength":1,"maxLength":255},
            "type":{"type":"string","enum":["user","group","public"]},
            "resource_user_id":{"type":"integer","minimum":0}
        }),
        &["name", "namespace", "type", "resource_user_id"],
    );
    object(
        json!({
            "runtime":runtime(),
            "provider":{"type":"string","minLength":1,"maxLength":200},
            "model_id":{"type":"string","minLength":1,"maxLength":255},
            "source":{"enum":["native","cloud",null]},
            "cloud_model":{"oneOf":[cloud,{"type":"null"}]}
        }),
        &["runtime", "provider", "model_id"],
    )
}

pub fn execution_policy_schema() -> Value {
    let fixed = object(
        json!({
            "mode":{"const":"fixed"},
            "environment_id":{"type":"string","minLength":1,"description":"Use the exact space.device_id for local projects. For Backend projects use the positive numeric environment ID as a string."}
        }),
        &["mode", "environment_id"],
    );
    let delegated = object(
        json!({
            "mode":{"enum":["user_select","project_pool"]},"environment_id":{"type":"null"}
        }),
        &["mode"],
    );
    json!({"oneOf":[fixed,delegated]})
}

fn model_policy_schema() -> Value {
    let fixed = object(
        json!({"mode":{"const":"fixed"},"model":model_identity_schema()}),
        &["mode", "model"],
    );
    let delegated = object(
        json!({"mode":{"const":"user_select"},"model":{"type":"null"}}),
        &["mode"],
    );
    json!({"oneOf":[fixed,delegated]})
}

fn agent(create: bool) -> Value {
    let mut properties = json!({
        "name":{"type":"string","minLength":1,"maxLength":100},
        "capability_description":{"type":"string","maxLength":2000},
        "system_prompt":{"type":"string","maxLength":20000},
        "execution_policy":execution_policy_schema(),
        "model_policy":model_policy_schema(),
        "execution_mode":{"type":"string","enum":["auto","manual_approval"]},
        "max_concurrent_executions":{"type":"integer","minimum":1,"maximum":20},
        "workspace_policy":{"type":"string","enum":["project","git_worktree"]}
    });
    if create {
        properties["runtime"] = runtime();
        properties["visibility"] =
            json!({"type":"string","enum":["private","creator_admin","public"]});
        object(properties, &["name"])
    } else {
        object(properties, &[])
    }
}

fn roles_schema() -> Value {
    let stage = object(
        json!({
            "stage_id":{"type":"string","minLength":1,"maxLength":100},
            "name":{"type":"string","minLength":1,"maxLength":100},
            "description":{"type":"string","maxLength":20000},
            "agent_id":{"type":["string","null"],"minLength":1,"description":"A role's default agent ID, or null for an unassigned stage."}
        }),
        &["stage_id", "name", "description"],
    );
    let role = object(
        json!({
            "role_id":{"type":"string","minLength":1},
            "name":{"type":"string","minLength":1,"maxLength":100},
            "agent_id":{"type":"string","minLength":1,"description":"Default agent for this role. Must be an active project member other than the leader."},
            "responsibility":{"type":"string","maxLength":2000}
        }),
        &["name", "agent_id", "responsibility"],
    );
    object(
        json!({
            "space":project_config::space_schema(),
            "agent_id":{"type":"string","minLength":1,"description":"Project agent that coordinates these roles."},
            "assignment_id":{"type":"string","minLength":1},
            "expected_version":{"type":"integer","minimum":0,"description":"Assignment version from list_project_agents, or 0 for the initial setup."},
            "roles":{"type":"array","minItems":1,"maxItems":50,"items":role},
            "leader_responsibility":{"type":"string","maxLength":2000},
            "stages":{"type":"array","maxItems":50,"items":stage},
            "required_tags":{"type":"array","maxItems":50,"items":{"type":"string"}},
            "name":{"type":"string","minLength":1,"maxLength":100},
            "description":{"type":"string","maxLength":20000},
            "instructions":{"type":"string","maxLength":50000}
        }),
        &["space", "agent_id", "expected_version", "roles"],
    )
}
