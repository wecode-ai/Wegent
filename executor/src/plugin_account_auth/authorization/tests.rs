use super::*;

#[tokio::test(flavor = "current_thread")]
async fn same_target_file_lock_waiters_leave_capacity_for_another_plugin() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let directory = tempfile::tempdir().unwrap();
    let locked_path = directory.path().join("attempts/42-mail.json");
    let locked = lock_attempt(&locked_path).unwrap();
    // A concurrent fork can keep the same open file description after activation.
    #[cfg(unix)]
    let inherited = locked.0.try_clone().unwrap();
    let mut pending = Vec::new();
    let mut queued = Vec::new();
    for _ in 0..4 {
        let expected = Disconnection {
            scope: AuthorizationScope::capture(),
            directory: directory.path().to_owned(),
            name: "42-mail.json".into(),
            generation: String::new(),
        };
        let (started, ready) = tokio::sync::oneshot::channel();
        queued.push(ready);
        pending.push(tokio::spawn(async move {
            started.send(()).unwrap();
            disconnect(Some(expected)).await
        }));
    }
    for ready in queued {
        ready.await.unwrap();
    }
    let other = Disconnection {
        scope: AuthorizationScope::capture(),
        directory: directory.path().to_owned(),
        name: "43-calendar.json".into(),
        generation: String::new(),
    };
    let progress =
        tokio::time::timeout(std::time::Duration::from_secs(1), disconnect(Some(other))).await;
    drop(locked);
    let finished = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        for task in pending {
            assert!(task.await.unwrap().unwrap());
        }
    })
    .await;
    #[cfg(unix)]
    drop(inherited);
    finished
        .expect("same-target waiters must proceed when the authorization owner releases the lock");
    assert!(progress
        .expect("one plugin's file lock must not consume all disk admission")
        .unwrap());
}

#[tokio::test]
async fn activation_retires_the_source_before_slow_recursive_cleanup() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let release = cleanup::pause().await;
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("plugin");
    fs::create_dir_all(&root).unwrap();
    let scope = json!({"backend_url":"https://backend.example","user_id":42});
    let directory = directory(home.path(), &scope);
    let context = json!({"attempt_id":"a".repeat(64),"account_id":"account"});
    let path = directory.join("attempts/42-mail.json");
    let source = directory.join("sources").join("a".repeat(64));
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("credential"), b"fixture").unwrap();
    write(
        &path,
        &Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "transferring".into(),
        },
    )
    .unwrap();
    let package = PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        checksum: "unused".into(),
        auth_definition: Value::Null,
    };
    let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"new-connection","account_id":"account","revision":2,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();
    let state = MigrationState::load(home.path(), Some(scope), &package, &root)
        .await
        .unwrap();
    let completed = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        state.activate(&connection),
    )
    .await;
    let retired = directory.join("retired").join("a".repeat(64));
    let isolated = !source.exists() && !path.exists() && retired.exists();
    let binding = read_binding(&directory.join("bindings/42-mail.json")).unwrap();
    let lock_available = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .unwrap()
        .try_lock_exclusive()
        .is_ok();
    release.send(()).unwrap();
    completed
        .expect("activation must not await recursive cleanup")
        .unwrap();
    assert!(
        isolated,
        "retired sources must be isolated durably before cleanup runs"
    );
    assert_eq!(binding.unwrap()["connection_id"], "new-connection");
    assert!(lock_available);
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while retired.exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the bounded remover must collect the retired source");
}

#[derive(Clone)]
struct ScopedTransport;

impl crate::plugin_account_auth::PluginAuthTransport for ScopedTransport {
    fn account_scope(&self) -> Option<Value> {
        Some(json!({"backend_url":"https://backend.example","user_id":42}))
    }

    fn exchange<'a>(
        &'a self,
        _: &'a str,
        _: Value,
        _: std::time::Duration,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send + 'a>>
    {
        Box::pin(async { Ok(json!({"success":true,"packages":[],"migrations":[]})) })
    }
}

