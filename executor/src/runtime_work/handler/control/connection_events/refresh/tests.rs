use super::*;
use crate::runtime_work::handler::control::tests::{seed, EnvGuard};

#[test]
fn refresh_while_registration_is_uncertain_survives_restart_and_is_submitted_after_attach() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let calls = Arc::new(Mutex::new(Vec::<Value>::new())); let recorded = calls.clone();
        let app = axum::Router::new().route("/api/runtime-observations/command",axum::routing::post(move |axum::Json(body):axum::Json<Value>| {
            let calls = recorded.clone();
            async move {
                let mut calls = calls.lock().unwrap(); calls.push(body.clone());
                assert_eq!(body["expectedOwnerId"],7);
                if calls.len()==1 || calls.len()==3 { return (axum::http::StatusCode::SERVICE_UNAVAILABLE,axum::Json(json!({"detail":"response_lost"}))); }
                let result = match body["action"].as_str().unwrap() {
                    "attach" => {
                        let input=&body["subscription"];
                        let id=format!("{:x}",Sha256::digest(wegent_protocol::connection_events::canonical_json(&json!([input["device_id"],input["task_id"],input["subscription_key"]]))));
                        let intent=json!({"source":wegent_protocol::connection_events::observation_identity(&input["source"]),"target":{"deviceId":input["device_id"],"taskId":input["task_id"],"session":input["session"]},"match":input["match"],"continuation":input["continuation"],"goalIdentity":input["waiting_goal"]});
                        json!({"ownerId":7,"subscriptionId":id,"subscription":{"id":id,"intent":intent,"activation":input["source"],"status":"armed"}})
                    }
                    "refresh" => json!({"ownerId":7,"observation":{"id":body["observationId"]}}),
                    _ => panic!("Refresh recovery must not execute a model or another source operation"),
                };
                (axum::http::StatusCode::OK,axum::Json(result))
            }
        }));
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let address=listener.local_addr().unwrap();
        let server=tokio::spawn(async move { axum::serve(listener,app).await.unwrap() });
        let connection=ConnectionConfig {backend_url:format!("http://{address}"),auth_token:"synthetic-session".into(),..Default::default()};
        let handler=RuntimeWorkRpcHandler::new("control-test-device","/bin/false");
        *handler.backend_connection.lock().unwrap()=Some(connection.clone()); seed(&handler,"task");
        let source=json!({"providerId":"documents","profile":"account","kind":"document","id":"doc","name":"Document","enabledAfter":"2026-11-15T00:00:00Z"});
        let cloud_id=format!("{:x}",Sha256::digest(wegent_protocol::connection_events::canonical_json(&json!(["control-test-device","task","watch"]))));
        let id=handler.subscription_id("task","watch");
        let mut record=json!({"task_id":"task","device_id":"control-test-device","subscription_key":"watch","status":"preparing","source":source,"intent":{"source":wegent_protocol::connection_events::observation_identity(&source),"match":{},"continuation":"Continue","wait_for_event":false},"wait_for_event":false,"observation_id":"observed","match":{},"continuation":"Continue","waiting_goal":null,"cloud_registration":{"owner_id":7,"device_id":"control-test-device","subscription_id":cloud_id,"initial_checkpoint":{"cursor":4}}});
        record["session"]=json!({"engine":"Codex","id":"thread-task"});
        handler.save_event_subscription(&id,&record).unwrap();
        assert!(handler.prepare_event_subscription(&id,&mut record).await.is_err());
        let result=handler.refresh_connection_observation(json!({"taskId":"task","subscriptionKey":"watch"})).await.unwrap();
        assert_eq!(result["subscription"]["refresh_pending"],true);
        assert_eq!(calls.lock().unwrap().len(),1,"The refresh intent waits until its source exists");
        let restarted=RuntimeWorkRpcHandler::new("control-test-device","/bin/false");
        *restarted.backend_connection.lock().unwrap()=Some(connection);
        restarted.poll_conversation_connection_events(true).await.unwrap();
        let pending=event_store::transact(&restarted.event_subscription_path(),|state|Ok(state["operations"][&id].clone())).unwrap();
        assert_eq!(pending["cloud_refresh_pending"],true,"A lost refresh acknowledgement must retain the retry intent");
        restarted.poll_conversation_connection_events(true).await.unwrap();
        restarted.poll_conversation_connection_events(true).await.unwrap();
        let record=event_store::transact(&restarted.event_subscription_path(),|state|Ok(state["operations"][&id].clone())).unwrap();
        assert_eq!(record["status"],"armed"); assert_eq!(record["cloud_refresh_pending"],false); assert_eq!(record["refresh_pending"],true);
        assert_eq!(calls.lock().unwrap().iter().map(|call|call["action"].as_str().unwrap()).collect::<Vec<_>>(),vec!["attach","attach","refresh","refresh"]);
        assert!(restarted.command_journal.lock().unwrap().is_empty());
        server.abort(); let _=server.await;
    });
}

