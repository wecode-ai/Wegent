use super::*;

#[test]
fn stopped_settings_validate_a_new_scoped_provider_without_revalidating_saved_grants() {
    crate::test_env::run_with_executor_home(async {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let app = axum::Router::new().route(
            "/wework/connections/v1/rpc",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                recorded.lock().unwrap().push(body);
                async {
                    axum::Json(json!({"ok":false,"error":{"code":"connection_scope_invalid"}}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
        handler
            .configure_connection_host(json!({
                "url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)
            }))
            .unwrap();
        let previous = json!({"userId":7,"executionDeviceId":"mac","roles":[],
        "lifecycle":{"status":"stopped"},"primary":{"enabled":false,"connections":[
                {"providerId":"temporary-connection:one/source","profile":"account","kind":"item","id":"old"},
                {"providerId":"@wegent/dsh-connection-git/github","profile":"account",
                    "kind":"repository","id":"42","name":"owner/repo"}
        ]}});
        let mut draft = previous.clone();
        draft["primary"]["enabled"] = json!(true);
        draft["primary"]["prompt"] = json!("Updated responsibilities");
        handler
            .prepare_connection_boundaries(&mut draft, &previous)
            .await
            .unwrap();
        assert!(calls.lock().unwrap().is_empty());

        draft["primary"]["connections"][0]["id"] = json!("new");
        let error = handler
            .prepare_connection_boundaries(&mut draft, &previous)
            .await
            .unwrap_err();
        assert_eq!(error.code, "connection_scope_invalid");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["method"], "validate");
        assert_eq!(calls[0]["scope"], "assistant:7:@primary");
        assert_eq!(calls[0]["input"]["id"], "new");
        server.abort();
    });
}

#[tokio::test]
async fn inactive_responsibility_saves_can_overlap_receiver_operations_but_deletions_wait() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(0, "mac").unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
    settings["primary"] = json!({"enabled":true,"prompt":"Original","preferences":"",
        "connections":[{"providerId":"@wegent/dsh-connection-git/github",
            "profile":"account","kind":"repository","id":"42","name":"owner/repo",
            "policy":{"automatic":false,"askBeforeAct":true}}]});
    store.save_personal_stand_in(0, "mac", settings).unwrap();
    let git_gate = handler.task_send_gate("stand-in-git-settings:0");
    let git = git_gate.lock().await;
    store
        .transition_personal_stand_in(0, "mac", "stop")
        .unwrap();
    let mut draft = store.read_personal_stand_in(0, "mac").unwrap();
    let lifecycle = draft["lifecycle"].clone();
    draft["primary"]["prompt"] = json!("Updated while stopping");
    let request = handler.personal_stand_in_settings(json!({"userId":0,"settings":draft}), true);
    tokio::time::timeout(std::time::Duration::from_secs(1), request)
        .await
        .expect("saving responsibilities must not wait for a receiver request")
        .unwrap();
    let saved = store.read_personal_stand_in(0, "mac").unwrap();
    assert_eq!(saved["lifecycle"], lifecycle);
    assert_eq!(saved["primary"]["prompt"], "Updated while stopping");
    assert_eq!(
        saved["primary"]["connections"],
        draft["primary"]["connections"]
    );
    let stopped = store
        .transition_personal_stand_in(0, "mac", "stopped")
        .unwrap();
    let mut deletion = std::pin::pin!(handler.personal_stand_in_settings(
        json!({"userId":0,"settings":stopped,"deleteRoleId":"default"}),
        true
    ));
    assert!(futures_util::poll!(&mut deletion).is_pending());
    drop(git);
    let deleted = deletion.await.unwrap();
    assert_eq!(deleted["lifecycle"]["status"], "stopped");
    assert_eq!(deleted["roles"], json!([]));
}

#[test]
fn shared_webhook_initial_fetch_keeps_the_lowest_boundary_without_a_checkpoint() {
    let current = json!({"providerId":"@wegent/dsh-connection-git/github","kind":"repository",
        "profile":"account","id":"42","subscriptionId":"receiver","generation":"current",
        "enabledAfter":"2026-10-01T00:00:00Z","boundary":{"partition":"receiver","sequence":30}});
    let mut handoff = current.clone();
    handoff["enabledAfter"] = json!("2026-10-02T00:00:00Z");
    handoff["boundary"]["sequence"] = json!(10);
    let mut group = ConnectionGroup::default();
    group.add_ready(
        &current,
        Cow::Owned(json!({"id":"current","connections":[current]})),
    );
    group.add_ready(
        &handoff,
        Cow::Owned(json!({"id":"handoff","connections":[handoff]})),
    );

    let (fetch, roles) = group.ready.unwrap();
    assert_eq!(fetch["boundary"]["sequence"], 10);
    let delivery = json!({"position":{"partition":"receiver","sequence":11}});
    assert!(!source_accepts_message(
        &roles[0]["connections"][0],
        &delivery
    ));
    assert!(source_accepts_message(
        &roles[1]["connections"][0],
        &delivery
    ));
}

#[test]
fn blocked_webhook_handoff_keeps_its_error_while_ready_assistant_receives_new_events() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let receiver = "a".repeat(64);
        let partition = receiver.clone();
        let app = axum::Router::new().route(
            "/wework/connections/v1/rpc",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                assert_eq!(body["method"], "collectObservation");
                assert_eq!(body["input"]["checkpoint"]["sequence"], 9);
                let response = json!({"ok":true,"result":{
                    "events":[{"id":"delivery-10","text":"New event","at":"2026-12-01T00:00:00Z",
                        "position":{"partition":partition,"sequence":10}}],
                    "nextCheckpoint":{"sequence":10}
                }});
                async move { axum::Json(response) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        handler
            .configure_connection_host(json!({
                "url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)
            }))
            .unwrap();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let ready = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account",
            "kind":"repository","id":"42","name":"owner/repo","subscriptionId":receiver,
            "generation":"current","boundary":{"partition":receiver,"sequence":7},
            "policy":{"automatic":false,"askBeforeAct":true}});
        let mut pending = ready.clone();
        pending.as_object_mut().unwrap().remove("boundary");
        pending["pendingTakeover"] = json!(true);
        pending["resumePending"] = json!(true);
        let mut role = crate::test_env::stand_in_role("mac");
        role["id"] = json!("handoff");
        role["enabled"] = json!(true);
        role["connections"] = json!([pending]);
        settings["roles"] = json!([role]);
        settings["primary"] =
            json!({"enabled":true,"prompt":"","preferences":"","connections":[ready]});
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let ready = &saved["primary"]["connections"][0];
        let pending = &saved["roles"][0]["connections"][0];
        store
            .save_stand_in_source(7, ready, &json!({"checkpoint":{"sequence":9}}))
            .unwrap();
        let record_failure = async |code| {
            handler
                .apply_ordered_boundary_result(
                    &store,
                    7,
                    OrderedGrant {
                        role: &json!("handoff"),
                        source: pending,
                        version: &saved["version"],
                    },
                    Err(AppIpcError::new(code, "Could not verify a receiver")),
                    &OrderedGrantSnapshot::default(),
                )
                .await
                .unwrap();
        };
        let poll = async || {
            handler
                .poll_connection_stand_ins(std::slice::from_ref(&saved))
                .await
                .unwrap();
        };

        record_failure("connection_response_invalid").await;
        poll().await;
        assert_eq!(
            store.stand_in_source(7, ready).unwrap()["checkpoint"]["sequence"],
            9
        );

        record_failure("git_repository_changed").await;
        poll().await;

        assert!(store
            .known_stand_in_message(7, "@primary", ready, "delivery-10")
            .unwrap()
            .is_some());
        assert!(store
            .known_stand_in_message(7, "handoff", pending, "delivery-10")
            .unwrap()
            .is_none());
        assert_eq!(
            store.stand_in_source(7, ready).unwrap()["checkpoint"]["sequence"],
            10
        );
        assert_eq!(
            store
                .stand_in_ordered_retry(7, "handoff", pending, &saved["version"])
                .unwrap()["error"]["code"],
            "git_repository_changed"
        );
        server.abort();
    });
}

