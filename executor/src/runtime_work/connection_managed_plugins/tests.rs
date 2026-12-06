use super::*;

const DIGEST: &str = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";

fn scope() -> Value {
    json!({"backendUrl":"https://backend.example","userId":100})
}

fn source(marketplace: &str) -> Value {
    json!({"marketplaceId":marketplace,"pluginId":format!("dingtalk@{marketplace}")})
}

fn fixture() -> ManagedPlugins {
    ManagedPlugins {
        manifest_path: PathBuf::from("capabilities/manifest-v2.json"),
        account: Some(scope()),
        manifest: Arc::new(json!({
            "plugin_sync_account_scope":scope(),
            "plugins":{"dingtalk@wework":{
                "managed":true, "enabled":true, "marketplace":"wework", "name":"dingtalk",
                "version":"3.2.1", "installed_plugin_id":17,"plugin_sync_generation":12,
                "checksum":format!("sha256:{DIGEST}")
            }},
            "plugin_sync":{"entries":{"dingtalk@wework":{"generation":12,"pending":false}}}
        })),
    }
}

#[test]
fn matched_dependency_never_falls_back_when_the_installation_is_disabled_or_foreign() {
    let mut registry = fixture();
    let source = source("wework");
    let ready = registry.lookup(&source).unwrap().unwrap();
    assert!(ready.match_version(&json!("3.2.1")).is_ok());
    assert!(ready.match_version(&json!("3.2.0")).is_err());
    assert!(registry
        .lookup(&json!({"marketplaceId":"other","pluginId":"dingtalk@other"}))
        .is_none());
    assert!(registry
        .lookup(&json!({"marketplaceId":"other","pluginId":"dingtalk@wework"}))
        .unwrap()
        .is_err());
    Arc::make_mut(&mut registry.manifest)["plugins"]["dingtalk@wework"]["enabled"] = json!(false);
    assert!(registry.lookup(&source).unwrap().is_err());
    Arc::make_mut(&mut registry.manifest)["plugins"]["dingtalk@wework"]["enabled"] = json!(true);
    registry.account = Some(json!({"backendUrl":"https://backend.example","userId":101}));
    assert!(registry.lookup(&source).unwrap().is_err());
    registry.account = None;
    assert!(registry.lookup(&source).unwrap().is_err());
}

#[test]
fn pending_removal_and_unbound_sync_generation_do_not_authorize_execution() {
    let mut registry = fixture();
    let source = source("wework");
    Arc::make_mut(&mut registry.manifest)["plugin_sync"]["removals"]["17"] =
        json!({"generation":13,"pending":true});
    assert!(registry.lookup(&source).unwrap().is_err());
    Arc::make_mut(&mut registry.manifest)["plugin_sync"]["removals"]["17"]["pending"] =
        json!(false);
    assert!(registry.lookup(&source).unwrap().is_err());
    Arc::make_mut(&mut registry.manifest)["plugin_sync"]["removals"] = json!({});
    Arc::make_mut(&mut registry.manifest)["plugin_sync"]["entries"]["dingtalk@wework"] =
        json!({"generation":13,"pending":true});
    assert!(registry.lookup(&source).unwrap().is_err());
    Arc::make_mut(&mut registry.manifest)["plugin_sync"]["entries"] = json!({});
    Arc::make_mut(&mut registry.manifest)["plugins"]["dingtalk@wework"]["plugin_sync_generation"] =
        Value::Null;
    assert!(registry.lookup(&source).unwrap().is_err());
}

#[test]
fn reply_rejects_ambiguous_managed_sources_before_resolving_any_package() {
    let mut registry = fixture();
    let mut other = registry.manifest["plugins"]["dingtalk@wework"].clone();
    other["marketplace"] = json!("wegent");
    other["installed_plugin_id"] = json!(18);
    Arc::make_mut(&mut registry.manifest)["plugins"]["dingtalk@wegent"] = other;
    let err = registry.dingtalk_reply_root().unwrap_err();
    assert!(err.message.contains("Multiple managed installations"));
}

#[test]
fn managed_package_requires_exact_manifest_and_rejects_path_escape() {
    let dir = tempfile::tempdir().unwrap();
    let capabilities = dir.path().join("capabilities");
    let shared = dir.path().join("shared/plugins");
    let root = shared.join(DIGEST);
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    let manifest = root.join(".codex-plugin/plugin.json");
    fs::write(
        &manifest,
        json!({"name":"dingtalk","version":"3.2.1"}).to_string(),
    )
    .unwrap();
    let mut registry = fixture();
    let source = source("wework");
    let plugin = registry.lookup(&source).unwrap().unwrap();
    assert_eq!(
        resolve_package(&capabilities, &shared, &plugin).unwrap(),
        root.canonicalize().unwrap()
    );
    fs::write(
        &manifest,
        json!({"name":"different","version":"3.2.1"}).to_string(),
    )
    .unwrap();
    assert!(resolve_package(&capabilities, &shared, &plugin).is_err());
    Arc::make_mut(&mut registry.manifest)["plugins"]["dingtalk@wework"]["store_path"] =
        json!(shared.join("other"));
    let plugin = registry.lookup(&source).unwrap().unwrap();
    assert!(resolve_package(&capabilities, &shared, &plugin).is_err());
}

#[cfg(unix)]
#[test]
fn managed_manifest_cannot_resolve_to_a_symbolic_link() {
    let dir = tempfile::tempdir().unwrap();
    let shared = dir.path().join("shared/plugins");
    let root = shared.join(DIGEST);
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    let external = dir.path().join("outside.json");
    fs::write(
        &external,
        json!({"name":"dingtalk","version":"3.2.1"}).to_string(),
    )
    .unwrap();
    std::os::unix::fs::symlink(external, root.join(".codex-plugin/plugin.json")).unwrap();
    let registry = fixture();
    let source = source("wework");
    let plugin = registry.lookup(&source).unwrap().unwrap();
    assert!(resolve_package(&dir.path().join("capabilities"), &shared, &plugin).is_err());
}
