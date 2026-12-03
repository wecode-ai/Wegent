use crate::local::{
    app_ipc::AppIpcError,
    plugin_cache::{
        native_cache_segment, read_codex_plugin_cache, read_codex_plugin_cache_version,
        CachedCodexPlugin,
    },
};
use serde_json::{json, Value};
use std::{
    collections::{btree_map::Entry, BTreeMap},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};
use toml_edit::{DocumentMut, Item, TableLike};

fn failure(code: &str, message: impl Into<String>) -> AppIpcError {
    AppIpcError::new(code, message)
}

pub(super) async fn local_inventory(sources: Value) -> Result<Value, AppIpcError> {
    let home = crate::agents::wework_codex_home();
    let activation = crate::services::capability_activation::try_begin_execution()
        .ok_or_else(local_inventory_unavailable)?;
    tokio::task::spawn_blocking(move || {
        let _activation = activation;
        static INVENTORY: OnceLock<Mutex<LocalInventory>> = OnceLock::new();
        INVENTORY
            .get_or_init(Mutex::default)
            .lock()
            .map_err(|_| local_inventory_unavailable())?
            .read(&home, &sources)
    })
    .await
    .map_err(|_| local_inventory_unavailable())?
}

#[derive(Default)]
struct LocalInventory {
    home: PathBuf,
    config_stamp: Option<FileStamp>,
    revision: u64,
    config: DocumentMut,
    versions: BTreeMap<(String, String), (FileStamp, String)>,
}

impl LocalInventory {
    fn read(&mut self, home: &Path, sources: &Value) -> Result<Value, AppIpcError> {
        let sources = sources
            .as_array()
            .filter(|sources| sources.len() <= 128)
            .ok_or_else(|| failure("bad_request", "Invalid local plugin dependency sources"))?;
        self.refresh_config(home)?;
        let mut marketplaces = BTreeMap::<&str, BTreeMap<&str, Value>>::new();
        for source in sources {
            let (marketplace, name, id) = local_source_parts(source)?;
            let plugins = marketplaces.entry(marketplace).or_default();
            if let Entry::Vacant(plugin) = plugins.entry(id) {
                plugin.insert(self.plugin(marketplace, name, id).unwrap_or_else(|_| {
                    json!({"id":id,"name":name,"installed":false,"enabled":false,"inventoryError":true})
                }));
            }
        }
        let marketplaces: Vec<_> = marketplaces
            .into_iter()
            .map(|(name, plugins)| json!({"name":name,"plugins":plugins.into_values().collect::<Vec<_>>()}))
            .collect();
        Ok(json!({"marketplaces":marketplaces,"marketplaceLoadErrors":[]}))
    }

    fn refresh_config(&mut self, home: &Path) -> Result<(), AppIpcError> {
        let path = home.join("config.toml");
        let stamp = file_stamp(&path, false)?;
        let revision = crate::services::capability_activation::revision();
        if self.home != home || self.config_stamp != stamp || self.revision != revision {
            let config = if stamp.is_some() {
                fs::read_to_string(path)
                    .map_err(|_| local_inventory_unavailable())?
                    .parse::<DocumentMut>()
                    .map_err(|_| local_inventory_unavailable())?
            } else {
                DocumentMut::new()
            };
            *self = Self {
                home: home.to_path_buf(),
                config_stamp: stamp,
                revision,
                config,
                versions: BTreeMap::new(),
            };
        }
        Ok(())
    }

    fn plugin(&mut self, marketplace: &str, name: &str, id: &str) -> Result<Value, AppIpcError> {
        let Some(plugins) = self.config.get("plugins").and_then(Item::as_table_like) else {
            return Ok(json!({"id":id,"name":name,"installed":false,"enabled":false}));
        };
        let Some(entry) = plugins.get(id) else {
            return Ok(json!({"id":id,"name":name,"installed":false,"enabled":false}));
        };
        let enabled = registered_plugin_enabled(plugins, entry)
            && self
                .config
                .get("features")
                .and_then(|features| features.get("plugins"))
                .and_then(Item::as_bool)
                != Some(false);
        let package = self.validated_package(marketplace, name)?;
        let version = package
            .as_ref()
            .and_then(|plugin| plugin.manifest["version"].as_str());
        let cache_directory = package
            .as_ref()
            .and_then(|plugin| plugin.root.file_name()?.to_str());
        let installed = package.is_some();
        Ok(
            json!({"id":id,"name":name,"installed":installed,"enabled":installed && enabled,"localVersion":version,"cacheDirectory":cache_directory}),
        )
    }

