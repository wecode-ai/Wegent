// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read-only sandbox & MCP isolation for Codex background supervisor evaluations.
//!
//! Mirrors `memory_review.rs` without modifying Assistant Delegation / Memory Review:
//! - Fast mode (`mode == "fast"`): strips ALL native execution tools AND ALL MCP servers,
//!   and forces `sandbox_mode="read-only"` + `approval_policy="never"`.
//! - Deep mode (`mode == "deep"`): strips ALL native execution tools and ALL unrelated MCP
//!   servers, attaches ONLY the host-owned `wework_review_readonly` MCP endpoint (passing
//!   the per-run Bearer token via `env_http_headers` so it never appears in config args)
//!   with its exact 4 read-only tools approved (`read_file`, `search_code`, `read_diff`,
//!   `list_files`), and forces `sandbox_mode="read-only"`.

use super::*;
use crate::runtime_work::supervisor_review::{
    REVIEW_MODE_DEEP, REVIEW_MODE_FAST, REVIEW_READONLY_MCP_SERVER, REVIEW_READONLY_TOOLS,
    SUPERVISOR_REVIEW_EXTRA_KEY,
};

const REVIEW_MCP_AUTH_ENV: &str = "WEWORK_REVIEW_READONLY_MCP_AUTH";
const REVIEW_MCP_PATH: &str = "/review/readonly-mcp";
const ROUTE_CHANGED: &str =
    "Codex service changed or is unverified. Select the model and save supervisor settings again.";
const DIRECT_ROUTE_PREFIX: &str = "direct:";
const FAST_ROUTE_REQUIRED: &str = "Fast supervision requires a text-only model route";

impl CodexAppServerClient {
    /// Check the approved route without reopening the native configuration for a manual override.
    pub(crate) fn validate_supervisor_mode(route: Option<&str>, mode: &str) -> Result<(), String> {
        if mode == REVIEW_MODE_FAST && route.is_some_and(|id| id.starts_with(DIRECT_ROUTE_PREFIX)) {
            return Err(FAST_ROUTE_REQUIRED.to_owned());
        }
        Ok(())
    }
}

/// The route goes to either a concrete proxy upstream or the fully merged
/// provider table passed to Codex. Never include its credentials or headers.
pub(super) enum Destination<'a> {
    Proxy(&'a LocalModelProxyUpstream),
    Native(&'a Map<String, Value>),
}

impl Destination<'_> {
    pub(super) fn identity(&self, provider: &str, model: Option<&str>) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        let invalid = || "Invalid Codex supervisor destination".to_owned();
        let mut digest = Sha256::new();
        let mut add = |part: &str| {
            digest.update((part.len() as u64).to_be_bytes());
            digest.update(part.as_bytes());
        };
        add(provider);
        add(model
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(invalid)?);
        let endpoint = match self {
            Self::Proxy(upstream) => {
                add("proxy");
                add(&upstream.api_format);
                add(upstream.model_id.as_deref().unwrap_or(""));
                Some(upstream.resolved_request_url())
            }
            Self::Native(selected) => {
                add("native");
                for key in ["wire_api", "project_id", "location"] {
                    if let Some(value) = selected.get(key) {
                        add(key);
                        add(value.as_str().ok_or_else(invalid)?);
                    }
                }
                if let Some(region) = selected.get("aws").and_then(|aws| aws.get("region")) {
                    add("region");
                    add(region.as_str().ok_or_else(invalid)?);
                }
                selected
                    .get("base_url")
                    .map(|url| url.as_str().map(str::to_owned).ok_or_else(invalid))
                    .transpose()?
            }
        };
        if let Some(endpoint) = endpoint {
            let mut url = url::Url::parse(&endpoint).map_err(|_| invalid())?;
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return Err(invalid());
            }
            url.set_fragment(None);
            url.set_password(None).map_err(|_| invalid())?;
            url.set_username("").map_err(|_| invalid())?;
            add(url.as_str());
        }
        let prefix = match self {
            Self::Native(_) => DIRECT_ROUTE_PREFIX,
            Self::Proxy(_) => "",
        };
        Ok(format!("{prefix}{:x}", digest.finalize()))
    }

    pub(super) fn verify(
        self,
        request: &ExecutionRequest,
        provider: &str,
        model: Option<&str>,
    ) -> Result<(), String> {
        if !applies(request) {
            return Ok(());
        }
        let expected = request.extra[SUPERVISOR_REVIEW_EXTRA_KEY]["codexRoute"].as_str();
        if expected != Some(self.identity(provider, model)?.as_str()) {
            return Err(ROUTE_CHANGED.to_owned());
        }
        Ok(())
    }
}

