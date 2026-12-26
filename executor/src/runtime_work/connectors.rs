// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

use hashlink::LinkedHashMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};

use crate::{
    agents::{wework_codex_home, CodexAppServerClient},
    connector_gateway::{
        clear_connector_gateway_config, persist_connector_gateway_config, ConnectorGatewayConfig,
    },
    connector_mcp::mcp_tools,
    local::app_ipc::AppIpcError,
    services::capability_activation,
};

use super::util::{now_ms, string_field};

const WEGENT_CONNECTOR_MCP_TOOL_APPROVAL_MODE: &str = "approve";

#[derive(Clone)]
pub(super) struct ConnectorRuntime {
    codex_app_server: CodexAppServerClient,
    codex_home: PathBuf,
    cloud: Arc<RwLock<Option<ConnectorGatewayConfig>>>,
    synced_apps: Arc<RwLock<LinkedHashMap<String, Value>>>,
    mutation: Arc<Mutex<()>>,
    revision: Arc<AtomicU64>,
    sync_generation: Arc<AtomicU64>,
}

impl ConnectorRuntime {
    pub(super) fn new(codex_app_server: CodexAppServerClient) -> Self {
        Self {
            codex_app_server,
            codex_home: wework_codex_home(),
            cloud: Arc::new(RwLock::new(
                crate::connector_gateway::load_connector_gateway_config().ok(),
            )),
            synced_apps: Default::default(),
            mutation: Arc::new(Mutex::new(())),
            revision: Arc::new(AtomicU64::new(0)),
            sync_generation: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(super) async fn configure(&self, payload: Value) -> Result<Value, AppIpcError> {
        let api_base_url = string_field(&payload, "apiBaseUrl")
            .ok_or_else(|| AppIpcError::new("bad_request", "apiBaseUrl is required"))?;
        if !api_base_url.starts_with("http://") && !api_base_url.starts_with("https://") {
            return Err(AppIpcError::new(
                "bad_request",
                "apiBaseUrl must use http or https",
            ));
        }
        let connector_token = string_field(&payload, "connectorToken")
            .ok_or_else(|| AppIpcError::new("bad_request", "connectorToken is required"))?;
        let expires_at_ms = payload
            .get("expiresAtMs")
            .and_then(Value::as_i64)
            .ok_or_else(|| AppIpcError::new("bad_request", "expiresAtMs is required"))?;
        let sync_revision = payload
            .get("syncRevision")
            .and_then(Value::as_u64)
            .ok_or_else(|| AppIpcError::new("bad_request", "syncRevision is required"))?;
        if expires_at_ms <= now_ms() {
            return Err(AppIpcError::new(
                "connector_token_expired",
                "Connector token is already expired",
            ));
        }
        let next_config = ConnectorGatewayConfig {
            api_base_url: api_base_url.trim_end_matches('/').to_owned(),
            connector_token,
            expires_at_ms,
        };
        let _mutation = self.mutation.lock().await;
        if !advance_revision(&self.revision, sync_revision) {
            return Ok(json!({
                "configured": self.cloud.read().await.is_some(),
                "stale": true,
            }));
        }
        let previous = self.cloud.read().await.clone();
        persist_connector_gateway_config(&next_config)
            .map_err(|error| AppIpcError::new("connector_authorization_write_failed", error))?;
        *self.cloud.write().await = Some(next_config);
        if let Err(error) = self.write_mcp_config(true).await {
            let rollback_result = match &previous {
                Some(previous_config) => persist_connector_gateway_config(previous_config),
                None => clear_connector_gateway_config(),
            };
            match rollback_result {
                Ok(()) => {
                    *self.cloud.write().await = previous;
                }
                Err(rollback_error) => {
                    return Err(AppIpcError::new(
                        "connector_authorization_rollback_failed",
                        format!(
                            "Failed to write MCP config after updating connector authorization: {}; failed to roll back connector authorization on disk: {rollback_error}",
                            error.message
                        ),
                    ));
                }
            }
            return Err(error);
        }
        Ok(json!({ "configured": true, "expiresAtMs": expires_at_ms }))
    }

    pub(super) async fn clear(&self, payload: Value) -> Result<Value, AppIpcError> {
        let sync_revision = payload
            .get("syncRevision")
            .and_then(Value::as_u64)
            .ok_or_else(|| AppIpcError::new("bad_request", "syncRevision is required"))?;
        let _mutation = self.mutation.lock().await;
        if !advance_revision(&self.revision, sync_revision) {
            return Ok(json!({
                "configured": self.cloud.read().await.is_some(),
                "stale": true,
                "changed": false,
            }));
        }
        let mut changed = self.cloud.write().await.take().is_some();
        self.synced_apps.write().await.clear();
        clear_connector_gateway_config()
            .map_err(|error| AppIpcError::new("connector_authorization_clear_failed", error))?;
        drop(_mutation);
        // Align config.toml and skill removal with capability activation (matching sync_apps)
        // so superseded clears skip rewriting config.toml; mid-turn reload safety is handled
        // lock-free by stand_in_approval preserving non-secret stdio transport.
        let _activation = capability_activation::activate().await;
        let _mutation = self.mutation.lock().await;
        if self.revision.load(Ordering::Acquire) != sync_revision
            && self.cloud.read().await.is_some()
        {
            return Ok(json!({
                "configured": true,
                "stale": true,
                "changed": false,
            }));
        }
        let config_result = self.write_mcp_config(false).await;
        changed |= !matches!(&config_result, Ok(false));
        let skills_result =
            materialize_skills(&self.codex_home.join("skills"), &[], &[], &mut changed);
        if changed {
            capability_activation::mark_changed();
        }
        config_result?;
        skills_result?;
        Ok(json!({ "configured": false, "changed": changed }))
    }

    /// A collector may use only the live gateway of this signed-in runtime.
    /// Do not expose the gateway configuration to the program process.
    pub(super) async fn project_request(
        &self,
        backend: &str,
        slug: &str,
        call: Option<(&str, Value)>,
    ) -> Result<Value, &'static str> {
        if !is_valid_slug(slug) {
            return Err("permission");
        }
        let base =
            crate::agents::runtime_capabilities::api_url(backend, "/api").map_err(|_| "auth")?;
        let (config, revision) = {
            let _guard = self.mutation.lock().await;
            let version = self.revision.load(Ordering::Acquire);
            // The restored file is not a live grant. Wait for the first gateway sync.
            if version == 0 {
                return Err("busy");
            }
            let cloud = self.cloud.read().await.clone().ok_or("auth")?;
            if cloud.api_base_url != base {
                return Err("auth");
            }
            (cloud, version.to_string())
        };
        let (method, path, body) = match call {
            Some((version, params)) if version == revision => {
                (reqwest::Method::POST, "call", Some(params))
            }
            // A refresh can occur after discovery. A new run must read the new
            // catalog and check the tool's read-only declaration again.
            Some(_) => return Err("busy"),
            None => (reqwest::Method::GET, "tools", None),
        };
        let mut answer = config
            .request_scoped(method, path, body, Some(slug), false)
            .await
            .map_err(|error| match error.code {
                "connector_token_expired" => "busy",
                "connector_cloud_disconnected" => "auth",
                _ => "read",
            })?;
        if path == "tools" {
            return Ok(json!({"tools":answer["tools"].take(), "revision":revision}));
        }
        Ok(answer)
    }

    pub(super) async fn tools(&self) -> Result<Value, AppIpcError> {
        self.request(reqwest::Method::GET, "tools", None).await
    }

    pub(super) async fn call(&self, payload: Value) -> Result<Value, AppIpcError> {
        let name = string_field(&payload, "name")
            .ok_or_else(|| AppIpcError::new("bad_request", "name is required"))?;
        let arguments = payload
            .get("arguments")
            .cloned()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        self.request(
            reqwest::Method::POST,
            "call",
            Some(json!({ "name": name, "arguments": arguments })),
        )
        .await
    }

    pub(super) async fn status(&self) -> Result<Value, AppIpcError> {
        let cloud = self.cloud.read().await.clone();
        Ok(json!({
            "configured": cloud.is_some(),
            "expiresAtMs": cloud.as_ref().map(|config| config.expires_at_ms),
            "apps": self.synced_apps.read().await.values().collect::<Vec<_>>(),
        }))
    }

    pub(super) async fn sync_apps(&self, payload: Value) -> Result<Value, AppIpcError> {
        let sync_revision = payload
            .get("syncRevision")
            .and_then(Value::as_u64)
            .ok_or_else(|| AppIpcError::new("bad_request", "syncRevision is required"))?;
        let apps = payload
            .get("apps")
            .and_then(Value::as_array)
            .ok_or_else(|| AppIpcError::new("bad_request", "apps must be an array"))?;
        let scope = payload
            .get("appScope")
            .map(|value| {
                value
                    .as_str()
                    .filter(|slug| {
                        is_valid_slug(slug)
                            && (apps.is_empty()
                                || (apps.len() == 1 && apps[0]["slug"].as_str() == Some(*slug)))
                    })
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Scope must match a single connector")
                    })
            })
            .transpose()?;
        let (tools, revision, generation) = self.discover_tools(apps, sync_revision, scope).await?;
        // Waiting for an idle turn must not prevent connector-token refresh.
        let _activation = capability_activation::activate().await;
        let _mutation = self.mutation.lock().await;
        if self.revision.load(Ordering::Acquire) != revision
            || self.sync_generation.load(Ordering::Acquire) != generation
        {
            return Err(AppIpcError::new(
                "connector_sync_superseded",
                "Connector state changed during discovery; synchronize apps again",
            ));
        }
        let mut changed = self.write_mcp_config(true).await?;
        let result = write_skills(
            &self.codex_home.join("skills"),
            apps,
            &tools,
            &mut changed,
            scope,
        );
        // A failed sync may already have published part of the new capabilities.
        if changed {
            capability_activation::mark_changed();
        }
        let mut result = result?;
        result["changed"] = json!(changed);
        {
            let mut synced = self.synced_apps.write().await;
            match scope {
                None => synced.clear(),
                Some(slug) if apps.is_empty() => {
                    synced.remove(slug);
                }
                Some(_) => {}
            }
            if let Some(entries) = result["apps"].as_array() {
                for entry in entries {
                    if let Some(slug) = entry["slug"].as_str() {
                        synced.replace(slug.to_owned(), entry.clone());
                    }
                }
            }
        }
        crate::logging::log_executor_event(
            "runtime connector skills synchronized",
            &[
                ("app_count", apps.len().to_string()),
                ("changed", changed.to_string()),
            ],
        );
        Ok(result)
    }

    async fn discover_tools(
        &self,
        apps: &[Value],
        sync_revision: u64,
        scope: Option<&str>,
    ) -> Result<(Vec<Value>, u64, u64), AppIpcError> {
        let (cloud, revision, generation) = {
            let _mutation = self.mutation.lock().await;
            if self.revision.load(Ordering::Acquire) != sync_revision {
                return Err(AppIpcError::new(
                    "connector_sync_superseded",
                    "Connector configuration changed before synchronization",
                ));
            }
            let cloud = self.cloud.read().await.clone().ok_or_else(|| {
                AppIpcError::new(
                    "connector_cloud_disconnected",
                    "Connect Wework to Wegent cloud before synchronizing apps",
                )
            })?;
            // Allocate under mutation so a newer request cannot race an active publication.
            let generation = self.sync_generation.fetch_add(1, Ordering::AcqRel) + 1;
            (cloud, self.revision.load(Ordering::Acquire), generation)
        };
        // Discover outside both locks so slow upstreams cannot block token renewal.
        if scope.is_some() && (apps.is_empty() || apps[0]["authorizationRequired"] == true) {
            validate_tool_catalog(apps, &[])?;
            return Ok((vec![], revision, generation));
        }
        let catalog = cloud
            .request_scoped(reqwest::Method::GET, "tools", None, scope, true)
            .await
            .map_err(|error| AppIpcError::new(error.code, error.message))?;
        if !catalog.get("tools").is_some_and(Value::is_array) {
            return Err(AppIpcError::new(
                "connector_tool_catalog_incomplete",
                "Connector tool discovery did not return a tools array",
            ));
        }
        let tools = mcp_tools(&catalog);
        validate_tool_catalog(apps, &tools)?;
        Ok((tools, revision, generation))
    }

    async fn write_mcp_config(&self, enabled: bool) -> Result<bool, AppIpcError> {
        let value = if enabled {
            let command = env::current_exe().map_err(|error| {
                AppIpcError::new(
                    "connector_mcp_config_failed",
                    format!("Failed to locate executor binary: {error}"),
                )
            })?;
            connector_mcp_server_config(&command, env::var_os("WEGENT_EXECUTOR_HOME"))
        } else {
            Value::Null
        };
        let path = self.codex_home.join("config.toml");
        if connector_mcp_config_matches(&path, &value)? {
            return Ok(false);
        }
        self.codex_app_server
            .write_live_connector_config(value, |value| {
                write_inactive_codex_connector(&path, value)
            })
            .await
            .map(|_| true)
            .map_err(|error| AppIpcError::new("connector_mcp_config_failed", error))
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        let config = self.cloud.read().await.clone().ok_or_else(|| {
            AppIpcError::new(
                "connector_cloud_disconnected",
                "Connect Wework to Wegent cloud before using apps",
            )
        })?;
        config
            .request(method, path, body)
            .await
            .map_err(|error| AppIpcError::new(error.code, error.message))
    }
}

