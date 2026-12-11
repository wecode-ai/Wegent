#[cfg(windows)]
use super::commands::plugin_command_for_platform;
use super::commands::{
    interpreter_script_path_with, plugin_command, powershell_command, resolve_program_for_platform,
    resolve_windows_powershell_program, same_canonical_file,
};
use super::*;
use std::env;

fn write_plugin_manifest(plugin_root: &Path) {
    fs::create_dir_all(plugin_root.join(".codex-plugin")).unwrap();
    fs::write(
        plugin_root.join(".codex-plugin/plugin.json"),
        r#"{"name":"desktop-e2e-plugin","version":"0.1.0"}"#,
    )
    .unwrap();
}

#[test]
fn force_nonblocking_poll_args() {
    let mut command = vec![
        "scripts/run-weibo-wiki.sh".to_owned(),
        "auth".to_owned(),
        "status".to_owned(),
        "--wait-seconds".to_owned(),
        "120".to_owned(),
    ];
    ensure_wait_seconds_zero(&mut command);
    assert_eq!(command.last().map(String::as_str), Some("0"));

    let mut missing = vec![
        "scripts/run.sh".to_owned(),
        "auth".to_owned(),
        "status".to_owned(),
    ];
    ensure_wait_seconds_zero(&mut missing);
    assert!(missing
        .windows(2)
        .any(|pair| pair == ["--wait-seconds", "0"]));
}

#[tokio::test]
async fn reuses_active_browser_auth_session_state() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let plugin_key = format!("plugin-{}", Uuid::new_v4());
    let connector_slug = "browser-auth".to_owned();
    let session_id = Uuid::new_v4().to_string();
    let state = Arc::new(tokio::sync::Mutex::new(browser_session_state(
        "waiting_browser",
        "Complete authorization in the browser",
        &session_id,
    )));
    let task = tokio::spawn(async { std::future::pending::<()>().await });
    browser_auth_sessions().lock().await.insert(
        session_id.clone(),
        BrowserAuthSession {
            plugin_key: plugin_key.clone(),
            connector_slug: connector_slug.clone(),
            marketplace_id: None,
            plugin_root: Some(root.clone()),
            target: browser_auth_target(&Value::Null),
            state,
            task,
        },
    );

    let state = {
        let sessions = browser_auth_sessions().lock().await;
        active_browser_auth_state(
            &sessions,
            &plugin_key,
            &connector_slug,
            Some(&root),
            None,
            &browser_auth_target(&Value::Null),
        )
        .unwrap()
        .expect("active session")
    };
    let reused = state.lock().await;

    assert_eq!(
        reused.get("sessionId").and_then(Value::as_str),
        Some(session_id.as_str())
    );
    {
        let sessions = browser_auth_sessions().lock().await;
        let session = sessions.get(&session_id).unwrap();
        let request = json!({"pluginKey":plugin_key,"connectorSlug":connector_slug});
        validate_session_identity(&request, session).unwrap();
        for (key, value) in [
            ("purpose", "managed_recovery"),
            ("actionScope", "managed"),
            ("accountId", "account-b"),
            ("connectionId", "connection-b"),
        ] {
            let mut different = request.clone();
            different[key] = json!(value);
            assert_eq!(
                validate_session_identity(&different, session)
                    .unwrap_err()
                    .code,
                "local_auth_session_mismatch"
            );
            assert!(
                matches!(active_browser_auth_state(&sessions, &plugin_key, &connector_slug, Some(&root), None, &browser_auth_target(&different)), Err(error) if error.code == "plugin_auth_source_busy")
            );
        }
        assert!(!session.task.is_finished());
    }
    let session = browser_auth_sessions()
        .lock()
        .await
        .remove(&session_id)
        .expect("inserted session");
    session.task.abort();
}

