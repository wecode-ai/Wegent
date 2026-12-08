// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Debug, Clone)]
pub(super) struct PersonalBotConfig {
    pub skill_root: Option<PathBuf>,
    pub plugin_policy: Value,
    shared_mcp_names: BTreeSet<String>,
}

pub(super) fn personal_bot_config<'a>(
    config: &toml_edit::DocumentMut,
    project_plugins: impl Iterator<Item = &'a str>,
    skill_root: Option<PathBuf>,
) -> PersonalBotConfig {
    let shared_mcp_names = config
        .get("mcp_servers")
        .and_then(|item| item.as_table_like())
        .into_iter()
        .flat_map(|servers| servers.iter().map(|(name, _)| name.to_owned()))
        .collect();

    // Installed plugins can contribute MCP independently of the native MCP table.
    // Keep the host workflow Skills and explicitly authorized project plugins.
    let host_runtime = "wework-runtime@wework-personal";
    let mut host_enabled = true;
    let mut policy = Map::from_iter([("_default".into(), json!({"enabled":false}))]);
    if let Some(plugins) = config.get("plugins").and_then(|item| item.as_table_like()) {
        host_enabled = plugins
            .get(host_runtime)
            .and_then(|item| item.get("enabled"))
            .and_then(|item| item.as_bool())
            != Some(false);
        policy.extend(
            plugins
                .iter()
                .map(|(id, _)| (id.to_owned(), json!({"enabled":false}))),
        );
    }
    policy.insert(host_runtime.into(), json!({"enabled": host_enabled}));
    policy.extend(
        project_plugins
            .filter(|id| *id != "_default")
            .map(|id| (id.to_owned(), json!({"enabled": true}))),
    );
    PersonalBotConfig {
        skill_root,
        plugin_policy: Value::Object(policy),
        shared_mcp_names,
    }
}

impl PersonalBotConfig {
    pub(super) fn startup_overrides(&self) -> [String; 2] {
        let disabled_servers = self
            .shared_mcp_names
            .iter()
            .map(|name| (name.clone(), json!({"enabled": false})))
            .collect();
        [
            format!("plugins={}", toml_json_value(&self.plugin_policy)),
            format!(
                "mcp_servers={}",
                toml_json_value(&Value::Object(disabled_servers))
            ),
        ]
    }

    pub(super) fn apply_to_thread(&self, config: &mut Map<String, Value>) {
        config.insert("plugins".into(), self.plugin_policy.clone());
        scope_shared_servers(config, &self.shared_mcp_names);
    }
}

fn scope_shared_servers(config: &mut Map<String, Value>, names: &BTreeSet<String>) {
    if names.is_empty() {
        return;
    }
    let servers = config
        .get_mut("mcp_servers")
        .and_then(Value::as_object_mut)
        .expect("consolidated MCP table");
    for name in names {
        // Codex merges inherited fields by server name, including headers and
        // credentials. Give a conflicting Bot definition its own native key.
        if let Some(granted) = servers.remove(name) {
            let base = format!("wegent_bot_{name}");
            let mut alias = base.clone();
            let mut suffix = 2;
            while names.contains(&alias) || servers.contains_key(&alias) {
                alias = format!("{base}_{suffix}");
                suffix += 1;
            }
            servers.insert(alias, granted);
        }
        servers.insert(name.clone(), json!({"enabled":false}));
    }
}

pub(super) fn consolidate_thread_config(config: &mut Map<String, Value>) {
    let mut servers = config.remove("mcp_servers").unwrap_or_else(|| json!({}));
    let mut keys = config
        .keys()
        .filter(|key| key.starts_with("mcp_servers."))
        .cloned()
        .collect::<Vec<_>>();
    // Apply complete definitions before their field overrides, including env.
    keys.sort();
    for key in keys {
        let path = toml_edit::Key::parse(&key).expect("generated MCP config key");
        let value = config.remove(&key).expect("collected MCP config entry");
        let mut table = &mut servers;
        for segment in &path[1..path.len() - 1] {
            table = table
                .as_object_mut()
                .expect("MCP config table")
                .entry(segment.get().to_owned())
                .or_insert_with(|| json!({}));
        }
        table
            .as_object_mut()
            .expect("MCP config table")
            .insert(path.last().unwrap().get().to_owned(), value);
    }
    // Each request publishes one complete table. Codex merges it with saved
    // configuration, so scoped Bots explicitly disable inherited definitions.
    config.insert("mcp_servers".to_owned(), servers);
}

