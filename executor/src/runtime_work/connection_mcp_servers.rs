// SPDX-License-Identifier: Apache-2.0
//! Build private MCP transport descriptors from an account-verified package.

use crate::local::{
    app_ipc::AppIpcError,
    capabilities::{
        is_managed_plugin_python_mcp, managed_plugin_mcp_config, managed_plugin_mcp_path,
    },
};
use serde_json::{json, Map, Value};
use std::path::Path;
use url::Url;

pub(super) async fn read_servers(
    root: &Path,
    selected: Option<&str>,
) -> Result<Value, AppIpcError> {
    let config = managed_plugin_mcp_config(root).map_err(|_| invalid())?;
    let declarations = config.as_object().ok_or_else(unavailable)?;
    let mut descriptions = Map::new();
    if let Some(name) = selected {
        let server = declarations.get(name).ok_or_else(unavailable)?;
        descriptions.insert(name.to_owned(), describe(root, server, true).await?);
    } else {
        for (name, server) in declarations {
            if name.trim().is_empty() {
                return Err(invalid());
            }
            match describe(root, server, true).await {
                Ok(description) => {
                    descriptions.insert(name.clone(), description);
                }
                Err(error) if error.code == "connection_mcp_transport_unsupported" => {}
                Err(error) => return Err(error),
            }
        }
    }
    if descriptions.is_empty() {
        return Err(unavailable());
    }
    Ok(Value::Object(descriptions))
}

pub(super) async fn has_runnable_server(root: &Path) -> bool {
    let Ok(config) = managed_plugin_mcp_config(root) else {
        return false;
    };
    let mut ready = false;
    for (name, server) in config.as_object().into_iter().flatten() {
        if name.trim().is_empty() {
            return false;
        }
        match describe(root, server, false).await {
            Ok(_) => ready = true,
            Err(error) if error.code == "connection_mcp_transport_unsupported" => {}
            Err(_) => return false,
        }
    }
    ready
}

async fn describe(root: &Path, server: &Value, prepare_python: bool) -> Result<Value, AppIpcError> {
    crate::mcp_utils::validate_mcp_server_definition(server).map_err(|_| invalid())?;
    if server["enabled"] == false {
        return Err(unsupported());
    }
    let default_approval = server
        .get("default_tools_approval_mode")
        .or_else(|| server.get("defaultToolsApprovalMode"))
        .and_then(Value::as_str);
    let mut descriptor = match (server["command"].as_str(), server["url"].as_str()) {
        (Some(command), None) if matches!(server["type"].as_str(), None | Some("stdio")) => {
            stdio(root, server, command, prepare_python).await?
        }
        (None, Some(endpoint))
            if matches!(
                server["type"].as_str(),
                None | Some("http" | "streamable-http" | "streamable_http")
            ) =>
        {
            http(server, endpoint)?
        }
        _ => return Err(unsupported()),
    };
    if let Some(enabled) = server["enabled_tools"].as_array() {
        descriptor["enabledTools"] = json!(enabled);
    }
    if let Some(mode) = default_approval {
        descriptor["approvalMode"] = json!(mode);
    }
    let tools: Map<String, Value> = server["tools"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, tool)| {
            tool.get("approval_mode")
                .or_else(|| tool.get("approvalMode"))
                .and_then(Value::as_str)
                .map(|mode| (name.clone(), json!(mode)))
        })
        .collect();
    if !tools.is_empty() {
        descriptor["toolApprovalModes"] = Value::Object(tools);
    }
    let blocked: Vec<_> = server["disabled_tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !blocked.is_empty() {
        descriptor["disabledTools"] = json!(blocked);
    }
    Ok(descriptor)
}

async fn stdio(
    root: &Path,
    server: &Value,
    program: &str,
    prepare_python: bool,
) -> Result<Value, AppIpcError> {
    let declaration = expand_root(root, program)?;
    let program = Path::new(&declaration);
    let cwd = server.get("cwd").map_or_else(
        || Ok(root.to_path_buf()),
        |cwd| {
            let relative = expand_root(root, cwd.as_str().ok_or_else(invalid)?)?;
            managed_plugin_mcp_path(root, Path::new(&relative), true).map_err(|_| invalid())
        },
    )?;
    let command = if program.starts_with(root)
        || (!program.is_absolute() && program.components().count() > 1)
    {
        let path =
            managed_plugin_mcp_path(root, &cwd.join(program), false).map_err(|_| invalid())?;
        path.to_str().ok_or_else(invalid)?.to_owned()
    } else {
        declaration
    };
    let mut args = server["args"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|value| expand_root(root, value.as_str().ok_or_else(invalid)?))
        .collect::<Result<Vec<_>, _>>()?;
    let mut env = string_map(root, &server["env"])?;
    let env_vars = server["env_vars"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|value| {
            let name = value.as_str().or_else(|| {
                if value["source"].is_null() {
                    value["name"].as_str()
                } else {
                    None
                }
            });
            allowed_environment(name.ok_or_else(invalid)?)
        })
        .collect::<Result<Vec<_>, _>>()?;

    let mut python_server = server.clone();
    python_server["cwd"] = json!(cwd.strip_prefix(root).map_err(|_| invalid())?);
    python_server["args"] = json!(args);
    let managed_python =
        is_managed_plugin_python_mcp(root, &python_server).map_err(|_| invalid())?;
    let command = if prepare_python
        && managed_python
        && crate::python_runtime::managed_python_bridge_configured()
    {
        let selected = crate::python_runtime::prepare_plugin_python(root, true)
            .await
            .map_err(|_| {
                AppIpcError::new("python_runtime_unavailable", "Plugin Python is unavailable")
            })?;
        if selected.source == "system" {
            args.splice(0..0, ["-B", "-E", "-s", "-S"].map(str::to_owned));
        }
        env.insert("PYTHONNOUSERSITE".to_owned(), json!("1"));
        env.insert("PYTHONDONTWRITEBYTECODE".to_owned(), json!("1"));
        selected.path.to_str().ok_or_else(invalid)?.to_owned()
    } else {
        command
    };
    Ok(json!({
        "type":"stdio", "command":command, "args":args, "cwd":cwd,
        "env":env, "envVars":env_vars
    }))
}