#[tokio::test]
async fn blocked_authorization_preparation_does_not_hold_the_session_registry() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let plugin = format!("preparing-{}", Uuid::new_v4());
    let payload = json!({"pluginKey":plugin,"connectorSlug":"browser-auth"});
    let spec = parse_local_auth_spec(
        &json!({"connectors":[{"slug":"browser-auth",
            "localAuth":{"kind":"browser_oauth","health":["missing"],"start":["missing"]}
        }]}),
        Some("browser-auth"),
    )
    .unwrap();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (finished, done) = tokio::sync::oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let preparation: browser_sessions::Preparation = Box::new(move |active, _cleanup| {
        Box::pin(crate::plugin_account_auth::authorization::blocking(
            move || {
                started.send(Arc::clone(&active)).unwrap();
                blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                assert!(!active.load(Ordering::Acquire));
                finished.send(()).unwrap();
                Err(crate::plugin_account_auth::AuthError(
                    "plugin_auth_execution_cancelled",
                ))
            },
        ))
    });
    let result = start_browser_auth_prepared(
        payload.clone(),
        root.clone(),
        spec.clone(),
        Some(preparation),
    )
    .await
    .unwrap();
    let active = tokio::time::timeout(Duration::from_secs(1), ready)
        .await
        .unwrap()
        .unwrap();
    let mut request = payload.clone();
    request["sessionId"] = result["sessionId"].clone();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), poll_browser_auth(&request))
            .await
            .unwrap()
            .unwrap()["status"],
        "preparing"
    );
    assert_eq!(
        start_browser_auth_prepared(payload.clone(), root.clone(), spec.clone(), None)
            .await
            .unwrap()["sessionId"],
        result["sessionId"]
    );
    let mut different = payload.clone();
    different["accountId"] = json!("another-account");
    assert_eq!(
        start_browser_auth_prepared(different, root.clone(), spec.clone(), None)
            .await
            .unwrap_err()
            .code,
        "plugin_auth_source_busy"
    );

    let peer_id = Uuid::new_v4().to_string();
    let peer_plugin = format!("peer-{}", Uuid::new_v4());
    browser_auth_sessions().lock().await.insert(
        peer_id.clone(),
        BrowserAuthSession {
            plugin_key: peer_plugin.clone(),
            connector_slug: "browser-auth".into(),
            marketplace_id: None,
            plugin_root: Some(root.clone()),
            target: browser_auth_target(&Value::Null),
            state: Arc::new(Mutex::new(browser_session_state(
                "waiting_browser",
                "",
                &peer_id,
            ))),
            task: tokio::spawn(std::future::pending()),
        },
    );
    let peer = json!({"pluginKey":peer_plugin,"connectorSlug":"browser-auth","sessionId":peer_id});
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), poll_browser_auth(&peer))
            .await
            .unwrap()
            .unwrap()["status"],
        "waiting_browser"
    );
    tokio::time::timeout(Duration::from_secs(1), cancel(peer))
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), cancel(request.clone()))
        .await
        .unwrap()
        .unwrap();
    assert!(!active.load(Ordering::Acquire));
    assert_eq!(
        poll_browser_auth(&request).await.unwrap_err().code,
        "local_auth_session_missing"
    );
    let (replacement_started, replacement_ready) = tokio::sync::oneshot::channel();
    let (release_replacement, replacement_blocked) = std::sync::mpsc::channel();
    let replacement: browser_sessions::Preparation = Box::new(move |active, _cleanup| {
        Box::pin(crate::plugin_account_auth::authorization::blocking(
            move || {
                replacement_started.send(Arc::clone(&active)).unwrap();
                replacement_blocked
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                assert!(!active.load(Ordering::Acquire));
                Err(crate::plugin_account_auth::AuthError(
                    "plugin_auth_execution_cancelled",
                ))
            },
        ))
    });
    let next = start_browser_auth_prepared(payload, root, spec, Some(replacement))
        .await
        .unwrap();
    let replacement_active = tokio::time::timeout(Duration::from_secs(1), replacement_ready)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(next["sessionId"], result["sessionId"]);
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(1), done)
        .await
        .unwrap()
        .unwrap();
    request["sessionId"] = next["sessionId"].clone();
    assert!(replacement_active.load(Ordering::Acquire));
    assert_eq!(
        poll_browser_auth(&request).await.unwrap()["status"],
        "preparing"
    );
    cancel(request).await.unwrap();
    release_replacement.send(()).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn marketplace_uninstall_uses_only_opted_in_connectors_from_the_installed_package() {
    use crate::plugin_account_auth::{broker, PluginAuthTransport};

    #[derive(Clone)]
    struct ScopedTransport;

    impl PluginAuthTransport for ScopedTransport {
        fn account_scope(&self) -> Option<Value> {
            Some(json!({"backendUrl":"https://backend.example","userId":1}))
        }

        fn exchange<'a>(
            &'a self,
            _: &'a str,
            _: Value,
            _: Duration,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send + 'a>>
        {
            Box::pin(async { Err("unexpected_managed_operation".into()) })
        }
    }

    let _env_lock = crate::test_env::lock();
    let _broker_lock = broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let _running = broker::start(
        ScopedTransport,
        home.path().to_owned(),
        Arc::new(AtomicBool::new(true)),
        false,
    )
    .await
    .unwrap();
    let package = tempfile::tempdir().unwrap();
    fs::write(
        package.path().join("logout.sh"),
        "#!/bin/sh\nrm -- \"$1\"\nprintf '{\"status\":\"ok\"}\\n'\n",
    )
    .unwrap();
    let connector = |slug, opted_in| {
        json!({"slug": slug, "localAuth": {
            "kind": "browser_oauth",
            "health": ["logout.sh"],
            "start": ["logout.sh"],
            "logout": ["logout.sh", slug],
            "logoutOnUninstall": opted_in,
        }})
    };
    for marker in ["clear-auth", "keep-auth"] {
        fs::write(package.path().join(marker), "authorized").unwrap();
    }
    let manifest = json!({"connectors": [
        connector("clear-auth", true),
        connector("keep-auth", false),
    ]});

    logout_before_plugin_uninstall(package.path(), &manifest).await;

    assert!(!package.path().join("clear-auth").exists());
    assert_eq!(
        fs::read_to_string(package.path().join("keep-auth")).unwrap(),
        "authorized"
    );
}

