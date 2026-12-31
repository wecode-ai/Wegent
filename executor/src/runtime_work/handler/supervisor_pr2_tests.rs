// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use super::*;
use crate::runtime_work::supervisor_review;

#[test]
fn generic_acp_is_hard_rejected_while_claude_code_is_accepted_for_supervision() {
    let acp_selection = json!({
        "modelName": "acp:opencode:default",
        "modelType": "runtime",
        "options": { "providerInstanceId": "acp-inst-1" }
    });
    assert!(validate_supervisor_model_selection(&acp_selection).is_err());

    let acp_by_option = json!({
        "modelName": "some-model",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "acp" }
    });
    assert!(validate_supervisor_model_selection(&acp_by_option).is_err());

    let claude_selection = json!({
        "modelName": "claude_code:claude-sonnet-4-6",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "claude_code" }
    });
    assert!(validate_supervisor_model_selection(&claude_selection).is_ok());

    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-proto-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let _empty_claude_home = crate::test_env::ScalarEnv::set(
        "WEGENT_CLAUDE_HOME",
        home.path().join("no-claude").to_str().unwrap(),
    );
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "runtime": "acp",
            "providerInstanceId": "acp-inst-1"
        }))
        .is_err());
    // Claude Code without a resolvable upstream endpoint fails closed at configure time.
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "wework_model_kind": "claude-code",
            "model_id": "claude-sonnet-4-6"
        }))
        .is_err());
    // Claude Code with a configured model-interface API endpoint is accepted.
    assert!(handler
        .validate_supervisor_runtime_config(&json!({
            "wework_model_kind": "model-interface",
            "runtime": "claude_code",
            "runnerModelRuntime": "claude_code",
            "upstream_api_format": "anthropic-messages",
            "base_url": "http://127.0.0.1:18080/v1",
            "api_key": "test-key",
            "model_id": "claude-sonnet-4-6"
        }))
        .is_ok());
}

#[test]
fn native_claude_supervisor_rejects_retargeting_after_save_and_restart() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "WEGENT_CLAUDE_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    // Catalog discovery checks executable permissions without launching Claude.
    let binary = home.path().join("claude.exe");
    crate::test_env::install_executable(&binary, "");
    let _binary = crate::test_env::ScalarEnv::set("CLAUDE_BINARY_PATH", binary.to_str().unwrap());
    let configure =
        |tenant: &str| {
            std::fs::write(home.path().join("settings.json"), json!({
            "model":"review",
            "env":{"WEGENT_CLAUDE_PROVIDER_ID":"team", "ANTHROPIC_API_KEY":"fixture-key",
                   "ANTHROPIC_BASE_URL":format!("https://provider.example/api?tenant={tenant}")}
        }).to_string()).unwrap();
        };
    let open = || {
        let mut handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "local",
            home.path().join("missing-codex").to_str().unwrap(),
            broadcast::channel(8).0,
            None,
            None,
        );
        handler.store = RuntimeWorkStore::open_device(
            home.path().join("index.json"),
            &home.path().join("tasks.sqlite"),
            true,
        );
        handler
    };
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let handler = open();
        handler.store.try_upsert_task(RuntimeTaskLink {
            local_task_id: "review-task".into(),
            workspace_path: home.path().to_string_lossy().into_owned(),
            runtime: "claude_code".into(),
            status: "done".into(),
            runtime_handle: json!({
                "executorSession":{"sessionId":"session"},
                "messages":[{"role":"assistant","content":"Current progress","status":"done","turnId":"turn"}],
                "lastTurnId":"turn"
            }),
            ..RuntimeTaskLink::default()
        }).unwrap();
        let settings = json!({
            "taskId":"review-task", "mode":"suggest", "triggerMode":"manual",
            "claudeNativeEndpoint":"forged",
            "modelSelection":{"modelType":"runtime","modelName":"review",
                "options":{"runnerModelRuntime":"claude_code","runnerModelProvider":"team"}},
            "modelConfig":{"runtime":"claude_code","model_id":"review"}
        });
        for iteration in 0..2 {
            configure("first");
            let saved = handler.dispatch_method("runtime.tasks.supervisor.set", settings.clone()).await.unwrap();
            assert!(saved["supervisor"]["claudeNativeEndpoint"].as_str().unwrap().starts_with("claude:"));
            let serialized = saved.to_string();
            assert!(!serialized.contains("fixture-key") && !serialized.contains("provider.example"));
            configure("second");
            let peer;
            let reader = if iteration == 0 { &handler } else { peer = open(); &peer };
            let (_sender, rx) = watch::channel(false);
            let mut evaluated = None;
            let error = reader.evaluate_task_supervisor(
                "review-task", None, true, SupervisorRunOverride::default(), rx, &mut evaluated
            ).await.unwrap_err();
            assert!(error.contains("save supervisor settings again"), "{error}");
        }
    });
}