#[test]
fn desktop_refresh_reuses_collection_and_queues_cloud_refresh_without_model_work() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let calls = Arc::new(Mutex::new(Vec::<Value>::new()));
        let plugin_calls = calls.clone(); let cloud_calls = calls.clone();
        let app = axum::Router::new()
            .route("/wework/connections/v1/rpc",axum::routing::post(move |axum::Json(body):axum::Json<Value>| {
                plugin_calls.lock().unwrap().push(body.clone());
                async move {
                    assert_eq!(body["method"], "collectObservation");
                    assert_eq!(body["input"]["force"], true);
                    assert_eq!(body["input"]["checkpoint"], json!({"cursor":4}));
                    axum::Json(json!({"ok":true,"result":{"events":[{"id":"changed","at":"2026-11-15T00:00:01Z"}],"resourceStates":[{"kind":"change_request","data":{"state":"OPEN"}}],"nextCheckpoint":{"cursor":5}}}))
                }
            }))
            .route("/api/runtime-observations/command",axum::routing::post(move |axum::Json(body):axum::Json<Value>| {
                cloud_calls.lock().unwrap().push(body.clone());
                async move {
                    assert_eq!(body,json!({"action":"refresh","expectedOwnerId":7,"observationId":"cloud-observed"}));
                    axum::Json(json!({"ownerId":7,"observation":{"id":"cloud-observed"}}))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener,app).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("control-test-device","/bin/false");
        handler.configure_connection_host(json!({"url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)})).unwrap();
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {backend_url:format!("http://{address}"),auth_token:"synthetic-session".into(),..Default::default()});
        let source = json!({"providerId":"documents","profile":"account","kind":"document","id":"doc","name":"Document","enabledAfter":"2026-11-15T00:00:00Z"});
        let ipc = crate::local::app_ipc::AppIpcServer::new().with_runtime_work_handler(handler.clone());
        for task in ["local-task","cloud-task","gap-task"] {
            seed(&handler,task);
            let id = handler.subscription_id(task,"watch");
            let mut record = json!({"task_id":task,"device_id":"control-test-device","subscription_key":"watch","source":source,"status":"armed","observation_id":"observed","after_sequence":0,"initial_sequence":0,"match":{}});
            if task=="cloud-task" {
                record["observation_id"] = json!("cloud-observed");
                record["cloud_subscription"] = json!({"id":"cloud-subscription","owner_id":7});
            }
            handler.save_event_subscription(&id,&record).unwrap();
            event_store::transact(&handler.event_subscription_path(),|state| {
                state["observations"]["observed"] = json!({"source":source,"checkpoint":{"cursor":4},"sequence":0,"events":[]});
                if task=="gap-task" { state["observations"]["observed"]["sequence"] = json!(3); state["observations"]["observed"]["events"] = json!([{"sequence":3,"key":"old","event":{"id":"old","at":"2026-11-15T00:00:01Z"}}]); }
                Ok(())
            }).unwrap();
            let result = ipc.dispatch("device.execute_command",json!({"command_key":"connection_observation_refresh","args":[task,"watch"]})).await.unwrap();
            assert_eq!(result["success"],true);
            let subscription=&result["stdout"]["subscription"];
            assert_eq!(subscription["status"],if task=="local-task" {"pending"} else {"armed"});
            assert_eq!(subscription["refresh_pending"],task=="cloud-task");
            if task=="local-task" { assert_eq!(subscription["resource_states"][0]["data"]["state"],"OPEN"); }
            if task=="gap-task" { assert_eq!(subscription["error_code"],"observation_history_gap"); }
            assert!(handler.command_journal.lock().unwrap().is_empty());
            record["status"] = json!("cancelled"); handler.save_event_subscription(&id,&record).unwrap();
            assert!(ipc.dispatch("device.execute_command",json!({"command_key":"connection_observation_refresh","args":[task,"watch"]})).await.is_err());
        }
        assert_eq!(calls.lock().unwrap().len(),3);
        assert!(ipc.dispatch("device.execute_command",json!({"command_key":"connection_observation_refresh","args":["local-task"]})).await.is_err());
        server.abort(); let _=server.await;
    });
}

fn ci_refresh_server(
    runtime: RuntimeWorkRpcHandler,
    discovered: Value,
    counts: Arc<Mutex<(usize, usize)>>,
    deliver: bool,
    activation: Option<tokio::sync::oneshot::Sender<tokio::sync::oneshot::Sender<()>>>,
) -> axum::Router {
    let checks = counts.clone();
    let collections = counts;
    let during_activation = activation.is_some();
    let activation = Arc::new(Mutex::new(activation));
    axum::Router::new()
        .route("/api/v1/loop-items/issue", axum::routing::get(|headers: axum::http::HeaderMap| async move {
            let reassigned = headers[axum::http::header::AUTHORIZATION] == "Bearer reassigned";
            axum::Json(json!({
                "id":"issue","cloud_project_id":"project","status":"in_progress",
                "assignee_user_id":if reassigned { 99 } else { 7 },
                "human_task_binding":{"humanAssignmentId":"initial"},"permissions":{"execute":true}
            }))
        }))
        .route("/api/v1/runtime-tasks/cloud-context", axum::routing::get(move |uri: axum::http::Uri, headers: axum::http::HeaderMap| {
            assert_eq!(uri.query(), Some("device_id=app-record-83&task_id=task"));
            checks.lock().unwrap().0 += 1;
            let session = &headers[axum::http::header::AUTHORIZATION];
            if session == "Bearer changed" {
                runtime.store.update_task_without_snapshot("task", |link| {
                    link.runtime_handle["origin"]["humanAssignmentId"] = json!("replacement");
                }).unwrap();
            }
            let allowed = session != "Bearer hidden"
                && (session != "Bearer revoked-on-fetch" || checks.lock().unwrap().1 == 0);
            // Only the post-attachment authorization holds the activation guard.
            let attached = if during_activation && runtime.connection_observation_activations.try_write().is_err() {
                activation.lock().unwrap().take()
            } else { None };
            async move {
                if let Some(attached) = attached {
                    let (release, ready) = tokio::sync::oneshot::channel();
                    attached.send(release).unwrap();
                    let _ = ready.await;
                }
                axum::Json(json!({"loop_item_id":"issue","loop_item":{"can_view_detail":allowed}}))
            }
        }))
        .route("/wework/connections/v1/rpc", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let input = &body["input"];
            let result = match body["method"].as_str().unwrap() {
                "listResources" => json!({"items":[discovered]}),
                "validate" => input.clone(),
                "initializeObservation" => json!({"source":input,"checkpoint":{}}),
                "collectObservation" => {
                    if during_activation {
                        assert_eq!(input["force"], false);
                    } else {
                        assert_eq!(input["force"], true);
                    }
                    collections.lock().unwrap().1 += 1;
                    let events = if deliver {
                        let sha = "a".repeat(40);
                        json!([{"id":"new-status","eventType":"git.event","topicId":"https://github.com/org/repo/pull/1",
                            "at":chrono::Utc::now().to_rfc3339(),
                            "external":{"eventType":"tracked.status","headSha":sha,
                                "payload":{"headRefOid":sha,"statusCheckRollup":{"state":"FAILURE"},"conclusion":"failure"}}}])
                    } else {
                        json!([])
                    };
                    json!({"events":events,"nextCheckpoint":{"cursor":1},"resourceStates":[{"data":{"state":"OPEN"}}]})
                }
                method => panic!("Unexpected connection method: {method}"),
            };
            async move { axum::Json(json!({"ok":true,"result":result})) }
        }))
}

