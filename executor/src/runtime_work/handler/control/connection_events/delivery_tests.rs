//! Busy conversations accept source input into the ordinary durable queue.
use super::super::tests::{context, seed, EnvGuard};
use super::*;

#[test]
fn repeated_event_reuses_guidance_receipt_after_the_conversation_is_idle() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            let mut link = seed(&handler, "caller");
            link.runtime_handle["executionRequest"]["user_id"] = json!(7);
            handler.store.upsert_task(link.clone());
            let key = "a".repeat(64);
            let event = json!({"id":"ci-terminal","topicId":"pr","at":chrono::Utc::now().to_rfc3339()});
            let subscription_id = handler.subscription_id("caller", "repeat");
            let pending = json!({
                "subscription_key":"repeat","task_id":"caller","device_id":"control-test-device",
                "session":session::binding(&link).unwrap(),"source":{"name":"Repository","enabledAfter":"2026-01-01T00:00:00Z"},
                "status":"pending","continuation":"Inspect the CI result","events":[event],
                "resource_event_keys":[key],"observation_id":"observation"
            });
            let mut original = pending.clone();
            original["subscription_key"] = json!("original");
            original["status"] = json!("delivered");
            original["operation_id"] = json!("original-operation");
            original["native_guidance"] = json!("accepted");
            let original_id = handler.subscription_id("caller", "original");
            handler.save_event_subscription(&original_id, &original).unwrap();
            handler.save_event_subscription(&subscription_id, &pending).unwrap();
            event_store::transact(&handler.event_subscription_path(), |state| {
                state["observations"]["observation"] = json!({
                    "source":pending["source"],"checkpoint":{},
                    "sequence":1,"events":[{"key":key,"sequence":1,"event":event}]
                });
                Ok(())
            }).unwrap();

            assert!(!handler.is_busy_local_task("caller"));
            handler.collect_conversation_subscription(&subscription_id, pending).await.unwrap();

            let saved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &subscription_id),
                |state| Ok(state["operations"][&subscription_id].clone()),
            ).unwrap();
            let projected = public_subscription(&saved);
            assert_eq!(projected["status"], "delivered");
            assert_eq!(saved["reused_operation_id"], "original-operation");
            let admission_operation = super::super::execution::continuation_operation_id(
                "control-test-device", "caller", &format!("connection-event:{subscription_id}"),
            );
            assert_eq!(projected["operation_id"], admission_operation);
            let receipt = handler.control_get_operation(
                &context("caller"), &json!({"operation_id":admission_operation}),
            ).await.unwrap();
            assert_eq!(receipt["operation"]["delivery_status"], "accepted");
            assert_eq!(receipt["operation"]["result"]["commandId"], "original-operation");
            assert!(projected["error_code"].is_null());
            assert!(handler.command_journal.lock().unwrap().is_empty());
            assert!(handler.turn_scheduler.lock().unwrap().queued_turns.is_empty());
        });
}

#[test]
fn received_event_enters_the_message_queue_while_the_conversation_is_busy() {
    verify_queued_event_cancellation(false);
}

#[test]
fn cancelled_event_is_removed_from_a_bound_stand_in_issue_queue() {
    verify_queued_event_cancellation(true);
}

