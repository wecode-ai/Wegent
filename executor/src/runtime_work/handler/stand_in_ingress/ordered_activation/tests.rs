use super::*;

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
        .record_ordered_git_binding(&store, user, &json!("@primary"), pending, &prepared)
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
        .record_ordered_git_binding(&store, user, &json!("@primary"), pending, &prepared)
        .unwrap()
        .is_none());
    assert!(store
        .pending_git_disconnects(user)
        .unwrap()
        .iter()
        .any(|row| row["subscriptionId"] == "unreferenced-receiver"));
}

#[tokio::test]
async fn resumed_git_transfer_uses_confirmed_cursor_until_its_boundary_commits() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let server = axum::Router::new().route(
        "/api/v1/git-connections/subscriptions",
        axum::routing::get(|| async {
            axum::Json(
                json!({"items":[{"id":"receiver","deviceId":"mac","active":true,
                "generation":"new","confirmedSequence":10,"latestSequence":30}]}),
            )
        }),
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
            "subscriptionId":"receiver","generation":"old","pendingTakeover":true,"resumePending":true,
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
    let mut prepared = pending.clone();
    prepared["generation"] = json!("new");
    prepared.as_object_mut().unwrap().remove("pendingTakeover");
    let primary = json!("@primary");
    let (bound, version) = handler
        .record_ordered_git_binding(&store, 7, &primary, pending, &prepared)
        .unwrap()
        .unwrap();
    assert_eq!(version, resumed["version"]);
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
    handler
        .apply_ordered_boundary_result(&store, 7, &primary, &bound, &version, Ok(transferred))
        .await
        .unwrap();
    let active = store.read_personal_stand_in(7, "mac").unwrap();
    assert_eq!(active["version"], edited["version"]);
    let source = &active["primary"]["connections"][0];
    assert!(source.get("resumePending").is_none());
    assert!(source_accepts_message(
        source,
        &json!({"position":{"partition":"receiver","sequence":11}})
    ));
    let resumed = resume();
    let fresh = boundary(resumed["primary"]["connections"][0].clone()).await;
    assert_eq!(fresh["sequence"], 30);
    server.abort();
}
