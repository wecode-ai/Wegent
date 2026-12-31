// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use axum::{routing::post, Json, Router};

pub(super) async fn wait_for_finish(handler: &RuntimeWorkRpcHandler) {
    let mut check = handler.supervisor_cancels.lock().unwrap()["task"]
        .1
        .subscribe();
    // The scheduler drops the sender after either recording a skip or completing the model call.
    assert!(
        tokio::time::timeout(Duration::from_secs(5), check.changed())
            .await
            .expect("scheduled review did not finish")
            .is_err()
    );
}

pub(super) async fn wait_for_check(handler: &RuntimeWorkRpcHandler) {
    wait_for_finish(handler).await;
    let state = handler
        .store
        .get_task_summary("task")
        .unwrap()
        .supervisor
        .unwrap();
    assert_eq!(state.status, "active", "{:?}", state.last_error);
    assert!(state.last_evaluated_at.unwrap() > 0);
}

async fn tick(handler: &RuntimeWorkRpcHandler) {
    // Advance only the review deadline, preserving the actual prior evaluation and its hash.
    handler
        .store
        .update_task_metadata("task", |task| {
            task.supervisor.as_mut().unwrap().last_evaluated_at = Some(0);
        })
        .unwrap();
    assert_eq!(handler.scan_due_supervised_task_ids(now_ms()), ["task"]);
    assert!(handler.schedule_supervisor_evaluation("task".into(), None, false));
    wait_for_check(handler).await;
}

pub(super) async fn blocked_reviews() -> (
    String,
    mpsc::UnboundedReceiver<(Value, oneshot::Sender<Option<&'static str>>)>,
    tokio::task::JoinHandle<()>,
) {
    let (requests, received) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| async move {
            let (release, blocked) = oneshot::channel();
            requests.send((body, release)).unwrap();
            let Some(correction) = blocked.await.expect("review must be released") else {
                return Err(axum::http::StatusCode::BAD_REQUEST);
            };
            let output = json!({"correction":correction,"rationale":"Missing check"});
            Ok((
                [("content-type", "text/event-stream")],
                format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type":"response.output_text.delta","delta":output.to_string()}),
                    json!({"type":"response.completed","response":{"status":"completed"}})
                ),
            ))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (endpoint, received, server)
}

#[test]
fn a_due_cloud_review_cannot_start_during_publication_of_its_first_check() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let handler = crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device(
            root.path(),
            "device",
        );
        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                status: "done".into(),
                runtime: "claude_code".into(),
                workspace_path: root.path().display().to_string(),
                runtime_handle: json!({"executorSession":{"sessionId":"session"},
                "messages":[{"role":"assistant","content":"Ready","status":"done"}]}),
                ..Default::default()
            })
            .unwrap();
        let gate = handler.task_send_gate("task");
        let settings = gate.supervisor_settings.lock().await;
        let link = handler.store.task_overview("task").unwrap();
        let supervisor = configured_supervisor(&json!({
            "mode":"suggest", "instructions":"Check the reply", "intervalSeconds":300,
            "modelSelection":{"modelType":"public","modelName":"review",
                "options":{"weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"1"}}
        }), None).unwrap();
        handler
            .publish_supervisor(&link, Some(supervisor), None, None)
            .unwrap();
        // A scheduler tick observes the published configuration before set() registers its check.
        assert_eq!(handler.scan_due_supervised_task_ids(now_ms()), ["task"]);
        let permits = || handler.supervisor_preparation.available_permits();
        let available = permits();
        let (cancel, rx) = watch::channel(false);
        let mut snapshot = None;
        let check = handler.evaluate_task_supervisor(
            "task",
            None,
            false,
            SupervisorRunOverride::default(),
            rx,
            &mut snapshot,
        );
        tokio::pin!(check);
        tokio::select! {
            biased;
            result = &mut check => panic!("review escaped the publication gate: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(permits(), available);
        let current = handler.store.task_overview("task").unwrap();
        assert_eq!(current.supervisor.unwrap().status, "active");
        cancel.send_replace(true);
        tokio::time::timeout(Duration::from_secs(1), check)
            .await
            .expect("cancelled scan must finish before publication releases the lock")
            .unwrap();
        drop(settings);
    });
}

#[test]
fn settled_shell_turns_reach_the_supervisor_before_the_periodic_scan() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let handler = crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device(
            root.path(),
            "device",
        );
        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                runtime: "claude_code".into(),
                workspace_path: root.path().to_str().unwrap().into(),
                runtime_handle: json!({"executorSession":{"sessionId":"session"}}),
                ..Default::default()
            })
            .unwrap();
        let (endpoint, mut received, server) = blocked_reviews().await;
        handler.start_supervisor_scheduler();
        for turn in ["first", "second"] {
            let execution = handler.start_local_task_execution(
                "task".into(),
                oneshot::channel().0,
                oneshot::channel().1,
            );
            if turn == "first" {
                handler.dispatch_method("runtime.tasks.supervisor.set",json!({
                    "taskId":"task","mode":"suggest","triggerMode":"on_turn_complete",
                    "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
                    "modelConfig":{"wework_model_kind":"model-interface","model_id":"review",
                        "base_url":endpoint,"upstream_api_format":"openai-responses"}
                })).await.unwrap();
            }
            handler
                .store
                .record_shell_outcome_if(
                    "task",
                    turn,
                    json!({"role":"assistant","content":format!("Reply {turn}"),
                    "status":"done","turnId":turn}),
                    now_ms(),
                    None,
                    None,
                    |_| true,
                    |task| task.runtime_handle["lastTurnId"] = json!(turn),
                )
                .unwrap()
                .unwrap();
            assert!(received.is_empty());
            assert!(handler.finish_local_shell_task("task", execution, "done", Default::default()));
            assert!(!handler.finish_local_shell_task(
                "task",
                execution,
                "done",
                Default::default()
            ));
            let (body, release) = tokio::time::timeout(Duration::from_secs(2), received.recv())
                .await
                .expect("completion waited for the periodic scan")
                .unwrap();
            let current = body.to_string().contains(&format!("Reply {turn}"));
            release.send(Some("Check the totals")).unwrap();
            wait_for_check(&handler).await;
            assert!(current);
            assert!(handler.scan_due_supervised_task_ids(now_ms()).is_empty());
        }
        server.abort();
    });
}

