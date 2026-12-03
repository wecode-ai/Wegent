//! Protocol integration: real local persistence, simulated Backend event pages.
use super::*;
use axum::{
    extract::{Query, Request},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};

#[tokio::test]
async fn assigned_issue_event_is_durable_before_cursor_advances() {
    let issue = "WEGENTF6A670-206";
    let assignment = "8405062532670463856";
    let cursors = Arc::new(Mutex::new(Vec::new()));
    let observed = cursors.clone();
    let unexpected = Arc::new(Mutex::new(Vec::new()));
    let unexpected_requests = unexpected.clone();
    let unexpected_methods = unexpected.clone();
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
        }).post(move || {
            let unexpected_methods = unexpected_methods.clone();
            async move {
                unexpected_methods.lock().unwrap().push("POST /api/v1/stand-in-issue-events".to_owned());
                axum::http::StatusCode::METHOD_NOT_ALLOWED
            }
        }))
        .fallback(move |request: Request| {
            let unexpected_requests = unexpected_requests.clone();
            async move {
                unexpected_requests.lock().unwrap().push(format!("{} {}",request.method(),request.uri().path()));
                axum::http::StatusCode::NOT_FOUND
            }
        });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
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
    assert!(
        unexpected.lock().unwrap().is_empty(),
        "Legacy cloud mention-only intake must not discover or poll additional sources"
    );
    assert_eq!(store.pending_stand_in_dispatches().unwrap().len(), 1);
    server.abort();
}