fn loopback_path(url: &str) -> Option<&str> {
    let (port, path) = url.strip_prefix("http://127.0.0.1:")?.split_once('/')?;
    if !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    (port.parse::<u16>().ok()? != 0).then(|| &url[url.len() - path.len() - 1..])
}

pub(super) fn applies(request: &ExecutionRequest) -> bool {
    review_mode(request).is_some()
}

pub(super) fn applies_deep(request: &ExecutionRequest) -> bool {
    review_mode(request) == Some(REVIEW_MODE_DEEP)
}

fn review_mode(request: &ExecutionRequest) -> Option<&str> {
    let mode = request
        .extra
        .get(SUPERVISOR_REVIEW_EXTRA_KEY)
        .and_then(|v| v.get("mode"))
        .and_then(Value::as_str)?;
    match mode {
        REVIEW_MODE_FAST | REVIEW_MODE_DEEP => Some(mode),
        _ => None,
    }
}

pub(super) fn configure(
    request: &ExecutionRequest,
    config: &mut CodexLaunchConfig,
) -> Result<(), String> {
    let Some(mode) = review_mode(request) else {
        return Ok(());
    };
    let endpoint = if mode == REVIEW_MODE_DEEP {
        let marker = request
            .extra
            .get(SUPERVISOR_REVIEW_EXTRA_KEY)
            .ok_or_else(|| "Supervisor review marker missing".to_owned())?;
        let url = marker
            .get("mcpUrl")
            .and_then(Value::as_str)
            .filter(|u| loopback_path(u) == Some(REVIEW_MCP_PATH))
            .ok_or_else(|| "Invalid supervisor read-only MCP URL".to_owned())?;
        let bearer = marker
            .get("mcpBearer")
            .and_then(Value::as_str)
            .filter(|t| uuid::Uuid::parse_str(t).is_ok())
            .ok_or_else(|| "Invalid supervisor read-only MCP bearer token".to_owned())?;
        Some((url, bearer))
    } else {
        None
    };
    if mode == REVIEW_MODE_FAST {
        // Native defaults may still advertise built-ins. Enforce the empty tool list at the wire boundary, including Responses passthrough.
        let route = config
            .local_proxy_registration
            .as_deref()
            .ok_or_else(|| FAST_ROUTE_REQUIRED.to_owned())?;
        local_model_proxy::require_text_only(&route.0)?;
    }
    restrict(config, endpoint)
}