#[tokio::test]
async fn logout_with_explicit_root_preserves_same_name_session_at_another_root() {
    let home = tempfile::tempdir().unwrap();
    let first_root = home.path().join("first");
    let other_root = home.path().join("other");
    let plugin_key = format!("plugin-{}", Uuid::new_v4());
    let connector_slug = "browser-auth";
    let manifest = json!({"name": plugin_key, "connectors": [{
        "slug": connector_slug, "localAuth": {
            "kind": "browser_oauth", "health": ["auth.sh"], "start": ["auth.sh"]
        }
    }]});
    for root in [&first_root, &other_root] {
        write_plugin_manifest(root);
        fs::write(root.join(".codex-plugin/plugin.json"), manifest.to_string()).unwrap();
    }
    let request = |root: &Path| json!({"pluginKey": plugin_key, "connectorSlug": connector_slug, "pluginRoot": root});
    let mut ids = Vec::new();
    for root in [&first_root, &other_root] {
        let id = Uuid::new_v4().to_string();
        browser_auth_sessions().lock().await.insert(
            id.clone(),
            BrowserAuthSession {
                plugin_key: plugin_key.clone(),
                connector_slug: connector_slug.into(),
                marketplace_id: None,
                target: browser_auth_target(&Value::Null),
                plugin_root: Some(root.canonicalize().unwrap()),
                state: Arc::new(Mutex::new(browser_session_state(
                    "waiting_browser",
                    "",
                    &id,
                ))),
                task: tokio::spawn(std::future::pending()),
            },
        );
        ids.push(id);
    }

    assert_eq!(logout(request(&first_root)).await.unwrap()["status"], "ok");
    let mut first_poll = request(&first_root);
    first_poll["sessionId"] = json!(ids[0]);
    let mut other_poll = request(&other_root);
    other_poll["sessionId"] = json!(ids[1]);
    assert_eq!(
        poll(first_poll).await.unwrap_err().code,
        "local_auth_session_missing"
    );
    let unaffected = poll(other_poll.clone()).await;
    cancel(other_poll).await.unwrap();
    assert_eq!(unaffected.unwrap()["status"], "waiting_browser");
}