#[tokio::test]
async fn an_old_browser_callback_and_proof_stay_cancelled_when_the_same_owner_returns() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let running = crate::plugin_account_auth::broker::start(
        ScopedTransport,
        home.path().to_owned(),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        false,
    )
    .await
    .unwrap();
    let scope = AuthorizationScope::capture();
    let directory = directory(home.path(), scope.account.as_ref().unwrap());
    let path = directory.join("attempts/42-mail.json");
    let context = json!({"attempt_id":"a".repeat(64),"account_id":"account"});
    write(
        &path,
        &Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "authorizing".into(),
        },
    )
    .unwrap();
    let old_proof = proof(&context, &path, &scope).unwrap();
    old_proof.ensure_target(42, "mail").unwrap();
    for (id, slug) in [(43, "mail"), (42, "other")] {
        assert_eq!(
            old_proof.ensure_target(id, slug),
            Err(AuthError("plugin_auth_execution_cancelled"))
        );
    }
    let attempt = AuthorizationAttempt {
        context,
        directory,
        path: path.clone(),
        resumed: false,
        cleanup: None,
        scope,
    };
    let (owner, _) = crate::plugin_account_auth::broker::authorization_epoch().unwrap();
    owner.clear_owner();
    owner.clear_owner();
    let result = json!({"oauth_ready":true,"attempt_id":"a".repeat(64),"account_id":"account"});
    assert!(matches!(
        authorized_at(&attempt, &result, &|| Ok(())),
        Err(AuthError("plugin_auth_execution_cancelled"))
    ));
    assert_eq!(
        old_proof.ensure_current(),
        Err(AuthError("plugin_auth_execution_cancelled"))
    );
    assert_eq!(read_attempt(&path).unwrap().unwrap().phase, "authorizing");
    // An already-authorized persisted attempt can explicitly resume in a new runtime epoch.
    let mut persisted = read_attempt(&path).unwrap().unwrap();
    persisted.phase = "authorized".into();
    write(&path, &persisted).unwrap();
    assert_eq!(
        mark_login(42, "mail", AuthorizationScope::capture(), None).await,
        Err(AuthError("plugin_auth_source_busy"))
    );
    let resumed = AuthorizationAttempt {
        context: persisted.context,
        directory: attempt.directory.clone(),
        path,
        resumed: true,
        cleanup: None,
        scope: AuthorizationScope::capture(),
    };
    assert!(resumed
        .resumed_proof()
        .unwrap()
        .unwrap()
        .ensure_current()
        .is_ok());
    drop(running);
}

#[test]
fn delayed_logout_preserves_a_new_attempt_even_after_it_has_activated() {
    for active in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let directory = home.path().to_owned();
        let name = "42-mail.json".to_owned();
        let attempt_path = directory.join("attempts").join(&name);
        let source = directory.join("sources").join("b".repeat(64));
        fs::create_dir_all(&source).unwrap();
        let binding = directory.join("bindings").join(&name);
        write(&binding, &json!({"account_id":"new","connection_id":"new"})).unwrap();
        if active {
            write(
                &attempt_path,
                &Attempt {
                    context: json!({"attempt_id":"b".repeat(64)}),
                    auth_definition: Value::Null,
                    phase: "authorizing".into(),
                },
            )
            .unwrap();
        }
        let lock = lock_attempt(&attempt_path).unwrap();
        write_generation(&lock, &"b".repeat(64)).unwrap();
        drop(lock);
        let expected = Disconnection {
            scope: AuthorizationScope::capture(),
            directory,
            name,
            generation: "a".repeat(64),
        };
        assert!(!disconnect_at(&expected, &|| Ok(())).unwrap());
        assert!(binding.exists());
        assert!(source.exists());
        assert_eq!(attempt_path.exists(), active);
    }
}

#[test]
fn logout_rechecks_its_original_owner_after_obtaining_the_target_lock() {
    let home = tempfile::tempdir().unwrap();
    let name = "42-mail.json".to_owned();
    let binding = home.path().join("bindings").join(&name);
    write(&binding, &json!({"account_id":"new","connection_id":"new"})).unwrap();
    let expected = Disconnection {
        scope: AuthorizationScope::capture(),
        directory: home.path().to_owned(),
        name,
        generation: String::new(),
    };
    let checks = std::cell::Cell::new(0);
    assert_eq!(
        disconnect_at(&expected, &|| {
            checks.set(checks.get() + 1);
            if checks.get() == 1 {
                Ok(())
            } else {
                Err(AuthError("plugin_auth_execution_cancelled"))
            }
        }),
        Err(AuthError("plugin_auth_execution_cancelled"))
    );
    assert!(binding.exists());
}

