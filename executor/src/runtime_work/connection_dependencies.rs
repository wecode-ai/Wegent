use crate::local::app_ipc::AppIpcError;
use crate::local::codex_home::{read_codex_local_config, CodexLocalConfig};
use crate::local::plugin_cache::{read_codex_plugin_cache, CachedCodexPlugin};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};
fn failure(code: &str, message: impl Into<String>) -> AppIpcError {
    AppIpcError::new(code, message)
}

fn local_package(
    home: &Path,
    config: &CodexLocalConfig,
    market: &str,
    id: &str,
) -> Result<Option<(CachedCodexPlugin, bool)>, AppIpcError> {
    let Some((name, _)) = id.rsplit_once('@').filter(|(_, suffix)| *suffix == market) else {
        return Err(failure(
            "dependency_unavailable",
            "Invalid installed plugin identity",
        ));
    };
    let Some(enabled) = config.plugin_enabled(id) else {
        return Ok(None);
    };
    let package = read_codex_plugin_cache(home, market, name)
        .map_err(|_| {
            failure(
                "dependency_unavailable",
                "Cannot read the installed plugin package",
            )
        })?
        .ok_or_else(|| {
            failure(
                "dependency_unavailable",
                "Local installation could not be verified",
            )
        })?;
    Ok(Some((package, enabled)))
}

fn local_config() -> Result<CodexLocalConfig, AppIpcError> {
    read_codex_local_config().map_err(|_| {
        failure(
            "dependency_unavailable",
            "Cannot read local plugin configuration",
        )
    })
}

fn package_version(package: &CachedCodexPlugin) -> Option<&str> {
    package.manifest["version"].as_str()
}

pub(super) async fn local_inventory(requested: &Value) -> Result<Value, AppIpcError> {
    let sources = super::connection_host::declared_dependency_sources(requested)?;
    tokio::task::spawn_blocking(move || {
        let home = crate::agents::wework_codex_home();
        let config = local_config()?;
        let mut markets: BTreeMap<_, Vec<Value>> = BTreeMap::new();
        for (market, id) in sources {
            let name = id.rsplit_once('@').map(|(name, _)| name);
            let item = match local_package(&home, &config, &market, &id) {
                Ok(Some((package, enabled))) => json!({
                    "id":id,"name":name,"installed":true,"enabled":enabled,"version":package_version(&package)
                }),
                Ok(None) => continue,
                Err(_) => json!({"id":id,"name":name,"unavailable":true}),
            };
            markets.entry(market).or_default().push(item);
        }
        Ok(json!({"marketplaces":markets.into_iter().map(|(name, plugins)| {
            json!({"name":name,"plugins":plugins})
        }).collect::<Vec<_>>()}))
    }).await.map_err(|_| failure("dependency_unavailable", "Cannot read local plugin inventory"))?
}

