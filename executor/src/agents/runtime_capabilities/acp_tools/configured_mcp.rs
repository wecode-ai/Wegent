// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;

use serde_json::{json, Value};
use wegent_acp_harness::{Launch, StdioMcpServer};
use wegent_claude_harness::claude_options::raw_bot_mcp_definitions;

use crate::{
    agents::runtime_capabilities::mcp_environment,
    mcp_utils::{has_native_mcp_tool_policy, is_stdio_mcp_server, validate_mcp_server_definition},
    protocol::ExecutionRequest,
    task_runtime::mcp::{
        NOTIFICATIONS_MCP_SERVER_NAME, SPACE_MCP_SERVER_NAME, STAND_IN_MCP_SERVER_NAME,
    },
};

/// Bind only the currently authorized Bot. Platform MCP endpoints have their own grants.
pub(crate) fn bind_bot(request: &ExecutionRequest, launch: &mut Launch) -> Result<bool, String> {
    let Some(bot) = request.bot.get(0) else {
        return Ok(false);
    };
    let granted = ExecutionRequest {
        task_id: request.task_id.clone(),
        subtask_id: request.subtask_id.clone(),
        backend_url: request.backend_url.clone(),
        project_workspace_path: request.project_workspace_path.clone(),
        ..Default::default()
    };
    // Expose only selected connector references, never owner session tokens or history.
    let context = granted.variable_context();
    let connectors = request
        .extra
        .get("task_data")
        .and_then(|data| data.get("user_mcps"));
    let find = |path: &str| {
        if let Some(connector_path) = path.strip_prefix("task_data.user_mcps.") {
            crate::mcp_utils::get_nested_value(connectors, connector_path)
        } else {
            crate::mcp_utils::get_nested_value(Some(&context), path)
        }
    };
    let mut node_resolver = mcp_environment::WindowsElectronNodeResolver::default();
    let mut attached = false;
    for (name, mut raw) in raw_bot_mcp_definitions(bot) {
        if raw["enabled"] == false {
            continue;
        }
        validate_grant(&name, &raw)?;
        let mut environment = BTreeMap::new();
        if mcp_environment::bind_server_context_with_lookup(&mut raw, find, None, &mut environment)
            .and_then(|()| mcp_environment::resolve_context(&mut raw, &environment))
            .is_err()
        {
            if raw["required"] == true {
                return Err(format!(
                    "The required ACP tool {name} has no execution credentials"
                ));
            }
            mcp_environment::log_server_unavailable(request, &name, "acp_member_context");
            continue;
        }
        bind_transport(launch, name, raw, &mut node_resolver)?;
        attached = true;
    }
    Ok(attached)
}

pub(super) fn bind_global(
    launch: &mut Launch,
    name: String,
    raw: Value,
    node_resolver: &mut mcp_environment::WindowsElectronNodeResolver,
) -> Result<(), String> {
    validate_grant(&name, &raw)?;
    bind_transport(launch, name, raw, node_resolver)
}

fn validate_grant(name: &str, raw: &Value) -> Result<(), String> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || matches!(
            name,
            SPACE_MCP_SERVER_NAME
                | STAND_IN_MCP_SERVER_NAME
                | NOTIFICATIONS_MCP_SERVER_NAME
                | crate::workbench_control::SERVER_NAME
                | super::COMMAND_SERVER
        )
    {
        return Err("The ACP Team contains an invalid or reserved MCP service name".into());
    }
    if has_native_mcp_tool_policy(raw) {
        return Err(format!(
            "ACP cannot enforce the configured MCP tool policy for {name}"
        ));
    }
    if [
        "env_vars",
        "env_http_headers",
        "http_headers_helper",
        "bearer_token",
        "bearer_token_env_var",
        "bearerTokenEnvVar",
        "oauth",
        "auth",
        "oauth_client_id",
        "oauthClientId",
        "oauth_resource",
        "oauthResource",
        "cwd",
        "scopes",
    ]
    .iter()
    .any(|key| {
        raw.get(key).is_some_and(|value| match value {
            Value::Null => false,
            Value::Array(values) => !values.is_empty(),
            Value::Object(values) => !values.is_empty(),
            _ => true,
        })
    }) || raw["type"] == "sse"
    {
        return Err(format!(
            "ACP cannot represent the configured MCP transport for {name}"
        ));
    }
    Ok(())
}

fn bind_transport(
    launch: &mut Launch,
    name: String,
    mut raw: Value,
    node_resolver: &mut mcp_environment::WindowsElectronNodeResolver,
) -> Result<(), String> {
    if raw.get("url").is_none() {
        if let Some(url) = raw.get("base_url").cloned() {
            raw["url"] = url;
        }
    }
    validate_mcp_server_definition(&raw)
        .map_err(|_| format!("Invalid ACP MCP transport for {name}"))?;
    node_resolver.apply(&mut raw);
    if raw["type"] == "sse" {
        return Err(format!(
            "ACP cannot represent the configured MCP transport for {name}"
        ));
    }
    if is_stdio_mcp_server(&raw) {
        let command = raw["command"]
            .as_str()
            .filter(|command| !command.contains('\0'))
            .ok_or_else(|| format!("Invalid ACP MCP executable for {name}"))?;
        let args: Vec<String> =
            serde_json::from_value(raw.get("args").cloned().unwrap_or_else(|| json!([])))
                .map_err(|_| format!("Invalid ACP MCP arguments for {name}"))?;
        let env = string_map(raw.get("env"))?;
        if args.iter().any(|arg| arg.contains('\0'))
            || env.iter().any(|(key, value)| {
                key.is_empty() || key.contains(['=', '\0']) || value.contains('\0')
            })
        {
            return Err(format!("Invalid ACP MCP process settings for {name}"));
        }
        launch.add_stdio_mcp_server(
            name,
            StdioMcpServer {
                command: command.into(),
                args,
                env,
            },
        );
    } else {
        let url = raw["url"].as_str().ok_or("Missing ACP MCP URL")?;
        let url = url::Url::parse(url).map_err(|_| format!("Invalid ACP MCP URL for {name}"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(format!("Invalid ACP MCP URL for {name}"));
        }
        let headers = string_map(raw.get("http_headers").or_else(|| raw.get("headers")))?;
        launch.add_http_mcp_server(name, url.into(), headers);
    }
    Ok(())
}

fn string_map(value: Option<&Value>) -> Result<BTreeMap<String, String>, String> {
    value.filter(|value| !value.is_null()).map_or_else(
        || Ok(BTreeMap::new()),
        |value| serde_json::from_value(value.clone()).map_err(|_| "Invalid ACP MCP values".into()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_grants_reject_acl_or_reserved_service_names_before_launch() {
        assert!(validate_grant(
            "review-http",
            &json!({"url":"https://example.invalid","scopes":[]})
        )
        .is_ok());
        for policy in [
            json!({"enabled_tools":[]}),
            json!({"disabledTools":["write"]}),
            json!({"tools":{"write":{"approval":"prompt"}}}),
            json!({"defaultToolsApprovalMode":"prompt"}),
            json!({"env_http_headers":{"Authorization":"MCP_TOKEN"}}),
        ] {
            assert!(validate_grant("review-http", &policy).is_err());
        }
        for reserved in [
            SPACE_MCP_SERVER_NAME,
            STAND_IN_MCP_SERVER_NAME,
            super::super::COMMAND_SERVER,
        ] {
            assert!(validate_grant(reserved, &json!({"command":"example"})).is_err());
        }
    }
}
