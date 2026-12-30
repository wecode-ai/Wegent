// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use sha2::{Digest, Sha256};

pub(in crate::agents) fn coordinate_team(request: &ExecutionRequest) -> bool {
    wegent_execution_contracts::is_coordinate_team(request)
        && request.bot.as_array().is_some_and(|bots| bots.len() > 1)
        && !codex_collaboration_mode(request)
            .is_some_and(|mode| mode.eq_ignore_ascii_case("single"))
}

#[cfg(test)]
pub(super) fn coordinate_role_overrides(
    request: &ExecutionRequest,
    home: &Path,
) -> Result<Vec<String>, String> {
    compile_roles(request, home, &mut Default::default())
}

pub(super) fn compile_roles(
    request: &ExecutionRequest,
    home: &Path,
    routes: &mut local_model_proxy::MemberRoutes,
) -> Result<Vec<String>, String> {
    crate::agents::runtime_capabilities::validate_coordinate_grant_source(request)?;
    let mut overrides = Vec::new();
    if !coordinate_team(request) {
        return Ok(overrides);
    }
    let roles = crate::agents::runtime_capabilities::coordinate_roles(request, "Codex")?;
    let shared_mcps = runtime_capabilities::codex_coordinate::enabled(request)?;
    let aliases = if shared_mcps {
        runtime_capabilities::codex_coordinate::collect_mcps(request).role_aliases
    } else {
        BTreeMap::new()
    };
    let members: BTreeMap<_, _> = request
        .bot
        .as_array()
        .into_iter()
        .flatten()
        .skip(1)
        .map(|bot| (runtime_capabilities::native_role_name(bot), bot))
        .collect();
    let dir = home.join("wegent-team-roles");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dir = std::fs::canonicalize(dir).map_err(|e| e.to_string())?;
    for (name, role) in roles {
        let mut layer = toml_edit::DocumentMut::new();
        let mut instructions = role.prompt.to_owned();
        if let Some(skills) = role.skills {
            instructions.push_str("\n\nPrioritize these configured Team skills when relevant:");
            for skill in skills {
                instructions.push_str("\n- ");
                instructions.push_str(skill);
            }
        }
        if shared_mcps {
            if let Some(aliases) = aliases.get(&name) {
                instructions.push_str(
                    "\n\nUse these Team MCP server aliases for this role's configured connections:",
                );
                for (server, alias) in aliases {
                    instructions.push_str(&format!("\n- {}: {alias}", json!(server)));
                }
            }
            runtime_capabilities::codex_coordinate::skills::apply_role(
                request,
                home,
                members[&name],
                &mut layer,
                &mut instructions,
            )?;
        }
        if !instructions.trim().is_empty() {
            layer["developer_instructions"] = toml_edit::value(instructions);
        }
        if members[&name]["fixed_cloud_model"] == true {
            // Only the alias goes into the role file. Providers with the same model
            // name can have different endpoints and credentials within one team.
            let mut upstream = member_upstream(&members[&name]["agent_config"])?;
            inject_session_headers(&mut upstream.default_headers, &request.task_id);
            layer["model"] = toml_edit::value(routes.insert(&name, upstream));
        } else if let Some(model) = role.model {
            layer["model"] = toml_edit::value(model);
        }
        let content = layer.to_string();
        let path = dir.join(format!("{:x}.toml", Sha256::digest(content.as_bytes())));
        if std::fs::read(&path).ok().as_deref() != Some(content.as_bytes()) {
            wegent_filesystem::atomic_file::write_atomic_file(&path, content.as_bytes())
                .map_err(|e| e.to_string())?;
        }
        for (key, value) in [
            ("description", role.description.as_str()),
            (
                "config_file",
                path.to_str().ok_or("invalid Codex role path")?,
            ),
        ] {
            overrides.push(format!(
                "{}={}",
                toml_key_path(&["agents", &name, key]),
                toml_value(value)
            ));
        }
    }
    Ok(overrides)
}

fn member_upstream(config: &Value) -> Result<LocalModelProxyUpstream, String> {
    let mut env = config["env"].clone();
    if let Some(format) = config["apiFormat"].as_str() {
        if let Some(map) = env.as_object_mut() {
            map.insert("api_format".into(), Value::String(format.to_owned()));
        }
    }
    local_model_proxy::upstream_from_model_config(&env)?
        .filter(|upstream| {
            upstream.model_id.is_some()
                && !(upstream.is_official_chatgpt_codex() && upstream.api_key.is_empty())
        })
        .ok_or_else(|| "Missing fixed cloud configuration for Codex team member".to_owned())
}
