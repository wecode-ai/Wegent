// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_runtime::{LocalTaskStore, LoopItem, TaskCreate, TaskProviderKind};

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

#[tokio::test]
async fn personal_issue_creation_retains_links_and_only_unlinks_the_requested_target() {
    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let system = store
        .ensure_default_work_item_binding("mac", "mine", "Work", "")
        .unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Work".into(),
            project_key: Some("DEV".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let request = ExecutionRequest {
        device_id: Some("mac".into()),
        extra: serde_json::Map::from_iter([
            ("runtimeDeviceId".into(), json!("mac")),
            ("runtimeLocalTaskId".into(), json!("mine")),
            ("runtimeTaskTitle".into(), json!("Work")),
        ]),
        ..Default::default()
    };
    let mut context = project_space_request_context(&request).unwrap();
    context.backend_url = None;
    context.auth_token = None;
    let (tx, mut events) = tokio::sync::broadcast::channel(8);
    context.set_event_sender(Some(tx));
    let invoke = |name, args| call_tool_with_context(&runtime, name, args, &context);
    let space = json!({"project_store":"local","space_id":project.id,"device_id":"mac"});
    let first = result_value(
        invoke(
            "create_board_item",
            json!({"space_id":project.id,"item":{"title":"One"},"link_current_task":false}),
        )
        .await,
    );
    assert_eq!(
        result_value(invoke("get_current_context", json!({})).await)["bound"],
        false
    );
    let target = |issue: &Value| json!({"space":space,"item_id":issue["id"]});
    let link = |args| invoke(task_link::NAME, args);
    let visible = |ctx| {
        visible_tools(ctx)
            .iter()
            .any(|t| t["name"] == task_link::NAME)
    };
    assert!(visible(&context));
    let mut scoped = context.clone();
    scoped.grant = Some(SpaceContextGrant {
        role: Some(SpaceContextRole::Manager),
        ..Default::default()
    });
    assert!(!visible(&scoped));
    assert_eq!(
        call_tool_with_context(&runtime, task_link::NAME, target(&first), &scoped).await["isError"],
        true
    );
    let mut spoofed = target(&first);
    spoofed["task_id"] = json!("someone-else");
    assert_eq!(link(spoofed).await["isError"], true);
    assert!(events.try_recv().is_err());

    assert_eq!(result_value(link(target(&first)).await)["state"], "linked");
    let event = events.try_recv().unwrap();
    assert_eq!(event["event"], "project.task.linked");
    assert_eq!(event["payload"]["taskId"], "mine");
    assert_eq!(event["payload"]["itemId"], first["id"]);
    assert_eq!(
        result_value(link(target(&first)).await)["state"],
        "already_linked"
    );
    assert!(events.try_recv().is_err());
    let read = || invoke("get_current_context", json!({}));
    let second = result_value(
        invoke(
            "create_board_item",
            json!({"space_id":project.id,"item":{"title":"Two"}}),
        )
        .await,
    );
    assert_eq!(second["current_task_link"]["state"], "linked");
    assert_eq!(
        events.try_recv().unwrap()["payload"]["itemId"],
        second["id"]
    );
    let after = result_value(read().await);
    assert_eq!(after["item_id"], second["id"]);
    assert_eq!(after["item"]["version"], second["version"]);
    assert_eq!(after["item"]["status"], second["status"]);
    assert_eq!(
        after["item"]["assignee_user_id"],
        second["assignee_user_id"]
    );
    let count = |issue: &Value| {
        runtime
            .list_task_bindings(issue["id"].as_str().unwrap())
            .unwrap()
            .len()
    };
    assert_eq!((count(&first), count(&second)), (1, 1));
    let unlink = |issue: &Value| invoke(task_link::UNLINK, target(issue));
    assert_eq!(
        call_tool_with_context(&runtime, task_link::UNLINK, target(&first), &scoped).await
            ["isError"],
        true
    );
    let mut spoofed = target(&first);
    spoofed["task_id"] = json!("another");
    assert_eq!(invoke(task_link::UNLINK, spoofed).await["isError"], true);
    assert_eq!((count(&first), count(&second)), (1, 1));
    assert_eq!(result_value(unlink(&second).await)["state"], "unlinked");
    let removed = events.try_recv().unwrap();
    assert_eq!(removed["event"], "project.task.unlinked");
    assert!(removed["payload"]["selectedProject"].is_null());
    assert_eq!(result_value(read().await)["bound"], false);
    assert_eq!((count(&first), count(&second)), (1, 0));
    assert_eq!(result_value(link(target(&first)).await)["state"], "linked");
    assert_eq!(events.try_recv().unwrap()["event"], "project.task.linked");
    assert_eq!(result_value(read().await)["item_id"], first["id"]);
    assert_eq!(count(&first), 1);
    assert_eq!(result_value(link(target(&second)).await)["state"], "linked");
    assert_eq!(events.try_recv().unwrap()["event"], "project.task.linked");
    assert_eq!(result_value(unlink(&first).await)["state"], "unlinked");
    assert_eq!(
        events.try_recv().unwrap()["payload"]["selectedProject"],
        json!({"projectId":project.id,"projectStore":"local"})
    );
    assert_eq!(result_value(read().await)["item_id"], second["id"]);
    assert_eq!((count(&first), count(&second)), (0, 1));
    assert_eq!(result_value(unlink(&second).await)["state"], "unlinked");
    assert!(events.try_recv().unwrap()["payload"]["selectedProject"].is_null());
    assert_eq!(result_value(read().await)["bound"], false);
    assert_eq!(
        runtime.find_system_task_binding("mac", "mine").unwrap().id,
        system.id
    );

    let mut original = request.clone();
    original.extra.insert(
        "origin".into(),
        json!({"projectStore":"local","cloudProjectId":project.id,"loopItemId": first["id"]}),
    );
    let original = project_space_request_context(&original).unwrap();
    let call = |name, args| call_tool_with_context(&runtime, name, args, &original);
    let initial = result_value(call("get_current_context", json!({})).await);
    assert_eq!(initial["item_id"], first["id"]);
    // Removing an unrelated link keeps the grant. Removing the explicit
    // selection must never make that old grant the default again.
    result_value(call(task_link::UNLINK, target(&second)).await);
    assert_eq!(
        result_value(call("get_current_context", json!({})).await)["item_id"],
        first["id"]
    );
    for _ in 0..2 {
        result_value(call(task_link::NAME, target(&second)).await);
        result_value(call(task_link::UNLINK, target(&second)).await);
        assert_eq!(
            result_value(call("get_current_context", json!({})).await)["bound"],
            false
        );
    }

    // The first session stays cleared while the other session selects an Issue.
    // Removing a retained link must still publish the task's actual selection.
    result_value(call(task_link::NAME, target(&first)).await);
    result_value(call(task_link::NAME, target(&second)).await);
    result_value(unlink(&first).await);
    let removed = events.try_recv().unwrap();
    assert_eq!(removed["event"], "project.task.unlinked");
    assert_eq!(removed["payload"]["itemId"], first["id"]);
    assert_eq!(
        removed["payload"]["selectedProject"],
        json!({"projectId":project.id,"projectStore":"local"})
    );
    assert_eq!(result_value(read().await)["bound"], false);
    assert_eq!(
        result_value(call("get_current_context", json!({})).await)["item_id"],
        second["id"]
    );
    assert_eq!((count(&first), count(&second)), (0, 1));
}

#[tokio::test]
async fn cloud_task_link_uses_the_callers_address_and_reads_the_stored_issue() {
    exercise_cloud_unlink(None, None).await;
}

#[tokio::test]
async fn cloud_unlink_preserves_newer_explicit_selections_after_a_lost_receipt() {
    exercise_cloud_unlink(Some(true), Some("DEV-10")).await;
    exercise_cloud_unlink(Some(true), Some("")).await;
    exercise_cloud_unlink(Some(false), Some("DEV-10")).await;
}

#[tokio::test]
async fn cloud_unlink_recovers_a_lost_response_without_repeating_a_committed_delete() {
    exercise_cloud_unlink(Some(true), None).await;
    exercise_cloud_unlink(Some(false), None).await;
}

async fn exercise_cloud_unlink(lost_commit: Option<bool>, replacement_item: Option<&str>) {
    let replaced = replacement_item.is_some();
    use axum::{
        extract::Query,
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    let task_id = if replaced {
        "replacement"
    } else if lost_commit.is_some() {
        "missing"
    } else {
        "mine"
    };
    let linked = Arc::new(AtomicBool::new(false));
    let deleted = Arc::new(AtomicBool::new(false));
    let stale = deleted.clone();
    let committed = Arc::new(tokio::sync::Notify::new());
    let receipt = Arc::new(tokio::sync::Notify::new());
    let notify = committed.clone();
    let release = receipt.clone();
    let saved = json!({"id":"link-1","cloud_project_id":"42","loop_item_id":"DEV-8"});
    let read = linked.clone();
    let changed = Arc::new(AtomicBool::new(false));
    let replacement = changed.clone();
    let latest = json!({"id":"link-2","cloud_project_id":"43","loop_item_id":replacement_item.filter(|item| !item.is_empty())});
    let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let deletes = attempts.clone();
    let original = saved.clone();
    let removed = deleted.clone();
    let reselected = changed.clone();
    let visible = latest.clone();
    let write = linked.clone();
    let row = saved.clone();
    let app = Router::new()
        .route(
            "/api/v1/runtime-tasks/cloud-context",
            get(move || {
                let mut row = row.clone();
                let found = read.load(Ordering::SeqCst);
                if replacement.load(Ordering::SeqCst) {
                    row = visible.clone();
                }
                async move {
                    if !found {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(json!({"detail":"Cloud context not found"})),
                        );
                    }
                    if !row["loop_item_id"].is_null() {
                        row["loop_item"] = json!({"id":row["loop_item_id"],"title":"Stored Issue"});
                    }
                    (StatusCode::OK, Json(row))
                }
            }),
        )
        .route(
            "/api/v1/runtime-tasks/cloud-selection",
            get(move |Query(query): Query<BTreeMap<String, String>>| {
                let retained = !removed.load(Ordering::SeqCst);
                let has_replacement = reselected.load(Ordering::SeqCst);
                let expected_original =
                    query.get("expected_binding_id").map(String::as_str) == original["id"].as_str();
                let current = if has_replacement {
                    Some(latest.clone())
                } else {
                    retained.then(|| original.clone())
                };
                async move {
                    // A new selection alone does not prove the previous link was deleted.
                    if retained && has_replacement && expected_original {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({"detail":"Task binding changed"})),
                        );
                    }
                    (StatusCode::OK, Json(json!({"current":current})))
                }
            }),
        )
        .route(
            "/api/v1/loop-items/DEV-8/tasks",
            post(move |Json(body): Json<Value>| {
                let write = write.clone();
                let stale = stale.clone();
                let saved = saved.clone();
                async move {
                    assert_eq!(body["device_id"], "mac");
                    assert_eq!(body["task_id"], task_id);
                    assert_eq!(body["expectedProjectId"], "42");
                    let existing = write.swap(true, Ordering::SeqCst);
                    assert_eq!(
                        body["expectedBindingId"],
                        if existing { "link-1" } else { "" }
                    );
                    if stale.load(Ordering::SeqCst) {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({"detail":"Binding changed"})),
                        );
                    }
                    (StatusCode::OK, Json(saved))
                }
            })
            .delete(move |Json(body): Json<Value>| async move {
                assert_eq!(body["expectedBindingId"], "link-1");
                if let (0, Some(commit)) = (deletes.fetch_add(1, Ordering::SeqCst), lost_commit) {
                    deleted.store(commit, Ordering::SeqCst);
                    // The caller gets a truncated successful receipt, with an unknown outcome.
                    return Json(Value::Null);
                }
                if deleted.swap(true, Ordering::SeqCst) {
                    return Json(json!({"detail":"Already deleted"}));
                }
                notify.notify_one();
                release.notified().await;
                // Leave the read replica stale after committing the deletion.
                Json(json!({"current":null}))
            }),
        )
        .route(
            "/api/v1/loop-items/DEV-9/tasks",
            post(|| async { StatusCode::FORBIDDEN }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = ExecutionRequest {
        backend_url: Some(format!("http://{}", listener.local_addr().unwrap())),
        auth_token: Some("unit-token".into()),
        device_id: Some("mac".into()),
        extra: serde_json::Map::from_iter([
            ("runtimeDeviceId".into(), json!("mac")),
            ("runtimeLocalTaskId".into(), json!(task_id)),
        ]),
        ..Default::default()
    };
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let mut context = project_space_request_context(&request).unwrap();
    let (tx, _) = tokio::sync::broadcast::channel(8);
    context.set_event_sender(Some(tx.clone()));
    let invoke = |name, args| call_tool_with_context(&runtime, name, args, &context);
    let project = runtime
        .stand_in_store()
        .create_project(ProjectCreate {
            name: "Local".into(),
            project_key: Some("LOCAL".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let local = result_value(
        invoke(
            "create_board_item",
            json!({"space_id":project.id,"item":{"title":"Local Issue"}}),
        )
        .await,
    );
    assert_eq!(local["current_task_link"]["state"], "linked");
    let target = json!({"space":{"project_store":"local","device_id":"mac","space_id":project.id},"item_id":local["id"]});
    let mut args = json!({"space":{"project_store":"backend","space_id":"42"},"item_id":"DEV-8"});
    assert_eq!(
        result_value(invoke(task_link::NAME, args.clone()).await)["state"],
        "linked"
    );
    args["item_id"] = json!("DEV-9");
    let denied = invoke(task_link::NAME, args).await;
    assert_eq!(denied["isError"], true);
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("403"));
    let read = result_value(invoke("get_current_context", json!({})).await);
    assert_eq!(read["item_id"], "DEV-8");
    assert_eq!(read["item"]["title"], "Stored Issue");
    assert!(matches!(
        runtime.find_user_task_binding("mac", task_id),
        Err(crate::task_runtime::TaskRuntimeError::TaskNotFound)
    ));
    assert_eq!(
        result_value(invoke(task_link::UNLINK, target.clone()).await)["state"],
        "unlinked"
    );
    assert_eq!(
        result_value(invoke("get_current_context", json!({})).await)["item_id"],
        "DEV-8"
    );
    assert_eq!(
        result_value(invoke(task_link::NAME, target.clone()).await)["state"],
        "linked"
    );
    let cloud = json!({"space":{"project_store":"backend","space_id":"42"},"item_id":"DEV-8"});
    assert_eq!(
        result_value(invoke(task_link::NAME, cloud.clone()).await)["state"],
        "linked"
    );
    if lost_commit.is_none() {
        for _ in 0..2 {
            result_value(invoke(task_link::NAME, target.clone()).await);
            result_value(invoke(task_link::UNLINK, target.clone()).await);
            assert_eq!(
                result_value(invoke("get_current_context", json!({})).await)["bound"],
                false
            );
            // The cloud link still exists, but only explicit selection should activate it.
            assert_eq!(
                result_value(invoke(task_link::NAME, cloud.clone()).await)["state"],
                "linked"
            );
        }
        result_value(invoke(task_link::NAME, target.clone()).await);
        result_value(invoke(task_link::NAME, cloud.clone()).await);
    }
    // The replica has not seen the most recent bind. Only the writer knows what survives.
    linked.store(false, Ordering::SeqCst);
    let mut events = tx.subscribe();
    if let Some(committed) = lost_commit {
        assert_eq!(
            invoke(task_link::UNLINK, cloud.clone()).await["isError"],
            true
        );
        assert!(events.try_recv().is_err());
        assert!(matches!(
            runtime.find_user_task_binding("mac", task_id),
            Err(crate::task_runtime::TaskRuntimeError::TaskNotFound)
        ));
        // Another writer may select a new Issue before the client verifies the delete.
        changed.store(replaced, Ordering::SeqCst);
        receipt.notify_one();
        let retry = invoke(task_link::UNLINK, cloud).await;
        if replaced && !committed {
            // The old link is retained, so the writer cannot confirm its removal.
            assert_eq!(retry["isError"], true, "{retry}");
            assert!(retry["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("409"));
            assert_eq!(attempts.load(Ordering::SeqCst), 1);
            assert!(events.try_recv().is_err());
            server.abort();
            return;
        }
        assert_eq!(result_value(retry)["state"], "unlinked");
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            if committed { 1 } else { 2 }
        );
        let event = events.try_recv().unwrap();
        assert_eq!(event["event"], "project.task.unlinked");
        assert!(matches!(
            runtime.find_user_task_binding("mac", task_id),
            Err(crate::task_runtime::TaskRuntimeError::TaskNotFound)
        ));
        assert_eq!(
            runtime
                .list_task_bindings(local["id"].as_str().unwrap())
                .unwrap()
                .len(),
            1
        );
        if replaced {
            assert_eq!(event["payload"]["selectedProject"]["projectId"], "43");
            linked.store(true, Ordering::SeqCst);
            let read = result_value(invoke("get_current_context", json!({})).await);
            if replacement_item == Some("") {
                assert_eq!(read, json!({"bound":false,"space_id":"43","item_id":null}));
            } else {
                assert_eq!(read["item_id"], "DEV-10");
            }
        } else {
            assert!(event["payload"]["selectedProject"].is_null());
            assert_eq!(
                result_value(invoke("get_current_context", json!({})).await)["bound"],
                false
            );
        }
        server.abort();
        return;
    }
    // A second session must wait for the unlink to finish. Only that explicit
    // selection can make the retained local Issue current again.
    let second = project_space_request_context(&request).unwrap();
    let (removed, selected) = tokio::join!(invoke(task_link::UNLINK, cloud.clone()), async {
        committed.notified().await;
        let select = call_tool_with_context(&runtime, task_link::NAME, target, &second);
        tokio::pin!(select);
        tokio::select! {
            biased;
            _ = &mut select => panic!("selection overtook the pending unlink"),
            _ = std::future::ready(()) => receipt.notify_one(),
        }
        select.await
    });
    assert_eq!(result_value(removed)["state"], "unlinked");
    let event = events.try_recv().unwrap();
    assert_eq!(event["event"], "project.task.unlinked");
    assert!(event["payload"]["selectedProject"].is_null());
    assert_eq!(result_value(selected)["state"], "linked");
    assert_eq!(
        result_value(invoke("get_current_context", json!({})).await)["bound"],
        false
    );
    let read_second =
        || call_tool_with_context(&runtime, "get_current_context", json!({}), &second);
    assert_eq!(result_value(read_second().await)["item_id"], local["id"]);
    linked.store(true, Ordering::SeqCst);
    assert_eq!(invoke(task_link::NAME, cloud).await["isError"], true);
    assert_eq!(result_value(read_second().await)["item_id"], local["id"]);
    assert_eq!(
        result_value(invoke("get_current_context", json!({})).await)["bound"],
        false
    );
    server.abort();
}

#[tokio::test]
async fn local_conversation_binding_is_idempotent_and_requires_confirmation_to_replace() {
    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Conversation binding".to_owned(),
            project_key: Some("BIND".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let mut issues = Vec::new();
    for title in ["First Issue", "Second Issue"] {
        issues.push(
            runtime
                .create_task(
                    &project.id,
                    TaskCreate {
                        milestone_id: None,
                        title: title.to_owned(),
                        description: String::new(),
                        status: "pending".to_owned(),
                        priority: "high".to_owned(),
                        parent_id: None,
                        tags: Vec::new(),
                        assignee_user_id: Some(7),
                        assignee_agent_id: None,
                        assignee_group_id: None,
                        workflow: None,
                    },
                )
                .await
                .unwrap(),
        );
    }
    let first = &issues[0];
    let second = &issues[1];
    let (sender, mut events) = tokio::sync::broadcast::channel(8);
    let mut context = SpaceMcpRequestContext::new(None, None, None);
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());
    context.set_event_sender(Some(sender));

    let unbound = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(unbound["bound"], false);

    let bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": first.id}),
            &context,
        )
        .await,
    );
    assert_eq!(bound["bound"], true);
    assert_eq!(bound["verified"], true);
    assert_eq!(bound["already_bound"], false);
    assert_eq!(bound["replaced"], false);
    assert_eq!(bound["space_id"], project.id);
    assert_eq!(bound["item_id"], first.id);
    assert_eq!(bound["item"]["status"], "pending");
    assert_eq!(bound["item"]["assignee_user_id"], 7);
    assert_eq!(bound["effects"]["created_task"], false);
    assert_eq!(bound["effects"]["created_issue"], false);
    assert_eq!(bound["effects"]["started_execution"], false);
    assert_eq!(bound["effects"]["changed_assignee"], false);
    assert_eq!(bound["effects"]["changed_status"], false);
    assert_eq!(
        bound["space_ref"],
        json!({
            "project_store": "local",
            "space_id": project.id,
            "device_id": "trusted-device",
        })
    );
    let event = events.try_recv().unwrap();
    assert_eq!(event["event"], "runtime.work.changed");
    assert_eq!(
        event["payload"]["data"]["bindingChanged"],
        json!({
            "type": "bound",
            "projectStore": "local",
            "projectId": project.id,
            "itemId": first.id,
        })
    );

    let active = runtime
        .find_task_binding("trusted-device", "trusted-task")
        .unwrap();
    assert_eq!(active.cloud_project_id, project.id);
    assert_eq!(active.loop_item_id.as_deref(), Some(first.id.as_str()));

    let readback = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(readback["bound"], true);
    assert_eq!(readback["space_id"], project.id);
    assert_eq!(readback["item_id"], first.id);
    assert_eq!(readback["item"]["title"], "First Issue");

    let repeated = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": first.id}),
            &context,
        )
        .await,
    );
    assert_eq!(repeated["bound"], true);
    assert_eq!(repeated["already_bound"], true);
    assert_eq!(repeated["verified"], true);
    assert_eq!(repeated["binding"]["id"], bound["binding"]["id"]);
    assert_eq!(
        runtime
            .find_task_binding("trusted-device", "trusted-task")
            .unwrap()
            .id,
        active.id
    );

    let confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": second.id}),
            &context,
        )
        .await,
    );
    assert_eq!(confirmation["bound"], false);
    assert_eq!(confirmation["requires_confirmation"], true);
    assert_eq!(confirmation["current"]["item_id"], first.id);
    assert_eq!(confirmation["target"]["item_id"], second.id);
    assert_eq!(
        runtime
            .find_task_binding("trusted-device", "trusted-task")
            .unwrap()
            .loop_item_id
            .as_deref(),
        Some(first.id.as_str())
    );

    let replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": project.id,
                "item_id": second.id,
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(replaced["bound"], true);
    assert_eq!(replaced["replaced"], true);
    assert_eq!(replaced["verified"], true);
    assert_eq!(replaced["item_id"], second.id);

    let items = runtime.list_tasks(&project.id).await.unwrap();
    assert_eq!(items.len(), 2);
    for before in [first, second] {
        let after = items
            .iter()
            .find(|item| item.id == before.id)
            .expect("bound Issue should still exist");
        assert_eq!(after.status, before.status);
        assert_eq!(after.assignee_user_id, before.assignee_user_id);
        assert_eq!(after.version, before.version);
    }

    for role in [SpaceContextRole::Executor, SpaceContextRole::Manager] {
        let mut scoped = context.clone();
        scoped.grant = Some(SpaceContextGrant {
            version: 1,
            task_id: "trusted-task".to_owned(),
            space_id: Some(project.id.clone()),
            item_id: Some(second.id.clone()),
            device_id: Some("trusted-device".to_owned()),
            role: Some(role),
            categories: context::role_categories(role).iter().copied().collect(),
            expires_at_unix: Local::now().timestamp() + 60,
            ..SpaceContextGrant::default()
        });
        let denied = call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": first.id}),
            &scoped,
        )
        .await;
        assert_eq!(denied["isError"], true, "{role:?}: {denied}");
        assert_eq!(
            runtime
                .find_task_binding("trusted-device", "trusted-task")
                .unwrap()
                .loop_item_id
                .as_deref(),
            Some(second.id.as_str())
        );
    }
}

