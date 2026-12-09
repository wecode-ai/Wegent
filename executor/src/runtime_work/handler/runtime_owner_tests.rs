use super::*;
use axum::{
    http::HeaderMap,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};

#[tokio::test]
async fn assistant_placement_allows_runtime_rotation_but_fences_session_and_device_changes() {
    for change in [
        "runtime", "session", "backend", "socket", "owner", "name", "device", "logout",
    ] {
        let root = tempfile::tempdir().unwrap();
        let device = Arc::new(Mutex::new(Some("app-record-42".to_owned())));
        let handler = Arc::new(
            RuntimeWorkRpcHandler::new("desktop", root.path().to_str().unwrap())
                .with_backend_device_route(device.clone()),
        );
        let connection = ConnectionConfig {
            backend_url: "http://backend.test".into(),
            auth_token: "desktop-session".into(),
            authenticated_user_id: Some(7),
            runtime_auth_token: "old-runtime-token".into(),
            ..Default::default()
        };
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        let entered = Arc::new(tokio::sync::Notify::new());
        let released = Arc::new(tokio::sync::Notify::new());
        let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> = {
            let entered = entered.clone();
            let released = released.clone();
            Arc::new(move |request, _| {
                let entered = entered.clone();
                let released = released.clone();
                Box::pin(async move {
                    entered.notify_one();
                    released.notified().await;
                    Ok(json!({"id":request["id"],"ok":true,"result":{"recorded":true}}))
                })
            })
        };
        *handler.device_role_relay.lock().unwrap() =
            Some(crate::runtime_work::reader::DeviceRoleConnection {
                backend: connection.backend_url.clone(),
                relay: Arc::downgrade(&relay),
            });
        let pending = {
            let handler = handler.clone();
            tokio::spawn(async move {
                let request = serde_json::from_value(json!({"task_id":"placement","user_id":7,
                    "origin":{"type":"stand_in_identity","userId":7,"standInId":"approval","deviceId":"app-record-42"}})).unwrap();
                handler
                    .record_assistant_execution_placement(&request, "placement")
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .expect("placement must reach the relay before changing credentials");
        if change == "device" {
            *device.lock().unwrap() = Some("app-record-71".into());
        } else if change == "logout" {
            *handler.backend_connection.lock().unwrap() = None;
        } else {
            let mut snapshot = handler.backend_connection.lock().unwrap();
            let current = snapshot.as_mut().unwrap();
            match change {
                "runtime" => current.runtime_auth_token = "new-runtime-token".into(),
                "session" => current.auth_token = "other-session".into(),
                "backend" => current.backend_url = "http://other.test".into(),
                "socket" => current.socket_url = "http://other.test".into(),
                "owner" => current.authenticated_user_id = Some(8),
                "name" => current.authenticated_user_name = Some("other".into()),
                _ => unreachable!(),
            }
        }
        released.notify_one();
        let result = tokio::time::timeout(Duration::from_secs(2), pending)
            .await
            .unwrap()
            .unwrap();
        if change == "runtime" {
            assert!(
                result.is_ok(),
                "runtime credential refresh must preserve the current account"
            );
        } else {
            assert_eq!(result.unwrap_err().code, "permission_denied", "{change}");
        }
    }
}

#[tokio::test]
async fn desktop_session_identity_is_cached_for_the_verified_backend_and_bearer() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let router = Router::new().route(
            "/api/users/me",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer desktop-session");
                Json(json!({"id": 7}))
            }),
        );
        axum::serve(listener, router).await.unwrap();
    });
    let handler = RuntimeWorkRpcHandler::new("authenticated-desktop", "unused");
    let connection = |backend: String, user| ConnectionConfig {
        backend_url: backend,
        auth_token: "desktop-session".to_owned(),
        authenticated_user_id: Some(user),
        ..Default::default()
    };
    *handler.backend_connection.lock().unwrap() = Some(connection(backend_url.clone(), 8));
    assert_eq!(
        handler.verified_desktop_session().await.unwrap_err().code,
        "permission_denied"
    );
    *handler.backend_connection.lock().unwrap() = Some(connection(backend_url.clone(), 7));
    assert_eq!(
        handler
            .verified_desktop_session()
            .await
            .unwrap()
            .unwrap()
            .authenticated_user_id,
        Some(7)
    );

    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    assert!(handler.verified_desktop_session().await.unwrap().is_some());
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .auth_token = "replacement-session".into();
    assert!(handler.verified_desktop_session().await.is_err());
    *handler.backend_connection.lock().unwrap() = None;
    assert!(handler.verified_desktop_session().await.unwrap().is_none());
}