#[tokio::test]
async fn released_logout_clears_late_enrollment_but_preserves_a_new_login() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let _running = crate::plugin_account_auth::broker::start(
        ScopedTransport,
        home.path().to_owned(),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        false,
    )
    .await
    .unwrap();
    let root = home.path().join("plugin");
    fs::create_dir_all(&root).unwrap();
    let scope = AuthorizationScope::capture();
    let binding =
        directory(home.path(), scope.account.as_ref().unwrap()).join("bindings/42-mail.json");
    let package = PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        checksum: "unused".into(),
        auth_definition: Value::Null,
    };
    let enrollment = || MigrationState::load(home.path(), scope.account.clone(), &package, &root);
    let logout = || prepare_disconnect(42, "mail", scope.clone());
    let login = || mark_login(42, "mail", scope.clone(), None);
    let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"old-connection","account_id":"account","revision":2,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();

    login().await.unwrap();
    let pending = enrollment().await.unwrap();
    let expected = logout().await.unwrap();
    let (sender, cancelled) = tokio::sync::watch::channel(());
    drop(sender);
    assert_eq!(
        mark_login(42, "mail", scope.clone(), Some(cancelled)).await,
        Err(AuthError("plugin_auth_execution_cancelled"))
    );
    pending.activate(&connection).await.unwrap();
    assert!(binding.exists());
    assert!(disconnect(expected).await.unwrap());
    assert!(!binding.exists());

    // A first automatic sync can also start while logout is in flight.
    let expected = logout().await.unwrap();
    let delayed = enrollment().await.unwrap();
    assert!(disconnect(expected).await.unwrap());
    delayed.activate(&connection).await.unwrap();
    assert!(!binding.exists());

    let expected = logout().await.unwrap();
    let previous = enrollment().await.unwrap();
    login().await.unwrap();
    let current = enrollment().await.unwrap();
    let mut newer = connection.clone();
    newer.id = "new-connection".into();
    current.activate(&newer).await.unwrap();
    previous.activate(&connection).await.unwrap();
    assert!(!disconnect(expected).await.unwrap());
    assert_eq!(
        read_binding(&binding).unwrap().unwrap()["connection_id"],
        "new-connection"
    );
}

#[test]
fn registered_binding_completes_even_when_root_projection_is_ambiguous() {
    let home = tempfile::tempdir().unwrap();
    let scope = json!({"backend_url":"https://backend.example", "user_id":42});
    let root = home.path().join("plugin");
    fs::create_dir_all(&root).unwrap();
    project_root(home.path(), &scope, &root, 99).unwrap();
    let directory = directory(home.path(), &scope);
    let path = directory.join("attempts/42-mail.json");
    let context = json!({"attempt_id":"a".repeat(64), "account_id":"account"});
    let source = directory.join("sources").join("a".repeat(64));
    fs::create_dir_all(&source).unwrap();
    write(
        &path,
        &Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "transferring".into(),
        },
    )
    .unwrap();
    let package = PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        checksum: "unused".into(),
        auth_definition: Value::Null,
    };
    let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"connection", "account_id":"account", "revision":1,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();
    activate(
        home.path(),
        Some(scope.clone()),
        &package,
        &connection,
        &root,
        Some(&context),
        "",
    )
    .unwrap();
    assert!(!path.exists());
    assert!(!source.exists());
    let binding: Value =
        serde_json::from_slice(&fs::read(directory.join("bindings/42-mail.json")).unwrap())
            .unwrap();
    assert_eq!(binding["connection_id"], "connection");
    assert_eq!(
        project_root(home.path(), &scope, &root, 42),
        Err(AuthError("plugin_auth_invalid_package"))
    );
}