#[tokio::test]
async fn cloud_conversation_binding_uses_backend_permissions_and_verifies_readback() {
    use axum::{
        extract::{Path as AxumPath, Query, State},
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct BindingState {
        active: Option<Value>,
        posts: usize,
    }

    let state = Arc::new(Mutex::new(BindingState::default()));
    let app = Router::new()
        .route(
            "/api/v1/loop-items/{item_id}",
            get(
                |headers: HeaderMap, AxumPath(item_id): AxumPath<String>| async move {
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                    if item_id == "PRIVATE-3" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({"detail": "Issue access denied"})),
                        );
                    }
                    let project_id = if item_id == "ITEM-OTHER" { "34" } else { "12" };
                    (
                        StatusCode::OK,
                        Json(json!({
                            "id": item_id,
                            "cloud_project_id": project_id,
                            "title": format!("Issue {item_id}"),
                            "status": "pending",
                            "priority": "high",
                            "assignee_user_id": 7,
                            "version": 3
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/runtime-tasks/cloud-context",
            get(
                |State(state): State<Arc<Mutex<BindingState>>>,
                 Query(query): Query<BTreeMap<String, String>>| async move {
                    assert_eq!(query["device_id"], "trusted-device");
                    assert_eq!(query["task_id"], "trusted-task");
                    let binding = state.lock().unwrap().active.clone();
                    match binding {
                        Some(binding) => (StatusCode::OK, Json(binding)),
                        None => (
                            StatusCode::NOT_FOUND,
                            Json(json!({"detail": "Cloud context not found"})),
                        ),
                    }
                },
            ),
        )
        .route(
            "/api/v1/loop-items/{item_id}/tasks",
            post(
                |State(state): State<Arc<Mutex<BindingState>>>,
                 headers: HeaderMap,
                 AxumPath(item_id): AxumPath<String>,
                 Json(body): Json<Value>| async move {
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                    assert_eq!(body["deviceId"], "trusted-device");
                    assert_eq!(body["taskId"], "trusted-task");
                    assert_eq!(body["expectedProjectId"], "12");
                    let mut state = state.lock().unwrap();
                    let expected = state
                        .active
                        .as_ref()
                        .and_then(|binding| binding["id"].as_str())
                        .unwrap_or("")
                        .to_owned();
                    assert_eq!(body["expectedBindingId"], expected);
                    if item_id == "PRIVATE-4" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({"detail": "Insufficient permission"})),
                        );
                    }
                    state.posts += 1;
                    let binding = json!({
                        "id": format!("binding-{}", state.posts),
                        "cloud_project_id": "12",
                        "loop_item_id": item_id,
                        "device_id": "trusted-device",
                        "task_id": "trusted-task",
                        "linked_at": "2026-12-28T00:00:00",
                        "loop_item": {
                            "id": item_id,
                            "cloud_project_id": "12",
                            "title": format!("Issue {item_id}"),
                            "status": "pending",
                            "priority": "high",
                            "assignee_user_id": 7,
                            "version": 3
                        }
                    });
                    state.active = Some(binding.clone());
                    (StatusCode::CREATED, Json(binding))
                },
            ),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let mut context = SpaceMcpRequestContext::new(None, Some(url), Some("unit-token".to_owned()));
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());
    let (sender, mut events) = tokio::sync::broadcast::channel(8);
    context.set_event_sender(Some(sender));

    let unbound = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(unbound["bound"], false);

    let first = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "ISSUE-1"}),
            &context,
        )
        .await,
    );
    assert_eq!(first["bound"], true);
    assert_eq!(first["verified"], true);
    assert_eq!(first["item_id"], "ISSUE-1");
    assert_eq!(first["binding"]["id"], "binding-1");
    assert_eq!(
        first["space_ref"],
        json!({"project_store":"backend","space_id":"12"})
    );
    assert_eq!(state.lock().unwrap().posts, 1);
    let event = events.try_recv().unwrap();
    assert_eq!(
        event["payload"]["data"]["bindingChanged"],
        json!({
            "type": "bound",
            "projectStore": "backend",
            "projectId": "12",
            "itemId": "ISSUE-1",
        })
    );

    let readback = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(readback["bound"], true);
    assert_eq!(readback["space_id"], "12");
    assert_eq!(readback["item_id"], "ISSUE-1");
    assert_eq!(readback["item"]["title"], "Issue ISSUE-1");

    let repeated = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "ISSUE-1"}),
            &context,
        )
        .await,
    );
    assert_eq!(repeated["bound"], true);
    assert_eq!(repeated["already_bound"], true);
    assert_eq!(repeated["verified"], true);
    assert_eq!(repeated["binding"]["id"], "binding-1");
    assert_eq!(state.lock().unwrap().posts, 1);

    let confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "ISSUE-2"}),
            &context,
        )
        .await,
    );
    assert_eq!(confirmation["bound"], false);
    assert_eq!(confirmation["requires_confirmation"], true);
    assert_eq!(confirmation["current"]["item_id"], "ISSUE-1");
    assert_eq!(confirmation["target"]["item_id"], "ISSUE-2");
    assert_eq!(state.lock().unwrap().posts, 1);
    assert_eq!(
        state.lock().unwrap().active.as_ref().unwrap()["loop_item_id"],
        "ISSUE-1"
    );

    let replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": "12",
                "item_id": "ISSUE-2",
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(replaced["bound"], true);
    assert_eq!(replaced["replaced"], true);
    assert_eq!(replaced["item_id"], "ISSUE-2");
    assert_eq!(state.lock().unwrap().posts, 2);

    let wrong_project = call_tool_with_runtime_context(
        &runtime,
        "bind_current_conversation_to_issue",
        json!({"space_id": "12", "item_id": "ITEM-OTHER"}),
        &context,
    )
    .await;
    assert_eq!(wrong_project["isError"], true);
    assert!(wrong_project["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("does not belong"));
    assert_eq!(state.lock().unwrap().posts, 2);

    let denied = call_tool_with_runtime_context(
        &runtime,
        "bind_current_conversation_to_issue",
        json!({"space_id": "12", "item_id": "PRIVATE-3"}),
        &context,
    )
    .await;
    assert_eq!(denied["isError"], true);
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Issue access denied"));
    assert_eq!(state.lock().unwrap().posts, 2);

    let denied_write = call_tool_with_runtime_context(
        &runtime,
        "bind_current_conversation_to_issue",
        json!({"space_id": "12", "item_id": "PRIVATE-4", "confirm_replace": true}),
        &context,
    )
    .await;
    assert_eq!(denied_write["isError"], true);
    assert!(denied_write["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Insufficient permission"));
    assert_eq!(state.lock().unwrap().posts, 2);
    server.abort();
}

#[tokio::test]
async fn conversation_binding_preserves_workflow_stage_and_reads_replaced_personal_issue() {
    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Personal issue binding".to_owned(),
            project_key: Some("PERSONAL".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let mut issues = Vec::new();
    for (title, workflow) in [
        (
            "First Issue",
            Some(json!({
                "version": 1,
                "nodes": [{
                    "id": "stage-1",
                    "name": "Stage 1",
                    "kind": "my_task",
                    "status": "ready",
                    "depends_on": [],
                    "required": true,
                    "required_deliverables": [],
                    "delivery_ids": []
                }]
            })),
        ),
        ("Second Issue", None),
    ] {
        issues.push(
            runtime
                .create_task(
                    &project.id,
                    TaskCreate {
                        milestone_id: None,
                        title: title.to_owned(),
                        description: String::new(),
                        status: "pending".to_owned(),
                        priority: "high".to_owned(),
                        parent_id: None,
                        tags: Vec::new(),
                        assignee_user_id: Some(7),
                        assignee_agent_id: None,
                        assignee_group_id: None,
                        workflow,
                    },
                )
                .await
                .unwrap(),
        );
    }
    let first = &issues[0];
    let second = &issues[1];
    runtime
        .bind_task(
            &project.id,
            Some(&first.id),
            RuntimeTaskAddress {
                device_id: "trusted-device".to_owned(),
                task_id: "trusted-task".to_owned(),
                task_title: Some("Current conversation".to_owned()),
                backend_task_id: None,
                model_selection: None,
                execution_context: None,
                workflow_node_id: Some("stage-1".to_owned()),
            },
            None,
        )
        .await
        .unwrap();

    let (sender, mut events) = tokio::sync::broadcast::channel(8);
    let mut context = SpaceMcpRequestContext::new(
        Some(personal_issue_grant(&project.id, &first.id)),
        None,
        None,
    );
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());
    context.set_event_sender(Some(sender));

    let repeated = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": first.id}),
            &context,
        )
        .await,
    );
    assert_eq!(repeated["already_bound"], true);
    assert_eq!(repeated["verified"], true);
    assert!(
        events.try_recv().is_err(),
        "idempotent repeat must not emit a binding change"
    );
    let preserved = runtime
        .find_task_binding("trusted-device", "trusted-task")
        .unwrap();
    assert_eq!(preserved.workflow_node_id.as_deref(), Some("stage-1"));

    let confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": second.id}),
            &context,
        )
        .await,
    );
    assert_eq!(confirmation["bound"], false);
    assert_eq!(confirmation["requires_confirmation"], true);
    assert_eq!(confirmation["current"]["item_id"], first.id);

    let replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": project.id,
                "item_id": second.id,
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(replaced["bound"], true);
    assert_eq!(replaced["replaced"], true);
    assert_eq!(replaced["item_id"], second.id);
    let event = events.try_recv().unwrap();
    assert_eq!(
        event["payload"]["data"]["bindingChanged"]["itemId"],
        second.id
    );

    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], true);
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["item_id"], second.id);
    assert_eq!(current["item"]["title"], "Second Issue");
}

