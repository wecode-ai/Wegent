// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::{mcp_utils::get_nested_value, protocol::ExecutionRequest};
use regex::Regex;
use serde_json::{Map, Value};
use std::{collections::BTreeMap, sync::OnceLock};
#[cfg(any(windows, test))]
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
};

pub const AVAILABILITY_INSTRUCTIONS: &str = "Connector availability: If an MCP is omitted, fails to initialize, times out, or returns an error, skip only that service and continue independent task work with available tools. Briefly explain any affected work to the user in their language. Do not repeat a failed business operation or claim that unavailable work succeeded. Preserve native approvals, connector authentication, and access boundaries.";

pub const UNAVAILABLE_HINT: &str = "Some connectors are temporarily unavailable; their MCP capabilities have been skipped for this execution. Continue with available tools and briefly explain affected work to the user in their language.";

fn task_reference() -> &'static Regex {
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    REFERENCE.get_or_init(|| Regex::new(r"\$\{\{\s*([^{}]+?)\s*\}\}").unwrap())
}

fn env_reference() -> &'static Regex {
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    REFERENCE.get_or_init(|| Regex::new(r"\$\{WEGENT_MCP_CONTEXT_([0-9a-f]+)\}").unwrap())
}

// Encode the context path, not its value, so persisted references can be rebound
// on later turns even when the originating skill is not sent again.
pub fn context_variable(path: &str) -> String {
    format!(
        "WEGENT_MCP_CONTEXT_{}",
        path.bytes().map(|b| format!("{b:02x}")).collect::<String>()
    )
}

