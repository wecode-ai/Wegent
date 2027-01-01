// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::tests::isolated_runtime_work_handler_for_device;
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::{extract::State, http::StatusCode, routing::post, Json, Router};

#[path = "collaboration_recovery_tests.rs"]
mod recovery_tests;

#[test]
fn native_member_does_not_complete_before_its_first_turn_starts() {
    use crate::runtime_work::lifecycle::begin_native_request;

    let mut link = RuntimeTaskLink::new_pending(
        "member-task".to_owned(),
        "/tmp/project".to_owned(),
        "Member".to_owned(),
    );
    begin_native_request(&mut link);

    assert_eq!(link.turn_status.as_deref(), Some("completed"));
    assert!(link.running);
    assert_eq!(collaboration_member_status(&link), "running");
}

#[test]
fn native_member_waits_for_the_execution_after_a_completed_turn() {
    use crate::runtime_work::lifecycle::{
        begin_native_request, native_execution_state, project_native_execution,
        settle_native_execution, NativeExecutionPhase,
    };

    let mut link = RuntimeTaskLink::new_pending(
        "member-task".to_owned(),
        "/tmp/project".to_owned(),
        "Member".to_owned(),
    );
    begin_native_request(&mut link);
    settle_native_execution(&mut link, "succeeded");
    assert_eq!(collaboration_member_status(&link), "completed");

    let mut state = native_execution_state(&link).unwrap();
    state.phase = NativeExecutionPhase::Continuing;
    project_native_execution(&mut link, &state);

    assert_eq!(link.turn_status.as_deref(), Some("completed"));
    assert!(link.completed_at.is_none());
    assert_eq!(collaboration_member_status(&link), "running");
}

async fn assignment_report_backend() -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    assignment_report_backend_with_status(StatusCode::SERVICE_UNAVAILABLE).await
}

async fn assignment_report_backend_with_status(
    first_status: StatusCode,
) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let reports = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/api/v1/cloud-projects/7/executions/assignment-status",
            post(
                move |State(reports): State<Arc<AtomicUsize>>, Json(payload): Json<Value>| async move {
                    if payload["role"] == "manager" {
                        return StatusCode::OK;
                    }
                    if reports.fetch_add(1, Ordering::SeqCst) == 0 {
                        first_status
                    } else {
                        StatusCode::OK
                    }
                },
            ),
        )
        .with_state(reports.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (format!("http://{address}"), reports, server)
}

#[tokio::test]
async fn recovered_manager_publishes_its_issue_session_before_clearing_the_round() {
    let root = tempfile::tempdir().unwrap();
    let received = Arc::new(Mutex::new(Vec::<Value>::new()));
    let app = Router::new().route(
        "/api/v1/cloud-projects/7/executions/assignment-status",
        post({
            let received = received.clone();
            move |Json(payload): Json<Value>| {
                let received = received.clone();
                async move {
                    received.lock().unwrap().push(payload);
                    StatusCode::OK
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let handler = round_handler(root.path(), &format!("http://{address}"));
    let mut command = command();
    command.human_assignment_ids.clear();
    handler.store.upsert_task(source_link());
    store_completed_member(&handler, &command);
    store_started_manager(&handler, &command);
    handler.persist_cloud_collaboration_round(&command).unwrap();

    handler
        .monitor_cloud_collaboration_round(command.clone())
        .await;

    let reports = received.lock().unwrap();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[0]["status"], "completed");
    assert_eq!(
        reports[1],
        json!({
            "role":"manager", "loop_item_id":"issue-1", "dispatch_id":"dispatch-1",
            "round_id":"round-1", "runtime_device_id":"device-1",
            "runtime_task_id":"manager-task-1-manager-after-round-1"
        })
    );
    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_none());
    server.abort();
}

#[tokio::test]
async fn rejected_manager_publication_keeps_the_round_without_starting_a_hidden_run() {
    use axum::{body::Body, response::IntoResponse};

    let root = tempfile::tempdir().unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/api/v1/cloud-projects/7/executions/assignment-status",
            post(
                |State(requests): State<Arc<AtomicUsize>>, Json(payload): Json<Value>| async move {
                    assert_eq!(payload["refresh_runtime_profiles"], true);
                    if requests.fetch_add(1, Ordering::SeqCst) == 0 {
                        let stream = futures_util::stream::iter([
                            Ok(axum::body::Bytes::from_static(b"{")),
                            Err(std::io::Error::new(
                                std::io::ErrorKind::ConnectionReset,
                                "interrupted response",
                            )),
                        ]);
                        return (StatusCode::OK, Body::from_stream(stream)).into_response();
                    }
                    StatusCode::FORBIDDEN.into_response()
                },
            ),
        )
        .with_state(requests.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let handler = round_handler(root.path(), &format!("http://{address}"));
    let command = command();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();

    let error = handler
        .launch_fresh_cloud_manager(&command, vec![])
        .await
        .unwrap_err();

    assert!(error.contains("403"));
    assert_eq!(requests.load(Ordering::SeqCst), 2);
    assert!(handler
        .local_task_link(&fresh_cloud_manager_task_id(&command))
        .is_none());
    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_some());
    server.abort();
}

fn round_handler(root: &std::path::Path, backend_url: &str) -> RuntimeWorkRpcHandler {
    let handler = isolated_runtime_work_handler_for_device(root, "device-1");
    handler.with_backend_connection(Arc::new(Mutex::new(Some(round_connection(backend_url)))))
}

fn round_connection(backend_url: &str) -> ConnectionConfig {
    ConnectionConfig {
        backend_url: backend_url.to_owned(),
        auth_token: "test-session".to_owned(),
        ..ConnectionConfig::default()
    }
}

fn store_completed_member(
    handler: &RuntimeWorkRpcHandler,
    command: &CloudCollaborationRoundCommand,
) {
    let member_id =
        collaboration_member_task_id("dispatch-task-1", command, &command.assignments[0]).unwrap();
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: member_id,
        runtime: "claude_code".to_owned(),
        status: "completed".to_owned(),
        turn_status: Some("completed".to_owned()),
        ..RuntimeTaskLink::default()
    });
}