#[tokio::test]
async fn marketplace_uninstall_cancels_and_blocks_auth_only_in_that_market() {
    let home = tempfile::tempdir().unwrap();
    let cache = home.path().canonicalize().unwrap().join("plugins/cache");
    let plugin_key = format!("plugin-{}", Uuid::new_v4());
    let removing_market = cache.join("custom");
    let removed_package = removing_market.join(&plugin_key);
    let current_root = removed_package.join("10.0.0");
    let other_root = cache.join("other").join(&plugin_key).join("9.0.0");
    let connector_slug = "same-connector";
    let manifest = json!({
        "name": plugin_key,
        "connectors": [{
            "slug": connector_slug,
            "localAuth": {
                "kind": "browser_oauth",
                "start": ["auth.sh"],
                "health": ["auth.sh"]
            }
        }]
    });
    for root in [&current_root, &other_root] {
        write_plugin_manifest(root);
        fs::write(root.join(".codex-plugin/plugin.json"), manifest.to_string()).unwrap();
    }
    let payload = |root: &Path| {
        json!({
            "pluginKey": plugin_key,
            "connectorSlug": connector_slug,
            "pluginRoot": root
        })
    };
    let old_id = Uuid::new_v4().to_string();
    let other_id = Uuid::new_v4().to_string();
    let session = |id, root| BrowserAuthSession {
        plugin_key: plugin_key.clone(),
        connector_slug: connector_slug.into(),
        marketplace_id: None,
        plugin_root: Some(root),
        target: browser_auth_target(&Value::Null),
        state: Arc::new(Mutex::new(browser_session_state("waiting_browser", "", id))),
        task: tokio::spawn(std::future::pending()),
    };
    let old = session(&old_id, removed_package.join("9.0.0"));
    let old_task = old.task.abort_handle();
    {
        let mut sessions = browser_auth_sessions().lock().await;
        sessions.insert(old_id.clone(), old);
        sessions.insert(other_id.clone(), session(&other_id, other_root.clone()));
    }

    let active = {
        let sessions = browser_auth_sessions().lock().await;
        active_browser_auth_state(
            &sessions,
            &plugin_key,
            connector_slug,
            Some(&other_root),
            None,
            &browser_auth_target(&Value::Null),
        )
        .unwrap()
        .expect("the other market's session")
    };
    assert_eq!(active.lock().await["sessionId"], other_id);
    let _removal = MarketplaceRemoval::begin(removing_market.clone()).unwrap();
    assert!(MarketplaceRemoval::cleaning_marketplaces(home.path()).is_empty());
    _removal.begin_cleanup(home.path());
    _removal.begin_cleanup(home.path());
    assert_eq!(
        MarketplaceRemoval::cleaning_marketplaces(home.path()),
        ["custom"]
    );
    assert!(MarketplaceRemoval::cleaning_marketplaces(&other_root).is_empty());
    {
        let auth = marketplace_auth().lock().unwrap();
        for root in [&removing_market, &removed_package, &current_root] {
            assert_eq!(
                auth.check_removal(root).unwrap_err().code,
                "marketplace_removal_in_progress"
            );
        }
        for root in [&cache, &other_root, &cache.join("custom-peer")] {
            assert!(auth.check_removal(root).is_ok());
        }
    }
    cancel_marketplace_plugin_sessions(&removed_package).await;

    let blocked = start(payload(&current_root)).await.unwrap_err();
    assert_eq!(blocked.code, "marketplace_removal_in_progress");
    let unaffected = start(payload(&other_root)).await.unwrap();
    assert_eq!(unaffected["sessionId"], other_id);
    drop(_removal);
    assert!(MarketplaceRemoval::cleaning_marketplaces(home.path()).is_empty());

    let mut sessions = browser_auth_sessions().lock().await;
    assert!(!sessions.contains_key(&old_id));
    assert!(old_task.is_finished());
    let other = sessions
        .remove(&other_id)
        .expect("same-name session in the other marketplace");
    assert!(!other.task.is_finished());
    other.task.abort();
}

#[tokio::test]
async fn marketplace_uninstall_waits_for_qr_and_rejects_new_start_and_poll() {
    let home = tempfile::tempdir().unwrap();
    let cache = home.path().canonicalize().unwrap().join("plugins/cache");
    let market = cache.join("custom");
    let package = market.join("qr-plugin/1.0.0");
    let peer = cache.join("other/qr-plugin/1.0.0");
    write_plugin_manifest(&package);
    fs::create_dir_all(&peer).unwrap();
    let manifest = json!({"name": "qr-plugin", "connectors": [{
        "slug": "qr", "localAuth": {
            "kind": "local_qr", "start": ["auth.sh"], "poll": ["auth.sh"],
            "health": ["auth.sh"]
        }
    }]});
    fs::write(
        package.join(".codex-plugin/plugin.json"),
        manifest.to_string(),
    )
    .unwrap();
    let payload = json!({"pluginKey": "qr-plugin", "connectorSlug": "qr", "pluginRoot": package});

    let inflight = QrAuthOperation::begin(&package).unwrap();
    let other = QrAuthOperation::begin(&peer).unwrap();
    let removal = MarketplaceRemoval::begin(market).unwrap();
    for result in [start(payload.clone()).await, poll(payload).await] {
        assert_eq!(result.unwrap_err().code, "marketplace_removal_in_progress");
    }
    let drain = removal.wait_for_qr_auth(tokio::time::Instant::now() + Duration::from_secs(2));
    tokio::pin!(drain);
    assert!(futures_util::poll!(&mut drain).is_pending());
    drop(inflight);
    drain.await.unwrap();
    drop(other);
}

#[test]
fn reject_absolute_and_parent_paths() {
    assert!(validate_relative_arg("scripts/run.sh").is_ok());
    assert!(validate_relative_arg("/tmp/evil").is_err());
    assert!(validate_relative_arg("../escape").is_err());
}