pub fn visit_strings(
    value: &mut Value,
    visit: &mut impl FnMut(&mut String) -> Result<(), String>,
) -> Result<(), String> {
    match value {
        Value::String(text) => visit(text)?,
        Value::Object(values) => {
            for value in values.values_mut() {
                visit_strings(value, visit)?;
            }
        }
        Value::Array(values) => {
            for value in values {
                visit_strings(value, visit)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn bind_context(
    servers: &mut BTreeMap<String, Value>,
    request: &ExecutionRequest,
    environment: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let context = prepare_context(servers, request)?;
    for server in servers.values_mut() {
        bind_present_server_context(
            server,
            |path| get_nested_value(Some(&context), path),
            request.auth_token.as_deref(),
            environment,
        )?;
    }
    Ok(())
}

pub fn bind_server_context(
    server: &mut Value,
    context: &Value,
    token: Option<&str>,
    environment: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    bind_server_context_with_lookup(
        server,
        |path| get_nested_value(Some(context), path),
        token,
        environment,
    )
}

pub fn bind_server_context_with_lookup<'a>(
    server: &mut Value,
    find: impl Fn(&str) -> Option<&'a Value>,
    token: Option<&str>,
    environment: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    if let Some(path) = missing_optional_mcp_context(server, &find)? {
        return Err(format!("Missing MCP execution context: {path}"));
    }
    bind_present_server_context(server, find, token, environment)
}

fn bind_present_server_context<'a>(
    server: &mut Value,
    find: impl Fn(&str) -> Option<&'a Value>,
    token: Option<&str>,
    environment: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    normalize_context_references(server, token)?;
    visit_strings(server, &mut |text| {
        for captures in env_reference().captures_iter(text) {
            let path = decode_context_path(&captures[1])?;
            let value = find(&path)
                .filter(|value| !value.is_null())
                .ok_or_else(|| format!("Missing MCP execution context: {path}"))?;
            environment.insert(
                context_variable(&path),
                value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string()),
            );
        }
        Ok(())
    })
}

/// Isolate a capability failure without weakening its validation or binding credentials.
pub fn retain_available_servers(
    servers: &mut BTreeMap<String, Value>,
    request: &ExecutionRequest,
    stage: &str,
    mut prepare: impl FnMut(&str, &mut Value) -> Result<bool, String>,
) {
    servers.retain(|name, server| match prepare(name, server) {
        Ok(available) => available,
        Err(_) => {
            log_server_unavailable(request, name, stage);
            false
        }
    });
}

pub fn log_server_unavailable(request: &ExecutionRequest, name: &str, stage: &str) {
    let mut fields = crate::logging::task_fields(&request.task_id, &request.subtask_id);
    fields.extend([
        ("server_name", name.to_owned()),
        ("stage", stage.to_owned()),
    ]);
    // Error strings can contain credential values, URLs or response bodies.
    crate::logging::log_executor_event("MCP unavailable; execution continues", &fields);
}

pub fn bind_available_context(
    servers: &mut BTreeMap<String, Value>,
    request: &ExecutionRequest,
    environment: &mut BTreeMap<String, String>,
) {
    if servers.is_empty() {
        return;
    }
    let context = request.variable_context();
    retain_available_servers(servers, request, "context_binding", |_, definition| {
        let mut bindings = BTreeMap::new();
        bind_server_context(
            definition,
            &context,
            request.auth_token.as_deref(),
            &mut bindings,
        )?;
        environment.extend(bindings);
        Ok(true)
    });
}

/// Remove optional services before either native or direct context resolution.
pub fn prepare_context(
    servers: &mut BTreeMap<String, Value>,
    request: &ExecutionRequest,
) -> Result<Value, String> {
    let context = request.variable_context();
    let mut unconfigured = Vec::new();
    for (name, server) in servers.iter_mut() {
        if let Some(path) =
            missing_optional_mcp_context(server, |path| get_nested_value(Some(&context), path))?
        {
            let mut fields = crate::logging::task_fields(&request.task_id, &request.subtask_id);
            fields.extend([("server_name", name.clone()), ("context_path", path)]);
            crate::logging::log_executor_event("unconfigured MCP skipped", &fields);
            unconfigured.push(name.clone());
        }
    }
    for name in unconfigured {
        servers.remove(&name);
    }
    Ok(context)
}

fn normalize_context_references(server: &mut Value, token: Option<&str>) -> Result<(), String> {
    visit_strings(server, &mut |text| {
        if let Some(token) = token.filter(|token| !token.is_empty()) {
            *text = text.replace(token, "${{auth_token}}");
        }
        *text = task_reference()
            .replace_all(text, |captures: &regex::Captures| {
                format!("${{{}}}", context_variable(captures[1].trim()))
            })
            .into_owned();
        Ok(())
    })
}

fn decode_context_path(encoded: &str) -> Result<String, String> {
    let bytes = (0..encoded.len())
        .step_by(2)
        .map(|index| {
            encoded
                .get(index..index + 2)
                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
                .ok_or("Invalid MCP context reference")
        })
        .collect::<Result<Vec<_>, _>>()?;
    String::from_utf8(bytes).map_err(|_| "Invalid MCP context reference".to_owned())
}

// User integrations and backend-dependent MCPs are optional for execution.
// Check incoming and persisted references before binding any credentials.
fn missing_optional_mcp_context<'a>(
    server: &mut Value,
    find: impl Fn(&str) -> Option<&'a Value>,
) -> Result<Option<String>, String> {
    let mut missing = None;
    visit_strings(server, &mut |text| {
        let paths = task_reference()
            .captures_iter(text)
            .map(|captures| Ok(captures[1].trim().to_owned()))
            .chain(
                env_reference()
                    .captures_iter(text)
                    .map(|captures| decode_context_path(&captures[1])),
            );
        for path in paths {
            let path = path?;
            if (path.starts_with("task_data.user_mcps.")
                || matches!(path.as_str(), "backend_url" | "backend_api_url"))
                && find(&path)
                    .filter(|value| !value.is_null())
                    .filter(|value| !value.as_str().is_some_and(|text| text.trim().is_empty()))
                    .is_none()
            {
                missing = Some(path);
            }
        }
        Ok(())
    })?;
    Ok(missing)
}

pub fn resolve_context(
    value: &mut Value,
    environment: &BTreeMap<String, String>,
) -> Result<(), String> {
    static RUNTIME_REFERENCE: OnceLock<Regex> = OnceLock::new();
    let reference = RUNTIME_REFERENCE
        .get_or_init(|| Regex::new(r"\$\{(WEGENT_MCP_(?:CONTEXT|MANAGED)_[0-9a-f]+)\}").unwrap());
    visit_strings(value, &mut |text| {
        let mut missing = false;
        *text = reference
            .replace_all(text, |captures: &regex::Captures| {
                environment.get(&captures[1]).cloned().unwrap_or_else(|| {
                    missing = true;
                    String::new()
                })
            })
            .into_owned();
        if missing {
            return Err("Missing MCP execution context".to_owned());
        }
        Ok(())
    })
}

