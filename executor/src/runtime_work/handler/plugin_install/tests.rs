use super::super::tests::ScalarEnv;
use super::*;

#[test]
fn local_plugin_demand_mutations_wait_for_native_config_transactions() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("codex");
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", home.to_str().unwrap());
    let _workbench = ScalarEnv::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let capabilities = root.path().join("capabilities");
    let _capabilities = ScalarEnv::set("WEGENT_CAPABILITIES_HOME", capabilities.to_str().unwrap());
    let marketplace = root.path().join("wework-personal");
    let manifest = marketplace.join(".agents/plugins/marketplace.json");
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::write(&manifest, r#"{"name":"wework-personal","plugins":[{"name":"example","source":{"source":"local","path":"./plugins/example"}}]}"#).unwrap();
    let source = marketplace.join("plugins/example");
    write_plugin_fixture(&source, "Python package");
    #[cfg(unix)]
    write_configuration_fixture(&source);
    fs::write(source.join("script.py"), "print('unused')").unwrap();
    let payload = json!({"marketplacePath":manifest,"pluginName":"example"});
    let target = resolve_local_plugin_install_target(&payload, false).unwrap();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let handler = RuntimeWorkRpcHandler::new("local-plugin-config-gate", "/bin/false");
            let transaction = handler
                .bundled_plugin_marketplace_reconciliation
                .lock()
                .await;
            let installing = handler.install_local_plugin(payload.clone());
            tokio::pin!(installing);
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut installing)
                    .await
                    .is_err()
            );
            assert!(
                !target.cache_root.exists(),
                "Install entered an active native config transaction"
            );
            fs::create_dir_all(&home).unwrap();
            let config_path = home.join("config.toml");
            fs::write(
                &config_path,
                "[marketplaces.wework-personal]\nsource = 'native-source'\n",
            )
            .unwrap();
            drop(transaction);
            assert_eq!(installing.await.unwrap()["localCommitted"], true);
            assert!(plugin_config_enabled(&home, &target.plugin_key).unwrap());
            assert!(fs::read_to_string(&config_path)
                .unwrap()
                .contains("native-source"));
            assert!(crate::python_runtime::prewarm::has_demand().await.unwrap());

            #[cfg(unix)]
            let configuration_pid = {
                let pid_path = root.path().join("configuration.pid");
                let previous = open_configuration_fixture(&target.cache_root, &pid_path).await;
                fs::write(
                    target.source_root.join("skills/example/SKILL.md"),
                    "updated",
                )
                .unwrap();
                let cache_parent = target.cache_root.parent().unwrap();
                let permissions = fs::metadata(cache_parent).unwrap().permissions();
                let mut readonly = permissions.clone();
                readonly.set_readonly(true);
                fs::set_permissions(cache_parent, readonly).unwrap();
                let reinstall = handler.install_local_plugin(payload.clone()).await;
                let synchronization = handler.sync_bundled_plugin_target(target.clone()).await;
                fs::set_permissions(cache_parent, permissions).unwrap();
                assert_eq!(reinstall.unwrap_err().code, "local_plugin_install_failed");
                assert_eq!(
                    synchronization.unwrap_err().code,
                    "bundled_plugin_update_failed"
                );
                assert_eq!(
                    unsafe { libc::kill(previous, 0) },
                    0,
                    "A staging failure must preserve the open configuration draft"
                );
                assert_eq!(
                    fs::read_to_string(target.cache_root.join("skills/example/SKILL.md")).unwrap(),
                    "Python package"
                );
                assert!(fs::read_dir(cache_parent).unwrap().all(|entry| !entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".wework-")));
                handler.install_local_plugin(payload.clone()).await.unwrap();
                assert_configuration_reaped(previous);
                open_configuration_fixture(&target.cache_root, &pid_path).await
            };

            let transaction = handler
                .bundled_plugin_marketplace_reconciliation
                .lock()
                .await;
            let uninstalling = handler.uninstall_local_plugin(payload);
            tokio::pin!(uninstalling);
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut uninstalling)
                    .await
                    .is_err()
            );
            assert!(
                plugin_config_enabled(&home, &target.plugin_key).unwrap(),
                "Uninstall entered an active native config transaction"
            );
            let native_edit = fs::read_to_string(&config_path)
                .unwrap()
                .replace("native-source", "updated-native-source");
            fs::write(&config_path, native_edit).unwrap();
            drop(transaction);
            assert_eq!(uninstalling.await.unwrap()["localCommitted"], true);
            assert!(!plugin_config_enabled(&home, &target.plugin_key).unwrap());
            assert!(fs::read_to_string(&config_path)
                .unwrap()
                .contains("updated-native-source"));
            assert!(!crate::python_runtime::prewarm::has_demand().await.unwrap());
            #[cfg(unix)]
            assert_configuration_reaped(configuration_pid);
        });
}

