//! Protocol integration: real local persistence, simulated Backend event pages.
use super::*;
use axum::{extract::Query, routing::get, Json, Router};
use std::sync::atomic::AtomicUsize;

#[tokio::test]
async fn assigned_issue_event_is_durable_before_cursor_advances() {
    let issue = "WEGENTF6A670-206";
    let assignment = "8405062532670463856";
    let cursors = Arc::new(Mutex::new(Vec::new()));
    let observed = cursors.clone();
    let router = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id":52})) }))
        .route("/api/v1/stand-in-issue-events", get(move |Query(query): Query<std::collections::HashMap<String,String>>| {
            let after = query["after"].parse::<i64>().unwrap();
            observed.lock().unwrap().push(after);
            async move {
                Json(if after == 0 {
                    json!({"events":[{"sequence":7,"payload":{"projectId":"8308220868516891581","itemId":issue,"assignmentId":assignment}}],"cursor":7,"has_more":false})
                } else {
                    json!({"events":[],"cursor":after,"has_more":false})
                })
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend.clone(),
        auth_token: "test".into(),
        authenticated_user_id: Some(52),
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"Review","preferences":"","collaboration":{"enabled":true,"allProjects":true,"projects":[],"excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":true}}});
    store.save_personal_stand_in(52, "mac", settings).unwrap();

    handler.collect_stand_in_issue_events().await.unwrap();
    let pending = store.pending_stand_in_dispatches().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].1["notification"]["itemId"], issue);
    assert_eq!(pending[0].1["notification"]["assignmentId"], assignment);
    assert_eq!(pending[0].1["notification"]["recipientUserId"], 52);
    let source = json!({"providerId":"wework/issue-events","profile":"52","kind":"issue_inbox","id":backend});
    assert_eq!(store.stand_in_source(52, &source).unwrap()["cursor"], 7);

    // Reopening the durable store must resume at the checkpoint without losing intent.
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(*cursors.lock().unwrap(), vec![0, 7]);
    assert_eq!(store.pending_stand_in_dispatches().unwrap().len(), 1);
    server.abort();
}