#[tokio::test]
async fn runtime_owner_uses_the_credential_route_and_rejects_a_different_owner() {
    let denied = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let deny_request = denied.clone();
    let router = Router::new().route(
        "/api/devices/runtime-owner",
        get(move |headers: HeaderMap| {
            let deny_request = deny_request.clone();
            async move {
                if headers["authorization"] == "Bearer wg-remote-key"
                    && !deny_request.load(std::sync::atomic::Ordering::Relaxed)
                {
                    (StatusCode::OK, Json(json!({"id": 7})))
                } else {
                    (StatusCode::UNAUTHORIZED, Json(json!({})))
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url,
        auth_token: "wg-remote-key".into(),
        ..Default::default()
    })));
    let handler = RuntimeWorkRpcHandler {
        backend_connection: connection.clone(),
        ..RuntimeWorkRpcHandler::new("remote-device", "unused")
    };
    let owner = json!({"userId": 7});

    assert_eq!(handler.connection_service_owner().await.unwrap(), 7);
    let verified = connection.lock().unwrap().clone().unwrap();
    assert_eq!(
        cached_connection_owner(&handler.verified_connection_owner, &verified),
        Some(Some(7))
    );
    assert_eq!(
        handler.verified_grant_connection().await.unwrap().unwrap(),
        verified
    );
    assert!(handler.verified_desktop_session().await.unwrap().is_none());
    handler.verify_runtime_user(&owner).await.unwrap();
    for payload in [json!({"userId": 8}), json!({})] {
        let error = handler.verify_runtime_user(&payload).await.unwrap_err();
        assert_eq!(error.code, "permission_denied");
    }
    denied.store(true, std::sync::atomic::Ordering::Relaxed);
    let error = handler.verify_runtime_user(&owner).await.unwrap_err();
    assert_eq!(error.code, "cloud_request_failed");
    assert!(error.message.contains("401"));
    assert_eq!(
        cached_connection_owner(&handler.verified_connection_owner, &verified),
        Some(None)
    );
    assert_eq!(
        handler.verified_grant_connection().await.unwrap_err().code,
        "permission_denied"
    );
    denied.store(false, std::sync::atomic::Ordering::Relaxed);
    connection.lock().unwrap().as_mut().unwrap().auth_token = "wg-revoked".into();
    let error = handler.verify_runtime_user(&owner).await.unwrap_err();
    assert_eq!(error.code, "cloud_request_failed");
    assert!(error.message.contains("401"));
    assert!(handler
        .connection_service_owner()
        .await
        .unwrap_err()
        .message
        .contains("401"));
    assert_eq!(
        handler.verified_grant_connection().await.unwrap_err().code,
        "permission_denied"
    );
    let revoked = connection.lock().unwrap().clone().unwrap();
    assert_eq!(
        cached_connection_owner(&handler.verified_connection_owner, &revoked),
        Some(None)
    );
    let mismatched = ConnectionConfig {
        auth_token: "wg-remote-key".into(),
        authenticated_user_id: Some(8),
        ..revoked
    };
    *connection.lock().unwrap() = Some(mismatched.clone());
    assert_eq!(
        handler.verified_grant_connection().await.unwrap_err().code,
        "permission_denied"
    );
    assert_eq!(
        cached_connection_owner(&handler.verified_connection_owner, &mismatched),
        Some(None)
    );

    {
        let mut snapshot = connection.lock().unwrap();
        *snapshot = Some(ConnectionConfig {
            backend_url: snapshot.as_ref().unwrap().backend_url.clone(),
            auth_token: "desktop-session".into(),
            ..Default::default()
        });
    }
    server.abort();
    assert_eq!(
        handler.verify_runtime_user(&owner).await.unwrap_err().code,
        "permission_denied"
    );
    connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(7);
    handler.verify_runtime_user(&owner).await.unwrap();
    connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(8);
    assert_eq!(
        handler.verify_runtime_user(&owner).await.unwrap_err().code,
        "permission_denied"
    );
}

#[tokio::test]
async fn standalone_session_initializes_an_owner_for_offline_event_processing() {
    let router = Router::new().route(
        "/api/users/me",
        get(|headers: HeaderMap| async move {
            assert_eq!(headers["authorization"], "Bearer standalone-session");
            Json(json!({"id": 7}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let handler = RuntimeWorkRpcHandler {
        backend_connection: Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: format!("http://{}", listener.local_addr().unwrap()),
            auth_token: "standalone-session".into(),
            authenticated_user_id: Some(8),
            ..Default::default()
        }))),
        ..RuntimeWorkRpcHandler::new("remote-device", "unused")
    };
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });

    assert_eq!(handler.connection_service_owner().await.unwrap(), 7);
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    handler.verify_local_stand_in_owner(7).unwrap();
    handler
        .verify_runtime_user(&json!({"userId":7}))
        .await
        .unwrap();
    assert_eq!(
        handler.verify_local_stand_in_owner(8).unwrap_err().code,
        "permission_denied"
    );
}