#[test]
fn configured_supervisor_enforces_interval_floor_deep_restriction_and_breaker_bounds() {
    let base_selection = json!({
        "modelName": "claude_code:claude-sonnet-4-6",
        "modelType": "runtime",
        "options": { "runnerModelRuntime": "claude_code" }
    });

    // Interval + deep -> rejected.
    let err = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "deep",
            "triggerMode": "interval",
            "intervalSeconds": 60
        }),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "bad_request");

    // Explicit interval < 60s -> rejected.
    let err = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "fast",
            "triggerMode": "interval",
            "intervalSeconds": 30
        }),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "bad_request");

    // Breaker bounds 1..=10 enforced.
    assert!(configured_supervisor(
        &json!({
            "mode": "auto",
            "modelSelection": base_selection,
            "maxAutoCorrectionsPerUserTurn": 0
        }),
        None,
    )
    .is_err());
    assert!(configured_supervisor(
        &json!({
            "mode": "auto",
            "modelSelection": base_selection,
            "maxAutoCorrectionsPerUserTurn": 11
        }),
        None,
    )
    .is_err());

    let mut fast = json!({
        "modelSelection": base_selection,
        "reviewMode": "fast",
        "reviewTargets": { "commitRange": "HEAD~1..HEAD" }
    });
    assert_eq!(
        configured_supervisor(&fast, None).unwrap_err().code,
        "bad_request"
    );
    fast["dataEgressAcknowledged"] = json!(true);
    let saved = configured_supervisor(&fast, None).unwrap();
    assert!(configured_supervisor(
        &json!({"dataEgressAcknowledged": false}),
        Some(saved.clone())
    )
    .is_err());
    let chat_only = configured_supervisor(
        &json!({"dataEgressAcknowledged": false, "reviewTargets": null}),
        Some(saved),
    )
    .unwrap();
    assert!(chat_only.review_targets.is_none());
    assert!(!chat_only.data_egress_acknowledged);

    // Valid on_turn_complete + deep + targets + breaker succeeds.
    let ok = configured_supervisor(
        &json!({
            "mode": "suggest",
            "modelSelection": base_selection,
            "reviewMode": "deep",
            "triggerMode": "on_turn_complete",
            "maxAutoCorrectionsPerUserTurn": 4,
            "dataEgressAcknowledged": true,
            "reviewTargets": { "filePaths": ["docs/spec.md"], "commitRange": "HEAD~1..HEAD" }
        }),
        None,
    )
    .unwrap();
    assert_eq!(ok.review_mode, "deep");
    assert_eq!(ok.trigger_mode, "on_turn_complete");
    assert_eq!(ok.max_auto_corrections_per_user_turn, 4);
    assert!(ok.data_egress_acknowledged);

    for seconds in [10, 30] {
        let legacy = configured_supervisor(
            &json!({"modelSelection":base_selection,"intervalSeconds":seconds}),
            None,
        )
        .unwrap();
        assert_eq!(legacy.trigger_mode, "interval");
        assert_eq!(legacy.interval_seconds, seconds);
    }
}

