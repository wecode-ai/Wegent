use super::*;
use std::future::ready;

fn task() -> ComposerCatalogScope {
    ComposerCatalogScope {
        task_id: Some("side-task".to_owned()),
        workspace_path: Some("/side-workspace".to_owned()),
        project_plugin_ids: vec!["project-tool@local".to_owned()],
        runtime: Some("codex".to_owned()),
        native_commands: Vec::new(),
        plugins_only: false,
    }
}

fn empty_store() -> Value {
    json!({"storePath": "/executor/store", "plugins": []})
}

const TEST_INSTALLED_TIMEOUT: Duration = Duration::from_secs(1);

#[tokio::test]
async fn composer_catalog_uses_the_bound_runtime_and_native_acp_commands() {
    let root = tempfile::tempdir().unwrap();
    let handler =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device");
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "acp-catalog".to_owned(),
        runtime: "acp".to_owned(),
        workspace_path: "/bound-workspace".to_owned(),
        runtime_handle: json!({"executorSession": {"availableCommands": [
            {"name": "review", "description": "Review changes"},
            {"name": "invalid command"}
        ]}}),
        ..RuntimeTaskLink::default()
    });
    let full_reads = handler.store.full_task_read_count();
    let scope = handler
        .composer_catalog_scope(&json!({"taskId":"acp-catalog", "runtime":"codex"}))
        .unwrap();
    assert_eq!(handler.store.full_task_read_count(), full_reads);
    let snapshot = read_catalog_snapshot(
        &scope,
        false,
        |_, _| -> std::future::Ready<Result<Value, AppIpcError>> {
            panic!("ACP must not launch Codex")
        },
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(snapshot["runtime"], "acp");
    assert_eq!(snapshot["localSkills"], json!([]));
    assert_eq!(
        snapshot["nativeCommands"],
        json!([{"name": "review", "description": "Review changes"}])
    );
}

#[tokio::test]
async fn composer_catalog_reads_claude_workspace_skills_without_codex() {
    let workspace = tempfile::tempdir().unwrap();
    let skill = workspace.path().join(".claude/skills/claude-test-only");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nname: claude-test-only\ndescription: Native Claude skill\n---\n",
    )
    .unwrap();
    for runtime in [None, Some("claude_code")] {
        let scope = workspace_catalog_scope(&json!({
            "scope": "workspace", "workspacePath": workspace.path(), "runtime": runtime,
        }))
        .unwrap();
        let result = read_catalog_snapshot(
            &scope,
            false,
            |_, _| -> std::future::Ready<Result<Value, AppIpcError>> {
                panic!("Claude and unbound workspaces must not launch Codex")
            },
            ready(Ok(empty_store())),
            Path::new("/unused-composer-test-home"),
            TEST_INSTALLED_TIMEOUT,
        )
        .await
        .unwrap();
        let skill = result["localSkills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|skill| skill["name"] == "claude-test-only");
        assert_eq!(skill.and_then(|skill| skill["source"].as_str()), runtime);
        assert_eq!(result["marketplaces"], json!([]));
    }
}

#[test]
fn claude_plugin_catalog_requires_an_enabled_native_registration() {
    use wegent_plugin_packages::local::capabilities::enabled_claude_plugin_keys;

    let config = tempfile::tempdir().unwrap();
    let package = config.path().join("bundle");
    std::fs::create_dir_all(package.join(".claude-plugin")).unwrap();
    std::fs::write(package.join(".claude-plugin/plugin.json"), "{}").unwrap();
    std::fs::create_dir_all(config.path().join("plugins")).unwrap();
    std::fs::write(
        config.path().join("plugins/installed_plugins.json"),
        json!({"version":2, "plugins": {
            "installed@wegent": [{"scope":"user", "installPath": package}],
            "disabled@wegent": [{"scope":"user", "installPath": package}],
        }})
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        config.path().join("settings.json"),
        json!({"enabledPlugins": {
            "installed@wegent": true,
            "disabled@wegent": false,
            "missing@wegent": true,
        }})
        .to_string(),
    )
    .unwrap();
    assert_eq!(
        enabled_claude_plugin_keys(config.path(), None).unwrap(),
        ["installed@wegent"]
    );
}