async fn cloud_issue_context(
    handler: &RuntimeWorkRpcHandler,
    root: &std::path::Path,
    linked: bool,
) -> ControlContext {
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, &handler.device_id).unwrap();
    settings["primary"] = json!({
        "enabled":true,"prompt":"Review","preferences":"",
        "collaboration":{"enabled":true,"allProjects":true,"projects":[],"excludedProjects":[],
            "tags":[],"policy":{"automatic":true,"askBeforeAct":true}}
    });
    store
        .save_personal_stand_in(7, &handler.device_id, settings)
        .unwrap();
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        root.display().to_string(),
        "Review".into(),
        "acp",
    );
    link.runtime_handle = json!({
        "runtime":"acp","executorSession":{"sessionId":"review-session"},
        "executionRequest":{"user_id":7},
        "origin":{"type":"issue_dispatch","projectStore":"cloud","initiatedBy":"stand_in",
            "standInId":"@primary","userId":7,"deviceId":handler.device_id,"runtimeTaskId":"task",
            "publicConversation":true,"trigger":"assignment","cloudProjectId":"project",
            "loopItemId":"issue","humanAssignmentId":"initial"}
    });
    let identity =
        crate::runtime_work::handler::stand_in_task_permissions::issue_conversation_identity(
            &link.runtime_handle["origin"],
        );
    let mut request = runtime_event_request_from_link(&link);
    if linked {
        // Exercise revocation of a previously saved change request only.
        link.runtime_handle["changeRequests"] = json!(["https://github.com/org/repo/pull/1"]);
    } else {
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::write(
            root.join(".git/config"),
            "[remote \"origin\"]\nurl = https://github.com/org/repo.git\n",
        )
        .unwrap();
        request
            .runtime_workspace_roots
            .push(root.display().to_string());
        link.runtime_handle[ci::REPOSITORIES] =
            ci::workspace_repositories(&request).await.unwrap().unwrap();
    }
    crate::runtime_work::api_context::inject_current_session(
        &mut request,
        &handler.device_id,
        "task",
    );
    handler.store.upsert_task(link);
    handler
        .store
        .bind_issue_conversation(&identity, "task")
        .unwrap();
    ControlContext::for_connection_events(&request).unwrap()
}