    fn validated_package(
        &mut self,
        marketplace: &str,
        name: &str,
    ) -> Result<Option<CachedCodexPlugin>, AppIpcError> {
        let key = (marketplace.to_owned(), name.to_owned());
        let directory = self.home.join("plugins/cache").join(marketplace).join(name);
        let Some(stamp) = file_stamp(&directory, true)? else {
            self.versions.remove(&key);
            return Ok(None);
        };
        if let Some((previous, version)) = self.versions.get(&key) {
            if previous == &stamp {
                return read_codex_plugin_cache_version(&self.home, marketplace, name, version)
                    .map_err(|_| local_inventory_unavailable());
            }
        }
        let package = read_codex_plugin_cache(&self.home, marketplace, name)
            .map_err(|_| local_inventory_unavailable())?;
        if let Some(active) = package
            .as_ref()
            .and_then(|plugin| plugin.root.file_name()?.to_str())
        {
            self.versions.insert(key, (stamp, active.to_owned()));
        } else {
            self.versions.remove(&key);
        }
        Ok(package)
    }
}

fn registered_plugin_enabled(plugins: &dyn TableLike, entry: &Item) -> bool {
    let Some(entry) = entry.as_table_like() else {
        return false;
    };
    if let Some(enabled) = entry.get("enabled") {
        return enabled.as_bool() == Some(true);
    }
    plugins.get("_default").is_none_or(|default| {
        default.as_table_like().is_some_and(|default| {
            default
                .get("enabled")
                .is_none_or(|item| item.as_bool() == Some(true))
        })
    })
}

