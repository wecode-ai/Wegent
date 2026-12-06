// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::local::plugin_catalog::list_wegent_store_plugins;

const INSTALLED_CATALOG_TIMEOUT: Duration = Duration::from_secs(8);

impl RuntimeWorkRpcHandler {
    pub(super) async fn read_composer_catalog(&self, payload: Value) -> Result<Value, AppIpcError> {
        let scope = self.composer_catalog_scope(&payload)?;
        let force_refresh = bool_field(&payload, "forceRefresh").unwrap_or(false);
        let started_at = Instant::now();
        let store = async {
            let store = tokio::task::spawn_blocking(list_wegent_store_plugins)
                .await
                .map_err(|error| {
                    AppIpcError::new("plugin_store_list_task_failed", error.to_string())
                })?
                .map_err(|error| AppIpcError::new("plugin_store_list_failed", error))?;
            serde_json::to_value(store)
                .map_err(|error| AppIpcError::new("serialization_failed", error.to_string()))
        };
        let result = if scope.runtime.as_deref() == Some("codex")
            && !self.codex_app_server.binary_available().await
        {
            store.await.and_then(|store| {
                required_array(&store, "plugins")?;
                Ok(catalog_snapshot(
                    &scope,
                    store,
                    json!({"partial": true, "unavailableSources": ["codex-skills", "codex-marketplaces"]}),
                ))
            })
        } else {
            read_catalog_snapshot(
                &scope,
                force_refresh,
                |method, params| async move {
                    self.codex_app_server
                        .request(method, params)
                        .await
                        .map_err(|error| AppIpcError::new("composer_catalog_read_failed", error))
                },
                store,
                INSTALLED_CATALOG_TIMEOUT,
            )
            .await
        };
        log_executor_event(
            "composer catalog read finished",
            &[
                ("task_id", scope.task_id.unwrap_or_default()),
                ("success", result.is_ok().to_string()),
                ("duration_ms", started_at.elapsed().as_millis().to_string()),
            ],
        );
        result
    }

    fn composer_catalog_scope(&self, payload: &Value) -> Result<ComposerCatalogScope, AppIpcError> {
        if payload.get("scope").and_then(Value::as_str) == Some("workspace") {
            return workspace_catalog_scope(payload);
        }
        let task_id = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.store
            .read_task(&task_id, |task| {
                if task.workspace_path.trim().is_empty() {
                    return Err(AppIpcError::new(
                        "missing_workspace",
                        "Composer task has no workspace",
                    ));
                }
                let native_commands = if task.runtime == "acp" {
                    native_commands_from_metadata(&task.runtime_handle["executorSession"])
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                Ok(ComposerCatalogScope {
                    task_id: Some(task_id.clone()),
                    workspace_path: Some(task.workspace_path.clone()),
                    project_plugin_ids: task.project_plugin_ids.clone(),
                    runtime: Some(task.runtime.clone()),
                    native_commands,
                })
            })
            .ok_or_else(|| {
                AppIpcError::new(
                    "task_not_found",
                    "Composer task was not found on this device",
                )
            })?
    }
}

struct ComposerCatalogScope {
    task_id: Option<String>,
    workspace_path: Option<String>,
    project_plugin_ids: Vec<String>,
    runtime: Option<String>,
    native_commands: Vec<Value>,
}

fn native_command(command: &Value) -> Option<Value> {
    let name = command["name"].as_str()?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
    {
        return None;
    }
    Some(json!({
        "name": name,
        "description": command["description"].as_str().unwrap_or_default(),
    }))
}

pub(super) fn native_commands_from_metadata(metadata: &Value) -> Option<Vec<Value>> {
    let mut seen = HashSet::new();
    Some(
        metadata["availableCommands"]
            .as_array()?
            .iter()
            .filter(|command| {
                command["name"]
                    .as_str()
                    .is_some_and(|name| seen.insert(name))
            })
            .filter_map(native_command)
            .collect(),
    )
}

fn workspace_catalog_scope(payload: &Value) -> Result<ComposerCatalogScope, AppIpcError> {
    if runtime_task_id(payload).is_some() {
        return Err(AppIpcError::new(
            "bad_request",
            "Workspace scope cannot include a taskId",
        ));
    }
    let path = match payload.get("workspacePath") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) if !path.trim().is_empty() && Path::new(path).is_dir() => {
            Some(path.clone())
        }
        _ => {
            return Err(AppIpcError::new(
                "missing_workspace",
                "Composer workspace is unavailable",
            ))
        }
    };
    let runtime = string_field(payload, "runtime");
    let plugins = if runtime.as_deref() == Some("codex") {
        codex_workspace_plugin_ids(path.as_deref())
    } else {
        Vec::new()
    };
    Ok(ComposerCatalogScope {
        task_id: None,
        workspace_path: path,
        project_plugin_ids: plugins,
        runtime,
        native_commands: Vec::new(),
    })
}