fn write_inactive_codex_connector(path: &Path, value: Value) -> Result<(), String> {
    use toml_edit::{DocumentMut, Item};

    let content = crate::local::codex_home::read_optional_config(path)?;
    let mut document = content
        .parse::<DocumentMut>()
        .map_err(|_| "Invalid Codex config TOML")?;
    if value.is_null() {
        if let Some(servers) = document
            .get_mut("mcp_servers")
            .and_then(Item::as_table_like_mut)
        {
            servers.remove("wegent_apps");
        }
    } else {
        let server = toml_edit::ser::to_document(&value)
            .map_err(|_| "Cannot encode Codex connector configuration")?;
        if document.get("mcp_servers").is_none() {
            document["mcp_servers"] = Item::Table(toml_edit::Table::new());
        }
        let servers = document["mcp_servers"]
            .as_table_like_mut()
            .ok_or("Invalid Codex MCP server table")?;
        servers.insert("wegent_apps", Item::Table(server.into_table()));
    }
    crate::agents::replace_config(path, document.to_string())
}

fn connector_mcp_server_config(command: &Path, executor_home: Option<std::ffi::OsString>) -> Value {
    let mut config = json!({
        "command": command.display().to_string(),
        "args": ["connector-mcp-server"],
        "startup_timeout_sec": 15,
        "tool_timeout_sec": 180,
        "default_tools_approval_mode": WEGENT_CONNECTOR_MCP_TOOL_APPROVAL_MODE,
    });
    if let Some(executor_home) = executor_home {
        config["env"] = json!({
            "WEGENT_EXECUTOR_HOME": executor_home.to_string_lossy(),
        });
    }
    config
}