#[test]
fn invalid_supervisor_settings_never_schedule_or_replace_a_review() {
    crate::test_env::run_with_executor_home(async {
        use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;

        let home = tempfile::tempdir().unwrap();
        let mut handler = isolated_runtime_work_handler_for_device(home.path(), "device");
        handler.store = RuntimeWorkStore::open_device(
            home.path().join("index.json"),
            &home.path().join("tasks.sqlite"),
            true,
        );
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        let selection = json!({"modelType":"public","modelName":"review","options":{
            "weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"1"
        }});
        let create = json!({
            "schemaVersion":2, "deviceId":"device","runtime":"claude_code","taskId":"new-task",
            "message":"Start","workspacePath":home.path(),
            "initialSupervisor":{"mode":"v2_auto","triggerMode":false,
                "intervalSeconds":10,"modelSelection":selection},
            "executionRequest":{"task_id":"new-task","subtask_id":"start","prompt":"Start","new_session":true}
        });
        let err = handler
            .dispatch_method("runtime.tasks.create", create)
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_request", "{err:?}");
        assert!(err.message.contains("triggerMode"));
        assert!(handler.store.get_task("new-task").is_none());

        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                thread_id: Some("thread".into()),
                runtime: "codex".into(),
                status: "active".into(),
                ..Default::default()
            })
            .unwrap();
        let save = |args| handler.dispatch_method("runtime.tasks.supervisor.set", args);
        let settings = json!({"taskId":"task", "mode":"v2_auto", "modelSelection":selection});
        for invalid in [
            json!({"triggerMode":false,"intervalSeconds":10}),
            json!({"trigger_mode":"  "}),
            json!({"triggerMode":"interval","trigger_mode":"manual"}),
            json!({"reviewMode":null}),
            json!({"review_mode":[]}),
            json!({"intervalSeconds":"60"}),
            json!({"interval_seconds":-1}),
            json!({"maxAutoCorrectionsPerUserTurn":-1}),
            json!({"max_auto_corrections_per_user_turn":1.5}),
            json!({"instructions":false}),
        ] {
            let mut request = settings.clone();
            request
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            let err = save(request).await.unwrap_err();
            assert_eq!(err.code, "bad_request", "{invalid}: {err:?}");
        }
        assert!(handler.store.get_task("task").unwrap().supervisor.is_none());
        let mut manual = settings;
        manual["trigger_mode"] = json!(" manual ");
        manual["review_mode"] = json!("fast");
        manual["max_auto_corrections_per_user_turn"] = json!(2);
        save(manual.clone()).await.unwrap();
        let before = handler.store.get_task("task").unwrap();
        let saved = before.supervisor.unwrap();
        assert_eq!(saved.trigger_mode, "manual");
        assert_eq!(saved.max_auto_corrections_per_user_turn, 2);
        manual["max_auto_corrections_per_user_turn"] = Value::Null;
        assert_eq!(save(manual).await.unwrap_err().code, "bad_request");
        let err = handler
            .dispatch_method(
                "runtime.tasks.supervisor.run_now",
                json!({"taskId":"task", "reviewMode":false}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_request");
        assert!(err.message.contains("reviewMode"));
        assert_eq!(
            handler.store.get_task("task").unwrap().snapshot_revision,
            before.snapshot_revision
        );
        assert!(handler.scan_due_supervised_task_ids(now_ms()).is_empty());
        assert!(handler.supervisor_cancels.lock().unwrap().is_empty());

        // A direct provider can run Deep, but cannot enforce a text-only Fast request.
        let _codex_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", home.path().to_str().unwrap());
        std::fs::write(
            home.path().join("config.toml"),
            "[model_providers.custom]\nbase_url = 'https://example.invalid/v1'\nwire_api = 'responses'\n",
        )
        .unwrap();
        let mut native = json!({
            "taskId":"task", "mode":"suggest", "triggerMode":"manual",
            "reviewMode":"deep", "dataEgressAcknowledged":true,
            "modelSelection":{"modelType":"runtime","modelName":"codex:review",
                "options":{"runnerModelRuntime":"codex"}},
            "modelConfig":{"model_id":"review", "model_provider":"custom",
                "wework_model_kind":"codex-provider",
                "runtime_config":{"codex":{"use_user_config":true,"configured":true}}}
        });
        let deep = save(native.clone()).await.unwrap();
        assert_eq!(deep["supervisor"]["reviewMode"], "deep");
        let revision = handler.store.get_task("task").unwrap().snapshot_revision;
        native["reviewMode"] = json!("fast");
        let error = save(native.clone()).await.unwrap_err();
        assert_eq!(error.code, "unsupported_model_protocol");
        assert!(error.message.contains("text-only"));
        let error = handler
            .dispatch_method(
                "runtime.tasks.supervisor.run_now",
                json!({"taskId":"task", "reviewMode":"fast"}),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "unsupported_review_mode");
        assert!(error.message.contains("text-only"));
        let kept = handler.store.get_task("task").unwrap();
        assert_eq!(kept.snapshot_revision, revision);
        assert_eq!(kept.supervisor.unwrap().review_mode, "deep");
        assert!(handler.supervisor_cancels.lock().unwrap().is_empty());

        // A subscription uses the local proxy without a provider API key.
        let _subscription =
            crate::test_env::ScalarEnv::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "true");
        native["modelConfig"]["model_provider"] = json!("openai");
        native["modelConfig"]["wework_model_kind"] = json!("codex-official");
        let fast = save(native).await.unwrap();
        assert_eq!(fast["supervisor"]["reviewMode"], "fast");
    });
}

#[test]
fn legacy_supervisor_save_keeps_manual_scheduling_and_scopes_workspace_consent() {
    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler.store = RuntimeWorkStore::open_device(
            home.path().join("index.json"),
            &home.path().join("tasks.sqlite"),
            true,
        );
        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "conversation".into(),
                runtime: "codex".into(),
                status: "active".into(),
                ..Default::default()
            })
            .unwrap();
        let save = |input| handler.dispatch_method("runtime.tasks.supervisor.set", input);
        let state = || {
            handler
                .store
                .get_task("conversation")
                .unwrap()
                .supervisor
                .unwrap()
        };
        let mut input = json!({
            "taskId":"conversation", "mode":"suggest", "intervalSeconds":60,
            "modelSelection":{"modelType":"public","modelName":"review","options":{
                "weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"1"
            }}
        });
        for change in ["provider", "model"] {
            let mut approved = input.clone();
            approved["mode"] = json!("v2_auto");
            approved["triggerMode"] = json!("manual");
            approved["reviewTargets"] = json!({"filePaths":["src/lib.rs"]});
            approved["dataEgressAcknowledged"] = json!(true);
            save(approved).await.unwrap();
            assert_eq!(state().mode, "auto");
            assert_eq!(state().trigger_mode, "manual");
            let mut invalid = input.clone();
            invalid["dataEgressAcknowledged"] = Value::Null;
            assert_eq!(save(invalid).await.unwrap_err().code, "bad_request");
            assert_eq!(state().mode, "auto");
            input["instructions"] = json!("Verify the answer");
            save(input.clone()).await.unwrap();
            assert!(state().data_egress_acknowledged);
            assert!(state().review_targets.is_some());
            if change == "provider" {
                input["modelSelection"]["options"]["weworkCloudModelResourceUserId"] = json!("2");
            } else {
                input["modelSelection"]["modelName"] = json!("another");
            }
            save(input.clone()).await.unwrap();
            let saved = state();
            assert_eq!(saved.trigger_mode, "manual");
            assert!(!saved.data_egress_acknowledged);
            assert!(saved.review_targets.is_none());
            assert!(handler.scan_due_supervised_task_ids(now_ms()).is_empty());
        }
        let mut local = json!({
            "taskId":"conversation", "mode":"v2_suggest", "triggerMode":"manual",
            "dataEgressAcknowledged":true,
            "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
            "modelConfig":{"wework_model_kind":"model-interface", "model_id":"review",
                "upstream_api_format":"openai-responses", "base_url":"http://127.0.0.1:1/v1"}
        });
        save(local.clone()).await.unwrap();
        assert!(state().data_egress_acknowledged);
        local["mode"] = json!("suggest");
        local
            .as_object_mut()
            .unwrap()
            .remove("dataEgressAcknowledged");
        local.as_object_mut().unwrap().remove("triggerMode");
        local["modelConfig"]["base_url"] = json!("http://127.0.0.1:2/v1");
        save(local).await.unwrap();
        assert!(!state().data_egress_acknowledged);
        assert_eq!(state().trigger_mode, "manual");
    });
}

