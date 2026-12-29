//! Source-scoped reviewer selection and one-time native confirmation regression tests.
use super::super::tests::isolated_runtime_work_handler_for_device;
use super::*;

#[test]
fn personal_delegation_is_not_rebound_to_an_unrelated_project_confirmation_policy() {
    let (_root, handler, _store, _settings, _request) = source_confirmation_fixture();
    let mut request:ExecutionRequest=serde_json::from_value(json!({
        "origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":7,"standInId":"@primary","askBeforeAct":false}
    })).unwrap();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert!(!crate::runtime_work::stand_in_requires_confirmation(
        &request
    ));
    request.extra.get_mut("origin").unwrap()["askBeforeAct"] = json!(true);
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert!(crate::runtime_work::stand_in_requires_confirmation(
        &request
    ));
}

fn original_source_task(request: &mut ExecutionRequest) -> RuntimeTaskLink {
    request.extra.insert("user_id".into(), json!(7));
    request.model_config = json!({"model_id":"original-model"});
    request.project_workspace_path = Some("/original-workspace".into());
    request.runtime_workspace_roots = vec!["/original-workspace".into()];
    request.prompt = json!("Original source contents must not be replayed");
    RuntimeTaskLink {
        local_task_id: request.task_id.clone(),
        runtime: "codex".into(),
        thread_id: Some("original-thread".into()),
        workspace_path: "/original-workspace".into(),
        runtime_handle: json!({"origin":request.extra["origin"],"executionRequest":request}),
        ..Default::default()
    }
}

