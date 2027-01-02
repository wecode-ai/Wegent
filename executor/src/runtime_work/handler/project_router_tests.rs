use super::super::project_coordination_commands::tests::fixture;
use super::*;

#[tokio::test]
async fn cloud_binding_denials_back_off_without_blocking_local_discovery_or_new_credentials() {
    use axum::{http::HeaderMap, routing::get, Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    let (_directory, handler, store, _, _) = fixture();
    let requests = Arc::new(AtomicUsize::new(0));
    let hits = requests.clone();
    let app = Router::new().route(
        "/api/v1/me/project-coordinator-bindings",
        get(move |headers: HeaderMap| {
            hits.fetch_add(1, Ordering::SeqCst);
            async move {
                if headers["authorization"] == "Bearer refreshed" {
                    Ok(Json(json!({"contexts":[]})))
                } else {
                    Err(axum::http::StatusCode::UNAUTHORIZED)
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "expired".into(),
        ..Default::default()
    });
    let server = tokio::spawn(async { axum::serve(listener, app).await.unwrap() });

    for (index, delay) in [30, 60, 120, 240, 300, 300].into_iter().enumerate() {
        let (denied, concurrent) = tokio::join!(
            handler.project_router_contexts(&store),
            handler.project_router_contexts(&store),
        );
        assert_eq!(denied["errors"], concurrent["errors"]);
        assert_eq!(denied["errors"][0]["code"], "cloud_request_failed");
        assert_eq!(denied["errors"][0]["contextId"], "project:cloud");
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(delay - 5)).await;
        let skipped = handler.clone().project_router_contexts(&store).await;
        assert_eq!(skipped["contexts"].as_array().unwrap().len(), 1);
        assert_eq!(requests.load(Ordering::SeqCst), index + 1);
        if index < 5 {
            tokio::time::advance(Duration::from_secs(5)).await;
        }
        tokio::time::resume();
    }
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .auth_token = "refreshed".into();
    let recovered = handler.project_router_contexts(&store).await;
    assert_eq!(recovered["errors"], json!([]));
    assert_eq!(requests.load(Ordering::SeqCst), 7);
    server.abort();
}

#[tokio::test]
async fn cloud_discovery_uses_the_registered_route_and_rejects_disconnected_targets() {
    use axum::{routing::get, Json, Router};

    let (_directory, mut handler, store, _, _) = fixture();
    let registered = Arc::new(Mutex::new(Some("app-record-7".to_owned())));
    handler = handler.with_backend_device_route(registered.clone());
    let cloud_binding = json!({"enabled":true,"userId":7,"deviceId":"app-record-7","generation":"cloud-generation"});
    let foreign_binding = json!({"enabled":true,"userId":7,"deviceId":handler.device_id,"generation":"other-generation"});
    let contexts = json!({"contexts":[
        {"projectId":"11","groupId":"22","binding":cloud_binding},
        {"projectId":"33","groupId":"44","binding":foreign_binding}
    ]});
    let app = Router::new().route(
        "/api/v1/me/project-coordinator-bindings",
        get(move || async move { Json(contexts) }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let server = tokio::spawn(async { axum::serve(listener, app).await.unwrap() });
    let own = target("cloud", "11", "22", &cloud_binding, "app-record-7");
    let foreign = target("cloud", "33", "44", &foreign_binding, &handler.device_id);

    let found = handler.project_router_contexts(&store).await;
    assert_eq!(found["errors"], json!([]));
    assert_eq!(store.project_router_target(&context_id(&own)).unwrap(), own);
    assert!(store.project_router_target(&context_id(&foreign)).is_err());

    *registered.lock().unwrap() = Some("app-record-8".to_owned());
    assert_eq!(
        handler
            .current_project_router_context(&own)
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    *registered.lock().unwrap() = None;
    assert_eq!(
        handler
            .current_project_router_context(&own)
            .await
            .unwrap_err()
            .code,
        "cloud_unavailable"
    );
    server.abort();
}

#[test]
fn assessment_uses_the_existing_leaders_fixed_model_instead_of_device_default() {
    let default =
        json!({"runtime":"codex","provider":"test","model_id":"default","is_default":true});
    let fixed = json!({"runtime":"codex","provider":"test","model_id":"leader"});
    let agent = json!({"runtime":"codex","execution_policy":{"mode":"project_pool"},
        "model_policy":{"mode":"fixed","model":fixed},"system_prompt":"PRIVATE_PROMPT",
        "plugins":["PRIVATE_PLUGIN"],"mcp_servers":{"private":{}}});
    let result =
        assessment::assessment_model(&agent, &json!({"models":[default,fixed]}), "runner-a")
            .unwrap();
    assert_eq!(result["model_id"], "leader");
    assert!(!result.to_string().contains("PRIVATE"));
}

#[test]
fn assessment_rejects_an_unavailable_leader_model_instead_of_substituting_default() {
    let agent = json!({"runtime":"codex","execution_policy":{"mode":"project_pool"},
        "model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"test","model_id":"removed"}}});
    let result = assessment::assessment_model(
        &agent,
        &json!({"models":[{"runtime":"codex","provider":"test","model_id":"default","is_default":true}]}),
        "runner-a",
    );
    assert!(result.is_err());
}

#[test]
fn assessment_does_not_replace_a_non_codex_leader_with_a_codex_default() {
    let agent = json!({"runtime":"claude_code"});
    let error = assessment::assessment_model(&agent, &json!({}), "runner-a").unwrap_err();
    assert_eq!(error.code, "unsupported_runtime");
}

#[test]
fn assessment_accepts_an_authorized_cloud_model_without_a_local_harness() {
    let fixed = json!({"runtime":"claude_code","provider":"cloud_gateway","model_id":"leader",
        "source":"cloud","cloud_model":{"name":"leader","type":"group","namespace":"project","resource_user_id":7}});
    let agent = json!({"runtime":"claude_code","execution_policy":{"mode":"project_pool"},
        "model_policy":{"mode":"fixed","model":fixed}});

    let model = assessment::assessment_model(&agent, &json!({"runtimes":[]}), "runner-a").unwrap();

    assert_eq!(model, fixed);
}

#[tokio::test]
async fn cloud_project_assessment_dispatches_the_original_issue_without_launching_codex() {
    exercise_cloud_assessment(false).await;
}

#[tokio::test]
async fn cloud_project_assessment_discards_decisions_after_the_binding_is_disabled() {
    exercise_cloud_assessment(true).await;
}

async fn exercise_cloud_assessment(stop_during_inference: bool) {
    use axum::{http::HeaderMap, routing::post, Json, Router};

    let (_directory, mut handler, store, target, source, event) = routing_fixture().await;
    let project = target["projectId"].as_str().unwrap();
    let cloud_ref = json!({
        "name":"leader","type":"group","namespace":"project","resource_user_id":7
    });
    let context = handler
        .current_project_router_context(&target)
        .await
        .unwrap();
    let agent = &context["agent"];
    store.update_chat_agent(
        project,
        agent["id"].as_str().unwrap(),
        serde_json::from_value(json!({
            "version":agent["version"],"runtime":"claude_code","system_prompt":"LEADER_PRIVATE_PROMPT",
            "model_policy":{"mode":"fixed","model":{
                "runtime":"claude_code","provider":"cloud_gateway","model_id":"leader",
                "source":"cloud","cloud_model":cloud_ref
            }}
        })).unwrap(),
    ).unwrap();
    assess(&store, &target, &source, &event);
    let state = store.project_router_state(&target).unwrap();
    let gate = handler.task_send_gate(state["batch"]["taskId"].as_str().unwrap());
    let (requests, mut received) = tokio::sync::mpsc::channel(1);
    let release = Arc::new(tokio::sync::Notify::new());
    let allow_response = release.clone();
    let output = dispatch_output(&event).to_string();
    let router = Router::new().route(
        "/api/model-runtime/responses",
        post(move |headers: HeaderMap, Json(input): Json<Value>| {
            let requests = requests.clone();
            let allow_response = allow_response.clone();
            let output = output.clone();
            async move {
                requests.send((headers, input)).await.unwrap();
                allow_response.notified().await;
                Json(json!({"output_text":output}))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    handler
        .advance_project_router_batch(&store, &target)
        .await
        .unwrap();
    let (headers, request) = tokio::time::timeout(Duration::from_secs(5), received.recv())
        .await
        .expect("waiting for the cloud project assessment request")
        .unwrap();
    assert_eq!(headers["authorization"], "Bearer fixture");
    assert_eq!(request["model_ref"], cloud_ref);
    assert_eq!(request["stream"], false);
    assert_eq!(request["tools"], json!([]));
    assert_eq!(request["metadata"]["source"], "wework-project-assessment");
    let prompt = request["input"].as_str().unwrap();
    assert!(prompt.contains(event["issueId"].as_str().unwrap()));
    assert!(!prompt.contains("LEADER_PRIVATE_PROMPT"));

    if stop_during_inference {
        store
            .set_project_coordination_binding(
                project,
                "group",
                7,
                "runner-a",
                &json!({"enabled":false,"expectedGeneration":target["binding"]["generation"]}),
            )
            .unwrap();
    }
    release.notify_one();
    let assessment_finished = tokio::time::timeout(Duration::from_secs(5), gate.lock())
        .await
        .expect("waiting for the assessment to retain or discard its result");
    drop(assessment_finished);
    let state = store.project_router_state(&target).unwrap();
    if stop_during_inference {
        assert_eq!(state["batch"]["status"], "failed");
        assert!(state["batch"]["decisions"].is_null());
    } else {
        assert_eq!(state["batch"]["status"], "dispatching");
        handler
            .advance_project_router_batch(&store, &target)
            .await
            .unwrap();
        assert!(store.project_router_state(&target).unwrap()["batch"].is_null());
    }
    let connection = rusqlite::Connection::open(store.path()).unwrap();
    let dispatched: Vec<String> = connection
        .prepare("SELECT loop_item_id FROM loop_item_executions")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    if stop_during_inference {
        assert!(dispatched.is_empty());
    } else {
        assert_eq!(dispatched, vec![event["issueId"].as_str().unwrap()]);
    }
    assert!(handler.local_task_links(true).is_empty());
    server.abort();
}

#[tokio::test]
async fn queued_assessment_rechecks_the_existing_leaders_model_configuration_before_start() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    let state = store.project_router_state(&target).unwrap();
    let context = handler
        .current_project_router_context(&target)
        .await
        .unwrap();
    let request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":state["batch"]["taskId"],"ephemeral":true,"enable_tools":false,"user_id":7,
        "projectLeaderVersion":LocalTaskStore::coordination_event_version(&context["agent"]),
        "origin":{"type":"project_assessment","contextId":context_id(&target),"batchId":snapshot["id"],"userId":7,"deviceId":"runner-a"}
    })).unwrap();
    handler
        .validate_project_router_assessment(&request)
        .await
        .unwrap();
    let agent = &context["agent"];
    store.update_chat_agent(target["projectId"].as_str().unwrap(), agent["id"].as_str().unwrap(),
        serde_json::from_value(json!({"version":agent["version"],"model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"test","model_id":"replacement"}}})).unwrap()).unwrap();
    let error = handler
        .validate_project_router_assessment(&request)
        .await
        .unwrap_err();
    assert!(error.contains("configuration changed"));
}

async fn routing_fixture() -> (
    tempfile::TempDir,
    RuntimeWorkRpcHandler,
    LocalTaskStore,
    Value,
    Value,
    Value,
) {
    let (directory, handler, store, payload, _) = fixture();
    let binding = store
        .project_coordination_binding(payload["projectId"].as_str().unwrap(), "group")
        .unwrap();
    let target = target(
        "local",
        payload["projectId"].as_str().unwrap(),
        "group",
        &binding,
        "runner-a",
    );
    store.register_project_router_target(&target).unwrap();
    let (source, events) = handler
        .project_router_source_events(&store, &target)
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    (directory, handler, store, target, source, events[0].clone())
}

fn assess(store: &LocalTaskStore, target: &Value, source: &Value, event: &Value) -> Value {
    store.project_router_wake(target).unwrap();
    let snapshot = store
        .project_router_snapshot(target, source, std::slice::from_ref(event))
        .unwrap();
    let plan = json!({"snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Only classify shared project inputs.","nextWakeAt":null});
    store.commit_project_router_plan(target, &plan).unwrap();
    snapshot
}

fn dispatch_output(event: &Value) -> Value {
    json!({"decisions":[{"kind":"dispatch_issue","eventIds":[event["id"]],"issueId":event["issueId"],"reason":"Shared work requires the existing group","at":null}]})
}

#[test]
fn project_assessment_payload_selects_an_isolated_workspace_inside_execution_request() {
    let request: ExecutionRequest = serde_json::from_value(
        json!({"task_id":"assessment","ephemeral":true,"enable_tools":false}),
    )
    .unwrap();
    let payload = assessment::assessment_payload(
        request,
        &json!({"userId":7}),
        &json!({"id":"batch","taskId":"assessment"}),
        "runner-a",
        "command",
    );
    let request = execution_request(&payload).unwrap();
    assert!(is_standalone_chat_workspace(&request));
    assert!(request.ephemeral);
    assert_eq!(request.extra["enable_tools"], false);
    assert_eq!(request.extra["user_id"], 7);
    assert_eq!(request.extra["origin"]["batchId"], "batch");
}

#[tokio::test]
async fn router_native_assessment_requires_exact_actor_batch_and_read_only_request() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    let state = store.project_router_state(&target).unwrap();
    let context = handler
        .current_project_router_context(&target)
        .await
        .unwrap();
    let request: ExecutionRequest = serde_json::from_value(json!({
        "projectLeaderVersion":LocalTaskStore::coordination_event_version(&context["agent"]),
        "task_id":state["batch"]["taskId"],"ephemeral":true,"enable_tools":false,"user_id":7,
        "origin":{"type":"project_assessment","contextId":context_id(&target),"batchId":snapshot["id"],"userId":7,"deviceId":"runner-a"}
    })).unwrap();
    handler
        .validate_project_router_assessment(&request)
        .await
        .unwrap();
    for (key, value) in [("user_id", json!(99)), ("enable_tools", json!(true))] {
        let mut forged = request.clone();
        forged.extra.insert(key.into(), value);
        assert!(handler
            .validate_project_router_assessment(&forged)
            .await
            .is_err());
        handler.record_project_router_assessment(
            &forged,
            Ok(&ExecutionOutcome::Completed {
                content: dispatch_output(&event).to_string(),
            }),
        );
        assert!(store.project_router_state(&target).unwrap()["batch"]["decisions"].is_null());
    }
    handler.record_project_router_assessment(
        &request,
        Ok(&ExecutionOutcome::Completed {
            content: dispatch_output(&event).to_string(),
        }),
    );
    assert_eq!(
        store.project_router_state(&target).unwrap()["batch"]["status"],
        "dispatching"
    );
    handler
        .advance_project_router_batch(&store, &target)
        .await
        .unwrap();
    assert!(store.project_router_state(&target).unwrap()["batch"].is_null());
}

#[tokio::test]
async fn router_assessment_cannot_start_after_binding_is_stopped() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    let state = store.project_router_state(&target).unwrap();
    let request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":state["batch"]["taskId"],"ephemeral":true,"enable_tools":false,"user_id":7,
        "origin":{"type":"project_assessment","contextId":context_id(&target),"batchId":snapshot["id"],"userId":7,"deviceId":"runner-a"}
    })).unwrap();
    store
        .set_project_coordination_binding(
            target["projectId"].as_str().unwrap(),
            "group",
            7,
            "runner-a",
            &json!({"enabled":false,"expectedGeneration":target["binding"]["generation"]}),
        )
        .unwrap();
    assert!(handler
        .validate_project_router_assessment(&request)
        .await
        .unwrap_err()
        .contains("stopped"));
    assert!(handler.project_router_contexts(&store).await["contexts"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(handler
        .advance_project_router_batch(&store, &target)
        .await
        .is_err());
    assert_eq!(
        store.project_router_state(&target).unwrap()["batch"]["status"],
        "failed"
    );
    assert!(!project_processing_due(
        &store.project_router_state(&target).unwrap()
    ));
}

#[tokio::test]
async fn router_archived_issue_does_not_block_new_shared_work() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    store
        .finish_project_router_assessment(
            &target,
            snapshot["id"].as_str().unwrap(),
            &dispatch_output(&event),
        )
        .unwrap();
    let project = target["projectId"].as_str().unwrap();
    let issue = event["issueId"].as_str().unwrap();
    store
        .update_task(
            project,
            issue,
            serde_json::from_value(
                json!({"version":event["issue"]["version"],"status":"completed"}),
            )
            .unwrap(),
        )
        .unwrap();
    store.archive_task(project, issue).unwrap();
    let new_issue = store
        .create_task(
            project,
            serde_json::from_value(json!({"title":"New shared work"})).unwrap(),
        )
        .unwrap();
    handler
        .advance_project_router_batch(&store, &target)
        .await
        .unwrap();
    assert!(store.project_router_state(&target).unwrap()["batch"].is_null());
    let (source, events) = handler
        .project_router_source_events(&store, &target)
        .await
        .unwrap();
    let snapshot = store
        .project_router_snapshot(&target, &source, &events)
        .unwrap();
    assert_eq!(snapshot["events"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["events"][0]["issueId"], new_issue.id);
}

#[tokio::test]
async fn router_retains_decisions_and_recovers_actual_queue_receipts_without_duplicate_work() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    store
        .finish_project_router_assessment(
            &target,
            snapshot["id"].as_str().unwrap(),
            &dispatch_output(&event),
        )
        .unwrap();
    let state = store.project_router_state(&target).unwrap();
    let effect = &state["batch"]["effects"][0];
    // Simulate a successful admission followed by a crash before saving its receipt.
    let request = json!({"userId":7,"projectStore":"local","projectId":target["projectId"],"groupId":"group","commandId":effect["commandId"],"input":effect["input"]});
    let receipt = handler
        .project_coordination_command(
            "runtime.project_coordinator.command.dispatch",
            request.clone(),
        )
        .await
        .unwrap();
    assert_eq!(receipt["accepted"], true);
    // The same owner enables planning while the old reactive command is in flight.
    let gate = handler.task_send_gate_for_canonical_id(&context_id(&target));
    let dispatch = gate.lock().await;
    let binding = store
        .set_project_coordination_binding(
            target["projectId"].as_str().unwrap(),
            "group",
            7,
            "runner-a",
            &json!({"enabled":true,"expectedGeneration":target["binding"]["generation"],
            "initiative":{"mode":"autonomous","includeExistingIssues":true,
                "reviewIntervalMinutes":60,"allowCreateIssue":false,"maxConcurrentWork":1}}),
        )
        .unwrap();
    let contexts = handler.project_router_contexts(&store).await;
    let current = &contexts["contexts"][0];
    assert_eq!(current["revision"], binding["generation"]);
    let payload = json!({"contextId":current["id"],"revision":current["revision"]});
    let next = handler.project_router_rpc(&store, "runtime.coordination.snapshot", &payload);
    tokio::pin!(next);
    tokio::select! {
        biased;
        result = &mut next => panic!("snapshot raced ahead of receipt: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    handler
        .advance_project_router_batch(&store, &target)
        .await
        .unwrap();
    drop(dispatch);
    assert_eq!(next.await.unwrap()["available"], 0);
    assert!(store.project_router_state(&target).unwrap()["batch"].is_null());
    assert_eq!(
        handler
            .project_coordination_command("runtime.project_coordinator.command.get", request)
            .await
            .unwrap(),
        receipt
    );
    let connection = rusqlite::Connection::open(store.path()).unwrap();
    let count: i64 = connection
        .query_row("SELECT COUNT(*) FROM loop_item_executions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 1);
    assert!(handler.local_task_links(true).is_empty());
}

#[tokio::test]
async fn router_does_not_admit_stale_issue_and_refreshes_retained_inputs() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    store
        .finish_project_router_assessment(
            &target,
            snapshot["id"].as_str().unwrap(),
            &dispatch_output(&event),
        )
        .unwrap();
    let id = event["issueId"].as_str().unwrap();
    store
        .update_task(
            target["projectId"].as_str().unwrap(),
            id,
            serde_json::from_value(
                json!({"version":event["issue"]["version"],"title":"Changed before admission"}),
            )
            .unwrap(),
        )
        .unwrap();
    handler
        .advance_project_router_batch(&store, &target)
        .await
        .unwrap();
    let state = store.project_router_state(&target).unwrap();
    assert!(state["batch"].is_null());
    assert_eq!(state["lastBatch"]["effects"][0]["status"], "stale");
    assert_eq!(state["force"], true);
    let (source, events) = handler
        .project_router_source_events(&store, &target)
        .await
        .unwrap();
    let fresh = store
        .project_router_snapshot(&target, &source, &events)
        .unwrap();
    assert!(fresh["events"]
        .as_array()
        .unwrap()
        .iter()
        .all(|event| event["issue"]["title"] == "Changed before admission"));
    let count: i64 = rusqlite::Connection::open(store.path())
        .unwrap()
        .query_row("SELECT COUNT(*) FROM loop_item_executions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn router_enforces_source_window_and_deferral_even_when_plugin_plan_is_forged() {
    let (_directory, _handler, store, target, source, event) = routing_fixture().await;
    let snapshot = store
        .project_router_snapshot(&target, &source, std::slice::from_ref(&event))
        .unwrap();
    let plan = json!({"snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Classify shared inputs","force":true});
    assert!(store
        .commit_project_router_plan(&target, &plan)
        .unwrap_err()
        .to_string()
        .contains("not due"));
    let snapshot = assess(&store, &target, &source, &event);
    let at = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    store.finish_project_router_assessment(&target, snapshot["id"].as_str().unwrap(), &json!({"decisions":[{"kind":"defer","eventIds":[event["id"]],"reason":"Wait for published input","at":at}]})).unwrap();
    store.settle_project_router_batch(&target).unwrap();
    store.project_router_wake(&target).unwrap();
    let snapshot = store
        .project_router_snapshot(&target, &source, std::slice::from_ref(&event))
        .unwrap();
    assert!(store.commit_project_router_plan(&target, &json!({"snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Classify"})).is_err());
}

#[tokio::test]
async fn router_rejects_incomplete_model_output_atomically() {
    let (_directory, _handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    let before = store.project_router_state(&target).unwrap();
    assert!(store
        .finish_project_router_assessment(
            &target,
            snapshot["id"].as_str().unwrap(),
            &json!({"decisions":[]})
        )
        .is_err());
    assert_eq!(store.project_router_state(&target).unwrap(), before);
}

#[tokio::test]
async fn router_generation_journals_survive_late_registration_and_callbacks() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    let mut replacement = target.clone();
    replacement["binding"]["generation"] = json!("replacement-generation");
    store.register_project_router_target(&replacement).unwrap();
    assess(&store, &replacement, &source, &event);
    let before = store.project_router_state(&replacement).unwrap();
    assert_eq!(before["batch"]["status"], "pending");
    store.register_project_router_target(&target).unwrap();
    assert_ne!(context_id(&target), context_id(&replacement));
    // Late completion belongs to its old generation's private journal. It may
    // persist there, but must never reset the replacement generation's batch.
    store
        .finish_project_router_assessment(
            &target,
            snapshot["id"].as_str().unwrap(),
            &dispatch_output(&event),
        )
        .unwrap();
    assert!(handler
        .current_project_router_source(&replacement)
        .await
        .is_err());
    assert_eq!(store.project_router_state(&replacement).unwrap(), before);
}

#[tokio::test]
async fn project_processing_status_checks_current_owner_and_filters_inaccessible_questions() {
    let (_directory, handler, store, target, source, event) = routing_fixture().await;
    let snapshot = assess(&store, &target, &source, &event);
    store.finish_project_router_assessment(&target,snapshot["id"].as_str().unwrap(),&json!({"decisions":[{"kind":"ask","eventIds":[event["id"]],"reason":"What is the acceptance criterion?","at":null}]})).unwrap();
    store.settle_project_router_batch(&target).unwrap();
    let payload = json!({"userId":7,"projectStore":"local","projectId":target["projectId"],"groupId":"group"});
    let status = handler
        .dispatch_method(
            "runtime.project_coordinator.processing.get",
            payload.clone(),
        )
        .await
        .unwrap();
    assert_eq!(status["questions"].as_object().unwrap().len(), 1);
    let mut other = payload.clone();
    other["userId"] = json!(8);
    assert_eq!(
        handler
            .dispatch_method("runtime.project_coordinator.processing.check", other)
            .await
            .unwrap_err()
            .code,
        "stale_context"
    );
    let project = target["projectId"].as_str().unwrap();
    let issue = event["issueId"].as_str().unwrap();
    store
        .update_task(
            project,
            issue,
            serde_json::from_value(
                json!({"version":event["issue"]["version"],"status":"completed"}),
            )
            .unwrap(),
        )
        .unwrap();
    store.archive_task(project, issue).unwrap();
    let status = handler
        .dispatch_method("runtime.project_coordinator.processing.check", payload)
        .await
        .unwrap();
    assert!(status["questions"].as_object().unwrap().is_empty());
    assert_eq!(store.project_router_state(&target).unwrap()["force"], true);
    let (source, events) = handler
        .project_router_source_events(&store, &target)
        .await
        .unwrap();
    assert_eq!(
        store
            .project_router_snapshot(&target, &source, &events)
            .unwrap()["skip"],
        true
    );
    assert!(!project_processing_due(
        &store.project_router_state(&target).unwrap()
    ));
}

#[test]
fn project_shared_payload_excludes_private_runtime_and_agent_configuration() {
    let original = json!({"id":"issue","title":"Shared","description":"Published","version":2,"metadata":{"private_chat":"PRIVATE_CANARY"},"runtime_handle":{"token":"PRIVATE_CANARY"},"model_policy":"PRIVATE_CANARY","prompt":"PRIVATE_CANARY"});
    assert!(!shared_issue(&original)
        .to_string()
        .contains("PRIVATE_CANARY"));
    assert!(!shared_participant(&original)
        .to_string()
        .contains("PRIVATE_CANARY"));
    assert!(!shared_comment(&original)
        .to_string()
        .contains("PRIVATE_CANARY"));
}

#[test]
fn project_processing_polls_sources_at_window_or_due_time_but_advances_pending_batches() {
    let now = chrono::Utc::now();
    assert!(!project_processing_due(
        &json!({"lastCheckAt":now.to_rfc3339()})
    ));
    assert!(project_processing_due(
        &json!({"lastCheckAt":now.to_rfc3339(),"nextWakeAt":(now-chrono::Duration::seconds(1)).to_rfc3339()})
    ));
    assert!(project_processing_due(
        &json!({"batch":{"status":"dispatching"}})
    ));
    assert!(!project_processing_due(
        &json!({"batch":{"status":"failed"}})
    ));
}

#[tokio::test]
async fn local_router_feed_admits_same_timestamp_edits_and_recovers_cursor_and_receipt() {
    let (_directory, handler, store, payload, _) = fixture();
    let project = payload["projectId"].as_str().unwrap();
    let issue = payload["input"]["issueId"].as_str().unwrap();
    let binding = store
        .project_coordination_binding(project, "group")
        .unwrap();
    let target = target("local", project, "group", &binding, "runner-a");
    store.register_project_router_target(&target).unwrap();
    let context = json!({"contextId":context_id(&target),"revision":binding["generation"]});

    let get_snapshot =
        || handler.project_router_rpc(&store, "runtime.coordination.snapshot", &context);
    store.project_router_wake(&target).unwrap();
    let first = get_snapshot().await.unwrap();
    assert_eq!(first["events"].as_array().unwrap().len(), 1);
    let old_time = store.get_task(project, issue).unwrap().updated_at;
    let sql = rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap();
    sql.execute(
        "UPDATE loop_items SET title='Edited in same timestamp', version=version+1 WHERE id=?1",
        [issue],
    )
    .unwrap();
    assert_eq!(store.get_task(project, issue).unwrap().updated_at, old_time);
    assert!(store
        .validate_project_router_feed_events(
            &target,
            &first["events"],
            local_issue_view,
            local_comment_view,
        )
        .is_err());

    let reopened = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    reopened.project_router_wake(&target).unwrap();
    let current = handler
        .project_router_rpc(&reopened, "runtime.coordination.snapshot", &context)
        .await
        .unwrap();
    assert_eq!(current["events"].as_array().unwrap().len(), 1);
    assert_eq!(
        current["events"][0]["issue"]["title"],
        "Edited in same timestamp"
    );
    assert_ne!(current["events"][0]["id"], first["events"][0]["id"]);
    let plan = json!({"snapshotId":current["id"],"actions":[{"kind":"assess","eventIds":[current["events"][0]["id"]]}],"assessmentInstructions":"Classify project inputs.","nextWakeAt":null});
    let accepted = reopened.commit_project_router_plan(&target, &plan).unwrap();
    let reopened = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    assert_eq!(
        reopened.commit_project_router_plan(&target, &plan).unwrap(),
        accepted
    );
    let conflicting = json!({"snapshotId":current["id"],"actions":[],"nextWakeAt":"different"});
    assert!(reopened
        .commit_project_router_plan(&target, &conflicting)
        .is_err());
    assert_eq!(
        reopened.project_router_state(&target).unwrap()["events"],
        json!([])
    );
    reopened.finish_project_router_assessment(
        &target,
        current["id"].as_str().unwrap(),
        &json!({"decisions":[{"kind":"ignore","eventIds":[current["events"][0]["id"]],"reason":"Resolved"}]}),
    ).unwrap();
    reopened.settle_project_router_batch(&target).unwrap();
    reopened.project_router_wake(&target).unwrap();
    assert_eq!(
        handler
            .project_router_rpc(&reopened, "runtime.coordination.snapshot", &context,)
            .await
            .unwrap()["skip"],
        true
    );
    reopened
        .set_project_coordination_binding(
            project,
            "group",
            7,
            "runner-a",
            &json!({"enabled":false,"expectedGeneration":binding["generation"]}),
        )
        .unwrap();
    assert!(reopened
        .project_router_feed_snapshot(
            &target,
            &Value::Null,
            &Value::Null,
            local_issue_view,
            local_comment_view,
            local_source_event,
        )
        .is_err());
}

#[tokio::test]
async fn active_legacy_local_router_preserves_receipts_and_admits_changes_across_backfill() {
    let (_directory, handler, store, payload, _) = fixture();
    let project = payload["projectId"].as_str().unwrap();
    let old_issue = payload["input"]["issueId"].as_str().unwrap();
    let sql = rusqlite::Connection::open(store.path()).unwrap();
    sql.execute(
        "UPDATE loop_items SET metadata=json_set(
            json_remove(metadata,'$.projectCoordination.group.sourceStartSeq'),
            '$.projectCoordination.group.sourceCutoff','2020-01-01T00:00:00.123456Z') WHERE id=?1",
        [project],
    )
    .unwrap();
    let binding = store
        .project_coordination_binding(project, "group")
        .unwrap();
    let target = target("local", project, "group", &binding, "runner-a");
    store.register_project_router_target(&target).unwrap();
    let retained = store
        .create_task(
            project,
            serde_json::from_value(json!({"title":"Legacy pending input"})).unwrap(),
        )
        .unwrap()
        .id;
    let (source, events) = handler
        .project_router_source_events(&store, &target)
        .await
        .unwrap();
    assert_eq!(events.len(), 2);
    let pending = events
        .iter()
        .find(|event| event["issueId"] == old_issue)
        .unwrap();
    let same_number = pending["issue"]["version"].as_i64().unwrap();
    assert_ne!(
        local_source_event(Some(same_number), &pending["issue"], None)
            .unwrap()
            .unwrap()["id"],
        pending["id"]
    );
    let retained_event = events
        .iter()
        .find(|event| event["issueId"] == retained)
        .unwrap();
    store.project_router_wake(&target).unwrap();
    let saved = store
        .project_router_snapshot(&target, &source, &events)
        .unwrap();
    let receipt = json!({"snapshotId":saved["id"],"actions":[{"kind":"assess","eventIds":[pending["id"]]}],"assessmentInstructions":"Only classify shared project inputs.","nextWakeAt":null});
    let accepted = store.commit_project_router_plan(&target, &receipt).unwrap();
    let snapshot = |store: &LocalTaskStore| {
        store.project_router_feed_snapshot(
            &target,
            &source["project"],
            &source["group"],
            local_issue_view,
            local_comment_view,
            local_source_event,
        )
    };
    let new_issue = |title: &str| {
        store
            .create_task(
                project,
                serde_json::from_value(json!({"title":title})).unwrap(),
            )
            .unwrap()
            .id
    };
    let boundary = new_issue("at cutoff");
    let before = new_issue("before cutoff");
    for (id, timestamp) in [
        (boundary.as_str(), "2020-01-01T00:00:00.123456Z"),
        (before.as_str(), "2020-01-01T00:00:00.123455Z"),
    ] {
        sql.execute(
            "UPDATE loop_items SET updated_at=?1 WHERE id=?2",
            [timestamp, id],
        )
        .unwrap();
        sql.execute(
            "DELETE FROM project_coordination_changes WHERE project_id=?1 AND kind='issue' AND entity_id=?2",
            [project, id],
        ).unwrap();
    }
    let already_captured = new_issue("committed after schema installation");
    let discussion = store
        .create_comment(
            &serde_json::from_value(json!({
                "project_id":project,"task_id":boundary,"sender_type":"user","sender_id":"7",
                "sender_name":"Owner","content":"Historical comment","metadata":{}
            }))
            .unwrap(),
        )
        .unwrap();
    sql.execute("DELETE FROM project_coordination_changes WHERE project_id=?1 AND kind='comment' AND entity_id=?2", [project, &discussion.message_id]).unwrap();
    assert_eq!(snapshot(&store).unwrap()["skip"], true);
    assert!(store.project_router_state(&target).unwrap()["sourceCursor"].is_null());
    store.finish_project_router_assessment(&target,saved["id"].as_str().unwrap(),&json!({"decisions":[{"kind":"ignore","eventIds":[pending["id"]],"reason":"Resolved"}]})).unwrap();
    store.settle_project_router_batch(&target).unwrap();
    store.project_router_wake(&target).unwrap();
    let context = json!({"contextId":context_id(&target),"revision":binding["generation"]});
    let first_page = handler
        .project_router_rpc(&store, "runtime.coordination.snapshot", &context)
        .await
        .unwrap();
    assert!(first_page["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| event["issueId"] == already_captured));
    let migrating = store.project_router_state(&target).unwrap();
    assert!(migrating["sourceCursor"].is_i64());
    assert_eq!(migrating["sourceMore"], true);
    assert_eq!(migrating["lastBatch"]["id"], saved["id"]);
    let during = new_issue("committed during backfill");
    let reopened = LocalTaskStore::open(store.path()).unwrap();
    let now = handler
        .project_router_rpc(&reopened, "runtime.coordination.snapshot", &context)
        .await
        .unwrap();
    let issue_ids: std::collections::BTreeSet<_> = now["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["issueId"].as_str().unwrap())
        .collect();
    assert_eq!(
        issue_ids,
        [
            boundary.as_str(),
            already_captured.as_str(),
            during.as_str(),
            retained.as_str(),
        ]
        .into_iter()
        .collect()
    );
    assert!(!issue_ids.contains(old_issue));
    assert_eq!(
        now["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["comment"]["id"] == discussion.message_id)
            .count(),
        1
    );
    assert_eq!(
        now["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["issueId"] == retained)
            .map(|event| &event["id"])
            .collect::<Vec<_>>(),
        vec![&retained_event["id"]]
    );
    assert_eq!(
        reopened
            .commit_project_router_plan(&target, &receipt)
            .unwrap(),
        accepted
    );
    assert_eq!(
        reopened
            .project_coordination_binding(project, "group")
            .unwrap(),
        binding
    );
}

#[path = "project_router_planning_tests.rs"]
mod planning;
