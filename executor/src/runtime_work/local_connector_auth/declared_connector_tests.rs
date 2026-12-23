use super::*;

#[test]
fn an_explicit_connector_slug_must_match_the_declared_local_identity() {
    let manifest = json!({"name":"plugin", "connectors":[{
        "slug":"declared-local", "localAuth":{
            "kind":"browser_oauth", "health":["health"], "start":["login"],
            "tool":{"id":"cli","source":"bundled"}
        }
    }]});
    let declared = parse_local_auth_spec(&manifest, Some("declared-local")).unwrap();
    assert_eq!(declared.connector_slug, "declared-local");
    assert_eq!(declared.health, vec!["health"]);
    assert_eq!(declared.start, vec!["login"]);
    let error = match parse_local_auth_spec(&manifest, Some("plugin")) {
        Ok(_) => panic!("A plugin name cannot replace its declared connector slug"),
        Err(error) => error,
    };
    assert_eq!(error.code, "local_auth_missing");
}

#[cfg(unix)]
#[tokio::test]
async fn local_login_preserves_the_plugin_result_without_a_cloud_broker() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    fs::create_dir(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"name":"example","connectors":[{"slug":"mail","accountAuth":{},
            "localAuth":{"kind":"local_qr","health":["auth.sh","need_login"],
                "start":["auth.sh","error"],"poll":["auth.sh","ok"]}}]})
        .to_string(),
    )
    .unwrap();
    fs::write(root.join("auth.sh"), r#"printf '{"status":"%s"}' "$1""#).unwrap();
    let target = json!({"pluginKey":"example","connectorSlug":"mail","pluginRoot":root,
        "purpose":"local_with_sync","actionScope":"managed"});
    assert_eq!(
        health(target.clone()).await.unwrap()["status"],
        "need_login"
    );
    assert_eq!(start(target.clone()).await.unwrap()["status"], "error");
    let result = poll(target).await.unwrap();
    assert_eq!(result["status"], "ok");
    assert!(result.get("managedState").is_none());
    assert!(result.get("reasonCode").is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn device_login_distinguishes_a_denied_grant_from_an_inconclusive_probe() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    fs::create_dir(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"name":"example","connectors":[{"slug":"work","accountAuth":{
            "credentialType":"oauth2","localEnvironment":{"AUTH_HOME":{"type":"directory"}}},
            "localAuth":{"kind":"browser_oauth","health":["probe.sh"],"start":["login.sh"],
                "managedRecovery":{"sourceDirectoryEnvironment":"AUTH_HOME"}}}]})
        .to_string(),
    )
    .unwrap();
    let probe =
        |reply: Value| fs::write(root.join("probe.sh"), format!("echo '{reply}'\nexit 1")).unwrap();
    let mut target = json!({"pluginKey":"example","connectorSlug":"work","pluginRoot":root,
        "purpose":"local_with_sync","actionScope":"managed","preferLocalLogin":true});
    let mut denied = json!({"status":"error","code":"plugin_auth_device_not_granted",
        "managedState":"unavailable","probeOutcome":"confirmed","localAvailable":null});
    probe(denied.clone());
    let status = health(target.clone()).await.unwrap();
    assert_eq!(status["status"], "need_login");
    assert_eq!(status["managedState"], "disabled");
    assert_eq!(status["reasonCode"], "plugin_auth_device_not_granted");
    assert_eq!(status["actionScope"], "managed");
    target["reuseLocalAuth"] = json!(true);
    assert_eq!(start(target.clone()).await.unwrap(), status);

    denied["code"] = json!("plugin_auth_permission_denied");
    probe(denied.clone());
    assert_eq!(health(target.clone()).await.unwrap()["status"], "error");
    denied["code"] = json!("plugin_auth_backend_unavailable");
    denied["managedState"] = json!("unknown");
    denied["probeOutcome"] = json!("retryable_failure");
    probe(denied);
    let retry = start(target).await.unwrap();
    assert_eq!(retry["status"], "error");
    assert_eq!(retry["probeOutcome"], "retryable_failure");
}

#[cfg(unix)]
#[tokio::test]
async fn sync_rechecks_the_local_credential_and_rejects_isolated_recovery() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    fs::create_dir(root.join(".codex-plugin")).unwrap();
    let path = root.join(".codex-plugin/plugin.json");
    let mut manifest = json!({"name":"example","connectors":[{
        "slug":"mail","accountAuth":{"credentialType":"oauth2",
            "localEnvironment":{"AUTH_HOME":{"type":"directory"}}},
        "localAuth":{"kind":"local_qr","health":["auth.sh","ok"],
            "start":["auth.sh","need_scan"],"poll":["auth.sh","ok"]}
    }]});
    fs::write(&path, manifest.to_string()).unwrap();
    fs::write(root.join("auth.sh"), r#"printf '{"status":"%s"}' "$1""#).unwrap();
    let target = json!({"pluginKey":"example","connectorSlug":"mail","pluginRoot":root,
        "purpose":"local_with_sync","actionScope":"managed","reuseLocalAuth":true});
    let removal = MarketplaceRemoval::begin(root.canonicalize().unwrap()).unwrap();
    assert_eq!(
        start(target.clone()).await.unwrap_err().code,
        "marketplace_removal_in_progress"
    );
    drop(removal);
    assert_eq!(start(target.clone()).await.unwrap()["status"], "ok");
    let auth = &mut manifest["connectors"][0]["localAuth"];
    auth["health"][1] = json!("need_login");
    fs::write(&path, manifest.to_string()).unwrap();
    assert_eq!(start(target.clone()).await.unwrap()["status"], "need_login");
    let auth = &mut manifest["connectors"][0]["localAuth"];
    auth["kind"] = json!("browser_oauth");
    auth["managedRecovery"] = json!({"sourceDirectoryEnvironment":"AUTH_HOME"});
    fs::write(&path, manifest.to_string()).unwrap();
    assert_eq!(
        start(target.clone()).await.unwrap_err().code,
        "plugin_auth_invalid_request"
    );
    let mut local = target;
    local["purpose"] = json!("local");
    assert_eq!(health(local).await.unwrap()["status"], "need_login");

    // An ordinary, explicitly supported CLI login must work without a broker.
    let mut login = json!({"pluginKey":"example","connectorSlug":"mail","pluginRoot":root,
        "purpose":"managed_recovery","actionScope":"managed","preferLocalLogin":true});
    fs::write(
        root.join("auth.sh"),
        r#"printf '{"status":"need_login","localAvailable":false,"actionScope":"local"}'"#,
    )
    .unwrap();
    let result = health(login.clone()).await.unwrap();
    assert_eq!(result["actionScope"], "local");
    assert_eq!(result["status"], "need_login");
    let mut sync = login.clone();
    sync["purpose"] = json!("local_with_sync");
    sync["reuseLocalAuth"] = json!(true);
    assert_eq!(start(sync.clone()).await.unwrap()["status"], "need_login");
    fs::write(
        root.join("auth.sh"),
        r#"printf '{"status":"ok","localAvailable":true,"actionScope":"local"}'"#,
    )
    .unwrap();
    assert_eq!(start(sync.clone()).await.unwrap()["status"], "ok");
    sync["connectionId"] = json!("bound");
    assert_eq!(
        start(sync).await.unwrap_err().code,
        "plugin_auth_invalid_request"
    );
    login["accountId"] = json!("bound");
    assert!(!health(login)
        .await
        .is_ok_and(|result| result["actionScope"] == "local"));
}
