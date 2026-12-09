// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn shared_fixture() -> (tempfile::TempDir, CapabilitySyncHandler<Provider>) {
    let root = tempfile::tempdir().unwrap();
    let mut store = GlobalCapabilityStore::new(
        root.path().join("capabilities/manifest-v2.json"),
        root.path().join("claude/skills"),
    )
    .with_plugins_dir(root.path().join("claude/plugins"))
    .with_codex_skills_dir(root.path().join("codex/skills"))
    .with_codex_plugins_dir(root.path().join("codex/plugins"))
    .with_workbench_root(root.path().join("workbench"));
    store.codex_only_plugins = false;
    let handler = CapabilitySyncHandler::with_package_provider(
        "test",
        store,
        Provider::default(),
        std::sync::Arc::new(crate::NoRunningSessions),
    );
    (root, handler)
}

fn recovery_request(generation: u64, ordered: bool, marketplace: &str) -> Value {
    let mut desired = plugin("alpha", 1);
    desired["marketplace"] = json!(marketplace);
    if ordered {
        complete(generation, vec![desired])
    } else {
        json!({"scope":"plugins", "plugins":[desired]})
    }
}

fn marketplace_sources(store: &GlobalCapabilityStore, spec: &PluginSyncSpec) -> Vec<PathBuf> {
    store
        .plugin_runtime_targets(spec)
        .into_iter()
        .map(|(_, field)| {
            let claude = field == "claude_link";
            let market = if claude {
                store.claude_marketplace_dir(&spec.marketplace)
            } else {
                store.codex_marketplace_dir(&spec.marketplace)
            };
            market
                .join("plugins")
                .join(store.marketplace_plugin_name(spec, claude))
        })
        .collect()
}

fn copy_marketplace_sources(store: &GlobalCapabilityStore, spec: &PluginSyncSpec) -> Vec<PathBuf> {
    let sources = marketplace_sources(store, spec);
    for ((runtime, _), source) in store.plugin_runtime_targets(spec).into_iter().zip(&sources) {
        remove_existing_path(source).unwrap();
        copy_dir_recursive(&runtime, source).unwrap();
        assert!(!source.is_symlink());
    }
    sources
}

struct ArchiveProvider(Vec<u8>);

#[tokio::test]
async fn connection_bundle_activation_requires_confirmed_content_and_device_account() {
    use crate::local::plugin_import::PluginAccountScope;
    let (root, fixture) = shared_fixture();
    let backend = "https://plugins.example";
    fixture.bind_account_scope(backend, 7).unwrap();
    let ordinary = fixture
        .apply_sync(recovery_request(1, true, "wework"))
        .await
        .unwrap();
    assert_eq!(ordinary["success"], true, "{ordinary}");
    let config_path = root.path().join("codex/config.toml");
    let key = "alpha@wework";
    let registered = || fs::read_to_string(&config_path).unwrap().contains(key);
    assert!(registered());
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    zip.start_file("package.json", zip::write::FileOptions::default())
        .unwrap();
    zip.write_all(
        br#"{"name":"alpha","version":"1.0.0","wework":{"connections":{"apiVersion":1}}}"#,
    )
    .unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    let checksum = sha256_digest(&bytes);
    let handler = CapabilitySyncHandler::with_package_provider(
        "test",
        fixture.store,
        ArchiveProvider(bytes),
        std::sync::Arc::new(crate::NoRunningSessions),
    );
    handler.bind_account_scope(backend, 7).unwrap();
    let account = PluginAccountScope::new(backend, 7).unwrap();
    let other = PluginAccountScope::new(backend, 8).unwrap();
    let mut target = plugin("alpha", 1);
    target["version"] = json!("1.0.0");
    target["checksum"] = json!(&checksum);
    target["connection_bundle"] = json!(true);
    assert!(handler
        .apply_sync(complete(2, vec![target.clone()]))
        .await
        .is_err());
    assert!(registered());
    target["confirmed_release"] = json!({"version":"1.0.0", "sha256":&checksum[7..]});
    let result = handler
        .apply_sync(complete(3, vec![target.clone()]))
        .await
        .unwrap();
    assert_eq!(result["success"], true, "{result}");
    assert!(!registered());
    assert_eq!(
        handler
            .store
            .account_connection_packages(&other, None)
            .unwrap()["items"],
        json!([])
    );
    let activated = handler
        .store
        .account_connection_packages(&account, Some((key, &checksum)))
        .unwrap();
    let path = Path::new(activated["root"].as_str().unwrap()).join("package.json");
    assert!(path.is_file());
    for (owner, digest, expected) in [
        (&account, checksum.as_str(), true),
        (&other, checksum.as_str(), false),
        (&account, "sha256:unapproved", false),
    ] {
        let authorization = handler
            .store
            .authorize_account_connection_package(owner, key, digest)
            .unwrap();
        assert_eq!(authorization, json!({"authorized": expected}));
    }

    target["version"] = json!("2.0.0");
    target["confirmed_release"]["version"] = json!("2.0.0");
    let result = handler.apply_sync(complete(4, vec![target])).await.unwrap();
    assert_eq!(result["success"], false, "{result}");
    fs::write(&path, "{}").unwrap();
    assert!(handler
        .store
        .account_connection_packages(&account, Some((key, &checksum)))
        .is_err());
    assert_eq!(
        handler.apply_sync(complete(5, vec![])).await.unwrap()["success"],
        true
    );
    assert_eq!(
        handler
            .store
            .authorize_account_connection_package(&account, key, &checksum)
            .unwrap(),
        json!({"authorized": false})
    );
    assert_eq!(
        handler
            .store
            .account_connection_packages(&account, None)
            .unwrap()["items"],
        json!([])
    );
}

