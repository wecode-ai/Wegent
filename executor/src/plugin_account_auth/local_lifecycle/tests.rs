use super::*;
use crate::local::backend::{EventHandler, LocalBackendConfig};
use std::{future::Future, path::PathBuf, pin::Pin, sync::Mutex};

#[cfg(unix)]
mod background_login;

type TransportFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

#[test]
fn absent_connection_on_a_managed_installation_still_projects_managed_status() {
    let status = project_managed_response(&json!({"status":null}), "status").unwrap();
    assert_eq!(status["status"], "need_login");
    assert_eq!(status["managedState"], "needs_auth");
    assert_eq!(status["actionScope"], "managed");
    assert_eq!(status["probeOutcome"], "reauth_required");
    assert_eq!(
        project_managed_response(&json!({"status":null}), "login"),
        Err(AuthError("plugin_auth_invalid_response"))
    );
}

fn relocated_fixture(home: &Path) -> (PathBuf, PathBuf, PathBuf, Value) {
    let capabilities = home.join("current/workbench/wework/test/capabilities");
    let shared = home.join("current/workbench/shared/plugins");
    let root = shared.join("a".repeat(64));
    let legacy = home.join("removed-home/capabilities/store/plugins/mail");
    for path in [&root, &legacy] {
        fs::create_dir_all(path.join(".codex-plugin")).unwrap();
        fs::write(
            path.join(".codex-plugin/plugin.json"),
            json!({"connectors":[
                {"slug":"mail","accountAuth":{},"localAuth":{}}
            ]})
            .to_string(),
        )
        .unwrap();
    }
    fs::remove_dir_all(home.join("removed-home")).unwrap();
    fs::create_dir_all(&capabilities).unwrap();
    let manifest_path = capabilities.join("manifest-v2.json");
    let entry = json!({
        "name": "mail", "marketplace": "wegent", "version": "1.0",
        "store_path": legacy,
        "checksum": format!("sha256:{}", "a".repeat(64)),
        "installed_plugin_id": 42, "managed": true, "enabled": true
    });
    fs::write(
        &manifest_path,
        json!({"plugins":{"mail":entry}}).to_string(),
    )
    .unwrap();
    (manifest_path, shared, root, entry)
}

#[test]
fn lifecycle_keeps_account_identity_when_the_recorded_home_is_removed() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let (manifest, shared, root, mut entry) = relocated_fixture(temp.path());

    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &root, "mail", false),
        Ok(Some(42))
    );
    entry["enabled"] = json!(false);
    fs::write(&manifest, json!({"plugins":{"mail":entry}}).to_string()).unwrap();

    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &root, "mail", false),
        Err(AuthError("plugin_auth_invalid_package"))
    );
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &root, "mail", true),
        Ok(Some(42))
    );
}

#[test]
fn an_unmanaged_installation_keeps_the_shared_root_local() {
    let home = tempfile::tempdir().unwrap();
    let codex = home.path().join("agent/plugins");
    let (manifest, shared, root, entry) = relocated_fixture(home.path());
    let mut local = entry.clone();
    local["managed"] = json!(false);
    local["store_path"] = json!(root);
    fs::write(
        &manifest,
        json!({"plugins":{"managed":entry,"local":local}}).to_string(),
    )
    .unwrap();
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex, &root, "mail", false),
        Ok(None)
    );
}

#[test]
fn target_lookup_ignores_unrelated_unreadable_author_configuration() {
    let home = tempfile::tempdir().unwrap();
    let codex_plugins = home.path().join("agent/plugins");
    let (manifest, shared, root, entry) = relocated_fixture(home.path());
    let scope = json!({"backendUrl":"https://backend.example", "userId":7});
    let unrelated = json!({
        "name":"unrelated","marketplace":"wework-personal",
        "materialization":"author_source","installed_plugin_id":99,
        "managed":true,"enabled":true,"account_scope":scope,"personal_source_owner":true,
        "store_path":home.path().join("unreadable-other-plugin")
    });
    fs::write(
        &manifest,
        json!({"plugins":{"mail":entry,"unrelated":unrelated}}).to_string(),
    )
    .unwrap();
    fs::create_dir_all(codex_plugins.parent().unwrap()).unwrap();
    fs::write(
        codex_plugins.parent().unwrap().join("config.toml"),
        "[invalid",
    )
    .unwrap();
    assert_eq!(
        installed_id_at_in_scope(
            &manifest,
            &shared,
            &codex_plugins,
            &root,
            "mail",
            false,
            true,
            Some(&scope)
        ),
        Ok(Some(42))
    );
}