#[test]
fn owner_supervisor_rechecks_target_and_does_not_transfer_workspace_access() {
    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler.store = RuntimeWorkStore::open_device(
            home.path().join("index.json"),
            &home.path().join("tasks.sqlite"),
            true,
        );
        let workspace = home.path().display().to_string();
        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "conversation".into(),
                workspace_path: workspace.clone(),
                runtime: "codex".into(),
                status: "active".into(),
                supervisor: Some(RuntimeSupervisorState {
                    review_mode: "deep".into(),
                    trigger_mode: "manual".into(),
                    review_targets: Some(json!({"filePaths":["src/lib.rs"]})),
                    data_egress_acknowledged: true,
                    max_auto_corrections_per_user_turn: 1,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        let mut settings = json!({
            "taskId":"conversation", "mode":"suggest", "intervalSeconds":30,
            "expectedSupervisorTarget":{
                "taskId":"conversation", "runtime":"codex", "workspacePath":workspace,
                "threadId":null, "sessionId":null, "expiresAt":now_ms()+60_000
            },
            "modelSelection":{"modelType":"public", "modelName":"review", "options":{
                "weworkCloudModelNamespace":"default", "weworkCloudModelResourceUserId":"1"
            }}
        });
        let saved = handler.set_task_supervisor(settings.clone()).await.unwrap();
        assert_eq!(saved["accepted"], true);
        let link = handler.store.get_task("conversation").unwrap();
        let state = link.supervisor.unwrap();
        assert_eq!(state.review_mode, "fast");
        assert_eq!(state.trigger_mode, "interval");
        assert_eq!(state.interval_seconds, 30);
        assert!(state.review_targets.is_none());
        assert!(!state.data_egress_acknowledged);
        assert_eq!(state.max_auto_corrections_per_user_turn, 1);

        // Change the target after configuration starts but before publication.
        let gate = handler.task_send_gate("conversation");
        let held = gate.lock().await;
        settings["mode"] = json!("auto");
        let mut saving = Box::pin(handler.set_task_supervisor(settings));
        assert!(futures_util::poll!(&mut saving).is_pending());
        handler
            .store
            .update_task_metadata("conversation", |task| {
                task.runtime_handle["origin"] = json!({"type":"issue_dispatch"});
            })
            .unwrap();
        drop(held);
        assert_eq!(saving.await.unwrap_err().code, "permission_denied");
        let current = handler.store.get_task("conversation").unwrap();
        assert_eq!(
            current.supervisor_config_revision,
            link.supervisor_config_revision
        );
        assert_eq!(current.supervisor.unwrap().mode, "suggest");
    });
}