#[tokio::test]
async fn superseded_device_skips_issue_polling_listing_and_policy_blocks() {
    let event_polls = Arc::new(AtomicUsize::new(0));
    let observed_polls = event_polls.clone();
    let assistant_state = Arc::new(Mutex::new((
        axum::http::StatusCode::OK,
        json!({
            "assistant": {
                "revision": "rev-1",
                "retiredRoleIds": [],
                "definitions": [
                    {
                        "roleId": "@primary",
                        "bot": {
                            "metadata": {"name": "primary", "namespace": "personal-assistant"},
                            "spec": {"execution_policy": {"mode": "fixed", "environment_id": "remote-exec"}}
                        },
                        "ghost": {"spec": {"systemPrompt": ""}}
                    },
                    {
                        "roleId": "reviewer",
                        "bot": {
                            "metadata": {"name": "reviewer", "namespace": "personal-assistant"},
                            "spec": {"execution_policy": {"mode": "fixed", "environment_id": "remote-exec"}}
                        },
                        "ghost": {"spec": {"systemPrompt": ""}}
                    }
                ]
            }
        }),
    )));
    let state_for_route = assistant_state.clone();
    let router = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id": 52})) }))
        .route(
            "/api/v1/personal-assistant",
            get(move || {
                let (status, body) = state_for_route.lock().unwrap().clone();
                async move { (status, Json(body)) }
            }),
        )
        .route(
            "/api/v1/stand-in-issue-events",
            get(move || {
                observed_polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async { Json(json!({"events": [], "cursor": 0, "has_more": false})) }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend,
        auth_token: "test".into(),
        authenticated_user_id: Some(52),
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"] = json!({
        "enabled": true,
        "prompt": "Review",
        "preferences": "",
        "collaboration": {
            "enabled": true,
            "allProjects": false,
            "projects": [{"id": "proj-stale", "store": "cloud"}],
            "excludedProjects": [],
            "tags": [],
            "policy": {"automatic": true, "askBeforeAct": true}
        }
    });
    settings["roles"] = json!([
        {
            "id": "reviewer",
            "name": "Reviewer",
            "enabled": true,
            "prompt": "Review PRs",
            "executionDeviceId": "mac",
            "version": 1,
            "tags": [],
            "collaboration": {
                "enabled": true,
                "allProjects": false,
                "projects": [
                    {"id": "proj-manual", "store": "cloud"},
                    {"id": "proj-auto", "store": "cloud"}
                ],
                "excludedProjects": [],
                "tags": [],
                "policy": {"automatic": false, "askBeforeAct": true},
                "projectPolicies": [
                    {
                        "id": "proj-auto",
                        "store": "cloud",
                        "policy": {"automatic": true, "askBeforeAct": true}
                    }
                ]
            }
        }
    ]);
    store.save_personal_stand_in(52, "mac", settings).unwrap();

    // Primary and cloud-defined reviewer moved to remote-exec:
    // this device must not poll, must return no listed projects, and must not emit blocked_policy receipts.
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 0);
    let listed = handler
        .list_stand_in_settings(json!({"userId": 52}))
        .await
        .unwrap();
    assert_eq!(listed["items"], json!([]));
    handler
        .process_stand_in_assignment(json!({
            "projectId": "proj-stale",
            "itemId": "issue-1",
            "assignmentId": "assign-1",
            "recipientUserId": 52
        }))
        .await
        .unwrap();
    assert!(store.pending_assignment_receipts().unwrap().is_empty());

    // A non-retired secondary role absent from cloud definitions stays device-owned on this
    // Executor, while @primary moved to remote-exec stays excluded.
    *assistant_state.lock().unwrap() = (
        axum::http::StatusCode::OK,
        json!({
            "assistant": {
                "revision": "rev-2",
                "retiredRoleIds": [],
                "definitions": [
                    {
                        "roleId": "@primary",
                        "bot": {
                            "metadata": {"name": "primary", "namespace": "personal-assistant"},
                            "spec": {"execution_policy": {"mode": "fixed", "environment_id": "remote-exec"}}
                        },
                        "ghost": {"spec": {"systemPrompt": ""}}
                    }
                ]
            }
        }),
    );
    let listed = handler
        .list_stand_in_settings(json!({"userId": 52}))
        .await
        .unwrap();
    let project_ids: Vec<&str> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["projectId"].as_str())
        .collect();
    assert_eq!(project_ids, vec!["proj-auto"]);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Retiring that secondary role blocks it immediately.
    *assistant_state.lock().unwrap() = (
        axum::http::StatusCode::OK,
        json!({
            "assistant": {
                "revision": "rev-3",
                "retiredRoleIds": ["reviewer"],
                "definitions": [
                    {
                        "roleId": "@primary",
                        "bot": {
                            "metadata": {"name": "primary", "namespace": "personal-assistant"},
                            "spec": {"execution_policy": {"mode": "fixed", "environment_id": "remote-exec"}}
                        },
                        "ghost": {"spec": {"systemPrompt": ""}}
                    }
                ]
            }
        }),
    );
    let retired_list = handler
        .list_stand_in_settings(json!({"userId": 52}))
        .await
        .unwrap();
    assert_eq!(retired_list["items"], json!([]));

    // A pending stop intent on this device suppresses listing and polling immediately.
    *assistant_state.lock().unwrap() = (
        axum::http::StatusCode::OK,
        json!({
            "assistant": {
                "revision": "rev-4",
                "retiredRoleIds": [],
                "stopIntents": [{"deviceId": "mac", "requestId": "stop-1"}],
                "definitions": [
                    {
                        "roleId": "@primary",
                        "bot": {
                            "metadata": {"name": "primary", "namespace": "personal-assistant"},
                            "spec": {"execution_policy": {"mode": "fixed", "environment_id": "mac"}}
                        },
                        "ghost": {"spec": {"systemPrompt": ""}}
                    }
                ]
            }
        }),
    );
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 1);
    let stopped_list = handler
        .list_stand_in_settings(json!({"userId": 52}))
        .await
        .unwrap();
    assert_eq!(stopped_list["items"], json!([]));

    // Cloud account lookup failures must not be treated as authorization for stale local roles.
    *assistant_state.lock().unwrap() = (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        json!({"detail": "backend failure"}),
    );
    let lookup_error = handler
        .list_stand_in_settings(json!({"userId": 52}))
        .await
        .unwrap_err();
    assert_eq!(lookup_error.code, "cloud_request_failed");
    server.abort();
}