#[test]
fn author_lifecycle_requires_owned_source_and_current_cloud_auth_definition() {
    let temp = tempfile::tempdir().unwrap();
    let scope = json!({"backendUrl":"https://backend.example","userId":7});
    let installed_id_at =
        |path: &Path, shared: &Path, codex: &Path, root: &Path, slug: &str, revoking: bool| {
            installed_id_at_in_scope(
                path,
                shared,
                codex,
                root,
                slug,
                revoking,
                true,
                Some(&scope),
            )
        };
    let codex_home = temp.path().join("agent");
    let codex_plugins = codex_home.join("plugins");
    let (manifest, shared, trusted, mut entry) = relocated_fixture(temp.path());
    let marketplace = manifest
        .parent()
        .unwrap()
        .join("bundled-marketplaces/wework-personal");
    let source = marketplace.join("plugins/mail");
    let runtime = codex_plugins.join("cache/wework-personal/mail/0.1.10");
    let declaration = json!({"name":"mail","version":"0.1.10","connectors":[{
        "slug":"mail","accountAuth":{"adapter":"auth.mjs"},"localAuth":{}
    }]});
    for root in [&source, &runtime, &trusted] {
        fs::create_dir_all(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            declaration.to_string(),
        )
        .unwrap();
    }
    fs::write(
        codex_home.join("config.toml"),
        "[plugins.\"mail@wework-personal\"]\nenabled=true\n",
    )
    .unwrap();
    crate::local::plugin_import::link_plugin_release(
        crate::local::plugin_import::LinkPluginReleaseRequest {
            marketplace_path: marketplace.to_string_lossy().into_owned(),
            local_plugin_name: "mail".into(),
            cloud_plugin_id: 7,
            cloud_release_id: Some(2),
            account_install: None,
            account_scope: Some(
                crate::local::plugin_import::PluginAccountScope::new("https://backend.example", 7)
                    .unwrap(),
            ),
        },
    )
    .unwrap();
    entry["name"] = json!("mail");
    entry["marketplace"] = json!("wework-personal");
    entry["version"] = json!("0.1.10");
    entry["cloud_plugin_id"] = json!(7);
    entry["materialization"] = json!("author_source");
    entry["account_scope"] = scope.clone();
    entry["personal_source_owner"] = json!(true);
    let write_entry = |value: &Value| {
        fs::write(&manifest, json!({"plugins":{"mail":value}}).to_string()).unwrap()
    };
    write_entry(&entry);
    for root in [&source, &runtime] {
        assert_eq!(
            installed_id_at(&manifest, &shared, &codex_plugins, root, "mail", false),
            Ok(Some(42))
        );
    }
    entry["enabled"] = json!(false);
    write_entry(&entry);
    for root in [&source, &runtime] {
        for revoking in [false, true] {
            assert_eq!(
                installed_id_at(&manifest, &shared, &codex_plugins, root, "mail", revoking),
                Ok(None)
            );
        }
    }
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &trusted, "mail", false),
        Err(AuthError("plugin_auth_invalid_package"))
    );
    entry["enabled"] = json!(true);
    write_entry(&entry);
    let package = super::super::PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        checksum: entry["checksum"].as_str().unwrap().to_owned(),
        auth_definition: declaration["connectors"][0]["accountAuth"].clone(),
    };
    assert_eq!(
        super::super::author_source::validate_current(
            &manifest,
            &codex_home,
            &entry,
            &package,
            Some(&scope)
        ),
        Ok(())
    );
    assert_eq!(
        installed_id_at_in_scope(
            &manifest,
            &shared,
            &codex_plugins,
            &source,
            "mail",
            false,
            true,
            None
        ),
        Ok(None)
    );
    assert_eq!(
        super::super::author_source::validate_current(
            &manifest,
            &codex_home,
            &entry,
            &package,
            None
        ),
        Err(AuthError("plugin_auth_package_sync_required"))
    );
    for other_scope in [
        json!({"backendUrl":"https://other.example","userId":7}),
        json!({"backendUrl":"https://backend.example","userId":8}),
    ] {
        assert_eq!(
            installed_id_at_in_scope(
                &manifest,
                &shared,
                &codex_plugins,
                &runtime,
                "mail",
                false,
                true,
                Some(&other_scope)
            ),
            Ok(None)
        );
        assert_eq!(
            super::super::author_source::validate_current(
                &manifest,
                &codex_home,
                &entry,
                &package,
                Some(&other_scope)
            ),
            Err(AuthError("plugin_auth_account_mismatch"))
        );
    }
    entry["personal_source_owner"] = json!(false);
    write_entry(&entry);
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &source, "mail", false),
        Ok(None)
    );
    entry["personal_source_owner"] = json!(true);
    write_entry(&entry);
    let mut modified = declaration;
    modified["connectors"][0]["accountAuth"]["adapter"] = json!("other.mjs");
    fs::write(
        source.join(".codex-plugin/plugin.json"),
        modified.to_string(),
    )
    .unwrap();
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &source, "mail", false),
        Err(AuthError("plugin_auth_definition_mismatch"))
    );
    fs::write(
        runtime.join(".codex-plugin/plugin.json"),
        modified.to_string(),
    )
    .unwrap();
    assert_eq!(
        super::super::author_source::validate_current(
            &manifest,
            &codex_home,
            &entry,
            &package,
            Some(&scope)
        ),
        Err(AuthError("plugin_auth_definition_mismatch"))
    );
    entry["enabled"] = json!(false);
    write_entry(&entry);
    for root in [&source, &runtime] {
        for revoking in [false, true] {
            assert_eq!(
                installed_id_at(&manifest, &shared, &codex_plugins, root, "mail", revoking),
                Ok(None)
            );
        }
    }
    entry["enabled"] = json!(true);
    write_entry(&entry);
    for root in [&source, &runtime] {
        assert_eq!(
            installed_id_at(&manifest, &shared, &codex_plugins, root, "mail", false),
            Err(AuthError("plugin_auth_definition_mismatch"))
        );
    }
    entry["cloud_plugin_id"] = json!(8);
    write_entry(&entry);
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &source, "mail", false),
        Ok(None)
    );
}