#[tokio::test]
async fn project_only_binding_does_not_require_issue_confirmation() {
    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Project only binding".to_owned(),
            project_key: Some("PROJONLY".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let issue = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "Issue One".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();
    runtime
        .bind_task(
            &project.id,
            None,
            RuntimeTaskAddress {
                device_id: "trusted-device".to_owned(),
                task_id: "trusted-task".to_owned(),
                task_title: None,
                backend_task_id: None,
                model_selection: None,
                execution_context: None,
                workflow_node_id: None,
            },
            None,
        )
        .await
        .unwrap();

    let mut context = SpaceMcpRequestContext::new(None, None, None);
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());

    let bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": issue.id}),
            &context,
        )
        .await,
    );
    assert_eq!(bound["bound"], true);
    assert_eq!(bound["already_bound"], false);
    assert_eq!(bound["replaced"], false);
    assert!(bound.get("requires_confirmation").is_none());
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], true);
    assert_eq!(current["item_id"], issue.id);
}

#[tokio::test]
async fn conversation_binding_replaces_links_across_local_and_backend_stores() {
    use axum::{
        extract::{Path as AxumPath, Query, State},
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct BindingState {
        active: Option<Value>,
        posts: usize,
        deletes: usize,
    }

    async fn loop_item(AxumPath(item_id): AxumPath<String>) -> (StatusCode, Json<Value>) {
        (
            StatusCode::OK,
            Json(json!({
                "id": item_id,
                "cloud_project_id": "12",
                "title": format!("Issue {item_id}"),
                "status": "pending",
                "priority": "high",
                "assignee_user_id": 7,
                "version": 3
            })),
        )
    }

    async fn cloud_context(
        State(state): State<Arc<Mutex<BindingState>>>,
        Query(query): Query<BTreeMap<String, String>>,
    ) -> (StatusCode, Json<Value>) {
        assert_eq!(query["device_id"], "trusted-device");
        assert_eq!(query["task_id"], "trusted-task");
        let binding = state.lock().unwrap().active.clone();
        match binding {
            Some(binding) => (StatusCode::OK, Json(binding)),
            None => (
                StatusCode::NOT_FOUND,
                Json(json!({"detail": "Cloud context not found"})),
            ),
        }
    }

    async fn bind_cloud(
        State(state): State<Arc<Mutex<BindingState>>>,
        headers: HeaderMap,
        AxumPath(item_id): AxumPath<String>,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
        assert_eq!(body["deviceId"], "trusted-device");
        assert_eq!(body["taskId"], "trusted-task");
        assert_eq!(body["expectedProjectId"], "12");
        let mut state = state.lock().unwrap();
        let expected = state
            .active
            .as_ref()
            .and_then(|binding| binding["id"].as_str())
            .unwrap_or("")
            .to_owned();
        assert_eq!(body["expectedBindingId"], expected);
        state.posts += 1;
        let binding = json!({
            "id": format!("binding-{}", state.posts),
            "cloud_project_id": "12",
            "loop_item_id": item_id,
            "device_id": "trusted-device",
            "task_id": "trusted-task",
            "linked_at": "2026-12-28T00:00:00",
            "loop_item": {
                "id": item_id,
                "cloud_project_id": "12",
                "title": format!("Issue {item_id}"),
                "status": "pending",
                "priority": "high",
                "assignee_user_id": 7,
                "version": 3
            }
        });
        state.active = Some(binding.clone());
        (StatusCode::CREATED, Json(binding))
    }

    async fn unbind_cloud(
        State(state): State<Arc<Mutex<BindingState>>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> StatusCode {
        assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
        let mut state = state.lock().unwrap();
        assert_eq!(body["deviceId"], "trusted-device");
        assert_eq!(body["taskId"], "trusted-task");
        let expected = state
            .active
            .as_ref()
            .and_then(|binding| binding["id"].as_str())
            .unwrap_or("")
            .to_owned();
        assert_eq!(body["expectedBindingId"], expected);
        state.active = None;
        state.deletes += 1;
        StatusCode::NO_CONTENT
    }

    let state = Arc::new(Mutex::new(BindingState::default()));
    let app = Router::new()
        .route("/api/v1/loop-items/{item_id}", get(loop_item))
        .route(
            "/api/v1/runtime-tasks/cloud-context",
            get(cloud_context).delete(unbind_cloud),
        )
        .route("/api/v1/loop-items/{item_id}/tasks", post(bind_cloud))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let directory = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Cross store".to_owned(),
            project_key: Some("CROSS".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let runtime = TaskRuntime::new(store).unwrap();
    let local_issue = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "Local Issue".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();

    let mut context = SpaceMcpRequestContext::new(None, Some(url), Some("unit-token".to_owned()));
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());
    let (sender, mut events) = tokio::sync::broadcast::channel(8);
    context.set_event_sender(Some(sender));

    let local_bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": local_issue.id}),
            &context,
        )
        .await,
    );
    assert_eq!(local_bound["bound"], true);
    let _ = events.try_recv().unwrap();

    let backend_confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "CLOUD-1"}),
            &context,
        )
        .await,
    );
    assert_eq!(backend_confirmation["bound"], false);
    assert_eq!(backend_confirmation["requires_confirmation"], true);
    assert_eq!(backend_confirmation["project_store"], "backend");
    assert_eq!(backend_confirmation["current"]["project_store"], "local");
    assert_eq!(backend_confirmation["current"]["item_id"], local_issue.id);
    assert_eq!(backend_confirmation["target"]["item_id"], "CLOUD-1");
    assert_eq!(state.lock().unwrap().posts, 0);
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_ok());

    let backend_replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "CLOUD-1", "confirm_replace": true}),
            &context,
        )
        .await,
    );
    assert_eq!(backend_replaced["bound"], true);
    assert_eq!(backend_replaced["replaced"], true);
    assert_eq!(state.lock().unwrap().posts, 1);
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_err());
    let _ = events.try_recv().unwrap();
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "CLOUD-1");

    let local_confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": local_issue.id}),
            &context,
        )
        .await,
    );
    assert_eq!(local_confirmation["bound"], false);
    assert_eq!(local_confirmation["requires_confirmation"], true);
    assert_eq!(local_confirmation["project_store"], "local");
    assert_eq!(local_confirmation["current"]["project_store"], "backend");
    assert_eq!(local_confirmation["current"]["item_id"], "CLOUD-1");
    assert_eq!(state.lock().unwrap().deletes, 0);
    assert_eq!(
        state.lock().unwrap().active.as_ref().unwrap()["loop_item_id"],
        "CLOUD-1"
    );

    let local_replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": project.id,
                "item_id": local_issue.id,
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(local_replaced["bound"], true);
    assert_eq!(local_replaced["replaced"], true);
    assert_eq!(state.lock().unwrap().deletes, 1);
    assert!(state.lock().unwrap().active.is_none());
    let _ = events.try_recv().unwrap();
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["item_id"], local_issue.id);
    server.abort();
}