/// Service-local environment is sent through thread/start or thread/resume
/// config on stdin, never promoted to Codex's environment or command line.
pub fn append_stdio_environment(
    name: &str,
    server: &Value,
    thread_config: &mut Map<String, Value>,
) -> Result<(), String> {
    let Some(object) = server.as_object() else {
        return Ok(());
    };
    if !crate::mcp_utils::is_stdio_mcp_server(server) {
        return Ok(());
    }
    let environment = match object.get("env") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(environment)) => environment.clone(),
        Some(_) => return Err("MCP env must be an object".to_owned()),
    };
    for (key, value) in &environment {
        if key.is_empty() || key.contains(['=', '\0']) {
            return Err("Invalid MCP environment variable name".to_owned());
        }
        let value = value
            .as_str()
            .ok_or("MCP environment values must be strings")?;
        if value.contains('\0') {
            return Err("MCP environment value contains a null byte".to_owned());
        }
    }
    // Publish the whole table, including empty, so removed credentials do not
    // survive from an earlier definition of this service.
    thread_config.insert(
        crate::toml_encoding::toml_key_path(&["mcp_servers", name, "env"]),
        Value::Object(environment),
    );
    Ok(())
}

/// Lazily resolves the Windows Electron Node helper runtime at most once per
/// turn/batch, avoiding repeated env reads and filesystem stat calls across MCPs.
#[derive(Default)]
pub struct WindowsElectronNodeResolver {
    #[cfg(windows)]
    resolved: Option<Option<ResolvedElectronNode>>,
}

#[cfg(any(windows, test))]
struct ResolvedElectronNode {
    command: String,
    bootstrap: Option<String>,
}

impl WindowsElectronNodeResolver {
    /// On Windows, bypass the `node.cmd` batch shim for runtime-only stdio MCPs
    /// when the Electron helper runtime is active, so Codex and ACP launch the
    /// GUI executable directly without spawning a visible `cmd.exe`/`conhost.exe`.
    pub fn apply(&mut self, server: &mut Value) {
        #[cfg(windows)]
        {
            if !is_rewritable_node_stdio(server) {
                return;
            }
            let resolved = self.resolved.get_or_insert_with(|| {
                probe_electron_node_runtime(
                    std::env::var_os("WEWORK_NODE_PATH").as_deref(),
                    std::env::var("WEWORK_NODE_RUNTIME_KIND").ok().as_deref(),
                    std::env::var_os("WEWORK_RUNTIME_BIN").as_deref(),
                )
            });
            if let Some(resolved) = resolved.as_ref() {
                apply_resolved_electron_node(server, resolved);
            }
        }
        #[cfg(not(windows))]
        {
            let _ = server;
        }
    }
}

#[cfg(any(windows, test))]
fn is_rewritable_node_stdio(server: &Value) -> bool {
    if !crate::mcp_utils::is_stdio_mcp_server(server) {
        return false;
    }
    let Some(command) = server["command"].as_str().map(str::trim) else {
        return false;
    };
    if !command.eq_ignore_ascii_case("node") && !command.eq_ignore_ascii_case("node.exe") {
        return false;
    }
    !has_explicit_node_environment(server)
}

#[cfg(any(windows, test))]
fn probe_electron_node_runtime(
    node_path: Option<&OsStr>,
    runtime_kind: Option<&str>,
    runtime_bin: Option<&OsStr>,
) -> Option<ResolvedElectronNode> {
    if runtime_kind != Some("electron") {
        return None;
    }
    let node = node_path
        .map(Path::new)
        .filter(|path| path.is_absolute() && path.is_file())?;
    let bootstrap = runtime_bin
        .filter(|bin| !bin.is_empty())
        .map(|bin| PathBuf::from(bin).join("electron-node-bootstrap.cjs"))
        .filter(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned());
    Some(ResolvedElectronNode {
        command: node.to_string_lossy().into_owned(),
        bootstrap,
    })
}

