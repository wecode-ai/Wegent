// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::agents::replace_config;
use std::collections::BTreeSet;
use toml_edit::{value, DocumentMut};

mod configuration_sessions;
pub(super) use configuration_sessions::begin_plugin_configuration_mutation;
use configuration_sessions::{
    bundled_plugin_cache_is_current_async, prepare_local_plugin_install_async,
    stage_bundled_plugin_sync, StagedBundledPlugin,
};

const WEWORK_PERSONAL_MARKETPLACE: &str = "wework-personal";
#[derive(Clone, Debug)]
struct LocalPluginInstallTarget {
    plugin_key: String,
    source_root: PathBuf,
    cache_root: PathBuf,
    codex_home: PathBuf,
}

#[derive(Clone, Debug)]
struct LocalPluginUninstallTarget {
    plugin_key: String,
    cache_root: PathBuf,
    codex_home: PathBuf,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn sync_bundled_plugin(&self, payload: Value) -> Result<Value, AppIpcError> {
        let invalid = |error| AppIpcError::new("invalid_bundled_plugin", error);
        let (marketplace, root, home) =
            resolve_local_plugin_marketplace(&payload).map_err(invalid)?;
        let mut entries = HashMap::new();
        for entry in marketplace["plugins"].as_array().into_iter().flatten() {
            if let Some(name) = entry["name"].as_str() {
                entries.entry(name).or_insert(entry);
            }
        }
        let target = |name: &str| {
            validate_path_segment(name, "pluginName").map_err(invalid)?;
            let entry = entries
                .get(name)
                .filter(|entry| is_default_plugin(entry))
                .ok_or_else(|| invalid("Plugin is not installed by default".to_owned()))?;
            local_plugin_install_target(name, Some(entry), &root, &home).map_err(invalid)
        };
        let Some(names) = payload.get("pluginNames") else {
            let name = string_field(&payload, "pluginName")
                .ok_or_else(|| invalid("pluginName is required".to_owned()))?;
            return self.sync_bundled_plugin_target(target(&name)?).await;
        };
        let names = names
            .as_array()
            .ok_or_else(|| invalid("pluginNames must be an array".to_owned()))?;
        let names = names
            .iter()
            .map(|name| {
                name.as_str()
                    .ok_or_else(|| invalid("Invalid plugin name".to_owned()))
            })
            .collect::<Result<BTreeSet<_>, _>>()?;
        let mut results = Vec::with_capacity(names.len());
        let mut pending = Vec::new();
        for name in names {
            match target(name) {
                Ok(target) => pending.push((name.to_owned(), target)),
                Err(error) => {
                    results.push(json!({"name":name,"status":"failed","error":error.message}))
                }
            }
        }
        let (names, targets): (Vec<_>, Vec<_>) = pending.into_iter().unzip();
        results.extend(
            names
                .into_iter()
                .zip(self.sync_bundled_plugin_targets(targets).await)
                .map(|(name, result)| match result {
                    Ok(mut status) => {
                        status["name"] = json!(name);
                        status
                    }
                    Err(error) => json!({"name":name,"status":"failed","error":error.message}),
                }),
        );
        Ok(json!(results))
    }

    async fn sync_bundled_plugin_target(
        &self,
        target: LocalPluginInstallTarget,
    ) -> Result<Value, AppIpcError> {
        self.sync_bundled_plugin_targets(vec![target])
            .await
            .pop()
            .expect("one plugin result")
    }

    async fn sync_bundled_plugin_targets(
        &self,
        targets: Vec<LocalPluginInstallTarget>,
    ) -> Vec<Result<Value, AppIpcError>> {
        let mut results = Vec::with_capacity(targets.len());
        let mut changed = Vec::new();
        let active_tasks = self.active_bundled_plugin_tasks();
        // Unchanged plugins remain usable while unrelated work or RPCs are active.
        for (index, target) in targets.into_iter().enumerate() {
            match bundled_plugin_cache_is_current_async(&target).await {
                Ok(true) => results.push(Some(Ok(json!({"status":"ready","updated":false})))),
                Ok(false) if active_tasks > 0 => {
                    results.push(Some(deferred_bundled_plugin_sync(
                        target.plugin_key,
                        "scheduler_or_background",
                        &[("active_tasks", active_tasks)],
                    )));
                }
                Ok(false) => {
                    changed.push((index, target));
                    results.push(None);
                }
                Err(error) => results.push(Some(Err(bundled_plugin_update_error(error)))),
            }
        }
        if !changed.is_empty() {
            let (indices, targets): (Vec<_>, Vec<_>) = changed.into_iter().unzip();
            let updates = self.sync_changed_bundled_plugin_targets(targets).await;
            for (index, result) in indices.into_iter().zip(updates) {
                results[index] = Some(result);
            }
        }
        results
            .into_iter()
            .map(|result| result.expect("each plugin was checked"))
            .collect()
    }