#[test]
fn lifecycle_rejects_a_duplicated_installation_id_after_home_relocation() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let (manifest, shared, root, entry) = relocated_fixture(temp.path());
    let mut duplicate = entry.clone();
    duplicate["checksum"] = json!(format!("sha256:{}", "b".repeat(64)));
    fs::write(
        &manifest,
        json!({"plugins":{"mail":entry,"different-package":duplicate}}).to_string(),
    )
    .unwrap();

    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &root, "mail", false),
        Err(AuthError("plugin_auth_invalid_package"))
    );
}

#[test]
fn lifecycle_rejects_historical_native_runtime_until_current_runtime_is_registered() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let (manifest, shared, root, mut entry) = relocated_fixture(temp.path());
    let native = temp
        .path()
        .join("native/.codex/plugins/cache/wegent/mail/1.0");
    let current = codex_plugins.join("cache/wegent/mail/1.0");
    for runtime in [&native, &current] {
        fs::create_dir_all(runtime.join(".codex-plugin")).unwrap();
        fs::copy(
            root.join(".codex-plugin/plugin.json"),
            runtime.join(".codex-plugin/plugin.json"),
        )
        .unwrap();
    }
    entry["runtime"] = json!({"codex_link":native});
    fs::write(&manifest, json!({"plugins":{"mail":entry}}).to_string()).unwrap();

    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &native, "mail", false),
        Ok(None)
    );
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &current, "mail", false),
        Ok(None)
    );
    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &root, "mail", false),
        Ok(Some(42))
    );

    entry["runtime"]["codex_link"] = json!(current);
    fs::write(&manifest, json!({"plugins":{"mail":entry}}).to_string()).unwrap();

    assert_eq!(
        installed_id_at(&manifest, &shared, &codex_plugins, &current, "mail", false),
        Ok(Some(42))
    );
    assert!(native.join(".codex-plugin/plugin.json").is_file());
}

