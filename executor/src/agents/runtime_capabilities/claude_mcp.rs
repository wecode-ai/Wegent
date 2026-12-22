// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use serde_json::{json, Value};

use crate::{
    agents::claude_options::{
        extract_claude_mcp_templates, extract_raw_mcp_templates, merge_claude_mcp_servers,
    },
    process::CommandSpec,
    protocol::ExecutionRequest,
};

use super::mcp_environment::{bind_available_context, retain_available_servers, visit_strings};
#[cfg(test)]
use super::mcp_environment::{bind_context, context_variable};

pub(super) async fn validate_role_runtime(binary: &str) -> Result<(), String> {
    // Older runtimes accept the role definition but do not enforce MCP exclusions.
    let mut command = tokio::process::Command::new(binary);
    command.arg("--version").kill_on_drop(true);
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), command.output()).await;
    if result.is_ok_and(|output| {
        output.is_ok_and(|output| {
            output.status.success()
                && supports_mcp_exclusions(&String::from_utf8_lossy(&output.stdout))
        })
    }) {
        return Ok(());
    }
    Err("ClaudeCode Coordinate MCP roles require ClaudeCode 2.1.310 or later".into())
}

fn supports_mcp_exclusions(output: &str) -> bool {
    let Some(version) = output.split_whitespace().next() else {
        return false;
    };
    let mut parts = version.split('.').map(str::parse::<u64>);
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(Ok(major)), Some(Ok(minor)), Some(Ok(patch)), None) => {
            (major, minor, patch) >= (2, 1, 310)
        }
        _ => false,
    }
}

pub(super) fn prepare(
    home: &Path,
    request: &ExecutionRequest,
    global_mcps: &BTreeMap<String, Value>,
    mut spec: CommandSpec,
    coordinate: Option<super::ClaudeCoordinate>,
) -> Result<(CommandSpec, bool), String> {
    crate::task_runtime::mcp::has_bound_issue_context(request)?;
    let manager = crate::task_runtime::mcp::native_project_manager(request)?;
    let original = request;
    let member_request;
    let request = if manager {
        member_request = crate::agents::manager_tools::shell_request(request);
        &member_request
    } else {
        request
    };
    let path = home.join("mcp.json");
    let mut incoming = extract_claude_mcp_templates(request, global_mcps);
    let team = wegent_execution_contracts::is_coordinate_team(request)
        && request.bot.as_array().is_some_and(|bots| bots.len() > 1);
    let isolated = team || request.project_group_execution();
    let saved = if isolated {
        // Claude's MCP transport schema drops Codex's per-tool ACL fields.
        // Validate them before transport normalization removes this information.
        for (name, raw) in extract_raw_mcp_templates(request, global_mcps) {
            if raw["enabled"] == false {
                incoming.remove(&name);
                continue;
            }
            validate_tool_policy(&name, &raw)?;
        }
        spec = spec.arg("--strict-mcp-config");
        Ok(incoming.clone())
    } else if fs::symlink_metadata(&path).is_ok_and(|meta| !meta.is_file()) {
        Err("Claude MCP config must be a regular file".to_owned())
    } else {
        merge_claude_mcp_servers(&path, incoming.clone())
    };
    let persistable = saved.is_ok();
    let mut servers = saved.unwrap_or_else(|_| {
        super::mcp_environment::log_server_unavailable(
            request,
            "claude_mcps",
            "configuration_file",
        );
        incoming
    });
    // Executor-managed endpoints and grants are authoritative for this execution.
    for name in [
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
        crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME,
        crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME,
        crate::workbench_control::SERVER_NAME,
    ] {
        servers.remove(name);
    }
    if let Some(plan) = &coordinate {
        servers.retain(|name, _| !plan.exclusive.contains(name));
    }
    let configured = servers.keys().cloned().collect::<Vec<_>>();
    let mut environment = BTreeMap::new();
    retain_available_servers(&mut servers, request, "configuration", |_, server| {
        crate::mcp_utils::validate_mcp_server_definition(server)?;
        Ok(true)
    });
    bind_available_context(&mut servers, request, &mut environment);
    let mut managed = BTreeMap::new();
    if manager {
        spec = bind_manager_roles(request, spec, &servers, &environment)?;
    }
    super::inject_managed_wework_mcps(original, &mut managed)?;
    for (name, server) in &mut managed {
        bind_transport_environment(name, server, &["url", "headers"], &mut environment)?;
    }
    servers.extend(managed);
    let mut requires_role_exclusions = false;
    if let Some(plan) = coordinate {
        (spec, requires_role_exclusions) = bind_coordinate_roles(
            spec,
            &servers,
            &environment,
            plan.definitions,
            plan.member_mcps,
        )?;
    }
    let config = json!({"mcpServers": servers});
    let persisted = !isolated && persistable && {
        let previous = fs::read(&path)
            .ok()
            .and_then(|content| serde_json::from_slice::<Value>(&content).ok());
        previous.as_ref() == Some(&config) || super::write_json_file(&path, &config).is_ok()
    };
    if !persisted {
        if !isolated {
            super::mcp_environment::log_server_unavailable(
                request,
                "claude_mcps",
                "configuration_write",
            );
        }
        // Native JSON input retains independent services when persistence fails.
        // Keep every transport value in the child environment, never in argv.
        retain_available_servers(
            &mut servers,
            request,
            "inline_configuration",
            |name, server| {
                *server = crate::agents::claude_options::normalize_mcp_server_for_claude(server);
                bind_transport_environment(
                    &format!("inline:{name}"),
                    server,
                    &["command", "args", "env", "url", "headers"],
                    &mut environment,
                )?;
                Ok(true)
            },
        );
        spec = spec
            .arg("--mcp-config")
            .arg(json!({"mcpServers": servers}).to_string());
    } else {
        spec = spec
            .arg("--mcp-config")
            .arg(path.display().to_string())
            .env("WEGENT_MCP_CONFIG_PATH", path.display().to_string());
    }
    for (key, value) in environment {
        spec = spec.env(key, value);
    }
    if request.extra.get("enable_tools").and_then(Value::as_bool) != Some(false)
        && configured.iter().any(|name| !servers.contains_key(name))
    {
        let hint = super::mcp_environment::UNAVAILABLE_HINT;
        if let Some(index) = spec
            .args()
            .windows(2)
            .position(|args| args[0] == "--append-system-prompt")
        {
            let prompt = format!("{}\n\n{hint}", spec.args()[index + 1]);
            spec.replace_arg(index + 1, prompt);
        } else {
            spec = spec.arg("--append-system-prompt").arg(hint);
        }
    }
    Ok((spec, requires_role_exclusions))
}