#[tokio::test]
async fn combined_issue_poll_preserves_independent_checkpoints_and_legacy_reply_grants() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let observed = requests.clone();
    let unexpected = Arc::new(Mutex::new(Vec::new()));
    let unexpected_requests = unexpected.clone();
    let fallback_cursors = Arc::new(Mutex::new(Vec::new()));
    let observed_fallbacks = fallback_cursors.clone();
    let router = Router::new()
        .route("/api/v1/stand-in-issue-events", post(move |Json(body): Json<Value>| {
            let observed = observed.clone();
            async move {
                if let Some(comment) = body["comments"]["sources"][0]["commentId"].as_str() {
                    return match comment {
                        "legacy-405" => axum::http::StatusCode::METHOD_NOT_ALLOWED,
                        "legacy-404" => axum::http::StatusCode::NOT_FOUND,
                        _ => axum::http::StatusCode::FORBIDDEN,
                    }.into_response();
                }
                let mut calls=observed.lock().unwrap();
                calls.push(body);
                match calls.len() {
                    1 => axum::http::StatusCode::METHOD_NOT_ALLOWED.into_response(),
                    2 => Json(json!({"events":[{"sequence":8,"payload":{"projectId":"1001","itemId":"issue","assignmentId":"second-assignment"}}],"cursor":8,"has_more":false,"commentsError":"comment_query_failed"})).into_response(),
                    3 => Json(json!({"events":[],"cursor":8,"has_more":false,"comments":{"sources":[{"kind":"issue","id":"issue","cursor":12,"retentionGap":{"throughCursor":11,"throughCreatedAt":(chrono::Utc::now()-chrono::Duration::days(31)).to_rfc3339()},"events":[{"sequence":12,"commentId":"feedback","projectStore":"cloud","projectId":"1001","issueId":"issue","generationSource":"human","publicationSource":"human","body":"New feedback","createdAt":chrono::Utc::now().to_rfc3339()}]}]}})).into_response(),
                    _ => Json(json!({"events":[],"cursor":8,"has_more":false,"comments":{"sources":[{"kind":"issue","id":"issue","cursor":12,"events":[],"issueStatus":"completed"}]}})).into_response(),
                }
            }
        }).get(move |Query(query): Query<std::collections::HashMap<String,String>>| {
            let observed_fallbacks = observed_fallbacks.clone();
            async move {
                let after = query["after"].parse::<i64>().unwrap();
                observed_fallbacks.lock().unwrap().push(after);
                Json(if after == 0 {
                    json!({"events":[{"sequence":7,"payload":{"projectId":"1001","itemId":"issue","assignmentId":"assignment"}}],"cursor":7,"has_more":false})
                } else {
                    json!({"events":[],"cursor":after,"has_more":false})
                })
            }
        }))
        .fallback(move |request: Request| {
            let unexpected_requests = unexpected_requests.clone();
            async move {
                unexpected_requests.lock().unwrap().push(format!("{} {}",request.method(),request.uri().path()));
                axum::http::StatusCode::NOT_FOUND
            }
        });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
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
    let saved = store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id:"original".into(),status:"archived".into(),
        runtime_handle:json!({"origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity","userId":52,"standInId":null},"executionRequest":{"user_id":52}}),
        ..Default::default()
    });
    let follow=store.register_issue_comment_subscription(&json!({"userId":52,"deviceId":"mac","roleId":"@primary","taskId":"original","scope":"explicit","source":{"store":"cloud","kind":"issue","id":"issue","projectId":"1001"},"activation":(chrono::Utc::now()-chrono::Duration::days(60)).to_rfc3339(),"cursor":10})).unwrap();
    let roles = crate::task_runtime::personal_stand_in::stand_in_identities(&saved);
    let role = roles.iter().find(|role| role["id"] == "@primary").unwrap();
    let issue = json!({"id":"issue","cloud_project_id":"1001","permissions":{"execute":true},"tags":[],"status":"in_progress"});
    let event = json!({"commentId":"legacy-reply","projectStore":"cloud","projectId":"1001","issueId":"issue","generationSource":"human","publicationSource":"human","body":"Reply to original","createdAt":chrono::Utc::now().to_rfc3339(),"replyToStandIn":{"userId":52,"roleId":"@primary","taskId":"original","deviceId":"mac"}});
    handler
        .queue_legacy_directed_reply(&store, 52, role, &issue, &event)
        .await
        .unwrap();
    let witness = store
        .issue_comment_subscriptions(52, "mac")
        .unwrap()
        .into_iter()
        .find(|row| row["scope"] == "project_mention")
        .expect("Legacy directed reply registered a durable grant");
    let follow_id = follow["id"].as_str().unwrap();
    let witness_id = witness["id"].as_str().unwrap();
    let inbox_source = json!({"providerId":"wework/issue-events","profile":"52","kind":"issue_inbox","id":backend});

    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(
        store.stand_in_source(52, &inbox_source).unwrap()["cursor"],
        7
    );
    assert_eq!(store.pending_stand_in_dispatches().unwrap().len(), 1);
    let unchanged = store
        .issue_comment_subscription(follow_id)
        .unwrap()
        .unwrap();
    assert_eq!(unchanged["cursor"], 10);
    assert_eq!(unchanged["errorCode"], "cloud_request_failed");
    assert_eq!(*fallback_cursors.lock().unwrap(), vec![0]);
    assert_eq!(
        store
            .issue_comment_subscription(witness_id)
            .unwrap()
            .unwrap()["status"],
        "active"
    );

    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(
        store.stand_in_source(52, &inbox_source).unwrap()["cursor"],
        8
    );
    assert_eq!(store.pending_stand_in_dispatches().unwrap().len(), 2);
    let unchanged = store
        .issue_comment_subscription(follow_id)
        .unwrap()
        .unwrap();
    assert_eq!(unchanged["cursor"], 10);
    assert_eq!(unchanged["errorCode"], "cloud_request_failed");
    assert_eq!(*fallback_cursors.lock().unwrap(), vec![0]);

    handler.collect_stand_in_issue_events().await.unwrap();
    let advanced = store
        .issue_comment_subscription(follow_id)
        .unwrap()
        .unwrap();
    assert_eq!(advanced["cursor"], 12);
    assert_eq!(advanced["retentionGap"]["throughCursor"], 11);
    let status = handler
        .stand_in_processing_status(json!({"userId":52}))
        .unwrap();
    assert_eq!(
        status["feedbackAttention"]["issueRetentionGapsByRole"]["@primary"],
        1
    );
    assert!(advanced["errorCode"].is_null());
    assert!(store
        .pending_issue_feedback(52, "mac")
        .unwrap()
        .iter()
        .any(|row| row["event"]["commentId"] == "feedback" && row["taskId"] == "original"));

    let mut updated = store.personal_stand_in(52, "mac").unwrap();
    updated["primary"]["collaboration"]["projectTrigger"] = json!("assignment");
    store.save_personal_stand_in(52, "mac", updated).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(
        store
            .issue_comment_subscription(witness_id)
            .unwrap()
            .unwrap()["status"],
        "closed"
    );
    assert_eq!(
        store
            .issue_comment_subscription(follow_id)
            .unwrap()
            .unwrap()["status"],
        "closed",
        "A completed Issue must close its explicit follow even without a new comment"
    );
    handler.collect_stand_in_issue_events().await.unwrap();
    {
        let calls = requests.lock().unwrap();
        assert_eq!(calls.len(), 4);
        for (call, after, comment_after) in [
            (&calls[0], 0, 10),
            (&calls[1], 7, 10),
            (&calls[2], 8, 10),
            (&calls[3], 8, 12),
        ] {
            assert_eq!(call["after"], after);
            assert_eq!(
                call["comments"]["sources"],
                json!([{"kind":"issue","id":"issue","after":comment_after}])
            );
        }
    }
    assert_eq!(*fallback_cursors.lock().unwrap(), vec![0, 8]);
    for comment in ["legacy-405", "legacy-404"] {
        assert!(handler
            .read_exact_issue_comment_event(52, "issue", comment)
            .await
            .unwrap()
            .is_none());
    }
    assert!(handler
        .read_exact_issue_comment_event(52, "issue", "denied")
        .await
        .is_err());
    assert_eq!(*fallback_cursors.lock().unwrap(), vec![0, 8]);
    assert!(
        unexpected.lock().unwrap().is_empty(),
        "Normal combined polls and exact lookups must not use another route"
    );
    server.abort();
}