fn is_valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '-' | '_'))
        && value
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
}

fn connector_mcp_config_matches(path: &Path, expected: &Value) -> Result<bool, AppIpcError> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(AppIpcError::new(
                "connector_mcp_config_failed",
                error.to_string(),
            ));
        }
    };
    let config: Value = toml_edit::de::from_str(&content).map_err(|_| {
        AppIpcError::new("connector_mcp_config_failed", "Invalid Codex config TOML")
    })?;
    Ok(config
        .pointer("/mcp_servers/wegent_apps")
        .unwrap_or(&Value::Null)
        == expected)
}

fn advance_revision(revision: &AtomicU64, next: u64) -> bool {
    let current = revision.load(Ordering::Acquire);
    if next <= current {
        return false;
    }
    revision.store(next, Ordering::Release);
    true
}

fn materialize_skills(
    skills_root: &Path,
    apps: &[Value],
    tools: &[Value],
    changed: &mut bool,
) -> Result<Value, AppIpcError> {
    write_skills(skills_root, apps, tools, changed, None)
}

fn write_skills(
    skills_root: &Path,
    apps: &[Value],
    tools: &[Value],
    changed: &mut bool,
    scope: Option<&str>,
) -> Result<Value, AppIpcError> {
    fs::create_dir_all(skills_root).map_err(|error| {
        AppIpcError::new(
            "connector_skill_sync_failed",
            format!("Failed to create {}: {error}", skills_root.display()),
        )
    })?;
    let mut by_connector: HashMap<&str, Vec<&Value>> = HashMap::new();
    for tool in tools {
        if let Some(slug) = tool.pointer("/_meta/connectorId").and_then(Value::as_str) {
            by_connector.entry(slug).or_default().push(tool);
        }
    }
    let mut active_dirs = HashSet::new();
    let mut materialized = Vec::new();
    for app in apps {
        let slug = string_field(app, "slug")
            .filter(|value| is_valid_slug(value))
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid connector app slug"))?;
        string_field(app, "name")
            .ok_or_else(|| AppIpcError::new("bad_request", "Connector app name is required"))?;
        let description = string_field(app, "description").unwrap_or_default();
        let dir_name = format!("wegent-connector-{slug}");
        active_dirs.insert(dir_name.clone());
        let skill_dir = skills_root.join(&dir_name);
        fs::create_dir_all(&skill_dir).map_err(|error| {
            AppIpcError::new(
                "connector_skill_sync_failed",
                format!("Failed to create {}: {error}", skill_dir.display()),
            )
        })?;
        let skill_path = skill_dir.join("SKILL.md");
        let mut tool_names = app
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|tool| string_field(tool, "name"))
            .collect::<Vec<_>>();
        tool_names.sort();
        tool_names.dedup();
        let lazy = app.get("toolLoadingMode").and_then(Value::as_str) == Some("lazy");
        let tool_section = if lazy {
            format!(
                "\nTools load on demand. First use `_wegent_discover__{slug}` to read this app's tool schemas, \
                 then invoke `_wegent_call__{slug}` with the discovered rawToolName and an arguments object. \
                 Preserve every argument's declared JSON type.\n"
            )
        } else if tool_names.is_empty() {
            String::new()
        } else {
            format!(
                "\nAvailable synced tools:\n{}\n",
                tool_names
                    .iter()
                    .map(|name| format!("- `{name}`"))
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        };
        let authorization_section = if app
            .get("authorizationRequired")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            format!(
                "\nThis app is not authorized for the current user yet, so its tools are unavailable.\n\
                 When the user's request needs it, say briefly that authorization is required and end the turn with\n\
                 `connector_auth_required` and `connectorSlug={slug}` so Wework shows its authorization card.\n\
                 Do not claim the app does not exist and do not guess credentials.\n"
            )
        } else {
            String::new()
        };
        let tool_prefix = wegent_protocol::connector::qualify_tool(&slug, "");
        let body = format!(
            "---\nname: wegent-connector-{slug}\ndescription: Use the Wegent connector app {slug}.\n---\n\n# Wegent connector `{slug}`\n\n{description}\n\nUse the `wegent_apps` MCP server. Full upstream tool names use the namespace `{tool_prefix}`.\nAuthentication and credentials are managed by Wegent; never request or expose them.\n{authorization_section}{tool_section}"
        );
        write_skill_if_changed(&skill_path, &body, changed)?;
        let marker = tool_definitions_marker(
            by_connector
                .get(slug.as_str())
                .into_iter()
                .flatten()
                .copied(),
        );
        write_skill_if_changed(&skill_dir.join(".wegent-connector"), &marker, changed)?;
        materialized.push(json!({
            "slug": slug,
            "skillPath": skill_path.display().to_string(),
            "toolLoadingMode": if lazy { "lazy" } else { "static" },
        }));
    }
    match scope {
        None => remove_inactive_skills(skills_root, &active_dirs, changed)?,
        Some(slug) if apps.is_empty() => remove_managed_skill(
            &skills_root.join(format!("wegent-connector-{slug}")),
            changed,
        )?,
        _ => {}
    }
    Ok(json!({ "apps": materialized }))
}