#[test]
fn lifecycle_does_not_infer_the_shared_store_from_an_unrelated_requested_root() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let (manifest, shared, _, mut entry) = relocated_fixture(temp.path());
    let unrelated = temp.path().join("unrelated/plugins").join("a".repeat(64));
    fs::create_dir_all(unrelated.join(".codex-plugin")).unwrap();
    fs::write(
        unrelated.join(".codex-plugin/plugin.json"),
        json!({"connectors":[
            {"slug":"mail","accountAuth":{},"localAuth":{}}
        ]})
        .to_string(),
    )
    .unwrap();
    entry["store_path"] = json!(unrelated);
    fs::write(&manifest, json!({"plugins":{"mail":entry}}).to_string()).unwrap();

    assert_eq!(
        installed_id_at(
            &manifest,
            &shared,
            &codex_plugins,
            &unrelated,
            "mail",
            false
        ),
        Ok(None)
    );
}

#[test]
fn lifecycle_resolves_relocated_shared_package_and_runtime_copy_by_exact_installation() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let capabilities = temp.path().join("workbench/wework/test/capabilities");
    let shared = temp.path().join("workbench/shared/plugins");
    let root = shared.join("a".repeat(64));
    let runtime = codex_plugins.join("cache/wegent/mail/1.0");
    for path in [&root, &runtime] {
        fs::create_dir_all(path.join(".codex-plugin")).unwrap();
        fs::write(
            path.join(".codex-plugin/plugin.json"),
            json!({"connectors":[
                {"slug":"mail","accountAuth":{},"localAuth":{}}
            ]})
            .to_string(),
        )
        .unwrap();
    }
    fs::create_dir_all(&capabilities).unwrap();
    let manifest_path = capabilities.join("manifest.json");
    let entry = json!({"store_path":root,"runtime":{"codex_link":runtime},
        "checksum":format!("sha256:{}", "a".repeat(64)),
        "name":"mail","marketplace":"wegent","version":"1.0",
        "installed_plugin_id":42,"managed":true,"enabled":true});
    fs::write(
        &manifest_path,
        json!({"plugins":{"mail":entry}}).to_string(),
    )
    .unwrap();
    assert_eq!(
        installed_id_at(
            &manifest_path,
            &shared,
            &codex_plugins,
            &root,
            "mail",
            false
        ),
        Ok(Some(42))
    );
    assert_eq!(
        installed_id_at(
            &manifest_path,
            &shared,
            &codex_plugins,
            &runtime,
            "mail",
            false
        ),
        Ok(Some(42))
    );
    fs::write(
        &manifest_path,
        json!({"plugins":{"mail":entry,"duplicate":entry}}).to_string(),
    )
    .unwrap();
    assert_eq!(
        installed_id_at(
            &manifest_path,
            &shared,
            &codex_plugins,
            &root,
            "mail",
            false
        ),
        Err(AuthError("plugin_auth_invalid_package"))
    );
}

#[cfg(unix)]
#[test]
fn lifecycle_rejects_symlinked_capabilities_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let codex_plugins = temp.path().join("agent/plugins");
    let root = temp.path().join("plugin");
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"connectors":[
            {"slug":"mail","accountAuth":{},"localAuth":{}}
        ]})
        .to_string(),
    )
    .unwrap();
    let actual = temp.path().join("actual.json");
    fs::write(&actual, json!({"plugins":{}}).to_string()).unwrap();
    let manifest = temp.path().join("manifest.json");
    std::os::unix::fs::symlink(actual, &manifest).unwrap();
    assert_eq!(
        installed_id_at(
            &manifest,
            &temp.path().join("shared/plugins"),
            &codex_plugins,
            &root,
            "mail",
            false
        ),
        Err(AuthError("plugin_auth_invalid_package"))
    );
}

#[derive(Clone, Default)]
struct Transport(
    Arc<Mutex<Vec<Value>>>,
    Arc<Mutex<Option<Value>>>,
    Arc<AtomicBool>,
);

impl LocalBackendTransport for Transport {
    fn plugin_auth_account_scope(&self) -> Option<Value> {
        self.1.lock().unwrap().clone()
    }