#[test]
fn completed_review_stays_due_when_the_pending_suggestion_cannot_be_saved() {
    crate::test_env::run_with_executor_home(async {
        use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;

        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let open = || {
            let mut handler = isolated_runtime_work_handler_for_device(root.path(), "device");
            handler.store =
                RuntimeWorkStore::open_device(root.path().join("index.json"), &path, true);
            handler
        };
        let handler = open();
        handler.store.try_upsert_task(RuntimeTaskLink {
            local_task_id: "task".into(),
            runtime: "claude_code".into(),
            workspace_path: root.path().to_str().unwrap().into(),
            status: "done".into(),
            completed_at: Some(200),
            runtime_handle: json!({
                "executorSession":{"sessionId":"session"},
                "messages":[{"role":"assistant","content":"Review this draft","status":"done","turnId":"turn"}],
                "lastTurnId":"turn"
            }),
            ..Default::default()
        }).unwrap();
        let (endpoint, mut received, server) = blocked_reviews().await;
        let config = json!({"wework_model_kind":"model-interface","model_id":"review",
            "base_url":endpoint,"upstream_api_format":"openai-responses"});
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_pending BEFORE UPDATE OF metadata ON runtime_work_tasks
             WHEN json_extract(CAST(NEW.metadata AS TEXT), '$.supervisor_v2.suggestions[#-1].status')='pending'
             BEGIN SELECT RAISE(ABORT, 'pending write failed'); END;",
        ).unwrap();
        handler
            .dispatch_method(
                "runtime.tasks.supervisor.set",
                json!({
                    "taskId":"task","mode":"suggest","triggerMode":"on_turn_complete",
                    "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
                    "modelConfig":config
                }),
            )
            .await
            .unwrap();
        let mut respond = async |attempt: &RuntimeWorkRpcHandler| {
            let (_, release) = tokio::time::timeout(Duration::from_secs(5), received.recv())
                .await
                .expect("pending review did not reach the model")
                .unwrap();
            release.send(Some("Check the totals")).unwrap();
            wait_for_finish(attempt).await;
        };
        respond(&handler).await;
        drop(handler);
        let attempt = open();
        let saved = attempt
            .store
            .task_overview("task")
            .unwrap()
            .supervisor
            .unwrap();
        assert!(saved.suggestions.is_empty());
        assert_eq!(saved.reviewed_completion("turn:turn"), None);
        assert_eq!(saved.status, "error");
        assert_eq!(attempt.scan_due_supervised_task_ids(i64::MAX), ["task"]);
        db.execute_batch("DROP TRIGGER reject_pending").unwrap();
        attempt.dispatch_method("runtime.models.sync_creation_profiles",json!({"profiles":[{
            "runtime":"text","modelName":"local-model:review","label":"review","modelConfig":config
        }]})).await.unwrap();
        attempt
            .dispatch_method("runtime.tasks.supervisor.run_now", json!({"taskId":"task"}))
            .await
            .unwrap();
        respond(&attempt).await;
        drop(attempt);
        let reopened = open();
        let saved = reopened
            .store
            .task_overview("task")
            .unwrap()
            .supervisor
            .unwrap();
        assert_eq!(saved.reviewed_completion("turn:turn"), Some(false));
        assert_eq!(saved.suggestions.len(), 1);
        assert_eq!(saved.suggestions[0].message, "Check the totals");
        assert_eq!(saved.suggestions[0].status, "pending");
        assert!(reopened.scan_due_supervised_task_ids(i64::MAX).is_empty());
        server.abort();
    });
}

