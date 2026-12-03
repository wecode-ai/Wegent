use crate::local::{
    app_ipc::AppIpcError,
    plugin_cache::{native_cache_segment, read_codex_plugin_cache},
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, io, path::Path};
use toml_edit::{DocumentMut, Item};
fn failure(code: &str, message: impl Into<String>) -> AppIpcError {
    AppIpcError::new(code, message)
}

pub(super) async fn local_inventory(sources: Value) -> Result<Value, AppIpcError> {
    let home = crate::agents::wework_codex_home();
    let activation = crate::services::capability_activation::try_begin_execution()
        .ok_or_else(local_inventory_unavailable)?;
    tokio::task::spawn_blocking(move || {
        let _activation = activation;
        read_local_inventory(&home, &sources)
    })
    .await
    .map_err(|_| local_inventory_unavailable())?
}

fn read_local_inventory(home: &Path, sources: &Value) -> Result<Value, AppIpcError> {
    let sources = sources
        .as_array()
        .filter(|sources| sources.len() <= 128)
        .ok_or_else(|| failure("bad_request", "Invalid local plugin dependency sources"))?;
    let config = match fs::read_to_string(home.join("config.toml")) {
        Ok(content) => content
            .parse::<DocumentMut>()
            .map_err(|_| local_inventory_unavailable())?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => DocumentMut::new(),
        Err(_) => return Err(local_inventory_unavailable()),
    };
    let mut marketplaces = BTreeMap::<&str, BTreeMap<&str, Value>>::new();
    for source in sources {
        let (marketplace, name, id) = local_source_parts(source)?;
        let plugins = marketplaces.entry(marketplace).or_default();
        if let std::collections::btree_map::Entry::Vacant(plugin) = plugins.entry(id) {
            plugin.insert(local_plugin(home, &config, marketplace, name, id)?);
        }
    }
    let marketplaces: Vec<_> = marketplaces
        .into_iter()
        .map(|(name, plugins)| json!({"name":name,"plugins":plugins.into_values().collect::<Vec<_>>()}))
        .collect();
    Ok(json!({"marketplaces":marketplaces,"marketplaceLoadErrors":[]}))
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

fn local_plugin(
    home: &Path,
    config: &DocumentMut,
    marketplace: &str,
    name: &str,
    id: &str,
) -> Result<Value, AppIpcError> {
    let Some(entry) = config.get("plugins").and_then(|plugins| plugins.get(id)) else {
        return Ok(json!({"id":id,"name":name,"installed":false,"enabled":false}));
    };
    let cached = read_codex_plugin_cache(home, marketplace, name)
        .map_err(|_| local_inventory_unavailable())?;
    let installed = cached.is_some();
    let enabled = entry.get("enabled").and_then(Item::as_bool) == Some(true)
        && config
            .get("features")
            .and_then(|features| features.get("plugins"))
            .and_then(Item::as_bool)
            != Some(false);
    let version = cached
        .as_ref()
        .and_then(|plugin| plugin.root.file_name())
        .and_then(|version| version.to_str());
    Ok(
        json!({"id":id,"name":name,"installed":installed,"enabled":installed && enabled,"localVersion":version}),
    )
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
        fs::write(&config, "[plugins.\"dingtalk@wework\"]\nenabled = true\n").unwrap();
        let installed = read_local_inventory(home.path(), &sources).unwrap();
        assert!(installed_dependency(&installed, &selection).is_ok());
        assert!(installed_plugin(&installed, &sources[0]).is_err());

        fs::write(&config, "[plugins.\"dingtalk@wework\"]\nenabled = false\n").unwrap();
        let disabled = read_local_inventory(home.path(), &sources).unwrap();
        assert!(installed_dependency(&disabled, &selection).is_err());

        fs::remove_file(config).unwrap();
        let removed = read_local_inventory(home.path(), &sources).unwrap();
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