struct CrossStoreMockState {
    active: Option<Value>,
    posts: usize,
    deletes: usize,
}

async fn cross_store_cloud_context(
    axum::extract::State(state): axum::extract::State<
        std::sync::Arc<std::sync::Mutex<CrossStoreMockState>>,
    >,
    axum::extract::Query(query): axum::extract::Query<std::collections::BTreeMap<String, String>>,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    assert_eq!(query["device_id"], "trusted-device");
    assert_eq!(query["task_id"], "trusted-task");
    let binding = state.lock().unwrap().active.clone();
    match binding {
        Some(binding) => (axum::http::StatusCode::OK, axum::Json(binding)),
        None => (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({"detail": "Cloud context not found"})),
        ),
    }
}

async fn cross_store_loop_item(
    axum::extract::Path(item_id): axum::extract::Path<String>,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    (
        axum::http::StatusCode::OK,
        axum::Json(json!({
            "id": item_id,
            "cloud_project_id": "12",
            "title": format!("Issue {item_id}"),
            "status": "pending",
            "priority": "high",
            "assignee_user_id": 7,
            "version": 3
        })),
    )
}

fn cross_store_binding(state: &mut CrossStoreMockState, item_id: &str) -> Value {
    let binding = json!({
        "id": format!("binding-{}", state.posts),
        "cloud_project_id": "12",
        "loop_item_id": item_id,
        "device_id": "trusted-device",
        "task_id": "trusted-task",
        "linked_at": "2026-12-28T00:00:00",
        "loop_item": {
            "id": item_id,
            "cloud_project_id": "12",
            "title": format!("Issue {item_id}"),
            "status": "pending",
            "priority": "high",
            "assignee_user_id": 7,
            "version": 3
        }
    });
    state.active = Some(binding.clone());
    binding
}