#[test]
fn shared_mailbox_collects_for_a_recipient_that_became_ready_in_this_pass() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let server = axum::Router::new().route(
            "/wework/connections/v1/rpc",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let method = body["method"].as_str().unwrap();
                let mut calls = recorded.lock().unwrap();
                calls.push(method.to_owned());
                let response = match method {
                    "initialize" if calls.len() == 1 => json!({"ok":false,
                        "error":{"code":"email_connection_failed","message":"Could not read the boundary"}}),
                    "initialize" => json!({"ok":true,"result":{"partition":"mailbox","sequence":10}}),
                    "collectObservation" => {
                        let cursor = if calls.len() == 2 { 7 } else { 9 };
                        assert_eq!(body["input"]["checkpoint"]["cursor"], cursor);
                        let sequence = cursor + 2;
                        json!({"ok":true,"result":{
                            "events":[{"id":format!("mail-{sequence}"),"text":"New mail",
                                "at":"2099-01-01T00:00:00Z",
                                "position":{"partition":"mailbox","sequence":sequence}}],
                            "nextCheckpoint":{"cursor":sequence}
                        }})
                    }
                    _ => panic!("Unexpected connection operation {method}"),
                };
                async move { axum::Json(response) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let mut handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        handler
            .configure_connection_host(json!({
                "url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)
            }))
            .unwrap();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let source = json!({"providerId":crate::task_runtime::personal_stand_in::EMAIL_PROVIDER,
            "profile":"account","kind":"inbox","id":"INBOX","name":"Mailbox",
            "policy":{"automatic":false,"askBeforeAct":true}});
        let mut ready = source.clone();
        ready["boundary"] = json!({"partition":"mailbox","sequence":7});
        settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
            "connections":[ready]});
        let mut pending = crate::test_env::stand_in_role("mac");
        pending["id"] = json!("new-reader");
        pending["enabled"] = json!(true);
        pending["connections"] = json!([source]);
        let mut another = pending.clone();
        another["id"] = json!("another-reader");
        settings["roles"] = json!([pending, another]);
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let ready = &saved["primary"]["connections"][0];
        store
            .save_stand_in_source(7, ready, &json!({"checkpoint":{"cursor":7}}))
            .unwrap();

        let profiles = handler.maintenance_stand_in_profiles().unwrap();
        handler.poll_connection_stand_ins(&profiles).await.unwrap();
        assert_eq!(
            store.stand_in_source(7, &source).unwrap()["checkpoint"]["cursor"],
            9
        );
        assert!(store
            .known_stand_in_message(7, "@primary", &source, "mail-9")
            .unwrap()
            .is_some());
        assert!(store
            .known_stand_in_message(7, "new-reader", &source, "mail-9")
            .unwrap()
            .is_none());
        assert_eq!(store.stand_in_source_errors(7, &saved).unwrap().len(), 1);
        for role in saved["roles"].as_array().unwrap() {
            let retry = store
                .stand_in_ordered_retry(
                    7,
                    role["id"].as_str().unwrap(),
                    &role["connections"][0],
                    &saved["version"],
                )
                .unwrap();
            assert_eq!(retry["error"]["code"], "email_connection_failed");
        }
        handler
            .retry_connection_source(json!({"userId":7,"source":source}))
            .unwrap();

        let profiles = handler.maintenance_stand_in_profiles().unwrap();
        handler.poll_connection_stand_ins(&profiles).await.unwrap();
        assert_eq!(
            *calls.lock().unwrap(),
            [
                "initialize",
                "collectObservation",
                "initialize",
                "collectObservation"
            ]
        );
        for role in ["@primary", "new-reader", "another-reader"] {
            assert!(
                store
                    .known_stand_in_message(7, role, &source, "mail-11")
                    .unwrap()
                    .is_some(),
                "{role} must receive the message before the shared cursor advances"
            );
        }
        assert_eq!(
            store.stand_in_source(7, &source).unwrap()["checkpoint"]["cursor"],
            11
        );
        server.abort();
    });
}