fn validate_tool_policy(name: &str, raw: &Value) -> Result<(), String> {
    if crate::mcp_utils::has_native_mcp_tool_policy(raw) {
        return Err(format!(
            "Claude native Team cannot enforce the MCP tool policy for {name}"
        ));
    }
    Ok(())
}

fn bind_manager_roles(
    request: &ExecutionRequest,
    spec: CommandSpec,
    parent: &BTreeMap<String, Value>,
    environment: &BTreeMap<String, String>,
) -> Result<CommandSpec, String> {
    let parent = comparable_parent_transports(parent, environment);
    let mut roles = serde_json::to_value(super::coordinate_roles(request, "ClaudeCode")?)
        .map_err(|e| e.to_string())?;
    let mut member = request.clone();
    member.mcp_servers.clear();
    for bot in request.bot.as_array().into_iter().flatten().skip(1) {
        let role_name = super::native_role_name(bot);
        let role = &mut roles[&role_name];
        member.bot = json!([bot]);
        let (member_mcps, shared) = role_transports(member_servers(&member)?, &role_name, &parent);
        if role.get("tools").is_some() {
            let names = shared.iter().map(String::as_str).chain(
                member_mcps
                    .iter()
                    .filter_map(|server| server.as_object()?.keys().next().map(String::as_str)),
            );
            role["tools"] = json!(names.map(|name| format!("mcp__{name}")).collect::<Vec<_>>());
        }
        role["mcpServers"] = json!(member_mcps);
    }
    initialize_roles(spec, roles)
}

pub(super) fn coordinate_member_servers(
    bot: &Value,
    request: &ExecutionRequest,
    context: &Value,
    exclusive: &BTreeSet<String>,
) -> Result<(BTreeMap<String, Value>, Vec<String>), String> {
    let mut unavailable = Vec::new();
    let connectors = request
        .extra
        .get("task_data")
        .and_then(|data| data.get("user_mcps"));
    let find = |path: &str| {
        if let Some(key) = path.strip_prefix("task_data.user_mcps.") {
            crate::mcp_utils::get_nested_value(connectors, key)
        } else {
            crate::mcp_utils::get_nested_value(Some(context), path)
        }
    };
    let mut servers = BTreeMap::new();
    for (name, mut raw) in crate::agents::claude_options::member_mcp_templates(bot, request) {
        if raw["enabled"] == false || exclusive.contains(&name) {
            continue;
        }
        let required = raw["required"] == true;
        if normalize_member_server(&name, &mut raw)
            .and_then(|()| bind_member_server(&mut raw, find, None))
            .is_ok()
        {
            servers.insert(name, raw);
            continue;
        }
        let label = if valid_mcp_alias(&name) {
            name
        } else {
            "invalid name".into()
        };
        if required && request.platform_device_execution {
            return Err(format!(
                "Claude native Team cannot enforce the required MCP configuration ({label})"
            ));
        }
        unavailable.push(label);
    }
    Ok((servers, unavailable))
}

fn bind_member_server<'a>(
    server: &mut Value,
    find: impl Fn(&str) -> Option<&'a Value>,
    token: Option<&str>,
) -> Result<(), String> {
    let mut bindings = BTreeMap::new();
    super::mcp_environment::bind_server_context_with_lookup(server, find, token, &mut bindings)?;
    super::mcp_environment::resolve_context(server, &bindings)?;
    crate::mcp_utils::validate_mcp_server_definition(server)
}