#[tokio::test]
async fn bundled_sync_waits_for_native_marketplace_configuration_transaction() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let codex_home = root.path().join("codex");
    write_plugin_fixture(&source, "new");
    fs::create_dir_all(&codex_home).unwrap();
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: codex_home.join("plugins/cache/wework-personal/example/1.0.0"),
        codex_home: codex_home.clone(),
    };
    let mut handler = RuntimeWorkRpcHandler::new("plugin-config-gate", "/bin/false");
    handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
    let transaction = handler
        .bundled_plugin_marketplace_reconciliation
        .lock()
        .await;
    let syncing = handler.sync_bundled_plugin_target(target.clone());
    tokio::pin!(syncing);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), &mut syncing)
            .await
            .is_err()
    );
    assert!(
        !target.cache_root.exists(),
        "A full rewrite entered an active native config transaction"
    );
    fs::write(
        codex_home.join("config.toml"),
        "[marketplaces.wework-personal]\nsource_type = \"local\"\nsource = \"synthetic-source\"\n",
    )
    .unwrap();
    drop(transaction);
    assert_eq!(
        syncing.await.unwrap(),
        json!({"status":"ready", "updated":true})
    );
    let config = fs::read_to_string(codex_home.join("config.toml")).unwrap();
    assert!(
        config.contains("synthetic-source"),
        "The full rewrite discarded the completed native edit"
    );
    #[cfg(unix)]
    {
        write_configuration_fixture(&target.source_root);
        assert!(!bundled_plugin_cache_is_current_async(&target)
            .await
            .unwrap());
        let transaction = handler
            .bundled_plugin_marketplace_reconciliation
            .lock()
            .await;
        let syncing = handler.sync_changed_bundled_plugin_target(target.clone());
        tokio::pin!(syncing);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut syncing)
                .await
                .is_err()
        );
        assert_eq!(sync_bundled_plugin_files(&target).unwrap(), (true, true));
        let pid =
            open_configuration_fixture(&target.cache_root, &root.path().join("configuration.pid"))
                .await;
        handler
            .turn_scheduler
            .lock()
            .unwrap()
            .active_task_ids
            .insert("busy".into(), RuntimeTaskKind::Personal.into());
        drop(transaction);
        assert_eq!(
            syncing.await.unwrap(),
            json!({"status":"ready", "updated":false})
        );
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            0,
            "A queued no-op sync must preserve the settings draft"
        );
        super::super::super::local_connector_auth::cancel_plugin_configuration_sessions(
            &target.cache_root,
        )
        .await;
        assert_configuration_reaped(pid);
    }
}

