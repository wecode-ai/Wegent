// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::store::issue_publications::PUBLIC_REPLIES;

#[tokio::test]
async fn cancelled_member_reaches_manager_and_rejected_resume_remains_recoverable() {
    let root = tempfile::tempdir().unwrap();
    let publications = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/api/v1/cloud-projects/7/executions/statuses",
            post(|| async {
                Json(
                    json!({"items":[{"execution_id":665,"assignment_id":"member-1",
                "assignee_type":"agent","status":"cancelled","error":"stall_timeout"}]}),
                )
            }),
        )
        .route(
            "/api/v1/cloud-projects/7/executions/assignment-status",
            post(|State(publications): State<Arc<AtomicUsize>>| async move {
                let status = match publications.fetch_add(1, Ordering::SeqCst) {
                    0 => StatusCode::FORBIDDEN,
                    1 => StatusCode::SERVICE_UNAVAILABLE,
                    _ => StatusCode::GONE,
                };
                (status, "private rejection")
            }),
        )
        .with_state(publications.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let handler = round_handler(root.path(), &format!("http://{address}"));
    let mut command = command();
    command.server_dispatched = true;
    command.human_assignment_ids.clear();
    command.assignments[0]["execution_id"] = json!(665);
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();
    tokio::time::timeout(
        Duration::from_secs(5),
        handler.monitor_cloud_collaboration_round(command.clone()),
    )
    .await
    .expect("cancelled outcome must release the round barrier");
    assert_eq!(publications.load(Ordering::SeqCst), 1);
    let link = handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap();
    assert_eq!(
        link.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY]["round_id"],
        command.round_id
    );
    assert!(handler
        .local_task_link(&fresh_cloud_manager_task_id(&command))
        .is_none());
    let reports = link.runtime_handle[PUBLIC_REPLIES].as_object().unwrap();
    assert_eq!(reports.len(), 1);
    assert!(!reports
        .values()
        .any(|r| r.to_string().contains("private rejection")));

    // Recovery must survive a transient failure, then retire the obsolete round.
    tokio::time::timeout(
        Duration::from_secs(5),
        handler.monitor_cloud_collaboration_round(command.clone()),
    )
    .await
    .expect("gone dispatch must stop manager refresh");
    assert_eq!(publications.load(Ordering::SeqCst), 3);
    assert!(handler.collaboration_recovery_page("").unwrap().is_empty());
    let after = handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap();
    assert!(after
        .runtime_handle
        .get(CLOUD_COLLABORATION_ROUND_KEY)
        .is_none());
    assert_eq!(after.status, link.status);
    assert_eq!(after.running, link.running);
    // Delivery may have marked the prior notice rejected, but no new notice is owed.
    assert!(after.runtime_handle[PUBLIC_REPLIES]
        .as_object()
        .is_none_or(|after| after.keys().all(|key| reports.contains_key(key))));
    // A delayed response cannot remove the same round ID under a new dispatch.
    handler
        .store
        .update_task(&command.manager_runtime_task_id, |link| {
            link.runtime_handle["collaborationDispatchStopped"] = json!(command.dispatch_id);
        });
    assert!(handler.persist_cloud_collaboration_round(&command).is_err());
    assert!(handler.collaboration_recovery_page("").unwrap().is_empty());
    let mut replacement = command.clone();
    replacement.dispatch_id = "dispatch-2".into();
    handler
        .persist_cloud_collaboration_round(&replacement)
        .unwrap();
    assert!(handler.ensure_current_round(&command).is_err());
    handler.clear_cloud_collaboration_round(&command);
    assert!(handler.ensure_current_round(&replacement).is_ok());
    server.abort();
}

#[test]
fn recovery_notice_is_unique_and_cannot_follow_a_superseded_round() {
    let root = tempfile::tempdir().unwrap();
    let handler = round_handler(root.path(), "http://localhost");
    let mut command = command();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();
    for _ in 0..2 {
        handler.report_round_blocked(&command, Stage::Outcomes, true);
    }
    command.round_id = "other".into();
    handler.report_round_blocked(&command, Stage::Continuation, false);
    let link = handler
        .local_task_link(&command.manager_runtime_task_id)
        .unwrap();
    let reports = link.runtime_handle[PUBLIC_REPLIES].as_object().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(
        reports.values().next().unwrap()["origin"]["loopItemId"],
        "issue-1"
    );
}

#[tokio::test]
async fn an_archived_or_replaced_manager_stops_before_the_next_request() {
    let root = tempfile::tempdir().unwrap();
    let handler = round_handler(root.path(), "http://localhost");
    let command = command();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&command).unwrap();
    assert!(handler.ensure_current_round(&command).is_ok());
    for archived in [false, true] {
        handler
            .store
            .update_task(&command.manager_runtime_task_id, |link| {
                if archived {
                    link.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY]["round_id"] =
                        json!(command.round_id);
                    link.status = "archived".into();
                } else {
                    link.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY]["round_id"] = json!("next");
                }
            });
        assert!(handler.ensure_current_round(&command).is_err());
        tokio::time::timeout(
            Duration::from_secs(1),
            handler.wait_for_server_round(&command),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(handler
            .launch_fresh_cloud_manager(&command, vec![])
            .await
            .is_err());
    }
}