pub(super) async fn local_installed_dependency(
    payload: &Value,
) -> Result<CachedCodexPlugin, AppIpcError> {
    let source = payload["source"].clone();
    let expected = payload["expectedVersion"].clone();
    let unavailable = || {
        failure(
            "dependency_unavailable",
            "The exact installed plugin dependency is not ready",
        )
    };
    tokio::task::spawn_blocking(move || {
        let market = source["marketplaceId"].as_str().ok_or_else(unavailable)?;
        let id = source["pluginId"].as_str().ok_or_else(unavailable)?;
        let home = crate::agents::wework_codex_home();
        let config = local_config()?;
        let (package, _) = local_package(&home, &config, market, id)?
            .filter(|(package, enabled)| *enabled && json!(package_version(package)) == expected)
            .ok_or_else(unavailable)?;
        Ok(package)
    })
    .await
    .map_err(|_| unavailable())?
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

/// Scope discovery to one registered alias and transport. Alternative source rows share
/// the same declaration and can be resolved without publishing any unrelated packages.
pub(super) async fn scoped_inventory(
    client: &crate::agents::CodexAppServerClient,
    references: &Value,
    account: Option<Value>,
    legacy: impl std::future::Future<Output = Result<Value, AppIpcError>>,
) -> Result<Value, AppIpcError> {
    use super::connection_managed_plugins::{inventory_row, ManagedPlugins};
    use serde_json::json;
    use std::collections::{BTreeMap, BTreeSet};

    let invalid = || {
        failure(
            "bad_request",
            "Invalid connection dependency inventory request",
        )
    };
    let references = references
        .as_array()
        .filter(|items| !items.is_empty() && items.len() <= 64)
        .ok_or_else(invalid)?;
    let provider = references[0]["providerId"].as_str().ok_or_else(invalid)?;
    let alias = references[0]["alias"].as_str().ok_or_else(invalid)?;
    let transport = references[0]["transport"].as_str().ok_or_else(invalid)?;
    if !matches!(transport, "cli" | "mcp") {
        return Err(invalid());
    }
    let mut keys = BTreeSet::new();
    for source in references {
        let marketplace = source["marketplaceId"].as_str().ok_or_else(invalid)?;
        let package = source["pluginId"].as_str().ok_or_else(invalid)?;
        if source["providerId"] != provider
            || source["alias"] != alias
            || source["transport"] != transport
            || !keys.insert((marketplace, package))
        {
            return Err(invalid());
        }
        let declaration =
            super::connection_host::declared_dependency(provider, source, Some(alias))?;
        let has_cli =
            declaration["cliReadTools"].is_object() || declaration["cliActionTools"].is_object();
        if transport == "cli" && !has_cli {
            return Err(failure(
                "connection_dependency_denied",
                "CLI access is not declared",
            ));
        }
        if transport == "mcp" && has_cli && declaration["mcpRead"] != true {
            return Err(failure(
                "connection_dependency_denied",
                "MCP access is not declared",
            ));
        }
    }

    {
        let managed = ManagedPlugins::load(account).await?;
        let managed_mcp_ready =
            transport == "mcp" && super::connection_service::managed_mcp_available();
        let mut marketplaces: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
        for source in references {
            let Some(plugin) = managed.lookup(source) else {
                continue;
            };
            let row = match plugin {
                Ok(plugin) => {
                    let ready = match managed.resolve(&plugin) {
                        Ok(root) if transport == "mcp" => {
                            managed_mcp_ready
                                && super::connection_mcp_servers::has_runnable_server(&root).await
                        }
                        Ok(_) => true,
                        Err(_) => false,
                    };
                    plugin.inventory_row(source, ready)
                }
                Err(_) => inventory_row(source, "", false, None),
            };
            marketplaces
                .entry(source["marketplaceId"].as_str().unwrap())
                .or_default()
                .push(row);
        }
        if !marketplaces.is_empty() {
            return Ok(json!({ "marketplaces": marketplaces.into_iter()
                .map(|(name, plugins)| json!({"name":name, "plugins":plugins}))
                .collect::<Vec<_>>() }));
        }
    }
    if !client.binary_available().await {
        return Ok(json!({"marketplaces":[]}));
    }
    let mut installed = legacy.await?;
    if let Some(markets) = installed["marketplaces"].as_array_mut() {
        markets.retain_mut(|market| {
            let Some(name) = market["name"].as_str().map(str::to_owned) else {
                return true;
            };
            let Some(plugins) = market["plugins"].as_array_mut() else {
                return true;
            };
            plugins.retain(|plugin| {
                plugin["id"]
                    .as_str()
                    .is_some_and(|id| keys.contains(&(name.as_str(), id)))
            });
            !plugins.is_empty()
        });
    }
    Ok(installed)
}

pub(super) async fn legacy_inventory(
    client: &crate::agents::CodexAppServerClient,
) -> Result<Value, AppIpcError> {
    client
        .request("plugin/installed", serde_json::json!({"cwds":[]}))
        .await
        .map_err(|_| {
            failure(
                "dependency_unavailable",
                "Cannot read the legacy connection dependency inventory",
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

    #[test]
    fn action_only_cli_provider_resolves_cli_inventory_while_denying_mcp_and_cli_reads() {
        let _lock = crate::test_env::lock();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let manifest = json!({
                    "name": "@example/action-only",
                    "wework": {
                        "connections": {
                            "apiVersion": 1,
                            "dependencies": {
                                "mailer": {
                                    "kind": "codexPlugin",
                                    "source": {"marketplaceId": "wework", "pluginId": "mailer@wework"}
                                }
                            },
                            "providers": [{
                                "id": "sender",
                                "uses": ["mailer"],
                                "actions": [{"id": "send_email", "resourceKinds": ["inbox"]}],
                                "cliActionTools": {
                                    "mailer": {
                                        "connectorSlug": "mailer",
                                        "outputArgs": ["--json"],
                                        "actions": {
                                            "send_email": {
                                                "send": {"command": ["send"], "parameters": {"to": "--to"}}
                                            }
                                        }
                                    }
                                }
                            }]
                        }
                    }
                });
                crate::runtime_work::connection_host::clear_account_manifests();
                crate::runtime_work::connection_host::set_managed_manifests(vec![manifest]);
                crate::runtime_work::connection_host::configure(json!({
                    "url": "http://127.0.0.1:43210/wework/connections/v1/rpc",
                    "token": "a".repeat(64)
                }))
                .unwrap();

                let client = crate::agents::CodexAppServerClient::new("/bin/false");
                let cli_refs = json!([{
                    "providerId": "@example/action-only/sender",
                    "alias": "mailer",
                    "marketplaceId": "wework",
                    "pluginId": "mailer@wework",
                    "transport": "cli"
                }]);
                let cli_inv = scoped_inventory(&client, &cli_refs, None, async {
                    Ok(json!({"marketplaces": []}))
                })
                .await
                .unwrap();
                assert_eq!(cli_inv, json!({"marketplaces": []}));

                // MCP inventory must still be denied for an action-only CLI alias.
                let mcp_refs = json!([{
                    "providerId": "@example/action-only/sender",
                    "alias": "mailer",
                    "marketplaceId": "wework",
                    "pluginId": "mailer@wework",
                    "transport": "mcp"
                }]);
                let mcp_err = scoped_inventory(&client, &mcp_refs, None, async {
                    Ok(json!({"marketplaces": []}))
                })
                .await
                .unwrap_err();
                assert_eq!(mcp_err.code, "connection_dependency_denied");

                // CLI read operations must still be denied for an action-only alias (cliReadTools is null).
                let decl = crate::runtime_work::connection_host::declared_dependency(
                    "@example/action-only/sender",
                    &json!({"marketplaceId": "wework", "pluginId": "mailer@wework"}),
                    Some("mailer"),
                )
                .unwrap();
                assert_eq!(decl["mcpRead"], false);
                assert!(decl["cliReadTools"].is_null());
                assert!(decl["cliActionTools"].is_object());
                for op in ["callTool", "describe", "listAccounts"] {
                    let cli_err = crate::runtime_work::connection_cli::request(
                        json!({
                            "providerId": "@example/action-only/sender",
                            "dependencyAlias": "mailer",
                            "source": {"marketplaceId": "wework", "pluginId": "mailer@wework"},
                            "operation": op,
                            "tool": "list",
                            "arguments": {}
                        }),
                        decl["cliReadTools"].clone(),
                        None,
                    )
                    .await
                    .unwrap_err();
                    assert_eq!(cli_err.code, "connection_tool_denied");
                }
                crate::runtime_work::connection_host::clear_account_manifests();
            });
    }
}
