// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::{call_backend_tool, BackendToolContext, SpaceContextGrant, SpaceContextRole};
use super::*;

#[tokio::test]
async fn local_comment_write_persists_in_the_same_issue_activity() {
    use crate::task_runtime::LocalTaskStore;

    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let project = runtime
        .create_project(serde_json::from_value(json!({"name":"Review"})).unwrap())
        .unwrap();
    let other = runtime
        .create_project(serde_json::from_value(json!({"name":"Other"})).unwrap())
        .unwrap();
    let issue = runtime
        .create_task(
            &project.id,
            serde_json::from_value(json!({"title":"Review the PR"})).unwrap(),
        )
        .await
        .unwrap();
    let args = json!({"space_id":project.id,"item_id":issue.id,"body":"PR link"});
    let context = SpaceMcpRequestContext::default();
    let written = add_local(&runtime, &args, &context).await.unwrap();
    let history = list(&runtime, &args).await.unwrap();
    assert_eq!(history.as_array().unwrap().len(), 1);
    assert_eq!(history[0]["id"], written["id"]);
    assert_eq!(history[0]["body"], "PR link");
    assert_eq!(history[0]["author"], "Wework");

    let mut invalid = args.clone();
    invalid["space_id"] = json!(other.id);
    assert!(add_local(&runtime, &invalid, &context).await.is_err());
    invalid = args.clone();
    invalid["body"] = json!("  ");
    assert!(add_local(&runtime, &invalid, &context).await.is_err());
    assert_eq!(list(&runtime, &args).await.unwrap(), history);
}

