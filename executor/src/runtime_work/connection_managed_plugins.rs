// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve published CLI dependencies from the owning account's managed installation.
use crate::{
    local::{
        app_ipc::AppIpcError,
        capabilities::{default_manifest_path, ManagedCapabilityManifest},
        plugin_catalog::managed_plugin_root,
    },
    plugin_account_auth::broker,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
};

const MAX_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) async fn dingtalk_installation(account: &Value) -> Option<(u64, String)> {
    let plugins = ManagedPlugins::load(Some(account.clone())).await.ok()?;
    let plugin = plugins.dingtalk_plugin().ok()??;
    let installation = plugins.installation(&plugin).ok()?;
    Some((installation.id, installation.checksum))
}

pub(super) struct ManagedPlugins {
    manifest: Arc<Value>,
    manifest_path: PathBuf,
    account: Option<Value>,
}

pub(super) struct ManagedPlugin<'a> {
    name: &'a str,
    version: &'a str,
    entry: &'a Value,
    pub(super) installed_id: u64,
}

#[derive(Debug)]
pub(super) struct ManagedInstallation {
    pub(super) id: u64,
    pub(super) account: Value,
    pub(super) checksum: String,
}

impl ManagedPlugins {
    pub(super) async fn load(account: Option<Value>) -> Result<Self, AppIpcError> {
        let account = match account {
            Some(account) => Some(account),
            None => broker::connection_account()
                .await
                .map(|account| account.scope().clone()),
        };
        let manifest_path = default_manifest_path();
        let manifest = ManagedCapabilityManifest::new(&manifest_path)
            .load_snapshot()
            .map_err(|_| unavailable())?;
        Ok(Self {
            manifest,
            manifest_path,
            account,
        })
    }

    pub(super) fn lookup(&self, source: &Value) -> Option<Result<ManagedPlugin<'_>, AppIpcError>> {
        let package_id = source["pluginId"].as_str()?;
        let marketplace = source["marketplaceId"].as_str()?;
        let entry = self.manifest["plugins"].get(package_id)?;
        if entry["managed"] != true {
            return None;
        }
        if entry["materialization"] == "author_source" {
            // Keep the existing runtime registration check for authored packages.
            let managed_id = entry["installed_plugin_id"].as_u64().filter(|id| *id > 0);
            if self.account.is_some()
                && self.account.as_ref() == entry.get("account_scope")
                && entry["enabled"] == true
                && managed_id.is_some_and(|id| {
                    self.manifest["plugin_sync"]["removals"][id.to_string()].is_null()
                })
            {
                return None;
            }
            return Some(Err(unavailable()));
        }
        Some(self.registered_plugin(package_id, marketplace, entry))
    }

    fn registered_plugin<'a>(
        &'a self,
        package_id: &str,
        marketplace: &str,
        entry: &'a Value,
    ) -> Result<ManagedPlugin<'a>, AppIpcError> {
        let name = entry["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .ok_or_else(unavailable)?;
        let version = entry["version"]
            .as_str()
            .filter(|version| !version.is_empty())
            .ok_or_else(unavailable)?;
        let installed_id = entry["installed_plugin_id"]
            .as_u64()
            .filter(|id| *id > 0)
            .ok_or_else(unavailable)?;
        let generation = entry["plugin_sync_generation"]
            .as_u64()
            .filter(|value| *value > 0)
            .ok_or_else(unavailable)?;
        let sync = &self.manifest["plugin_sync"];
        let intent = &sync["entries"][package_id];
        if entry["marketplace"] != marketplace
            || package_id != format!("{name}@{marketplace}")
            || entry["enabled"] != true
            || !entry["runtime_recovery_error"].is_null()
            || self.account.as_ref() != self.manifest.get("plugin_sync_account_scope")
            || self.account.is_none()
            || !sync["removals"][installed_id.to_string()].is_null()
            || (intent["pending"] == true
                && intent["generation"]
                    .as_u64()
                    .is_some_and(|pending| pending > generation))
        {
            return Err(unavailable());
        }
        Ok(ManagedPlugin {
            name,
            version,
            entry,
            installed_id,
        })
    }

    /// DingTalk replies can only use the two exact sources declared by the connection.
    #[cfg(test)]
    pub(super) fn dingtalk_reply_root(
        &self,
    ) -> Result<Option<(PathBuf, ManagedInstallation)>, AppIpcError> {
        self.reply_root("dingtalk")
    }

    pub(super) fn reply_root(
        &self,
        plugin_key: &str,
    ) -> Result<Option<(PathBuf, ManagedInstallation)>, AppIpcError> {
        let Some(plugin) = self.reply_plugin(plugin_key)? else {
            return Ok(None);
        };
        Ok(Some((self.resolve(&plugin)?, self.installation(&plugin)?)))
    }

    pub(super) fn reply_plugin(
        &self,
        plugin_key: &str,
    ) -> Result<Option<ManagedPlugin<'_>>, AppIpcError> {
        let mut matches = ["wework", "wegent"].into_iter().filter_map(|marketplace| {
            self.lookup(&json!({"marketplaceId": marketplace, "pluginId": format!("{plugin_key}@{marketplace}")}))
        });
        let Some(plugin) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() {
            let label = if plugin_key == "dingtalk" {
                "DingTalk"
            } else {
                plugin_key
            };
            return Err(AppIpcError::new(
                "dependency_unavailable",
                format!("Multiple managed installations match the {label} connection"),
            ));
        }
        plugin.map(Some)
    }

    fn dingtalk_plugin(&self) -> Result<Option<ManagedPlugin<'_>>, AppIpcError> {
        self.reply_plugin("dingtalk")
    }

    pub(super) fn installation(
        &self,
        plugin: &ManagedPlugin<'_>,
    ) -> Result<ManagedInstallation, AppIpcError> {
        Ok(ManagedInstallation {
            id: plugin.installed_id,
            account: self.account.clone().ok_or_else(unavailable)?,
            checksum: plugin.entry["checksum"]
                .as_str()
                .ok_or_else(unavailable)?
                .to_owned(),
        })
    }

    pub(super) fn resolve(&self, plugin: &ManagedPlugin<'_>) -> Result<PathBuf, AppIpcError> {
        let capabilities = self.manifest_path.parent().ok_or_else(unavailable)?;
        let shared = crate::services::workbench::workbench_root()
            .map_err(|_| unavailable())?
            .join("shared/plugins");
        resolve_package(capabilities, &shared, plugin)
    }
}