fn restrict(
    config: &mut CodexLaunchConfig,
    deep_endpoint: Option<(&str, &str)>,
) -> Result<(), String> {
    super::text_generation::configure_no_execution_tools(config);
    config.user_developer_instructions.clear();

    // Strip ALL previously configured MCP servers from both thread_config and config_overrides.
    config
        .thread_config
        .retain(|key, _| !key.starts_with("mcp_servers"));
    config
        .config_overrides
        .retain(|entry| !entry.starts_with("mcp_servers"));

    let mut servers = json!({});
    if let Some((url, bearer)) = deep_endpoint {
        config
            .config_overrides
            .extend(codex_tool_orchestration_overrides());
        // Codex adds native resource helpers outside the MCP server allowlist.
        // Exclude their namespace from nested calls while keeping the host tools.
        config
            .config_overrides
            .push(r#"features.code_mode.excluded_tool_namespaces=["functions"]"#.to_owned());
        config
            .env
            .insert(REVIEW_MCP_AUTH_ENV.to_owned(), format!("Bearer {bearer}"));
        let mut tools = serde_json::Map::new();
        for name in REVIEW_READONLY_TOOLS {
            tools.insert((*name).to_owned(), json!({ "approval_mode": "approve" }));
        }
        servers[REVIEW_READONLY_MCP_SERVER] = json!({
            "enabled": true,
            "required": false,
            "url": url,
            "tool_timeout_sec": 60,
            "env_http_headers": {
                "Authorization": REVIEW_MCP_AUTH_ENV
            },
            "enabled_tools": REVIEW_READONLY_TOOLS,
            "default_tools_approval_mode": "prompt",
            "tools": tools,
        });
    } else {
        // Fast mode disables Code Mode orchestration as well while keeping `request.system_prompt`
        // intact (we do NOT set `enable_tools: false` which discards `request.system_prompt`).
        config.config_overrides.extend([
            "features.code_mode=false".into(),
            "features.code_mode_only=false".into(),
            "features.code_mode_host=false".into(),
        ]);
    }

    config
        .config_overrides
        .push(format!("mcp_servers={}", toml_json_value(&servers)));
    config.config_overrides.extend([
        "sandbox_mode=\"read-only\"".into(),
        "approval_policy=\"never\"".into(),
        "web_search=\"disabled\"".into(),
        "skills.include_instructions=false".into(),
        "project_doc_max_bytes=0".into(),
        "include_environment_context=false".into(),
        "include_apps_instructions=false".into(),
        CODEX_DISABLE_AGENTS_OVERRIDE.into(),
        "tools.experimental_request_user_input.enabled=false".into(),
        "tools.update_plan.enabled=false".into(),
    ]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supervisor_launch_rechecks_provider_destination_after_config_replacement() {
        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set(WEGENT_CODEX_HOME_ENV, home.path().to_str().unwrap());
        let path = home.path().join("config.toml");
        let configure = |host: &str, token: Option<&str>| {
            let auth = token
                .map(|t| format!("experimental_bearer_token = '{t}'"))
                .unwrap_or_default();
            fs::write(&path, format!(
                "[model_providers.custom]\nbase_url = 'https://{host}.invalid/v1'\nwire_api = 'responses'\n{auth}\n"
            )).unwrap();
        };
        for mode in [REVIEW_MODE_FAST, REVIEW_MODE_DEEP] {
            let credential = |key| (mode == REVIEW_MODE_FAST).then_some(key);
            configure("first", credential("initial"));
            let mut request = ExecutionRequest {
                task_id: "review".to_owned(),
                model_config: json!({
                    "model_id":"model", "model_provider":"custom",
                    "wework_model_kind":"codex-provider",
                    "runtime_config":{"codex":{"use_user_config":true,"configured":true}}
                }),
                ..ExecutionRequest::default()
            };
            let route = CodexAppServerClient::supervisor_route(&request.model_config).unwrap();
            request.extra.insert(
                SUPERVISOR_REVIEW_EXTRA_KEY.into(),
                json!({
                    "mode":mode, "codexRoute":route,
                    "mcpUrl":"http://127.0.0.1:9999/review/readonly-mcp",
                    "mcpBearer":"11111111-2222-3333-4444-555555555555"
                }),
            );
            for _ in 0..2 {
                configure("first", credential("rotated"));
                assert_eq!(
                    CodexAppServerClient::supervisor_route(&request.model_config).unwrap(),
                    route
                );
                let launch = build_codex_launch_config(&request).unwrap();
                assert_eq!(
                    launch.local_proxy_registration.is_some(),
                    mode == REVIEW_MODE_FAST
                );
                configure("second", credential("rotated"));
                assert!(
                    matches!(build_codex_launch_config(&request), Err(message) if message == ROUTE_CHANGED)
                );
            }
            let updated = CodexAppServerClient::supervisor_route(&request.model_config).unwrap();
            assert_ne!(updated, route);
            request.extra.get_mut(SUPERVISOR_REVIEW_EXTRA_KEY).unwrap()["codexRoute"] =
                json!(updated);
            build_codex_launch_config(&request).unwrap();
            request.model_config["model_id"] = json!("another");
            assert!(
                matches!(build_codex_launch_config(&request), Err(message) if message == ROUTE_CHANGED)
            );
        }
    }

    #[test]
    fn fast_supervisor_strips_all_mcps_and_forces_readonly_sandbox() {
        let mut config = CodexLaunchConfig {
            user_developer_instructions: "Run shell commands".into(),
            config_overrides: vec!["mcp_servers.external.url=\"http://unrelated\"".into()],
            ..Default::default()
        };
        config
            .thread_config
            .insert("mcp_servers.external.enabled".into(), json!(true));
        restrict(&mut config, None).unwrap();
        let mut params = Map::new();
        append_thread_launch_params(&mut params, &config);
        assert!(config.user_developer_instructions.is_empty());
        assert_eq!(params["config"]["mcp_servers"], json!({}));
        assert_eq!(params["config"]["sandbox_mode"], "read-only");
        assert_eq!(params["config"]["approval_policy"], "never");
        assert_eq!(params["config"]["features.shell_tool"], false);
        assert_eq!(params["config"]["features.unified_exec"], false);
        assert_eq!(params["config"]["web_search"], "disabled");
    }

    #[test]
    fn deep_supervisor_whitelists_only_four_readonly_mcp_tools_without_leaking_bearer() {
        let bearer = "11111111-2222-3333-4444-555555555555";
        let mut config = CodexLaunchConfig {
            user_developer_instructions: "Use shell".into(),
            config_overrides: vec!["mcp_servers.external.url=\"http://unrelated\"".into()],
            ..Default::default()
        };
        config
            .thread_config
            .insert("mcp_servers.external.enabled".into(), json!(true));
        restrict(
            &mut config,
            Some(("http://127.0.0.1:9999/review/readonly-mcp", bearer)),
        )
        .unwrap();
        let mut params = Map::new();
        append_thread_launch_params(&mut params, &config);
        let serialized = serde_json::to_string(&params).unwrap();
        assert!(!serialized.contains(bearer));
        assert_eq!(
            config.env.get(REVIEW_MCP_AUTH_ENV).map(String::as_str),
            Some("Bearer 11111111-2222-3333-4444-555555555555")
        );
        assert_eq!(
            params["config"]["features.code_mode.excluded_tool_namespaces"],
            json!(["functions"])
        );
        let servers = &params["config"]["mcp_servers"];
        assert_eq!(servers.as_object().unwrap().len(), 1);
        assert!(servers.get("external").is_none());
        let ep = &servers[REVIEW_READONLY_MCP_SERVER];
        assert_eq!(ep["enabled_tools"], json!(REVIEW_READONLY_TOOLS));
        assert_eq!(ep["default_tools_approval_mode"], "prompt");
        for name in REVIEW_READONLY_TOOLS {
            assert_eq!(ep["tools"][*name]["approval_mode"], "approve");
        }
        assert_eq!(params["config"]["sandbox_mode"], "read-only");
        assert_eq!(params["config"]["features.shell_tool"], false);
        assert_eq!(params["config"]["features.apply_patch_freeform"], false);
    }

    #[test]
    fn rejects_invalid_or_non_loopback_deep_endpoint() {
        for bad_url in [
            "http://127.0.0.1:9999/execution/command-mcp",
            "http://127.0.0.1:80@evil.com/review/readonly-mcp",
            "http://localhost:9999/review/readonly-mcp",
        ] {
            let mut request = ExecutionRequest::default();
            request.extra.insert(
                SUPERVISOR_REVIEW_EXTRA_KEY.to_owned(),
                json!({
                    "mode": "deep",
                    "mcpUrl": bad_url,
                    "mcpBearer": "11111111-2222-3333-4444-555555555555"
                }),
            );
            let mut config = CodexLaunchConfig::default();
            assert!(
                configure(&request, &mut config).is_err(),
                "expected {bad_url} to be rejected"
            );
        }
    }

    #[test]
    fn fast_supervisor_preserves_request_system_prompt_in_effective_instructions() {
        let mut request = ExecutionRequest {
            system_prompt: "Check user principles and output JSON".to_owned(),
            ..ExecutionRequest::default()
        };
        request.extra.insert(
            SUPERVISOR_REVIEW_EXTRA_KEY.to_owned(),
            json!({ "mode": "fast" }),
        );
        let mut config = CodexLaunchConfig::default();
        assert!(configure(&request, &mut config).is_err());
        let upstream = explicit_codex_upstream(
            &json!({"model":"example","upstream_api_format":"openai-responses"}),
            "http://127.0.0.1:1/v1",
            "fixture",
        );
        let token =
            local_model_proxy::register_codex_route("supervisor-prompt", upstream, None, None);
        config.local_proxy_registration = Some(Arc::new(LocalProxyRegistration(token)));
        configure(&request, &mut config).unwrap();
        let text = super::effective_instructions::text(&request, &config);
        assert!(text.contains("Check user principles and output JSON"));
    }
}