#[test]
fn one_time_confirmation_keeps_the_original_task_and_does_not_replay_sent_messages() {
    let (_root, handler, store, _settings, mut request) = source_confirmation_fixture();
    let id = request.task_id.clone();
    let work = store.stand_in_work(7, &id).unwrap();
    let ids = store
        .stand_in_messages(7, &id)
        .unwrap()
        .iter()
        .map(|message| message["recordId"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    store
        .update_stand_in_dispatch(7, &id, &ids, "sent", None)
        .unwrap();
    let original = original_source_task(&mut request);
    handler.upsert_local_task(original.clone());
    let mut prepared = handler
        .confirmed_connection_request(&store, 7, &work, &original)
        .unwrap();
    assert_eq!(prepared.task_id, id);
    assert_eq!(prepared.model_config, request.model_config);
    assert_eq!(
        prepared.project_workspace_path,
        request.project_workspace_path
    );
    assert_eq!(
        prepared.runtime_workspace_roots,
        request.runtime_workspace_roots
    );
    assert_eq!(prepared.extra["standInManualConfirmation"], true);
    assert_eq!(prepared.extra["origin"]["askBeforeAct"], true);
    assert_eq!(prepared.extra["origin"]["manual"], true);
    assert_eq!(prepared.prompt, CONFIRM_CONNECTION_WORK_ONCE);
    assert_ne!(prepared.prompt, request.prompt);
    assert_eq!(
        handler.local_task_link(&id).unwrap().thread_id,
        original.thread_id
    );
    assert_eq!(
        store.stand_in_messages(7, &id).unwrap()[0]["dispatchStatus"],
        "sent"
    );
    assert_eq!(
        store.personal_stand_in(7, "mac").unwrap()["roles"][0]["connections"][0]["policy"]
            ["askBeforeAct"],
        false
    );
    prepared.extra.remove("standInManualConfirmation");
    prepared
        .extra
        .insert("standInAutomatic".into(), json!(true));
    handler
        .refresh_stand_in_confirmation(&prepared.task_id.clone(), "codex", &mut prepared)
        .unwrap();
    assert_eq!(prepared.extra["origin"]["manual"], false);
    assert_eq!(prepared.extra["origin"]["askBeforeAct"], false);
    assert_eq!(prepared.extra["standInDelegation"]["askBeforeAct"], false);
}

#[test]
fn manual_custom_dispatch_uses_live_confirmation_even_when_automation_is_off() {
    let (_root, handler, store, mut settings, mut request) =
        source_fixture_for_provider("default", "example/mr");
    let role = &mut settings["roles"][0];
    role["connections"][0]["policy"] = json!({"automatic":false,"askBeforeAct":false});
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    request.extra.get_mut("origin").unwrap()["sourceProvider"] = json!("example/mr");
    let id = request.task_id.clone();

    assert!(handler
        .refresh_source_policy(&id, "codex", &mut request)
        .is_err());

    crate::runtime_work::util::apply_runtime_payload_metadata(
        &mut request,
        &json!({"manualStandInDispatch":true}),
    );
    assert!(handler
        .refresh_source_policy(&id, "codex", &mut request)
        .unwrap());
    assert_eq!(request.extra["origin"]["manual"], true);
    assert_eq!(request.extra["origin"]["askBeforeAct"], false);

    crate::runtime_work::util::apply_runtime_payload_metadata(
        &mut request,
        &json!({"manualStandInConfirmation":true}),
    );
    assert!(request.extra.get("standInManualDispatch").is_none());
    assert!(handler
        .refresh_source_policy(&id, "codex", &mut request)
        .unwrap());
    assert_eq!(request.extra["origin"]["manual"], true);
    assert_eq!(request.extra["origin"]["askBeforeAct"], true);
}

#[test]
fn custom_scope_cannot_disable_other_runtimes_tool_confirmation() {
    let (_root, handler, _store, _settings, mut request) =
        source_fixture_for_provider("default", "example/mr");
    request.extra.get_mut("origin").unwrap()["sourceProvider"] = json!("example/mr");
    let id = request.task_id.clone();
    for manual in [false, true] {
        if manual {
            crate::runtime_work::util::apply_runtime_payload_metadata(
                &mut request,
                &json!({"manualStandInConfirmation":true}),
            );
        }
        for runtime in ["claude_code", "acp"] {
            assert!(!handler
                .refresh_source_policy(&id, runtime, &mut request)
                .unwrap());
            assert_eq!(request.extra["origin"]["manual"], manual);
            assert!(crate::runtime_work::stand_in_requires_confirmation(
                &request
            ));
            assert_eq!(request.extra["standInDelegation"]["askBeforeAct"], true);
        }
    }
}

#[test]
fn one_time_confirmation_allows_paused_automatic_handling_but_not_a_removed_source() {
    let (_root, handler, store, mut settings, mut request) = source_confirmation_fixture();
    let work = store.stand_in_work(7, &request.task_id).unwrap();
    let original = original_source_task(&mut request);
    settings["roles"][0]["enabled"] = json!(false);
    settings["roles"][0]["connections"][0]["policy"]["automatic"] = json!(false);
    settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let prepared = handler
        .confirmed_connection_request(&store, 7, &work, &original)
        .unwrap();
    assert_eq!(prepared.extra["origin"]["askBeforeAct"], true);
    let mut waiting = original.clone();
    waiting.interaction_status = Some("waitingForApproval".into());
    assert_eq!(
        handler
            .confirmed_connection_request(&store, 7, &work, &waiting)
            .unwrap_err()
            .code,
        "work_awaiting_user"
    );
    settings["roles"][0]["connections"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert_eq!(
        handler
            .confirmed_connection_request(&store, 7, &work, &original)
            .unwrap_err()
            .code,
        "source_removed"
    );
}

fn source_confirmation_fixture() -> (
    tempfile::TempDir,
    RuntimeWorkRpcHandler,
    LocalTaskStore,
    Value,
    ExecutionRequest,
) {
    source_confirmation_fixture_for("default")
}

fn source_confirmation_fixture_for(
    role_id: &str,
) -> (
    tempfile::TempDir,
    RuntimeWorkRpcHandler,
    LocalTaskStore,
    Value,
    ExecutionRequest,
) {
    source_fixture_for_provider(
        role_id,
        crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER,
    )
}

fn source_fixture_for_provider(
    role_id: &str,
    provider: &str,
) -> (
    tempfile::TempDir,
    RuntimeWorkRpcHandler,
    LocalTaskStore,
    Value,
    ExecutionRequest,
) {
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "mac");
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let source = |id, ask| json!({"providerId":provider,"profile":"corp","kind":"group","id":id,"name":id,"policy":{"automatic":true,"askBeforeAct":ask,"immediate":false}});
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    let role = if role_id == "@primary" {
        settings["primary"] = json!({
            "prompt":"", "preferences":"", "dingTalkConnectionMode":"confirmed"
        });
        &mut settings["primary"]
    } else {
        settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
        &mut settings["roles"][0]
    };
    role["enabled"] = json!(true);
    role["connections"] = json!([source("group-a", false), source("group-b", true)]);
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let work = store
        .ingest_stand_in_message(
            7,
            role_id,
            &source("group-a", false),
            &json!({"id":"a-message","text":"Please reply"}),
            None,
        )
        .unwrap();
    let id = work["id"].as_str().unwrap();
    let messages = store.stand_in_messages(7, id).unwrap();
    let mut request = ExecutionRequest {
        task_id: id.into(),
        ..Default::default()
    };
    request.extra.insert("origin".into(), json!({"initiatedBy":"stand_in","type":"connection_work","userId":7,"deviceId":"mac","standInId":role_id,"workId":id,"askBeforeAct":true}));
    request.extra.insert("standInAutomatic".into(), json!(true));
    request.extra.insert(
        "standInDelegation".into(),
        json!({"userId":7,"sourceTaskId":"primary","askBeforeAct":true}),
    );
    request.extra.insert(
        "standInSourceBindings".into(),
        json!([{"recordId":messages[0]["recordId"],"source":messages[0]["source"]}]),
    );
    (root, handler, store, settings, request)
}

#[test]
fn custom_automatic_source_reads_the_role_after_owner_validation() {
    crate::test_env::run_with_executor_home(async {
        use crate::protocol::StandInPermissionMode;
        use axum::{routing::get, Json, Router};
        let (_root, handler, store, mut settings, mut request) =
            source_fixture_for_provider("default", "example/mr");
        settings["primary"] = json!({"enabled":true,"prompt":"","preferences":""});
        let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        request.extra.get_mut("origin").unwrap()["sourceProvider"] = json!("example/mr");
        request.extra.insert(
            "standInAutomaticVersion".into(),
            json!(LocalTaskStore::coordination_configuration_version(
                &settings
            )),
        );
        handler.upsert_local_task(original_source_task(&mut request));
        let mut turn = SpawnTurnRequest::new(request.task_id.clone(), "codex".into(), request);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let connection = ConnectionConfig {
            backend_url: format!("http://{}", listener.local_addr().unwrap()),
            auth_token: "wg-test-device".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        // Grant verification can reuse a cached owner. Launch-time device validation cannot.
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&connection),
            Some(7),
        ));
        *handler.backend_connection.lock().unwrap() = Some(connection);
        let mode = Arc::new(std::sync::Mutex::new("full-access"));
        let role = mode.clone();
        let owner = Arc::new(std::sync::atomic::AtomicI64::new(7));
        let identity = owner.clone();
        let app = Router::new()
            .route(
                "/api/devices/runtime-owner",
                get(move || {
                    // Downgrade while the owner response is outstanding.
                    *mode.lock().unwrap() = "read-only";
                    let id = identity.load(std::sync::atomic::Ordering::SeqCst);
                    async move { Json(json!({"id":id})) }
                }),
            )
            .route(
                "/api/v1/personal-assistant",
                get(move || {
                    let permission = *role.lock().unwrap();
                    async move {
                        Json(
                            json!({"roleId":"default","taskPermissions":{"permissionMode":permission}}),
                        )
                    }
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let gate = tokio::sync::Mutex::new(());
        let (guard, grant) = handler
            .automatic_source_admission(&turn, &gate)
            .await
            .unwrap();
        handler.apply_role_grant(
            &mut turn,
            grant.as_ref(),
            handler.backend_connection_snapshot().unwrap().as_ref(),
        );
        assert_eq!(
            turn.request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        drop(guard);
        owner.store(8, std::sync::atomic::Ordering::SeqCst);
        assert!(handler
            .automatic_source_admission(&turn, &gate)
            .await
            .is_err());
        server.abort();
    });
}

#[test]
fn custom_connection_uses_current_environment_independently_of_reply_confirmation() {
    crate::test_env::run_with_executor_home(async {
        use crate::protocol::StandInPermissionMode;
        let (_root, handler, store, mut settings, mut request) =
            source_fixture_for_provider("default", "example/mr");
        request.extra.insert("user_id".into(), json!(7));
        request.extra.get_mut("origin").unwrap()["sourceProvider"] = json!("example/mr");
        request.extra.get_mut("standInSourceBindings").unwrap()[0]["source"]["taskPermissions"] =
            json!({"permissionMode":"full-access"});
        let mut turn = SpawnTurnRequest::new(request.task_id.clone(), "codex".into(), request);
        settings["roles"][0]["taskPermissions"] = json!({"permissionMode":"full-access"});
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert_eq!(handler.turn_role(&turn), Some((7, "default")));
        assert!(
            handler.role_grant(&turn).await.unwrap().is_none(),
            "offline device cannot grant cloud access"
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let mode = Arc::new(std::sync::Mutex::new("workspace-write"));
        let response_status = Arc::new(std::sync::atomic::AtomicU16::new(200));
        let lookup_status = response_status.clone();
        let saved_mode = mode.clone();
        let app = axum::Router::new().route(
        "/api/users/me", axum::routing::get(|| async { axum::Json(json!({"id":7,"user_name":"verified-owner"})) }),
    ).route(
        "/api/v1/personal-assistant",
        axum::routing::get(move || {
            let permission = *saved_mode.lock().unwrap();
            let status = axum::http::StatusCode::from_u16(
                lookup_status.load(std::sync::atomic::Ordering::SeqCst)
            ).unwrap();
            async move { (status, axum::Json(json!({
                "roleId":"default", "taskPermissions":{"permissionMode":permission,"commandApproval":"ai"}
            }))) }

        }),
    );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let connection = ConnectionConfig {
            backend_url,
            auth_token: "test-token".into(),

            ..Default::default()
        };
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        let grant = handler.role_grant(&turn).await.unwrap().unwrap();
        let connection = handler.backend_connection_snapshot().unwrap().unwrap();
        assert_eq!(connection.authenticated_user_id, Some(7));
        assert_eq!(
            connection.authenticated_user_name.as_deref(),
            Some("verified-owner")
        );
        // Both a bound first-party source and an independent calendar run use
        // the same verified preset. Resuming a thread preserves its own grant.
        let (_root, bound, _store, _, mut input) = source_confirmation_fixture();
        input.extra.insert("user_id".into(), json!(7));
        input.extra.get_mut("origin").unwrap()["sourceProvider"] =
            json!(crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER);
        let mut source = SpawnTurnRequest::new(input.task_id.clone(), "codex".into(), input);
        assert!(bound
            .refresh_source_policy(&source.local_task_id, &source.runtime, &mut source.request)
            .unwrap());
        handler.apply_role_grant(&mut source, Some(&grant), Some(&connection));
        assert_eq!(
            source
                .request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::WorkspaceWrite
        );
        let scheduled = serde_json::from_value(json!({
            "user_id":7,
            "origin":{"type":"stand_in_schedule","initiatedBy":"stand_in","deviceId":"mac",
                "userId":7,"standInId":"default","automationId":"daily","askBeforeAct":false},
            "standInSchedule":{"userId":7,"roleId":"default","id":"daily","continuation":false,"askBeforeAct":false}
        })).unwrap();
        let mut run = SpawnTurnRequest::new("daily".into(), "codex".into(), scheduled);
        handler.apply_role_grant(&mut run, Some(&grant), Some(&connection));
        assert_eq!(
            run.request.stand_in_task_permissions,
            source.request.stand_in_task_permissions
        );
        run.request.extra.get_mut("standInSchedule").unwrap()["continuation"] = json!(true);
        assert_eq!(handler.turn_role(&run), Some((7, "default")));
        run.request.extra.get_mut("standInSchedule").unwrap()["roleId"] = json!("@primary");
        assert!(handler.turn_role(&run).is_none());
        handler.apply_role_grant(&mut run, Some(&grant), Some(&connection));
        assert_eq!(
            run.request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        source.request.extra.insert(
            "standInSchedule".into(),
            json!({"continuation":true,"askBeforeAct":true}),
        );
        assert!(handler.turn_role(&source).is_none());
        for runtime in ["claude_code", "acp"] {
            let mut other = SpawnTurnRequest::new(
                turn.local_task_id.clone(),
                runtime.into(),
                turn.request.clone(),
            );
            assert!(handler.role_grant(&other).await.unwrap().is_none());
            handler.apply_role_grant(&mut other, Some(&grant), Some(&connection));
            assert!(other.request.stand_in_task_permissions.is_none());
        }
        for ask in [true, false] {
            settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(ask);
            settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
            assert!(handler
                .refresh_source_policy(&turn.local_task_id, &turn.runtime, &mut turn.request)
                .unwrap());
            handler.apply_role_grant(&mut turn, Some(&grant), Some(&connection));
            assert_eq!(
                turn.request
                    .stand_in_task_permissions
                    .unwrap()
                    .permission_mode,
                StandInPermissionMode::WorkspaceWrite
            );
            assert_eq!(turn.request.extra["origin"]["askBeforeAct"], ask);
        }
        // A concurrent account switch cannot mix the accepted preset with the
        // replacement account's credentials, even if the launch started offline.
        let pinned = handler.backend_connection_for_launch(&turn.request);
        *handler.backend_connection.lock().unwrap() = None;
        let offline = handler.backend_connection_for_launch(&turn.request);
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "https://other.example".into(),
            authenticated_user_id: Some(8),
            auth_token: "other-token".into(),
            ..Default::default()
        });
        let replacement = handler.backend_connection_for_launch(&turn.request);
        handler.apply_role_grant(&mut turn, Some(&grant), replacement.as_ref());
        assert!(turn.request.stand_in_task_permissions.is_none());
        handler.apply_role_grant(&mut turn, Some(&grant), pinned.as_ref());
        assert_eq!(
            turn.request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::WorkspaceWrite
        );
        let mut launch = turn.request.clone();
        RuntimeWorkRpcHandler::apply_backend_connection_with_snapshot(&mut launch, pinned, false);
        assert_eq!(launch.auth_token.as_deref(), Some("test-token"));
        handler.apply_role_grant(&mut turn, Some(&grant), offline.as_ref());
        assert!(turn.request.stand_in_task_permissions.is_none());
        RuntimeWorkRpcHandler::apply_backend_connection_with_snapshot(
            &mut turn.request,
            offline,
            false,
        );
        assert!(turn.request.auth_token.is_none());
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        for (mode_name, expected) in [
            ("full-access", StandInPermissionMode::FullAccess),
            ("read-only", StandInPermissionMode::ReadOnly),
        ] {
            *mode.lock().unwrap() = mode_name;
            let current = handler.role_grant(&turn).await.unwrap().unwrap();
            handler.apply_role_grant(&mut turn, Some(&current), Some(&connection));
            assert_eq!(
                turn.request
                    .stand_in_task_permissions
                    .unwrap()
                    .permission_mode,
                expected
            );
        }
        *mode.lock().unwrap() = "full-access";
        let before_wait = handler.role_grant(&turn).await.unwrap().unwrap();
        handler.apply_role_grant(&mut turn, Some(&before_wait), Some(&connection));
        assert_eq!(
            turn.request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::FullAccess
        );
        let gate = tokio::sync::Mutex::new(());
        let held = gate.lock().await;
        let after_wait = {
            let pending = handler.lock_automatic_source(&turn, 7, &gate, Some(before_wait));
            tokio::pin!(pending);
            tokio::select! {
                biased;
                _ = &mut pending => panic!("launch must wait for the gate"),
                _ = tokio::task::yield_now() => {}
            }
            *mode.lock().unwrap() = "read-only";
            drop(held);
            let (_guard, refreshed) = pending.await.unwrap();
            refreshed.unwrap()
        };
        handler.apply_role_grant(&mut turn, Some(&after_wait), Some(&connection));
        assert_eq!(
            turn.request
                .stand_in_task_permissions
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        // Permission service downtime keeps the read-only fallback. An explicit
        // credential denial after queueing must stop admission instead.
        for status in [401, 403, 503] {
            response_status.store(200, std::sync::atomic::Ordering::SeqCst);
            let initial = handler.role_grant(&turn).await.unwrap().unwrap();
            let held = gate.lock().await;
            let pending = handler.lock_automatic_source(&turn, 7, &gate, Some(initial));
            tokio::pin!(pending);
            tokio::select! {
                biased;
                _ = &mut pending => panic!("launch must wait for the gate"),
                _ = tokio::task::yield_now() => {}
            }
            response_status.store(status, std::sync::atomic::Ordering::SeqCst);
            drop(held);
            if status == 503 {
                let (_guard, grant) = pending.await.unwrap();
                assert!(grant.is_none());
            } else {
                assert_eq!(pending.await.err().unwrap().code, "permission_denied");
            }
        }
        settings["roles"][0]["connections"] = json!([]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert!(handler
            .refresh_source_policy(&turn.local_task_id, &turn.runtime, &mut turn.request)
            .is_err());
        server.abort();
    });
}

#[test]
fn queued_read_only_work_rechecks_device_owner_after_waiting() {
    crate::test_env::run_with_executor_home(async {
        use std::sync::atomic::{AtomicBool, Ordering};

        let (_root, handler, _store, _, mut request) =
            source_fixture_for_provider("default", "example/mr");
        request.extra.insert("user_id".into(), json!(7));
        let turn = SpawnTurnRequest::new(request.task_id.clone(), "codex".into(), request);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let valid = Arc::new(AtomicBool::new(true));
        let owner_is_valid = valid.clone();
        let app = axum::Router::new().route(
            "/api/devices/runtime-owner",
            axum::routing::get(move || {
                let valid = owner_is_valid.load(Ordering::SeqCst);
                async move {
                    if valid {
                        (axum::http::StatusCode::OK, axum::Json(json!({"id":7})))
                    } else {
                        (axum::http::StatusCode::FORBIDDEN, axum::Json(json!({})))
                    }
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url,
            auth_token: "wg-fixture-device-credential".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        handler
            .verify_runtime_user(&json!({"userId":7}))
            .await
            .unwrap();

        let gate = tokio::sync::Mutex::new(());
        let held = gate.lock().await;
        let pending = handler.lock_automatic_source(&turn, 7, &gate, None);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("launch must wait for the gate"),
            _ = tokio::task::yield_now() => {}
        }
        valid.store(false, Ordering::SeqCst);
        drop(held);

        assert!(
            pending.await.is_err(),
            "a revoked device credential cannot start read-only work"
        );
        server.abort();
    });
}

#[test]
fn primary_source_confirmation_tracks_the_live_scope_policy() {
    let (_root, handler, store, mut settings, mut request) =
        source_confirmation_fixture_for("@primary");
    let task_id = request.task_id.clone();
    handler
        .refresh_stand_in_confirmation(&task_id, "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], false);

    settings["primary"]["connections"][0]["policy"]["askBeforeAct"] = json!(true);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .refresh_stand_in_confirmation(&task_id, "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], true);
}

#[test]
fn source_confirmation_uses_the_host_task_address_for_local_execution() {
    let (_root, handler, _store, _settings, mut request) = source_confirmation_fixture();
    let local_task_id = request.task_id.clone();
    request.task_id.clear();
    request.subtask_id.clear();
    handler
        .refresh_stand_in_confirmation(&local_task_id, "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], false);
    assert_eq!(request.extra["standInDelegation"]["askBeforeAct"], false);
}

#[test]
fn source_confirmation_rejects_a_different_host_task_address() {
    let (_root, handler, _store, _settings, mut request) = source_confirmation_fixture();
    let claimed_task_id = request.task_id.clone();
    request
        .extra
        .insert("runtimeLocalTaskId".into(), json!(claimed_task_id));
    assert_eq!(
        handler
            .refresh_stand_in_confirmation("different-host-task", "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
    assert_eq!(request.extra["origin"]["askBeforeAct"], true);
}

#[tokio::test]
async fn manual_source_followup_restores_host_bindings_before_queueing() {
    let (_root, handler, _store, _settings, mut request) = source_confirmation_fixture();
    handler.turn_scheduler.lock().unwrap().queued_turns.clear();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    let original = original_source_task(&mut request);
    let id = original.local_task_id.clone();
    handler.upsert_local_task(original);
    let (cancel, _cancelled) = tokio::sync::oneshot::channel();
    let (_stopped, stopped) = tokio::sync::oneshot::channel();
    let execution = handler.start_local_task_execution(id.clone(), cancel, stopped);
    let response = handler
        .send_message(json!({
            "taskId":id, "message":"Try another way", "queueIfBusy":true,
            "executionRequest":{"prompt":"Try another way"}
        }))
        .await
        .unwrap();
    assert_eq!(response["accepted"], true, "{response}");
    assert_eq!(response["status"], "queued");
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        let queued = scheduler.queued_turns.front().unwrap();
        assert_eq!(queued.local_task_id, id);
        assert_eq!(
            queued.request.extra["standInSourceBindings"],
            request.extra["standInSourceBindings"]
        );
        assert_eq!(queued.request.extra["origin"]["askBeforeAct"], false);
    }
    assert!(handler.remove_queued_turn(&id).await.unwrap());
    assert!(handler.finish_local_task_execution(&id, execution));
}

#[tokio::test]
async fn manual_source_followup_uses_live_disabled_confirmation_after_original_required_it() {
    let (_root, handler, _store, _settings, mut request) = source_confirmation_fixture();
    handler.turn_scheduler.lock().unwrap().queued_turns.clear();
    // Simulate a DingTalk conversation originally created while askBeforeAct was true,
    // after the user has turned off per-send confirmation in live settings (group-a has false).
    assert_eq!(request.extra["origin"]["askBeforeAct"], true);
    let original = original_source_task(&mut request);
    let id = original.local_task_id.clone();
    assert_eq!(original.runtime_handle["origin"]["askBeforeAct"], true);
    handler.upsert_local_task(original);
    let (cancel, _cancelled) = tokio::sync::oneshot::channel();
    let (_stopped, stopped) = tokio::sync::oneshot::channel();
    let execution = handler.start_local_task_execution(id.clone(), cancel, stopped);
    let response = handler
        .send_message(json!({
            "taskId": id,
            "message": "Continue without per-send confirmation",
            "queueIfBusy": true,
            "executionRequest": {"prompt": "Continue without per-send confirmation"}
        }))
        .await
        .unwrap();
    assert_eq!(response["accepted"], true, "{response}");
    assert_eq!(response["status"], "queued");
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        let queued = scheduler.queued_turns.front().unwrap();
        assert_eq!(queued.local_task_id, id);
        assert_eq!(queued.request.extra["origin"]["askBeforeAct"], false);
        assert!(!crate::runtime_work::stand_in_requires_confirmation(
            &queued.request
        ));
    }
    assert!(handler.remove_queued_turn(&id).await.unwrap());
    assert!(handler.finish_local_task_execution(&id, execution));
}

#[tokio::test]
async fn manual_source_followup_cannot_replace_a_missing_host_binding() {
    let (_root, handler, _store, _settings, mut request) = source_confirmation_fixture();
    let supplied_bindings = request.extra.remove("standInSourceBindings").unwrap();
    let original = original_source_task(&mut request);
    let id = original.local_task_id.clone();
    handler.upsert_local_task(original);
    let error = handler.send_message(json!({
        "taskId":id, "message":"Try another way",
        "executionRequest":{"prompt":"Try another way","standInSourceBindings":supplied_bindings}
    })).await.unwrap_err();
    assert_eq!(error.code, "source_removed");
    assert_eq!(handler.queued_local_task_position(&id), None);
}

#[tokio::test]
async fn manual_source_followup_rechecks_live_authorization_after_restoring_bindings() {
    let (_root, handler, store, mut settings, mut request) = source_confirmation_fixture();
    let original = original_source_task(&mut request);
    let id = original.local_task_id.clone();
    handler.upsert_local_task(original);
    settings["roles"][0]["connections"][0]["policy"]["automatic"] = json!(false);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let error = handler
        .send_message(json!({
            "taskId":id, "message":"Try another way",
            "executionRequest":{"prompt":"Try another way"}
        }))
        .await
        .unwrap_err();
    assert_eq!(error.code, "source_removed");
    assert_eq!(handler.queued_local_task_position(&id), None);
}

#[test]
fn source_confirmation_uses_only_the_current_work_and_live_authorization() {
    let (_root, handler, store, mut settings, mut request) = source_confirmation_fixture();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], false);
    assert_eq!(request.extra["standInDelegation"]["askBeforeAct"], false);
    assert_eq!(request.verified_dingtalk_source, Some((7, "corp".into())));
    let restored: ExecutionRequest = serde_json::from_value(json!(request)).unwrap();
    assert!(restored.verified_dingtalk_source.is_none());
    let source_b = settings["roles"][0]["connections"][1].clone();
    let work_b = store
        .ingest_stand_in_message(
            7,
            "default",
            &source_b,
            &json!({"id":"b-message","text":"Needs confirmation"}),
            None,
        )
        .unwrap();
    let messages_b = store
        .stand_in_messages(7, work_b["id"].as_str().unwrap())
        .unwrap();
    let mut request_b = request.clone();
    request_b.task_id = work_b["taskId"].as_str().unwrap().into();
    request_b.extra.get_mut("origin").unwrap()["workId"] = work_b["id"].clone();
    request_b.extra.insert(
        "standInSourceBindings".into(),
        json!([{"recordId":messages_b[0]["recordId"],"source":messages_b[0]["source"]}]),
    );
    handler
        .refresh_stand_in_confirmation(&request_b.task_id.clone(), "codex", &mut request_b)
        .unwrap();
    assert_eq!(request_b.extra["origin"]["askBeforeAct"], true);

    let mut foreign_binding = request_b.clone();
    foreign_binding.extra.get_mut("origin").unwrap()["workId"] =
        request.extra["origin"]["workId"].clone();
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut foreign_binding)
            .unwrap_err()
            .code,
        "source_removed"
    );

    settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(true);
    settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], true);
    assert_eq!(request.extra["standInDelegation"]["askBeforeAct"], true);
    settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(false);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert_eq!(request.extra["origin"]["askBeforeAct"], false);
    assert_eq!(request.extra["standInDelegation"]["askBeforeAct"], false);
}

#[test]
fn source_confirmation_rejects_removed_or_paused_sources_before_resuming() {
    let (_root, handler, store, mut settings, mut request) = source_confirmation_fixture();
    settings["roles"][0]["connections"][0]["policy"]["automatic"] = json!(false);
    settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
    settings["roles"][0]["connections"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
}

#[test]
fn source_confirmation_cannot_be_downgraded_using_forged_or_missing_binding_fields() {
    let (_root, handler, _store, settings, mut request) = source_confirmation_fixture();
    let original = request.extra["standInSourceBindings"].clone();
    let id = request.task_id.clone();
    request.extra.insert(
        "standInSourceBindings".into(),
        json!([original[0], original[0]]),
    );
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&id, "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
    request
        .extra
        .insert("standInSourceBindings".into(), original.clone());

    request.extra.get_mut("standInSourceBindings").unwrap()[0]["source"] =
        settings["roles"][0]["connections"][1].clone();
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
    request
        .extra
        .insert("standInSourceBindings".into(), original);
    request.extra.get_mut("standInSourceBindings").unwrap()[0]["recordId"] =
        json!("invented-message");
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
    request.extra.remove("standInSourceBindings");
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
}

#[test]
fn collection_partition_changes_do_not_change_existing_work_authority_or_live_confirmation() {
    let (_root, handler, store, mut settings, mut request) = source_confirmation_fixture();
    settings["roles"][0]["connections"][0]["collectionKey"] = json!("selected:first");
    settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(true);
    settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert!(crate::runtime_work::stand_in_requires_confirmation(
        &request
    ));
    settings["roles"][0]["connections"][0]["collectionKey"] = json!("selected:second");
    settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(false);
    settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
        .unwrap();
    assert!(!crate::runtime_work::stand_in_requires_confirmation(
        &request
    ));
    settings["roles"][0]["connections"] = json!([]);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert_eq!(
        handler
            .refresh_stand_in_confirmation(&request.task_id.clone(), "codex", &mut request)
            .unwrap_err()
            .code,
        "source_removed"
    );
}

#[tokio::test]
async fn connection_work_followup_keeps_coordinator_instructions_out_of_visible_message() {
    let (_root, handler, store, _settings, mut request) = source_confirmation_fixture();
    handler.turn_scheduler.lock().unwrap().queued_turns.clear();
    let original = original_source_task(&mut request);
    let id = original.local_task_id.clone();
    let source = store.stand_in_messages(7, &id).unwrap()[0]["source"].clone();
    let initial_ids: Vec<String> = store
        .stand_in_messages(7, &id)
        .unwrap()
        .iter()
        .map(|message| message["recordId"].as_str().unwrap().to_owned())
        .collect();
    store
        .update_stand_in_dispatch(7, &id, &initial_ids, "sent", None)
        .unwrap();
    store
        .ingest_stand_in_message(
            7,
            "default",
            &source,
            &json!({"id":"followup-msg","senderName":"崔嘉琪","text":"@姚四芳 【另一个无关的消息】"}),
            Some(&id),
        )
        .unwrap();
    let followup_ids: Vec<String> = store
        .stand_in_messages(7, &id)
        .unwrap()
        .into_iter()
        .filter(|message| message["dispatchStatus"] == "pending")
        .map(|message| message["recordId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(followup_ids.len(), 1);
    // A running task also owns a scheduler reservation. Keep the queued
    // continuation behind it when the coordinator yields to the dispatcher.
    let active = SpawnTurnRequest::new(id.clone(), original.runtime.clone(), request);
    assert!(handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue(active)
        .is_some());
    handler.upsert_local_task(original);
    let (cancel, _cancelled) = tokio::sync::oneshot::channel();
    let (_stopped, stopped) = tokio::sync::oneshot::channel();
    let execution = handler.start_local_task_execution(id.clone(), cancel, stopped);
    let coordinator_instruction = "Review the new authorized source event and follow up on this work. Preserve all pending user questions and approvals.";
    let dispatched = handler
        .dispatch_connection_work(
            7,
            &id,
            false,
            Some(coordinator_instruction),
            Some(&followup_ids),
        )
        .await
        .unwrap();
    assert_eq!(dispatched["taskId"], id);
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        let queued = scheduler.queued_turns.front().unwrap();
        let prompt = queued.request.prompt.as_str().unwrap();
        assert!(
            prompt.contains(coordinator_instruction),
            "Model prompt must retain internal coordinator instructions"
        );
        let visible = queued.request.extra["runtime_generated_user_message"]["message"]
            .as_str()
            .unwrap();
        assert!(
            visible.contains("@姚四芳 【另一个无关的消息】"),
            "Visible message must display the incoming source event: {visible}"
        );
        assert!(
            !visible.contains(coordinator_instruction),
            "Internal coordinator instructions must not leak into user-visible message: {visible}"
        );
        assert_eq!(
            queued.request.extra["runtime_generated_user_message"]["source"],
            json!({"source": "connection_work"})
        );
    }
    assert!(handler.remove_queued_turn(&id).await.unwrap());
    assert!(handler.finish_local_task_execution(&id, execution));
    assert!(handler
        .turn_scheduler
        .lock()
        .unwrap()
        .finish(&id)
        .is_empty());
}

#[test]
fn custom_email_unverified_or_missing_reply_address_triggers_user_approval_with_or_without_manifest(
) {
    use crate::agents::stand_in_approval_for_test as stand_in_approval;
    use crate::protocol::{StandInCommandApproval, StandInPermissionMode, StandInTaskPermissions};

    const CUSTOM_MAIL_PROVIDER: &str = "@example/custom-mail/inbox";

    crate::test_env::run_with_executor_home(async {
        let manifest = json!({
            "name": "@example/custom-mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "inbox",
                        "uses": [],
                        "channel": "email",
                        "actions": [{"id": "send_email", "resourceKinds": ["inbox"]}]
                    }]
                }
            }
        });

        for manifest_loaded in [false, true] {
            if manifest_loaded {
                crate::runtime_work::connection_host::set_managed_manifests(vec![manifest.clone()]);
            } else {
                crate::runtime_work::connection_host::clear_account_manifests();
            }

            let root = tempfile::tempdir().unwrap();
            let handler = isolated_runtime_work_handler_for_device(root.path(), "mac");
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let mut settings = store.personal_stand_in(7, "mac").unwrap();
            let mut role = crate::test_env::stand_in_role("mac");
            // When manifest is unloaded, `channel: "email"` identifies the email channel on
            // the persisted source; when manifest is loaded, omitting `channel` exercises
            // `connection_host::provider_channel`.
            let mut source = json!({
                "providerId": CUSTOM_MAIL_PROVIDER,
                "profile": "owner@example.com",
                "kind": "inbox",
                "id": "INBOX",
                "name": "owner@example.com",
                "policy": { "automatic": true, "askBeforeAct": false }
            });
            if !manifest_loaded {
                source["channel"] = json!("email");
            }
            role["enabled"] = json!(true);
            role["connections"] = json!([source.clone()]);
            settings["roles"] = json!([role]);
            store.save_personal_stand_in(7, "mac", settings).unwrap();

            let ai_permissions = StandInTaskPermissions {
                permission_mode: StandInPermissionMode::WorkspaceWrite,
                command_approval: Some(StandInCommandApproval::Ai),
            };

            // 1. Both explicit replyAddressVerified=false AND omitted replyAddressVerified
            //    must force askBeforeAct=true and owner ("user") review even when AI command
            //    approval is granted and regardless of whether managed manifests are loaded.
            for (uid, event) in [
                (
                    "31",
                    json!({
                        "id": "INBOX:31",
                        "senderId": "sender@example.com",
                        "senderName": "Sender",
                        "replyAddressVerified": false,
                        "text": "Subject: Notice\nFrom: sender@example.com\n\nPlease confirm."
                    }),
                ),
                (
                    "32",
                    json!({
                        "id": "INBOX:32",
                        "senderId": "sender@example.com",
                        "senderName": "Sender",
                        "text": "Subject: Legacy\nFrom: sender@example.com\n\nMissing flag."
                    }),
                ),
            ] {
                let (work, record) = store
                    .ingest_stand_in_message_with_record(7, "default", &source, &event, None)
                    .unwrap();
                let work_id = work["id"].as_str().unwrap().to_owned();
                let record_id = record["recordId"].as_str().unwrap().to_owned();
                let link = RuntimeTaskLink {
                    local_task_id: work_id.clone(),
                    runtime: "codex".into(),
                    thread_id: Some(format!("thread-{uid}")),
                    workspace_path: root.path().to_string_lossy().into_owned(),
                    runtime_handle: json!({
                        "origin": {
                            "type": "connection_work",
                            "initiatedBy": "stand_in",
                            "userId": 7,
                            "deviceId": "mac",
                            "standInId": "default",
                            "workId": work_id,
                            "sourceProvider": CUSTOM_MAIL_PROVIDER,
                            "askBeforeAct": false
                        },
                        "executionRequest": {
                            "prompt": "initial",
                            "user_id": 7,
                            "model_config": { "model_id": "test-model" },
                            "standInSourceBindings": [{
                                "recordId": record_id,
                                "source": source
                            }]
                        }
                    }),
                    ..Default::default()
                };
                handler.upsert_local_task(link.clone());
                let initial: ExecutionRequest =
                    serde_json::from_value(link.runtime_handle["executionRequest"].clone())
                        .unwrap();
                assert!(handler
                    .turn_scheduler
                    .lock()
                    .unwrap()
                    .enqueue(SpawnTurnRequest::new(
                        work_id.clone(),
                        link.runtime.clone(),
                        initial,
                    ))
                    .is_some());
                let (cancel, _cancelled) = tokio::sync::oneshot::channel();
                let (_stopped, stopped) = tokio::sync::oneshot::channel();
                let execution =
                    handler.start_local_task_execution(work_id.clone(), cancel, stopped);
                handler
                    .dispatch_connection_work(7, &work_id, false, None, Some(&[record_id]))
                    .await
                    .unwrap();
                let mut queued = {
                    let scheduler = handler.turn_scheduler.lock().unwrap();
                    scheduler.queued_turns.front().unwrap().request.clone()
                };
                assert!(handler.remove_queued_turn(&work_id).await.unwrap());
                assert!(handler.finish_local_task_execution(&work_id, execution));
                assert!(handler
                    .turn_scheduler
                    .lock()
                    .unwrap()
                    .finish(&work_id)
                    .is_empty());

                assert_eq!(
                    queued.extra["origin"]["askBeforeAct"], true,
                    "manifest_loaded={manifest_loaded} uid={uid}"
                );
                queued.extra.get_mut("origin").unwrap()["askBeforeAct"] = json!(false);
                queued.stand_in_command_approval = Some(StandInCommandApproval::Ai);
                queued.stand_in_task_permissions = Some(ai_permissions);
                handler
                    .refresh_stand_in_confirmation(&work_id, "codex", &mut queued)
                    .unwrap();
                assert_eq!(queued.extra["origin"]["askBeforeAct"], true);
                assert!(crate::runtime_work::stand_in_requires_confirmation(&queued));
                assert_eq!(
                    stand_in_approval::native_reviewer(&queued),
                    Some("user"),
                    "manifest_loaded={manifest_loaded} uid={uid}"
                );
                let policy = crate::agents::CodexApprovalPolicy::resolve(&queued);
                assert!(policy.single_approval);
                assert!(!policy.automatic_commands);
                let overrides = stand_in_approval::stand_in_mcp_approval_overrides(
                    &queued,
                    root.path(),
                    &["mcp_servers.wework_stand_in.url=\"http://127.0.0.1:1/mcp\"".into()],
                    &serde_json::Map::new(),
                )
                .unwrap();
                assert!(overrides.contains(
                    &"mcp_servers.wework_stand_in.tools.send_email.approval_mode=\"prompt\""
                        .to_owned()
                ));
            }

            // 2. Verified single-address Reply-To message retains continuous_reply without user card.
            let (verified_work, verified_record) = store
                .ingest_stand_in_message_with_record(
                    7,
                    "default",
                    &source,
                    &json!({
                        "id": "INBOX:33",
                        "senderId": "sender@example.com",
                        "senderName": "Sender",
                        "replyAddressVerified": true,
                        "text": "Subject: Notice\nFrom: sender@example.com\nReply-To: reply@example.com\n\nPlease confirm."
                    }),
                    None,
                )
                .unwrap();
            let verified_id = verified_work["id"].as_str().unwrap().to_owned();
            let verified_record_id = verified_record["recordId"].as_str().unwrap().to_owned();
            let verified_link = RuntimeTaskLink {
                local_task_id: verified_id.clone(),
                runtime: "codex".into(),
                thread_id: Some("thread-33".into()),
                workspace_path: root.path().to_string_lossy().into_owned(),
                runtime_handle: json!({
                    "origin": {
                        "type": "connection_work",
                        "initiatedBy": "stand_in",
                        "userId": 7,
                        "deviceId": "mac",
                        "standInId": "default",
                        "workId": verified_id,
                        "sourceProvider": CUSTOM_MAIL_PROVIDER,
                        "askBeforeAct": false
                    },
                    "executionRequest": {
                        "prompt": "initial",
                        "user_id": 7,
                        "model_config": { "model_id": "test-model" },
                        "standInSourceBindings": [{
                            "recordId": verified_record_id,
                            "source": source
                        }]
                    }
                }),
                ..Default::default()
            };
            handler.upsert_local_task(verified_link.clone());
            let initial_verified: ExecutionRequest =
                serde_json::from_value(verified_link.runtime_handle["executionRequest"].clone())
                    .unwrap();
            assert!(handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue(SpawnTurnRequest::new(
                    verified_id.clone(),
                    "codex".into(),
                    initial_verified,
                ))
                .is_some());
            let (cancel2, _cancelled2) = tokio::sync::oneshot::channel();
            let (_stopped2, stopped2) = tokio::sync::oneshot::channel();
            let execution2 =
                handler.start_local_task_execution(verified_id.clone(), cancel2, stopped2);
            handler
                .dispatch_connection_work(7, &verified_id, false, None, Some(&[verified_record_id]))
                .await
                .unwrap();
            let mut queued_verified = {
                let scheduler = handler.turn_scheduler.lock().unwrap();
                scheduler.queued_turns.front().unwrap().request.clone()
            };
            assert!(handler.remove_queued_turn(&verified_id).await.unwrap());
            assert!(handler.finish_local_task_execution(&verified_id, execution2));
            assert!(handler
                .turn_scheduler
                .lock()
                .unwrap()
                .finish(&verified_id)
                .is_empty());

            queued_verified.stand_in_command_approval = Some(StandInCommandApproval::Ai);
            handler
                .refresh_stand_in_confirmation(&verified_id, "codex", &mut queued_verified)
                .unwrap();
            assert_eq!(queued_verified.extra["origin"]["askBeforeAct"], false);
            assert!(!crate::runtime_work::stand_in_requires_confirmation(
                &queued_verified
            ));
            assert_eq!(
                stand_in_approval::native_reviewer(&queued_verified),
                Some("user")
            );
            queued_verified.stand_in_task_permissions = Some(ai_permissions);
            assert_eq!(
                stand_in_approval::native_reviewer(&queued_verified),
                Some("auto_review"),
                "manifest_loaded={manifest_loaded}"
            );
        }

        crate::runtime_work::connection_host::clear_account_manifests();
    });
}