#[tokio::test]
async fn device_key_registers_without_secrets_then_refreshes_through_original_connection() {
    let root = tempfile::tempdir().unwrap();
    let registered = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/api/v1/cloud-projects/7/executions/assignment-status",
            post(
                |State(count): State<Arc<AtomicUsize>>, Json(body): Json<Value>| async move {
                    if body["refresh_runtime_profiles"] == true {
                        return StatusCode::UNAUTHORIZED;
                    }
                    count.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                },
            ),
        )
        .with_state(registered.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let handler = round_handler(root.path(), &backend);
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .auth_token = "wg-test-device".into();
    let cmd = command();
    handler.store.upsert_task(source_link());
    handler.persist_cloud_collaboration_round(&cmd).unwrap();
    let attempts = AtomicUsize::new(0);
    let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> = Arc::new(
        move |request, _| {
            assert_eq!(registered.load(Ordering::SeqCst), 1);
            assert_eq!(request["method"], "runtime.collaboration.manager_profiles");
            assert_eq!(request["params"]["dispatch_task_id"], "dispatch-task-1");
            assert_eq!(request["params"]["runtime_task_id"], "manager-task-1");
            let attempt = attempts.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if attempt == 0 {
                    return Err("connection interrupted".to_owned());
                }
                Ok(
                    json!({"id":request["id"],"ok":true,"result":{"manager_model_config":{"model":"renewed"}}}),
                )
            })
        },
    );
    *handler.device_role_relay.lock().unwrap() =
        Some(crate::runtime_work::reader::DeviceRoleConnection {
            backend,
            relay: Arc::downgrade(&relay),
        });
    let profiles = tokio::time::timeout(
        Duration::from_secs(5),
        handler.publish_fresh_cloud_manager(&cmd, &cmd.manager_runtime_task_id, true),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(profiles["manager_model_config"]["model"], "renewed");
    server.abort();
}

#[tokio::test]
async fn manager_event_rebinds_the_original_turn_without_reusing_device_credentials() {
    use crate::runtime_work::handler::manager_event;
    let root = tempfile::tempdir().unwrap();
    let backend = "https://manager.invalid";
    let handler = round_handler(root.path(), backend);
    let mut link = source_link();
    link.runtime_handle["collaborationDispatchTaskId"] = json!("codex-queue-1");
    let origin = &mut link.runtime_handle["origin"];
    origin["cloudProjectId"] = json!("7");
    origin["dispatch_kind"] = json!("collaboration_group");
    origin["dispatch_protocol_version"] = json!(2);
    origin["type"] = json!("board_comment");
    origin["comment_trigger_message_id"] = json!("prior-reply");
    let mut request = ExecutionRequest {
        subtask_id: "original".into(),
        ..Default::default()
    };
    request.extra.insert("origin".into(), origin.clone());
    let binding = manager_event::binding(&link, &request).unwrap();
    let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> = Arc::new(|wire, _| {
        assert_eq!(wire["params"]["event_turn"], "original");
        assert!(wire["params"].get("auth_token").is_none());
        Box::pin(async move {
            Ok(json!({"id":wire["id"],"ok":true,"result":{"manager_callback_token":"task-only"}}))
        })
    });
    *handler.device_role_relay.lock().unwrap() =
        Some(crate::runtime_work::reader::DeviceRoleConnection {
            backend: backend.into(),
            relay: Arc::downgrade(&relay),
        });
    request
        .extra
        .insert("issue_comment_trigger_id".into(), json!("prior-reply"));
    store_runtime_execution_request(&mut link.runtime_handle, &request);
    let payload = handler
        .control_execution_payload(&link, "event", "op_event")
        .await
        .unwrap();
    let mut request = execution_request(&payload).unwrap();
    assert_eq!(request.extra["issue_comment_trigger_id"], "prior-reply");
    let grant = handler.manager_callback(&link, &binding).await.unwrap();
    handler
        .apply_manager_callback(&link, grant, &mut request)
        .unwrap();
    assert_eq!(request.auth_token.as_deref(), Some("task-only"));
    assert_eq!(request.subtask_id, "op_event");
    assert!(!request.extra.contains_key("issue_comment_trigger_id"));
    assert_eq!(manager_event::binding(&link, &request).unwrap(), binding);
    let grant = handler.manager_callback(&link, &binding).await.unwrap();
    link.runtime_handle["origin"]["dispatchId"] = json!("new-owner");
    assert!(handler
        .apply_manager_callback(&link, grant, &mut request)
        .is_err());
    assert!(handler.manager_callback(&link, &binding).await.is_err());
    link.runtime_handle["origin"]["dispatchRole"] = json!("member");
    assert!(manager_event::binding(&link, &request).is_none());
}