fn http(server: &Value, endpoint: &str) -> Result<Value, AppIpcError> {
    let url = Url::parse(literal(endpoint)?).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    let mut headers = Map::new();
    for fields in [&server["headers"], &server["http_headers"]] {
        for (name, field) in fields.as_object().into_iter().flatten() {
            let value = literal(field.as_str().ok_or_else(invalid)?)?;
            reqwest::header::HeaderValue::from_str(value).map_err(|_| invalid())?;
            headers.insert(header_name(name)?, json!(value));
        }
    }
    let mut env_headers = Map::new();
    for (name, field) in server["env_http_headers"].as_object().into_iter().flatten() {
        env_headers.insert(
            header_name(name)?,
            json!(allowed_environment(field.as_str().ok_or_else(invalid)?)?),
        );
    }
    let bearer = server
        .get("bearer_token_env_var")
        .or_else(|| server.get("bearerTokenEnvVar"))
        .and_then(Value::as_str)
        .map(allowed_environment)
        .transpose()?;
    if headers.is_empty()
        && env_headers.is_empty()
        && bearer.is_none()
        && [
            "oauth_client_id",
            "oauthClientId",
            "oauth_resource",
            "oauthResource",
        ]
        .iter()
        .any(|key| server.get(key).is_some_and(Value::is_string))
    {
        return Err(AppIpcError::new(
            "connection_auth_required",
            "The MCP server requires interactive authorization",
        ));
    }
    Ok(json!({
        "type":"streamable-http", "url":url.as_str(), "headers":headers,
        "envHeaders":env_headers, "bearerTokenEnvVar":bearer
    }))
}

fn string_map(root: &Path, value: &Value) -> Result<Map<String, Value>, AppIpcError> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, value)| {
            let name = allowed_environment(name)?;
            Ok((
                name.to_owned(),
                json!(expand_root(root, value.as_str().ok_or_else(invalid)?)?),
            ))
        })
        .collect()
}

fn expand_root(root: &Path, text: &str) -> Result<String, AppIpcError> {
    let root = root.to_str().ok_or_else(invalid)?;
    let expanded = text
        .replace("${CLAUDE_PLUGIN_ROOT}", root)
        .replace("${CODEX_PLUGIN_ROOT}", root);
    Ok(literal(&expanded)?.to_owned())
}

fn literal(value: &str) -> Result<&str, AppIpcError> {
    if value.contains("${") || value.contains("$(") || value.contains('\0') {
        return Err(invalid());
    }
    Ok(value)
}

fn header_name(name: &str) -> Result<String, AppIpcError> {
    let header = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid())?;
    if matches!(
        header.as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "mcp-session-id"
            | "mcp-protocol-version"
            | "proxy-authorization"
    ) {
        return Err(invalid());
    }
    Ok(header.to_string())
}

fn allowed_environment(name: &str) -> Result<&str, AppIpcError> {
    let upper = name.to_ascii_uppercase();
    if name.is_empty()
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        || [
            "WEWORK_",
            "WEGENT_",
            "DSH_",
            "CODEX_",
            "OPENAI_",
            "ANTHROPIC_",
            "BACKEND_",
            "EXECUTOR_",
            "ELECTRON_",
            "NODE_",
            "PYTHON",
            "LD_",
            "DYLD_",
        ]
        .iter()
        .any(|prefix| upper.starts_with(prefix))
    {
        return Err(invalid());
    }
    Ok(name)
}

fn invalid() -> AppIpcError {
    AppIpcError::new(
        "connection_mcp_configuration_invalid",
        "Invalid managed MCP configuration",
    )
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "dependency_unavailable",
        "The installed dependency has no matching MCP service",
    )
}

fn unsupported() -> AppIpcError {
    AppIpcError::new(
        "connection_mcp_transport_unsupported",
        "The MCP transport is unavailable",
    )
}

#[cfg(test)]
#[path = "connection_mcp_servers_tests.rs"]
mod tests;