fn store_started_manager(
    handler: &RuntimeWorkRpcHandler,
    command: &CloudCollaborationRoundCommand,
) {
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: fresh_cloud_manager_task_id(command),
        thread_id: Some("accepted-manager-thread".to_owned()),
        ..RuntimeTaskLink::default()
    });
}

#[tokio::test]
async fn terminal_report_failure_keeps_round_until_backend_acknowledges_it() {
    let root = tempfile::tempdir().unwrap();
    let (backend_url, reports, server) = assignment_report_backend().await;
    let handler = round_handler(root.path(), &backend_url);
    let mut command = command();
    command.human_assignment_ids.clear();
    handler.store.upsert_task(source_link());
    store_completed_member(&handler, &command);
    handler.persist_cloud_collaboration_round(&command).unwrap();
    store_started_manager(&handler, &command);

    let mut monitor = tokio::spawn({
        let handler = handler.clone();
        let command = command.clone();
        async move { handler.monitor_cloud_collaboration_round(command).await }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while reports.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut monitor)
            .await
            .is_err()
    );
    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_some());

    tokio::time::timeout(Duration::from_secs(5), monitor)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(reports.load(Ordering::SeqCst), 2);
    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_none());
    server.abort();
}

#[tokio::test]
async fn persisted_round_retries_unacknowledged_terminal_report_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let (backend_url, reports, server) = assignment_report_backend().await;
    let handler = round_handler(root.path(), &backend_url);
    let mut command = command();
    command.human_assignment_ids.clear();
    handler.store.upsert_task(source_link());
    store_completed_member(&handler, &command);
    handler.persist_cloud_collaboration_round(&command).unwrap();
    let member_id =
        collaboration_member_task_id("dispatch-task-1", &command, &command.assignments[0]).unwrap();
    assert!(handler
        .report_cloud_collaboration_assignment(
            &command,
            &command.assignments[0],
            &member_id,
            "completed",
            "done",
            "",
        )
        .await
        .is_err());
    assert_eq!(reports.load(Ordering::SeqCst), 1);

    let route = Arc::new(Mutex::new(None));
    let restarted = isolated_runtime_work_handler_for_device(root.path(), "installation-id")
        .with_backend_device_route(route.clone());
    *restarted.backend_connection.lock().unwrap() = Some(round_connection(&backend_url));
    store_started_manager(&restarted, &command);
    restarted.resume_cloud_collaboration_rounds();
    assert!(restarted.ensure_current_round(&command).is_ok());
    *route.lock().unwrap() = Some("device-1".into());
    restarted.backend_device_registered();
    restarted.backend_device_registered();
    tokio::time::timeout(Duration::from_secs(5), async {
        while restarted
            .store
            .is_pending_collaboration_round(
                &command.manager_runtime_task_id,
                &command.dispatch_id,
                &command.round_id,
            )
            .unwrap()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(reports.load(Ordering::SeqCst), 2);
    assert!(restarted
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_none());
    server.abort();
}

#[tokio::test]
async fn unstarted_member_terminal_failure_is_retried_until_acknowledged() {
    let root = tempfile::tempdir().unwrap();
    let (backend_url, reports, server) = assignment_report_backend().await;
    let handler = round_handler(root.path(), &backend_url);
    let mut command = command();
    command.human_assignment_ids.clear();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();
    let failure = json!({
        "assignee_type": "agent",
        "assignment_id": "member-1",
        "runtime_task_id": "unstarted-member",
        "status": "failed",
        "error": "Member launch failed",
    });

    let outcomes = tokio::time::timeout(
        Duration::from_secs(5),
        handler.wait_for_cloud_collaboration_round(&command, &[failure]),
    )
    .await
    .unwrap()
    .unwrap();

    assert_eq!(reports.load(Ordering::SeqCst), 2);
    assert_eq!(outcomes[0]["status"], "failed");
    server.abort();
}

#[tokio::test]
async fn rejected_terminal_report_stops_without_finishing_or_restarting_the_round() {
    let root = tempfile::tempdir().unwrap();
    let (backend_url, reports, server) =
        assignment_report_backend_with_status(StatusCode::NOT_FOUND).await;
    // Drive the monitor directly without scheduling unrelated backend work on
    // the same current-thread runtime. The restart below uses full recovery.
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device-1");
    *handler.backend_connection.lock().unwrap() = Some(round_connection(&backend_url));
    let mut command = command();
    command.human_assignment_ids.clear();
    handler.store.upsert_task(source_link());
    store_completed_member(&handler, &command);
    handler.persist_cloud_collaboration_round(&command).unwrap();

    tokio::time::timeout(
        Duration::from_secs(1),
        handler.monitor_cloud_collaboration_round(command.clone()),
    )
    .await
    .unwrap();

    let failed = handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap();
    assert!(
        failed.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY]["report_error"]
            .as_str()
            .unwrap()
            .contains("404")
    );
    assert!(handler
        .local_task_link(&fresh_cloud_manager_task_id(&command))
        .is_none());
    assert_eq!(reports.load(Ordering::SeqCst), 1);

    let restarted = round_handler(root.path(), &backend_url);
    restarted.resume_cloud_collaboration_rounds();
    sleep(CLOUD_COLLABORATION_POLL_INTERVAL + Duration::from_millis(50)).await;
    assert_eq!(reports.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn terminal_report_classifies_http_rejections_and_recoverable_failures() {
    for (status, retryable) in [
        (StatusCode::UNAUTHORIZED, false),
        (StatusCode::FORBIDDEN, false),
        (StatusCode::NOT_FOUND, false),
        (StatusCode::UNPROCESSABLE_ENTITY, false),
        (StatusCode::REQUEST_TIMEOUT, true),
        (StatusCode::TOO_MANY_REQUESTS, true),
        (StatusCode::SERVICE_UNAVAILABLE, true),
    ] {
        let root = tempfile::tempdir().unwrap();
        let (backend_url, _, server) = assignment_report_backend_with_status(status).await;
        let handler = round_handler(root.path(), &backend_url);
        let command = command();

        let error = handler
            .report_cloud_collaboration_assignment(
                &command,
                &command.assignments[0],
                "member-1",
                "completed",
                "result",
                "",
            )
            .await
            .unwrap_err();

        assert_eq!(error.retryable(), retryable, "{status}");
        server.abort();
    }
}

#[test]
fn terminal_reports_ignore_inherited_shell_proxies() {
    let test = concat!(
        "runtime_work::handler::collaboration::tests::",
        "terminal_report_classifies_http_rejections_and_recoverable_failures"
    );
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child.args(["--exact", test, "--nocapture"]);
    for key in [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        child.env(key, "http://127.0.0.1:1");
    }
    child.env("NO_PROXY", "").env("no_proxy", "");
    let output = child.output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn agent_only_round_keeps_results_until_its_manager_can_start() {
    let root = tempfile::tempdir().unwrap();
    let (backend_url, _, server) = assignment_report_backend_with_status(StatusCode::OK).await;
    let handler = round_handler(root.path(), &backend_url);
    let mut command = command();
    command.human_assignment_ids.clear();
    let mut source = source_link();
    source.runtime_handle["executionRequest"]["model_config"] = json!({"model_id": "cloud-model"});
    handler.store.upsert_task(source);
    store_completed_member(&handler, &command);
    handler.persist_cloud_collaboration_round(&command).unwrap();

    tokio::time::timeout(
        Duration::from_secs(5),
        handler.monitor_cloud_collaboration_round(command.clone()),
    )
    .await
    .unwrap();

    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_some());
    assert!(handler
        .local_task_link(&fresh_cloud_manager_task_id(&command))
        .is_none());
    server.abort();
}

#[test]
fn native_default_manager_resumes_after_human_delivery_without_model_credentials() {
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device-1");
    let mut source = source_link();
    source
        .runtime_handle
        .as_object_mut()
        .unwrap()
        .remove("modelSelection");
    source.runtime_handle["executionRequest"]["model_config"] = json!({});
    let mut command = command();
    command.assignments.clear();
    let outcomes = vec![
        json!({"assignee_type": "human", "human_assignment_id": "human-assignment-1", "status": "completed", "result": "CPU evidence delivered"}),
    ];
    assert!(cloud_collaboration_round_is_complete(&command, &outcomes));
    assert!(handler
        .runtime_model_config(&source.local_task_id)
        .is_none());

    let payload = handler
        .prepare_fresh_cloud_manager(&source, &command, &outcomes)
        .unwrap();

    assert_eq!(payload["taskId"], command.manager_runtime_task_id);
    assert_eq!(payload["executionRequest"]["new_session"], false);
    assert_eq!(payload["executionRequest"]["model_config"], json!({}));
    assert!(payload["message"]
        .as_str()
        .unwrap()
        .contains("CPU evidence delivered"));
}

#[tokio::test]
async fn unavailable_human_status_keeps_the_manager_round_pending() {
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device-1");
    let mut command = command();
    command.assignments.clear();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();

    let monitored = tokio::time::timeout(
        Duration::from_millis(20),
        handler.monitor_cloud_collaboration_round(command.clone()),
    )
    .await;

    assert!(monitored.is_err(), "an unavailable human status must wait");
    assert!(handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap()
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_some());
    assert!(handler
        .local_task_link(&fresh_cloud_manager_task_id(&command))
        .is_none());
}

#[test]
fn round_barrier_requires_every_assigned_member_and_human_delivery() {
    let command = command();
    let member = json!({
        "assignee_type": "agent",
        "assignment_id": "member-1",
        "status": "completed",
    });
    let mut human = json!({
        "assignee_type": "human",
        "human_assignment_id": "human-assignment-1",
        "status": "queued",
    });

    assert!(!cloud_collaboration_round_is_complete(&command, &[]));
    assert!(!cloud_collaboration_round_is_complete(
        &command,
        std::slice::from_ref(&member)
    ));
    assert!(!cloud_collaboration_round_is_complete(
        &command,
        &[member.clone(), human.clone()]
    ));

    human["status"] = json!("completed");
    assert!(!cloud_collaboration_round_is_complete(
        &command,
        std::slice::from_ref(&human)
    ));
    assert!(cloud_collaboration_round_is_complete(
        &command,
        &[member.clone(), human.clone()]
    ));

    let mut server_round = command.clone();
    server_round.server_dispatched = true;
    server_round.assignments[0]["execution_id"] = json!(7);
    let mut server_outcome = member.clone();
    server_outcome["execution_id"] = json!(8);
    assert!(!cloud_collaboration_round_is_complete(
        &server_round,
        &[server_outcome.clone(), human.clone()]
    ));
    server_outcome["execution_id"] = json!(7);
    assert!(cloud_collaboration_round_is_complete(
        &server_round,
        &[server_outcome, human.clone()]
    ));

    human["human_assignment_id"] = json!("another-human-assignment");
    assert!(!cloud_collaboration_round_is_complete(
        &command,
        &[member, human]
    ));
}

fn command() -> CloudCollaborationRoundCommand {
    CloudCollaborationRoundCommand {
        server_dispatched: false,
        manager_runtime_task_id: "manager-task-1".to_owned(),
        project_id: "7".to_owned(),
        item_id: "issue-1".to_owned(),
        dispatch_id: "dispatch-1".to_owned(),
        round_id: "round-1".to_owned(),
        assignments: vec![json!({
            "assignee_type": "agent",
            "assignment_id": "member-1",
            "assignee_id": "agent-2",
            "agent_id": "agent-2",
            "task_title": "Collect evidence",
            "instructions": "Collect CPU evidence",
        })],
        human_assignment_ids: vec!["human-assignment-1".to_owned()],
    }
}

fn source_link() -> RuntimeTaskLink {
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "manager-task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Issue manager".to_owned(),
        "codex",
    );
    link.runtime_handle = json!({
        "collaborationManagerContext": "Issue: 根 Issue 标题\n\n项目协作规则：每轮独立验收。",
        "collaborationDispatchTaskId": "dispatch-task-1",
        "modelSelection": {
            "modelName": "gpt-6-sol",
            "modelType": "runtime",
        },
        "collaborationMemberRuntimeProfiles": [{
            "memberIds": ["agent-2"],
            "runtimePayload": {
                "taskId": "member-template",
                "runtime": "codex"
            }
        }],
        "executionRequest": {
            "system_prompt": "manager system instructions",
            "mcp_servers": [{"name": "wework_space"}],
            "extra": {
                "origin": {
                    "cloudProjectId": 7,
                    "loopItemId": "issue-1",
                    "dispatchId": "dispatch-1",
                    "dispatchRole": "manager",
                    "managerAgentId": "agent-1"
                }
            }
        },
        "origin": {
            "cloudProjectId": 7,
            "loopItemId": "issue-1",
            "dispatchId": "dispatch-1",
            "dispatchRole": "manager",
            "managerAgentId": "agent-1"
        }
    });
    link
}

#[test]
fn fresh_manager_preserves_direct_runtime_home_classification() {
    let mut source = source_link();
    let request: ExecutionRequest = serde_json::from_value(json!({
        "team_id": 0,
        "user_id":7,
        "user_name":"synthetic",
        "team_name":"agent",
        "team_namespace":"default",
        "collaboration_model":"pipeline",
        "bot": [{"id": 31, "shell_type": "Codex"}],
        "auth_token": "synthetic-secret",
        "runtime_auth_token": "synthetic-runtime-secret"
    }))
    .unwrap();
    store_runtime_execution_request(&mut source.runtime_handle, &request);
    let (resumed, _) = fresh_cloud_manager_payload(&source, &command(), &[]).unwrap();
    assert_eq!(resumed.extra["team_id"], 0);
    assert_eq!(resumed.extra["user_id"], 7);
    assert_eq!(resumed.extra["team_name"], "agent");
    assert_eq!(resumed.extra["collaboration_model"], "pipeline");
    assert_eq!(resumed.user_name.as_deref(), Some("synthetic"));
    assert_eq!(resumed.team_namespace.as_deref(), Some("default"));
    assert_eq!(resumed.bot[0]["id"], 31);
    assert!(resumed.auth_token.is_none());
    assert!(resumed.runtime_auth_token.is_none());
}

#[test]
fn cloud_manager_payload_reuses_the_existing_session_with_a_separate_turn() {
    let command = command();
    let mut source = source_link();
    source.runtime_handle["origin"]["executionId"] = json!(91);
    source.runtime_handle["origin"]["comment_trigger_message_id"] = json!("prior-reply");
    source.runtime_handle["executionRequest"]["issue_comment_trigger_id"] = json!("prior-reply");
    let outcomes = vec![json!({
        "execution_id": "execution-1",
        "status": "completed",
        "result": "done",
    })];

    let (request, payload) = fresh_cloud_manager_payload(&source, &command, &outcomes).unwrap();

    assert_eq!(request.task_id, command.manager_runtime_task_id);
    assert_eq!(payload["clientUserMessageId"], request.subtask_id);
    assert_eq!(payload["queueIfBusy"], true);
    assert!(!request.new_session);
    assert!(request.history.is_empty());
    assert_eq!(request.message_id, None);
    assert!(!request.extra.contains_key("issue_comment_trigger_id"));
    assert!(payload["origin"]
        .get("comment_trigger_message_id")
        .is_none());
    assert!(request.extra["origin"].get("executionId").is_none());
    assert!(payload["origin"].get("executionId").is_none());
    assert_eq!(request.system_prompt, "manager system instructions");
    assert_eq!(request.mcp_servers, vec![json!({"name": "wework_space"})]);
    assert_eq!(
        request.extra["origin"]["dispatchRole"],
        Value::String("manager".to_owned())
    );
    assert!(request
        .prompt
        .as_str()
        .is_some_and(|prompt| prompt.contains("Issue: 根 Issue 标题")
            && prompt.contains("项目协作规则：每轮独立验收。")
            && prompt.contains("\"result\":\"done\"")));
    assert_eq!(payload["runtime"], "codex");
    assert_eq!(payload["workspacePath"], "/tmp/project");
    assert_eq!(
        payload["modelSelection"]["modelName"],
        Value::String("gpt-6-sol".to_owned())
    );
    assert_eq!(
        payload["origin"]["managerAgentId"],
        Value::String("agent-1".to_owned())
    );
    assert_eq!(
        payload["runtimeHandle"]["collaborationDispatchTaskId"],
        "dispatch-task-1"
    );
    assert!(payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"].is_null());
}

#[test]
fn fresh_cloud_manager_payload_keeps_single_collaboration_mode() {
    let (mut request, payload) =
        fresh_cloud_manager_payload(&source_link(), &command(), &[]).unwrap();

    apply_runtime_payload_metadata(&mut request, &payload);

    assert_eq!(payload["collaboration_model"], "single");
    assert_eq!(request.extra["collaborationMode"], "single");
}

#[test]
fn executor_materializes_member_task_from_root_profile() {
    let command = command();
    let assignment = &command.assignments[0];
    let mut payload = json!({
        "taskId": "root-member-profile",
        "title": "placeholder",
        "message": "placeholder",
        "projectInstructions": "member system instructions",
        "origin": {
            "executionId": 91,
            "dispatchRole": "member"
        },
        "executionRequest": {
            "task_id": "root-member-profile",
            "subtask_id": "root-member-profile-initial",
            "system_prompt": "manager system instructions",
            "prompt": "placeholder",
            "extra": {
                "origin": {
                    "executionId": 91,
                    "dispatchRole": "member"
                }
            }
        }
    });

    materialize_collaboration_member_payload(
        &mut payload,
        "dispatch-task-1-member-round-1-member-1",
        &command,
        assignment,
    )
    .unwrap();

    assert_eq!(payload["taskId"], "dispatch-task-1-member-round-1-member-1");
    assert_eq!(payload["title"], "Collect evidence");
    assert_eq!(
        payload["message"],
        "任务标题：Collect evidence\n\n执行要求：Collect CPU evidence"
    );
    assert!(payload["origin"].get("executionId").is_none());
    assert_eq!(payload["origin"]["assignmentId"], "member-1");
    assert_eq!(
        payload["executionRequest"]["extra"]["origin"]["coordinationRoundId"],
        "round-1"
    );
    let system_prompt = payload["executionRequest"]["system_prompt"]
        .as_str()
        .expect("member system prompt");
    assert!(system_prompt.starts_with("member system instructions"));
    assert!(!system_prompt.contains("manager system instructions"));
    assert!(system_prompt.contains("The Executor records this run in the current Issue"));
    assert!(system_prompt.contains("Do not call add_board_item_comment"));
    assert!(system_prompt.contains("Use upload_item_attachment"));
    assert!(system_prompt.contains("Use native subagents"));
    assert!(system_prompt.contains("Delegate a single nontrivial task to one subagent"));
    assert!(system_prompt.contains("finalize_delivery"));
}

#[test]
fn fresh_cloud_manager_replaces_expired_credentials_for_manager_and_members() {
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device-1");
    let source = source_link();
    let command = command();
    let model_config = json!({
        "model_id": "cloud-model",
        "base_url": "https://models.example.com/v1",
        "api_key": "runtime-secret",
    });
    handler.retain_runtime_model_config(&source.local_task_id, &json!({"api_key":"expired"}));

    let mut payload = handler
        .prepare_fresh_cloud_manager(&source, &command, &[])
        .unwrap();
    let members = json!([{"memberIds":["agent-2"],"runtimePayload":{
        "executionRequest":{"model_config":{"api_key":"fresh-member-secret"}}
    }}]);
    assert!(apply_fresh_cloud_manager_profiles(&mut payload, Value::Null).is_err());
    payload["executionRequest"]["runtime_auth_token"] = json!("expired-runtime");
    apply_fresh_cloud_manager_profiles(
        &mut payload,
        json!({"manager_model_config":model_config, "manager_callback_token":"group-callback",
            "manager_runtime_auth_token":"fresh-runtime",
            "manager_model_selection":{"modelName":"cloud-model","modelType":"group"},
            "member_runtime_profiles":members}),
    )
    .unwrap();

    assert_eq!(payload["executionRequest"]["auth_token"], "group-callback");
    assert_eq!(
        payload["executionRequest"]["runtime_auth_token"],
        "fresh-runtime"
    );
    assert_eq!(payload["executionRequest"]["model_config"], model_config);
    assert_eq!(payload["modelSelection"]["modelName"], "cloud-model");
    assert_eq!(
        payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"],
        members
    );
    assert!(source.runtime_handle["executionRequest"]["model_config"].is_null());
    apply_fresh_cloud_manager_profiles(
        &mut payload,
        json!({"manager_model_config":model_config,"manager_runtime_auth_token":null}),
    )
    .unwrap();
    assert!(payload["executionRequest"]
        .get("runtime_auth_token")
        .is_none());
}

#[test]
fn coordination_manager_round_retains_enabling_identity_instead_of_device_account() {
    use super::super::project_coordination_execution::{capture_identity, IDENTITY_KEY};
    let snapshot = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: "https://backend.example.com".into(),
        socket_url: "wss://backend.example.com".into(),
        auth_token: "device-owner-session".into(),
        authenticated_user_id: None,
        authenticated_user_name: None,
        runtime_auth_token: "device-owner-runtime".into(),
    })));
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "runner-device")
        .with_backend_connection(snapshot);
    let mut source = source_link();
    let scope = json!({"userId":7,"deviceId":"coordination-host","projectId":"1001",
        "groupId":"101","commandId":"command","generation":"one","inputDigest":"digest"});
    source.runtime_handle["origin"]["project_coordination"] = scope.clone();
    let original = ExecutionRequest {
        auth_token: Some("enabling-member-token".into()),
        runtime_auth_token: Some("enabling-member-runtime".into()),
        skill_identity_token: Some("enabling-member-skill".into()),
        extra: serde_json::from_value(json!({"origin":{"project_coordination":scope}})).unwrap(),
        ..Default::default()
    };
    source.runtime_handle[IDENTITY_KEY] = capture_identity(&original).unwrap();
    let result = handler
        .prepare_fresh_cloud_manager(&source, &command(), &[])
        .unwrap();
    assert_eq!(
        result["executionRequest"]["auth_token"],
        "enabling-member-token"
    );
    assert_eq!(
        result["executionRequest"]["runtime_auth_token"],
        "enabling-member-runtime"
    );
    assert_eq!(
        result["executionRequest"]["skill_identity_token"],
        "enabling-member-skill"
    );
    assert_eq!(result["origin"]["project_coordination"], scope);
    assert_eq!(
        result["runtimeHandle"][IDENTITY_KEY],
        source.runtime_handle[IDENTITY_KEY]
    );
    let mut missing_optional = original.clone();
    missing_optional.runtime_auth_token = None;
    missing_optional.skill_identity_token = None;
    source.runtime_handle[IDENTITY_KEY] = capture_identity(&missing_optional).unwrap();
    let result = handler
        .prepare_fresh_cloud_manager(&source, &command(), &[])
        .unwrap();
    assert_eq!(
        result["executionRequest"]["auth_token"],
        "enabling-member-token"
    );
    assert!(result["executionRequest"]["runtime_auth_token"].is_null());
    assert!(result["executionRequest"]["skill_identity_token"].is_null());
    let mut without_identity = missing_optional;
    without_identity.auth_token = None;
    handler.apply_backend_connection(&mut without_identity);
    assert!(without_identity.auth_token.is_none());
    assert!(without_identity.runtime_auth_token.is_none());
    source.runtime_handle[IDENTITY_KEY]["context"]["generation"] = json!("another");
    assert!(handler
        .prepare_fresh_cloud_manager(&source, &command(), &[])
        .is_err());
    source
        .runtime_handle
        .as_object_mut()
        .unwrap()
        .remove(IDENTITY_KEY);
    assert!(handler
        .prepare_fresh_cloud_manager(&source, &command(), &[])
        .is_err());
}