#[test]
fn synced_auto_correction_requires_the_same_account_throughout_the_review() {
    crate::test_env::run_with_executor_home(async {
        use crate::runtime_work::{
            handler::tests::isolated_runtime_work_handler_for_device, store::PortableTurnStatus,
        };
        let root = tempfile::tempdir().unwrap();
        let account = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!([
                    "wework-sync-account-v1",
                    "https://backend.test/api",
                    7
                ]))
                .unwrap()
            )
        );
        let mut handler = isolated_runtime_work_handler_for_device(root.path(), "device");
        handler.store = RuntimeWorkStore::open_device(
            root.path().join("index.json"),
            &root.path().join("tasks.sqlite"),
            true,
        );
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "https://backend.test".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            root.path().display().to_string(),
            "Review".into(),
            "claude_code",
        );
        task.status = "done".into();
        task.completed_at = Some(200);
        task.runtime_handle["executorSession"] =
            json!({"sessionId":"session","runtimeTaskId":"task","agent":"ClaudeCode"});
        task.runtime_handle["lastTurnId"] = json!("first");
        task.runtime_handle["messages"] =
            json!([{"role":"user","id":"start","content":"Start","turnId":"first"}]);
        handler
            .store
            .try_create_scoped_task(task, &account, "first")
            .unwrap();
        handler
            .store
            .bind_initial_portable_session("task", "first", "session")
            .unwrap();
        let complete = |turn: &str, text: &str| {
            handler.store.record_shell_outcome("task",turn,
            json!({"id":format!("reply-{turn}"),"role":"assistant","content":text,"turnId":turn,"status":"done"}),
            now_ms(),Some(PortableTurnStatus::Completed)).unwrap()
        };
        complete("first", "Draft");
        let feed = || {
            handler
                .read_scoped_portable_feed(json!({"accountScope":account}))
                .unwrap()
        };
        assert_eq!(feed()["items"].as_array().unwrap().len(), 1);
        let (endpoint, mut received, server) = blocked_reviews().await;
        let settings = json!({"taskId":"task","mode":"auto","triggerMode":"manual",
            "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
            "modelConfig":{"wework_model_kind":"model-interface","model_id":"review",
                "base_url":endpoint,"upstream_api_format":"openai-responses"}});
        for (connected, change_account, message) in [
            (false, false, "Check headings"),
            (true, true, "Check dates"),
            (true, false, "Check totals"),
        ] {
            if connected {
                handler
                    .capture_portable_send_scope(&json!({"accountScope":account}))
                    .unwrap();
            }
            handler
                .dispatch_method("runtime.tasks.supervisor.set", settings.clone())
                .await
                .unwrap();
            handler
                .dispatch_method("runtime.tasks.supervisor.run_now", json!({"taskId":"task"}))
                .await
                .unwrap();
            let (_, release) = tokio::time::timeout(Duration::from_secs(5), received.recv())
                .await
                .expect("no supervisor request")
                .unwrap();
            if change_account {
                handler.set_portable_scope(Some(&"b".repeat(64))).unwrap();
                handler.set_portable_scope(Some(&account)).unwrap();
            }
            release.send(Some(message)).unwrap();
            wait_for_check(&handler).await;
            let saved = handler
                .store
                .task_overview("task")
                .unwrap()
                .supervisor
                .unwrap();
            let last = saved.suggestions.last().unwrap();
            assert_eq!(last.message, message);
            if !connected || change_account {
                assert_eq!(last.status, "pending");
                assert_eq!(saved.mode, "suggest");
                assert_eq!(saved.consecutive_auto_corrections, 0);
                assert!(!handler.is_queued_local_task("task"));
                continue;
            }
            assert_eq!(last.status, "accepted");
            assert_eq!(saved.mode, "auto");
            assert_eq!(saved.consecutive_auto_corrections, 1);
            let dispatched = handler
                .turn_scheduler
                .lock()
                .unwrap()
                .remove_queued_at(0)
                .unwrap();
            assert_eq!(dispatched.request.prompt, message);
            let turn = &dispatched.request.subtask_id;
            assert!(handler
                .deliver_portable_shell_input("task", turn, Some("session"))
                .unwrap());
            complete(turn, "Checked");
            let page = feed();
            assert_eq!(page["items"].as_array().unwrap().len(), 2);
            let reply = handler
                .read_scoped_portable_feed(
                    json!({"accountScope":account,"receiptId":page["items"][1]["receiptId"]}),
                )
                .unwrap();
            assert_eq!(reply["userText"], message);
            assert_eq!(reply["assistantText"], "Checked");
        }
        server.abort();
    });
}