    #[cfg(test)]
    async fn sync_changed_bundled_plugin_target(
        &self,
        target: LocalPluginInstallTarget,
    ) -> Result<Value, AppIpcError> {
        self.sync_changed_bundled_plugin_targets(vec![target])
            .await
            .pop()
            .expect("one plugin result")
    }

    async fn sync_changed_bundled_plugin_targets(
        &self,
        targets: Vec<LocalPluginInstallTarget>,
    ) -> Vec<Result<Value, AppIpcError>> {
        // Native marketplace edits and full config rewrites share one transaction boundary.
        let _configuration = self.bundled_plugin_marketplace_reconciliation.lock().await;
        // Avoid preparing files for retries while an existing turn owns admission.
        let active_tasks = {
            let _admission = self.turn_queue_operation.lock().await;
            self.active_bundled_plugin_tasks()
        };
        let mut results = Vec::with_capacity(targets.len());
        let mut staged = Vec::new();
        for (index, target) in targets.into_iter().enumerate() {
            if active_tasks > 0 {
                // Another publication may have completed while this batch waited.
                let result = match bundled_plugin_cache_is_current_async(&target).await {
                    Ok(true) => Ok(json!({"status":"ready","updated":false})),
                    Ok(false) => deferred_bundled_plugin_sync(
                        target.plugin_key,
                        "scheduler_or_background",
                        &[("active_tasks", active_tasks)],
                    ),
                    Err(error) => Err(bundled_plugin_update_error(error)),
                };
                results.push(Some(result));
                continue;
            }
            match stage_bundled_plugin_sync(target).await {
                Ok(Some(plugin)) => {
                    staged.push((index, plugin));
                    results.push(None);
                }
                Ok(None) => results.push(Some(Ok(json!({"status":"ready","updated":false})))),
                Err(error) => results.push(Some(Err(bundled_plugin_update_error(error)))),
            }
        }
        if !staged.is_empty() {
            let (indices, plugins): (Vec<_>, Vec<_>) = staged.into_iter().unzip();
            let committed = self.commit_bundled_plugin_batch(plugins).await;
            for (index, result) in indices.into_iter().zip(committed) {
                results[index] = Some(result);
            }
        }
        results
            .into_iter()
            .map(|result| result.expect("each plugin was checked"))
            .collect()
    }

    async fn commit_bundled_plugin_batch(
        &self,
        staged: Vec<StagedBundledPlugin>,
    ) -> Vec<Result<Value, AppIpcError>> {
        let names: Vec<_> = staged
            .iter()
            .map(|plugin| plugin.target.plugin_key.clone())
            .collect();
        let deferred = |reason: &str, counts: &[(&str, usize)]| {
            names
                .iter()
                .cloned()
                .map(|name| deferred_bundled_plugin_sync(name, reason, counts))
                .collect()
        };
        // Recheck under admission before publishing, since staging leaves turns unblocked.
        let turn_admission = self.turn_queue_operation.lock().await;
        let active_tasks = self.active_bundled_plugin_tasks();
        // Completed turns can still own live processes in the app-server.
        let background_terminals = self.background_terminal_count();
        if active_tasks > 0 || background_terminals > 0 {
            drop(turn_admission);
            return deferred(
                "scheduler_or_background",
                &[
                    ("active_tasks", active_tasks),
                    ("background_terminals", background_terminals),
                ],
            );
        }
        let result = self
            .codex_app_server
            .mutate_configuration_if_idle(|| async move {
                let mut changed = false;
                let mut results = Vec::with_capacity(staged.len());
                for plugin in staged {
                    let result = commit_bundled_plugin(plugin).await;
                    changed |= result.is_ok();
                    results.push(result);
                }
                Ok(((results, changed), changed))
            })
            .await;
        drop(turn_admission);
        match result {
            Ok((results, changed)) => {
                if changed {
                    crate::services::capability_activation::notify_changed();
                }
                names
                    .into_iter()
                    .zip(results)
                    .map(|(name, result)| {
                        let cleanup = result.map_err(bundled_plugin_update_error)?;
                        tokio::task::spawn_blocking(move || drop(cleanup));
                        log_executor_event(
                            "bundled plugin cache synchronized",
                            &[("plugin", name), ("changed", "true".to_owned())],
                        );
                        Ok(json!({"status":"ready","updated":true}))
                    })
                    .collect()
            }
            Err(CodexIdleMutationError::Busy {
                active_turn_count,
                pending_request_count,
            }) => deferred(
                "codex_busy",
                &[
                    ("active_turns", active_turn_count),
                    ("pending_requests", pending_request_count),
                ],
            ),
            Err(CodexIdleMutationError::Update(error)) => names
                .iter()
                .map(|_| Err(bundled_plugin_update_error(error.clone())))
                .collect(),
        }
    }