#[cfg(any(windows, test))]
fn apply_resolved_electron_node(server: &mut Value, resolved: &ResolvedElectronNode) {
    let Some(object) = server.as_object_mut() else {
        return;
    };
    if let Some(bootstrap) = resolved.bootstrap.as_ref() {
        let args = object
            .entry("args".to_owned())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(args) = args.as_array_mut() {
            args.splice(
                0..0,
                [
                    Value::String("--require".to_owned()),
                    Value::String(bootstrap.clone()),
                ],
            );
        } else {
            return;
        }
    }
    object.insert(
        "command".to_owned(),
        Value::String(resolved.command.clone()),
    );
    let env = object
        .entry("env".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if env.is_null() {
        *env = Value::Object(Map::new());
    }
    if let Some(env) = env.as_object_mut() {
        env.insert(
            "ELECTRON_RUN_AS_NODE".to_owned(),
            Value::String("1".to_owned()),
        );
    }
}

#[cfg(test)]
fn resolve_electron_node_runtime_from_env(
    server: &mut Value,
    node_path: Option<&OsStr>,
    runtime_kind: Option<&str>,
    runtime_bin: Option<&OsStr>,
) {
    if !is_rewritable_node_stdio(server) {
        return;
    }
    if let Some(resolved) = probe_electron_node_runtime(node_path, runtime_kind, runtime_bin) {
        apply_resolved_electron_node(server, &resolved);
    }
}

#[cfg(any(windows, test))]
fn has_explicit_node_environment(server: &Value) -> bool {
    let explicit_key = |name: &str| {
        name.eq_ignore_ascii_case("PATH") || name.eq_ignore_ascii_case("ELECTRON_RUN_AS_NODE")
    };
    server["env"]
        .as_object()
        .is_some_and(|env| env.keys().any(|name| explicit_key(name)))
        || server["env_vars"].as_array().is_some_and(|env| {
            env.iter().any(|entry| {
                entry
                    .as_str()
                    .or_else(|| entry["name"].as_str())
                    .is_some_and(explicit_key)
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn electron_node_runtime_rewrites_unqualified_node_stdio_without_overriding_explicit_env() {
        let dir = std::env::temp_dir().join(format!(
            "wegent-mcp-runtime-node-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let node = dir.join("WeWork.exe");
        let runtime_bin = dir.join("runtime/bin");
        std::fs::create_dir_all(&runtime_bin).unwrap();
        let bootstrap = runtime_bin.join("electron-node-bootstrap.cjs");
        std::fs::write(&node, b"exe").unwrap();
        std::fs::write(&bootstrap, b"").unwrap();

        let mut server = json!({
            "command": "node",
            "args": ["./mcp/server.mjs"],
            "env": {"CUSTOM": "ok"}
        });
        resolve_electron_node_runtime_from_env(
            &mut server,
            Some(node.as_os_str()),
            Some("electron"),
            Some(runtime_bin.as_os_str()),
        );
        assert_eq!(server["command"], node.to_string_lossy().as_ref());
        assert_eq!(
            server["args"],
            json!(["--require", bootstrap.to_string_lossy(), "./mcp/server.mjs"])
        );
        assert_eq!(server["env"]["ELECTRON_RUN_AS_NODE"], "1");
        assert_eq!(server["env"]["CUSTOM"], "ok");

        // Explicit PATH or non-electron runtimes must remain untouched.
        let mut custom_path = json!({
            "command": "node.exe",
            "args": ["./mcp/server.mjs"],
            "env": {"PATH": "C:\\custom\\node"}
        });
        resolve_electron_node_runtime_from_env(
            &mut custom_path,
            Some(node.as_os_str()),
            Some("electron"),
            Some(runtime_bin.as_os_str()),
        );
        assert_eq!(custom_path["command"], "node.exe");
        assert_eq!(custom_path["args"], json!(["./mcp/server.mjs"]));
        assert!(custom_path["env"].get("ELECTRON_RUN_AS_NODE").is_none());

        let mut configured = json!({"command": "node", "args": ["./mcp/server.mjs"]});
        resolve_electron_node_runtime_from_env(
            &mut configured,
            Some(node.as_os_str()),
            None,
            Some(runtime_bin.as_os_str()),
        );
        assert_eq!(configured["command"], "node");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn capability_binding_failures_preserve_other_servers_without_partial_credentials() {
        let mut servers = BTreeMap::from([
            (
                "missing-token".into(),
                json!({"url":"https://example.test/mcp", "headers":{"A":"${{task_id}}", "B":"${{task_token}}"}}),
            ),
            (
                "invalid-reference".into(),
                json!({"url":"${WEGENT_MCP_CONTEXT_f}"}),
            ),
            ("web".into(), json!({"url":"https://example.test/web"})),
        ]);
        let mut environment = BTreeMap::new();
        bind_available_context(
            &mut servers,
            &ExecutionRequest {
                task_id: "synthetic-task".into(),
                ..Default::default()
            },
            &mut environment,
        );
        assert_eq!(servers.keys().collect::<Vec<_>>(), vec!["web"]);
        assert!(environment.is_empty());
    }

    #[test]
    fn connector_api_templates_rebind_backend_and_credentials_on_each_turn() {
        let mut servers = BTreeMap::from([(
            "connector".to_owned(),
            json!({
                "url": "${{backend_api_url}}/mcp/connectors/sse",
                "headers": {
                    "Authorization": "Bearer ${{task_token}}",
                    "X-Connector-App": "records",
                    "X-Connector-Loading": "lazy",
                },
            }),
        )]);
        for (backend, token, expected) in [
            (
                "https://first.example/api/",
                "first",
                "https://first.example/api/mcp/connectors/sse",
            ),
            (
                "https://second.example/deployment/",
                "second",
                "https://second.example/deployment/api/mcp/connectors/sse",
            ),
        ] {
            let request = ExecutionRequest {
                backend_url: Some(backend.into()),
                auth_token: Some(token.into()),
                ..Default::default()
            };
            let mut environment = BTreeMap::new();
            bind_context(&mut servers, &request, &mut environment).unwrap();
            let mut resolved = servers["connector"].clone();
            resolve_context(&mut resolved, &environment).unwrap();
            assert_eq!(resolved["url"], expected);
            assert_eq!(
                resolved["headers"]["Authorization"],
                format!("Bearer {token}")
            );
            assert_eq!(resolved["headers"]["X-Connector-App"], "records");
            assert_eq!(resolved["headers"]["X-Connector-Loading"], "lazy");
            assert!(!servers["connector"]["url"]
                .as_str()
                .unwrap()
                .contains("https://"));
        }
    }

    #[test]
    fn unconfigured_user_mcps_do_not_block_other_services_or_bind_partial_credentials() {
        let path = "task_data.user_mcps.example.services.storage.credentials.url";
        for url in [Value::Null, json!(""), json!(" \t")] {
            for reference in [
                format!("${{{{{path}}}}}"),
                format!("${{{}}}", context_variable(path)),
            ] {
                let mut request = ExecutionRequest {
                    auth_token: Some("synthetic-token".to_owned()),
                    ..Default::default()
                };
                request.extra.insert("task_data".to_owned(), json!({
                    "user_mcps": {"example": {"services": {"storage": {"credentials": {"url": url}}}}}
                }));
                let mut servers = BTreeMap::from([
                    (
                        "custom-table".to_owned(),
                        json!({"url": reference, "headers": {"Authorization": "Bearer ${{auth_token}}"}}),
                    ),
                    ("web".to_owned(), json!({"url": "https://example.test/mcp"})),
                ]);
                let mut environment = BTreeMap::new();
                bind_context(&mut servers, &request, &mut environment).unwrap();
                assert_eq!(servers.len(), 1);
                assert!(servers.contains_key("web"));
                assert!(environment.is_empty());
            }
        }
    }

    #[test]
    fn missing_backend_context_only_skips_dependent_mcps() {
        for backend_url in [None, Some(""), Some(" \t\n")] {
            for path in ["backend_url", "backend_api_url"] {
                for reference in [
                    format!("${{{{{path}}}}}"),
                    format!("${{{}}}", context_variable(path)),
                ] {
                    let request = ExecutionRequest {
                        backend_url: backend_url.map(str::to_owned),
                        auth_token: Some("synthetic-token".to_owned()),
                        ..Default::default()
                    };
                    let mut servers = BTreeMap::from([
                        (
                            "connector".to_owned(),
                            json!({
                                "url": format!("{reference}/mcp/connectors/sse"),
                                "headers": {"Authorization": "Bearer ${{task_token}}"},
                            }),
                        ),
                        ("web".to_owned(), json!({"url": "https://example.test/mcp"})),
                    ]);
                    let mut environment = BTreeMap::new();
                    bind_context(&mut servers, &request, &mut environment).unwrap();
                    assert_eq!(servers.len(), 1);
                    assert!(servers.contains_key("web"));
                    assert!(environment.is_empty());
                    resolve_context(servers.get_mut("web").unwrap(), &environment).unwrap();
                }
            }
        }
    }

    #[test]
    fn missing_required_context_still_fails() {
        let mut servers = BTreeMap::from([(
            "required".to_owned(),
            json!({"url": "https://example.test/mcp", "headers": {"Authorization": "Bearer ${{task_token}}"}}),
        )]);
        assert_eq!(
            bind_context(
                &mut servers,
                &ExecutionRequest::default(),
                &mut BTreeMap::new()
            )
            .unwrap_err(),
            "Missing MCP execution context: task_token"
        );
    }

    #[test]
    fn resolves_execution_url_and_headers_without_changing_persisted_templates() {
        let template = json!({"mcpServers": {"form": {
            "url": "${WEGENT_MCP_CONTEXT_61}/mcp",
            "headers": {"Authorization": "Bearer ${WEGENT_MCP_MANAGED_ab}"}
        }}});
        for token in ["first-token", "second-token"] {
            let mut resolved = template.clone();
            let environment = BTreeMap::from([
                (
                    "WEGENT_MCP_CONTEXT_61".to_owned(),
                    "https://example.test".to_owned(),
                ),
                ("WEGENT_MCP_MANAGED_ab".to_owned(), token.to_owned()),
            ]);
            resolve_context(&mut resolved, &environment).unwrap();
            assert_eq!(
                resolved["mcpServers"]["form"]["url"],
                "https://example.test/mcp"
            );
            assert_eq!(
                resolved["mcpServers"]["form"]["headers"]["Authorization"],
                format!("Bearer {token}")
            );
            assert!(!template.to_string().contains(token));
        }
    }

    #[test]
    fn missing_execution_binding_fails_without_exposing_values() {
        let mut config =
            json!({"url": "${WEGENT_MCP_CONTEXT_ab}", "headers": {"Authorization": "secret"}});
        assert_eq!(
            resolve_context(&mut config, &BTreeMap::new()).unwrap_err(),
            "Missing MCP execution context"
        );
    }

    #[test]
    fn remote_empty_command_does_not_publish_stdio_environment() {
        let mut config = Map::new();
        append_stdio_environment(
            "remote",
            &json!({"command": "", "url": "https://example.test/mcp", "env": false}),
            &mut config,
        )
        .unwrap();
        assert!(config.is_empty());
    }

    #[test]
    fn same_name_credentials_and_runtime_names_remain_service_local() {
        let mut config = Map::new();
        append_stdio_environment("first", &json!({"command":"tool", "env":{"TOKEN":"one","OPENAI_API_KEY":"first-key","PATH":"/first/bin"}}), &mut config).unwrap();
        append_stdio_environment("second", &json!({"command":"tool", "env":{"TOKEN":"two","OPENAI_API_KEY":"second-key","PATH":"/second/bin"}}), &mut config).unwrap();
        assert_eq!(config["mcp_servers.first.env"]["TOKEN"], "one");
        assert_eq!(config["mcp_servers.second.env"]["TOKEN"], "two");
        assert_eq!(
            config["mcp_servers.first.env"]["OPENAI_API_KEY"],
            "first-key"
        );
        assert_eq!(config["mcp_servers.second.env"]["PATH"], "/second/bin");

        append_stdio_environment("first", &json!({"command":"tool"}), &mut config).unwrap();
        assert_eq!(config["mcp_servers.first.env"], json!({}));
        assert_eq!(config["mcp_servers.second.env"]["TOKEN"], "two");
    }
}