    fn connect<'a>(&'a self, _: &'a LocalBackendConfig) -> TransportFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn disconnect<'a>(&'a self) -> TransportFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn call<'a>(
        &'a self,
        event: &'a str,
        payload: Value,
        _: Duration,
    ) -> TransportFuture<'a, Value> {
        if event == "plugin.auth.recovery" {
            assert_eq!(payload["action"], "pending");
            return Box::pin(async { Ok(json!({"success":true,"requests":[]})) });
        }
        assert_eq!(event, "plugin.auth.local_lifecycle");
        self.0.lock().unwrap().push(payload);
        if self.2.load(Ordering::Acquire) {
            *self.1.lock().unwrap() = Some(json!({"user_id":"next-owner"}));
        }
        Box::pin(async { Ok(json!({"success":true,"status":"ok"})) })
    }
    fn emit<'a>(&'a self, _: &'a str, _: Value) -> TransportFuture<'a, ()> {
        panic!("local lifecycle must use authenticated request/reply")
    }
    fn on(&self, _: &str, _: EventHandler) {
        panic!("no subscription")
    }

    fn on_close(&self, _: crate::local::backend::ConnectionClosedHandler) {
        panic!("no subscription")
    }
}

#[tokio::test]
async fn registration_reuses_installation_but_reads_the_new_account_binding() {
    let _guard = super::super::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let transport = Transport::default();
    let account = json!({"backend_url":"https://backend.example","user_id":42});
    *transport.1.lock().unwrap() = Some(account.clone());
    let _running = super::super::broker::start(
        transport,
        home.path().to_owned(),
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .unwrap();
    let selected = ResolvedConnector {
        id: 42,
        root: home.path(),
        slug: "mail",
        scope: AuthorizationScope::capture(),
    };
    let login = selected.payload("login", &Value::Null, None).await.unwrap();
    assert!(login.get("account_id").is_none());
    authorization::remember(
        42,
        "mail",
        home.path(),
        &json!({"account_id":"new","connection_id":"selected"}),
        home.path(),
        &account,
    )
    .unwrap();
    let status = selected
        .payload("status", &Value::Null, None)
        .await
        .unwrap();
    assert_eq!(status["installed_plugin_id"], login["installed_plugin_id"]);
    assert_eq!(status["account_id"], "new");
    assert_eq!(status["connection_id"], "selected");
    let explicit = selected
        .payload(
            "status",
            &json!({"accountId":"explicit","connectionId":"other"}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(explicit["account_id"], "explicit");
    assert_eq!(explicit["connection_id"], "other");
}

#[tokio::test]
async fn registration_deadline_includes_target_admission_and_leaves_other_packages_available() {
    let _guard = super::super::broker::test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let (_, _, root, _) = relocated_fixture(temp.path());
    let other = temp.path().join("local");
    fs::create_dir_all(other.join(".codex-plugin")).unwrap();
    fs::write(
        other.join(".codex-plugin/plugin.json"),
        r#"{"connectors":[]}"#,
    )
    .unwrap();
    let (ready, held) = oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let busy = tokio::spawn(authorization::blocking_target(root.clone(), move || {
        ready.send(()).unwrap();
        blocked.recv_timeout(Duration::from_secs(5)).unwrap();
        Ok(())
    }));
    held.await.unwrap();
    let connected = Arc::new(AtomicBool::new(true));
    let transport = Transport::default();
    *transport.1.lock().unwrap() = Some(json!({"user_id":42}));
    let _running = super::super::broker::start(transport, temp.path().to_owned(), connected, false)
        .await
        .unwrap();
    queue_login(prepare_login(&root, "mail", false));
    assert!(login_pending(&root, "mail"));
    let other_plugin = ResolvedConnector {
        id: 43,
        root: &other,
        slug: "other",
        scope: AuthorizationScope::capture(),
    };
    let status = tokio::time::timeout(
        Duration::from_secs(1),
        other_plugin.exchange("status", &Value::Null, None),
    )
    .await
    .expect("a blocked login must not occupy the lifecycle worker")
    .unwrap();
    assert_eq!(status["status"], "ok");
    background::cancel(&root, "mail");
    assert!(!login_pending(&root, "mail"));
    let (expired, available) = tokio::join!(
        register(&root, "mail", &Value::Null, None, Duration::from_millis(50)),
        tokio::time::timeout(Duration::from_secs(1), exchange(&other, "mail", "status")),
    );
    release.send(()).unwrap();
    busy.await.unwrap().unwrap();
    assert_eq!(expired, Err(AuthError("plugin_auth_timeout")));
    assert_eq!(
        available.expect("another plugin must not wait for this target"),
        Ok(None)
    );
}

#[tokio::test]
async fn late_login_success_from_previous_owner_does_not_register_or_report_success() {
    let transport = Transport::default();
    let scope = Some(json!({"user_id":"previous-owner"}));
    *transport.1.lock().unwrap() = scope.clone();
    transport.2.store(true, Ordering::Release);
    let logins = Arc::new(super::super::automation::PendingLogins::default());
    let (cancel, receiver) = watch::channel(false);
    let (sender, task) = start(
        transport.clone(),
        Arc::new(AtomicBool::new(true)),
        receiver,
        mpsc::channel(16).0,
        logins.clone(),
    );
    let (reply, response) = oneshot::channel();
    sender
        .send(Request {
            projection: None,
            ticket: None,
            payload: json!({"installed_plugin_id":42,"connector_slug":"mail","action":"login"}),
            account_scope: scope,
            reply,
        })
        .await
        .unwrap();
    assert_eq!(
        response.await.unwrap(),
        Err(AuthError("plugin_auth_execution_cancelled"))
    );
    assert_eq!(transport.0.lock().unwrap().len(), 1);
    assert!(logins.next_ready().is_none());
    cancel.send_replace(true);
    task.await.unwrap();
}

#[tokio::test]
async fn lifecycle_is_native_only_and_stops_when_the_backend_disconnects() {
    let transport = Transport::default();
    let connected = Arc::new(AtomicBool::new(true));
    let (cancel, receiver) = watch::channel(false);
    let (sender, task) = start(
        transport.clone(),
        connected.clone(),
        receiver,
        mpsc::channel(16).0,
        Arc::default(),
    );
    let payload = json!({"installed_plugin_id":42,"connector_slug":"mail","action":"logout"});
    let (reply, response) = oneshot::channel();
    sender
        .send(Request {
            projection: None,
            ticket: None,
            payload: payload.clone(),
            account_scope: Some(json!({"user_id": "previous-owner"})),
            reply,
        })
        .await
        .unwrap();
    assert_eq!(
        response.await.unwrap(),
        Err(AuthError("plugin_auth_execution_cancelled"))
    );
    assert!(transport.0.lock().unwrap().is_empty());
    let (reply, response) = oneshot::channel();
    sender
        .send(Request {
            projection: None,
            ticket: None,
            payload: payload.clone(),
            account_scope: None,
            reply,
        })
        .await
        .unwrap();
    assert_eq!(response.await.unwrap().unwrap()["status"], "ok");
    connected.store(false, Ordering::Release);
    let (reply, response) = oneshot::channel();
    sender
        .send(Request {
            projection: None,
            ticket: None,
            payload: payload.clone(),
            account_scope: None,
            reply,
        })
        .await
        .unwrap();
    assert_eq!(
        response.await.unwrap(),
        Err(AuthError("plugin_auth_backend_unavailable"))
    );
    assert_eq!(*transport.0.lock().unwrap(), vec![payload]);
    cancel.send_replace(true);
    task.await.unwrap();
}

#[test]
fn managed_target_requires_exact_installation_and_only_revokes_disabled_packages() {
    let home = tempfile::tempdir().unwrap();
    let codex_plugins = home.path().join("agent/plugins");
    let capabilities = home.path().join("capabilities");
    let shared = home.path().join("shared/plugins");
    let root = capabilities.join("store/plugins/mail");
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"connectors":[
            {"slug":"mail","accountAuth":{},"localAuth":{}},
            {"slug":"legacy","localAuth":{}}
        ]})
        .to_string(),
    )
    .unwrap();
    let manifest = |enabled| {
        json!({"plugins":{"mail":{
        "store_path":"store/plugins/mail","installed_plugin_id":42,"managed":true,"enabled":enabled
    }}}).to_string()
    };
    fs::write(capabilities.join("manifest.json"), manifest(true)).unwrap();
    assert_eq!(
        installed_id_at(
            &capabilities.join("manifest.json"),
            &shared,
            &codex_plugins,
            &root,
            "mail",
            false
        ),
        Ok(Some(42))
    );
    assert_eq!(
        installed_id_at(
            &capabilities.join("manifest.json"),
            &shared,
            &codex_plugins,
            &root,
            "legacy",
            false
        ),
        Ok(None)
    );
    fs::write(capabilities.join("manifest.json"), manifest(false)).unwrap();
    assert_eq!(
        installed_id_at(
            &capabilities.join("manifest.json"),
            &shared,
            &codex_plugins,
            &root,
            "mail",
            false
        ),
        Err(AuthError("plugin_auth_invalid_package"))
    );
    assert_eq!(
        installed_id_at(
            &capabilities.join("manifest.json"),
            &shared,
            &codex_plugins,
            &root,
            "mail",
            true
        ),
        Ok(Some(42))
    );
}