    fn active_bundled_plugin_tasks(&self) -> usize {
        self.turn_scheduler
            .lock()
            .expect("runtime turn scheduler lock should not be poisoned")
            .active_task_ids
            .len()
    }

    pub(super) async fn install_local_plugin(&self, payload: Value) -> Result<Value, AppIpcError> {
        let target = resolve_local_plugin_install_target(&payload, false)
            .map_err(|error| AppIpcError::new("invalid_local_plugin_install", error))?;
        let _configuration = self.bundled_plugin_marketplace_reconciliation.lock().await;
        let plugin_key = target.plugin_key.clone();
        let started_at = Instant::now();
        let prepared = prepare_local_plugin_install_async(&target)
            .await
            .map_err(|error| AppIpcError::new("local_plugin_install_failed", error))?;
        let configuration = begin_plugin_configuration_mutation(
            target.cache_root.parent().expect("Versioned plugin cache"),
        )
        .await?;
        tokio::task::spawn_blocking(move || {
            let _configuration = configuration;
            prepared.commit()
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "local_plugin_install_failed",
                format!("failed to join local plugin installation: {error}"),
            )
        })?
        .map_err(|error| AppIpcError::new("local_plugin_install_failed", error))?;
        crate::services::capability_activation::notify_changed();
        log_executor_event(
            "local plugin install committed",
            &[
                ("plugin_key", plugin_key.clone()),
                ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
            ],
        );
        Ok(json!({
            "pluginKey": plugin_key,
            "localCommitted": true,
        }))
    }

    pub(super) async fn uninstall_local_plugin(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let target = resolve_local_plugin_uninstall_target(&payload)
            .map_err(|error| AppIpcError::new("invalid_local_plugin_uninstall", error))?;
        let started_at = Instant::now();
        let _configuration = self.bundled_plugin_marketplace_reconciliation.lock().await;
        super::super::connection_host::assert_dependency_unused(&target.plugin_key)?;
        let configuration =
            Arc::new(begin_plugin_configuration_mutation(&target.cache_root).await?);
        // Catalog RPCs can launch copies that outlive their responses. Revoke
        // first, drain those workers, then remove the cache under the same gate.
        let _restart_guard = codex_app_server_restart_gate().write().await;
        let revoke_target = target.clone();
        let revoke_configuration = configuration.clone();
        tokio::task::spawn_blocking(move || {
            let _configuration = revoke_configuration;
            let _lock = crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
                &revoke_target
                    .codex_home
                    .join("plugins/cache/wework-personal"),
            )?;
            remove_plugin_config(&revoke_target.codex_home, &revoke_target.plugin_key)
        })
        .await
        .map_err(|error| AppIpcError::new("local_plugin_uninstall_failed", error.to_string()))?
        .map_err(|error| AppIpcError::new("local_plugin_uninstall_failed", error))?;
        self.codex_app_server
            .drain_local_plugin_cache_refresh()
            .await
            .map_err(|error| AppIpcError::new("local_plugin_uninstall_failed", error))?;
        let plugin_key = target.plugin_key.clone();
        tokio::task::spawn_blocking(move || {
            let _configuration = configuration;
            uninstall_local_plugin_files(&target)
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "local_plugin_uninstall_failed",
                format!("failed to join local plugin uninstall: {error}"),
            )
        })?
        .map_err(|error| AppIpcError::new("local_plugin_uninstall_failed", error))?;
        log_executor_event(
            "local plugin uninstall committed",
            &[
                ("plugin_key", plugin_key.clone()),
                ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
            ],
        );
        Ok(json!({
            "pluginKey": plugin_key,
            "localCommitted": true,
        }))
    }
}

fn deferred_bundled_plugin_sync(
    name: String,
    reason: &str,
    counts: &[(&str, usize)],
) -> Result<Value, AppIpcError> {
    let mut fields = vec![("plugin", name), ("reason", reason.to_owned())];
    fields.extend(counts.iter().map(|(key, count)| (*key, count.to_string())));
    log_executor_event("bundled plugin cache synchronization deferred", &fields);
    Ok(json!({"status":"deferred","updated":false}))
}