pub(super) fn coordinate_member_request(request: &ExecutionRequest) -> ExecutionRequest {
    ExecutionRequest {
        task_id: request.task_id.clone(),
        subtask_id: request.subtask_id.clone(),
        backend_url: request.backend_url.clone(),
        team_namespace: request.team_namespace.clone(),
        project_workspace_path: request.project_workspace_path.clone(),
        ..Default::default()
    }
}

fn bind_coordinate_roles(
    spec: CommandSpec,
    parent: &BTreeMap<String, Value>,
    environment: &BTreeMap<String, String>,
    mut roles: Value,
    member_mcps: BTreeMap<String, BTreeMap<String, Value>>,
) -> Result<(CommandSpec, bool), String> {
    let mut requires_role_exclusions = false;
    let mut has_inline_transport = false;
    let parent = comparable_parent_transports(parent, environment);
    for (name, servers) in member_mcps {
        if let Some(role) = roles.get_mut(&name) {
            let (mcp, shared) = role_transports(servers, &name, &parent);
            let mut excluded = Vec::new();
            for server_name in parent
                .keys()
                .copied()
                .filter(|server| !shared.contains(*server))
            {
                if !valid_mcp_alias(server_name) {
                    return Err(
                        "ClaudeCode cannot reliably exclude a parent MCP with an unsupported name"
                            .into(),
                    );
                }
                excluded.push(format!("mcp__{server_name}__*"));
            }
            // Keep the CLI's effective built-in tools and permission mode.
            if !excluded.is_empty() {
                requires_role_exclusions = true;
                role["disallowedTools"] = json!(excluded);
            }
            if !mcp.is_empty() {
                has_inline_transport = true;
                role["mcpServers"] = json!(mcp);
            }
        }
    }
    // Shared transports already live in the root MCP configuration. Register
    // those role definitions at process start; inline credentials require stdin.
    let spec = if has_inline_transport {
        initialize_roles(spec, roles)?
    } else {
        spec.arg("--agents").arg(roles.to_string())
    };
    Ok((spec, requires_role_exclusions))
}

fn valid_mcp_alias(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("__")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn configured_member_servers(member: &ExecutionRequest) -> BTreeMap<String, Value> {
    let mut servers = extract_raw_mcp_templates(member, &BTreeMap::new());
    servers.retain(|_, server| server["enabled"] != false);
    servers
}

fn normalize_member_server(name: &str, server: &mut Value) -> Result<(), String> {
    if !valid_mcp_alias(name)
        || matches!(
            name,
            crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME
                | crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME
                | crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME
                | crate::workbench_control::SERVER_NAME
        )
    {
        return Err(format!("Invalid native member MCP server name: {name}"));
    }
    validate_tool_policy(name, server)?;
    *server = crate::agents::claude_options::normalize_mcp_server_for_claude(server);
    Ok(())
}

fn member_servers(member: &ExecutionRequest) -> Result<BTreeMap<String, Value>, String> {
    let mut servers = configured_member_servers(member);
    for (name, server) in &mut servers {
        normalize_member_server(name, server)?;
    }
    let context = member.variable_context();
    retain_available_servers(&mut servers, member, "native_member_binding", |_, raw| {
        bind_member_server(
            raw,
            |key| crate::mcp_utils::get_nested_value(Some(&context), key),
            member.auth_token.as_deref(),
        )
        .map(|()| true)
    });
    Ok(servers)
}

fn comparable_parent_transports<'a>(
    servers: &'a BTreeMap<String, Value>,
    environment: &BTreeMap<String, String>,
) -> BTreeMap<&'a str, Option<Value>> {
    servers
        .iter()
        .map(|(name, server)| {
            let mut transport =
                crate::agents::claude_options::normalize_mcp_server_for_claude(server);
            let resolved = super::mcp_environment::resolve_context(&mut transport, environment)
                .ok()
                .map(|()| transport);
            (name.as_str(), resolved)
        })
        .collect()
}

fn role_transports(
    servers: BTreeMap<String, Value>,
    role_name: &str,
    parent: &BTreeMap<&str, Option<Value>>,
) -> (Vec<Value>, BTreeSet<String>) {
    let mut member_mcps = Vec::new();
    let mut shared = BTreeSet::new();
    let mut occupied: BTreeSet<_> = servers.keys().cloned().collect();
    for (name, server) in servers {
        if parent.get(name.as_str()).and_then(Option::as_ref) == Some(&server) {
            shared.insert(name);
            continue;
        }
        let alias = if parent.contains_key(name.as_str()) {
            use sha2::{Digest, Sha256};
            let scope = format!("{:x}", Sha256::digest(role_name.as_bytes()));
            let prefix = format!("bot_{}_{name}", &scope[..12]);
            let alias = std::iter::once(prefix.clone())
                .chain((1..).map(|suffix| format!("{prefix}_{suffix}")))
                .find(|alias| {
                    !parent.contains_key(alias.as_str()) && occupied.insert(alias.clone())
                })
                .expect("MCP aliases cannot exhaust the available suffixes");
            alias
        } else {
            name
        };
        member_mcps.push(json!({(alias): server}));
    }
    (member_mcps, shared)
}