#[derive(Eq, PartialEq)]
struct FileStamp {
    modified: SystemTime,
    #[cfg(not(unix))]
    created: Option<SystemTime>,
    length: u64,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn file_stamp(path: &Path, directory: bool) -> Result<Option<FileStamp>, AppIpcError> {
    let metadata = if directory {
        fs::symlink_metadata(path)
    } else {
        fs::metadata(path)
    };
    match metadata {
        Ok(metadata) if (directory && metadata.is_dir()) || (!directory && metadata.is_file()) => {
            #[cfg(unix)]
            use std::os::unix::fs::MetadataExt;
            Ok(Some(FileStamp {
                modified: metadata
                    .modified()
                    .map_err(|_| local_inventory_unavailable())?,
                #[cfg(not(unix))]
                created: metadata.created().ok(),
                length: metadata.len(),
                #[cfg(unix)]
                identity: (
                    metadata.dev(),
                    metadata.ino(),
                    metadata.ctime(),
                    metadata.ctime_nsec(),
                ),
            }))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(local_inventory_unavailable()),
    }
}

fn local_source_parts(source: &Value) -> Result<(&str, &str, &str), AppIpcError> {
    let invalid = || failure("bad_request", "Invalid local plugin dependency identity");
    let id = source["pluginId"].as_str().ok_or_else(invalid)?;
    let (name, marketplace) = id.rsplit_once('@').ok_or_else(invalid)?;
    if source["marketplaceId"].as_str() != Some(marketplace)
        || !native_cache_segment(name)
        || !native_cache_segment(marketplace)
    {
        return Err(invalid());
    }
    Ok((marketplace, name, id))
}

fn local_inventory_unavailable() -> AppIpcError {
    failure(
        "dependency_unavailable",
        "Cannot read the current local plugin installation",
    )
}

pub(super) fn installed_plugin_by_key(
    installed: &Value,
    plugin_key: &str,
) -> Result<(Value, Value), AppIpcError> {
    let invalid = || {
        failure(
            "dependency_unavailable",
            "The exact installed plugin is unavailable",
        )
    };
    let mut sources = Vec::new();
    for market in installed["marketplaces"].as_array().ok_or_else(invalid)? {
        for plugin in market["plugins"].as_array().into_iter().flatten() {
            if plugin["name"].as_str() != Some(plugin_key) {
                continue;
            }
            let marketplace = market["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            let id = plugin["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            sources.push(serde_json::json!({"marketplaceId":marketplace,"pluginId":id}));
        }
    }
    if sources.len() != 1 {
        return Err(invalid());
    }
    let source = sources.pop().unwrap();
    let plugin = installed_plugin(installed, &source)?;
    Ok((plugin, source))
}

pub(super) fn installed_dependency(
    installed: &Value,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let plugin = installed_plugin(installed, &payload["source"])?;
    let version = plugin
        .get("localVersion")
        .filter(|v| !v.is_null())
        .or_else(|| plugin.get("version"))
        .unwrap_or(&Value::Null);
    if version != &payload["expectedVersion"]
        || !plugin["name"].as_str().is_some_and(|name| !name.is_empty())
    {
        return Err(failure(
            "dependency_unavailable",
            "The resolved Codex plugin version is no longer available",
        ));
    }
    Ok(plugin)
}

pub(super) fn installed_plugin(installed: &Value, source: &Value) -> Result<Value, AppIpcError> {
    let invalid = || {
        failure(
            "dependency_unavailable",
            "The exact Codex plugin dependency is not ready",
        )
    };
    if installed["marketplaceLoadErrors"]
        .as_array()
        .is_some_and(|errors| !errors.is_empty())
    {
        return Err(invalid());
    }
    let matches: Vec<Value> = installed["marketplaces"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .filter(|market| market["name"] == source["marketplaceId"])
        .flat_map(|market| {
            market["plugins"]
                .as_array()
                .into_iter()
                .flatten()
                .map(move |plugin| {
                    let mut plugin = plugin.clone();
                    plugin["marketplacePath"] = market["path"].clone();
                    plugin
                })
        })
        .filter(|plugin| plugin["id"] == source["pluginId"])
        .collect();
    if matches.len() != 1 {
        return Err(invalid());
    }
    let plugin = &matches[0];
    if plugin["installed"] != true || plugin["enabled"] != true {
        return Err(invalid());
    }
    Ok(plugin.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_inventory_uses_the_current_registered_installation() {
        let home = tempfile::tempdir().unwrap();
        let root = home
            .path()
            .join("plugins/cache/wework/dingtalk/1.2.0/.codex-plugin");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("plugin.json"),
            r#"{"name":"dingtalk","version":"1.2.0"}"#,
        )
        .unwrap();
        let config = home.path().join("config.toml");
        let sources = json!([
            {"marketplaceId":"wegent","pluginId":"dingtalk@wegent"},
            {"marketplaceId":"wework","pluginId":"dingtalk@wework"}
        ]);
        let selection = json!({"source":sources[1],"expectedVersion":"1.2.0"});
        fs::write(&config, "[plugins.\"dingtalk@wework\"]\n").unwrap();
        let mut inventory = LocalInventory::default();
        let installed = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&installed, &selection).is_ok());
        assert!(installed_plugin(&installed, &sources[0]).is_err());

        let unavailable = home.path().join("plugins/cache/wegent");
        fs::create_dir_all(&unavailable).unwrap();
        fs::write(unavailable.join("dingtalk"), "").unwrap();
        fs::write(
            &config,
            "[plugins.\"dingtalk@wework\"]\n[plugins.\"dingtalk@wegent\"]\n",
        )
        .unwrap();
        let partial = inventory.read(home.path(), &sources).unwrap();
        assert_eq!(
            partial["marketplaces"][0]["plugins"][0]["inventoryError"],
            true
        );
        assert!(installed_dependency(&partial, &selection).is_ok());

        let next = home.path().join("plugins/cache/wework/dingtalk/local");
        fs::create_dir_all(next.join(".codex-plugin")).unwrap();
        fs::write(
            next.join(".codex-plugin/plugin.json"),
            r#"{"name":"dingtalk","version":"1.3.0"}"#,
        )
        .unwrap();
        let updated = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&updated, &selection).is_err());
        let latest = json!({"source":sources[1],"expectedVersion":"1.3.0"});
        let selected = installed_dependency(&updated, &latest).unwrap();
        assert_eq!(selected["cacheDirectory"], "local");
        assert_eq!(inventory.read(home.path(), &sources).unwrap(), updated);
        fs::remove_dir_all(next).unwrap();
        let rolled_back = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&rolled_back, &selection).is_ok());

        fs::write(root.join("plugin.json"), r#"{"name":"different"}"#).unwrap();
        let replaced = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&replaced, &selection).is_err());
        fs::write(
            root.join("plugin.json"),
            r#"{"name":"dingtalk","version":"1.2.0"}"#,
        )
        .unwrap();

        fs::write(&config, "[plugins.\"dingtalk@wework\"]\nenabled = false\n").unwrap();
        let disabled = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&disabled, &selection).is_err());

        for configuration in [
            "[plugins._default]\nenabled = false\n[plugins.\"dingtalk@wework\"]\n",
            "[plugins.\"dingtalk@wework\"]\nenabled = 'true'\n",
            "[plugins]\n\"dingtalk@wework\" = 'true'\n",
            "[features]\nplugins = false\n[plugins.\"dingtalk@wework\"]\nenabled = true\n",
        ] {
            fs::write(&config, configuration).unwrap();
            let disabled = inventory.read(home.path(), &sources).unwrap();
            assert!(installed_dependency(&disabled, &selection).is_err());
        }
        fs::write(
            &config,
            "[plugins._default]\nenabled = false\n[plugins.\"dingtalk@wework\"]\nenabled = true\n",
        )
        .unwrap();
        let explicitly_enabled = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&explicitly_enabled, &selection).is_ok());

        fs::remove_file(config).unwrap();
        let removed = inventory.read(home.path(), &sources).unwrap();
        assert!(installed_dependency(&removed, &selection).is_err());
    }

    fn inventory() -> Value {
        json!({"marketplaceLoadErrors":[],"marketplaces":[{"name":"fixture","path":"/market",
            "plugins":[{"id":"plugin@fixture","name":"plugin","installed":true,"enabled":true,
                "localVersion":"1.0.0"}]}]})
    }

    #[test]
    fn plugin_key_resolves_one_exact_enabled_installation() {
        let installed = inventory();
        let (plugin, source) = installed_plugin_by_key(&installed, "plugin").unwrap();
        assert_eq!(
            source,
            json!({"marketplaceId":"fixture","pluginId":"plugin@fixture"})
        );
        assert_eq!(plugin["localVersion"], "1.0.0");
        assert_eq!(plugin["marketplacePath"], "/market");
        for field in ["installed", "enabled"] {
            let mut unavailable = inventory();
            unavailable["marketplaces"][0]["plugins"][0][field] = json!(false);
            assert!(installed_plugin_by_key(&unavailable, "plugin").is_err());
        }
        let mut failed = inventory();
        failed["marketplaceLoadErrors"] = json!([{"message":"unavailable"}]);
        assert!(installed_plugin_by_key(&failed, "plugin").is_err());
        assert!(installed_plugin_by_key(&installed, "foreign").is_err());
    }

    #[test]
    fn duplicate_plugin_names_cannot_choose_an_enabled_installation() {
        let mut installed = inventory();
        let mut duplicate = installed["marketplaces"][0].clone();
        duplicate["name"] = json!("another-market");
        duplicate["plugins"][0]["id"] = json!("plugin@another-market");
        duplicate["plugins"][0]["enabled"] = json!(false);
        installed["marketplaces"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        assert!(installed_plugin_by_key(&installed, "plugin").is_err());
    }
}