#[test]
fn desktop_ci_refresh_requires_current_assignment_and_cloud_task_access() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            verify_ci_refresh(RefreshCase::Reassignment).await;
            verify_ci_refresh(RefreshCase::Unlink).await;
            verify_ci_refresh(RefreshCase::RevokedBeforeWakeup).await;
            verify_ci_refresh(RefreshCase::DisconnectedBeforeRevocation).await;
            verify_ci_refresh(RefreshCase::InteractionBeforeRevocation).await;
            verify_ci_refresh(RefreshCase::CaptureDuringActivation).await;
        });
}

enum RefreshCase {
    Reassignment,
    Unlink,
    RevokedBeforeWakeup,
    DisconnectedBeforeRevocation,
    InteractionBeforeRevocation,
    CaptureDuringActivation,
}

async fn verify_ci_refresh(case: RefreshCase) {
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::home(root.path().to_str().unwrap());
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false")
        .with_backend_device_route(Arc::new(Mutex::new(Some("app-record-83".into()))));
    let source = json!({
        "providerId":"@wegent/dsh-connection-git/github","profile":"[\"https://github.com\",\"7\"]",
        "kind":"repository","id":"42","name":"org/repo","transport":"cli",
        "monitoredObjects":[{"entityKind":"change_request","number":1}]
    });
    let counts = Arc::new(Mutex::new((0, 0)));
    let disconnected = matches!(case, RefreshCase::DisconnectedBeforeRevocation);
    let interacting = matches!(case, RefreshCase::InteractionBeforeRevocation);
    let activating = matches!(case, RefreshCase::CaptureDuringActivation);
    let deliver = activating
        || disconnected
        || interacting
        || matches!(case, RefreshCase::RevokedBeforeWakeup);
    let database = root.path().join("runtime.sqlite");
    if deliver {
        handler.store =
            RuntimeWorkStore::open_device(root.path().join("runtime/index.json"), &database, true);
    }
    let (attached, activation) = tokio::sync::oneshot::channel();
    let app = ci_refresh_server(
        handler.clone(),
        source.clone(),
        counts.clone(),
        deliver,
        activating.then_some(attached),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    handler
        .configure_connection_host(json!({
            "url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)
        }))
        .unwrap();
    let connect = |session: &str| {
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: format!("http://{address}"),
            auth_token: session.into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
    };
    connect("current");
    let unlink = matches!(case, RefreshCase::Unlink);
    let context = cloud_issue_context(&handler, root.path(), unlink).await;
    assert!(context.ci_only());
    let subscribe =
        || {
            handler.call(&context,"subscribe_connection_events",json!({
        "subscription_key":"watch","source":source,"git_wait":"merge","wait_for_event":true,
        "continuation":"Inspect CI"
    }))
        };
    if deliver {
        connect("hidden");
        assert_eq!(subscribe().await.unwrap_err().code, "permission_denied");
        assert_eq!(*counts.lock().unwrap(), (1, 0));
        connect("current");
    }
    let ipc = crate::local::app_ipc::AppIpcServer::new().with_runtime_work_handler(handler.clone());
    if activating {
        handler.set_interaction_status("task", Some("waitingForUserInput"));
        let observer = json!({"consumerKey":"pr-ui","generation":"1","source":source}).to_string();
        let view_command = |key: &str| {
            Box::pin(ipc.dispatch(
                "device.execute_command",
                json!({"command_key":key, "args":[observer]}),
            ))
        };
        let (result, view) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(Box::pin(subscribe()), async {
                let release = activation.await.unwrap();
                let view = view_command("connection_observer_start").await.unwrap();
                release.send(()).unwrap();
                view
            })
        })
        .await
        .expect("The PR view must collect before subscription activation completes");
        let status = &view["stdout"]["observation"];
        let result = result.unwrap();
        let wait = &result["subscription"];
        assert_eq!(wait["observation_id"], status["id"]);
        assert_eq!(wait["status"], "pending");
        assert!(status["lastCollectedAt"].is_number());
        assert_eq!(status["resourceStates"][0]["data"]["state"], "OPEN");
        Box::pin(handler.dispatch_conversation_connection_events(true, false))
            .await
            .unwrap();
        let task = handler.store.get_task("task").unwrap();
        let projected = &task.runtime_handle["connectionEventSubscriptions"][0];
        for item in [wait, projected] {
            assert_eq!(
                item["resource_events"][0]["external"]["conclusion"],
                "failure"
            );
            assert_eq!(item["resource_states"], status["resourceStates"]);
            assert_eq!(item["last_collected_at"], status["lastCollectedAt"]);
            assert!(item["operation_id"].is_null());
        }
        assert_eq!(counts.lock().unwrap().1, 1);
        assert!(handler.command_journal.lock().unwrap().is_empty());
        view_command("connection_observer_stop").await.unwrap();
        server.abort();
        let _ = server.await;
        return;
    }
    let armed = subscribe().await.unwrap();
    assert_eq!(armed["subscription"]["status"], "armed");
    let id = handler.subscription_id("task", "watch");
    let saved = || {
        event_store::read(
            &handler.event_subscription_path(),
            event_store::Scope::Row("operations", &id),
            |state| Ok(state["operations"][&id].clone()),
        )
        .unwrap()
    };
    assert!(saved()["ci_binding"].is_string());
    let refresh = || {
        ipc.dispatch(
            "device.execute_command",
            json!({
                "command_key":"connection_observation_refresh","args":["task","watch"]
            }),
        )
    };
    if deliver {
        for key in ["same-head-a", "same-head-b"] {
            let result = handler.call(&context, "subscribe_connection_events", json!({
                "subscription_key":key, "source":source, "git_wait":"checks", "head_sha":"a".repeat(40),
                "wait_for_event":true, "continuation":"Inspect CI"
            })).await.unwrap();
            assert_eq!(result["subscription"]["status"], "armed");
            assert_eq!(
                result["subscription"]["observation_id"],
                armed["subscription"]["observation_id"]
            );
        }
        let (cancel, _cancelled) = tokio::sync::oneshot::channel();
        let (_stop, stopped) = tokio::sync::oneshot::channel();
        let turn =
            interacting.then(|| handler.start_local_task_execution("task".into(), cancel, stopped));
        if interacting {
            // Age only the activation. Collection must ignore the late event
            // for this consumer and dispatch must generate its timeout.
            let expired = handler.subscription_id("task", "same-head-b");
            event_store::update(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &expired),
                |state| {
                    let row = &mut state["operations"][&expired];
                    row["source"]["enabledAfter"] =
                        json!((chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339());
                    assert!(local_timeout_due(row, now_ms()));
                    Ok(())
                },
            )
            .unwrap();
            handler.set_interaction_status("task", Some("waitingForUserInput"));
            assert!(handler.is_busy_for_message_sequence("task"));
        }
        refresh().await.unwrap();
        assert_eq!(saved()["status"], "pending");
        let db = rusqlite::Connection::open(&database).unwrap();
        if disconnected || interacting {
            db.execute_batch(
                "CREATE TABLE health_writes (task TEXT);
                 CREATE TRIGGER count_health_writes AFTER UPDATE OF metadata ON runtime_work_tasks
                 WHEN NEW.task_id='task' BEGIN INSERT INTO health_writes VALUES (NEW.task_id); END;"
            ).unwrap();
        }
        if interacting {
            let checks = counts.lock().unwrap().0;
            let gate = handler.task_send_gate("connection-events:task");
            for pass in 0..3 {
                // The question can outlive the turn. A repeat heartbeat must
                // not wait behind a concurrent change to the subscription.
                let guard = if pass == 2 {
                    Some(gate.lock().await)
                } else {
                    None
                };
                tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    Box::pin(handler.dispatch_conversation_connection_events(true, false)),
                )
                .await
                .expect("Already captured waits must not queue behind the task gate")
                .unwrap();
                drop(guard);
                let task = handler.store.get_task("task").unwrap();
                let waits = task.runtime_handle["connectionEventSubscriptions"]
                    .as_array()
                    .unwrap();
                assert_eq!(waits.len(), 3);
                for item in waits {
                    assert_eq!(item["status"], "pending");
                    assert_eq!(
                        item["wake_reason"] == "timeout",
                        item["subscription_key"] == "same-head-b"
                    );
                    if item["wake_reason"] != "timeout" {
                        assert!(item["observed_events"].as_u64().is_some_and(|n| n > 0));
                        assert_eq!(
                            item["resource_events"][0]["external"]["conclusion"],
                            "failure"
                        );
                    }
                    assert!(item["operation_id"].is_null());
                }
                assert_eq!(counts.lock().unwrap().0, checks);
                assert!(handler.command_journal.lock().unwrap().is_empty());
                if pass == 0 {
                    assert!(handler.finish_local_task_execution("task", turn.unwrap()));
                    assert!(!handler.is_busy_for_message_sequence("task"));
                }
                assert_eq!(
                    db.query_row("SELECT count(*) FROM health_writes", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
            }
            handler.set_interaction_status("task", None);
        }
        if disconnected {
            *handler.backend_connection.lock().unwrap() = None;
            Box::pin(handler.dispatch_released_ci_waits("task"))
                .await
                .unwrap();
            for _ in 0..2 {
                Box::pin(handler.dispatch_conversation_connection_events(true, false))
                    .await
                    .unwrap();
                let task = handler.store.get_task("task").unwrap();
                let waits = task.runtime_handle["connectionEventSubscriptions"]
                    .as_array()
                    .unwrap();
                assert_eq!(waits.len(), 3);
                assert!(waits
                    .iter()
                    .all(|item| item["status"] == "pending"
                        && item["error_code"] == "cloud_unavailable"));
                assert_eq!(
                    db.query_row("SELECT count(*) FROM health_writes", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                assert!(handler.command_journal.lock().unwrap().is_empty());
            }
        }
        // With access revoked, no intermediate observation should be
        // published. Only the final removal can replace the task metadata.
        db.execute_batch(
            "CREATE TRIGGER reject_partial_projection BEFORE UPDATE OF metadata ON runtime_work_tasks
             WHEN NEW.task_id='task' AND json_array_length(CAST(NEW.metadata AS TEXT),
               '$.runtime_handle.connectionEventSubscriptions') > 0
             BEGIN SELECT RAISE(ABORT, 'revoked sibling projection'); END;"
        ).unwrap();
        connect("hidden");
        let checks = counts.lock().unwrap().0;
        // Replying must release all three wakeups without a maintenance pass.
        Box::pin(handler.dispatch_conversation_connection_events(disconnected, false))
            .await
            .unwrap();
        assert_eq!(counts.lock().unwrap().0, checks + 3);
        assert_eq!(saved()["status"], "cancelled");
        assert_eq!(saved()["error_code"], "permission_denied");
        let task = handler.store.get_task("task").unwrap();
        assert_eq!(
            task.runtime_handle["connectionEventSubscriptions"],
            json!([])
        );
        assert!(!ci::waiting(&task));
        for key in ["watch", "same-head-a", "same-head-b"] {
            let id = handler.subscription_id("task", key);
            event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| {
                    let row = &state["operations"][&id];
                    assert_eq!(row["status"], "cancelled");
                    assert_eq!(row["error_code"], "permission_denied");
                    assert_ne!(row["pending_wakeup"], true);
                    Ok(())
                },
            )
            .unwrap();
        }
        assert!(handler.command_journal.lock().unwrap().is_empty());
        server.abort();
        let _ = server.await;
        return;
    }
    if unlink {
        handler
            .store
            .update_task_without_snapshot("task", |link| {
                link.runtime_handle["changeRequests"] = json!([]);
            })
            .unwrap();
        let before = saved();
        let collected = counts.lock().unwrap().1;
        assert_eq!(refresh().await.unwrap_err().code, "permission_denied");
        assert_eq!(counts.lock().unwrap().1, collected);
        assert_eq!(saved(), before);
        let page = handler
            .call(&context, "list_connection_event_subscriptions", json!({}))
            .await
            .unwrap();
        assert_eq!(page["items"], json!([]));
        let cancelled = handler
            .call(
                &context,
                "cancel_connection_event_subscription",
                json!({"subscription_key":"watch"}),
            )
            .await
            .unwrap();
        assert_eq!(
            cancelled["subscription"],
            json!({"status":"cancelled","subscription_key":"watch"})
        );
        assert_eq!(saved()["status"], "cancelled");
        server.abort();
        let _ = server.await;
        return;
    }
    for (session, checks, collections) in [
        ("hidden", 1, 0),
        // The provider completes between the two permission checks.
        ("revoked-on-fetch", 2, 1),
        ("current", 2, 1),
        ("reassigned", 0, 0),
        ("changed", 1, 0),
    ] {
        connect(session);
        let before = saved();
        let (checked, collected) = *counts.lock().unwrap();
        let result = refresh().await;
        if session == "current" {
            let receipt = result.unwrap();
            assert_eq!(
                receipt["stdout"]["subscription"]["resource_states"][0]["data"]["state"],
                "OPEN"
            );
        } else {
            assert_eq!(result.unwrap_err().code, "permission_denied", "{session}");
            assert_eq!(saved(), before, "{session}");
        }
        assert_eq!(
            *counts.lock().unwrap(),
            (checked + checks, collected + collections),
            "{session}"
        );
        assert!(handler.command_journal.lock().unwrap().is_empty());
    }
    server.abort();
    let _ = server.await;
}

#[test]
fn desktop_cancellation_is_exact_durable_and_does_not_resume_goals_or_models() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        seed(&handler, "task");
        seed(&handler, "other");
        handler.store.update_task("task", |link| {
            link.goal_status = Some("blocked".into());
            link.goal_execution_status = Some("waitingForEvent".into());
        });
        let ipc = crate::local::app_ipc::AppIpcServer::new().with_runtime_work_handler(handler.clone());
        for status in ["preparing", "armed", "pending", "resuming_goal", "error", "needs_attention"] {
            let record = json!({"task_id":"task","device_id":"control-test-device","subscription_key":status,
                "status":status,"source":{"name":"PR"},"waiting_goal":{"objective":"Notify when ready"}});
            let id = handler.subscription_id("task", status);
            handler.save_event_subscription(&id, &record).unwrap();
            let response = ipc.dispatch("device.execute_command", json!({"command_key":"connection_subscription_cancel","args":["task",status]})).await.unwrap();
            assert_eq!(response["stdout"]["subscription"]["status"], "cancelled");
            assert_eq!(response["stdout"]["subscription"]["subscription_key"], status);
            assert!(handler.store.get_task("task").unwrap().runtime_handle["connectionEventSubscriptions"].as_array().unwrap().iter().all(|item| item["subscription_key"] != status));
            assert!(ipc.dispatch("device.execute_command", json!({"command_key":"connection_subscription_cancel","args":["other",status]})).await.is_err());
            assert!(ipc.dispatch("device.execute_command", json!({"command_key":"connection_subscription_cancel","args":["task",status]})).await.is_ok());
        }
        let link = handler.store.get_task("task").unwrap();
        assert_eq!(link.goal_status.as_deref(), Some("blocked"));
        assert_eq!(link.goal_execution_status.as_deref(), Some("waitingForEvent"));
        assert!(handler.command_journal.lock().unwrap().is_empty());
        let restarted = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        event_store::transact(&restarted.event_subscription_path(), |state| {
            for status in ["preparing", "armed", "pending", "resuming_goal", "error", "needs_attention"] {
                let id = restarted.subscription_id("task", status);
                assert_eq!(state["operations"][&id]["status"], "cancelled");
            }
            Ok(())
        }).unwrap();
    });
}