#[tokio::test]
async fn remote_comment_scopes_are_cached_and_revoked_sources_retry_from_a_new_boundary() {
    let discoveries = Arc::new(AtomicU64::new(0));
    let fail_discovery = Arc::new(AtomicBool::new(false));
    let revoke_selected = Arc::new(AtomicBool::new(false));
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let discover = (discoveries.clone(), fail_discovery.clone());
    let feeds = (requests.clone(), revoke_selected.clone());
    let router = Router::new()
        .route("/api/v1/cloud-projects", get(move || {
            let (count, fail) = discover.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                if fail.load(Ordering::SeqCst) {
                    axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response()
                } else {
                    Json(json!({"items":[{"id":"1001"},{"id":"1002"}]})).into_response()
                }
            }
        }))
        .route("/api/v1/stand-in-issue-events", post(move |Json(body): Json<Value>| {
            let (requests, revoked) = feeds.clone();
            async move {
                let sources = body["comments"]["sources"].as_array().unwrap();
                requests.lock().unwrap().extend(sources.iter().cloned());
                let pages: Vec<_> = sources.iter().map(|source| {
                    let mut page = json!({"kind":source["kind"],"id":source["id"],
                        "cursor":source["after"].as_i64().unwrap_or(10),"events":[]});
                    if source["id"] == "1003" && revoked.load(Ordering::SeqCst) {
                        page["unavailable"] = json!(true);
                    }
                    page
                }).collect();
                Json(json!({"events":[],"cursor":0,"has_more":false,"comments":{"sources":pages}}))
            }
        }))
        .route("/api/v1/stand-in-issue-events", get(|| async {
            Json(json!({"events":[],"cursor":0,"has_more":false}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend,
        auth_token: "test".into(),
        authenticated_user_id: Some(52),
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"Review","preferences":"",
        "collaboration":{"enabled":true,"allProjects":true,"projects":[],"excludedProjects":[],
        "projectCommentMode":"all","tags":[],"policy":{"automatic":true,"askBeforeAct":true}}});
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    let polled = || std::mem::take(&mut *requests.lock().unwrap());
    let ids = |sources: &[Value]| {
        let mut ids: Vec<_> = sources
            .iter()
            .map(|source| source["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        ids
    };
    let subscription = |id: &str| {
        store
            .issue_comment_subscriptions(52, "mac")
            .unwrap()
            .into_iter()
            .find(|record| record["source"]["id"] == id && record["scope"] == "project_all")
            .unwrap()
    };

    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 1);
    let activation = subscription("1002")["activation"].clone();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 1);

    // An owner connection change invalidates even a fresh candidate inventory.
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .auth_token = "renewed".into();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 2);
    handler
        .remote_comment_scope_cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .expire();
    fail_discovery.store(true, Ordering::SeqCst);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 3);
    assert_eq!(subscription("1002")["activation"], activation);
    assert_eq!(subscription("1002")["status"], "active");
    fail_discovery.store(false, Ordering::SeqCst);

    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"]["collaboration"]["excludedProjects"] =
        json!([{"id":"1002","store":"cloud"}]);
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 4);
    assert_eq!(subscription("1002")["status"], "closed");

    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"]["collaboration"]["allProjects"] = json!(false);
    settings["primary"]["collaboration"]["projects"] =
        json!([{"id":"1001","store":"cloud"},{"id":"1003","store":"cloud"}]);
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1003"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 4);
    assert_eq!(subscription("1003")["cursor"], 10);
    let activation = subscription("1003")["activation"].clone();

    revoke_selected.store(true, Ordering::SeqCst);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1003"]);
    let revoked = subscription("1003");
    assert_eq!(revoked["status"], "revoked");
    assert!(revoked["revokedAt"].is_string());
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001"]);
    assert_eq!(subscription("1003"), revoked);

    // Age the persisted retry clock deterministically without pausing network
    // operations or waiting a real minute. All activation/collection stays real.
    let expired = (chrono::Utc::now() - chrono::Duration::seconds(61)).to_rfc3339();
    rusqlite::Connection::open(handler.task_store_path.as_ref())
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.revokedAt',?1) WHERE id=?2",
            rusqlite::params![expired, revoked["id"].as_str().unwrap()],
        )
        .unwrap();
    revoke_selected.store(false, Ordering::SeqCst);
    handler.collect_stand_in_issue_events().await.unwrap();
    let sources = polled();
    assert_eq!(ids(&sources), ["1001", "1003"]);
    let restored = subscription("1003");
    assert_eq!(restored["status"], "active");
    assert_ne!(restored["activation"], activation);
    assert_eq!(restored["cursor"], 10);
    let resumed = sources
        .iter()
        .find(|source| source["id"] == "1003")
        .unwrap();
    assert!(resumed["after"].is_null());
    assert_eq!(resumed["since"], restored["activation"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 4);
    server.abort();
}