#[test]
fn shell_script_command_uses_sh_with_unchanged_arguments() {
    let command = plugin_command(
        Path::new("plugin with spaces/scripts/local-auth.sh"),
        &["login".to_owned(), "中文".to_owned()],
    )
    .unwrap();
    let command = command.as_std();
    assert_eq!(command.get_program(), "sh");
    assert_eq!(
        command.get_args().collect::<Vec<_>>(),
        ["plugin with spaces/scripts/local-auth.sh", "login", "中文"]
    );
}

#[test]
fn powershell_command_uses_process_scoped_execution_policy_bypass() {
    let command = powershell_command(
        Path::new("plugin with spaces/scripts/local-auth.ps1"),
        &["login".to_owned(), "中文".to_owned()],
        Path::new("pwsh"),
    );
    let command = command.as_std();
    assert_eq!(command.get_program(), "pwsh");
    assert_eq!(
        command.get_args().collect::<Vec<_>>(),
        [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            "plugin with spaces/scripts/local-auth.ps1",
            "login",
            "中文"
        ]
    );
}

#[test]
fn interpreter_script_path_strips_windows_verbatim_prefix_only_when_verified() {
    let drive = Path::new(r"\\?\C:\Users\demo\.wegent\plugins\sina-email\scripts\local-auth.ps1");
    assert_eq!(
        interpreter_script_path_with(drive, |_, _| true),
        PathBuf::from(r"C:\Users\demo\.wegent\plugins\sina-email\scripts\local-auth.ps1")
    );
    assert_eq!(
        interpreter_script_path_with(drive, |_, _| false),
        drive.to_path_buf()
    );

    let unc = Path::new(r"\\?\UNC\server\share\plugins\sina-email\scripts\local-auth.ps1");
    assert_eq!(
        interpreter_script_path_with(unc, |_, _| true),
        PathBuf::from(r"\\server\share\plugins\sina-email\scripts\local-auth.ps1")
    );

    for unnormalized in [
        r"\\?\C:\Users\demo\plugin.\scripts\local-auth.ps1",
        r"\\?\C:\Users\demo\plugin \scripts\local-auth.ps1",
        r"\\?\C:\Users\demo\..\scripts\local-auth.ps1",
    ] {
        let path = Path::new(unnormalized);
        assert_eq!(
            interpreter_script_path_with(path, |_, _| {
                panic!("normalized-sensitive path must keep verbatim prefix without lookup")
            }),
            path.to_path_buf()
        );
    }

    let temp = tempfile::tempdir().unwrap();
    let first = temp.path().join("first.ps1");
    let second = temp.path().join("second.ps1");
    fs::write(&first, "Write-Output ok").unwrap();
    fs::write(&second, "Write-Output other").unwrap();
    assert!(same_canonical_file(&first, &first));
    assert!(!same_canonical_file(&first, &second));
    assert!(!same_canonical_file(
        &first,
        &temp.path().join("missing.ps1")
    ));

    // Unverified synthetic verbatim paths stay untouched instead of pointing elsewhere.
    let unverified = powershell_command(drive, &["login".to_owned()], Path::new("pwsh"));
    assert_eq!(
        unverified.as_std().get_args().collect::<Vec<_>>(),
        [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            r"\\?\C:\Users\demo\.wegent\plugins\sina-email\scripts\local-auth.ps1",
            "login",
        ]
    );
}

#[test]
fn windows_powershell_prefers_pwsh_from_path() {
    let temp = tempfile::tempdir().unwrap();
    let tools = temp.path().join("tools");
    let system_root = temp.path().join("Windows");
    fs::create_dir_all(&tools).unwrap();
    fs::write(tools.join("pwsh.exe"), "").unwrap();
    let windows_powershell = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    fs::create_dir_all(windows_powershell.parent().unwrap()).unwrap();
    fs::write(&windows_powershell, "").unwrap();

    assert_eq!(
        resolve_windows_powershell_program(std::slice::from_ref(&tools), Some(&system_root))
            .unwrap(),
        tools.join("pwsh.exe").canonicalize().unwrap()
    );
}

#[test]
fn windows_powershell_makes_relative_path_entry_absolute() {
    let current_dir = env::current_dir().unwrap();
    let temp = tempfile::tempdir_in(&current_dir).unwrap();
    let relative_temp = temp.path().strip_prefix(&current_dir).unwrap();
    let tools = relative_temp.join("tools");
    let pwsh = tools.join("pwsh.exe");
    fs::create_dir_all(&tools).unwrap();
    fs::write(&pwsh, "").unwrap();

    assert!(tools.is_relative());
    assert_eq!(
        resolve_windows_powershell_program(&[tools], None).unwrap(),
        pwsh.canonicalize().unwrap()
    );
}