#[tokio::test]
async fn background_terminals_defer_plugin_mutation_until_native_exit() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let codex_home = root.path().join("codex");
    write_plugin_fixture(&source, "new");
    #[cfg(unix)]
    write_configuration_fixture(&source);
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: codex_home.join("plugins/cache/wework-personal/example/1.0.0"),
        codex_home,
    };
    install_local_plugin_files(&target).unwrap();
    #[cfg(unix)]
    let configuration_pid =
        open_configuration_fixture(&target.cache_root, &root.path().join("configuration.pid"))
            .await;
    let mut handler = RuntimeWorkRpcHandler::new("background-plugin-test", "/bin/false");
    handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
    let mut link = RuntimeTaskLink::new_pending("task-1".into(), "/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    handler.persist_completed_codex_turn_from_notification("task-1", &json!({
        "method": "turn/completed", "params": {"threadId": "thread-1", "turn": {
            "id": "turn-1", "status": "completed", "items": [{"id": "command-1", "type": "commandExecution", "command": "node server.js", "status": "inProgress", "processId": "42"}]
        }}
    }));
    assert_eq!(handler.background_terminal_count(), 1);
    assert_eq!(
        handler
            .sync_bundled_plugin_target(target.clone())
            .await
            .unwrap(),
        json!({"status": "ready", "updated": false})
    );
    #[cfg(unix)]
    assert_eq!(unsafe { libc::kill(configuration_pid, 0) }, 0);
    fs::write(target.cache_root.join("skills/example/SKILL.md"), "old").unwrap();
    assert_eq!(
        handler
            .sync_bundled_plugin_target(target.clone())
            .await
            .unwrap(),
        json!({"status": "deferred", "updated": false})
    );
    #[cfg(unix)]
    assert_eq!(unsafe { libc::kill(configuration_pid, 0) }, 0);
    assert_eq!(
        fs::read_to_string(target.cache_root.join("skills/example/SKILL.md")).unwrap(),
        "old"
    );
    handler.record_background_terminal_notification("task-1", &json!({
        "method": "item/completed", "params": {"threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "command-1", "type": "commandExecution", "command": "node server.js", "status": "completed", "exitCode": 0
        }}
    }));
    assert_eq!(handler.background_terminal_count(), 0);
    assert_eq!(
        handler
            .sync_bundled_plugin_target(target.clone())
            .await
            .unwrap(),
        json!({"status": "ready", "updated": true})
    );
    #[cfg(unix)]
    assert_configuration_reaped(configuration_pid);
    assert_eq!(
        fs::read_to_string(target.cache_root.join("skills/example/SKILL.md")).unwrap(),
        "new"
    );
}

fn write_plugin_fixture(root: &Path, content: &str) {
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::create_dir_all(root.join("skills/example")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        r#"{"name":"example","version":"1.0.0"}"#,
    )
    .unwrap();
    fs::write(root.join("skills/example/SKILL.md"), content).unwrap();
}

#[cfg(unix)]
fn write_configuration_fixture(root: &Path) {
    fs::write(
        root.join("settings.sh"),
        "printf '%s' \"$$\" > \"$1\"\nprintf '{\"status\":\"opened\"}\\n'\nwhile IFS= read -r request; do\n  [ \"$request\" = open ] || exit 1\n  printf '{\"status\":\"opened\"}\\n'\ndone\n",
    )
    .unwrap();
}

#[cfg(unix)]
async fn open_configuration_fixture(root: &Path, pid: &Path) -> i32 {
    assert_eq!(
        super::super::super::local_connector_auth::open_interactive_configuration(
            root,
            &["settings.sh".to_owned(), pid.to_str().unwrap().to_owned()],
            5,
        )
        .await
        .unwrap(),
        json!({"status":"opened"})
    );
    fs::read_to_string(pid).unwrap().parse().unwrap()
}