#[test]
fn accepted_owner_steer_invalidates_a_running_supervisor_review_on_the_same_turn() {
    crate::test_env::run_with_executor_home(async {
        use crate::runtime_work::handler::tests::{
            install_native_history, isolated_runtime_work_handler_for_device,
        };

        let _activation = crate::services::capability_activation::begin_execution().await;
        let root = tempfile::tempdir().unwrap();
        let mut handler = isolated_runtime_work_handler_for_device(root.path(), "device");
        handler.store = RuntimeWorkStore::open_device(
            root.path().join("index.json"),
            &root.path().join("tasks.sqlite"),
            true,
        );
        let mut task = RuntimeTaskLink::new_pending(
            "task".into(),
            root.path().display().to_string(),
            "Draft".into(),
        );
        task.thread_id = Some("thread-1".into());
        let request = ExecutionRequest {
            task_id: "task".into(),
            subtask_id: "request".into(),
            ..Default::default()
        };
        store_runtime_execution_request(&mut task.runtime_handle, &request);
        handler.store.try_upsert_task(task).unwrap();
        install_native_history(
            &mut handler,
            root.path(),
            vec![json!({"id":"turn","status":"inProgress","items":[
                {"type":"agentMessage","id":"draft","text":"Review this draft"}
            ]})],
            None,
        );
        fs::write(root.path().join("turn_steer.json"), r#"{"turnId":"turn"}"#).unwrap();
        handler
            .codex_app_server
            .request("thread/read", json!({"threadId":"thread-1"}))
            .await
            .unwrap();
        let execution = handler.start_local_task_execution(
            "task".into(),
            oneshot::channel().0,
            oneshot::channel().1,
        );
        handler.bind_native_turn_start("task", &request, execution, "thread-1", "turn");
        let guide = |message: &str| {
            handler.dispatch_method(
                "runtime.tasks.guidance",
                json!({"taskId":"task","message":message,"clientGuidanceId":message}),
            )
        };
        let confirmed = |message: &str| {
            handler
                .store
                .has_confirmed_guidance("task", message, "turn")
                .unwrap()
        };
        // An ordinary steer also initializes the async question index before measuring writes.
        assert_eq!(guide("First").await.unwrap()["accepted"], true);
        assert!(confirmed("First"));
        let (endpoint, mut received, server) = blocked_reviews().await;
        let settings = json!({
            "taskId":"task","mode":"auto","triggerMode":"manual",
            "maxAutoCorrectionsPerUserTurn":2,
            "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
            "modelConfig":{"wework_model_kind":"model-interface","model_id":"review",
                "base_url":endpoint,"upstream_api_format":"openai-responses"}
        });
        let saved = handler
            .dispatch_method("runtime.tasks.supervisor.set", settings)
            .await
            .unwrap();
        assert_eq!(saved["accepted"], true);
        let db = rusqlite::Connection::open(root.path().join("tasks.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_guidance BEFORE INSERT ON runtime_work_presentations
             WHEN NEW.client_id='Unsaved' BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
        )
        .unwrap();
        let generation = || {
            db.query_row("SELECT generation FROM runtime_work_import", [], |row| {
                row.get::<_, u64>(0)
            })
            .unwrap()
        };
        let mut input_id = None;
        for (message, accepted, persisted) in [
            ("New instructions", true, true),
            ("Unsaved", true, false),
            ("Rejected", false, false),
        ] {
            let run = handler
                .dispatch_method("runtime.tasks.supervisor.run_now", json!({"taskId":"task"}))
                .await
                .unwrap();
            assert_eq!(run["accepted"], true, "{run}");
            let (body, release) = tokio::time::timeout(Duration::from_secs(5), received.recv())
                .await
                .expect("supervisor did not reach the model")
                .unwrap();
            assert_eq!(body["model"], "review");
            assert!(body["input"][0]["content"]
                .as_str()
                .unwrap()
                .contains("Review this draft"));
            let mut review = handler.supervisor_cancels.lock().unwrap()["task"]
                .1
                .subscribe();
            if !accepted {
                fs::write(
                    root.path().join("turn_steer.error-once.json"),
                    r#"{"code":-32600,"message":"Guidance was rejected"}"#,
                )
                .unwrap();
            }
            let before = generation();
            let receipt = guide(message).await.unwrap();
            assert_eq!(receipt["accepted"], accepted, "{receipt}");
            if accepted {
                assert_eq!(receipt["turnId"], "turn");
            }
            if accepted && !persisted {
                assert!(*review.borrow(), "an unsaved steer must cancel the review");
            } else {
                assert_eq!(generation(), before + u64::from(persisted));
            }
            assert_eq!(confirmed(message), persisted);
            let _ = release.send(Some("Check the totals"));
            tokio::time::timeout(Duration::from_secs(5), async {
                while review.changed().await.is_ok() {}
            })
            .await
            .expect("supervisor did not settle after steer");
            let state = handler
                .store
                .get_task_summary("task")
                .unwrap()
                .supervisor
                .unwrap();
            assert_eq!(state.status, "active", "{:?}", state.last_error);
            if persisted {
                assert!(state.input_id.is_some());
                input_id = state.input_id.clone();
            } else {
                assert_eq!(state.input_id, input_id);
            }
            assert_eq!(state.suggestions.len(), usize::from(!accepted), "{state:?}");
            assert_eq!(state.consecutive_auto_corrections, u32::from(!accepted));
            if !accepted {
                assert_eq!(state.suggestions[0].status, "accepted");
            }
        }
        // A failed reservation must never reach Codex. A failed history write
        // after delivery must not allow another automatic correction.
        db.execute_batch(
            "CREATE TRIGGER reject_slot BEFORE UPDATE OF metadata ON runtime_work_tasks
             WHEN json_extract(CAST(NEW.metadata AS TEXT), '$.supervisor_v2.consecutiveAutoCorrections') = 2
             BEGIN SELECT RAISE(ABORT, 'slot write failed'); END;
             CREATE TRIGGER reject_history BEFORE UPDATE OF metadata ON runtime_work_tasks
             WHEN json_extract(CAST(NEW.metadata AS TEXT), '$.supervisor_v2.suggestions[#-1].message') = 'Check the details'
             BEGIN SELECT RAISE(ABORT, 'history write failed'); END;",
        ).unwrap();
        for message in ["Check the dates", "Check the details", "Check the labels"] {
            let run = handler
                .dispatch_method("runtime.tasks.supervisor.run_now", json!({"taskId":"task"}))
                .await
                .unwrap();
            assert_eq!(run["accepted"], true);
            let (_, release) = tokio::time::timeout(Duration::from_secs(5), received.recv())
                .await
                .expect("review did not start")
                .unwrap();
            let mut review = handler.supervisor_cancels.lock().unwrap()["task"]
                .1
                .subscribe();
            release.send(Some(message)).unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while review.changed().await.is_ok() {}
            })
            .await
            .expect("review did not finish");
            let saved = handler
                .store
                .get_task_summary("task")
                .unwrap()
                .supervisor
                .unwrap();
            if message == "Check the dates" {
                assert_eq!(saved.status, "error");
                assert_eq!(saved.consecutive_auto_corrections, 1);
                db.execute_batch("DROP TRIGGER reject_slot").unwrap();
                continue;
            } else if message == "Check the details" {
                assert_eq!(saved.suggestions.len(), 1, "history trigger did not fire");
            } else {
                assert_eq!(saved.mode, "suggest");
                assert_eq!(saved.suggestions.last().unwrap().message, message);
                assert_eq!(saved.suggestions.last().unwrap().status, "pending");
            }
            assert_eq!(saved.consecutive_auto_corrections, 2);
        }
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        server.abort();
        let requests = fs::read_to_string(root.path().join("requests.jsonl")).unwrap();
        let steers = requests
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == "turn/steer")
            .map(|request| request["params"]["input"][0]["text"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            steers,
            [
                "First",
                "New instructions",
                "Unsaved",
                "Rejected",
                "Check the totals",
                "Check the details"
            ]
        );
    });
}