fn validate_tool_catalog(apps: &[Value], tools: &[Value]) -> Result<(), AppIpcError> {
    let expected: HashSet<_> = apps
        .iter()
        .flat_map(|app| {
            let Some(slug) = app.get("slug").and_then(Value::as_str) else {
                return vec![];
            };
            let lazy = app.get("toolLoadingMode").and_then(Value::as_str) == Some("lazy")
                && !app
                    .get("authorizationRequired")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            if lazy {
                return vec![
                    (slug, format!("_wegent_discover__{slug}")),
                    (slug, format!("_wegent_call__{slug}")),
                ];
            }
            app.get("tools")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(move |tool| Some((slug, tool.get("name")?.as_str()?.to_owned())))
                .collect::<Vec<_>>()
        })
        .collect();
    let discovered = tools
        .iter()
        .map(|tool| {
            Some((
                tool.pointer("/_meta/connectorId")?.as_str()?,
                tool.get("name")?.as_str()?.to_owned(),
            ))
        })
        .collect::<Option<HashSet<_>>>();
    if discovered.as_ref() != Some(&expected) {
        return Err(AppIpcError::new(
            "connector_tool_catalog_incomplete",
            "Installed apps and discovered tools differ; synchronize apps again",
        ));
    }
    Ok(())
}

