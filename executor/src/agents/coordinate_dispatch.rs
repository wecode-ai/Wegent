// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeSet;

use serde_json::Value;

use super::runtime_capabilities::{
    claude_coordinate_enabled, plan_coordinate_roles, ClaudeCoordinate,
};
use crate::runner::ExecutionOutcome;
use wegent_protocol::ExecutionRequest;

pub(super) fn prepare(
    request: &mut ExecutionRequest,
) -> Result<(Option<ClaudeCoordinate>, Vec<String>), String> {
    if !claude_coordinate_enabled(request)? {
        return Ok((None, Vec::new()));
    }
    let resources = exclusive_resources(request);
    if !resources.is_empty() {
        omit_exclusive_resources(request, &resources);
    }
    let plan = plan_coordinate_roles(request, "ClaudeCode", Some(&resources))?;
    let mut warnings = plan
        .warnings
        .into_iter()
        .map(|(role, reason)| format!("{role}: {reason}"))
        .collect::<Vec<_>>();
    if !resources.is_empty() {
        for bot in request.bot.as_array().into_iter().flatten() {
            let declared = declared_exclusive_resources(bot).collect::<Vec<_>>();
            if !declared.is_empty() {
                let name = bot["name"].as_str().unwrap_or("unnamed");
                warnings.push(format!(
                    "{name}: ClaudeCode cannot isolate the declared exclusive resources ({}). Matching configuration is excluded from this execution.",
                    declared.join(", ")
                ));
            }
        }
    }
    let mut fields = crate::logging::task_fields(&request.task_id, &request.subtask_id);
    if plan.mixed_capability_mode_members > 0 {
        fields.push((
            "mixed_capability_mode_members",
            plan.mixed_capability_mode_members.to_string(),
        ));
        crate::logging::log_executor_event(
            "ClaudeCode Coordinate uses different Bot capability modes",
            &fields,
        );
        fields.pop();
    }
    if request.platform_device_execution {
        fields.extend([
            ("member_count", plan.native.len().to_string()),
            (
                "member_mcp_count",
                plan.member_mcps
                    .values()
                    .map(|servers| servers.len())
                    .sum::<usize>()
                    .to_string(),
            ),
            ("member_skills", plan.has_member_skills.to_string()),
            ("warning_count", warnings.len().to_string()),
        ]);
        crate::logging::log_executor_event(
            "ClaudeCode device Coordinate resources prepared",
            &fields,
        );
    }
    for warning in &warnings {
        fields.push(("reason", warning.clone()));
        crate::logging::log_executor_event(
            "WARN ClaudeCode Coordinate capability limited",
            &fields,
        );
        fields.pop();
    }
    let definitions = serde_json::to_value(plan.native).map_err(|error| error.to_string())?;
    let roles = ClaudeCoordinate {
        definitions,
        member_mcps: plan.member_mcps,
        has_member_skills: plan.has_member_skills,
        exclusive: resources,
    };
    Ok((Some(roles), warnings))
}

pub(super) fn exclusive_resources(request: &ExecutionRequest) -> BTreeSet<String> {
    request
        .bot
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(declared_exclusive_resources)
        .map(str::to_owned)
        .collect()
}

fn declared_exclusive_resources(bot: &Value) -> impl Iterator<Item = &str> {
    bot["exclusive_resources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
}

fn omit_exclusive_resources(request: &mut ExecutionRequest, resources: &BTreeSet<String>) {
    if let Some(bots) = request.bot.as_array_mut() {
        for bot in bots {
            for field in [
                "skills",
                "preload_skills",
                "skill_refs",
                "preload_skill_refs",
                "mcp_servers",
                "mcpServers",
                "plugins",
            ] {
                if let Some(value) = bot.get_mut(field) {
                    omit_names(value, resources);
                }
            }
        }
    }
    for field in [
        "skill_names",
        "skill_configs",
        "additional_skills",
        "required_skills",
        "preload_skills",
        "skill_refs",
        "preload_skill_refs",
        "user_selected_skills",
        "userSelectedSkills",
    ] {
        if let Some(value) = request.extra.get_mut(field) {
            omit_names(value, resources);
        }
    }
    request
        .mcp_servers
        .retain(|server| !is_exclusive(server, resources));
}

fn omit_names(value: &mut Value, resources: &BTreeSet<String>) {
    match value {
        Value::Array(entries) => entries.retain(|entry| !is_exclusive(entry, resources)),
        Value::Object(entries) => entries.retain(|name, _| !resources.contains(name)),
        _ => {}
    }
}

fn is_exclusive(value: &Value, resources: &BTreeSet<String>) -> bool {
    value
        .as_str()
        .or_else(|| value["name"].as_str())
        .or_else(|| value["pluginName"].as_str())
        .is_some_and(|name| resources.contains(name.trim()))
}

pub(super) fn summarize(mut outcome: ExecutionOutcome, warnings: Vec<String>) -> ExecutionOutcome {
    if let ExecutionOutcome::Completed { content } = &mut outcome {
        if !warnings.is_empty() {
            content.push_str("\n\n**ClaudeCode team capability warning**\n\n");
            for warning in warnings {
                content.push_str("- ");
                content.push_str(&warning);
                content.push('\n');
            }
        }
    }
    outcome
}