#[test]
fn archive_cancels_live_supervision_before_restore_and_permanent_deletion() {
    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let _homes = [
            "WEGENT_CAPABILITIES_HOME",
            "WEGENT_WORKBENCH_HOME",
            "WEGENT_CLAUDE_HOME",
            "CODEX_HOME",
        ]
        .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
        let _schema = crate::test_env::ScalarEnv::set("WEWORK_DESKTOP_DATA_SCHEMA", "3");
        let (endpoint, mut received, server) = blocked_reviews().await;
        let (events, mut updates) = broadcast::channel(32);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "archive-test",
            home.path().join("missing-codex").to_str().unwrap(),
            events,
            None,
            None,
        );
        assert!(!handler.store.uses_legacy_storage());
        handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                runtime: "claude_code".into(),
                workspace_path: home.path().to_str().unwrap().into(),
                status: "done".into(),
                runtime_handle: json!({
                    "executorSession":{"sessionId":"session"},
                    "messages":[{"role":"assistant","content":"Review this draft","status":"done","turnId":"turn"}],
                    "lastTurnId":"turn"
                }),
                ..Default::default()
            })
            .unwrap();
        let settings = json!({
            "taskId":"task", "mode":"suggest", "triggerMode":"interval", "intervalSeconds":60,
            "modelSelection":{"modelType":"runtime","modelName":"local-model:review"},
            "modelConfig":{"wework_model_kind":"model-interface","model_id":"review",
                "base_url":endpoint,"upstream_api_format":"openai-responses"}
        });
        let saved = handler
            .dispatch_method("runtime.tasks.supervisor.set", settings)
            .await
            .unwrap();
        assert_eq!(saved["accepted"], true);

        // Hold the original deletion receipt until the old evaluation has exited.
        let (queue, mut pending) = mpsc::unbounded_channel();
        let worker = std::mem::replace(&mut handler.archived_delete_tx, queue);
        let rpc = |method: &'static str| handler.dispatch_method(method, json!({"taskId":"task"}));
        for permanent in [false, true] {
            if permanent {
                let restored = rpc("runtime.archived_conversations.unarchive")
                    .await
                    .unwrap();
                assert_eq!(restored["accepted"], true, "{restored}");
                let run = rpc("runtime.tasks.supervisor.run_now").await.unwrap();
                assert_eq!(run["accepted"], true, "{run}");
            }
            let (body, release) = tokio::time::timeout(Duration::from_secs(5), received.recv())
                .await
                .expect("supervisor did not reach the configured model")
                .unwrap();
            assert_eq!(body["model"], "review");
            assert!(body["input"][0]["content"]
                .as_str()
                .unwrap()
                .contains("Review this draft"));
            let evaluation = handler.supervisor_cancels.lock().unwrap()["task"].1.clone();
            let task = handler.store.get_task("task").unwrap();
            assert_eq!(task.supervisor.unwrap().status, "checking");
            let receipt = rpc("runtime.tasks.archive").await.unwrap();
            assert_eq!(receipt["accepted"], true, "{receipt}");
            let archived = handler.store.get_task("task").unwrap();
            assert_eq!(archived.status, "archived");
            assert!(archived.snapshot_revision.is_some());
            assert_eq!(archived.supervisor.unwrap().status, "active");
            assert!(
                *evaluation.borrow(),
                "archive did not cancel the model request"
            );
            assert!(handler
                .supervisor_model_configs
                .lock()
                .unwrap()
                .contains_key("task"));
            if permanent {
                let deleted = rpc("runtime.archived_conversations.delete").await.unwrap();
                assert_eq!(deleted["deleted"], true, "{deleted}");
                assert_eq!(deleted["cleanup"]["background"], true);
            }
            tokio::time::timeout(Duration::from_secs(5), evaluation.closed())
                .await
                .expect("archived review did not exit");
            let _ = release.send(Some("Check the totals"));
            assert_eq!(
                handler.store.get_task("task").unwrap().snapshot_revision,
                archived.snapshot_revision
            );
        }
        worker.send(pending.try_recv().unwrap()).unwrap();
        let cleanup = crate::runtime_work::handler::tests::cleanup_event(&mut updates).await;
        assert_eq!(
            cleanup["payload"]["data"]["archiveCleanup"]["errors"],
            json!([])
        );
        assert!(handler.store.get_task("task").is_none());
        assert!(!handler
            .supervisor_model_configs
            .lock()
            .unwrap()
            .contains_key("task"));
        server.abort();
    });
}