#[test]
fn webhook_binding_is_recorded_when_stop_wins_the_version_race() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
    let user = 7;
    let mut settings = store.personal_stand_in(user, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
        "connections":[{"providerId":"@wegent/dsh-connection-git/github",
            "profile":"account","kind":"repository","id":"42","name":"owner/repo",
            "policy":{"automatic":false,"askBeforeAct":true}}]});
    let saved = store.save_personal_stand_in(user, "mac", settings).unwrap();
    let pending = &saved["primary"]["connections"][0];
    let role = json!({"id":"@primary","executionDeviceId":"mac"});
    let mut prepared = pending.clone();
    prepared["subscriptionId"] = json!("new-receiver");
    prepared["generation"] = json!("new-generation");
    store
        .transition_personal_stand_in(user, "mac", "stop")
        .unwrap();
    let stopped = store
        .transition_personal_stand_in(user, "mac", "stopped")
        .unwrap();
    assert_ne!(stopped["version"], saved["version"]);
    assert!(handler
        .record_ordered_git_binding(&store, user, &role, pending, &saved["version"], &prepared)
        .unwrap()
        .is_none());

    let mut persisted = store.read_personal_stand_in(user, "mac").unwrap();
    assert_eq!(persisted["lifecycle"], stopped["lifecycle"]);
    assert_eq!(persisted["primary"]["enabled"], false);
    assert_eq!(
        persisted["primary"]["connections"][0]["subscriptionId"],
        "new-receiver"
    );
    assert!(persisted["primary"]["connections"][0]["boundary"].is_null());
    persisted["primary"]["connections"] = json!([]);
    store
        .save_personal_stand_in(user, "mac", persisted)
        .unwrap();
    let pending_disconnects = store.pending_git_disconnects(user).unwrap();
    assert_eq!(pending_disconnects.len(), 1);
    assert_eq!(pending_disconnects[0]["subscriptionId"], "new-receiver");
    assert_eq!(pending_disconnects[0]["generation"], "new-generation");

    prepared["subscriptionId"] = json!("unreferenced-receiver");
    assert!(handler
        .record_ordered_git_binding(&store, user, &role, pending, &saved["version"], &prepared)
        .unwrap()
        .is_none());
    assert!(store
        .pending_git_disconnects(user)
        .unwrap()
        .iter()
        .any(|row| row["subscriptionId"] == "unreferenced-receiver"));
}