fn verify_queued_event_cancellation(stand_in_issue: bool) {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "http://127.0.0.1:1".into(),
            auth_token: "test-session".into(),
            ..Default::default()
        });
        let mut link = seed(&handler,"caller");
        link.runtime_handle["executionRequest"]["user_id"] = json!(7);
        if stand_in_issue {
            let origin = json!({
                "type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "runtimeTaskId":"caller","userId":7,"deviceId":"control-test-device",
                "standInId":"reviewer","projectStore":"cloud","cloudProjectId":"project",
                "loopItemId":"issue","dispatchId":"direct-human:assignment","roundId":"direct",
                "assignmentId":"assignment","humanAssignmentId":"human"
            });
            let identity = crate::runtime_work::handler::stand_in_task_permissions::issue_conversation_identity(&origin);
            handler.store.bind_issue_conversation(&identity, "caller").unwrap();
            link.runtime_handle["origin"] = origin;
        }
        handler.store.upsert_task(link.clone());
        handler.preparing_turns.lock().unwrap().insert("caller".into(), PreparingTurn { client_user_message_id:None,owner_request:None,quota_recheck:None,reservation_owner:None,issue_grant_owner:None,cancellation_requested:false });
        handler.turn_scheduler.lock().unwrap().active_task_ids.insert("caller".into(), RuntimeTaskKind::Personal.into());
        let key = "a".repeat(64);
        let subscription_key = "busy-event";
        let id = &handler.subscription_id("caller", subscription_key);
        let operation = super::super::execution::continuation_operation_id("control-test-device","caller",&format!("connection-event:{id}"));
        let event = json!({"id":"ci-terminal","topicId":"pr","text":"Checks failed","at":chrono::Utc::now().to_rfc3339()});
        let record = json!({"subscription_key":subscription_key,"task_id":"caller","device_id":"control-test-device",
            "session":session::binding(&link).unwrap(),"source":{"name":"Repository","enabledAfter":"2026-01-01T00:00:00Z"},
            "status":"pending","operation_id":operation,"continuation":"Inspect the CI failure","events":[event],
            "resource_event_keys":[key],"observation_id":"observation"});
        handler.save_event_subscription(id,&record).unwrap();
        event_store::transact(&handler.event_subscription_path(),|state| {
            state["observations"]["observation"] = json!({"events":[{"key":key,"sequence":1,"event":event}]}); Ok(())
        }).unwrap();
        assert!(handler.is_busy_local_task("caller"));
        handler.collect_conversation_subscription(id,record).await.unwrap();
        let saved = event_store::transact(&handler.event_subscription_path(),|state|Ok(state["operations"][id].clone())).unwrap();
        assert_eq!(saved["status"], "delivered", "{saved}");
        if stand_in_issue {
            cancel_queued_issue_event(&handler, &link, subscription_key, &operation).await;
            return;
        }
        let receipt = handler.control_get_operation(&context("caller"),&json!({"operation_id":operation})).await.unwrap();
        assert_eq!(receipt["operation"]["delivery_status"],"accepted", "{receipt}");
        let queued = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
        assert_eq!(queued.len(),1);
        assert_eq!(queued[0].request.extra["resource_event_keys"],json!([key]));
        handler.collect_conversation_subscription(id,saved).await.unwrap();
        assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.snapshot().len(),1,"The accepted event must not be enqueued twice");
        let unrelated = handler.control_continue(
            &context("caller"), link, json!({
                "conversation_id":workbench_control::conversation_id("control-test-device", "caller"),
                "request_key":"unrelated",
                "message":"Keep the unrelated queued continuation",
                "queue_if_busy":true,
            }),
        ).await.unwrap();
        assert_eq!(unrelated["operation"]["delivery_status"], "accepted");
        let unrelated_operation = unrelated["operation"]["operation_id"].as_str().unwrap();
        // A rejected write must restore the original FIFO position and command.
        let mut unavailable = handler.clone();
        unavailable.queue_restore_failed = true;
        let error = unavailable.remove_queued_event_turn("caller", &operation).await.unwrap_err();
        assert_eq!(error.code, "runtime_queue_failed");
        let restored = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].request.extra["runtime_command_id"], operation);
        assert_eq!(restored[1].request.extra["client_user_message_id"], unrelated_operation);
        let cancelled = handler.control_operation(
            &context("caller"), "cancel_connection_event_subscription",
            json!({"subscription_key":subscription_key}),
        ).await.unwrap();
        assert_eq!(cancelled["subscription"]["status"], "cancelled");
        let admit = handler.automatic_input_admission("caller", &queued[0].request).unwrap();
        assert_eq!(admit().unwrap_err(), CODEX_APP_SERVER_TURN_CANCELLED);
        let turns = super::super::super::turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
        assert_eq!(turns.queued_turns.len(), 1);
        assert_eq!(turns.queued_turns[0].request.extra["client_user_message_id"], unrelated_operation);
        assert_eq!(
            turns.commands[&command_journal::key("caller", &operation)].state,
            command_journal::CommandState::Cancelled,
        );
    });
}