#[tokio::test]
async fn backend_comment_tools_use_the_visible_issue_activity() {
    use axum::{
        extract::Query,
        http::{HeaderMap, StatusCode},
        routing::get,
        Json, Router,
    };
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new().route(
        "/api/v1/cloud-projects/12/loop-items/ISSUE-1/activity-comments",
        get(
            |headers: HeaderMap, Query(query): Query<HashMap<String, String>>| async move {
                assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
                assert_eq!(query["after_sequence"], "31");
                assert_eq!(query["limit"], "2");
                Json(json!([{"id": "visible-comment", "body": "PR link", "sequence_number": 32}]))
            },
        )
        .post({
          let first_publication = Arc::new(Mutex::new(None));
          move |headers: HeaderMap, Json(body): Json<Value>| {
           let first_publication = Arc::clone(&first_publication);
           async move {
            assert_eq!(headers.get("authorization").unwrap(), "Bearer unit-token");
            assert_eq!(body["body"], "Review report");
            assert_eq!(
                body["mentions"],
                json!([{"type": "user", "id": "52", "label": "Reviewer"}])
            );
            if body["collaboration"]["wait_for_reply"] == true {
                assert!(body.get("reply_to_comment_id").is_none());
            } else if body["collaboration"].is_object() {
                assert_eq!(body["reply_to_comment_id"], "start-of-current-turn");
                let mut first = first_publication.lock().unwrap();
                if let Some(original) = first.as_ref() {
                    assert_eq!(original, &body);
                } else {
                    *first = Some(body);
                    return (StatusCode::TOO_EARLY, Json(json!({})));
                }
            }
            (StatusCode::OK, Json(
                json!({"id": "visible-report", "body": body["body"], "mentions": body["mentions"], "assistant_source":body["assistant_source"], "collaboration":body["collaboration"], "automation_source":body["automation_source"]}),
            ))
           }
          }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let backend_url = format!("http://{address}");
    let context = BackendToolContext {
        backend_url: &backend_url,
        auth_token: "unit-token",
        project_id: "12",
        grant: None,
        collaboration_dispatcher: None,
        comment_origin: None,
    };
    let written = call_backend_tool(
        &context,
        "add_board_item_comment",
        &json!({"item_id": "ISSUE-1", "body": "Review report",
            "mentions": [{"type": "user", "id": "52", "label": "Reviewer"}]}),
    )
    .await
    .unwrap();
    assert_eq!(written["id"], "visible-report");
    assert_eq!(written["mentions"][0]["id"], "52");
    assert!(written["assistant_source"].is_null());
    assert!(written["automation_source"].is_null());
    let origin = json!({"user_id":52,"role_id":"coordinator","name":"Coordinator","device_id":"native-device","task_id":"logical-origin"});
    let automation = BackendToolContext {
        comment_origin: Some(&origin),
        ..context
    };
    let written = call_backend_tool(
        &automation,
        "add_board_item_comment",
        &json!({
            "item_id":"ISSUE-1","body":"Review report",
            "mentions":[{"type":"user","id":"52","label":"Reviewer"}],
            "automation_source":{"device_id":"forged","task_id":"forged"}
        }),
    )
    .await
    .unwrap();
    let expected_automation = json!({"device_id":"native-device","task_id":"logical-origin"});
    assert_eq!(written["automation_source"], expected_automation);
    assert!(written["assistant_source"].is_null());
    let mut grant = SpaceContextGrant {
        space_id: Some("12".into()),
        item_id: Some("ISSUE-1".into()),
        device_id: Some("cloud-device".into()),
        task_id: "owned-runtime".into(),
        ..Default::default()
    };
    for target in ["ISSUE-1", "another-issue"] {
        grant.item_id = Some(target.into());
        let bound = BackendToolContext {
            grant: Some(&grant),
            ..automation
        };
        let published = call_backend_tool(
            &bound,
            "add_board_item_comment",
            &json!({
                "item_id":"ISSUE-1", "body":"Review report",
                "mentions":[{"type":"user","id":"52","label":"Reviewer"}],
                "assistant_source":{"device_id":"forged-device","task_id":"forged-task"}
            }),
        )
        .await
        .unwrap();
        if target == "ISSUE-1" {
            assert_eq!(
                published["assistant_source"],
                json!({
                    "device_id":"cloud-device","task_id":"owned-runtime","requires_confirmation":true
                })
            );
            assert!(published["automation_source"].is_null());
        } else {
            assert!(published["assistant_source"].is_null());
            assert_eq!(published["automation_source"], expected_automation);
        }
    }
    grant.item_id = Some("ISSUE-1".into());
    grant.dispatch_id = Some("group-dispatch".into());
    grant.role = Some(SpaceContextRole::Executor);
    let published = call_backend_tool(
        &BackendToolContext {
            grant: Some(&grant),
            ..automation
        },
        "add_board_item_comment",
        &json!({
            "item_id": "ISSUE-1",
            "body": "Review report",
            "reply_to_comment_id": "start-of-current-turn",
            "mentions": [{"type": "user", "id": "52", "label": "Reviewer"}],
            "collaboration": {"dispatch_id": "forged-dispatch"}
        }),
    )
    .await
    .unwrap();
    assert!(published["assistant_source"].is_null());
    assert!(published["automation_source"].is_null());
    assert_eq!(published["collaboration"]["dispatch_id"], "group-dispatch");
    assert_eq!(published["collaboration"]["device_id"], "cloud-device");
    assert_eq!(published["collaboration"]["task_id"], "owned-runtime");
    assert!(published["collaboration"]["message_id"].is_string());
    let question = json!({
        "item_id":"ISSUE-1", "body":"Review report", "wait_for_reply":true,
        "mentions":[{"type":"user","id":"52","label":"Reviewer"}],
        "collaboration":{"turn_id":"forged"}
    });
    let ask = async |grant: &SpaceContextGrant| {
        call_backend_tool(
            &BackendToolContext {
                grant: Some(grant),
                ..context
            },
            "add_board_item_comment",
            &question,
        )
        .await
        .map(|response| response["collaboration"].clone())
    };
    let member = ask(&grant).await.unwrap();
    assert_eq!(member["wait_for_reply"], true);
    assert!(member.get("turn_id").is_none());
    grant.role = Some(SpaceContextRole::Manager);
    assert!(ask(&grant).await.is_err());
    let turn = format!("{}-execution-12", "a".repeat(64));
    grant.manager_turn_id = Some(turn.clone());
    let first = ask(&grant).await.unwrap();
    assert_eq!(first["turn_id"], turn);
    assert_eq!(first["wait_for_reply"], true);
    assert_eq!(ask(&grant).await.unwrap(), first);
    grant.manager_turn_id = Some(format!("{}-execution-13", "a".repeat(64)));
    let next = ask(&grant).await.unwrap();
    assert_ne!(next["message_id"], first["message_id"]);
    grant.item_id = Some("another-issue".into());
    assert!(ask(&grant).await.is_err());
    let comments = call_backend_tool(
        &context,
        "list_board_item_comments",
        &json!({"item_id": "ISSUE-1", "after_sequence": 31, "limit": 2}),
    )
    .await
    .unwrap();
    assert_eq!(comments[0]["id"], "visible-comment");
    server.abort();
}

#[tokio::test]
async fn local_comment_history_pages_the_same_activity_without_crossing_issues() {
    use crate::task_runtime::{LocalCommentCreate, LocalTaskStore};
    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let project = runtime
        .create_project(
            serde_json::from_value(json!({"name": "Review", "project_key": "REVIEW"})).unwrap(),
        )
        .unwrap();
    let issue = runtime
        .create_task(
            &project.id,
            serde_json::from_value(json!({"title": "PR review"})).unwrap(),
        )
        .await
        .unwrap();
    for body in ["PR link", "Review report"] {
        runtime
            .create_comment(LocalCommentCreate {
                project_id: project.id.clone(),
                task_id: issue.id.clone(),
                client_message_id: None,
                sender_type: "user".to_owned(),
                sender_id: "0".to_owned(),
                sender_name: "Reviewer".to_owned(),
                content: body.to_owned(),
                metadata: json!({}),
                reply_to_message_id: None,
            })
            .unwrap();
    }
    let args = json!({"space_id": project.id, "item_id": issue.id, "limit": 1});
    let latest = list(&runtime, &args).await.unwrap();
    assert_eq!(latest[0]["body"], "Review report");
    let mut after = args.clone();
    after["after_sequence"] = json!(1);
    assert_eq!(list(&runtime, &after).await.unwrap(), latest);
    after["limit"] = json!(-1);
    assert!(list(&runtime, &after).await.is_err());
    let other = runtime
        .create_project(
            serde_json::from_value(json!({"name": "Other", "project_key": "OTHER"})).unwrap(),
        )
        .unwrap();
    after["space_id"] = json!(other.id);
    after["limit"] = json!(1);
    assert!(list(&runtime, &after).await.is_err());

    // The real local space tool writes the comment into the same activity and
    // leaves the persisted source identity available to the feedback collector.
    let source = json!({"kind":"project","id":project.id,"after":null});
    let baseline = runtime
        .stand_in_store()
        .stand_in_issue_comment_events(52, std::slice::from_ref(&source), 10)
        .unwrap();
    let mut request = ExecutionRequest {
        task_id: "origin".into(),
        device_id: Some("device".into()),
        backend_url: Some("http://localhost.invalid".into()),
        auth_token: Some("test-only".into()),
        ..Default::default()
    };
    request.extra.insert("origin".into(),json!({"type":"stand_in_identity","userId":52,"standInId":"coordinator","roleName":"Coordinator","deviceId":"device","runtimeTaskId":"origin"}));
    let context = super::super::project_space_request_context(&request).unwrap();
    let written = super::super::call_tool_with_context(
        &runtime,
        "add_board_item_comment",
        json!({"space_id":project.id,"item_id":issue.id,
        "body":"@Reviewer review","reply_to_comment_id":latest[0]["id"],
        "mentions":[{"type":"user","id":"52","label":"Reviewer"}]}),
        &context,
    )
    .await;
    assert_eq!(written["isError"], false, "{written}");
    let written: Value =
        serde_json::from_str(written["content"][0]["text"].as_str().unwrap()).unwrap();
    let mut query = source;
    query["after"] = baseline["sources"][0]["cursor"].clone();
    let page = runtime
        .stand_in_store()
        .stand_in_issue_comment_events(52, &[query], 10)
        .unwrap();
    let event = &page["sources"][0]["events"][0];
    assert_eq!(event["commentId"], written["id"]);
    assert_eq!(event["replyToCommentId"], latest[0]["id"]);
    assert_eq!(event["generationSource"], "ai");
    assert_eq!(event["standIn"]["taskId"], "origin");
    assert_eq!(event["mentions"][0]["id"], "52");
    assert_eq!(
        runtime
            .list_comments(&project.id, &issue.id, 0)
            .unwrap()
            .len(),
        3
    );
}