#[test]
fn windows_powershell_falls_back_to_system_51() {
    let temp = tempfile::tempdir().unwrap();
    let system_root = temp.path().join("Windows");
    let windows_powershell = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    fs::create_dir_all(windows_powershell.parent().unwrap()).unwrap();
    fs::write(&windows_powershell, "").unwrap();

    assert_eq!(
        resolve_windows_powershell_program(&[], Some(&system_root)).unwrap(),
        windows_powershell
    );
}

#[test]
fn windows_powershell_reports_clear_error_when_unavailable() {
    let temp = tempfile::tempdir().unwrap();
    let error = resolve_windows_powershell_program(&[], Some(temp.path())).unwrap_err();

    assert_eq!(error.code, "local_auth_powershell_missing");
    assert!(error.message.contains("PowerShell 7"));
    assert!(error.message.contains("PowerShell 5.1"));
}

#[cfg(windows)]
#[tokio::test]
async fn windows_system_powershell_runs_local_auth_lifecycle_without_pwsh() {
    let temp = tempfile::tempdir().unwrap();
    let plugin_root = temp.path().join("plugin");
    let scripts = plugin_root.join("scripts");
    let executor_home = temp.path().join("executor-home");
    fs::create_dir_all(&scripts).unwrap();
    fs::create_dir_all(&executor_home).unwrap();
    let plugin_root = canonical_plugin_root(&plugin_root).unwrap();
    write_plugin_manifest(&plugin_root);
    fs::write(scripts.join("local-auth.sh"), "#!/bin/sh\n").unwrap();
    fs::write(
        scripts.join("helper.ps1"),
        r#"param([string]$Marker, [string]$Action)
switch ($Action) {
  'health' {
    if (Test-Path -LiteralPath $Marker -PathType Leaf) {
      Write-Output '{"status":"ok"}'
    } else {
      Write-Output '{"status":"need_login"}'
    }
  }
  'login' {
    Set-Content -LiteralPath $Marker -Value 'ready'
    Write-Output '{"status":"ok"}'
  }
  'logout' {
    Remove-Item -LiteralPath $Marker -Force -ErrorAction SilentlyContinue
    Write-Output '{"status":"ok"}'
  }
  'probe' {
    Write-Output '{"status":"ok"}'
  }
}
"#,
    )
    .unwrap();
    fs::write(
        scripts.join("local-auth.ps1"),
        r#"param([string]$Action = 'health')
$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'helper.ps1'
$marker = if ($Action -eq 'probe') { '' } else { Join-Path $env:WEGENT_EXECUTOR_HOME 'windows-powershell-51-auth' }
& $runner -Marker $marker -Action $Action
"#,
    )
    .unwrap();

    let system_root = env::var_os("SystemRoot")
        .or_else(|| env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let program =
        resolve_program_for_platform(&plugin_root, "scripts/local-auth.sh", true).unwrap();

    for (action, expected_status) in [
        ("health", "need_login"),
        ("login", "ok"),
        ("health", "ok"),
        ("logout", "ok"),
    ] {
        let mut command = plugin_command_for_platform(
            &program,
            &[action.to_owned()],
            true,
            &[],
            Some(&system_root),
        )
        .unwrap();
        assert_eq!(
            command.as_std().get_program(),
            system_root
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        );
        let file_arg = command
            .as_std()
            .get_args()
            .nth(5)
            .unwrap()
            .to_string_lossy();
        assert!(
            !file_arg.starts_with(r"\\?\"),
            "unexpected verbatim -File arg: {file_arg}"
        );
        let output = command
            .current_dir(&plugin_root)
            .env("WEGENT_EXECUTOR_HOME", &executor_home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "Windows PowerShell local-auth {action} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            result.get("status").and_then(Value::as_str),
            Some(expected_status)
        );
    }

    let prepared = run_plugin_command(
        &plugin_root,
        &["scripts/local-auth.sh".to_owned(), "probe".to_owned()],
        None,
        15,
    )
    .await
    .unwrap();
    assert_eq!(prepared.get("status").and_then(Value::as_str), Some("ok"));
}

#[test]
fn windows_resolves_shell_manifest_entry_to_powershell_sibling() {
    let temp = tempfile::tempdir().unwrap();
    let scripts = temp.path().join("scripts");
    fs::create_dir_all(&scripts).unwrap();
    let shell = scripts.join("local-auth.sh");
    let powershell = scripts.join("local-auth.ps1");
    fs::write(&shell, "#!/bin/sh").unwrap();
    fs::write(&powershell, "Write-Output ok").unwrap();

    assert_eq!(
        resolve_program_for_platform(temp.path(), "scripts/local-auth.sh", true).unwrap(),
        powershell
    );
    assert_eq!(
        resolve_program_for_platform(temp.path(), "scripts/local-auth.sh", false).unwrap(),
        shell
    );
}

#[test]
fn normalize_ok_status() {
    let spec = LocalAuthSpec {
        connector_slug: "test".into(),
        account_auth: false,
        auth_definition: Value::Null,
        managed_recovery_environment: None,
        kind: "local_qr".to_owned(),
        health: vec![],
        start: vec![],
        poll: vec![],
        logout: vec![],
        qr_field: "qr_path".to_owned(),
        status_field: "status".to_owned(),
        ok_values: vec!["ok".to_owned()],
        timeout_seconds: 45,
        tool: None,
    };
    let result = normalize_status_response(&json!({"status": "ok", "hint": "ready"}), &spec, None);
    assert_eq!(result.get("status").and_then(Value::as_str), Some("ok"));
    assert_eq!(result.get("rawStatus").and_then(Value::as_str), Some("ok"));
    let recovering = normalize_status_response(
        &json!({"status":"recovering","localAvailable":true,"managedState":"recovering", "probeOutcome":"confirmed","account_id":"fixture:1","connection_id":"connection", "credential_expires_at":123,"credential":"must-stay-native"}),
        &spec,
        None,
    );
    assert_eq!(recovering["status"], "recovering");
    assert_eq!(recovering["localAvailable"], true);
    assert_eq!(recovering["accountId"], "fixture:1");
    assert_eq!(recovering["credentialExpiresAt"], 123);
    assert!(recovering.get("credential").is_none());
}

fn active_plugin_configuration() -> Value {
    json!({"config":{"plugins":{"demo@wework-personal":{"enabled":true}}}})
}

fn write_auth_plugin(root: &Path, auth: bool) {
    fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    let connectors = if auth {
        json!([{"slug":"account","localAuth":{
            "kind":"browser_oauth","health":["health"],"start":["login"]
        }}])
    } else {
        json!([])
    };
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"name":"demo","connectors":connectors}).to_string(),
    )
    .unwrap();
}