#[cfg(unix)]
fn assert_configuration_reaped(pid: i32) {
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Keep the test Executor and Codex homes isolated through plugin sync.
async fn bundled_plugin_batch_keeps_busy_protection_and_installs_every_valid_default() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("codex");
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", home.to_str().unwrap());
    let market_root = root.path().join("wework-personal");
    let marketplace_path = market_root.join(".agents/plugins/marketplace.json");
    fs::create_dir_all(marketplace_path.parent().unwrap()).unwrap();
    let plugins = ["first", "second", "optional"].map(|name| {
        let source = market_root.join("plugins").join(name);
        write_plugin_fixture(&source, name);
        fs::write(source.join(".codex-plugin/plugin.json"), json!({"name":name,"version":"1.0.0"}).to_string()).unwrap();
        json!({
            "name": name,
            "policy": { "installation": if name == "optional" { "AVAILABLE" } else { "INSTALLED_BY_DEFAULT" } },
            "source": {"source":"local","path": format!("./plugins/{name}")}
        })
    });
    fs::write(
        &marketplace_path,
        json!({"name":"wework-personal","plugins":plugins}).to_string(),
    )
    .unwrap();
    let handler = RuntimeWorkRpcHandler::new("bundled-plugin-batch-test", "/bin/false");
    let request =
        json!({"marketplacePath":marketplace_path,"pluginNames":["first","second","optional"]});
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("busy".into(), RuntimeTaskKind::Personal.into());
    let busy = handler.sync_bundled_plugin(request.clone()).await.unwrap();
    assert_eq!(
        busy.as_array()
            .unwrap()
            .iter()
            .filter(|row| row["status"] == "deferred")
            .count(),
        2
    );
    assert!(!home.join("config.toml").exists());
    assert!(!home.join("plugins/cache/.wework-bundled-staging").exists());
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .remove("busy");
    let applied = handler.sync_bundled_plugin(request).await.unwrap();
    assert_eq!(
        applied
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["updated"] == true)
            .count(),
        2
    );
    for name in ["first", "second"] {
        assert!(plugin_config_enabled(&home, &format!("{name}@wework-personal")).unwrap());
    }
    assert!(!plugin_config_enabled(&home, "optional@wework-personal").unwrap());
}

#[tokio::test]
async fn bundled_staging_leaves_turn_admission_and_codex_state_available() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let home = root.path().join("codex");
    let marketplace = home.join("plugins/cache/wework-personal");
    write_plugin_fixture(&source, "new");
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: marketplace.join("example/1.0.0"),
        codex_home: home,
    };
    let publication =
        crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(&marketplace)
            .unwrap();
    let handler = RuntimeWorkRpcHandler::new("bundled-plugin-staging-test", "/bin/false");
    let syncing = handler.sync_changed_bundled_plugin_target(target.clone());
    tokio::pin!(syncing);
    tokio::select! {
        biased;
        result = &mut syncing => panic!("Staging passed a held marketplace lock: {result:?}"),
        () = async {
            tokio::time::timeout(Duration::from_secs(5), async {
                while handler.bundled_plugin_marketplace_reconciliation.try_lock().is_ok() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("Bundled synchronization never started");
        } => {}
    }
    assert!(handler.turn_queue_operation.try_lock().is_ok());
    tokio::time::timeout(
        Duration::from_secs(2),
        handler.codex_app_server.restart_if_idle(),
    )
    .await
    .expect("Staging blocked Codex state access")
    .unwrap();
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("busy".into(), RuntimeTaskKind::Personal.into());
    drop(publication);
    assert_eq!(
        syncing.await.unwrap(),
        json!({"status":"deferred","updated":false})
    );
    assert!(!target.cache_root.exists());
}

#[tokio::test]
async fn busy_runtime_allows_current_plugins_but_defers_changed_or_missing_plugins() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let codex_home = root.path().join("codex");
    write_plugin_fixture(&source, "new");
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: codex_home.join("plugins/cache/wework-personal/example/1.0.0"),
        codex_home: codex_home.clone(),
    };
    install_local_plugin_files(&target).unwrap();
    set_plugin_config_enabled(&codex_home, &target.plugin_key, false).unwrap();
    let config = fs::read_to_string(codex_home.join("config.toml")).unwrap();
    let handler = RuntimeWorkRpcHandler::new("bundled-plugin-busy-test", "/bin/false");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .active_task_ids
        .insert("busy".into(), RuntimeTaskKind::Personal.into());

    assert_eq!(
        handler
            .sync_bundled_plugin_target(target.clone())
            .await
            .unwrap(),
        json!({"status": "ready", "updated": false})
    );
    fs::write(target.cache_root.join("skills/example/SKILL.md"), "old").unwrap();
    let _configuration = handler
        .bundled_plugin_marketplace_reconciliation
        .lock()
        .await;
    assert_eq!(
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            handler.sync_bundled_plugin_target(target.clone()),
        )
        .await
        .expect("An active turn should defer a stale cache without waiting to write")
        .unwrap(),
        json!({"status": "deferred", "updated": false})
    );
    assert_eq!(
        fs::read_to_string(target.cache_root.join("skills/example/SKILL.md")).unwrap(),
        "old"
    );
    fs::remove_dir_all(&target.cache_root).unwrap();
    assert_eq!(
        handler
            .sync_bundled_plugin_target(target.clone())
            .await
            .unwrap(),
        json!({"status": "deferred", "updated": false})
    );
    assert!(!target.cache_root.exists());
    assert_eq!(
        fs::read_to_string(codex_home.join("config.toml")).unwrap(),
        config
    );
}