impl CapabilityPackageProvider for ArchiveProvider {
    fn stage_skill<'a>(
        &'a self,
        _: &'a SkillSyncSpec,
        _: &'a Path,
    ) -> Pin<Box<dyn Future<Output = Result<(), CapabilitySyncError>> + Send + 'a>> {
        Box::pin(async { Err(invalid("Unexpected standalone skill")) })
    }

    fn download_plugin<'a>(
        &'a self,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, CapabilitySyncError>> + Send + 'a>> {
        Box::pin(async { Ok(self.0.clone()) })
    }
}

fn package_writer(store: &GlobalCapabilityStore, hash: &str) -> crate::file_lease::FileLease {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(
            store
                .shared_root()
                .unwrap()
                .join("shared/locks")
                .join(format!("plugins-{}.use.lock", &hash[7..])),
        )
        .unwrap();
    fs2::FileExt::try_lock_exclusive(&file).unwrap();
    crate::file_lease::FileLease(file)
}

#[tokio::test]
async fn a_busy_previous_package_is_retryable_for_updates_and_reinstalls() {
    for ordered in [false, true] {
        for installed_id in [1, 2] {
            assert_busy_previous_package(ordered, installed_id).await;
        }
    }
}

async fn assert_busy_previous_package(ordered: bool, installed_id: i64) {
    let (_root, handler) = shared_fixture();
    let request = recovery_request(1, ordered, "wework");
    let spec = PluginSyncSpec::from_value(&request["plugins"][0]).unwrap();
    assert_eq!(handler.apply_sync(request).await.unwrap()["success"], true);
    copy_marketplace_sources(&handler.store, &spec);
    let before = handler.store.manifest.load().unwrap();
    let writer = package_writer(&handler.store, spec.checksum.as_deref().unwrap());
    // Keep the requested archive readable while its previous ownership witness is busy.
    let mut bytes = package("alpha");
    bytes.push(0);
    let mut update = recovery_request(2, ordered, "wework");
    update["plugins"][0]["checksum"] = json!(sha256_digest(&bytes));
    update["plugins"][0]["installed_plugin_id"] = json!(installed_id);
    let next = CapabilitySyncHandler::with_package_provider(
        "test",
        handler.store.clone(),
        ArchiveProvider(bytes),
        std::sync::Arc::new(crate::NoRunningSessions),
    );
    let result = next.apply_sync(update.clone()).await.unwrap();
    assert_eq!(result["success"], false, "{result}");
    assert_eq!(
        result["plugins"][0]["error_code"], "PLUGIN_PACKAGE_BUSY",
        "{result}"
    );
    assert_eq!(result["plugins"][0]["retryable"], true);
    assert_eq!(
        handler.store.manifest.load().unwrap()["plugins"],
        before["plugins"]
    );
    drop(writer);
    assert_eq!(next.apply_sync(update).await.unwrap()["success"], true);
}