#[test]
fn coordination_member_materialization_keeps_exact_original_command_scope() {
    let scope = json!({"userId":7,"projectId":"1001","groupId":"101","commandId":"command",
        "deviceId":"coordination-host","generation":"one","inputDigest":"digest"});
    let mut payload = json!({"taskId":"profile","origin":{"project_coordination":scope,"executionId":91},
        "executionRequest":{"extra":{"origin":{"project_coordination":scope,"executionId":91}}}});
    let command = command();
    materialize_collaboration_member_payload(
        &mut payload,
        "member-task",
        &command,
        &command.assignments[0],
    )
    .unwrap();
    assert_eq!(payload["origin"]["project_coordination"], scope);
    assert_eq!(
        payload["executionRequest"]["extra"]["origin"]["project_coordination"],
        scope
    );
    assert!(payload["origin"].get("executionId").is_none());
    assert!(payload["executionRequest"]["extra"]["origin"]
        .get("executionId")
        .is_none());
}

#[test]
fn fresh_cloud_manager_identity_is_stable_per_round() {
    let command = command();

    assert_eq!(
        fresh_cloud_manager_task_id(&command),
        fresh_cloud_manager_task_id(&command)
    );
    assert_ne!(
        fresh_cloud_manager_task_id(&command),
        command.manager_runtime_task_id
    );
}