async fn cancel_queued_issue_event(
    handler: &RuntimeWorkRpcHandler,
    link: &RuntimeTaskLink,
    subscription_key: &str,
    operation: &str,
) {
    let queued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .snapshot();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].request.extra["client_user_message_id"], operation);
    let app = axum::Router::new().route(
        "/api/v1/runtime-tasks/cloud-context",
        axum::routing::get(|| async {
            axum::Json(json!({"task_id":"caller","loop_item_id":"issue","loop_item":{"can_view_detail":true}}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut request = runtime_event_request_from_link(link);
    crate::runtime_work::api_context::inject_current_session(
        &mut request,
        "control-test-device",
        "caller",
    );
    let scoped = ControlContext::for_connection_events(&request).unwrap();
    let result = handler
        .control_operation(
            &scoped,
            "cancel_connection_event_subscription",
            json!({"subscription_key":subscription_key}),
        )
        .await
        .unwrap();
    server.abort();
    assert_eq!(result["subscription"]["status"], "cancelled");
    let turns =
        super::super::super::turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
    assert!(
        turns.queued_turns.is_empty(),
        "Cancelled event {operation} still queued as {}",
        queued[0].request.extra["runtime_command_id"]
    );
    assert!(!handler.is_queued_local_task("caller"));
    assert_eq!(
        turns.commands[&command_journal::key("caller", operation)].state,
        command_journal::CommandState::Cancelled
    );
}

#[test]
fn already_failed_pr_status_starts_one_turn_in_the_original_conversation() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(verify_preexisting_pr_failure_delivery(Value::Null, false));
}

#[test]
fn cancelled_event_during_resume_releases_the_conversation_before_turn_start() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(verify_preexisting_pr_failure_delivery(Value::Null, true));
}

#[test]
fn personal_issue_conversation_receives_pr_status_in_its_existing_session() {
    let _lock = crate::test_env::lock();
    let origin = json!({
        "type": "issue_dispatch", "projectStore": "local",
        "cloudProjectId": "project", "loopItemId": "issue",
        "dispatchId": "direct-human:assignment", "roundId": "direct",
        "assignmentId": "assignment", "humanAssignmentId": "human"
    });
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(verify_preexisting_pr_failure_delivery(origin, false));
}

async fn verify_preexisting_pr_failure_delivery(origin: Value, cancel_during_resume: bool) {
    use crate::runtime_work::handler::tests::install_native_history;
    use std::fs;
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let sha = "a".repeat(40);
    let observed_sha = sha.clone();
    let thread = "c0dd0000-0000-4000-8000-000000000001";
    let topic = "https://github.com/org/repo/pull/1";
    let failed_at = (chrono::Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
    let app = axum::Router::new()
        .route(
            "/api/users/me",
            axum::routing::get(|| async { axum::Json(json!({"id": 7})) }),
        )
        .route(
            "/api/v1/personal-issues/issue-ind",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "id": "issue-ind",
                    "assignee_id": 7,
                    "status": "in_progress",
                    "metadata": {
                        "archived": false,
                        "assignment_id": "assign-ind",
                        "assigned_at": (chrono::Utc::now() + chrono::Duration::minutes(1)).to_rfc3339()
                    }
                }))
            }),
        )
        .route(
            "/wework/connections/v1/rpc",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let sha = observed_sha.clone();
                let failed_at = failed_at.clone();
                async move {
                    let input = &body["input"];
                    let result = match body["method"].as_str().unwrap() {
                        "validate" => input.clone(),
                        "initializeObservation" => json!({"checkpoint":{},"source":input}),
                        "collectObservation" => {
                            assert_eq!(input["source"]["observeCurrentStatus"], true);
                            assert!(
                                failed_at.as_str() < input["source"]["enabledAfter"].as_str().unwrap()
                            );
                            json!({"events":[{
                                "id":"fresh-status-sample","eventType":"git.event","topicId":topic,
                                "at":chrono::Utc::now().to_rfc3339(),
                                "external":{"eventType":"tracked.status","headSha":sha,
                                    "payload":{"headRefOid":sha,"statusCheckRollup":{"state":"FAILURE"},"conclusion":"failure"}}
                            }],"nextCheckpoint":{}})
                        }
                        method => panic!("Unexpected connection method: {method}"),
                    };
                    axum::Json(json!({"ok":true,"result":result}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
    install_native_history(&mut handler, root.path(), vec![], None);
    let mut resumed = json!({"thread":{"id":thread,"modelProvider":"~"}});
    if origin.is_object() {
        let stand_in = origin["initiatedBy"] == "stand_in";
        resumed["activePermissionProfile"] = json!({
            "id": if stand_in {
                "wework-source-read"
            } else {
                "wework-source-project"
            }
        });
        resumed["approvalsReviewer"] = json!("auto_review");
    }
    for (method, response) in [
        ("thread_goal_get", json!({"goal":null})),
        ("thread_resume", resumed),
        ("turn_start", json!({"turn":{"id":"resumed"}})),
    ] {
        fs::write(
            root.path().join(format!("{method}.json")),
            response.to_string(),
        )
        .unwrap();
    }
    let notifications = ["started", "completed"].map(|phase| {
        json!({"method":format!("turn/{phase}"),"params":{
            "threadId":thread,"turn":{"id":"resumed",
                "status":if phase == "started" { "inProgress" } else { "completed" }}
        }})
        .to_string()
    });
    fs::write(
        root.path().join("turn_start.notifications.jsonl"),
        notifications.join("\n") + "\n",
    )
    .unwrap();
    handler
        .configure_connection_host(json!({
            "url":format!("http://{address}/wework/connections/v1/rpc"),
            "token":"a".repeat(64)
        }))
        .unwrap();
    let mut origin = origin;
    if origin["initiatedBy"] == "stand_in" {
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "control-test-device").unwrap();
        settings["primary"] = json!({
            "enabled": true,
            "prompt": "Review",
            "preferences": "",
            "independentIssuesEnabledAfter": "2026-01-01T00:00:00Z",
            "collaboration": {
                "enabled": true,
                "allProjects": true,
                "includeIndependentIssues": true,
                "projects": [],
                "excludedProjects": [],
                "tags": [],
                "policy": {"automatic": true, "askBeforeAct": true}
            }
        });
        store
            .save_personal_stand_in(7, "control-test-device", settings)
            .unwrap();
        if origin["projectStore"] == "independent" {
            *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
                backend_url: format!("http://{address}"),
                auth_token: "test-session".into(),
                authenticated_user_id: Some(7),
                ..Default::default()
            });
        } else if origin["projectStore"] == "local" {
            let project = store
                .create_project(serde_json::from_value(json!({"name": "Local Review"})).unwrap())
                .unwrap();
            let issue = store
                .create_task(
                    &project.id,
                    serde_json::from_value(json!({"title": "PR Watch", "assignee_user_id": 7}))
                        .unwrap(),
                )
                .unwrap();
            origin["cloudProjectId"] = json!(project.id);
            origin["loopItemId"] = json!(issue.id);
        }
    }
    let mut link = seed(&handler, "caller");
    link.thread_id = Some(thread.into());
    link.workspace_path = root.path().to_string_lossy().into_owned();
    link.runtime_handle = json!({"runtime":"codex","executionRequest":{"user_id":7,
        "bot":[{"shell_type":"Codex"}],"model_config":{"model_id":"gpt-test","api_key":"synthetic-key"}}});
    link.runtime_handle["origin"] = origin;
    let mut execution = runtime_event_request_from_link(&link);
    crate::runtime_work::api_context::inject_current_session(
        &mut execution,
        "control-test-device",
        "caller",
    );
    let control = ControlContext::for_connection_events(&execution)
        .expect("The existing conversation must have connection event control");
    handler.store.upsert_task(link);

    let goal = handler
        .get_task_goal(json!({"taskId":"caller"}))
        .await
        .unwrap();
    assert_eq!(goal["accepted"], true, "{goal}");
    let request = json!({
        "subscription_key":"failed-pr", "git_wait":"merge", "head_sha":sha, "wait_for_event":true,
        "source":{"providerId":"@wegent/dsh-connection-git/github","profile":"[\"https://github.com\",\"7\"]",
            "kind":"repository","id":"42","name":"org/repo","transport":"cli",
            "monitoredObjects":[{"entityKind":"change_request","number":1}]},
        "continuation":"Inspect the CI failure"
    });
    let subscribed = handler
        .control_operation(&control, "subscribe_connection_events", request.clone())
        .await
        .unwrap();
    assert_eq!(subscribed["subscription"]["status"], "armed");
    assert!(subscribed.get("conflict_subscription").is_none());
    let observer_source = request["source"].clone();
    let replay = handler
        .control_operation(&control, "subscribe_connection_events", request)
        .await
        .unwrap();
    assert_eq!(replay, subscribed);
    let observed = handler
        .connection_observer_operation(
            "start",
            json!({"consumerKey":"pr-ui","generation":"1","source":observer_source}),
        )
        .await
        .unwrap();
    assert_eq!(
        observed["observation"]["id"],
        subscribed["subscription"]["observation_id"]
    );

    let hold = root.path().join("thread_resume.hold");
    if cancel_during_resume {
        fs::write(&hold, "").unwrap();
    }
    handler
        .poll_conversation_connection_events(true)
        .await
        .unwrap();
    handler
        .poll_conversation_connection_events(true)
        .await
        .unwrap();
    let subscriptions = handler
        .control_operation(&control, "list_connection_event_subscriptions", json!({}))
        .await
        .unwrap();
    let items = subscriptions["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{subscriptions}");
    assert_eq!(
        items[0]["subscription_key"],
        subscribed["subscription"]["subscription_key"]
    );
    assert_eq!(items[0]["status"], "delivered");
    let requests_path = root.path().join("requests.jsonl");
    if cancel_during_resume {
        cancel_resuming_event(&handler, &control, root.path(), &items[0]).await;
        let link = handler.local_task_link("caller").unwrap();
        assert_eq!(link.thread_id.as_deref(), Some(thread));
        let next = handler.control_continue(&control, link, json!({
            "conversation_id":workbench_control::conversation_id("control-test-device", "caller"),
            "request_key":"after-cancel", "message":"Continue after cancellation", "queue_if_busy":false
        })).await.unwrap();
        assert_eq!(next["operation"]["delivery_status"], "accepted", "{next}");
    }
    let starts = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let calls: Vec<Value> = fs::read_to_string(&requests_path)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect();
            let starts: Vec<_> = calls
                .into_iter()
                .filter(|call| call["method"] == "turn/start")
                .collect();
            if !starts.is_empty() && !handler.is_busy_local_task("caller") {
                break starts;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The next accepted input must start and finish a native turn");
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["params"]["threadId"], thread);
    let input = starts[0]["params"]["input"].to_string();
    if cancel_during_resume {
        assert!(input.contains("Continue after cancellation"));
    } else {
        assert!(input.contains("Inspect the CI failure"));
        assert!(input.contains("fresh-status-sample"));
    }
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    server.abort();
}