#[test]
fn legacy_profile_revision_refreshes_the_receiver_index() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
        "connections":[{"providerId":"@wegent/dsh-connection-git/github",
            "profile":"account","kind":"repository","id":"42","name":"owner/repo",
            "policy":{"automatic":false,"askBeforeAct":true}}]});
    let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let pending = &saved["primary"]["connections"][0];
    let mut bound = pending.clone();
    bound["subscriptionId"] = json!("receiver");
    bound["generation"] = json!("old");
    assert!(store
        .save_stand_in_receiver_binding(7, "@primary", pending, &saved["version"], &bound)
        .unwrap());

    // Legacy writers update the document without touching the indexed fields.
    let next = saved["version"].as_i64().unwrap() + 1;
    rusqlite::Connection::open(path)
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.version',?1) WHERE id=?2",
            rusqlite::params![next, "personal-stand-in:7"],
        )
        .unwrap();
    let loaded = store.personal_stand_in(7, "mac").unwrap();
    assert_eq!(loaded["version"], next);
    assert!(store
        .current_pending_stand_in_receiver(7, "@primary", pending, &loaded["version"])
        .unwrap());
    bound["generation"] = json!("new");
    assert!(store
        .save_stand_in_receiver_binding(7, "@primary", pending, &loaded["version"], &bound)
        .unwrap());
    assert_eq!(
        store.read_personal_stand_in(7, "mac").unwrap()["primary"]["connections"][0],
        bound
    );
}