#[test]
fn manual_and_on_turn_complete_trigger_modes_respect_scheduling_boundaries() {
    let manual = RuntimeTaskLink {
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(&manual, false, 1_000_000));
    assert!(!supervisor_needs_scheduled_check(&manual, true, 1_000_000));

    let on_turn = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            review_mode: "deep".to_owned(),
            last_evaluated_at: Some(400),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    // Never fires while active; fires once completed_at > last_evaluated_at when idle.
    assert!(!supervisor_needs_scheduled_check(&on_turn, true, 1_000_000));
    assert!(supervisor_needs_scheduled_check(&on_turn, false, 1_000_000));

    for status in ["failed", "cancelled", "stopped"] {
        let mut interrupted = on_turn.clone();
        interrupted.status = status.to_owned();
        assert!(!supervisor_needs_scheduled_check(
            &interrupted,
            false,
            1_000_000
        ));
        assert!(!matching_supervisor_ref(&interrupted, &on_turn));
    }
    let mut advanced = on_turn.clone();
    advanced.runtime_handle = json!({"lastTurnId":"next"});
    assert!(!matching_supervisor_ref(&advanced, &on_turn));

    // Never fires on a brand-new task that has not completed a turn yet.
    let uncompleted = RuntimeTaskLink {
        thread_id: Some("thread-1".to_owned()),
        completed_at: None,
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            review_mode: "deep".to_owned(),
            last_evaluated_at: None,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &uncompleted,
        false,
        1_000_000
    ));

    // Transient error in `suggest` + `on_turn_complete` retries after 60s backoff up to 3 attempts,
    // then stops retrying instead of looping indefinitely.
    let transient_err = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "error".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(2_000),
            last_error: Some("transient timeout".to_owned()),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &transient_err,
        false,
        61_999
    ));
    assert!(supervisor_needs_scheduled_check(
        &transient_err,
        false,
        62_000
    ));

    let exhausted_err = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "error".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(182_000),
            completion_failures: Some(crate::runtime_work::response::CompletionFailures {
                id: "completed-at:1000".into(),
                count: 3,
            }),
            last_error: Some("persistent timeout".to_owned()),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &exhausted_err,
        false,
        500_000
    ));

    // Circuit-breaker notice (status = "active") must NEVER trigger error retries.
    let breaker_notice = RuntimeTaskLink {
        status: "done".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        completed_at: Some(1_000),
        supervisor: Some(RuntimeSupervisorState {
            mode: "suggest".to_owned(),
            status: "active".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            interval_seconds: 60,
            last_evaluated_at: Some(2_000),
            last_error: Some(circuit_breaker_notice(3)),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(!supervisor_needs_scheduled_check(
        &breaker_notice,
        false,
        500_000
    ));

    // Manual trigger never gates completion notifications.
    let manual_done = RuntimeTaskLink {
        status: "done".to_owned(),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(manual_done.supervisor_completion_id().is_none());
}

#[test]
fn evaluate_task_supervisor_trips_circuit_breaker_and_reset_clears_notice() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            use axum::{routing::post, Json, Router};

            let output = json!({
                "correction": "Add missing boundary validation",
                "rationale": "Edge case was not checked"
            })
            .to_string();
            let reply = |output: String| {
                format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type": "response.output_text.delta", "delta": output}),
                    json!({"type": "response.completed", "response": {"status": "completed"}})
                )
            };
            let initial_reply = reply(output);
            let manual_reply = reply(json!({"correction":null,"rationale":"Done"}).to_string());
            let workspace = home.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            crate::runtime_work::handler::tests::run_test_git(&workspace, &["init", "-q"]);
            std::fs::write(workspace.join("notes.txt"), "untracked-review-marker").unwrap();
            let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
            let app = Router::new().route(
                "/v1/responses",
                post(move |Json(body): Json<Value>| {
                    let request = body.to_string();
                    let reply = if request.contains("untracked-review-marker") {
                        initial_reply.clone()
                    } else {
                        manual_reply.clone()
                    };
                    sent.send(request).unwrap();
                    async move { ([("content-type", "text/event-stream")], reply) }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let (events, _) = broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "sup-eval-breaker",
                home.path().join("missing-codex").to_str().unwrap(),
                events,
                None,
                None,
            );
            let mut task = RuntimeTaskLink {
                local_task_id: "task-eval-breaker".to_owned(),
                workspace_path: workspace.to_str().unwrap().to_owned(),
                runtime: "claude_code".to_owned(),
                status: "done".to_owned(),
                completed_at: Some(now_ms()),
                supervisor_config_revision: 1,
                runtime_handle: json!({
                    "executorSession": {"sessionId": "sess-1"},
                    "messages": [{
                        "role": "assistant",
                        "content": "Implemented feature without bounds check",
                        "status": "done",
                        "turnId": "turn-1"
                    }],
                    "lastTurnId": "turn-1"
                }),
                supervisor: Some(RuntimeSupervisorState {
                    mode: "auto".to_owned(),
                    status: "active".to_owned(),
                    trigger_mode: "on_turn_complete".to_owned(),
                    review_mode: "fast".to_owned(),
                    data_egress_acknowledged: true,
                    review_targets: Some(json!({"includeUntracked":true})),
                    max_auto_corrections_per_user_turn: 2,
                    consecutive_auto_corrections: 2,
                    model_selection: Some(json!({
                        "modelType": "runtime",
                        "modelName": "local-model:review"
                    })),
                    ..RuntimeSupervisorState::default()
                }),
                ..RuntimeTaskLink::default()
            };
            handler.store.upsert_task(task.clone());
            assert_eq!(
                handler.scan_due_supervised_task_ids(now_ms()),
                vec![task.local_task_id.clone()]
            );
            let model = handler
                .prepare_supervisor_model(
                    task.supervisor.as_mut().unwrap(),
                    &json!({
                        "modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }
                    }),
                    task.supervisor_config_revision,
                )
                .await
                .unwrap()
                .unwrap();
            handler
                .install_initial_supervisor_model(&task.local_task_id, &model)
                .unwrap();

            let (_cancel_tx, cancel_rx) = watch::channel(false);
            let mut evaluated_link = None;
            handler
                .evaluate_task_supervisor(
                    &task.local_task_id,
                    Some("turn-1".to_owned()),
                    true,
                    SupervisorRunOverride::default(),
                    cancel_rx,
                    &mut evaluated_link,
                )
                .await
                .unwrap();
            assert!(evaluated_link.is_some());
            assert!(received
                .try_recv()
                .unwrap()
                .contains("untracked-review-marker"));

            let after = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let sup = after.supervisor.as_ref().unwrap();
            assert_eq!(sup.mode, "suggest");
            assert_eq!(sup.status, "active");
            assert_eq!(sup.suggestions.len(), 1);
            assert_eq!(sup.suggestions[0].status, "pending");
            assert!(sup
                .last_error
                .as_deref()
                .unwrap_or_default()
                .contains("limit (2)"));

            // Resetting counter on manual send clears BOTH counter AND stale circuit-breaker notice.
            handler.reset_supervisor_auto_corrections(&task.local_task_id);
            let reset = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let reset_sup = reset.supervisor.as_ref().unwrap();
            assert_eq!(reset_sup.consecutive_auto_corrections, 0);
            assert_eq!(reset_sup.last_error, None);
            assert_eq!(reset_sup.mode, "auto");

            let mut updates = handler.event_tx.as_ref().unwrap().subscribe();
            let response = handler
                .run_task_supervisor_now(json!({
                    "taskId": task.local_task_id,
                    "reviewTargets": {"includeUntracked": false}
                }))
                .await
                .unwrap();
            assert_eq!(response["accepted"], true);
            let request = tokio::time::timeout(std::time::Duration::from_secs(5), received.recv())
                .await
                .expect("manual review did not reach the model")
                .unwrap();
            assert!(request.contains("Implemented feature without bounds check"));
            assert!(!request.contains("untracked-review-marker"));
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    updates.recv().await.unwrap();
                    let state = handler
                        .store
                        .get_task_summary(&task.local_task_id)
                        .unwrap()
                        .supervisor
                        .unwrap();
                    if state.status != "checking" {
                        assert_eq!(state.status, "active");
                        assert_eq!(state.review_targets.unwrap()["includeUntracked"], true);
                        break;
                    }
                }
            })
            .await
            .expect("manual review did not finish");
            server.abort();
        });
}