#[test]
fn account_auth_only_connector_resolves_only_when_local_auth_is_not_required() {
    let home = tempfile::tempdir().unwrap();
    let codex_plugins = home.path().join("agent/plugins");
    let capabilities = home.path().join("capabilities");
    let shared = home.path().join("shared/plugins");
    let root = capabilities.join("store/plugins/dingtalk");
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"connectors":[
            {"slug":"dingtalk","accountAuth":{"protocolVersion":1,"credentialType":"oauth2","adapter":"scripts/account-auth.py"}}
        ]})
        .to_string(),
    )
    .unwrap();
    let manifest_path = capabilities.join("manifest.json");
    fs::write(
        &manifest_path,
        json!({"plugins":{"dingtalk":{
            "store_path":"store/plugins/dingtalk","installed_plugin_id":77,"managed":true,"enabled":true
        }}})
        .to_string(),
    )
    .unwrap();

    assert_eq!(
        installed_id_at_in_scope(
            &manifest_path,
            &shared,
            &codex_plugins,
            &root,
            "dingtalk",
            false,
            true,
            None
        ),
        Ok(None)
    );
    assert_eq!(
        installed_id_at_in_scope(
            &manifest_path,
            &shared,
            &codex_plugins,
            &root,
            "dingtalk",
            false,
            false,
            None
        ),
        Ok(Some(77))
    );
}