#[test]
fn definitive_export_rejection_releases_an_atomically_retired_unstaged_source() {
    let home = tempfile::tempdir().unwrap();
    let scope = json!({"backend_url":"https://backend.example", "user_id":42});
    let directory = directory(home.path(), &scope);
    let path = directory.join("attempts/42-gitlab.json");
    let source = directory.join("sources").join("a".repeat(64));
    let package = PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "gitlab".into(),
        checksum: "unused".into(),
        auth_definition: Value::Null,
    };
    let context = json!({"attempt_id":"a".repeat(64), "account_id":"gitlab.example:42"});
    fs::create_dir_all(&source).unwrap();
    let mut attempt = Attempt {
        context: context.clone(),
        auth_definition: Value::Null,
        phase: "authorized".into(),
    };
    write(&path, &attempt).unwrap();
    export_rejected(
        home.path(),
        Some(scope.clone()),
        &package,
        Some(&context),
        AuthError("plugin_auth_provider_unavailable"),
    )
    .unwrap();
    assert!(path.is_file());
    assert!(source.is_dir());
    sending_credentials(home.path(), Some(scope.clone()), &package, Some(&context)).unwrap();
    export_rejected(
        home.path(),
        Some(scope.clone()),
        &package,
        Some(&context),
        AuthError("plugin_auth_invalid_credential"),
    )
    .unwrap();
    assert!(!path.exists());
    assert!(!source.exists());
    fs::create_dir_all(&source).unwrap();
    attempt.phase = "authorized".into();
    write(&path, &attempt).unwrap();
    export_rejected(
        home.path(),
        Some(scope),
        &package,
        Some(&context),
        AuthError("plugin_auth_invalid_credential"),
    )
    .unwrap();
    assert!(!path.exists());
    assert!(!source.exists());
}

#[tokio::test(flavor = "current_thread")]
async fn attempt_drop_defers_contended_cleanup_without_blocking_runtime() {
    let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let directory = home.path().to_owned();
    let path = directory.join("attempts/42-gitlab.json");
    let context = json!({"attempt_id":"a".repeat(64)});
    let source = directory.join("sources").join("a".repeat(64));
    fs::create_dir_all(&source).unwrap();
    write(
        &path,
        &Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "authorizing".into(),
        },
    )
    .unwrap();
    let lock = lock_attempt(&path).unwrap();
    let (release, blocked) = std::sync::mpsc::channel();
    let unlock = std::thread::spawn(move || {
        let signalled = blocked
            .recv_timeout(std::time::Duration::from_secs(5))
            .is_ok();
        drop(lock);
        signalled
    });
    let attempt = AuthorizationAttempt {
        context,
        directory,
        path: path.clone(),
        resumed: false,
        cleanup: Some(reserve_cleanup().await.unwrap()),
        scope: AuthorizationScope::capture(),
    };
    let dropped = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        tokio::spawn(async move {
            drop(attempt);
            blocking(|| Ok(42)).await.unwrap()
        }),
    )
    .await;
    let _ = release.send(());
    assert!(
        unlock.join().unwrap(),
        "runtime must return before the target lock is released"
    );
    assert_eq!(dropped.unwrap().unwrap(), 42);
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while path.exists() || source.exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reserved cleanup must eventually remove the cancelled source");
}

#[test]
fn stale_migration_results_preserve_the_new_attempt_and_source() {
    let home = tempfile::tempdir().unwrap();
    let scope = json!({"backend_url":"https://backend.example", "user_id":42});
    let directory = directory(home.path(), &scope);
    let root = home.path().join("plugin");
    fs::create_dir_all(&root).unwrap();
    let path = directory.join("attempts/42-mail.json");
    let context = json!({"attempt_id":"a".repeat(64), "account_id":"new-account"});
    let stale = json!({"attempt_id":"b".repeat(64), "account_id":"old-account"});
    let source = directory.join("sources").join("a".repeat(64));
    fs::create_dir_all(&source).unwrap();
    let package = PreparedPackage {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        checksum: "unused".into(),
        auth_definition: Value::Null,
    };
    let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"connection", "account_id":"old-account", "revision":1,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();
    assert_eq!(for_package(&path, &package).unwrap(), None);
    let binding = directory.join("bindings/42-mail.json");
    write(
        &binding,
        &json!({"account_id":"new-account","connection_id":"new-connection"}),
    )
    .unwrap();
    let original_binding = fs::read(&binding).unwrap();
    for phase in ["authorizing", "authorized", "transferring"] {
        write(
            &path,
            &Attempt {
                context: context.clone(),
                auth_definition: Value::Null,
                phase: phase.into(),
            },
        )
        .unwrap();
        let original = fs::read(&path).unwrap();
        for old_context in [None, Some(&stale)] {
            sending_credentials(home.path(), Some(scope.clone()), &package, old_context).unwrap();
            export_rejected(
                home.path(),
                Some(scope.clone()),
                &package,
                old_context,
                AuthError("plugin_auth_invalid_credential"),
            )
            .unwrap();
            transfer_aborted(home.path(), Some(scope.clone()), &package, old_context).unwrap();
            activate(
                home.path(),
                Some(scope.clone()),
                &package,
                &connection,
                &root,
                old_context,
                "",
            )
            .unwrap();
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(fs::read(&binding).unwrap(), original_binding);
            assert!(source.is_dir());
        }
    }
    transfer_aborted(home.path(), Some(scope), &package, Some(&context)).unwrap();
    assert!(!path.exists());
    assert!(!source.exists());
}