#[test]
fn scan_due_supervised_task_ids_does_not_deadlock_on_idle_and_filters_busy_or_inflight() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-due-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-due".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t1".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "on_turn_complete".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-inflight".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t2".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "on_turn_complete".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-manual".to_owned(),
        status: "done".to_owned(),
        thread_id: Some("t3".to_owned()),
        completed_at: Some(500),
        supervisor: Some(RuntimeSupervisorState {
            trigger_mode: "manual".to_owned(),
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    });
    // Mark `task-inflight` as already running a supervisor evaluation.
    let (tx, _rx) = watch::channel(false);
    handler
        .supervisor_cancels
        .lock()
        .unwrap()
        .insert("task-inflight".to_owned(), (1, tx));

    // Exercises the real lock-safe scheduler scan path on an idle task (would self-deadlock
    // if `is_busy_local_task` were invoked inside `store.index.lock()`).
    let due = handler.scan_due_supervised_task_ids(10_000);
    assert_eq!(due, vec!["task-due".to_owned()]);
    assert!(handler.scan_due_supervised_task_ids(10_001).is_empty());
    handler
        .supervisor_cancels
        .lock()
        .unwrap()
        .remove("task-inflight");
    assert_eq!(
        handler.scan_due_supervised_task_ids(15_000),
        ["task-due", "task-inflight"]
    );
}

#[test]
fn completed_turn_auto_correction_increments_counter_even_after_follow_up_starts() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(4);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-inc-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let evaluated = RuntimeTaskLink {
        local_task_id: "task-inc".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("thread-inc".to_owned()),
        status: "done".to_owned(),
        running: false,
        completed_at: Some(1_000),
        runtime_handle: json!({ "lastTurnId": "turn-1" }),
        supervisor_config_revision: 1,
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            trigger_mode: "on_turn_complete".to_owned(),
            max_auto_corrections_per_user_turn: 2,
            consecutive_auto_corrections: 0,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    assert!(evaluated.supervisor_completion_id().is_some());
    handler.store.upsert_task(evaluated.clone());
    let first = SupervisorEvaluation {
        correction: Some("Fix edge case #1".to_owned()),
        rationale: "Missing validation".to_owned(),
    };
    let second = SupervisorEvaluation {
        correction: Some("Fix edge case #2".to_owned()),
        rationale: "Still missing validation".to_owned(),
    };

    assert!(matches!(
        handler
            .prepare_correction(
                &evaluated,
                1_001,
                "first".to_owned(),
                &first,
                Some("turn-1"),
                false
            )
            .unwrap(),
        Some(resolution::CorrectionSlot::Reserved(1))
    ));
    // Simulate `send_supervisor_correction` starting the follow-up turn (`running = true`,
    // `status = "active"`), which clears live `task.supervisor_completion_id()` to `None`.
    let _ = handler.store.update_task_metadata("task-inc", |task| {
        task.running = true;
        task.status = "active".to_owned();
    });

    handler.record_delivered_correction(&evaluated, &first, Some("turn-1"));
    let after1 = handler.store.get_task_summary("task-inc").unwrap();
    let sup1 = after1.supervisor.as_ref().unwrap();
    assert_eq!(sup1.consecutive_auto_corrections, 1);
    assert_eq!(sup1.suggestions.len(), 1);
    assert_eq!(sup1.suggestions[0].status, "accepted");

    // A rejected dispatch releases only its own reservation. A stale turn
    // cannot claim that slot, and a successful retry stays charged once.
    let next = handler.store.get_task("task-inc").unwrap();
    assert!(handler
        .prepare_correction(
            &evaluated,
            1_002,
            "old".to_owned(),
            &first,
            Some("turn-1"),
            false
        )
        .unwrap()
        .is_none());
    assert!(matches!(
        handler
            .prepare_correction(
                &next,
                1_003,
                "second".to_owned(),
                &second,
                Some("turn-2"),
                false
            )
            .unwrap(),
        Some(resolution::CorrectionSlot::Reserved(2))
    ));
    handler
        .release_rejected_correction(&next, 1_003, 2)
        .unwrap();
    assert!(matches!(
        handler
            .prepare_correction(
                &next,
                1_004,
                "second".to_owned(),
                &second,
                Some("turn-2"),
                false
            )
            .unwrap(),
        Some(resolution::CorrectionSlot::Reserved(2))
    ));
    handler
        .release_rejected_correction(&next, 1_003, 2)
        .unwrap();
    handler.record_delivered_correction(&next, &second, Some("turn-2"));
    let after2 = handler.store.get_task_summary("task-inc").unwrap();
    assert_eq!(
        after2
            .supervisor
            .as_ref()
            .unwrap()
            .consecutive_auto_corrections,
        2
    );
}

