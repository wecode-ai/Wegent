use super::*;
use crate::plugin_account_auth::broker;
#[cfg(unix)]
use crate::{
    plugin_account_auth::{transport::PluginAuthFuture, PluginAuthTransport},
    runtime_work::local_connector_auth,
};

#[cfg(unix)]
#[derive(Clone, Default)]
struct Cloud {
    writes: Arc<Mutex<Vec<String>>>,
    failed: Arc<tokio::sync::Notify>,
}

#[cfg(unix)]
impl PluginAuthTransport for Cloud {
    fn account_scope(&self) -> Option<Value> {
        Some(json!({"backend_url":"https://example.test","user_id":42}))
    }

    fn exchange<'a>(&'a self, event: &'a str, request: Value, _: Duration) -> PluginAuthFuture<'a> {
        Box::pin(async move {
            if event != "plugin.auth.local_lifecycle" {
                return Err("offline".into());
            }
            let action = request["action"].as_str().unwrap();
            if action == "status" {
                return Ok(json!({"success":true,"status":null}));
            }
            let mut writes = self.writes.lock().unwrap();
            writes.push(action.to_owned());
            if writes.len() == 1 {
                self.failed.notify_one();
                return Err("offline".into());
            }
            Ok(json!({"success":true,"status":"ok"}))
        })
    }
}