async fn cancel_resuming_event(
    handler: &RuntimeWorkRpcHandler,
    control: &ControlContext,
    root: &std::path::Path,
    subscription: &Value,
) {
    use std::fs;
    let requests_path = root.join("requests.jsonl");
    // Dequeue has won the race. Cancel before the final native input check.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !fs::read_to_string(&requests_path)
            .unwrap_or_default()
            .contains("thread/resume")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The accepted event must reach thread/resume");
    assert!(handler.is_active_local_task("caller"));
    let cancelled = handler
        .control_operation(
            control,
            "cancel_connection_event_subscription",
            json!({"subscription_key":subscription["subscription_key"]}),
        )
        .await
        .unwrap();
    assert_eq!(cancelled["subscription"]["status"], "cancelled");
    fs::remove_file(root.join("thread_resume.hold")).unwrap();
    let key = command_journal::key("caller", subscription["operation_id"].as_str().unwrap());
    tokio::time::timeout(Duration::from_secs(10), async {
        while handler.command_journal.lock().unwrap()[&key].state
            != command_journal::CommandState::Cancelled
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The executor must acknowledge cancellation without an explicit stop");
    assert!(!fs::read_to_string(&requests_path)
        .unwrap()
        .contains("turn/start"));
    let link = handler.local_task_link("caller").unwrap();
    assert!(
        !handler.is_busy_local_task("caller"),
        "Cancelled command still owns the conversation: {:?}",
        link.execution_state
    );
    let state = link.execution_state.unwrap();
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
    );
    assert_eq!(state.execution_outcome.as_deref(), Some("cancelled"));
}

#[test]
fn merge_subscription_replaces_legacy_heads_and_reuses_the_pr_wait() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            let link = seed(&handler, "caller");
            let app = axum::Router::new().route(
                "/wework/connections/v1/rpc",
                axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                    let result = match body["method"].as_str().unwrap() {
                        "validate" => body["input"].clone(),
                        "initializeObservation" => json!({"source":body["input"],"checkpoint":{}}),
                        method => panic!("Unexpected connection method: {method}"),
                    };
                    axum::Json(json!({"ok":true,"result":result}))
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            handler
                .configure_connection_host(json!({
                    "url":format!("http://{address}/wework/connections/v1/rpc"),
                    "token":"a".repeat(64)
                }))
                .unwrap();

            let mut request = json!({
                "subscription_key":"legacy-a", "git_wait":"merge",
                "source":{"providerId":"@wegent/dsh-connection-git/github",
                    "profile":"[\"https://github.com\",\"7\"]", "kind":"repository","id":"42",
                    "name":"org/repo","monitoredObjects":[{"entityKind":"change_request","number":1}]},
                "continuation":"Check whether the PR can be merged"
            });
            let mut source = request["source"].clone();
            source["observeCurrentStatus"] = json!(true);
            let session = session::binding(&link).unwrap();
            for (key, sha) in [("legacy-a", "a".repeat(40)), ("legacy-b", "b".repeat(40))] {
                let mut filter = conditions::resolve(&request).unwrap();
                filter["/external/payload/headRefOid"] = json!(sha);
                handler.save_event_subscription(&handler.subscription_id("caller", key), &json!({
                    "subscription_key":key, "task_id":"caller", "session":session, "source":source,
                    "match":filter, "status":"armed",
                    "intent":{"source":source,"match":filter,"continuation":request["continuation"],"wait_for_event":false},
                    "cloud_registration":{"subscription_id":key}
                })).unwrap();
            }
            let mut checks = request.clone();
            checks["subscription_key"] = json!("checks");
            checks["git_wait"] = json!("checks");
            checks["head_sha"] = json!("b".repeat(40));
            handler.control_operation(&context("caller"), "subscribe_connection_events", checks)
                .await.unwrap();

            let first = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(first["subscription"]["status"], "armed");
            assert_ne!(first["subscription"]["subscription_key"], "legacy-a");
            let retry = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(retry, first);
            request["subscription_key"] = json!("another-key");
            request["head_sha"] = json!("c".repeat(40));
            let reused = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(reused, first);

            // Repeated SHA changes using the original key must replace the active wait.
            request["subscription_key"] = json!("legacy-a");
            let mut last = first.clone();
            for sha in ["a".repeat(40), "b".repeat(40)] {
                request["settled_ci_sha"] = json!(sha);
                let next = handler.control_operation(&context("caller"), "subscribe_connection_events", request.clone()).await.unwrap();
                assert_eq!(next["subscription"]["status"], "armed");
                assert_ne!(next["subscription"]["subscription_key"], last["subscription"]["subscription_key"]);
                let retry = handler.control_operation(&context("caller"), "subscribe_connection_events", request.clone()).await.unwrap();
                assert_eq!(retry, next);
                last = next;
            }
            request["subscription_key"] = json!("another-key");
            request.as_object_mut().unwrap().remove("settled_ci_sha");
            request["continuation"] = json!("Report results without merging");
            let updated = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request
            ).await.unwrap();
            assert_eq!(updated["subscription"]["continuation"], "Report results without merging");
            assert_eq!(updated["subscription"]["status"], "armed");

            let states = event_store::read(
                &handler.event_subscription_path(), event_store::Scope::Task("caller"),
                |state| Ok(state["operations"].clone()),
            ).unwrap();
            assert_eq!(states.as_object().unwrap().len(), 7);
            let first_key = first["subscription"]["subscription_key"].as_str().unwrap();
            assert_eq!(states[&handler.subscription_id("caller", first_key)]["status"], "cancelled");
            for key in ["legacy-a", "legacy-b"] {
                let retired = &states[&handler.subscription_id("caller", key)];
                assert_eq!(retired["status"], "cancelled");
                assert_eq!(retired["cloud_cancel_pending"], true);
            }
            assert_eq!(states[&handler.subscription_id("caller", "checks")]["status"], "armed");
            server.abort();
        });
}

