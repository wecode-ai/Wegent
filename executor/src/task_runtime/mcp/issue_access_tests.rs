// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_runtime::{LocalTaskStore, TaskCreate, TaskProviderKind};

fn personal_issue_grant(project_id: &str, item_id: &str) -> SpaceContextGrant {
    SpaceContextGrant {
        version: 1,
        task_id: "personal-task".to_owned(),
        space_id: Some(project_id.to_owned()),
        item_id: Some(item_id.to_owned()),
        device_id: Some("device-1".to_owned()),
        expires_at_unix: Local::now().timestamp() + 60,
        ..SpaceContextGrant::default()
    }
}

fn result_value(result: Value) -> Value {
    assert_eq!(result["isError"], false, "{result}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn unbound_discovery_fetches_backend_data_only_on_explicit_tool_call() {
    use axum::{routing::get, Json, Router};
    use std::sync::atomic::AtomicUsize;

    let reads = Arc::new(AtomicUsize::new(0));
    let counter = reads.clone();
    let app = Router::new().route(
        "/api/v1/cloud-projects",
        get(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Json(json!({"items": [{"id": "12", "name": "Authorized project"}]}))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let mut context = SpaceMcpRequestContext::new(None, Some(url), Some("unit-test-token".into()));
    context.current_device_id = Some("unit-test-device".into());

    for method in ["initialize", "tools/list"] {
        let response =
            handle_request_with_context(&runtime, &json!({"id":1, "method":method}), &context)
                .await
                .unwrap()
                .into_value();
        assert!(response.get("error").is_none());
        if method == "tools/list" {
            assert!(response["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "list_spaces"));
        }
    }
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], false);
    assert_eq!(reads.load(Ordering::SeqCst), 0);

    let projects = result_value(
        call_tool_with_runtime_context(&runtime, "list_spaces", json!({}), &context).await,
    );
    // Local spaces can precede backend spaces when a device identity is available.
    let backend_projects = projects["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|project| project["space"]["project_store"] == "backend")
        .collect::<Vec<_>>();
    assert_eq!(backend_projects.len(), 1);
    assert_eq!(backend_projects[0]["id"], "12");
    assert_eq!(backend_projects[0]["space"]["space_id"], "12");
    assert_eq!(backend_projects[0]["name"], "Authorized project");
    assert_eq!(projects["coverage"]["complete"], true);
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn personal_issue_task_operates_on_another_local_issue_without_rebinding() {
    assert_local_issue_access(false).await;
}

#[tokio::test]
async fn personal_issue_task_operates_on_another_local_project_without_rebinding() {
    assert_local_issue_access(true).await;
}

async fn assert_local_issue_access(cross_project: bool) {
    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Issue access".to_owned(),
            project_key: Some("ACCESS".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let other_project = store
        .create_project(ProjectCreate {
            name: "Other project".to_owned(),
            project_key: Some("OTHER".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let target_project = if cross_project {
        &other_project
    } else {
        &project
    };
    let runtime = TaskRuntime::new(store).unwrap();
    let mut items = Vec::new();
    for (project_id, title) in [
        (&project.id, "Source Issue"),
        (&target_project.id, "Target Issue"),
    ] {
        items.push(
            runtime
                .create_task(
                    project_id,
                    TaskCreate {
                        milestone_id: None,
                        title: title.to_owned(),
                        description: String::new(),
                        status: "inbox".to_owned(),
                        priority: "none".to_owned(),
                        parent_id: None,
                        tags: Vec::new(),
                        assignee_user_id: None,
                        assignee_agent_id: None,
                        assignee_group_id: None,
                        workflow: None,
                    },
                )
                .await
                .unwrap(),
        );
    }
    let source = &items[0];
    let target = &items[1];
    let context = SpaceMcpRequestContext::new(
        Some(personal_issue_grant(&project.id, &source.id)),
        None,
        None,
    );

    let read = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "get_board_item",
            json!({"space_id": target_project.id, "item_id": target.id}),
            &context,
        )
        .await,
    );
    assert_eq!(read["id"], target.id);
    let updated = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "update_board_item",
            json!({
                "space_id": target_project.id,
                "item_id": target.id,
                "item": {"version": read["version"], "title": "Updated target"}
            }),
            &context,
        )
        .await,
    );
    assert_eq!(updated["id"], target.id);
    assert_eq!(updated["title"], "Updated target");
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["item_id"], source.id);
    assert_eq!(current["item"]["title"], "Source Issue");
    assert_eq!(current["item"]["version"], source.version);
    assert_eq!(
        current["space_ref"],
        json!({
            "project_store": "local", "space_id": project.id, "device_id": "device-1",
        })
    );
    let mut executor_context = context.clone();
    let grant = executor_context.grant.as_mut().unwrap();
    grant.role = Some(SpaceContextRole::Executor);
    grant.categories = context::role_categories(SpaceContextRole::Executor)
        .iter()
        .copied()
        .collect();
    let bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "get_current_context",
            json!({}),
            &executor_context,
        )
        .await,
    );
    let detail = result_value(
        call_tool_with_runtime_context(&runtime, "batch_get_board_items",
            json!({"items":[{"request_id":"bound","target":{"space":bound["space_ref"],"item_id":bound["item_id"]}}]}),
            &executor_context).await,
    );
    assert_eq!(detail["results"][0]["state"], "succeeded");
    assert_eq!(detail["results"][0]["result"]["item"]["id"], source.id);
    let discovery =
        call_tool_with_runtime_context(&runtime, "list_spaces", json!({}), &executor_context).await;
    assert_eq!(discovery["isError"], true);
}

#[tokio::test]
async fn personal_issue_task_routes_cloud_issue_targets_and_preserves_permission_errors() {
    assert_cloud_issue_access("12").await;
}

#[tokio::test]
async fn personal_issue_task_routes_other_cloud_projects_and_preserves_permission_errors() {
    assert_cloud_issue_access("34").await;
}

async fn assert_cloud_issue_access(target_project_id: &'static str) {
    use axum::{
        extract::{Json, Path as AxumPath},
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Router,
    };

    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/api/v1/loop-items/{item_id}",
            get(
                move |headers: HeaderMap, AxumPath(item_id): AxumPath<String>| async move {
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                    if item_id == "PRIVATE-3" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({"detail": "Issue access denied"})),
                        );
                    }
                    let project_id = if item_id == "ISSUE-1" {
                        "12"
                    } else {
                        target_project_id
                    };
                    (StatusCode::OK, Json(json!({
                        "id": item_id, "cloud_project_id": project_id, "version": 1
                    })))
                },
            )
            .patch(
                move |headers: HeaderMap,
                 AxumPath(item_id): AxumPath<String>,
                 Json(body): Json<Value>| async move {
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                    if item_id == "READ-ONLY-4" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({"detail": "Issue write access denied"})),
                        );
                    }
                    if item_id == "AUTOMATION-10" {
                        assert_eq!(body["version"], json!(3.0));
                        return (StatusCode::CONFLICT, Json(json!({"detail":{
                            "code":"automation_selection_required",
                            "candidates":[{"id":"a","description":"x".repeat(65536)},{"id":"b"}]
                        }})));
                    }
                    if item_id == "AUTOMATION-8" || item_id == "AUTOMATION-9" {
                        let code = if item_id == "AUTOMATION-8" {
                            "automation_selection_required"
                        } else {
                            "automation_selection_stale"
                        };
                        return (StatusCode::CONFLICT, Json(json!({"detail":{
                            "code":code,"candidates":[{"id":"a"},{"id":"b"}],"retryable":true
                        }})));
                    }
                    if item_id == "STALE-5" {
                        return (StatusCode::CONFLICT, Json(json!({"detail":"TODO changed"})));
                    }
                    if item_id == "EXPIRED-6" {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"detail":"private-input"})));
                    }
                    if item_id == "INVALID-7" {
                        return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({
                            "detail":"Request parameter validation failed",
                            "errors":[{"loc":["body","version"],"type":"missing",
                                       "msg":"private-input","input":{"title":"private-input"}}]
                        })));
                    }
                    assert_eq!(body, json!({"version": 1, "title": "Updated target"}));
                    (StatusCode::OK, Json(json!({
                        "id": item_id, "cloud_project_id": target_project_id,
                        "title": body["title"], "version": 2
                    })))
                },
            ),
        )
        .route(
            "/api/v1/loop-items/ISSUE-2/collaborators",
            post(|headers: HeaderMap, axum::extract::Query(query): axum::extract::Query<BTreeMap<String,String>>, Json(body): Json<Value>| async move {
                assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                assert_eq!(query["project_id"], "99");
                assert_eq!(body, json!({"user_id":7}));
                (StatusCode::NOT_FOUND, "TODO not found")
            }),
        )
        .route(
            &format!("/api/v1/cloud-projects/{target_project_id}/loop-items/{{item_id}}/activity-comments"),
            post(
                |headers: HeaderMap,
                 AxumPath(item_id): AxumPath<String>,
                 Json(body): Json<Value>| async move {
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                    assert_eq!(item_id, "ISSUE-2");
                    assert_eq!(body, json!({"body": "Related work completed", "mentions": []}));
                    Json(json!({"id": "comment-1", "body": body["body"]}))
                },
            ),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let context = SpaceMcpRequestContext::new(
        Some(personal_issue_grant("12", "ISSUE-1")),
        Some(url),
        Some("unit-token".to_owned()),
    );

    let read = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "get_board_item",
            json!({"space_id": target_project_id, "item_id": "ISSUE-2"}),
            &context,
        )
        .await,
    );
    assert_eq!(read["id"], "ISSUE-2");
    assert_eq!(read["cloud_project_id"], target_project_id);
    let invalid = call_tool_with_runtime_context(
        &runtime,
        "update_board_item",
        json!({"space_id":target_project_id,"item_id":"ISSUE-2",
            "item":{"version":read["version"],"resource_participants":[{"user_id":7}]}}),
        &context,
    )
    .await;
    assert_eq!(invalid["isError"], true);
    let guidance = invalid["content"][0]["text"].as_str().unwrap();
    assert!(guidance.contains(collaborators::ADD));
    assert!(guidance.contains(collaborators::LIST));
    let wrong_project = call_tool_with_runtime_context(
        &runtime,
        collaborators::ADD,
        json!({"space_id":"99","item_id":"ISSUE-2","user_id":7}),
        &context,
    )
    .await;
    assert_eq!(wrong_project["isError"], true);
    assert!(wrong_project["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("TODO not found"));
    let updated = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "update_board_item",
            json!({"space_id": target_project_id, "item_id": "ISSUE-2", "item": {"version": read["version"], "title": "Updated target"}}),
            &context,
        )
        .await,
    );
    assert_eq!(updated["id"], "ISSUE-2");
    assert_eq!(updated["version"], 2);
    for (id, code) in [
        ("AUTOMATION-8", "automation_selection_required"),
        ("AUTOMATION-9", "automation_selection_stale"),
    ] {
        let result = result_value(
            call_tool_with_runtime_context(
                &runtime,
                "update_board_item",
                json!({"space_id":target_project_id,"item_id":id,"item":{"version":1}}),
                &context,
            )
            .await,
        );
        assert_eq!(
            result,
            json!({"error":{
                "code":code,"candidates":[{"id":"a"},{"id":"b"}],"retryable":false
            }})
        );
    }
    let large = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "update_board_item",
            json!({"space_id":target_project_id,"item_id":"AUTOMATION-10","item":{"version":3.0}}),
            &context,
        )
        .await,
    );
    assert_eq!(large["error"]["code"], "automation_selection_required");
    assert_eq!(large["error"]["candidates"][0]["id"], "a");
    assert_eq!(
        large["error"]["candidates"][0]["description"],
        "x".repeat(65536)
    );
    assert_eq!(large["error"]["candidates"][1]["id"], "b");
    assert_eq!(large["error"]["retryable"], false);
    for (id, item, hint) in [
        (
            "ISSUE-2",
            json!({"status":"pending"}),
            "Missing item.version",
        ),
        ("ISSUE-2", json!({"version":0}), "integer >= 1"),
        ("STALE-5", json!({"version":1}), "review changes"),
        ("EXPIRED-6", json!({"version":1}), "Authentication failed"),
        ("INVALID-7", json!({"version":1}), "Missing item.version"),
    ] {
        let failed = call_tool_with_runtime_context(
            &runtime,
            "update_board_item",
            json!({"space_id":target_project_id,"item_id":id,"item":item}),
            &context,
        )
        .await;
        assert_eq!(failed["isError"], true);
        let message = failed["content"][0]["text"].as_str().unwrap();
        assert!(message.contains(hint), "{message}");
        assert!(!message.contains("private-input"));
    }
    assert_eq!(updated["cloud_project_id"], target_project_id);
    assert_eq!(updated["title"], "Updated target");
    let comment = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "add_board_item_comment",
            json!({"space_id": target_project_id, "item_id": "ISSUE-2", "body": "Related work completed"}),
            &context,
        )
        .await,
    );
    assert_eq!(comment["id"], "comment-1");

    let denied = call_tool_with_runtime_context(
        &runtime,
        "get_board_item",
        json!({"space_id": target_project_id, "item_id": "PRIVATE-3"}),
        &context,
    )
    .await;
    assert_eq!(denied["isError"], true);
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Issue access denied"));
    let denied_write = call_tool_with_runtime_context(
        &runtime,
        "update_board_item",
        json!({"space_id": target_project_id, "item_id": "READ-ONLY-4", "item": {"version": 1, "title": "Denied"}}),
        &context,
    )
    .await;
    assert_eq!(denied_write["isError"], true);
    assert!(denied_write["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Issue write access denied"));
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "ISSUE-1");
    assert_eq!(current["item"]["id"], "ISSUE-1");
    assert_eq!(current["item"]["cloud_project_id"], "12");
    assert_eq!(
        current["space_ref"],
        json!({"project_store":"backend","space_id":"12"})
    );
    server.abort();
}