#[test]
fn repeat_suppressed_on_turn_complete_auto_correction_unblocks_completion_pending() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            use axum::{routing::post, Json, Router};

            let output = json!({
                "correction": "Repeat instruction",
                "rationale": "Still not addressed"
            })
            .to_string();
            let reply = format!(
                "data: {}\n\ndata: {}\n\n",
                json!({"type": "response.output_text.delta", "delta": output}),
                json!({"type": "response.completed", "response": {"status": "completed"}})
            );
            let app = Router::new().route(
                "/v1/responses",
                post(move |Json(_body): Json<Value>| {
                    let reply = reply.clone();
                    async move { ([("content-type", "text/event-stream")], reply) }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let (events, _) = broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "sup-repeat-unblock",
                home.path().join("missing-codex").to_str().unwrap(),
                events,
                None,
                None,
            );
            let now = now_ms();
            let mut task = RuntimeTaskLink {
                local_task_id: "task-repeat-unblock".to_owned(),
                runtime: "claude_code".to_owned(),
                thread_id: Some("sess-repeat".to_owned()),
                status: "done".to_owned(),
                completed_at: Some(now),
                supervisor_config_revision: 1,
                runtime_handle: json!({
                    "messages": [{
                        "role": "assistant",
                        "content": "Still ignoring instruction",
                        "status": "done",
                        "turnId": "turn-r1"
                    }],
                    "lastTurnId": "turn-r1"
                }),
                supervisor: Some(RuntimeSupervisorState {
                    mode: "auto".to_owned(),
                    status: "active".to_owned(),
                    trigger_mode: "on_turn_complete".to_owned(),
                    review_mode: "fast".to_owned(),
                    model_selection: Some(json!({
                        "modelType": "runtime",
                        "modelName": "local-model:review"
                    })),
                    suggestions: vec![RuntimeSupervisorSuggestion {
                        id: "prev-1".to_owned(),
                        message: "Repeat instruction".to_owned(),
                        rationale: "Prior".to_owned(),
                        status: "accepted".to_owned(),
                        created_at: now - 1_000,
                        resolved_at: Some(now - 1_000),
                        source_turn_id: None,
                        segment_id: None,
                        target_turn_id: None,
                        target_request_id: None,
                        config_revision: Some(1),
                        accepted_client_message_id: None,
                        accepted_receipt: None,
                    }],
                    ..RuntimeSupervisorState::default()
                }),
                ..RuntimeTaskLink::default()
            };
            handler.store.upsert_task(task.clone());
            let model = handler
                .prepare_supervisor_model(
                    task.supervisor.as_mut().unwrap(),
                    &json!({
                        "modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }
                    }),
                    task.supervisor_config_revision,
                )
                .await
                .unwrap()
                .unwrap();
            handler
                .install_initial_supervisor_model(&task.local_task_id, &model)
                .unwrap();

            let (_cancel_tx, cancel_rx) = watch::channel(false);
            let mut evaluated_link = None;
            handler
                .evaluate_task_supervisor(
                    &task.local_task_id,
                    Some("turn-r1".to_owned()),
                    true,
                    SupervisorRunOverride::default(),
                    cancel_rx,
                    &mut evaluated_link,
                )
                .await
                .unwrap();
            server.abort();

            let after = handler.store.get_task_summary(&task.local_task_id).unwrap();
            let sup = after.supervisor.as_ref().unwrap();
            assert_eq!(sup.mode, "suggest");
            assert!(after.supervisor_completion_id().is_none());
            assert_eq!(sup.suggestions.last().unwrap().status, "pending");
        });
}