#[test]
fn fresh_cloud_manager_is_started_only_after_runtime_acceptance() {
    let pending = RuntimeTaskLink::new_pending(
        "manager-task-1-manager-after-round-1".to_owned(),
        "/tmp/project".to_owned(),
        "Issue manager".to_owned(),
    );
    assert!(!fresh_cloud_manager_task_started(&pending));

    let mut started = pending;
    started.thread_id = Some("thread-1".to_owned());
    assert!(fresh_cloud_manager_task_started(&started));
}

#[test]
fn pending_collaboration_round_pins_member_result_until_round_clears() {
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device-1");
    let command = command();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();

    let member_id =
        collaboration_member_task_id("dispatch-task-1", &command, &command.assignments[0]).unwrap();
    let mut member = RuntimeTaskLink::new_pending(
        member_id.clone(),
        "/tmp/project".to_owned(),
        "Member".to_owned(),
    );
    member.thread_id = Some("member-thread-1".to_owned());
    member.status = "completed".to_owned();
    member.turn_status = Some("completed".to_owned());
    member.runtime_handle = json!({
        "origin": {
            "dispatchRole": "member",
            "managerRuntimeTaskId": command.manager_runtime_task_id,
            "coordinationRoundId": command.round_id,
            "assignmentId": command.assignments[0]["assignment_id"],
        }
    });
    handler.store.upsert_task(member);
    let full_result = format!("START-{}END", "r".repeat(5000));
    handler.store.record_completed_codex_output(
        &member_id,
        10,
        "member-thread-1",
        vec![json!({
            "id": "member-reply",
            "role": "assistant",
            "content": full_result,
            "blocks": [],
            "runtimeItems": []
        })],
        |_, _| {},
    );

    // LRU pressure from other completed tasks plus idle TTL must not evict the
    // member's result while the collaboration round is still pending.
    for i in 0..12 {
        let other_id = format!("other-task-{i}");
        let mut other =
            RuntimeTaskLink::new_pending(other_id.clone(), "/tmp/project".into(), other_id.clone());
        other.thread_id = Some(format!("other-thread-{i}"));
        handler.store.upsert_task(other);
        handler.store.record_completed_codex_output(
            &other_id,
            20 + i as i64,
            &format!("other-thread-{i}"),
            vec![json!({
                "id": format!("other-msg-{i}"),
                "role": "assistant",
                "content": "x".repeat(200 * 1024),
                "blocks": [],
                "runtimeItems": []
            })],
            |_, _| {},
        );
    }
    handler
        .store
        .evict_transcript_caches_at(std::time::Instant::now() + Duration::from_secs(300));
    let member_while_pending = handler.local_task_link(&member_id).unwrap();
    assert_eq!(
        collaboration_member_result(&member_while_pending),
        full_result
    );

    // Once the collaboration round clears, the member cache is released and
    // becomes eligible for normal idle eviction.
    handler.clear_cloud_collaboration_round(&command);
    handler
        .store
        .evict_transcript_caches_at(std::time::Instant::now() + Duration::from_secs(300));
    let member_after_clear = handler.local_task_link(&member_id).unwrap();
    assert!(member_after_clear
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());

    // Even if a round terminates via `report_error` without `clear_cloud_collaboration_round`,
    // member caches are automatically unpinned so they cannot leak indefinitely.
    handler.persist_cloud_collaboration_round(&command).unwrap();
    handler.store.record_completed_codex_output(
        &member_id,
        40,
        "member-thread-1",
        vec![json!({
            "id": "member-reply-2",
            "role": "assistant",
            "content": "second round result",
            "blocks": [],
            "runtimeItems": []
        })],
        |_, _| {},
    );
    handler
        .store
        .update_task(&command.manager_runtime_task_id, |link| {
            link.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY]["report_error"] =
                json!("terminal report failed");
        });
    handler
        .store
        .evict_transcript_caches_at(std::time::Instant::now() + Duration::from_secs(300));
    let member_after_error = handler.local_task_link(&member_id).unwrap();
    assert!(member_after_error
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());
}