#[tokio::test]
async fn passive_following_polls_only_active_assignments_and_resumes_after_reopening() {
    let status = Arc::new(Mutex::new("in_progress".to_owned()));
    let terminal = Arc::new(Mutex::new(Value::Null));
    let reopened = Arc::new(Mutex::new(Value::Null));
    let granted = Arc::new(AtomicBool::new(true));
    let discoveries = Arc::new(AtomicU64::new(0));
    let feeds = Arc::new(Mutex::new(Vec::<Value>::new()));
    let fixture = (
        status.clone(),
        terminal.clone(),
        reopened.clone(),
        granted.clone(),
        discoveries.clone(),
        feeds.clone(),
    );
    let router = Router::new()
        .route("/api/v1/stand-in-issue-events", post(move |Json(body): Json<Value>| {
            let fixture = fixture.clone();
            async move {
                let (status, terminal, reopened, granted, discoveries, feeds) = fixture;
                let current_status = status.lock().unwrap().clone();
                let comments = &body["comments"];
                if !comments["discover"].is_null() {
                    assert_eq!(comments["discover"]["scope"], "following");
                    discoveries.fetch_add(1, Ordering::SeqCst);
                    let items = if current_status == "in_progress" && granted.load(Ordering::SeqCst) {
                        vec![json!({"id":"active","projectId":"1001","store":"cloud",
                            "isParticipant":false,"reopenedAt":reopened.lock().unwrap().clone()})]
                    } else { Vec::new() };
                    return Json(json!({"comments":{"sources":[],"items":items,"nextCursor":null}}));
                }
                let sources = comments["sources"].as_array().unwrap();
                feeds.lock().unwrap().extend(sources.iter().cloned());
                let terminal_at = terminal.lock().unwrap().clone();
                let reopened_at = reopened.lock().unwrap().clone();
                let pages: Vec<_> = sources.iter().map(|source| {
                    if !granted.load(Ordering::SeqCst) {
                        return json!({"kind":source["kind"],"id":source["id"],"unavailable":true});
                    }
                    let events = if current_status == "in_progress" && reopened_at.is_string()
                        && source["after"].as_i64() == Some(10) {
                        vec![json!({"sequence":11,"commentId":"after-reopen","projectStore":"cloud",
                            "projectId":"1001","issueId":"active","issueStatus":"in_progress",
                            "assigneeUserId":52,"isParticipant":false,"issueTags":[],
                            "generationSource":"human","publicationSource":"human","actorUserId":"52",
                            "createdAt":reopened_at,"body":"Feedback after reopening","mentions":[]})]
                    } else {Vec::new()};
                    json!({"kind":source["kind"],"id":source["id"],
                        "cursor":if events.is_empty(){10}else{11},"events":events,
                        "issueStatus":current_status,
                        "following":{"projectId":"1001","projectVisible":false,"isParticipant":false,
                            "terminalAt":terminal_at,
                            "reopenedAt":if current_status=="completed"{Value::Null}else{reopened_at.clone()}}})
                }).collect();
                // The source reopens after the completed snapshot is built
                // but before the Executor receives and applies that snapshot.
                if current_status == "completed" && reopened_at.is_string() {
                    *status.lock().unwrap() = "in_progress".into();
                }
                Json(json!({"events":[],"cursor":0,"has_more":false,"comments":{"sources":pages}}))
            }
        }))
        .route("/api/v1/stand-in-issue-events", get(|| async {
            Json(json!({"events":[],"cursor":0,"has_more":false}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: backend,
        auth_token: "test".into(),
        authenticated_user_id: Some(52),
        ..Default::default()
    })));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"] = json!({"enabled":true,"prompt":"Review","preferences":"",
        "collaboration":{"enabled":true,"allProjects":false,
        "projects":[{"id":"1001","store":"cloud"}],"excludedProjects":[],
        "projectCommentMode":"following","tags":[],"policy":{"automatic":true,"askBeforeAct":true,"immediate":false}}});
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    for id in ["active", "historical-completed", "historical-cancelled"] {
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: format!("task-{id}"),
            status: "done".into(),
            created_at: chrono::Utc::now().timestamp_millis(),
            runtime_handle: json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in",
                "userId":52,"standInId":"@primary","projectStore":"cloud","cloudProjectId":"1001","loopItemId":id},
                "executionRequest":{"user_id":52}}),
            ..Default::default()
        });
    }
    let polled = || std::mem::take(&mut *feeds.lock().unwrap());
    let subscription = || {
        let subscriptions = store.issue_comment_subscriptions(52, "mac").unwrap();
        assert_eq!(subscriptions.len(), 1);
        subscriptions.into_iter().next().unwrap()
    };
    handler.collect_stand_in_issue_events().await.unwrap();
    let first = polled();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["id"], "active");
    assert_eq!(discoveries.load(Ordering::SeqCst), 1);
    let first_activation = subscription()["activation"].clone();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(polled().len(), 1);
    assert_eq!(discoveries.load(Ordering::SeqCst), 1);

    let activation =
        chrono::DateTime::parse_from_rfc3339(first_activation.as_str().unwrap()).unwrap();
    let terminal_at = (activation + chrono::Duration::nanoseconds(1)).to_rfc3339();
    let reopened_at = (activation + chrono::Duration::nanoseconds(2)).to_rfc3339();
    assert!(chrono::DateTime::parse_from_rfc3339(&reopened_at).unwrap() <= chrono::Utc::now());
    *terminal.lock().unwrap() = json!(terminal_at);
    *reopened.lock().unwrap() = json!(reopened_at);
    *status.lock().unwrap() = "completed".into();
    // Scope discovery no longer lists this Issue. Its previous active
    // subscription must confirm the exact terminal state before closing.
    handler
        .remote_comment_scope_cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .expire();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(polled().len(), 1);
    assert_eq!(subscription()["status"], "terminal");
    assert_eq!(subscription()["terminalAt"], terminal_at);
    assert_eq!(*status.lock().unwrap(), "in_progress");
    handler.collect_stand_in_issue_events().await.unwrap();
    assert!(polled().is_empty());
    assert_eq!(discoveries.load(Ordering::SeqCst), 2);

    handler
        .remote_comment_scope_cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .expire();
    handler.collect_stand_in_issue_events().await.unwrap();
    let restored = subscription();
    assert_eq!(restored["status"], "active");
    assert_ne!(restored["activation"], first_activation);
    assert_eq!(restored["activation"], reopened_at);
    let sources = polled();
    assert_eq!(sources.len(), 1);
    assert!(sources[0]["after"].is_null());
    assert_eq!(sources[0]["since"], reopened_at);
    assert_eq!(discoveries.load(Ordering::SeqCst), 3);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert!(store
        .pending_issue_feedback(52, "mac")
        .unwrap()
        .iter()
        .any(|feedback| feedback["event"]["commentId"] == "after-reopen"));
    assert_eq!(subscription()["cursor"], 11);
    polled();

    // Completion and reopening can both happen between two exact reads.
    // Even if discovery still sees this Issue as active, the next page must
    // rebase the old grant to the most recent actual reopening.
    let terminal_again = (activation + chrono::Duration::nanoseconds(3)).to_rfc3339();
    // Source history can record both ordered transitions within one clock tick.
    let reopened_again = terminal_again.clone();
    *terminal.lock().unwrap() = json!(terminal_again);
    *reopened.lock().unwrap() = json!(reopened_again);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(polled().len(), 1);
    assert_eq!(subscription()["status"], "terminal");
    assert_eq!(subscription()["terminalAt"], terminal_again);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(subscription()["status"], "active");
    assert_eq!(subscription()["activation"], reopened_again);
    assert_eq!(polled()[0]["since"], reopened_again);

    // Revocation, unlike a confirmed terminal interval, ends the old grant.
    granted.store(false, Ordering::SeqCst);
    handler
        .remote_comment_scope_cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .expire();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(polled().len(), 1);
    let revoked = subscription();
    assert_eq!(revoked["status"], "revoked");
    let expired = (chrono::Utc::now() - chrono::Duration::seconds(61)).to_rfc3339();
    rusqlite::Connection::open(handler.task_store_path.as_ref())
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.revokedAt',?1) WHERE id=?2",
            rusqlite::params![expired, revoked["id"].as_str().unwrap()],
        )
        .unwrap();
    granted.store(true, Ordering::SeqCst);
    handler
        .remote_comment_scope_cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .expire();
    handler.collect_stand_in_issue_events().await.unwrap();
    let restored = subscription();
    assert_eq!(restored["status"], "active");
    assert_ne!(restored["activation"], reopened_again);
    assert_eq!(polled()[0]["since"], restored["activation"]);
    server.abort();
}
