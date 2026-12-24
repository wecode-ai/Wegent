// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use sha2::{Digest, Sha256};

use super::*;

pub(in crate::agents) mod skills;

pub(in crate::agents) fn enabled(request: &ExecutionRequest) -> Result<bool, String> {
    let shared = crate::agents::codex::coordinate_team(request)
        && request.bot[0]["native_capability_scope"] == "bot"
        && !request.project_group_execution()
        && crate::runtime_work::external_work_kind(request).is_none()
        && !crate::task_runtime::mcp::has_manager_grant(request)?;
    if shared && !super::super::coordinate_dispatch::exclusive_resources(request).is_empty() {
        return Err(
            "Codex Coordinate cannot share a Team that declares exclusive resources".into(),
        );
    }
    Ok(shared)
}

pub(in crate::agents) struct TeamMcps {
    pub servers: BTreeMap<String, Value>,
    pub role_aliases: BTreeMap<String, BTreeMap<String, String>>,
}

pub(in crate::agents) fn collect_mcps(request: &ExecutionRequest) -> TeamMcps {
    let mut definitions = Vec::new();
    for (index, bot) in request.bot.as_array().into_iter().flatten().enumerate() {
        let role = native_role_name(bot);
        let mut entries = BTreeMap::new();
        append_definitions(bot_mcp_servers_value(bot), request, &mut entries);
        if index == 0 && bot["capability_mode"] == "follow_device" {
            append_array(&request.mcp_servers, request, &mut entries);
        }
        definitions.extend(
            entries
                .into_iter()
                .map(|(name, definition)| (name, definition, role.clone())),
        );
    }
    let mut reserved: BTreeSet<_> = definitions
        .iter()
        .map(|(name, _, _)| name.clone())
        .collect();
    let mut distinct = BTreeMap::new();
    let mut servers = BTreeMap::new();
    let mut role_aliases = BTreeMap::<String, BTreeMap<String, String>>::new();
    for (name, mut definition, role) in definitions {
        definition.sort_all_objects();
        let digest: [u8; 32] = Sha256::digest(definition.to_string()).into();
        let alias = distinct.entry((name.clone(), digest)).or_insert_with(|| {
            let alias = if servers.contains_key(&name) {
                available_alias(&name, &role, &mut reserved)
            } else {
                name.clone()
            };
            servers.insert(alias.clone(), definition);
            alias
        });
        if *alias != name {
            role_aliases
                .entry(role)
                .or_default()
                .insert(name, alias.clone());
        }
    }
    TeamMcps {
        servers,
        role_aliases,
    }
}

fn append_definitions(
    value: Option<&Value>,
    request: &ExecutionRequest,
    target: &mut BTreeMap<String, Value>,
) {
    match value {
        Some(Value::Array(servers)) => append_array(servers, request, target),
        Some(Value::Object(servers)) => {
            for (name, server) in servers {
                insert_definition(name, server, request, target);
            }
        }
        _ => (),
    }
}

fn append_array(
    servers: &[Value],
    request: &ExecutionRequest,
    target: &mut BTreeMap<String, Value>,
) {
    for server in servers {
        if let Some(name) = server["name"].as_str() {
            insert_definition(name, server, request, target);
        }
    }
}

fn insert_definition(
    name: &str,
    server: &Value,
    request: &ExecutionRequest,
    target: &mut BTreeMap<String, Value>,
) {
    let name = crate::mcp_utils::replace_mcp_server_variables(&json!(name), Some(request));
    let Some(name) = name.as_str().filter(|name| !name.trim().is_empty()) else {
        return;
    };
    if codex_mcp::is_managed_server(name)
        || matches!(
            name,
            crate::browser_mcp::WEWORK_BROWSER_MCP_SERVER_NAME
                | crate::computer_use_mcp::WEWORK_COMPUTER_USE_MCP_SERVER_NAME
                | "wework_diagnostics"
        )
    {
        return;
    }
    if let Some(mut server) = server.as_object().cloned() {
        server.remove("name");
        // Replace a definition in full. Never combine credentials or approval
        // policies from different transports.
        target.insert(name.to_owned(), Value::Object(server));
    }
}

fn available_alias(name: &str, role: &str, reserved: &mut BTreeSet<String>) -> String {
    let digest = format!("{:x}", Sha256::digest(format!("{name}\0{role}")));
    let base = format!("wegent-mcp-{}", &digest[..16]);
    let mut candidate = base.clone();
    let mut suffix = 1;
    while !reserved.insert(candidate.clone()) {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    candidate
}