#[tokio::test]
async fn stalled_login_preserves_logout_order_but_cannot_fill_other_installations_slots() {
    use super::super::{transport::PluginAuthFuture, PluginAuthTransport};
    #[derive(Clone, Default)]
    struct HeldLogin {
        started: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
        logout: Arc<AtomicBool>,
    }
    impl PluginAuthTransport for HeldLogin {
        fn exchange<'a>(&'a self, _: &'a str, payload: Value, _: Duration) -> PluginAuthFuture<'a> {
            Box::pin(async move {
                if payload["action"] == "login" {
                    self.started.notify_one();
                    self.release.notified().await;
                } else if payload["action"] == "logout" {
                    self.logout.store(true, Ordering::Release);
                } else if payload["installed_plugin_id"] == 42 {
                    assert!(
                        self.logout.load(Ordering::Acquire),
                        "queued reads must yield to logout"
                    );
                }
                Ok(json!({"success":true,"status":"ok"}))
            })
        }
    }
    let gate = HeldLogin::default();
    let (cancel, receiver) = watch::channel(false);
    let (sender, task) = start(
        gate.clone(),
        Arc::new(AtomicBool::new(true)),
        receiver,
        mpsc::channel(16).0,
        Arc::default(),
    );
    let submit = |id: u64, action: &str| {
        let (reply, result) = oneshot::channel();
        let payload =
            json!({"installed_plugin_id": id, "connector_slug": "mail", "action": action});
        sender
            .try_send(Request {
                payload,
                account_scope: None,
                projection: None,
                ticket: None,
                reply,
            })
            .unwrap();
        result
    };
    let login = submit(42, "login");
    tokio::time::timeout(Duration::from_secs(1), gate.started.notified())
        .await
        .unwrap();
    drop(login);
    let pressure: Vec<_> = (0..MAX_REQUESTS - 2)
        .map(|_| submit(42, "status"))
        .collect();
    let logout = submit(42, "logout");
    let independent = tokio::time::timeout(Duration::from_secs(1), submit(43, "status"))
        .await
        .expect("another plugin must have capacity even when the first is saturated")
        .unwrap()
        .unwrap();
    assert_eq!(independent["status"], "ok");
    assert!(!gate.logout.load(Ordering::Acquire));
    gate.release.notify_one();
    assert_eq!(logout.await.unwrap().unwrap()["status"], "ok");
    assert!(gate.logout.load(Ordering::Acquire));
    assert_eq!(
        pressure.into_iter().next_back().unwrap().await.unwrap(),
        Err(AuthError("plugin_auth_busy_retry_later"))
    );
    cancel.send_replace(true);
    task.await.unwrap();
}