#[tokio::test]
async fn resumed_git_transfer_uses_confirmed_cursor_until_its_boundary_commits() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let receiver = "a".repeat(64);
    let server = axum::Router::new().route(
        "/api/v1/git-connections/subscriptions/{id}/configuration",
        axum::routing::post(
            |axum::extract::Path(id): axum::extract::Path<String>,
             axum::Json(body): axum::Json<Value>| async move {
                assert_eq!(
                    body,
                    json!({"deviceId":"mac","generation":"new","reveal":false})
                );
                axum::Json(json!({"id":id,"deviceId":"mac","active":true,
                "generation":"new","confirmedSequence":10,"latestSequence":30}))
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "/bin/false");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "test".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
        "connections":[{"providerId":"@wegent/dsh-connection-git/github",
            "profile":"account","kind":"repository","id":"42","name":"owner/repo",
            "subscriptionId":receiver,"generation":"old","pendingTakeover":true,"resumePending":true,
            "policy":{"automatic":false,"askBeforeAct":true}}]});
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let resume = || {
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap()
    };
    let resumed = resume();
    let pending = &resumed["primary"]["connections"][0];
    let version = &resumed["version"];
    let role = json!({"id":"@primary","executionDeviceId":"mac"});
    let read = || {
        store
            .read_personal_stand_in_with_readiness(7, "mac", None, false)
            .unwrap()
    };
    assert_eq!(read()["initializingSources"], json!(["owner/repo"]));
    handler
        .apply_ordered_boundary_result(
            &store,
            7,
            OrderedGrant {
                role: &role["id"],
                source: pending,
                version,
            },
            Err(AppIpcError::new(
                "git_binding_changed",
                "Subscription unavailable",
            )),
            &OrderedGrantSnapshot::default(),
        )
        .await
        .unwrap();
    let blocked = store
        .stand_in_ordered_retry(7, "@primary", pending, version)
        .unwrap();
    assert_eq!(blocked["error"]["retryable"], false);
    assert!(blocked.get("retryAt").is_none());
    assert!(read().get("initializingSources").is_none());
    assert_eq!(store.stand_in_source_errors(7, &read()).unwrap().len(), 1);
    let mut older_settings = read();
    older_settings["version"] = json!(version.as_i64().unwrap() - 1);
    assert!(store
        .stand_in_source_errors(7, &older_settings)
        .unwrap()
        .is_empty());

    let receivers = GitReceiverIndex::default();
    handler
        .reconcile_ordered_connection(
            &store,
            7,
            &role,
            pending,
            version,
            &mut OrderedConnectionPass::new(&receivers, &OrderedGrantSnapshot::default()),
        )
        .await
        .unwrap();
    // The fixture's shorthand account cannot be resolved. A new attempt would
    // overwrite the original binding error with an invalid account error.
    assert_eq!(
        store
            .stand_in_ordered_retry(7, "@primary", pending, version)
            .unwrap(),
        blocked
    );
    handler
        .retry_connection_source(json!({"userId":7,"source":pending}))
        .unwrap();
    assert_eq!(read()["initializingSources"], json!(["owner/repo"]));

    let mut prepared = pending.clone();
    prepared["generation"] = json!("new");
    prepared.as_object_mut().unwrap().remove("pendingTakeover");
    store
        .save_stand_in_ordered_retry(7, "@primary", pending, version, blocked)
        .unwrap();
    assert!(store
        .current_pending_stand_in_receiver(7, "@primary", pending, &resumed["version"])
        .unwrap());
    let (bound, version) = handler
        .record_ordered_git_binding(&store, 7, &role, pending, &resumed["version"], &prepared)
        .unwrap()
        .unwrap();
    assert_eq!(version, resumed["version"]);
    assert!(!store
        .current_pending_stand_in_receiver(7, "@primary", pending, &version)
        .unwrap());
    assert_eq!(
        store.read_personal_stand_in(7, "mac").unwrap()["primary"]["connections"][0],
        bound
    );
    assert!(store
        .stand_in_ordered_retry(7, "@primary", pending, &version)
        .unwrap()
        .is_object());
    assert!(store.stand_in_source_errors(7, &read()).unwrap().is_empty());
    let boundary = async |mut source: Value| {
        source["operation"] = json!("boundary");
        handler.git_connection_webhook(source).await.unwrap()
    };
    let transferred = boundary(bound.clone()).await;
    assert_eq!(transferred["sequence"], 10);
    let mut edited = resumed;
    edited["primary"]["prompt"] = json!("A settings change during initialization");
    let edited = handler
        .personal_stand_in_settings(json!({"userId": 7, "settings": edited}), true)
        .await
        .unwrap();
    assert_ne!(edited["version"], version);
    assert_eq!(edited["primary"]["connections"][0]["generation"], "new");
    store
        .save_stand_in_source(
            7,
            &bound,
            &json!({"checkpoint":{"partition":receiver,"sequence":25,"nextCheckAt":99999}}),
        )
        .unwrap();
    handler
        .apply_ordered_boundary_result(
            &store,
            7,
            OrderedGrant {
                role: &role["id"],
                source: &bound,
                version: &version,
            },
            Ok(transferred),
            &OrderedGrantSnapshot::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        store.stand_in_source(7, &bound).unwrap()["checkpoint"],
        json!({"partition":receiver,"sequence":10})
    );
    let active = store.read_personal_stand_in(7, "mac").unwrap();
    assert_eq!(active["version"], edited["version"]);
    let source = &active["primary"]["connections"][0];
    assert!(source.get("resumePending").is_none());
    assert!(source_accepts_message(
        source,
        &json!({"position":{"partition":receiver,"sequence":11}})
    ));
    let resumed = resume();
    let fresh = boundary(resumed["primary"]["connections"][0].clone()).await;
    assert_eq!(fresh["sequence"], 30);
    server.abort();
}