pub(super) fn configure_task_mcp(
    request: &ExecutionRequest,
    launch: &mut CodexLaunchConfig,
) -> Result<(), String> {
    // Saved MCP definitions are validated and rebound through thread RPC.
    // Prevent their unbound or malformed table from being loaded at child startup.
    launch.config_overrides.push("mcp_servers={}".to_owned());
    configure_managed_wework_mcp(request, launch)?;
    let member_request;
    let request = if launch.manager.is_some() {
        // Bot connectors bind only their own credentials. Host-owned manager
        // tokens must never enter native process arguments, environment or MCP.
        member_request = super::manager_tools::shell_request(request);
        &member_request
    } else {
        request
    };
    let manual_native_team =
        coordinate_team(request) && request.bot[0]["capability_mode"] != "follow_device";
    if !manual_native_team
        && !request.project_group_execution()
        && super::super::instance_home::request_home(request).is_none()
    {
        launch.mcp_unavailable = configure_global_mcps(request, &mut launch.thread_config)?;
    }
    launch
        .config_overrides
        .extend(computer_use_mcp_config_overrides(
            super::super::task_identity::effective_local_task_id(request),
        ));
    let (overrides, environment) = cdp_browser_mcp_config_overrides(request)?;
    launch.config_overrides.extend(overrides);
    launch.env.extend(environment);
    configure_diagnostics_mcp(request, launch);
    launch.mcp_unavailable |=
        runtime_capabilities::configure_request_mcps(request, &mut launch.thread_config)?;
    super::stand_in_approval::configure_identity_review(request, launch);
    Ok(())
}

fn configure_diagnostics_mcp(request: &ExecutionRequest, launch: &mut CodexLaunchConfig) {
    if launch.manager.is_some()
        || crate::workbench_control::ControlContext::from_request(request).is_none()
    {
        return;
    }
    let Some((address, _)) = diagnostics_mcp_endpoint() else {
        return;
    };
    let key = toml_key_path(&["mcp_servers", "wework_diagnostics"]);
    launch.config_overrides.extend([
        format!("{key}.enabled=true"),
        format!("{key}.required=false"),
        format!("{key}.url={}", toml_value(&address)),
        format!("{key}.tool_timeout_sec=120"),
        format!(
            "{key}.env_http_headers.Authorization={}",
            toml_value(DIAGNOSTICS_MCP_AUTH_ENV)
        ),
        format!("{key}.default_tools_approval_mode={}", toml_value("writes")),
    ]);
}

pub(super) const DIAGNOSTICS_MCP_AUTH_ENV: &str = "WEGENT_CODEX_DIAGNOSTICS_MCP_AUTHORIZATION";

pub(super) fn diagnostics_mcp_endpoint() -> Option<(String, String)> {
    let path = env::var_os("WEWORK_DIAGNOSTICS_MCP_FILE")?;
    let bytes = std::fs::read(path).ok()?;
    let record: Value = serde_json::from_slice(&bytes).ok()?;
    let address = record["url"].as_str()?;
    let token = record["token"].as_str()?;
    let url = reqwest::Url::parse(address).ok()?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.path() != "/diagnostics"
        || token.is_empty()
    {
        return None;
    }
    Some((address.to_owned(), token.to_owned()))
}

impl CodexAppServerClient {
    pub(crate) async fn resume_thread_for_action(
        &self,
        request: &ExecutionRequest,
        mut params: Map<String, Value>,
    ) -> Result<Value, String> {
        // Thread resume owns the native writer lease. Concurrent resumes for the
        // same thread must queue on the shared lifecycle gate instead of each
        // retrying the native writer-busy error.
        let thread_id = params
            .get("threadId")
            .and_then(Value::as_str)
            .ok_or("thread/resume requires a thread ID")?
            .to_owned();
        let gate = self.thread_lifecycle_gate(&thread_id).await;
        let _admission = gate.lock().await;
        ensure_codex_mcp_endpoints().await?;
        let mut launch = CodexLaunchConfig {
            thread_config: task_identity_thread_config(request),
            ..CodexLaunchConfig::default()
        };
        if super::super::instance_home::personal_team(request) {
            let home_config = home::read_wework_codex_config(&wework_codex_home())?;
            launch.personal_bot = Some(personal_bot_config(
                &home_config,
                project_plugin_ids(request),
                None,
            ));
        }
        configure_task_mcp(request, &mut launch)?;
        if super::memory_review::applies(request) {
            super::memory_review::configure(&mut launch)?;
        }
        // Cold resume may immediately continue an active Goal. Its MCP pool must
        // be task-scoped before resume, without replacing persisted model settings.
        append_thread_launch_params(&mut params, &launch);
        let params = Value::Object(params);
        let mut fields = task_fields(&request.task_id, &request.subtask_id);
        fields.push((
            "thread_id",
            string_value(&params, "threadId").unwrap_or_default(),
        ));
        fields.extend(mcp_thread_config_fields(&params));
        log_executor_event("codex task action thread resume", &fields);
        self.request_for_launch_config("thread/resume", params, &launch)
            .await
    }
}