#[test]
fn restricted_issue_and_dispatch_conversations_watch_prs_without_personal_control() {
    let _lock = crate::test_env::lock();
    let origins = [
        json!({
            "type": "issue_dispatch", "projectStore": "independent",
            "initiatedBy": "stand_in", "standInId": "@primary", "userId": 7,
            "runtimeTaskId": "caller", "publicConversation": true, "loopItemId": "issue-ind",
            "assignmentId": "assign-ind", "humanAssignmentId": "assign-ind"
        }),
        json!({
            "type": "issue_dispatch", "projectStore": "local",
            "initiatedBy": "stand_in", "standInId": "@primary", "userId": 7,
            "runtimeTaskId": "caller", "publicConversation": true, "cloudProjectId": "project", "loopItemId": "issue-1"
        }),
        json!({
            "type": "issue_dispatch", "projectStore": "local",
            "dispatchRole": "executor", "dispatchId": "dispatch-1",
            "cloudProjectId": "project", "loopItemId": "issue-2"
        }),
        json!({
            "type": "project_automation", "projectStore": "local", "executionId": 9
        }),
    ];
    for origin in origins {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                verify_preexisting_pr_failure_delivery(origin.clone(), false).await;

                // Confirm personal and configuration operations remain denied.
                let root = tempfile::tempdir().unwrap();
                let _env = EnvGuard::home(root.path().to_str().unwrap());
                let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
                let mut link = seed(&handler, "restricted");
                link.runtime_handle["origin"] = origin.clone();
                let mut execution = runtime_event_request_from_link(&link);
                crate::runtime_work::api_context::inject_current_session(
                    &mut execution,
                    "control-test-device",
                    "restricted",
                );
                handler.store.upsert_task(link);
                assert!(ControlContext::from_request(&execution).is_none());
                let scoped = ControlContext::for_connection_events(&execution).unwrap();
                assert!(!scoped.allows_personal_control());
                for (op, args) in [
                    ("list_conversations", json!({})),
                    (
                        "continue_conversation",
                        json!({
                            "conversation_id": workbench_control::conversation_id("control-test-device", "restricted"),
                            "message": "hijack",
                            "request_key": "k"
                        }),
                    ),
                    ("create_conversation", json!({"message": "new"})),
                    ("list_assistants", json!({})),
                    ("list_assistant_schedules", json!({"role_id": "assistant"})),
                ] {
                    let denied = handler
                        .control_operation(&scoped, op, args)
                        .await
                        .unwrap_err();
                    assert_eq!(denied.code, "permission_denied", "{origin} -> {op}");
                }
            });
    }
}