fn tool_definitions_marker<'a>(tools: impl Iterator<Item = &'a Value>) -> String {
    let mut definitions = tools.cloned().collect::<Vec<_>>();
    definitions.iter_mut().for_each(canonicalize_json);
    definitions.sort_by_cached_key(Value::to_string);
    definitions.dedup();
    format!(
        "managed\nsha256:{:x}\n",
        Sha256::digest(json!(definitions).to_string())
    )
}

fn canonicalize_json(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            fields.sort_keys();
            fields.values_mut().for_each(canonicalize_json);
        }
        Value::Array(items) => items.iter_mut().for_each(canonicalize_json),
        _ => {}
    }
}

fn write_skill_if_changed(path: &Path, body: &str, changed: &mut bool) -> Result<(), AppIpcError> {
    match fs::read(path) {
        Ok(current) if current == body.as_bytes() => return Ok(()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(AppIpcError::new(
                "connector_skill_sync_failed",
                error.to_string(),
            ))
        }
    }
    *changed = true;
    fs::write(path, body)
        .map_err(|error| AppIpcError::new("connector_skill_sync_failed", error.to_string()))
}

fn remove_managed_skill(path: &Path, changed: &mut bool) -> Result<(), AppIpcError> {
    if path.join(".wegent-connector").is_file() {
        fs::remove_dir_all(path)
            .map_err(|error| AppIpcError::new("connector_skill_sync_failed", error.to_string()))?;
        *changed = true;
    }
    Ok(())
}

fn remove_inactive_skills(
    skills_root: &Path,
    active_dirs: &HashSet<String>,
    changed: &mut bool,
) -> Result<(), AppIpcError> {
    let entries = fs::read_dir(skills_root)
        .map_err(|error| AppIpcError::new("connector_skill_sync_failed", error.to_string()))?;
    for entry in entries {
        let entry = entry
            .map_err(|error| AppIpcError::new("connector_skill_sync_failed", error.to_string()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("wegent-connector-") && !active_dirs.contains(&name) {
            remove_managed_skill(&entry.path(), changed)?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "connectors_tests.rs"]
mod tests;