#[test]
fn resolve_plugin_root_uses_current_installation_including_downgrades() {
    let home = tempfile::tempdir().unwrap();
    let cache = home.path().join("plugins/cache/wework-personal/demo");
    for version in ["0.1.9", "0.1.10"] {
        write_auth_plugin(&cache.join(version), true);
    }
    let payload =
        json!({"pluginKey":"demo","marketplaceId":"wework-personal","connectorSlug":"account"});
    for current in ["0.1.10", "0.1.9"] {
        let (root, spec) = resolution::resolve_registered_request(
            &payload,
            &active_plugin_configuration(),
            home.path(),
        )
        .unwrap();
        assert_eq!(root, cache.join(current).canonicalize().unwrap());
        assert_eq!(spec.connector_slug, "account");
        if current == "0.1.10" {
            fs::remove_dir_all(cache.join(current)).unwrap();
        }
    }
    let mut configuration = active_plugin_configuration();
    configuration["config"]["plugins"]["demo@other-market"] = json!({"enabled": true});
    write_auth_plugin(
        &home.path().join("plugins/cache/other-market/demo/local"),
        true,
    );
    assert_eq!(
        resolution::resolve_registered_request(&payload, &configuration, home.path())
            .unwrap()
            .0,
        cache.join("0.1.9").canonicalize().unwrap()
    );
    assert!(resolution::resolve_registered_request(
        &json!({"pluginKey":"demo"}),
        &configuration,
        home.path()
    )
    .unwrap_err()
    .message
    .contains("ambiguous"));
}

#[test]
fn current_installation_without_auth_cannot_use_a_retained_package() {
    let home = tempfile::tempdir().unwrap();
    let cache = home.path().join("plugins/cache/wework-personal/demo");
    write_auth_plugin(&cache.join("0.1.9"), true);
    write_auth_plugin(&cache.join("0.1.10"), false);
    let payload =
        json!({"pluginKey":"demo","marketplaceId":"wework-personal","connectorSlug":"account"});
    let result = resolution::resolve_registered_request(
        &payload,
        &active_plugin_configuration(),
        home.path(),
    );
    assert_eq!(result.unwrap_err().code, "local_auth_missing");
}