fn bundled_plugin_update_error(error: String) -> AppIpcError {
    AppIpcError::new("bundled_plugin_update_failed", error)
}

async fn commit_bundled_plugin(
    plugin: StagedBundledPlugin,
) -> Result<crate::local::plugin_cache::CommittedCacheReplacement, String> {
    let configuration = begin_plugin_configuration_mutation(
        plugin
            .target
            .cache_root
            .parent()
            .expect("Versioned plugin cache"),
    )
    .await
    .map_err(|error| error.message)?;
    tokio::task::spawn_blocking(move || {
        let _configuration = configuration;
        plugin.commit()
    })
    .await
    .map_err(|error| error.to_string())?
}

fn resolve_local_plugin_install_target(
    payload: &Value,
    require_default_installation: bool,
) -> Result<LocalPluginInstallTarget, String> {
    let plugin_name =
        string_field(payload, "pluginName").ok_or_else(|| "pluginName is required".to_owned())?;
    validate_path_segment(&plugin_name, "pluginName")?;
    let (marketplace, marketplace_root, codex_home) = resolve_local_plugin_marketplace(payload)?;
    let entry = marketplace["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["name"].as_str() == Some(plugin_name.as_str()));
    if require_default_installation && !entry.is_some_and(is_default_plugin) {
        return Err("Plugin is not installed by default".to_owned());
    }
    local_plugin_install_target(&plugin_name, entry, &marketplace_root, &codex_home)
}

fn is_default_plugin(entry: &Value) -> bool {
    entry
        .pointer("/policy/installation")
        .and_then(Value::as_str)
        == Some("INSTALLED_BY_DEFAULT")
}

fn local_plugin_install_target(
    plugin_name: &str,
    entry: Option<&Value>,
    marketplace_root: &Path,
    codex_home: &Path,
) -> Result<LocalPluginInstallTarget, String> {
    let source_path = entry
        .and_then(|plugin| plugin.get("source"))
        .filter(|source| source.get("source").and_then(Value::as_str) == Some("local"))
        .and_then(|source| source.get("path"))
        .and_then(Value::as_str)
        .ok_or_else(|| "plugin must have a local marketplace source".to_owned())?;
    let source_root = marketplace_root
        .join(source_path)
        .canonicalize()
        .map_err(|error| format!("failed to resolve imported plugin source: {error}"))?;
    let expected_source_root = marketplace_root.join("plugins").join(plugin_name);
    if source_root != expected_source_root || !source_root.starts_with(marketplace_root) {
        return Err(
            "plugin source must be inside the personal marketplace plugins directory".to_owned(),
        );
    }

    let plugin_manifest = read_json_file(
        &source_root.join(".codex-plugin/plugin.json"),
        "plugin manifest",
    )?;
    if plugin_manifest.get("name").and_then(Value::as_str) != Some(plugin_name) {
        return Err("plugin manifest name does not match marketplace entry".to_owned());
    }
    let plugin_version = plugin_manifest
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "plugin manifest version is required".to_owned())?;
    validate_path_segment(plugin_version, "plugin version")?;

    let cache_root = codex_home
        .join("plugins/cache")
        .join(WEWORK_PERSONAL_MARKETPLACE)
        .join(plugin_name)
        .join(plugin_version);
    Ok(LocalPluginInstallTarget {
        plugin_key: format!("{plugin_name}@{WEWORK_PERSONAL_MARKETPLACE}"),
        source_root,
        cache_root,
        codex_home: codex_home.to_path_buf(),
    })
}

fn resolve_local_plugin_uninstall_target(
    payload: &Value,
) -> Result<LocalPluginUninstallTarget, String> {
    // Uninstall only needs an identity and the device-owned cache, not a live catalog.
    let plugin_name =
        string_field(payload, "pluginName").ok_or_else(|| "pluginName is required".to_owned())?;
    validate_path_segment(&plugin_name, "pluginName")?;
    let codex_home = crate::agents::wework_codex_home();
    let plugin_key = format!("{plugin_name}@{WEWORK_PERSONAL_MARKETPLACE}");
    let cache_root = codex_home
        .join("plugins/cache")
        .join(WEWORK_PERSONAL_MARKETPLACE)
        .join(&plugin_name);
    Ok(LocalPluginUninstallTarget {
        plugin_key,
        cache_root,
        codex_home,
    })
}