#[test]
fn fast_interval_rechecks_default_workspace_changes_with_the_same_reply() {
    use crate::runtime_work::handler::tests::{initialize_test_repository, run_test_git};

    // Exercise inherited Git settings without redirecting any parallel tests.
    const CHILD: &str = "WEGENT_TEST_SUPERVISOR_GIT_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let other = tempfile::tempdir().unwrap();
        let root = other.path();
        let git_dir = root.join(".git");
        initialize_test_repository(root);
        fs::write(root.join("tracked.txt"), "unrelated change\n").unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env(CHILD, "1")
            .env("GIT_DIR", &git_dir)
            .env("GIT_WORK_TREE", root)
            .env("GIT_INDEX_FILE", git_dir.join("index"))
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let _homes = [
            "WEGENT_CAPABILITIES_HOME",
            "WEGENT_WORKBENCH_HOME",
            "CODEX_HOME",
        ]
        .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
        let _git_config = crate::test_env::ScalarEnv::set(
            "GIT_CONFIG_GLOBAL",
            home.path().join("gitconfig").to_str().unwrap(),
        );
        let workspace = home.path().join("repo");
        initialize_test_repository(&workspace);
        let git = |args: &[&str]| run_test_git(&workspace, args);
        let file = workspace.join("tracked.txt");
        let original = fs::read(&file).unwrap();
        let (requests, mut received) = mpsc::unbounded_channel();
        let app = Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| async move {
                requests
                    .send(body["input"][0]["content"].as_str().unwrap().to_owned())
                    .unwrap();
                let output = json!({"correction": null, "rationale": "On track"}).to_string();
                (
                    [("content-type", "text/event-stream")],
                    format!(
                        "data: {}\n\ndata: {}\n\n",
                        json!({"type":"response.output_text.delta", "delta":output}),
                        json!({"type":"response.completed","response":{"status":"completed"}})
                    ),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "interval-test",
            home.path().join("missing-codex").to_str().unwrap(),
            broadcast::channel(8).0,
            None,
            None,
        );
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: "task".into(),
            runtime: "claude_code".into(),
            workspace_path: workspace.to_str().unwrap().into(),
            runtime_handle: json!({"executorSession": {"sessionId": "session"}}),
            ..RuntimeTaskLink::default()
        });
        let start = || {
            handler.start_local_task_execution(
                "task".into(),
                oneshot::channel().0,
                oneshot::channel().1,
            )
        };
        let execution = start();
        handler
            .store
            .record_shell_message(
                "task",
                "turn",
                Some(json!({
                    "role": "assistant", "id": "reply", "turnId": "turn",
                    "content": "Working on the change"
                })),
                None,
                |_| {},
            )
            .unwrap();
        let settings = |acknowledged: bool| {
            json!({
                "taskId": "task", "mode": "suggest", "reviewMode": "fast",
                "triggerMode": "interval", "intervalSeconds": 60, "dataEgressAcknowledged": acknowledged,
                "modelSelection": {"modelType": "runtime", "modelName": "local-model:review"},
                "modelConfig": {"wework_model_kind": "model-interface", "model_id": "review",
                    "base_url": endpoint, "upstream_api_format": "openai-responses"}
            })
        };
        let baseline = || {
            handler
                .store
                .task_overview("task")
                .unwrap()
                .supervisor
                .unwrap()
                .baseline_commit_oid
        };
        handler
            .dispatch_method("runtime.tasks.supervisor.set", settings(false))
            .await
            .unwrap();
        wait_for_check(&handler).await;
        assert!(baseline().is_none());
        assert!(!received
            .try_recv()
            .unwrap()
            .contains("boundedWorkspaceDiff"));
        fs::write(workspace.join("before.txt"), "before-approval\n").unwrap();
        git(&["add", "before.txt"]);
        git(&["commit", "-qm", "before approval"]);
        handler
            .dispatch_method("runtime.tasks.supervisor.set", settings(true))
            .await
            .unwrap();
        wait_for_check(&handler).await;
        assert!(baseline().is_some());
        let initial = received.try_recv().unwrap();
        assert!(
            initial.contains("Working on the change") && !initial.contains("boundedWorkspaceDiff")
        );
        fs::write(&file, "workspace-only-change\n").unwrap();
        tick(&handler).await;
        let changed = received.try_recv().unwrap();
        assert!(
            changed.contains("workspace-only-change") && changed.contains("Working on the change")
        );
        fs::write(workspace.join("untracked.txt"), "excluded\n").unwrap();
        tick(&handler).await;
        assert!(received.is_empty());
        fs::write(&file, "same-file-new-content\n").unwrap();
        tick(&handler).await;
        assert!(received
            .try_recv()
            .unwrap()
            .contains("same-file-new-content"));
        fs::write(&file, original).unwrap();
        tick(&handler).await;
        assert!(!received
            .try_recv()
            .unwrap()
            .contains("boundedWorkspaceDiff"));
        fs::write(&file, "committed-change\n").unwrap();
        git(&["commit", "-qam", "update"]);
        tick(&handler).await;
        let committed = received.try_recv().unwrap();
        assert!(
            committed.contains("committed_since_baseline")
                && committed.contains("committed-change")
        );

        // A Git read would now fail because the saved baseline can no longer be resolved.
        fs::rename(workspace.join(".git"), home.path().join("detached")).unwrap();
        assert!(handler.finish_local_task("task", execution, None, "done"));
        tick(&handler).await;
        assert!(received.is_empty());
        let execution = start();
        handler
            .dispatch_method("runtime.tasks.supervisor.set", settings(false))
            .await
            .unwrap();
        wait_for_check(&handler).await;
        assert!(baseline().is_none());
        assert!(!received
            .try_recv()
            .unwrap()
            .contains("boundedWorkspaceDiff"));
        tick(&handler).await;
        assert!(received.is_empty());
        fs::rename(home.path().join("detached"), workspace.join(".git")).unwrap();
        handler
            .dispatch_method("runtime.tasks.supervisor.set", settings(true))
            .await
            .unwrap();
        wait_for_check(&handler).await;
        assert!(baseline().is_some());
        assert!(!received
            .try_recv()
            .unwrap()
            .contains("boundedWorkspaceDiff"));
        assert!(handler.finish_local_task("task", execution, None, "done"));
        server.abort();
    });
}