async fn cross_store_bind_cloud(
    axum::extract::State(state): axum::extract::State<
        std::sync::Arc<std::sync::Mutex<CrossStoreMockState>>,
    >,
    axum::extract::Path(item_id): axum::extract::Path<String>,
    axum::Json(body): axum::Json<Value>,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    assert_eq!(body["deviceId"], "trusted-device");
    assert_eq!(body["taskId"], "trusted-task");
    assert_eq!(body["expectedProjectId"], "12");
    let mut state = state.lock().unwrap();
    let expected = state
        .active
        .as_ref()
        .and_then(|binding| binding["id"].as_str())
        .unwrap_or("")
        .to_owned();
    assert_eq!(body["expectedBindingId"], expected);
    state.posts += 1;
    let binding = cross_store_binding(&mut state, &item_id);
    (axum::http::StatusCode::CREATED, axum::Json(binding))
}

async fn cross_store_unbind_cloud(
    axum::extract::State(state): axum::extract::State<
        std::sync::Arc<std::sync::Mutex<CrossStoreMockState>>,
    >,
    axum::Json(body): axum::Json<Value>,
) -> axum::http::StatusCode {
    assert_eq!(body["deviceId"], "trusted-device");
    assert_eq!(body["taskId"], "trusted-task");
    let mut state = state.lock().unwrap();
    let expected = state
        .active
        .as_ref()
        .and_then(|binding| binding["id"].as_str())
        .unwrap_or("")
        .to_owned();
    assert_eq!(body["expectedBindingId"], expected);
    state.active = None;
    state.deletes += 1;
    axum::http::StatusCode::NO_CONTENT
}

