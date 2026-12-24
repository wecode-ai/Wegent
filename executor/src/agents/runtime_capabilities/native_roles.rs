// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(serde::Serialize)]
pub(in crate::agents) struct NativeRole<'a> {
    pub description: String,
    pub prompt: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<&'a str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<&'a str>,
}

pub(in crate::agents) fn coordinate_roles<'a>(
    request: &'a ExecutionRequest,
    shell: &str,
) -> Result<BTreeMap<String, NativeRole<'a>>, String> {
    Ok(plan_coordinate_roles(request, shell, None)?.native)
}

#[derive(Default)]
pub(in crate::agents) struct CoordinateRolePlan<'a> {
    pub native: BTreeMap<String, NativeRole<'a>>,
    pub warnings: BTreeMap<String, String>,
    pub member_mcps: BTreeMap<String, BTreeMap<String, Value>>,
    pub has_member_skills: bool,
}

/// Compiled once per invocation. Transport credentials stay separate from CLI arguments.
pub(in crate::agents) struct ClaudeCoordinate {
    pub definitions: Value,
    pub member_mcps: BTreeMap<String, BTreeMap<String, Value>>,
    pub has_member_skills: bool,
    pub exclusive: BTreeSet<String>,
}

pub(in crate::agents) fn claude_coordinate_enabled(
    request: &ExecutionRequest,
) -> Result<bool, String> {
    if !wegent_execution_contracts::is_coordinate_team(request)
        || !request.bot.as_array().is_some_and(|bots| bots.len() > 1)
        || request.project_group_execution()
        || crate::task_runtime::mcp::has_manager_grant(request)?
    {
        return Ok(false);
    }
    if request.platform_device_execution {
        // Teams with no Bot grants can continue to follow the shared device configuration.
        if request.bot.as_array().is_some_and(|bots| {
            bots.iter().all(|bot| {
                bot["capability_mode"] == "follow_device"
                    && !nonempty_grant(bot.get("exclusive_resources"))
                    && !BOT_GRANT_FIELDS
                        .iter()
                        .any(|field| nonempty_grant(bot.get(*field)))
            })
        }) {
            return Ok(false);
        }
        // Device identity and Team metadata in a serialized payload are not authority.
        return Ok(request.bot[0]["native_capability_scope"] == "bot"
            && !crate::agents::instance_home::personal_team(request)
            && !request.is_local_project()
            && crate::runtime_work::external_work_kind(request).is_none()
            && !crate::task_runtime::mcp::has_bound_issue_context(request)?
            && crate::agents::instance_home::request_home(request).is_some());
    }
    Ok(std::env::var("EXECUTOR_MODE").is_ok_and(|mode| mode.eq_ignore_ascii_case("docker")))
}