fn initialize_roles(spec: CommandSpec, roles: Value) -> Result<CommandSpec, String> {
    let initialize = json!({"type":"control_request","request_id":"wegent_roles","request":{"subtype":"initialize","agents":roles}});
    let input = format!(
        "{initialize}\n{}",
        spec.stdin_input()
            .ok_or("Claude manager needs stream-json input")?
    );
    Ok(spec.stdin(input))
}

fn bind_transport_environment(
    name: &str,
    server: &mut Value,
    fields: &[&str],
    environment: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let mut bindings = BTreeMap::new();
    for field in fields {
        let Some(value) = server.get_mut(*field) else {
            continue;
        };
        super::mcp_environment::resolve_context(value, environment)?;
        let mut index = 0;
        visit_strings(value, &mut |text| {
            use sha2::{Digest, Sha256};
            let variable = format!(
                "WEGENT_MCP_MANAGED_{:x}",
                Sha256::digest(format!("{name}:{field}:{index}").as_bytes())
            );
            index += 1;
            bindings.insert(variable.clone(), text.clone());
            *text = format!("${{{variable}}}");
            Ok(())
        })?;
    }
    environment.extend(bindings);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prepare(
        home: &Path,
        request: &ExecutionRequest,
        global_mcps: &BTreeMap<String, Value>,
        spec: CommandSpec,
    ) -> Result<CommandSpec, String> {
        let mut request = request.clone();
        let (roles, _) = crate::agents::coordinate_dispatch::prepare(&mut request)?;
        super::prepare(home, &request, global_mcps, spec, roles).map(|(spec, _)| spec)
    }

    #[test]
    fn optional_mcps_are_removed_when_unconfigured_and_can_be_enabled_again() {
        let home = tempfile::tempdir().unwrap();
        let connector = json!({"name": "connector", "type": "http",
            "url": "${{backend_api_url}}/mcp/connectors/sse",
            "headers": {"Authorization": "Bearer ${{task_token}}"}});
        let mut request = ExecutionRequest {
            auth_token: Some("synthetic-task-token".to_owned()),
            mcp_servers: vec![
                json!({"name": "custom-example", "type": "http", "url": "${{task_data.user_mcps.example.services.storage.credentials.url}}"}),
                json!({"name": "web", "type": "http", "url": "https://example.test/web"}),
                connector.clone(),
            ],
            ..Default::default()
        };
        let configured = json!({"user_mcps": {"example": {"services": {"storage": {
            "enabled": true, "credentials": {"url": "https://example.test/table?token=synthetic-secret"}
        }}}}});
        // A fresh request without credentials must still prepare the web service.
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude")
                .arg("--append-system-prompt")
                .arg("Existing task instructions"),
        )
        .unwrap();
        assert!(spec.args().windows(2).any(|args| {
            args[0] == "--append-system-prompt"
                && args[1].starts_with("Existing task instructions\n\n")
                && args[1].contains(super::super::mcp_environment::UNAVAILABLE_HINT)
        }));
        let path = home.path().join("mcp.json");
        let config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(config["mcpServers"].get("custom-example").is_none());
        assert!(config["mcpServers"].get("connector").is_none());
        assert!(config["mcpServers"].get("web").is_some());

        request.backend_url = Some("https://first.example/api/".to_owned());
        request
            .extra
            .insert("task_data".to_owned(), configured.clone());
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        let variable =
            context_variable("task_data.user_mcps.example.services.storage.credentials.url");
        assert_eq!(
            spec.envs()[&variable],
            "https://example.test/table?token=synthetic-secret"
        );
        let backend_variable = context_variable("backend_api_url");
        assert_eq!(spec.envs()[&backend_variable], "https://first.example/api");
        assert!(!fs::read_to_string(&path)
            .unwrap()
            .contains("synthetic-secret"));

        // Disabling the service must remove its persisted reference on later turns.
        request.extra.clear();
        request.backend_url = None;
        request.mcp_servers.clear();
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        let config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(config["mcpServers"].get("custom-example").is_none());
        assert!(config["mcpServers"].get("connector").is_none());
        assert!(config["mcpServers"].get("web").is_some());
        assert!(!spec.envs().contains_key(&variable));
        assert!(!spec.envs().contains_key(&backend_variable));
        assert!(!spec.envs().contains_key(&context_variable("task_token")));

        request.backend_url = Some("https://second.example/deployment/api/".to_owned());
        request.auth_token = Some("synthetic-next-token".to_owned());
        request.extra.insert("task_data".to_owned(), configured);
        request.mcp_servers = vec![
            json!({"name": "custom-example", "type": "http",
                "url": "${{task_data.user_mcps.example.services.storage.credentials.url}}"}),
            connector,
        ];
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert!(spec.envs().contains_key(&variable));
        assert_eq!(
            spec.envs()[&backend_variable],
            "https://second.example/deployment/api"
        );
        assert_eq!(
            spec.envs()[&context_variable("task_token")],
            "synthetic-next-token"
        );
        let config: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(config["mcpServers"].get("custom-example").is_some());
        assert!(config["mcpServers"].get("connector").is_some());
    }

    #[test]
    fn stable_file_retains_services_and_rebinds_omitted_task_context() {
        let home = tempfile::tempdir().unwrap();
        let mut request = ExecutionRequest {
            task_id: "first-task".to_owned(),
            auth_token: Some("synthetic-first-secret".to_owned()),
            mcp_servers: vec![json!({
                "name": "skill-tool", "type": "http", "url": "https://example.test/mcp",
                "headers": {"Authorization": "Bearer ${{auth_token}}", "X-Task": "${{ task_id }}"}
            })],
            ..Default::default()
        };
        let first = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        let path = home.path().join("mcp.json");
        let content = fs::read_to_string(&path).unwrap();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        assert!(!content.contains("synthetic-first-secret"));
        assert!(!content.contains("first-task"));
        assert_eq!(
            first.envs()[&context_variable("auth_token")],
            "synthetic-first-secret"
        );
        request.auth_token = Some("synthetic-second-secret".to_owned());
        request.task_id = "second-task".to_owned();
        request.mcp_servers.clear();
        let second = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert_eq!(first.args(), second.args());
        assert_eq!(fs::read_to_string(&path).unwrap(), content);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
        assert_eq!(
            second.envs()[&context_variable("auth_token")],
            "synthetic-second-secret"
        );
        assert_eq!(second.envs()[&context_variable("task_id")], "second-task");
        assert!(!second.args().join(" ").contains("synthetic-second-secret"));

        request.auth_token = None;
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert!(!spec.envs().contains_key(&context_variable("auth_token")));
        assert!(!spec.envs().contains_key(&context_variable("task_id")));
        let config: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        assert!(config["mcpServers"].get("skill-tool").is_none());
    }

    #[test]
    fn same_name_replaces_config_and_invalid_json_is_preserved() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("mcp.json");
        fs::write(&path, json!({"mcpServers": {
            "keep": {"command": "keep"},
            "replace": {"type": "http", "url": "https://old.example", "headers": {"Authorization": "old"}}
        }}).to_string()).unwrap();
        let request = ExecutionRequest {
            mcp_servers: vec![json!({"name": "replace", "type": "stdio", "command": "new"})],
            ..Default::default()
        };
        prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        let config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["mcpServers"].as_object().unwrap().len(), 3);
        assert_eq!(config["mcpServers"]["keep"], json!({"command": "keep"}));
        assert_eq!(config["mcpServers"]["wework_space"]["type"], "http");
        assert_eq!(
            config["mcpServers"]["replace"],
            json!({"type": "stdio", "command": "new"})
        );
        fs::write(&path, "{broken").unwrap();
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert_inline_replacement(&spec);
        assert_eq!(fs::read_to_string(&path).unwrap(), "{broken");
        #[cfg(unix)]
        {
            let external = home.path().join("external-mcp.json");
            fs::write(&external, "protected configuration").unwrap();
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(&external, &path).unwrap();
            let spec = prepare(
                home.path(),
                &request,
                &BTreeMap::new(),
                CommandSpec::new("claude"),
            )
            .unwrap();
            assert_inline_replacement(&spec);
            assert_eq!(
                fs::read_to_string(external).unwrap(),
                "protected configuration"
            );
        }
    }

    fn assert_inline_replacement(spec: &CommandSpec) {
        let input = spec
            .args()
            .windows(2)
            .find(|args| args[0] == "--mcp-config")
            .unwrap();
        let mut config: Value = serde_json::from_str(&input[1]).unwrap();
        assert!(!spec.envs().contains_key("WEGENT_MCP_CONFIG_PATH"));
        super::super::mcp_environment::resolve_context(&mut config, spec.envs()).unwrap();
        assert_eq!(config["mcpServers"]["replace"]["command"], "new");
        assert!(config["mcpServers"].get("keep").is_none());
        assert!(input[1].contains("${WEGENT_MCP_MANAGED_"));
    }

    #[test]
    fn inline_configuration_keeps_credentials_out_of_arguments() {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join("mcp.json"), "{broken").unwrap();
        let request = ExecutionRequest {
            mcp_servers: vec![json!({"name":"healthy", "type":"http",
                "url":"https://example.test/mcp?token=synthetic-private",
                "headers":{"Authorization":"Bearer synthetic-private"}})],
            ..Default::default()
        };
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert!(!spec.args().join(" ").contains("synthetic-private"));
        let input = spec
            .args()
            .windows(2)
            .find(|args| args[0] == "--mcp-config")
            .unwrap();
        let mut config: Value = serde_json::from_str(&input[1]).unwrap();
        super::super::mcp_environment::resolve_context(&mut config, spec.envs()).unwrap();
        assert_eq!(
            config["mcpServers"]["healthy"]["headers"]["Authorization"],
            "Bearer synthetic-private"
        );
        assert_eq!(
            config["mcpServers"]["healthy"]["url"],
            "https://example.test/mcp?token=synthetic-private"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("mcp.json")).unwrap(),
            "{broken"
        );
    }

    #[test]
    fn coordinate_claude_rejects_tool_filters_before_transport_normalization() {
        let home = tempfile::tempdir().unwrap();
        let mut request = ExecutionRequest {
            bot: json!([{}, {}]),
            mcp_servers: vec![json!({"name":"restricted","type":"http",
                "url":"https://test.invalid","enabled_tools":["read"]})],
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        let error = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap_err();
        assert!(error.contains("cannot enforce the MCP tool policy"));
    }

    #[test]
    fn coordinate_roles_load_only_this_invocations_mcp_configuration() {
        let _environment = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("mcp.json");
        let saved = json!({"mcpServers":{"other":{"command":"other"}}}).to_string();
        fs::write(&path, &saved).unwrap();
        let mut request = ExecutionRequest {
            bot: json!([
                {
                    "native_capability_scope": "bot",
                    "mcp_servers": {"current": {"command": "current"}}
                },
                {}
            ]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert!(spec.args().iter().any(|arg| arg == "--strict-mcp-config"));
        let arg = spec
            .args()
            .windows(2)
            .find(|args| args[0] == "--mcp-config")
            .unwrap();
        let config: Value = serde_json::from_str(&arg[1]).unwrap();
        assert!(config["mcpServers"].get("current").is_some());
        assert!(config["mcpServers"].get("other").is_none());
        assert_eq!(fs::read_to_string(path).unwrap(), saved);
    }

    #[test]
    fn project_group_execution_preserves_project_tools_without_personal_connections() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("mcp.json");
        let saved = json!({"mcpServers":{"personal":{"command":"personal"}}}).to_string();
        fs::write(&path, &saved).unwrap();
        let request: ExecutionRequest = serde_json::from_value(json!({
            "task_data":{"project_group_execution":true},
            "bot":[{"mcp_servers":{"project":{"command":"project"}}}]
        }))
        .unwrap();
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        assert!(spec.args().iter().any(|arg| arg == "--strict-mcp-config"));
        let args = spec
            .args()
            .windows(2)
            .find(|args| args[0] == "--mcp-config")
            .unwrap();
        let config: Value = serde_json::from_str(&args[1]).unwrap();
        assert!(config["mcpServers"].get("project").is_some());
        assert!(config["mcpServers"].get("personal").is_none());
        assert_eq!(fs::read_to_string(path).unwrap(), saved);
    }

    #[test]
    fn manager_registers_healthy_member_transports_when_other_mcps_lack_context() {
        let home = tempfile::tempdir().unwrap();
        let mut request = ExecutionRequest {
            auth_token: Some("host-manager-secret".into()),
            bot: json!([{"native_capability_scope":"bot"}, {"name":"member",
            "mcp_servers":{
                "private":{"command":"member-command","env":{"KEY":"member-secret"}},
                "optional":{"url":"${{task_data.user_mcps.fixture.url}}"},
                "required":{"url":"https://fixture.invalid/${{task_data.required_context}}"},
                "host_grant":{"url":"https://fixture.invalid/mcp",
                    "headers":{"Authorization":"Bearer ${{auth_token}}"}},
                "stale_grant":{"url":"https://fixture.invalid/mcp",
                    "headers":{"Authorization":"Bearer ${{task_token}}"}}
            }}]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        request
            .extra
            .insert("task_token".into(), json!("stale-host-fixture"));
        request.extra.insert(
            "origin".into(),
            json!({"type":"issue_dispatch","dispatchRole":"manager",
            "loopItemId":"i","cloudProjectId":"p"}),
        );
        let spec = prepare(
            home.path(),
            &request,
            &BTreeMap::new(),
            CommandSpec::new("claude").stdin("user input"),
        )
        .unwrap();
        let input = spec.stdin_input().unwrap();
        let init: Value = serde_json::from_str(input.lines().next().unwrap()).unwrap();
        let roles = init["request"]["agents"].as_object().unwrap();
        assert_eq!(roles.len(), 1);
        let role = roles.values().next().unwrap();
        assert_eq!(role["tools"], json!(["mcp__private"]));
        assert_eq!(role["mcpServers"].as_array().unwrap().len(), 1);
        assert_eq!(
            role["mcpServers"][0]["private"]["env"]["KEY"],
            "member-secret"
        );
        assert!(!input.contains("host-manager-secret"));
        assert!(!input.contains("stale-host-fixture"));
        assert!(!spec
            .args()
            .iter()
            .any(|arg| arg.contains("member-secret") || arg.contains("host-manager-secret")));
        let root_config = spec
            .args()
            .windows(2)
            .find(|args| args[0] == "--mcp-config")
            .unwrap();
        let root: Value = serde_json::from_str(&root_config[1]).unwrap();
        assert!(root["mcpServers"].get("private").is_none());
        assert!(root["mcpServers"]
            .get(crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME)
            .is_none());
    }

    #[test]
    fn cloud_member_keeps_native_tools_and_uses_its_own_mcp_transport() {
        let root = json!({"type":"http","url":"https://fixture.invalid/mcp",
            "headers":{"Authorization":"root-fixture"}});
        let member = json!({"type":"http","url":"https://fixture.invalid/mcp",
            "headers":{"Authorization":"member-fixture"}});
        let request = ExecutionRequest {
            bot: json!([{}, {"name":"reviewer","mcp_servers":{"review":member}}]),
            ..ExecutionRequest::default()
        };
        let spec = CommandSpec::new("claude")
            .arg("--disallowedTools")
            .arg("EnterWorktree")
            .stdin("user input");
        let roles = json!({"reviewer":{"prompt":"Role prompt"}});
        let context = coordinate_member_request(&request).variable_context();
        let (role_servers, unavailable) =
            coordinate_member_servers(&request.bot[1], &request, &context, &BTreeSet::new())
                .unwrap();
        assert!(unavailable.is_empty());
        let member_mcps = BTreeMap::from([("reviewer".into(), role_servers)]);
        let (bound, requires_role_exclusions) = bind_coordinate_roles(
            spec.clone(),
            &BTreeMap::from([("review".into(), root.clone())]),
            &BTreeMap::new(),
            roles.clone(),
            member_mcps.clone(),
        )
        .unwrap();
        assert!(requires_role_exclusions);
        assert_eq!(bound.args(), &["--disallowedTools", "EnterWorktree"]);
        let input = bound.stdin_input().unwrap();
        let init: Value = serde_json::from_str(input.lines().next().unwrap()).unwrap();
        let role = &init["request"]["agents"]["reviewer"];
        assert!(role.get("tools").is_none());
        assert_eq!(role["disallowedTools"], json!(["mcp__review__*"]));
        let record = role["mcpServers"][0].as_object().unwrap();
        let (alias, config) = record.iter().next().unwrap();
        assert_ne!(alias, "review");
        assert_eq!(config["headers"]["Authorization"], "member-fixture");
        assert!(!input.contains("root-fixture"));
        assert_eq!(input.lines().nth(1), Some("user input"));

        let (degraded, requires_role_exclusions) = bind_coordinate_roles(
            CommandSpec::new("claude").stdin("user input"),
            &BTreeMap::from([("review".into(), root)]),
            &BTreeMap::new(),
            roles.clone(),
            BTreeMap::from([("reviewer".into(), BTreeMap::new())]),
        )
        .unwrap();
        assert!(requires_role_exclusions);
        let registered: Value = serde_json::from_str(&degraded.args()[1]).unwrap();
        let role = &registered["reviewer"];
        assert_eq!(role["prompt"], "Role prompt");
        assert!(role.get("mcpServers").is_none());
        assert_eq!(role["disallowedTools"], json!(["mcp__review__*"]));
        assert!(!degraded.args()[1].contains("root-fixture"));
        assert!(!degraded.args()[1].contains("member-fixture"));
        assert_eq!(degraded.stdin_input(), Some("user input"));
        let (_, requires_role_exclusions) =
            bind_coordinate_roles(spec, &BTreeMap::new(), &BTreeMap::new(), roles, member_mcps)
                .unwrap();
        assert!(!requires_role_exclusions);
        assert!(!supports_mcp_exclusions("2.1.143 (Claude Code)"));
        assert!(supports_mcp_exclusions("2.1.310 (Claude Code)"));
    }

    #[test]
    fn role_transports_compare_resolved_values_and_keep_registration_names_unique() {
        let context_key = context_variable("backend_api_url");
        let root = BTreeMap::from([(
            "review".into(),
            json!({"type":"http","url":format!("${{{context_key}}}/mcp")}),
        )]);
        let resolved = comparable_parent_transports(
            &root,
            &BTreeMap::from([(context_key, "https://root.fixture.invalid".into())]),
        );
        let identical = json!({"type":"http","url":"https://root.fixture.invalid/mcp"});
        let distinct = json!({"type":"http","url":"https://member.fixture.invalid/mcp"});
        let (inline, shared) = role_transports(
            BTreeMap::from([("review".into(), identical)]),
            "worker",
            &resolved,
        );
        assert!(inline.is_empty());
        assert_eq!(shared, BTreeSet::from(["review".into()]));
        assert!(root["review"]["url"].as_str().unwrap().starts_with("${"));

        let (initial, _) = role_transports(
            BTreeMap::from([("review".into(), distinct.clone())]),
            "worker",
            &resolved,
        );
        let alias = initial[0].as_object().unwrap().keys().next().unwrap();
        let (inline, _) = role_transports(
            BTreeMap::from([
                ("review".into(), distinct.clone()),
                (alias.clone(), json!({})),
            ]),
            "worker",
            &resolved,
        );
        let registered: BTreeMap<_, _> = inline
            .iter()
            .flat_map(|entry| entry.as_object().unwrap())
            .collect();
        assert_eq!(registered.len(), 2);
        assert_eq!(registered[alias], &json!({}));
        assert_eq!(registered[&format!("{alias}_1")], &distinct);
    }

    #[test]
    fn cloud_member_reports_a_missing_task_token_without_inheriting_the_leaders_token() {
        let mut request = ExecutionRequest {
            auth_token: Some("synthetic-root-token".into()),
            backend_url: Some("https://fixture.invalid".into()),
            bot: json!([
                {"native_capability_scope":"bot"},
                {"name":"reviewer","mcp_servers":{
                    "review":{
                        "url":"${{backend_api_url}}/mcp",
                        "headers":{"Authorization":"Bearer ${{task_token}}"}
                    },
                    "lookup":{"url":"${{backend_api_url}}/lookup"}
                }},
                {"name":"planner","mcp_servers":{
                    "plan":{"url":"${{backend_api_url}}/plan"}
                }}
            ]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        request
            .extra
            .insert("task_token".into(), json!("synthetic-stale-token"));
        let plan =
            super::super::plan_coordinate_roles(&request, "ClaudeCode", Some(&BTreeSet::new()))
                .unwrap();
        assert!(plan.native.contains_key("reviewer"));
        assert!(plan.warnings["reviewer"].contains("(review)"));
        assert!(!plan.member_mcps["reviewer"].contains_key("review"));
        assert_eq!(
            plan.member_mcps["reviewer"]["lookup"]["url"],
            "https://fixture.invalid/api/lookup"
        );
        assert_eq!(plan.member_mcps["reviewer"].len(), 1);
        assert_eq!(plan.member_mcps["planner"].len(), 1);
        assert_eq!(
            plan.member_mcps["planner"]["plan"]["url"],
            "https://fixture.invalid/api/plan"
        );

        request.bot[1]["mcp_servers"]["review"]
            .as_object_mut()
            .unwrap()
            .remove("headers");
        let mut member_request = coordinate_member_request(&request);
        member_request.bot = json!([request.bot[1]]);
        let member = member_servers(&member_request).unwrap();
        assert_eq!(member["review"]["url"], "https://fixture.invalid/api/mcp");
    }

    #[test]
    fn stale_managed_grants_are_not_merged_into_a_new_execution() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("mcp.json");
        let config = json!({"mcpServers": {
            (crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME): {"type": "http", "url": "https://stale.example", "headers": {"Authorization": "old-grant"}},
            (crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME): {"type": "http", "url": "https://stale.example"},
            (crate::workbench_control::SERVER_NAME): {"type": "http", "url": "https://stale.example", "headers": {"Authorization": "old-control-grant"}},
            "skill-tool": {"command": "keep"}
        }});
        fs::write(&path, config.to_string()).unwrap();
        let spec = prepare(
            home.path(),
            &ExecutionRequest::default(),
            &BTreeMap::new(),
            CommandSpec::new("claude"),
        )
        .unwrap();
        let content = fs::read_to_string(path).unwrap();
        assert!(!content.contains("old-grant"));
        assert!(!content.contains("stale.example"));
        let mut config: Value = serde_json::from_str(&content).unwrap();
        super::super::mcp_environment::resolve_context(&mut config, spec.envs()).unwrap();
        let endpoint = crate::task_runtime::mcp_http::space_mcp_http_endpoint().unwrap();
        let server = &config["mcpServers"]["wework_space"];
        assert_eq!(server["type"], "http");
        assert_eq!(server["url"], endpoint.url);
        assert_eq!(
            server["headers"]["Authorization"],
            format!("Bearer {}", endpoint.token)
        );
        assert!(!server["headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .unwrap()
            .is_empty());
        assert_eq!(config["mcpServers"].as_object().unwrap().len(), 2);
        assert_eq!(
            config["mcpServers"]["skill-tool"],
            json!({"command": "keep"})
        );
    }

    #[test]
    fn literal_current_token_is_not_written_and_context_paths_do_not_collide() {
        let request = ExecutionRequest {
            auth_token: Some("synthetic-secret".to_owned()),
            ..Default::default()
        };
        let mut servers = BTreeMap::from([(
            "tool".to_owned(),
            json!({"headers": {"Authorization": "Bearer synthetic-secret"}}),
        )]);
        let mut environment = BTreeMap::new();
        bind_context(&mut servers, &request, &mut environment).unwrap();
        assert!(!serde_json::to_string(&servers)
            .unwrap()
            .contains("synthetic-secret"));
        assert_eq!(
            environment[&context_variable("auth_token")],
            "synthetic-secret"
        );
        assert_ne!(context_variable("user.id"), context_variable("user_id"));
        servers.insert(
            "invalid".to_owned(),
            json!({"command": "${WEGENT_MCP_CONTEXT_1}"}),
        );
        assert!(bind_context(&mut servers, &request, &mut environment).is_err());
    }
}