#[tokio::test]
async fn stand_in_device_identity_rpc_distinguishes_local_alias_and_owned_route() {
    let slot = Arc::new(Mutex::new(None));
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("electron-desktop", "unused")
        .with_backend_device_route(slot.clone());
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let identity = || handler.dispatch_method("runtime.stand_in.device_identity", json!({}));
    assert_eq!(identity().await.unwrap_err().code, "cloud_unavailable");
    *slot.lock().unwrap() = Some("app-record-42".into());
    assert_eq!(
        identity().await.unwrap(),
        json!({"deviceId":"electron-desktop","backendDeviceId":"app-record-42"})
    );
    assert!(handler.stand_in_role_runs_here(&json!({"executionDeviceId":"electron-desktop"})));
    assert!(handler.stand_in_role_runs_here(&json!({"executionDeviceId":"app-record-42"})));
    assert!(!handler.stand_in_role_runs_here(&json!({"executionDeviceId":"app-record-71"})));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, &handler.device_id).unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role(&handler.device_id)]);
    let role = &mut settings["roles"][0];
    role["executionDeviceId"] = json!("app-record-42");
    role["enabled"] = json!(true);
    role["selfLearningEnabled"] = json!(true);
    store
        .save_personal_stand_in(7, &handler.device_id, settings)
        .unwrap();
    let report = || {
        handler.dispatch_method(
            "runtime.stand_in.memory.rework_report",
            json!({"userId":7,"roleId":"default"}),
        )
    };
    assert_eq!(report().await.unwrap()["roleId"], "default");
    *slot.lock().unwrap() = Some("app-record-71".into());
    assert!(!handler.stand_in_role_runs_here(&json!({"executionDeviceId":"app-record-42"})));
    assert_eq!(report().await.unwrap_err().code, "permission_denied");
}