#[tokio::test]
async fn composer_catalog_reads_installed_membership_without_discovering_global_apps() {
    let home = tempfile::tempdir().unwrap();
    for (marketplace, plugin) in [
        ("local", "tool"),
        ("local", "cached-only"),
        ("wework-personal", "personal-tool"),
        ("wework-personal", "removed"),
    ] {
        let manifest = home.path().join(format!(
            "plugins/cache/{marketplace}/{plugin}/local/.codex-plugin"
        ));
        std::fs::create_dir_all(&manifest).unwrap();
        std::fs::write(
            manifest.join("plugin.json"),
            json!({"name": plugin, "version": "1.0.0", "interface": {"displayName": plugin}})
                .to_string(),
        )
        .unwrap();
    }
    let marketplace_root = home.path().canonicalize().unwrap().join("personal");
    let personal_manifest = marketplace_root.join("plugins/personal-tool/.codex-plugin");
    std::fs::create_dir_all(&personal_manifest).unwrap();
    std::fs::write(
        personal_manifest.join("plugin.json"),
        r#"{"name":"personal-tool"}"#,
    )
    .unwrap();
    let mut calls = Vec::new();
    let mut replies = VecDeque::from([
        json!({"data": [{"cwd": "/side-workspace", "skills": []}]}),
        json!({"config": {"plugins": {
            "tool@local": {"enabled": false},
            "personal-tool@wework-personal": {"enabled": true},
            "removed@wework-personal": {"enabled": true}
        }, "marketplaces": {
            "wework-personal": {"source": marketplace_root}
        }}}),
    ]);
    let snapshot = read_catalog_snapshot(
        &task(),
        true,
        |method, params| {
            calls.push((method, params));
            ready(Ok(replies.pop_front().expect("unexpected catalog request")))
        },
        ready(Ok(empty_store())),
        home.path(),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(snapshot["taskId"], "side-task");
    assert_eq!(snapshot["workspacePath"], "/side-workspace");
    assert_eq!(snapshot["projectPluginIds"], json!(["project-tool@local"]));
    assert_eq!(snapshot["apps"], json!([]));
    assert_eq!(
        snapshot["marketplaces"][0]["plugins"][0]["id"],
        "tool@local"
    );
    assert_eq!(snapshot["marketplaces"][0]["plugins"][0]["enabled"], false);
    let personal = snapshot["marketplaces"][1]["plugins"].as_array().unwrap();
    assert_eq!(personal.len(), 1);
    assert_eq!(personal[0]["name"], "personal-tool");
    assert_eq!(personal[0]["installed"], true);
    assert_eq!(personal[0]["enabled"], true);
    assert_eq!(personal[0]["interface"]["displayName"], "personal-tool");
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "skills/list");
    assert_eq!(calls[0].1["forceReload"], true);
    assert_eq!(
        calls[1],
        (
            "config/read",
            json!({"includeLayers": false, "cwd": "/side-workspace"})
        )
    );
    assert_eq!(snapshot["partial"], false);
    assert!(replies.is_empty());
}

#[tokio::test]
async fn composer_catalog_keeps_skills_and_store_when_the_local_marketplace_read_fails() {
    let mut calls = 0;
    let snapshot = read_catalog_snapshot(
        &task(),
        false,
        |_, _| {
            calls += 1;
            ready(if calls == 1 {
                Ok(json!({"data": [{"cwd": "/side-workspace", "skills": [{"name": "pdf"}]}]}))
            } else {
                Err(AppIpcError::new("offline", "Installed catalog unavailable"))
            })
        },
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(calls, 2);
    assert_eq!(snapshot["apps"], json!([]));
    assert_eq!(snapshot["marketplaces"], json!([]));
    assert_eq!(snapshot["skills"][0]["skills"][0]["name"], "pdf");
    assert_eq!(snapshot["partial"], true);
    assert_eq!(
        snapshot["unavailableSources"],
        json!(["codex-marketplaces"])
    );
}

#[tokio::test]
async fn composer_catalog_stops_waiting_for_a_hung_local_marketplace_read() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    tokio::time::pause();
    let calls = AtomicUsize::new(0);
    let snapshot = read_catalog_snapshot(
        &task(),
        false,
        |_, _| async {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(json!({"data": []}))
            } else {
                std::future::pending().await
            }
        },
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        Duration::from_secs(8),
    )
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(snapshot["partial"], true);
    assert_eq!(
        snapshot["unavailableSources"],
        json!(["codex-marketplaces"])
    );
}

#[tokio::test]
async fn composer_catalog_surfaces_skill_read_errors() {
    let mut replies = VecDeque::from([
        json!({"data": [{"skills": [], "errors": [{"path": "/bad", "message": "unreadable"}]}]}),
    ]);
    let error = read_catalog_snapshot(
        &task(),
        false,
        |_, _| ready(Ok(replies.pop_front().unwrap())),
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "composer_skills_read_failed");
}