#[test]
fn config_commit_requires_enabled_personal_plugin_entry() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("config.toml"),
        "[plugins.\"example@wework-personal\"]\nenabled = true\n",
    )
    .unwrap();

    assert!(plugin_config_enabled(temp.path(), "example@wework-personal").unwrap());
    assert!(!plugin_config_enabled(temp.path(), "other@wework-personal").unwrap());
}

#[test]
fn installs_and_uninstalls_personal_plugin_without_app_server() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    let cache = temp
        .path()
        .join("codex/plugins/cache/wework-personal/example/1.0.0");
    let codex_home = temp.path().join("codex");
    write_plugin_fixture(&source, "source");
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: cache.clone(),
        codex_home: codex_home.clone(),
    };

    install_local_plugin_files(&target).unwrap();
    assert!(plugin_config_enabled(&codex_home, &target.plugin_key).unwrap());
    assert!(crate::local::plugin_cache::cache_matches_source(
        &target.source_root,
        &target.cache_root
    )
    .unwrap());

    let uninstall_target = LocalPluginUninstallTarget {
        plugin_key: target.plugin_key.clone(),
        cache_root: cache.parent().unwrap().to_path_buf(),
        codex_home: codex_home.clone(),
    };
    uninstall_local_plugin_files(&uninstall_target).unwrap();
    assert!(!cache.parent().unwrap().exists());
    assert!(!plugin_config_enabled(&codex_home, &target.plugin_key).unwrap());
    let config = fs::read_to_string(codex_home.join("config.toml")).unwrap();
    assert!(!config.contains(&target.plugin_key));
}

#[test]
fn bundled_sync_repairs_same_version_cache_without_changing_disabled_state_or_chats() {
    let root = tempfile::tempdir().unwrap();
    let codex_home = root.path().join("codex");
    let source = root.path().join("source");
    write_plugin_fixture(&source, "new");
    fs::create_dir_all(codex_home.join("sessions")).unwrap();
    fs::write(codex_home.join("sessions/chat.jsonl"), "chat").unwrap();
    fs::write(codex_home.join("auth.json"), "synthetic-auth").unwrap();
    fs::write(codex_home.join("config.toml"), "[plugins.\"example@wework-personal\"]\nenabled = false\n[plugins.\"other@wework-personal\"]\nenabled = true\n").unwrap();
    let target = LocalPluginInstallTarget {
        plugin_key: "example@wework-personal".to_owned(),
        source_root: source,
        cache_root: codex_home.join("plugins/cache/wework-personal/example/1.0.0"),
        codex_home: codex_home.clone(),
    };
    fs::create_dir_all(&target.cache_root).unwrap();
    fs::write(target.cache_root.join("obsolete.js"), "old").unwrap();
    assert_eq!(sync_bundled_plugin_files(&target).unwrap(), (true, true));
    assert_eq!(sync_bundled_plugin_files(&target).unwrap(), (false, false));
    assert!(!target.cache_root.join("obsolete.js").exists());
    assert!(!plugin_config_enabled(&codex_home, &target.plugin_key).unwrap());
    assert!(plugin_config_enabled(&codex_home, "other@wework-personal").unwrap());
    assert_eq!(
        fs::read_to_string(codex_home.join("sessions/chat.jsonl")).unwrap(),
        "chat"
    );
    assert_eq!(
        fs::read_to_string(codex_home.join("auth.json")).unwrap(),
        "synthetic-auth"
    );
}