#[tokio::test]
async fn stand_in_reservation_uses_registered_device_for_each_assignment_and_receipt() {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let writes = captured.clone();
    let router = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id":7})) }))
        .route("/api/v1/loop-items/issue/tasks", post(move |Json(body): Json<Value>| {
            writes.lock().unwrap().push(body.clone());
            async move {
                if body["deviceId"] == "app-record-42" {
                    (StatusCode::CREATED, Json(body))
                } else {
                    (StatusCode::FORBIDDEN, Json(json!({"detail":"Stand-in conversations require an active owned device"})))
                }
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let handler = RuntimeWorkRpcHandler {
        store: RuntimeWorkStore::new(root.path().join("runtime-index.json")),
        task_store_path: Arc::new(root.path().join("tasks.sqlite")),
        backend_connection: Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url,
            auth_token: "test".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        }))),
        ..RuntimeWorkRpcHandler::new("electron-desktop", "unused")
    }
    .with_backend_device_route(Arc::new(Mutex::new(Some("app-record-42".into()))));
    let config = json!({"id":"review","userId":7,"projectId":"project","projectStore":"cloud"});
    let issue = json!({"id":"issue","title":"Review"});
    let mut task_ids = Vec::new();
    for assignment in ["first", "reassigned"] {
        let accepted = handler
            .accept_stand_in_assignment(
                &config,
                &issue,
                &json!({"assignmentId":assignment,"humanAssignmentId":assignment}),
            )
            .await
            .unwrap();
        assert_eq!(accepted["deviceId"], "app-record-42");
        task_ids.push(accepted["taskId"].clone());
    }
    assert_eq!(task_ids[0], task_ids[1]);
    assert_eq!(captured.lock().unwrap().len(), 2);
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let receipts = store.pending_assignment_receipts().unwrap();
    assert_eq!(receipts.len(), 2);
    assert!(receipts
        .iter()
        .all(|(_, receipt)| receipt["deviceId"] == "app-record-42"));
    assert_eq!(handler.device_id, "electron-desktop");
    let mut moved = config.clone();
    moved["executionDeviceId"] = json!("other-device");
    assert!(handler.local_task_links(false).is_empty());
    assert!(handler.stand_in_issue_runs_here(&moved, &issue));
    assert!(!handler.stand_in_issue_runs_here(&moved, &json!({"id":"new-issue"})));
    server.abort();
}

#[test]
fn cloud_device_identity_tracks_registration_without_changing_local_identity() {
    let slot = Arc::new(Mutex::new(None));
    let handler = RuntimeWorkRpcHandler::new("electron-desktop", "unused")
        .with_backend_device_route(slot.clone());
    assert_eq!(
        handler.cloud_device_id().unwrap_err().code,
        "cloud_unavailable"
    );
    *slot.lock().unwrap() = Some("app-record-42".into());
    assert_eq!(handler.cloud_device_id().unwrap(), "app-record-42");
    assert_eq!(handler.device_id, "electron-desktop");
    *slot.lock().unwrap() = None;
    assert_eq!(
        handler.cloud_device_id().unwrap_err().code,
        "cloud_unavailable"
    );
    *slot.lock().unwrap() = Some("app-record-71".into());
    assert_eq!(handler.cloud_device_id().unwrap(), "app-record-71");
}

#[tokio::test]
async fn cloud_denials_identify_the_request_without_leaking_response_content() {
    let router = Router::new()
        .route(
            "/api/v1/loop-items/issue/tasks",
            post(|Json(body): Json<Value>| async move {
                (
                    StatusCode::FORBIDDEN,
                    Json(json!({"detail":body["detail"]})),
                )
            }),
        )
        .route(
            "/api/v1/assistant-shares/7/assistant/revoked/snapshot/direct",
            get(|| async {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({"detail":"Assistant share not found"})),
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let handler = RuntimeWorkRpcHandler {
        backend_connection: Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url,
            auth_token: "test".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        }))),
        ..RuntimeWorkRpcHandler::new("electron-desktop", "unused")
    };
    for (detail, reason) in [
        (
            "Stand-in conversations require an active owned device",
            "active_owned_device_required",
        ),
        ("secret response content", "unknown"),
    ] {
        let error = handler
            .runtime_http(
                reqwest::Method::POST,
                "/v1/loop-items/issue/tasks?private=secret-query",
                Some(&json!({"detail":detail})),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "cloud_request_failed");
        assert_eq!(
            error.message,
            format!(
                "Cloud request POST /v1/loop-items/issue/tasks returned 403 Forbidden ({reason})"
            )
        );
        assert!(!error.message.contains("secret"));
    }
    for (share, expected) in [
        ("revoked", "assistant_share_unavailable"),
        ("unregistered", "cloud_request_failed"),
    ] {
        let error = handler
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/assistant-shares/7/assistant/{share}/snapshot/direct"),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, expected);
    }
    server.abort();
}