#[tokio::test]
async fn redirected_secondary_role_keeps_polling_for_existing_bound_issue_only() {
    let event_polls = Arc::new(AtomicUsize::new(0));
    let observed_polls = event_polls.clone();
    let assistant_state = Arc::new(Mutex::new(json!({
        "assistant": {
            "revision": "rev-1",
            "retiredRoleIds": [],
            "definitions": [
                {
                    "roleId": "@primary",
                    "bot": {
                        "metadata": {"name": "primary", "namespace": "personal-assistant"},
                        "spec": {"execution_policy": {"mode": "fixed", "environment_id": "mac"}}
                    },
                    "ghost": {"spec": {"systemPrompt": ""}}
                },
                {
                    "roleId": "reviewer",
                    "bot": {
                        "metadata": {"name": "reviewer", "namespace": "personal-assistant"},
                        "spec": {"execution_policy": {"mode": "fixed", "environment_id": "remote-exec"}}
                    },
                    "ghost": {"spec": {"systemPrompt": ""}}
                }
            ]
        }
    })));
    let state_for_route = assistant_state.clone();
    let router = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id": 52})) }))
        .route(
            "/api/v1/personal-assistant",
            get(move || {
                let body = state_for_route.lock().unwrap().clone();
                async move { Json(body) }
            }),
        )
        .route(
            "/api/v1/stand-in-issue-events",
            get(move || {
                observed_polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async { Json(json!({"events": [], "cursor": 0, "has_more": false})) }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime-index.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend,
        auth_token: "test".into(),
        authenticated_user_id: Some(52),
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["roles"] = json!([
        {
            "id": "reviewer",
            "name": "Reviewer",
            "enabled": true,
            "prompt": "Review PRs",
            "executionDeviceId": "remote-exec",
            "version": 2,
            "tags": [],
            "collaboration": {
                "enabled": true,
                "allProjects": false,
                "projects": [{"id": "proj-1", "store": "cloud"}],
                "excludedProjects": [],
                "tags": [],
                "policy": {"automatic": true, "askBeforeAct": false}
            }
        }
    ]);
    store
        .save_personal_stand_in(52, "mac", settings.clone())
        .unwrap();

    // Without an existing local task, the redirected role does not poll or list projects.
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(
        handler
            .list_stand_in_settings(json!({"userId": 52}))
            .await
            .unwrap()["items"],
        json!([])
    );

    // With an existing unarchived cloud stand-in task, this device keeps polling and allows
    // continuation for that Issue, while excluding new Issues and sidebar badges.
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "stand-in-issue-existing".into(),
        status: "done".into(),
        runtime_handle: json!({
            "origin": {
                "type": "issue_dispatch",
                "initiatedBy": "stand_in",
                "userId": 52,
                "standInId": "reviewer",
                "projectStore": "cloud",
                "cloudProjectId": "proj-1",
                "loopItemId": "ISSUE-1"
            }
        }),
        ..RuntimeTaskLink::default()
    });
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(
        handler
            .list_stand_in_settings(json!({"userId": 52}))
            .await
            .unwrap()["items"],
        json!([])
    );
    let existing_configs = handler
        .cloud_issue_intake_configs(
            std::slice::from_ref(&settings),
            52,
            "proj-1",
            "ISSUE-1",
            IssueIntakeTrigger::Mention,
        )
        .await
        .unwrap();
    assert_eq!(existing_configs.len(), 1);
    assert_eq!(existing_configs[0]["id"], "reviewer");
    let new_issue_configs = handler
        .cloud_issue_intake_configs(
            std::slice::from_ref(&settings),
            52,
            "proj-1",
            "ISSUE-2",
            IssueIntakeTrigger::Mention,
        )
        .await
        .unwrap();
    assert!(new_issue_configs.is_empty());

    // Even when local executionDeviceId is stale ("mac") after cloud placement moved the role
    // to remote-exec, continuation remains allowed for the existing bound Issue only.
    let mut stale_local = settings.clone();
    stale_local["roles"][0]["executionDeviceId"] = json!("mac");
    let stale_existing = handler
        .cloud_issue_intake_configs(
            std::slice::from_ref(&stale_local),
            52,
            "proj-1",
            "ISSUE-1",
            IssueIntakeTrigger::Mention,
        )
        .await
        .unwrap();
    assert_eq!(stale_existing.len(), 1);
    assert_eq!(stale_existing[0]["id"], "reviewer");
    let stale_new = handler
        .cloud_issue_intake_configs(
            std::slice::from_ref(&stale_local),
            52,
            "proj-1",
            "ISSUE-2",
            IssueIntakeTrigger::Mention,
        )
        .await
        .unwrap();
    assert!(stale_new.is_empty());

    // Stop intent suppresses continuation polling immediately.
    *assistant_state.lock().unwrap() = json!({
        "assistant": {
            "revision": "rev-2",
            "retiredRoleIds": [],
            "stopIntents": [{"deviceId": "mac", "requestId": "stop-1"}],
            "definitions": [
                {
                    "roleId": "@primary",
                    "bot": {
                        "metadata": {"name": "primary", "namespace": "personal-assistant"},
                        "spec": {"execution_policy": {"mode": "fixed", "environment_id": "mac"}}
                    },
                    "ghost": {"spec": {"systemPrompt": ""}}
                }
            ]
        }
    });
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(event_polls.load(std::sync::atomic::Ordering::SeqCst), 1);
    server.abort();
}