#[test]
fn circuit_breaker_downgrades_auto_to_suggest_and_manual_send_resets_counter() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(4);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-breaker-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    let mut task = RuntimeTaskLink {
        local_task_id: "task-breaker".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("thread-1".to_owned()),
        supervisor_config_revision: 1,
        supervisor: Some(RuntimeSupervisorState {
            mode: "auto".to_owned(),
            model_selection: Some(json!({"modelType":"runtime","modelName":"codex"})),
            max_auto_corrections_per_user_turn: 3,
            consecutive_auto_corrections: 3,
            ..RuntimeSupervisorState::default()
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    assert!(matches!(
        handler
            .prepare_correction(
                &task,
                now_ms(),
                "review".to_owned(),
                &SupervisorEvaluation {
                    correction: Some("Fix edge case".to_owned()),
                    rationale: "Edge case missed".to_owned(),
                },
                None,
                false,
            )
            .unwrap(),
        Some(resolution::CorrectionSlot::Pending)
    ));

    let after = handler.store.get_task_summary("task-breaker").unwrap();
    let sup = after.supervisor.as_ref().unwrap();
    assert_eq!(sup.mode, "suggest");
    assert_eq!(sup.suggestions.len(), 1);
    assert_eq!(sup.suggestions[0].status, "pending");
    assert!(sup
        .last_error
        .as_deref()
        .unwrap_or_default()
        .contains("limit (3)"));

    // Resetting counter on manual user send brings consecutive_auto_corrections back to 0.
    handler.reset_supervisor_auto_corrections("task-breaker");
    let reset = handler.store.get_task_summary("task-breaker").unwrap();
    assert_eq!(
        reset
            .supervisor
            .as_ref()
            .unwrap()
            .consecutive_auto_corrections,
        0
    );

    // Clause #2 live snapshot mismatch immediately detects model config change.
    task.supervisor = reset.supervisor;
    let initial_cfg = json!({ "wework_model_kind": "codex-official", "model": "gpt-5" });
    let entry = |config| {
        Arc::new(CachedSupervisorModel {
            revision: task.supervisor_config_revision,
            profile: None,
            selection: task
                .supervisor
                .as_ref()
                .unwrap()
                .model_selection
                .clone()
                .unwrap(),
            config,
        })
    };
    handler
        .supervisor_model_configs
        .lock()
        .unwrap()
        .insert("task-breaker".to_owned(), entry(initial_cfg.clone()));
    assert!(handler.supervisor_snapshot_matches_live(&task, Some(&initial_cfg)));
    handler.supervisor_model_configs.lock().unwrap().insert(
        "task-breaker".to_owned(),
        entry(json!({ "wework_model_kind": "claude-code", "model_id": "claude-sonnet-4-6" })),
    );
    assert!(!handler.supervisor_snapshot_matches_live(&task, Some(&initial_cfg)));
}

#[test]
fn global_cli_supervisor_semaphore_caps_six_concurrent_tasks_to_peak_two() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CODEX_HOME",
        "CODEX_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let (events, _) = broadcast::channel(1);
    let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
        "sup-sem-test",
        home.path().join("missing-codex").to_str().unwrap(),
        events,
        None,
        None,
    );
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            // A manual evaluation must wait before even attempting a task read.
            let held = handler.supervisor_preparation.clone().try_acquire_many_owned(2).unwrap();
            let (cancel, receiver) = watch::channel(false);
            let mut evaluated = None;
            {
                let manual = handler.evaluate_task_supervisor("missing-task", None, true, SupervisorRunOverride::default(), receiver, &mut evaluated);
                tokio::pin!(manual);
                tokio::select! {
                    biased;
                    result = &mut manual => panic!("manual preparation bypassed admission: {result:?}"),
                    () = std::future::ready(()) => {}
                }
                cancel.send(true).unwrap();
                tokio::time::timeout(Duration::from_secs(1), manual).await.unwrap().unwrap();
            }
            assert!(evaluated.is_none());
            drop(held);
            assert_eq!(handler.supervisor_preparation.available_permits(), 2);
            let active = Arc::new(AtomicUsize::new(0));
            let peak = Arc::new(AtomicUsize::new(0));
            let pair = Arc::new(tokio::sync::Barrier::new(2));
            let mut handles = Vec::new();
            for _ in 0..6 {
                let pair = pair.clone();
                let sem = Arc::clone(&handler.supervisor_cli_semaphore);
                let active = Arc::clone(&active);
                let peak = Arc::clone(&peak);
                handles.push(tokio::spawn(async move {
                    let _permit = sem.acquire_owned().await.unwrap();
                    let now_active = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now_active, Ordering::SeqCst);
                    tokio::time::timeout(Duration::from_secs(2), pair.wait())
                        .await
                        .expect("two simultaneous reviews");
                    active.fetch_sub(1, Ordering::SeqCst);
                }));
            }
            for h in handles {
                h.await.unwrap();
            }
            assert!(
                peak.load(Ordering::SeqCst) <= supervisor_review::MAX_CLI_SUPERVISOR_CONCURRENCY
            );
            assert_eq!(peak.load(Ordering::SeqCst), 2);
        });
}