#[test]
fn cleanup_rechecks_ownership_after_waiting_for_the_target_lock() {
    let home = tempfile::tempdir().unwrap();
    let scope = json!({"backend_url":"https://backend.example", "user_id":42});
    let directory = directory(home.path(), &scope);
    let path = directory.join("attempts/42-mail.json");
    let old = json!({"attempt_id":"a".repeat(64)});
    let new = json!({"attempt_id":"b".repeat(64)});
    let source = directory.join("sources").join("b".repeat(64));
    fs::create_dir_all(&source).unwrap();
    let lock = lock_attempt(&path).unwrap();
    let home_path = home.path().to_path_buf();
    let worker_scope = scope.clone();
    let cleanup = std::thread::spawn(move || {
        let package = PreparedPackage {
            installed_plugin_id: 42,
            connector_slug: "mail".into(),
            checksum: "unused".into(),
            auth_definition: Value::Null,
        };
        transfer_aborted(&home_path, Some(worker_scope), &package, Some(&old)).unwrap();
    });
    write(
        &path,
        &Attempt {
            context: new.clone(),
            auth_definition: Value::Null,
            phase: "authorizing".into(),
        },
    )
    .unwrap();
    drop(lock);
    cleanup.join().unwrap();
    assert_eq!(read_attempt(&path).unwrap().unwrap().context, new);
    assert!(source.is_dir());
}

#[test]
fn cancellation_is_fenced_to_its_attempt_and_preserves_pending_transfer() {
    let _guard = crate::plugin_account_auth::broker::test_lock().blocking_lock();
    let home = tempfile::tempdir().unwrap();
    let directory = home.path();
    let path = directory.join("attempts/42-gitlab.json");
    let context = json!({"attempt_id":"a".repeat(64)});
    let source = directory.join("sources").join("a".repeat(64));
    fs::create_dir_all(&source).unwrap();
    let mut attempt = Attempt {
        context: context.clone(),
        auth_definition: Value::Null,
        phase: "authorizing".into(),
    };
    write(&path, &attempt).unwrap();
    cancel_at(&path, directory, &json!({"attempt_id":"b".repeat(64)})).unwrap();
    assert!(source.is_dir());
    assert!(path.is_file());

    attempt.phase = "authorized".into();
    attempt.context["account_id"] = json!("gitlab.example:42");
    write(&path, &attempt).unwrap();
    let resumed = AuthorizationAttempt {
        context: attempt.context.clone(),
        directory: directory.to_path_buf(),
        path: path.clone(),
        resumed: true,
        cleanup: None,
        scope: AuthorizationScope::capture(),
    };
    let proof = resumed.resumed_proof().unwrap().unwrap();
    assert_eq!(proof.attempt_id(), "a".repeat(64));
    assert_eq!(proof.account_id(), "gitlab.example:42");
    drop(resumed);
    cancel_at(&path, directory, &context).unwrap();
    assert!(source.is_dir());
    assert!(path.is_file());

    attempt.phase = "authorizing".into();
    write(&path, &attempt).unwrap();
    cancel_at(&path, directory, &context).unwrap();
    assert!(!source.exists());
    assert!(!path.exists());
}

#[test]
fn source_records_are_bounded_and_dangling_links_are_rejected() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("attempt.json");
    fs::write(&path, vec![b' '; 32_769]).unwrap();
    assert!(matches!(
        read_attempt(&path),
        Err(AuthError("plugin_auth_invalid_local_configuration"))
    ));
    #[cfg(unix)]
    {
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(home.path().join("absent"), &path).unwrap();
        assert!(matches!(
            read_attempt(&path),
            Err(AuthError("plugin_auth_invalid_local_configuration"))
        ));
    }
}