#[tokio::test]
async fn composer_catalog_rejects_missing_task_before_starting_the_app_server() {
    let root = tempfile::tempdir().unwrap();
    let handler =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device");
    let missing_id = handler
        .dispatch(
            "runtime.composer.catalog.read",
            json!({"workspacePath": "/untrusted"}),
        )
        .await
        .unwrap_err();
    assert_eq!(missing_id.code, "bad_request");
    let missing_task = handler
        .dispatch(
            "runtime.composer.catalog.read",
            json!({"taskId": "missing-task", "workspacePath": "/untrusted"}),
        )
        .await
        .unwrap_err();
    assert_eq!(missing_task.code, "task_not_found");
    assert!(!should_resume_persisted_turns_before_rpc(
        "runtime.composer.catalog.read"
    ));
}

#[tokio::test]
async fn composer_catalog_preserves_authoritative_empty_catalogs() {
    let mut replies = VecDeque::from([json!({"data": []}), json!({"config": {}})]);
    let result = read_catalog_snapshot(
        &task(),
        false,
        |_, _| ready(Ok(replies.pop_front().unwrap())),
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(result["apps"], json!([]));
    assert_eq!(result["marketplaces"], json!([]));
    assert_eq!(result["store"]["plugins"], json!([]));
}

#[tokio::test]
async fn composer_catalog_degrades_malformed_marketplace_lists() {
    let snapshot = read_catalog_snapshot(
        &task(),
        false,
        |method, _| {
            ready(Ok(if method == "skills/list" {
                json!({"data": []})
            } else {
                json!({"data": {}})
            }))
        },
        ready(Ok(empty_store())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(snapshot["apps"], json!([]));
    assert_eq!(snapshot["partial"], true);
}

#[tokio::test]
async fn composer_catalog_rejects_store_failure() {
    let mut replies = VecDeque::from([json!({"data": []}), json!({"config": {}})]);
    let error = read_catalog_snapshot(
        &task(),
        false,
        |_, _| ready(Ok(replies.pop_front().unwrap())),
        ready(Err(AppIpcError::new(
            "store_unreadable",
            "Unreadable store",
        ))),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "store_unreadable");
}

#[test]
fn workspace_composer_catalog_rejects_mixed_scope_and_unavailable_paths() {
    let error = workspace_catalog_scope(&json!({"scope": "workspace", "taskId": "task"}))
        .err()
        .unwrap();
    assert_eq!(error.code, "bad_request");
    for path in [
        json!(""),
        json!("/nonexistent-wework-composer-workspace"),
        json!(1),
    ] {
        let error = workspace_catalog_scope(&json!({"scope": "workspace", "workspacePath": path}))
            .err()
            .unwrap();
        assert_eq!(error.code, "missing_workspace");
    }
}

#[tokio::test]
async fn composer_plugin_image_rejects_invalid_and_unregistered_paths() {
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "device",
        "/bin/false",
        events,
        None,
        None,
    );
    let bad_request = handler
        .read_composer_plugin_image(json!({}))
        .await
        .unwrap_err();
    assert_eq!(bad_request.code, "bad_request");

    let dir = tempfile::tempdir().unwrap();
    let outside_file = dir.path().join("outside.png");
    std::fs::write(
        &outside_file,
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01",
    )
    .unwrap();
    let denied = handler
        .read_composer_plugin_image(json!({"path": outside_file}))
        .await
        .unwrap_err();
    assert_eq!(denied.code, "plugin_image_read_failed");
}

#[tokio::test]
async fn composer_catalog_plugin_projection_does_not_require_skills() {
    let scope = workspace_catalog_scope(&json!({
        "scope":"workspace", "runtime":"codex", "pluginsOnly":true
    }))
    .unwrap();
    let store = json!({"storePath":"/store","plugins":[{"name":"managed"}]});
    let snapshot = read_catalog_snapshot(
        &scope,
        false,
        |method, _| {
            assert_eq!(method, "config/read");
            ready(Ok(json!({"config":{}})))
        },
        ready(Ok(store.clone())),
        Path::new("/unused-composer-test-home"),
        TEST_INSTALLED_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(snapshot["store"], store);
    assert_eq!(snapshot["skills"], json!([]));
    assert_eq!(snapshot["marketplaces"], json!([]));
}