fn resolve_local_plugin_marketplace(payload: &Value) -> Result<(Value, PathBuf, PathBuf), String> {
    let marketplace_path = string_field(payload, "marketplacePath")
        .ok_or_else(|| "marketplacePath is required".to_owned())?;
    let marketplace_path = PathBuf::from(marketplace_path)
        .canonicalize()
        .map_err(|error| format!("failed to resolve local marketplace manifest: {error}"))?;
    if marketplace_path.file_name().and_then(|name| name.to_str()) != Some("marketplace.json") {
        return Err("marketplacePath must point to marketplace.json".to_owned());
    }
    let marketplace = read_json_file(&marketplace_path, "local marketplace manifest")?;
    if marketplace.get("name").and_then(Value::as_str) != Some(WEWORK_PERSONAL_MARKETPLACE) {
        return Err("only the Wework personal marketplace supports local-first install".to_owned());
    }

    let marketplace_root = marketplace_path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or_else(|| "personal marketplace manifest path is invalid".to_owned())?
        .canonicalize()
        .map_err(|error| format!("failed to resolve personal marketplace root: {error}"))?;
    Ok((
        marketplace,
        marketplace_root,
        crate::agents::wework_codex_home(),
    ))
}

fn validate_path_segment(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || matches!(value, "." | "..")
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".+_-".contains(character))
    {
        return Err(format!("{label} is invalid"));
    }
    Ok(())
}

fn read_json_file(path: &Path, label: &str) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|error| format!("failed to read {label}: {error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("invalid {label}: {error}"))
}

#[cfg(test)]
fn install_local_plugin_files(target: &LocalPluginInstallTarget) -> Result<(), String> {
    configuration_sessions::prepare_local_plugin_install(target.clone())?.commit()
}

#[cfg(test)]
fn sync_bundled_plugin_files(target: &LocalPluginInstallTarget) -> Result<(bool, bool), String> {
    configuration_sessions::prepare_bundled_plugin_sync(target.clone())?
        .map_or(Ok((false, false)), |sync| {
            sync.commit().map(|_| (true, true))
        })
}

fn uninstall_local_plugin_files(target: &LocalPluginUninstallTarget) -> Result<(), String> {
    let _lock = crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
        &target.codex_home.join("plugins/cache/wework-personal"),
    )?;
    remove_plugin_config(&target.codex_home, &target.plugin_key)?;
    if target.cache_root.is_dir() {
        fs::remove_dir_all(&target.cache_root)
            .map_err(|error| format!("failed to remove local plugin cache: {error}"))?;
    }
    Ok(())
}

fn set_plugin_config_enabled(
    codex_home: &Path,
    plugin_key: &str,
    enabled: bool,
) -> Result<(), String> {
    fs::create_dir_all(codex_home)
        .map_err(|error| format!("failed to prepare Codex home: {error}"))?;
    let config_path = codex_home.join("config.toml");
    let content = match fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("Failed to read Codex config: {error}")),
    };
    let mut document = content
        .parse::<DocumentMut>()
        .map_err(|_| "Invalid Codex config".to_owned())?;
    document["plugins"][plugin_key]["enabled"] = value(enabled);
    replace_config(&config_path, document.to_string())
}

fn remove_plugin_config(codex_home: &Path, plugin_key: &str) -> Result<(), String> {
    let config_path = codex_home.join("config.toml");
    let content = match fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("failed to read Codex config: {error}")),
    };
    let mut document = content
        .parse::<DocumentMut>()
        .map_err(|error| format!("invalid Codex config: {error}"))?;
    let removed = document
        .get_mut("plugins")
        .and_then(|plugins| plugins.as_table_like_mut())
        .and_then(|plugins| plugins.remove(plugin_key))
        .is_some();
    if !removed {
        return Ok(());
    }
    replace_config(&config_path, document.to_string())
}

#[cfg(test)]
fn plugin_config_enabled(codex_home: &Path, plugin_key: &str) -> Result<bool, String> {
    let config_path = codex_home.join("config.toml");
    let content = match fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(format!("failed to read Codex config: {error}")),
    };
    let document = content
        .parse::<DocumentMut>()
        .map_err(|error| format!("invalid Codex config: {error}"))?;
    Ok(document
        .get("plugins")
        .and_then(|plugins| plugins.get(plugin_key))
        .and_then(|plugin| plugin.get("enabled"))
        .and_then(|enabled| enabled.as_bool())
        == Some(true))
}

#[cfg(test)]
mod tests;