#[test]
fn desktop_cancellation_uses_current_connection_for_cloud_bound_task() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _home = EnvGuard::home(root.path().to_str().unwrap());
            let app = axum::Router::new().route(
                "/api/v1/runtime-tasks/cloud-context",
                axum::routing::get(
                    |uri: axum::http::Uri, headers: axum::http::HeaderMap| async move {
                        assert_eq!(uri.query(), Some("device_id=app-record-83&task_id=task"));
                        match headers[axum::http::header::AUTHORIZATION].to_str().unwrap() {
                            "Bearer denied-session" => {
                                (axum::http::StatusCode::FORBIDDEN, axum::Json(json!({})))
                            }
                            "Bearer current-session" => (
                                axum::http::StatusCode::OK,
                                axum::Json(json!({"task_id":"task"})),
                            ),
                            _ => panic!("Unexpected authorization for cloud task"),
                        }
                    },
                ),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let _backend = EnvGuard::set(
                "WEGENT_BACKEND_URL",
                &format!("http://{address}/stale-environment"),
            );
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false")
                .with_backend_device_route(Arc::new(Mutex::new(Some("app-record-83".into()))));
            let mut link = seed(&handler, "task");
            link.runtime_handle["cloudProjectId"] = json!("project");
            link.runtime_handle["executionRequest"]["backend_url"] =
                json!(format!("http://{address}/stale-backend"));
            handler.store.upsert_task(link);
            let id = handler.subscription_id("task", "watch");
            let record = json!({"task_id":"task","device_id":"control-test-device",
                "subscription_key":"watch","status":"armed","source":{"name":"PR"}});
            handler.save_event_subscription(&id, &record).unwrap();
            let ipc = crate::local::app_ipc::AppIpcServer::new()
                .with_runtime_work_handler(handler.clone());
            let command =
                json!({"command_key":"connection_subscription_cancel","args":["task","watch"]});

            let disconnected = ipc
                .dispatch("device.execute_command", command.clone())
                .await
                .unwrap_err();
            assert_eq!(disconnected.code, "cloud_unavailable");
            let mut connection = ConnectionConfig {
                backend_url: format!("http://{address}"),
                auth_token: "denied-session".into(),
                ..Default::default()
            };
            *handler.backend_connection.lock().unwrap() = Some(connection.clone());
            let denied = ipc
                .dispatch("device.execute_command", command.clone())
                .await
                .unwrap_err();
            assert_eq!(denied.code, "permission_denied");
            event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| {
                    assert_eq!(state["operations"][&id]["status"], "armed");
                    Ok(())
                },
            )
            .unwrap();

            connection.auth_token = "current-session".into();
            *handler.backend_connection.lock().unwrap() = Some(connection);
            let receipt = ipc
                .dispatch("device.execute_command", command)
                .await
                .unwrap();
            assert_eq!(receipt["stdout"]["subscription"]["status"], "cancelled");
            server.abort();
        });
}