#[tokio::test]
async fn startup_does_not_persist_a_transient_package_lease_as_runtime_damage() {
    let (_root, handler) = shared_fixture();
    let request = recovery_request(1, true, "wework");
    let spec = PluginSyncSpec::from_value(&request["plugins"][0]).unwrap();
    assert_eq!(handler.apply_sync(request).await.unwrap()["success"], true);
    let before = handler.store.manifest.load().unwrap();
    remove_existing_path(&handler.store.plugin_codex_link(&spec)).unwrap();
    let writer = package_writer(&handler.store, spec.checksum.as_deref().unwrap());
    let report = handler.store.reconcile_managed_plugin_runtimes().unwrap();
    assert!(report.failed.contains_key(&spec.key));
    assert_eq!(
        handler.store.manifest.load().unwrap()["plugins"],
        before["plugins"]
    );
    drop(writer);
    let report = handler.store.reconcile_managed_plugin_runtimes().unwrap();
    assert!(report.failed.is_empty(), "{report:?}");
    assert_eq!(
        fs::read(handler.store.plugin_codex_link(&spec).join("payload.txt")).unwrap(),
        b"valid plugin contents"
    );
}

#[tokio::test]
async fn recovery_covers_both_protocols_runtime_modes_and_marketplace_entry_forms() {
    for ordered in [false, true] {
        for codex_only in [false, true] {
            for copied in [false, true] {
                for corrupt in [false, true] {
                    for marketplace in ["wegent", "wework", PERSONAL_SHARED_PLUGIN_MARKETPLACE] {
                        assert_recovery_case(ordered, codex_only, copied, corrupt, marketplace)
                            .await;
                    }
                }
            }
        }
    }
}

async fn assert_recovery_case(
    ordered: bool,
    codex_only: bool,
    copied: bool,
    corrupt: bool,
    marketplace: &str,
) {
    let (_root, mut handler) = shared_fixture();
    handler.store.codex_only_plugins = codex_only;
    let request = recovery_request(1, ordered, marketplace);
    let spec = PluginSyncSpec::from_value(&request["plugins"][0]).unwrap();
    assert_eq!(handler.apply_sync(request).await.unwrap()["success"], true);
    let before = handler.store.manifest.load().unwrap();
    let entry = &before["plugins"][&spec.key];
    let package = PathBuf::from(entry["store_path"].as_str().unwrap());
    if copied {
        copy_marketplace_sources(&handler.store, &spec);
    }
    if corrupt {
        fs::write(package.join("payload.txt"), "corrupt cache").unwrap();
    }
    let result = handler
        .apply_sync(recovery_request(2, ordered, marketplace))
        .await
        .unwrap();
    assert_eq!(
        result["success"], true,
        "marketplace={marketplace} ordered={ordered} codex_only={codex_only} copied={copied} corrupt={corrupt}: {result}"
    );
    let after = handler.store.manifest.load().unwrap();
    for field in ["version", "checksum", "store_path", "runtime"] {
        assert_eq!(after["plugins"][&spec.key][field], entry[field]);
    }
    for source in marketplace_sources(&handler.store, &spec)
        .into_iter()
        .chain([package])
    {
        assert_eq!(
            fs::read(source.join("payload.txt")).unwrap(),
            b"valid plugin contents"
        );
    }
    assert_eq!(
        handler.package_provider.calls.load(Ordering::SeqCst),
        if corrupt { 2 } else { 1 }
    );
}

#[tokio::test]
async fn recovery_preserves_an_unrelated_directory_copy_and_the_current_runtime() {
    for ordered in [false, true] {
        let (_root, handler) = shared_fixture();
        let request = recovery_request(1, ordered, "wework");
        let spec = PluginSyncSpec::from_value(&request["plugins"][0]).unwrap();
        assert_eq!(handler.apply_sync(request).await.unwrap()["success"], true);
        let before = handler.store.manifest.load().unwrap();
        let package = PathBuf::from(before["plugins"][&spec.key]["store_path"].as_str().unwrap());
        let sources = copy_marketplace_sources(&handler.store, &spec);
        fs::write(
            sources[0].join("payload.txt"),
            "unrelated personal contents",
        )
        .unwrap();
        fs::write(package.join("payload.txt"), "corrupt cache").unwrap();
        let result = handler
            .apply_sync(recovery_request(2, ordered, "wework"))
            .await
            .unwrap();
        assert_eq!(result["success"], false, "{result}");
        assert_eq!(
            result["plugins"][0]["error_code"],
            "PLUGIN_RUNTIME_METADATA_FAILED"
        );
        assert_eq!(
            fs::read(sources[0].join("payload.txt")).unwrap(),
            b"unrelated personal contents"
        );
        assert_eq!(
            handler.store.manifest.load().unwrap()["plugins"],
            before["plugins"]
        );
        for (runtime, _) in handler.store.plugin_runtime_targets(&spec) {
            assert_eq!(
                fs::read(runtime.join("payload.txt")).unwrap(),
                b"valid plugin contents"
            );
        }
    }
}