impl ManagedPlugin<'_> {
    pub(super) fn match_version(&self, expected: &Value) -> Result<(), AppIpcError> {
        if expected.as_str() != Some(self.version) {
            return Err(AppIpcError::new(
                "dependency_unavailable",
                "The installed connection dependency version changed",
            ));
        }
        Ok(())
    }

    pub(super) fn name(&self) -> &str {
        self.name
    }

    pub(super) fn inventory_row(&self, source: &Value, ready: bool) -> Value {
        inventory_row(source, self.name, ready, Some(self.version))
    }
}

pub(super) fn inventory_row(
    source: &Value,
    name: &str,
    ready: bool,
    version: Option<&str>,
) -> Value {
    json!({
        "id": source["pluginId"],
        "name": name,
        "installed": true,
        "enabled": ready,
        "localVersion": version,
    })
}

fn resolve_package(
    capabilities: &Path,
    shared: &Path,
    plugin: &ManagedPlugin<'_>,
) -> Result<PathBuf, AppIpcError> {
    let root =
        managed_plugin_root(capabilities, shared, plugin.entry).map_err(|_| unavailable())?;
    for folder in [".codex-plugin", ".claude-plugin"] {
        let directory = root.join(folder);
        match fs::symlink_metadata(&directory) {
            Ok(meta) if meta.is_dir() => {}
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            _ => return Err(unavailable()),
        }
        let file = directory.join("plugin.json");
        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() && meta.len() <= MAX_MANIFEST_BYTES => {}
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            _ => return Err(unavailable()),
        }
        let manifest: Value = serde_json::from_slice(&fs::read(&file).map_err(|_| unavailable())?)
            .map_err(|_| unavailable())?;
        if manifest["name"] != plugin.name {
            return Err(unavailable());
        }
        return Ok(root);
    }
    Err(unavailable())
}

pub(super) fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "dependency_unavailable",
        "The managed connection dependency is unavailable for the current account",
    )
}

#[cfg(test)]
mod tests;