fn codex_workspace_plugin_ids(path: Option<&str>) -> Vec<String> {
    let Some(path) = path else {
        return Vec::new();
    };
    let index = crate::runtime_work::codex_global_state::CodexGlobalProjectIndex::load();
    index
        .project_for_path(path)
        .and_then(|project| project.ai_settings.as_ref())
        .and_then(|settings| settings.get("plugins"))
        .and_then(Value::as_array)
        .map(|plugins| {
            plugins
                .iter()
                .filter_map(|plugin| {
                    plugin
                        .get("pluginName")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

// Keep this read path independent of marketplace reconciliation and installation.
// Local skills and packages are required. Installed Codex membership is optional;
// the global app directory belongs to explicit discovery and authorization flows.
async fn read_catalog_snapshot<Request, RequestFuture, StoreFuture>(
    scope: &ComposerCatalogScope,
    force_refresh: bool,
    mut request: Request,
    store: StoreFuture,
    installed_timeout: Duration,
) -> Result<Value, AppIpcError>
where
    Request: FnMut(&'static str, Value) -> RequestFuture,
    RequestFuture: Future<Output = Result<Value, AppIpcError>>,
    StoreFuture: Future<Output = Result<Value, AppIpcError>>,
{
    if scope.runtime.as_deref() != Some("codex") {
        let (claude, store) = tokio::join!(read_claude_catalog(scope), store);
        let store = store?;
        required_array(&store, "plugins")?;
        let mut fields = claude?;
        fields["nativeCommands"] = json!(scope.native_commands);
        return Ok(catalog_snapshot(scope, store, fields));
    }

    let cwds: Vec<&str> = scope.workspace_path.as_deref().into_iter().collect();
    let skills_request = request(
        "skills/list",
        json!({"cwds": cwds, "forceReload": force_refresh}),
    );
    let (skills, store) = tokio::join!(skills_request, store);
    let skills = skills?;
    let store = store?;
    let skill_entries = required_array(&skills, "data")?.clone();
    for entry in &skill_entries {
        required_array(entry, "skills")?;
        if entry
            .get("errors")
            .and_then(Value::as_array)
            .is_some_and(|errors| !errors.is_empty())
        {
            return Err(AppIpcError::new(
                "composer_skills_read_failed",
                "The task skill catalog contains read errors",
            ));
        }
    }
    required_array(&store, "plugins")?;

    let (marketplaces, unavailable_sources) = match tokio::time::timeout(
        installed_timeout,
        read_installed_local_marketplaces(&mut request, &cwds),
    )
    .await
    {
        Ok(Ok(marketplaces)) => (marketplaces, Vec::new()),
        Ok(Err(error)) => {
            record_unavailable_source("codex-marketplaces", &error);
            (Vec::new(), vec!["codex-marketplaces"])
        }
        Err(_) => {
            log_executor_event(
                "composer installed catalog timed out",
                &[
                    ("task_id", scope.task_id.clone().unwrap_or_default()),
                    ("timeout_ms", installed_timeout.as_millis().to_string()),
                ],
            );
            (Vec::new(), vec!["codex-marketplaces"])
        }
    };
    Ok(catalog_snapshot(
        scope,
        store,
        json!({
            "marketplaces": marketplaces,
            "skills": skill_entries,
            "partial": !unavailable_sources.is_empty(),
            "unavailableSources": unavailable_sources,
        }),
    ))
}

async fn read_claude_catalog(scope: &ComposerCatalogScope) -> Result<Value, AppIpcError> {
    if !matches!(scope.runtime.as_deref(), Some("claude_code" | "claude")) {
        return Ok(json!({"localSkills": []}));
    }
    let workspace = scope.workspace_path.clone();
    tokio::task::spawn_blocking(move || {
        let config = wegent_claude_harness::claude_code::default_claude_config_dir();
        let workspace = workspace.as_deref().map(Path::new);
        let skills = crate::local::local_skills::list_claude_skills(&config, workspace);
        match wegent_plugin_packages::local::capabilities::enabled_claude_plugin_keys(&config, workspace) {
            Ok(keys) => json!({"localSkills": skills, "runtimePluginIds": keys}),
            Err(error) => {
                record_unavailable_source("claude-plugins", &AppIpcError::new("claude_plugins_read_failed", error.to_string()));
                json!({"localSkills": skills, "partial": true, "unavailableSources": ["claude-plugins"]})
            },
        }
    })
    .await
    .map_err(|error| AppIpcError::new("composer_skills_read_failed", error.to_string()))
}

fn catalog_snapshot(scope: &ComposerCatalogScope, store: Value, fields: Value) -> Value {
    let mut snapshot = json!({
        "taskId": scope.task_id,
        "scope": if scope.task_id.is_some() { "task" } else { "workspace" },
        "runtime": scope.runtime,
        "workspacePath": scope.workspace_path.as_deref().unwrap_or_default(),
        "projectPluginIds": scope.project_plugin_ids,
        "apps": [],
        "marketplaces": [],
        "skills": [],
        "store": store,
        "partial": false,
        "unavailableSources": [],
    });
    if let (Some(snapshot), Value::Object(fields)) = (snapshot.as_object_mut(), fields) {
        snapshot.extend(fields);
    }
    snapshot
}

async fn read_installed_local_marketplaces<Request, RequestFuture>(
    request: &mut Request,
    cwds: &[&str],
) -> Result<Vec<Value>, AppIpcError>
where
    Request: FnMut(&'static str, Value) -> RequestFuture,
    RequestFuture: Future<Output = Result<Value, AppIpcError>>,
{
    // plugin/installed also synchronously reads the account's remote plugins.
    let listed = request(
        "plugin/list",
        json!({"cwds": cwds, "marketplaceKinds": ["local"], "skipFeatured": true, "forceRefetch": false}),
    )
    .await?;
    let mut marketplaces = required_array(&listed, "marketplaces")?.clone();
    tokio::task::spawn_blocking(move || {
        for marketplace in &mut marketplaces {
            let personal = matches!(
                marketplace["name"].as_str(),
                Some("wework-personal" | "personal")
            );
            marketplace
                .get_mut("plugins")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| invalid_catalog("Catalog field plugins must be an array"))?
                .retain(|plugin| {
                    plugin["installed"] == true
                        && (!personal
                            || (plugin["source"]["type"] == "local"
                                && plugin["source"]["path"]
                                    .as_str()
                                    .is_some_and(|path| Path::new(path).is_dir())))
                });
        }
        Ok(marketplaces)
    })
    .await
    .map_err(|error| invalid_catalog(&error.to_string()))?
}

fn record_unavailable_source(source: &'static str, error: &AppIpcError) {
    log_executor_event(
        "composer optional catalog unavailable",
        &[("source", source.to_owned()), ("code", error.code.clone())],
    );
}

fn invalid_catalog(message: &str) -> AppIpcError {
    AppIpcError::new("invalid_composer_catalog", message)
}

fn required_array<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>, AppIpcError> {
    value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_catalog(&format!("Catalog field {key} must be an array")))
}

#[cfg(test)]
#[path = "composer_catalog_tests.rs"]
mod tests;