#[test]
fn current_local_source_and_disabled_installation_remain_manageable() {
    let home = tempfile::tempdir().unwrap();
    let source = home.path().join("plugins/cache/wework-personal/demo/local");
    write_auth_plugin(&source, true);
    let mut configuration = active_plugin_configuration();
    configuration["config"]["plugins"]["demo@wework-personal"]["enabled"] = json!(false);
    let payload = json!({"pluginKey":"demo","marketplaceId":"wework-personal"});
    let (root, _) =
        resolution::resolve_registered_request(&payload, &configuration, home.path()).unwrap();
    assert_eq!(root, source.canonicalize().unwrap());
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(source.join(".codex-plugin/plugin.json")).unwrap())
            .unwrap();
    manifest["name"] = json!("Demo Tool");
    fs::write(
        source.join(".codex-plugin/plugin.json"),
        manifest.to_string(),
    )
    .unwrap();
    let mut displayed =
        json!({"config":{"plugins":{"demo-tool@wework-personal":{"enabled":false}}}});
    let displayed_cache = home.path().join("plugins/cache/wework-personal/demo-tool");
    fs::create_dir_all(&displayed_cache).unwrap();
    fs::rename(&source, displayed_cache.join("local")).unwrap();
    assert!(resolution::resolve_registered_request(
        &json!({"pluginKey":"demo-tool"}),
        &displayed,
        home.path()
    )
    .is_ok());
    displayed["config"]["plugins"] = json!({});
    assert!(resolution::resolve_registered_request(
        &json!({"pluginKey":"demo-tool"}),
        &displayed,
        home.path()
    )
    .is_err());
}

#[test]
fn reject_unsafe_plugin_key() {
    for key in ["../escape", "/tmp/evil"] {
        let payload = json!({"pluginKey":key,"marketplaceId":"wework-personal"});
        let result = resolution::resolve_registered_request(
            &payload,
            &active_plugin_configuration(),
            Path::new("/unused"),
        );
        assert_eq!(result.unwrap_err().code, "bad_request");
    }
}

#[test]
fn shared_managed_recovery_declarations_match_publishers() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../shared/protocol/plugin_managed_recovery_cases.json"
    )))
    .unwrap();
    for case in cases {
        let mut connector = json!({"slug":"test", "localAuth":{
            "kind":case["kind"], "health":["auth.py","health"], "start":["auth.py","start"], "poll":["auth.py","poll"],
            }, "accountAuth":{"credentialType":case["credentialType"]}});
        if let Some(value) = case.get("managedRecovery") {
            connector["localAuth"]["managedRecovery"] = value.clone();
        }
        if case["directory"] == true {
            connector["accountAuth"]["localEnvironment"] = json!({"AUTH_DIR":{"type":"directory"}});
        }
        let result = spec::parse_local_auth_connector(&connector);
        assert_eq!(result.is_ok(), case["valid"] == true, "{}", case["name"]);
        if let Ok(spec) = result {
            assert_eq!(
                spec.managed_recovery_environment.as_deref(),
                case["managedRecovery"]["sourceDirectoryEnvironment"].as_str()
            );
        }
    }
}

#[test]
fn completed_managed_login_returns_a_terminal_retryable_result_until_cloud_is_ready() {
    for target in [
        json!({"purpose":"local","actionScope":"managed"}),
        json!({"purpose":"managed_recovery","actionScope":"local"}),
    ] {
        assert!(is_local_auth(&target));
        assert!(!is_managed_auth(&target));
        assert_eq!(browser_auth_target(&target)["purpose"], "local");
    }
    for target in [
        json!({"purpose":"managed_recovery"}),
        json!({"actionScope":"managed"}),
        json!({"purpose":"managed_recovery","actionScope":"managed"}),
    ] {
        assert!(!is_local_auth(&target));
        assert!(is_managed_auth(&target));
        assert_eq!(browser_auth_target(&target)["purpose"], "managed_recovery");
    }
    assert!(!is_local_auth(&json!({})));
    assert!(!is_managed_auth(&json!({})));
    assert_eq!(browser_auth_target(&json!({}))["purpose"], "local");
    for status in [
        "need_login",
        "recovering",
        "waiting_source",
        "refreshing",
        "refresh_required",
    ] {
        let response = completed_managed_result(
            json!({"status":status,"managedState":"recovering","reasonCode":"plugin_auth_recovery_pending"}),
        );
        assert_eq!(response["status"], "error");
        assert_eq!(response["managedState"], "recovering");
        assert_eq!(response["retryable"], true);
        assert_eq!(response["localAvailable"], true);
        assert_eq!(response["actionScope"], "managed");
        assert_eq!(response["probeOutcome"], "retryable_failure");
    }
    assert_eq!(
        completed_managed_result(json!({"status":"ok"}))["status"],
        "ok"
    );
}