#[cfg(unix)]
#[tokio::test]
async fn device_sync_survives_process_exit_and_retries_without_reopening_details() {
    const PHASE: &str = "WEGENT_TEST_DEVICE_SYNC_PHASE";
    if let Ok(phase) = std::env::var(PHASE) {
        let home = PathBuf::from(std::env::var_os("WEGENT_TEST_SYNC_HOME").unwrap());
        let cloud = Cloud::default();
        let online = phase.starts_with("resume");
        let _running = broker::start(
            cloud.clone(),
            home.clone(),
            Arc::new(AtomicBool::new(online)),
            false,
        )
        .await
        .unwrap();
        let root = home.join("capabilities/store/plugins/mail");
        let target = json!({"pluginKey":"mail","connectorSlug":"mail","pluginRoot":root,
            "purpose":"local_with_sync","actionScope":"managed"});
        if online {
            let action = phase.strip_prefix("resume-").unwrap();
            tokio::time::timeout(Duration::from_secs(5), cloud.failed.notified())
                .await
                .expect("startup did not submit the persisted operation");
            let (logins, _) = broker::authorization_epoch().unwrap();
            logins.retry_local.send_replace(());
            tokio::time::timeout(Duration::from_secs(5), async {
                while outbox::next(&AuthorizationScope::capture(), Vec::new())
                    .await
                    .unwrap()
                    .is_some()
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("transient failure did not recover");
            if action == "relogin" {
                assert_eq!(*cloud.writes.lock().unwrap(), ["logout", "logout", "login"]);
                assert!(authorization::binding(42, "mail").unwrap().is_none());
            } else {
                assert_eq!(*cloud.writes.lock().unwrap(), [action, action]);
            }
        } else {
            if phase == "login" {
                let database = authorization::directory(&home, &cloud.account_scope().unwrap())
                    .join("local-sync.sqlite3");
                fs::create_dir_all(&database).unwrap();
                let error = local_connector_auth::start(target.clone()).await.unwrap();
                assert_eq!(error["status"], "error");
                assert_eq!(error["hint"], "plugin_auth_source_unavailable");
                background::cancel(&root, "mail");
                fs::remove_dir(database).unwrap();
            }
            let admitted = if phase == "logout" {
                authorization::remember(
                    42,
                    "mail",
                    &root,
                    &json!({"account_id":"old","connection_id":"old-id"}),
                    &home,
                    &cloud.account_scope().unwrap(),
                )
                .unwrap();
                Some(CommandPermit::acquire(42, "mail").await.unwrap())
            } else {
                None
            };
            let result = if phase != "logout" {
                local_connector_auth::start(target.clone()).await
            } else {
                local_connector_auth::logout(target.clone()).await
            }
            .unwrap();
            assert_eq!(result["status"], "ok");
            let scope = AuthorizationScope::capture();
            let intent = outbox::next(&scope, Vec::new())
                .await
                .unwrap()
                .expect("durable before acknowledgement");
            assert_eq!(intent.logout, phase == "logout");
            if phase == "relogin" {
                assert!(intent.revoke_first);
                assert!(intent.target["account_id"].is_null());
                assert!(intent.target["connection_id"].is_null());
            }
            if intent.logout {
                assert_eq!(
                    admitted.unwrap().check(),
                    Err(AuthError("plugin_auth_disconnected"))
                );
                assert!(matches!(
                    CommandPermit::acquire(42, "mail").await,
                    Err(AuthError("plugin_auth_disconnected"))
                ));
            }
            assert!(cloud.writes.lock().unwrap().is_empty());
        }
        let health = local_connector_auth::health(target).await.unwrap();
        if phase.ends_with("logout") {
            assert_eq!(health["reasonCode"], "plugin_auth_sync_disabled");
        } else {
            assert_eq!(health["status"], "ok");
        }
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().canonicalize().unwrap();
    let capabilities = home.join("capabilities");
    let root = capabilities.join("store/plugins/mail");
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"name":"mail","connectors":[
            {"slug":"mail","accountAuth":{},"localAuth":{"kind":"local_qr","health":["auth.sh"],
            "start":["auth.sh"],"poll":["auth.sh"],"logout":["auth.sh"]}}
        ]})
        .to_string(),
    )
    .unwrap();
    fs::write(root.join("auth.sh"), "printf '{\"status\":\"ok\"}'").unwrap();
    fs::write(
        capabilities.join("manifest-v2.json"),
        json!({"plugins":{"mail":{
            "store_path":"store/plugins/mail","installed_plugin_id":42,"managed":true,"enabled":true
        }}})
        .to_string(),
    )
    .unwrap();
    for phase in [
        "login",
        "resume-login",
        "logout",
        "relogin",
        "relogin",
        "resume-relogin",
        "logout",
        "resume-logout",
    ] {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env(PHASE, phase)
            .env("WEGENT_TEST_SYNC_HOME", &home)
            .env("WEGENT_CAPABILITIES_HOME", &capabilities)
            .env("WEGENT_WORKBENCH_HOME", home.join("workbench"))
            .output()
            .unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{phase}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}

#[tokio::test]
async fn registration_deadline_includes_target_admission_and_leaves_other_packages_available() {
    let _guard = broker::test_lock().lock().await;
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
    let _running = broker::start(transport, temp.path().to_owned(), connected, false)
        .await
        .unwrap();
    let queued = tokio::spawn(queue_login(prepare_login(&root, "mail", false)));
    tokio::task::yield_now().await;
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
    queued.await.unwrap().unwrap();
    assert_eq!(expired, Err(AuthError("plugin_auth_timeout")));
    assert_eq!(
        available.expect("another plugin must not wait for this target"),
        Ok(None)
    );
}

#[tokio::test]
async fn queued_logout_survives_stale_receipts_and_precedes_relogin_only_for_its_owner() {
    let _guard = broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let transport = Transport::default();
    let owner = json!({"user_id":42});
    *transport.1.lock().unwrap() = Some(owner.clone());
    let _running = broker::start(
        transport.clone(),
        home.path().to_owned(),
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .unwrap();
    let scope = AuthorizationScope::capture();
    let target = ResolvedConnector {
        id: 42,
        root: home.path(),
        slug: "mail",
        scope: scope.clone(),
    };
    let (_keep, ticket) = watch::channel(());
    let first = outbox::Intent::new(&target, false, json!({"account_id":"alice"}));
    first.save(&scope, ticket.clone()).await.unwrap();
    let logout = outbox::Intent::new(&target, true, Value::Null);
    logout.save(&scope, ticket.clone()).await.unwrap();
    first.finish(&scope).await.unwrap();
    assert!(logout.current(&scope).await.unwrap());
    assert_eq!(
        outbox::revision(&scope, 42, "mail", true).await,
        Err(AuthError("plugin_auth_revocation_pending"))
    );
    assert_eq!(
        outbox::device_login(42, "mail").await.unwrap().login,
        Some(false)
    );
    *transport.1.lock().unwrap() = Some(json!({"user_id":43}));
    assert!(outbox::next(&AuthorizationScope::capture(), Vec::new())
        .await
        .unwrap()
        .is_none());
    assert_eq!(outbox::device_login(42, "mail").await.unwrap().login, None);
    *transport.1.lock().unwrap() = Some(owner);
    let next = outbox::Intent::new(&target, false, json!({"account_id":"bob"}));
    next.save(&scope, ticket).await.unwrap();
    logout.finish(&scope).await.unwrap();
    let pending = outbox::next(&scope, Vec::new()).await.unwrap().unwrap();
    assert_eq!(pending.revision, next.revision);
    assert!(pending.revoke_first);
    let device = outbox::device_login(42, "mail").await.unwrap();
    assert_eq!(device.login, Some(true));
    assert!(device.revoking);
    assert_eq!(pending.target["account_id"], "bob");
    assert_eq!(
        outbox::revision(&scope, 42, "mail", true).await,
        Err(AuthError("plugin_auth_revocation_pending"))
    );
    pending.revoked(&scope).await.unwrap();
    assert_eq!(
        outbox::revision(&scope, 42, "mail", true).await.unwrap(),
        Some(pending.revision)
    );
}