async fn start_cross_store_mock(
    initial_item: Option<&str>,
) -> (
    String,
    std::sync::Arc<std::sync::Mutex<CrossStoreMockState>>,
    tokio::task::JoinHandle<()>,
) {
    let mut state = CrossStoreMockState {
        active: None,
        posts: 1,
        deletes: 0,
    };
    if let Some(item_id) = initial_item {
        cross_store_binding(&mut state, item_id);
    }
    let state = std::sync::Arc::new(std::sync::Mutex::new(state));
    let app = axum::Router::new()
        .route(
            "/api/v1/runtime-tasks/cloud-context",
            axum::routing::get(cross_store_cloud_context).delete(cross_store_unbind_cloud),
        )
        .route(
            "/api/v1/loop-items/{item_id}",
            axum::routing::get(cross_store_loop_item),
        )
        .route(
            "/api/v1/loop-items/{item_id}/tasks",
            axum::routing::post(cross_store_bind_cloud),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, state, server)
}

fn local_cross_store_fixture(
    directory: &tempfile::TempDir,
    project_key: &str,
) -> (TaskRuntime, LoopItem) {
    let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    let project = store
        .create_project(ProjectCreate {
            name: "Cross store check".to_owned(),
            project_key: Some(project_key.to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    (TaskRuntime::new(store).unwrap(), project)
}

fn trusted_context(url: String) -> SpaceMcpRequestContext {
    let mut context = SpaceMcpRequestContext::new(None, Some(url), Some("unit-token".to_owned()));
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());
    context
}

fn project_only_address() -> RuntimeTaskAddress {
    RuntimeTaskAddress {
        device_id: "trusted-device".to_owned(),
        task_id: "trusted-task".to_owned(),
        task_title: None,
        backend_task_id: None,
        model_selection: None,
        execution_context: None,
        workflow_node_id: None,
    }
}

#[tokio::test]
async fn conversation_binding_checks_both_stores_when_local_project_only_binding_exists() {
    let (url, state, server) = start_cross_store_mock(Some("CLOUD-1")).await;
    let directory = tempfile::tempdir().unwrap();
    let (runtime, project) = local_cross_store_fixture(&directory, "CROSSBOTH");
    let local_issue = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "Local Issue".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();
    runtime
        .bind_task(&project.id, None, project_only_address(), None)
        .await
        .unwrap();
    let context = trusted_context(url);

    let active = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(active["bound"], true);
    assert_eq!(active["item_id"], "CLOUD-1");

    let confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": local_issue.id}),
            &context,
        )
        .await,
    );
    assert_eq!(confirmation["bound"], false);
    assert_eq!(confirmation["requires_confirmation"], true);
    assert_eq!(confirmation["current"]["project_store"], "backend");
    assert_eq!(confirmation["current"]["item_id"], "CLOUD-1");
    assert_eq!(confirmation["target"]["item_id"], local_issue.id);
    assert_eq!(state.lock().unwrap().posts, 1);
    assert_eq!(state.lock().unwrap().deletes, 0);
    assert_eq!(
        runtime
            .find_task_binding("trusted-device", "trusted-task")
            .unwrap()
            .loop_item_id,
        None
    );

    let replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": project.id,
                "item_id": local_issue.id,
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(replaced["bound"], true);
    assert_eq!(replaced["replaced"], true);
    assert_eq!(state.lock().unwrap().deletes, 1);
    assert!(state.lock().unwrap().active.is_none());
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["item_id"], local_issue.id);
    server.abort();
}