#[test]
fn desktop_cancellation_allows_scoped_delegated_task_subscriptions() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            let link = seed(&handler, "task");
            handler.store.update_task("task", |link| {
                link.runtime_handle["executionRequest"]["origin"] =
                    json!({"dispatchRole":"executor"});
            });
            let id = handler.subscription_id("task", "watch");
            handler
                .save_event_subscription(
                    &id,
                    &json!({
                        "subscription_key":"watch","task_id":"task","device_id":"control-test-device",
                        "session":session::binding(&link).unwrap(),
                        "source":{"providerId":"@wegent/dsh-connection-git/github","name":"org/repo"},
                        "status":"armed","continuation":"Check PR"
                    }),
                )
                .unwrap();
            let cancelled = handler
                .cancel_connection_subscription_from_ui(
                    json!({"taskId":"task","subscriptionKey":"watch"}),
                )
                .await
                .unwrap();
            assert_eq!(cancelled["subscription"]["status"], "cancelled");

            let missing = handler
                .cancel_connection_subscription_from_ui(
                    json!({"taskId":"task","subscriptionKey":"missing"}),
                )
                .await
                .unwrap_err();
            assert_eq!(missing.code, "invalid_event_subscription");
            assert!(missing.message.contains("Subscription not found"));
        });
}
