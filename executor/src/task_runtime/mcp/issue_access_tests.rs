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
    if !cross_project {
        let mut manager = context.clone();
        manager.grant.as_mut().unwrap().role = Some(SpaceContextRole::Manager);
        let list =
            |ctx, args| call_tool_with_runtime_context(&runtime, "list_board_items", args, ctx);
        let full = result_value(list(&context, json!({})).await);
        let explicit = result_value(list(&manager, json!({"include_details":true})).await);
        let summary = result_value(list(&manager, json!({})).await);
        assert_eq!(explicit, full);
        let rows = summary.as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.len(), full.as_array().unwrap().len());
        for (idx, row) in rows.iter().enumerate() {
            assert_eq!(row["id"], full[idx]["id"]);
            assert_eq!(row["title"], full[idx]["title"]);
            assert_eq!(row["detail_loaded"], false);
            assert!(row.get("description").is_none());
            assert!(full[idx].get("description").is_some());
        }
    }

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