#[tokio::test]
async fn verified_reinstall_repairs_shared_package_without_upgrading_or_touching_other_plugins() {
    let (root, handler) = shared_fixture();
    assert_eq!(
        handler
            .apply_sync(complete(1, vec![plugin("alpha", 1), plugin("beta", 2)]))
            .await
            .unwrap()["success"],
        true
    );
    let before = handler.store.manifest.load().unwrap();
    let alpha = &before["plugins"]["alpha@wework"];
    let package = PathBuf::from(alpha["store_path"].as_str().unwrap());
    let runtime = PathBuf::from(alpha["runtime"]["codex_link"].as_str().unwrap());
    fs::write(
        package.join("unexpected-local-file.txt"),
        "retained diagnosis evidence",
    )
    .unwrap();
    let result = handler
        .apply_sync(delta(2, vec![plugin("alpha", 1)], vec![]))
        .await
        .unwrap();
    assert_eq!(result["plugins"][0]["status"], "synced");
    assert_eq!(result["plugins"][0]["version"], "1.0.0");
    assert_eq!(
        result["plugins"][0]["checksum"],
        sha256_digest(&super::package("alpha"))
    );
    let after = handler.store.manifest.load().unwrap();
    assert_eq!(
        after["plugins"]["beta@wework"],
        before["plugins"]["beta@wework"]
    );
    assert_eq!(
        after["plugins"]["alpha@wework"]["store_path"],
        alpha["store_path"]
    );
    assert_eq!(
        after["plugins"]["alpha@wework"]["checksum"],
        alpha["checksum"]
    );
    assert!(!package.join("unexpected-local-file.txt").exists());
    assert_eq!(
        fs::read(runtime.join("payload.txt")).unwrap(),
        b"valid plugin contents"
    );
    let history = root
        .path()
        .join("workbench/shared/recovery/plugins")
        .join(package.file_name().unwrap());
    let backups = fs::read_dir(history)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(backups.len(), 1);
    assert_eq!(
        fs::read_to_string(backups[0].path().join("package/unexpected-local-file.txt")).unwrap(),
        "retained diagnosis evidence"
    );
    assert_eq!(handler.package_provider.calls.load(Ordering::SeqCst), 3);
    assert_eq!(
        handler
            .apply_sync(delta(3, vec![plugin("alpha", 1)], vec![]))
            .await
            .unwrap()["plugins"][0]["status"],
        "synced"
    );
    assert_eq!(handler.package_provider.calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn failed_download_preserves_corrupt_package_and_usable_runtime() {
    let (_root, handler) = shared_fixture();
    handler
        .apply_sync(delta(1, vec![plugin("alpha", 1)], vec![]))
        .await
        .unwrap();
    let before = handler.store.manifest.load().unwrap();
    let alpha = &before["plugins"]["alpha@wework"];
    let source = PathBuf::from(alpha["store_path"].as_str().unwrap());
    let runtime = PathBuf::from(alpha["runtime"]["codex_link"].as_str().unwrap());
    fs::write(source.join("payload.txt"), "damaged cache").unwrap();
    handler.package_provider.fail.store(true, Ordering::SeqCst);
    let result = handler
        .apply_sync(delta(2, vec![plugin("alpha", 1)], vec![]))
        .await
        .unwrap();
    assert_eq!(result["plugins"][0]["status"], "failed");
    assert_eq!(result["plugins"][0]["error_code"], "PLUGIN_DOWNLOAD_FAILED");
    assert_eq!(
        fs::read(source.join("payload.txt")).unwrap(),
        b"damaged cache"
    );
    assert_eq!(
        fs::read(runtime.join("payload.txt")).unwrap(),
        b"valid plugin contents"
    );
    assert_eq!(
        handler.store.manifest.load().unwrap()["plugins"],
        before["plugins"]
    );
}