#[test]
fn uninstall_resolves_identity_when_the_marketplace_has_been_deleted() {
    let target = resolve_local_plugin_uninstall_target(&json!({
        "pluginName": "smart-app-builder",
        "marketplacePath": "/nonexistent-marketplace/.agents/plugins/marketplace.json",
    }))
    .unwrap();
    assert_eq!(target.plugin_key, "smart-app-builder@wework-personal");
    assert!(resolve_local_plugin_uninstall_target(&json!({"pluginName": "../sessions"})).is_err());
}

#[test]
fn resolves_orphaned_personal_plugin_without_a_marketplace_source() {
    let temp = tempfile::tempdir().unwrap();
    let marketplace_root = temp.path().join("wework-personal");
    let manifest_path = marketplace_root.join(".agents/plugins/marketplace.json");
    fs::create_dir_all(manifest_path.parent().unwrap()).unwrap();
    fs::write(&manifest_path, r#"{"name":"wework-personal","plugins":[]}"#).unwrap();

    let target = resolve_local_plugin_uninstall_target(&json!({
        "marketplacePath": manifest_path,
        "pluginName": "orphaned-plugin",
    }))
    .unwrap();

    assert_eq!(target.plugin_key, "orphaned-plugin@wework-personal");
    assert!(target
        .cache_root
        .ends_with("plugins/cache/wework-personal/orphaned-plugin"));
}

#[test]
fn uninstalls_orphaned_personal_plugin_cache_and_config() {
    let temp = tempfile::tempdir().unwrap();
    let codex_home = temp.path().join("codex");
    let cache_root = codex_home.join("plugins/cache/wework-personal/orphaned-plugin");
    fs::create_dir_all(cache_root.join("1.0.0")).unwrap();
    fs::write(cache_root.join("1.0.0/plugin.json"), "{}").unwrap();
    set_plugin_config_enabled(&codex_home, "orphaned-plugin@wework-personal", true).unwrap();
    let target = LocalPluginUninstallTarget {
        plugin_key: "orphaned-plugin@wework-personal".to_owned(),
        cache_root: cache_root.clone(),
        codex_home: codex_home.clone(),
    };

    uninstall_local_plugin_files(&target).unwrap();

    assert!(!cache_root.exists());
    assert!(!plugin_config_enabled(&codex_home, &target.plugin_key).unwrap());
}

#[test]
fn resolves_only_plugin_sources_inside_the_personal_marketplace() {
    let temp = tempfile::tempdir().unwrap();
    let marketplace_root = temp.path().join("wework-personal");
    let manifest_path = marketplace_root.join(".agents/plugins/marketplace.json");
    let plugin_root = marketplace_root.join("plugins/example");
    fs::create_dir_all(manifest_path.parent().unwrap()).unwrap();
    write_plugin_fixture(&plugin_root, "source");
    fs::write(
        &manifest_path,
        r#"{"name":"wework-personal","plugins":[{"name":"example","source":{"source":"local","path":"./plugins/example"}}]}"#,
    )
    .unwrap();

    let payload = json!({
        "marketplacePath": manifest_path,
        "pluginName": "example",
    });
    assert_eq!(
        resolve_local_plugin_install_target(&payload, true).unwrap_err(),
        "Plugin is not installed by default"
    );
    let target = resolve_local_plugin_install_target(&payload, false).unwrap();
    assert_eq!(target.source_root, plugin_root.canonicalize().unwrap());
    assert_eq!(target.plugin_key, "example@wework-personal");
}