#[test]
fn antigravity_acp_conversation_arms_pr_wait_and_enqueues_wakeup_in_original_session() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let sha = "b".repeat(40);
            let observed_sha = sha.clone();
            let topic = "https://github.com/org/repo/pull/9";
            let app = axum::Router::new().route(
                "/wework/connections/v1/rpc",
                axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                    let sha = observed_sha.clone();
                    async move {
                        let input = &body["input"];
                        let result = match body["method"].as_str().unwrap() {
                            "validate" => input.clone(),
                            "initializeObservation" => json!({"checkpoint":{},"source":input}),
                            "collectObservation" => json!({"events":[{
                                "id":"acp-ci-failure","eventType":"git.event","topicId":topic,
                                "at":chrono::Utc::now().to_rfc3339(),
                                "external":{"eventType":"tracked.status","headSha":sha,
                                    "payload":{"headRefOid":sha,"statusCheckRollup":{"state":"FAILURE"},"conclusion":"failure"}}
                            }],"nextCheckpoint":{}}),
                            method => panic!("Unexpected connection method: {method}"),
                        };
                        axum::Json(json!({"ok":true,"result":result}))
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            handler
                .configure_connection_host(json!({
                    "url": format!("http://{address}/wework/connections/v1/rpc"),
                    "token": "a".repeat(64)
                }))
                .unwrap();

            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                "acp-task".into(),
                root.path().display().to_string(),
                "Antigravity PR Watch".into(),
                "acp",
            );
            link.runtime_handle = json!({
                "runtime": "acp",
                "providerInstanceId": "antigravity",
                "providerRevision": "rev-1",
                "executorSession": {"sessionId": "ag-session-1", "modelId": "gemini-pro"},
                "modelSelection": {"modelName": "gemini-pro", "modelType": "runtime", "options": {"providerInstanceId": "antigravity", "nativeModelId": "gemini-pro"}},
                "origin": {
                    "type": "issue_dispatch", "projectStore": "local",
                    "dispatchRole": "executor", "dispatchId": "dispatch-acp",
                    "cloudProjectId": "project", "loopItemId": "issue-acp"
                },
                "executionRequest": {
                    "user_id": 7,
                    "model_config": {"model_id": "gemini-pro"}
                }
            });
            let mut execution = runtime_event_request_from_link(&link);
            crate::runtime_work::api_context::inject_current_session(
                &mut execution,
                "control-test-device",
                "acp-task",
            );
            handler.store.upsert_task(link);

            // Simulate busy turn so wakeup enqueues durably without launching the external binary.
            handler.turn_scheduler.lock().unwrap().active_task_ids.insert(
                "acp-task".into(),
                RuntimeTaskKind::Personal.into(),
            );

            let goal = handler
                .get_task_goal(json!({"taskId": "acp-task"}))
                .await
                .unwrap();
            assert_eq!(goal["accepted"], true);
            assert!(goal["goal"].is_null());

            let scoped = ControlContext::for_connection_events(&execution).unwrap();
            assert!(!scoped.allows_personal_control());
            let request = json!({
                "subscription_key": "acp-pr-watch",
                "git_wait": "merge",
                "head_sha": sha,
                "wait_for_event": true,
                "source": {
                    "providerId": "@wegent/dsh-connection-git/github",
                    "profile": "[\"https://github.com\",\"7\"]",
                    "kind": "repository", "id": "42", "name": "org/repo", "transport": "cli",
                    "monitoredObjects": [{"entityKind": "change_request", "number": 9}]
                },
                "continuation": "Fix the failing CI check in Antigravity"
            });
            let subscribed = handler
                .control_operation(&scoped, "subscribe_connection_events", request)
                .await
                .unwrap();
            assert_eq!(subscribed["subscription"]["status"], "armed");

            let id = handler.subscription_id("acp-task", "acp-pr-watch");
            let saved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            assert_eq!(
                saved["session"],
                json!({"engine": "Acp", "id": "ag-session-1"})
            );

            handler
                .poll_conversation_connection_events(true)
                .await
                .unwrap();
            handler
                .poll_conversation_connection_events(true)
                .await
                .unwrap();

            let queued = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
            assert_eq!(queued.len(), 1);
            assert_eq!(queued[0].local_task_id, "acp-task");
            assert_eq!(queued[0].runtime, "acp");
            assert_eq!(queued[0].request.extra["origin"]["dispatchRole"], "executor");
            assert!(queued[0]
                .request
                .prompt
                .as_str()
                .unwrap()
                .contains("Fix the failing CI check in Antigravity"));
            assert!(queued[0]
                .request
                .prompt
                .as_str()
                .unwrap()
                .contains("acp-ci-failure"));

            let denied = handler
                .control_operation(&scoped, "list_conversations", json!({}))
                .await
                .unwrap_err();
            assert_eq!(denied.code, "permission_denied");
            server.abort();
        });
}