#[tokio::test]
async fn backend_binding_checks_local_store_and_unlinks_project_only_binding() {
    let (url, state, server) = start_cross_store_mock(None).await;
    let directory = tempfile::tempdir().unwrap();
    let (runtime, project) = local_cross_store_fixture(&directory, "CROSSLOCAL");
    runtime
        .bind_task(&project.id, None, project_only_address(), None)
        .await
        .unwrap();
    let context = trusted_context(url);

    let bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "CLOUD-1"}),
            &context,
        )
        .await,
    );
    assert_eq!(bound["bound"], true);
    assert_eq!(bound["already_bound"], false);
    assert_eq!(state.lock().unwrap().posts, 2);
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_err());
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "CLOUD-1");

    runtime
        .bind_task(&project.id, None, project_only_address(), None)
        .await
        .unwrap();
    let confirmation = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "CLOUD-2"}),
            &context,
        )
        .await,
    );
    assert_eq!(confirmation["bound"], false);
    assert_eq!(confirmation["requires_confirmation"], true);
    assert_eq!(confirmation["current"]["project_store"], "backend");
    assert_eq!(confirmation["current"]["item_id"], "CLOUD-1");
    assert_eq!(state.lock().unwrap().posts, 2);
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_ok());

    let replaced = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": "12",
                "item_id": "CLOUD-2",
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(replaced["bound"], true);
    assert_eq!(replaced["replaced"], true);
    assert_eq!(state.lock().unwrap().posts, 3);
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_err());
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "CLOUD-2");
    server.abort();
}