pub(in crate::agents) fn plan_coordinate_roles<'a>(
    request: &'a ExecutionRequest,
    shell: &str,
    exclusive: Option<&BTreeSet<String>>,
) -> Result<CoordinateRolePlan<'a>, String> {
    validate_coordinate_grant_source(request)?;
    let mut roles = CoordinateRolePlan::default();
    if !wegent_execution_contracts::is_coordinate_team(request) {
        return Ok(roles);
    }
    let Some((leader, members)) = request.bot.as_array().and_then(|bots| bots.split_first()) else {
        return Ok(roles);
    };
    let project_manager = crate::task_runtime::mcp::native_project_manager(request)?;
    if !members.is_empty()
        && crate::task_runtime::mcp::has_manager_grant(request)?
        && !project_manager
    {
        return Err("Native subagents cannot isolate the Issue manager grant".into());
    }
    let shared_codex = shell == "Codex" && codex_coordinate::enabled(request)?;
    let mut member_context = None;
    for bot in members {
        if bot
            .get("shell_type")
            .and_then(Value::as_str)
            .is_some_and(|kind| !kind.eq_ignore_ascii_case(shell))
        {
            return Err(format!("{shell} native subagents require {shell} Bots"));
        }
        let name = native_role_name(bot);
        if roles.native.contains_key(&name) {
            return Err(format!("Duplicate native subagent name: {name}"));
        }
        roles.has_member_skills |= nonempty_grant(bot.get("skills"));
        let skills = role_preload_skills(bot);
        // Keep comparing grants for native paths without role-specific Skills
        // or an explicitly shared Team MCP table.
        let tools = if shell == "ClaudeCode"
            && project_manager
            && bot["capability_mode"] != "follow_device"
            && !["plugins", "skills", "skill_refs"]
                .iter()
                .any(|field| nonempty_grant(bot.get(*field)))
        {
            Some(Vec::new()) // Filled from role-owned MCP registrations on native stdin.
        } else {
            match native_role_tools(leader, bot, shell, exclusive.is_some(), shared_codex) {
                Ok(_) if exclusive.is_some() && !request.platform_device_execution => None,
                Ok(tools) => tools,
                Err(error) if exclusive.is_some() && !request.platform_device_execution => {
                    roles.warnings.insert(name.clone(), error);
                    None
                }
                Err(error) => return Err(error),
            }
        };
        if let Some(exclusive) = exclusive {
            let (servers, unavailable) = if nonempty_grant(bot.get("mcp_servers"))
                || nonempty_grant(bot.get("mcpServers"))
            {
                let context = member_context.get_or_insert_with(|| {
                    claude_mcp::coordinate_member_request(request).variable_context()
                });
                claude_mcp::coordinate_member_servers(bot, request, context, exclusive)
                    .map_err(|reason| format!("Member {name}: {reason}"))?
            } else {
                (BTreeMap::new(), Vec::new())
            };
            roles.member_mcps.insert(name.clone(), servers);
            if !unavailable.is_empty() {
                let warning = format!(
                    "MCP servers omitted because their configuration could not be enforced ({})",
                    unavailable.join(", ")
                );
                roles
                    .warnings
                    .entry(name.clone())
                    .and_modify(|reason| {
                        reason.push_str(". ");
                        reason.push_str(&warning);
                    })
                    .or_insert(warning);
            }
        }
        let role = NativeRole {
            tools,
            skills,
            description: ["description", "name"]
                .iter()
                .filter_map(|field| bot.get(*field).and_then(Value::as_str))
                .find(|text| !text.trim().is_empty())
                .unwrap_or(&name)
                .to_owned(),
            prompt: bot
                .get("system_prompt")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            model: bot
                .pointer("/agent_config/env/model_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        };
        roles.native.insert(name, role);
    }
    Ok(roles)
}

const BOT_GRANT_FIELDS: &[&str] = &[
    "mcp_servers",
    "mcpServers",
    "plugins",
    "skills",
    "preload_skills",
    "skill_refs",
];

fn role_preload_skills(bot: &Value) -> Option<Vec<&str>> {
    let preloads = bot["preload_skills"].as_array()?;
    let granted = bot["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    // Older Bot updates could remove a Skill while retaining its preload.
    // A preload only selects context from this Bot's current Skill grants.
    let skills = preloads
        .iter()
        .filter_map(Value::as_str)
        .filter(|name| granted.contains(name))
        .collect::<Vec<_>>();
    (!skills.is_empty()).then_some(skills)
}

pub(super) fn nonempty_grant(value: Option<&Value>) -> bool {
    value.is_some_and(|value| match value {
        Value::Array(entries) => !entries.is_empty(),
        Value::Object(entries) => !entries.is_empty(),
        Value::Null => false,
        _ => true,
    })
}

/// Old dispatches placed the union in the leader, sometimes also clearing
/// members. The original owner cannot be reconstructed from that payload.
pub(in crate::agents) fn validate_coordinate_grant_source(
    request: &ExecutionRequest,
) -> Result<(), String> {
    let Some(leader) = request
        .bot
        .as_array()
        .filter(|bots| bots.len() > 1)
        .map(|bots| &bots[0])
    else {
        return Ok(());
    };
    if wegent_execution_contracts::is_coordinate_team(request)
        && leader["native_capability_scope"] != "bot"
        && BOT_GRANT_FIELDS
            .iter()
            .any(|key| nonempty_grant(leader.get(key)))
    {
        return Err("Recompile this Team request to obtain current per-Bot tool grants".into());
    }
    Ok(())
}

/// A Claude role with no Bot-specific capabilities can run without exposing
/// any tool from the privileged parent. Codex has no corresponding boundary.
fn native_role_tools(
    leader: &Value,
    bot: &Value,
    shell: &str,
    shared_skills: bool,
    shared_codex: bool,
) -> Result<Option<Vec<String>>, String> {
    let differing_field = BOT_GRANT_FIELDS.iter().copied().find(|key| {
        // Claude Coordinate roles bind shared Skills and ordinary MCPs separately.
        if *key == "preload_skills"
            || ((shared_skills || shared_codex)
                && matches!(*key, "skills" | "skill_refs" | "mcpServers" | "mcp_servers"))
        {
            return false;
        }
        let parent = leader.get(key);
        let member = bot.get(key);
        (nonempty_grant(parent) || nonempty_grant(member)) && parent != member
    });
    if differing_field.is_none() && leader["capability_mode"] == bot["capability_mode"] {
        return Ok(None);
    }
    if shell == "ClaudeCode"
        && bot["capability_mode"] != "follow_device"
        && BOT_GRANT_FIELDS
            .iter()
            .filter(|key| **key != "preload_skills")
            .all(|key| !nonempty_grant(bot.get(key)))
    {
        return Ok(Some(Vec::new()));
    }
    let member = native_role_name(bot);
    let field = differing_field.unwrap_or("capability_mode");
    Err(format!(
        "{shell} native subagents cannot isolate distinct Bot tool grants (member: {member}, field: {field})"
    ))
}

pub(in crate::agents) fn native_role_name(bot: &Value) -> String {
    let raw_name = bot
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("unnamed")
        .trim();
    let bot_id = value_i64(bot.get("id"));
    let mut name = raw_name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' {
                character.to_ascii_lowercase()
            } else if character == '_' || character.is_whitespace() {
                '-'
            } else {
                '\0'
            }
        })
        .filter(|character| *character != '\0')
        .collect::<String>()
        .trim_matches('-')
        .to_owned();
    if name.is_empty() {
        name = "unnamed".to_owned();
    }
    if let Some(bot_id) = bot_id {
        name.push_str(&format!("-{bot_id}"));
    }
    name
}