#[tokio::test]
async fn backend_binding_fails_when_concurrent_writer_replaces_cloud_binding() {
    use axum::{
        extract::{Path as AxumPath, State},
        routing::{get, post},
        Json, Router,
    };

    let state = std::sync::Arc::new(std::sync::Mutex::new(CrossStoreMockState {
        active: None,
        posts: 1,
        deletes: 0,
    }));
    async fn bind_with_concurrent_replace(
        State(state): State<std::sync::Arc<std::sync::Mutex<CrossStoreMockState>>>,
        AxumPath(_item_id): AxumPath<String>,
        Json(body): Json<Value>,
    ) -> (axum::http::StatusCode, Json<Value>) {
        assert_eq!(body["deviceId"], "trusted-device");
        assert_eq!(body["taskId"], "trusted-task");
        let mut state = state.lock().unwrap();
        state.posts += 1;
        // Another writer replaces the cloud binding right after this write.
        let binding = cross_store_binding(&mut state, "CLOUD-OTHER");
        (axum::http::StatusCode::CREATED, Json(binding))
    }
    let app = Router::new()
        .route(
            "/api/v1/runtime-tasks/cloud-context",
            get(cross_store_cloud_context).delete(cross_store_unbind_cloud),
        )
        .route("/api/v1/loop-items/{item_id}", get(cross_store_loop_item))
        .route(
            "/api/v1/loop-items/{item_id}/tasks",
            post(bind_with_concurrent_replace),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let directory = tempfile::tempdir().unwrap();
    let (runtime, _project) = local_cross_store_fixture(&directory, "CROSSRACE");
    let context = trusted_context(url);

    let failed = call_tool_with_runtime_context(
        &runtime,
        "bind_current_conversation_to_issue",
        json!({"space_id": "12", "item_id": "CLOUD-1"}),
        &context,
    )
    .await;
    assert_eq!(failed["isError"], true, "{failed}");
    assert!(
        failed["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Binding readback did not match target 12/CLOUD-1"),
        "{failed}"
    );
    assert_eq!(state.lock().unwrap().posts, 2);
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], true);
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "CLOUD-OTHER");
    server.abort();
}

#[tokio::test]
async fn current_context_keeps_local_issue_binding_when_backend_is_unavailable() {
    let directory = tempfile::tempdir().unwrap();
    let (runtime, project) = local_cross_store_fixture(&directory, "LOCALONLY");
    let issue = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "Local Issue".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();
    runtime
        .bind_task(
            &project.id,
            Some(&issue.id),
            RuntimeTaskAddress {
                device_id: "trusted-device".to_owned(),
                task_id: "trusted-task".to_owned(),
                task_title: None,
                backend_task_id: None,
                model_selection: None,
                execution_context: None,
                workflow_node_id: None,
            },
            None,
        )
        .await
        .unwrap();
    let mut context = SpaceMcpRequestContext::new(
        None,
        Some("http://127.0.0.1:1".to_owned()),
        Some("unit-token".to_owned()),
    );
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());

    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], true);
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["item_id"], issue.id);
}

#[tokio::test]
async fn current_context_discloses_unavailable_backend_for_project_only_fallback() {
    let directory = tempfile::tempdir().unwrap();
    let (runtime, project) = local_cross_store_fixture(&directory, "LOCALFALLBACK");
    runtime
        .bind_task(&project.id, None, project_only_address(), None)
        .await
        .unwrap();
    let mut context = SpaceMcpRequestContext::new(
        None,
        Some("http://127.0.0.1:1".to_owned()),
        Some("unit-token".to_owned()),
    );
    context.current_device_id = Some("trusted-device".to_owned());
    context.runtime_device_id = Some("trusted-device".to_owned());
    context.runtime_task_id = Some("trusted-task".to_owned());

    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["bound"], false);
    assert_eq!(current["space_id"], project.id);
    assert_eq!(current["backend_lookup"], "unavailable");
}

#[tokio::test]
async fn conversation_binding_preserves_retained_local_links_and_switches_to_backend() {
    let (url, _state, server) = start_cross_store_mock(None).await;
    let directory = tempfile::tempdir().unwrap();
    let (runtime, project) = local_cross_store_fixture(&directory, "RETAINED");
    let first = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "First Issue".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();
    let second = runtime
        .create_task(
            &project.id,
            TaskCreate {
                milestone_id: None,
                title: "Second Issue".to_owned(),
                description: String::new(),
                status: "pending".to_owned(),
                priority: "high".to_owned(),
                parent_id: None,
                tags: Vec::new(),
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                workflow: None,
            },
        )
        .await
        .unwrap();
    let context = trusted_context(url);

    let first_bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": project.id, "item_id": first.id}),
            &context,
        )
        .await,
    );
    assert_eq!(first_bound["bound"], true);
    let second_bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({
                "space_id": project.id,
                "item_id": second.id,
                "confirm_replace": true
            }),
            &context,
        )
        .await,
    );
    assert_eq!(second_bound["bound"], true);
    assert_eq!(second_bound["replaced"], true);

    // Replacing a local selection keeps earlier Issue links as retained rows.
    assert_eq!(runtime.list_task_bindings(&first.id).unwrap().len(), 1);
    assert_eq!(runtime.list_task_bindings(&second.id).unwrap().len(), 1);

    let cloud_bound = result_value(
        call_tool_with_runtime_context(
            &runtime,
            "bind_current_conversation_to_issue",
            json!({"space_id": "12", "item_id": "CLOUD-1", "confirm_replace": true}),
            &context,
        )
        .await,
    );
    assert_eq!(cloud_bound["bound"], true);

    // Switching stores must not resurrect an older retained local Issue as the
    // active binding; earlier links remain retained for later restoration.
    assert!(runtime
        .find_task_binding("trusted-device", "trusted-task")
        .is_err());
    assert_eq!(runtime.list_task_bindings(&first.id).unwrap().len(), 1);
    assert_eq!(runtime.list_task_bindings(&second.id).unwrap().len(), 1);
    let current = result_value(
        call_tool_with_runtime_context(&runtime, "get_current_context", json!({}), &context).await,
    );
    assert_eq!(current["space_id"], "12");
    assert_eq!(current["item_id"], "CLOUD-1");
    server.abort();
}
