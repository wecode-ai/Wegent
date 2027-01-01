//! Protocol integration: real local persistence, simulated Backend event pages.
use super::*;
use axum::{
    extract::{Query, Request},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use std::sync::atomic::AtomicUsize;

#[tokio::test]
async fn assigned_issue_event_is_durable_before_cursor_advances() {
    let issue = "WEGENTF6A670-206";
    let assignment = "8405062532670463856";
    let cursors = Arc::new(Mutex::new(Vec::new()));
    let observed = cursors.clone();
    let unexpected = Arc::new(Mutex::new(Vec::new()));
    let unexpected_requests = unexpected.clone();
    let unexpected_methods = unexpected.clone();
    let independent_reads = Arc::new(AtomicUsize::new(0));
    let observed_independent_reads = independent_reads.clone();
    let router = Router::new()
        .route("/api/v1/personal-assistant", get(|| async { axum::http::StatusCode::NOT_FOUND }))
        .route("/api/users/me", get(|| async { Json(json!({"id":52})) }))
        .route("/api/v1/stand-in-issue-events", get(move |Query(query): Query<std::collections::HashMap<String,String>>| {
            let after = query["after"].parse::<i64>().unwrap();
            observed.lock().unwrap().push(after);
            async move {
                Json(if after == 0 {
                    json!({"events":[{"sequence":7,"payload":{"projectId":"8308220868516891581","itemId":issue,"assignmentId":assignment}}],"cursor":7,"has_more":false})
                } else if after == 7 {
                    json!({"events":[{"sequence":8,"payload":{"personalIssueId":"independent-issue","assignmentId":"independent-assignment"}}],"cursor":8,"has_more":false})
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
        .route("/api/v1/personal-issues/independent-issue", get(move || {
            observed_independent_reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::http::StatusCode::NOT_FOUND }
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
    settings["primary"] = json!({"enabled":true,"prompt":"Review","preferences":"","collaboration":{"enabled":true,"includeIndependentIssues":true,"allProjects":true,"projects":[],"excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":true}}});
    store.save_personal_stand_in(52, "mac", settings).unwrap();

    handler.collect_stand_in_issue_events().await.unwrap();
    let pending = store.pending_stand_in_dispatches().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].1["notification"]["itemId"], issue);
    assert_eq!(pending[0].1["notification"]["assignmentId"], assignment);
    assert_eq!(pending[0].1["notification"]["recipientUserId"], 52);
    assert!(pending[0].1["lastAttemptAt"].is_number());
    let source = json!({"providerId":"wework/issue-events","profile":"52","kind":"issue_inbox","id":backend});
    assert_eq!(store.stand_in_source(52, &source).unwrap()["cursor"], 7);
    let inbox = IssueInbox {
        connection: handler.backend_connection_snapshot().unwrap().unwrap(),
        user: 52,
        cursor: 7,
        source: source.clone(),
    };

    // Reopening the durable store must resume at the checkpoint without losing intent.
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(*cursors.lock().unwrap(), vec![0, 7]);
    // A delayed empty page must neither compete with thread binding nor rewind the cursor.
    let mut writer = rusqlite::Connection::open(store.path()).unwrap();
    let binding = writer
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    handler
        .commit_issue_inbox_page(&store, &inbox, &json!({"events":[],"cursor":7}))
        .unwrap();
    binding.rollback().unwrap();
    assert_eq!(store.stand_in_source(52, &source).unwrap()["cursor"], 8);
    assert!(
        unexpected.lock().unwrap().is_empty(),
        "Legacy cloud mention-only intake must not discover or poll additional sources"
    );
    let pending = store.pending_stand_in_dispatches().unwrap();
    assert_eq!(pending.len(), 2);
    assert!(pending.iter().any(|(_, intent)| {
        intent["notification"]["personalIssueId"] == "independent-issue"
            && intent["lastAttemptAt"].is_null()
    }));

    // Fresh polled work must recheck current authority during this scheduler
    // tick, not wait another full collection interval.
    handler.flush_stand_in_dispatches().await.unwrap();
    assert_eq!(
        independent_reads.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert!(!store
        .pending_stand_in_dispatches()
        .unwrap()
        .iter()
        .any(|(_, intent)| { intent["notification"]["personalIssueId"] == "independent-issue" }));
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
    let assistant_state = Arc::new(Mutex::new((
        axum::http::StatusCode::OK,
        json!({"assistant":{"definitions":[{"roleId":"@primary","bot":{"spec":{"execution_policy":{"environment_id":"remote-exec"}}}}]}}),
    )));
    let state_for_route = assistant_state.clone();
    let account_reads = Arc::new(AtomicUsize::new(0));
    let observed_account_reads = account_reads.clone();
    let router = Router::new()
        .route("/api/v1/personal-assistant", get(move || {
            observed_account_reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (status, body) = state_for_route.lock().unwrap().clone();
            async move { (status, Json(body)) }
        }))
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
    // An enabled assistant without an inbox or remote comment consumer must
    // make no cloud requests during an idle tick.
    settings["primary"] = json!({"enabled":true,"prompt":"Review","preferences":"","collaboration":{"enabled":false,"allProjects":false,"projects":[],"excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":true}}});
    settings = store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(account_reads.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(unexpected.lock().unwrap().is_empty());
    assert!(requests.lock().unwrap().is_empty());
    assert!(fallback_cursors.lock().unwrap().is_empty());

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

    // A superseded device must pause both inbox and comment consumers, leaving
    // the durable checkpoints and existing directed-reply grant intact.
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(account_reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(requests.lock().unwrap().is_empty());
    assert!(fallback_cursors.lock().unwrap().is_empty());
    assert!(store.pending_stand_in_dispatches().unwrap().is_empty());
    assert_eq!(
        store
            .issue_comment_subscription(follow_id)
            .unwrap()
            .unwrap(),
        follow
    );
    assert_eq!(
        store
            .issue_comment_subscription(witness_id)
            .unwrap()
            .unwrap(),
        witness
    );

    // A transient account lookup failure also pauses collection without advancing
    // either cursor. When access returns, the original checkpoints are resumed.
    *assistant_state.lock().unwrap() = (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Value::Null);
    assert!(handler.collect_stand_in_issue_events().await.is_err());
    assert!(requests.lock().unwrap().is_empty());
    assert!(fallback_cursors.lock().unwrap().is_empty());
    assert_eq!(
        store
            .issue_comment_subscription(follow_id)
            .unwrap()
            .unwrap(),
        follow
    );
    assert_eq!(
        store
            .issue_comment_subscription(witness_id)
            .unwrap()
            .unwrap(),
        witness
    );

    *assistant_state.lock().unwrap() = (axum::http::StatusCode::NOT_FOUND, Value::Null);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(account_reads.load(std::sync::atomic::Ordering::SeqCst), 3);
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
    let independent_reads = Arc::new(AtomicUsize::new(0));
    let independent = independent_reads.clone();
    let discover = (discoveries.clone(), fail_discovery.clone());
    let feeds = (requests.clone(), revoke_selected.clone());
    let router = Router::new()
        .route("/api/v1/personal-assistant", get(|| async { axum::http::StatusCode::NOT_FOUND }))
        .route("/api/v1/personal-issues", get(move |request: Request| {
            let attempt = independent.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(request.uri().query(), Some("scope=participating&include_completed=true"));
                if attempt < 2 {
                    axum::http::StatusCode::UNAUTHORIZED.into_response()
                } else {
                    Json(json!({"items":[]})).into_response()
                }
            }
        }))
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
        "includeIndependentIssues":true,"independentCommentMode":"all",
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

    // An unauthorized list must not be retried on every feed tick.
    assert_eq!(independent_reads.load(Ordering::SeqCst), 1);

    // Projects refresh after one minute, but the denied list waits five.
    let age_cache = |seconds| {
        handler
            .remote_comment_scope_cache
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .age(Duration::from_secs(seconds));
    };
    age_cache(60);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 2);
    assert_eq!(independent_reads.load(Ordering::SeqCst), 1);
    age_cache(240);
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1002"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 3);
    assert_eq!(independent_reads.load(Ordering::SeqCst), 2);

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
    assert_eq!(discoveries.load(Ordering::SeqCst), 4);
    assert_eq!(independent_reads.load(Ordering::SeqCst), 3);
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
    assert_eq!(discoveries.load(Ordering::SeqCst), 5);
    assert_eq!(subscription("1002")["activation"], activation);
    assert_eq!(subscription("1002")["status"], "active");
    fail_discovery.store(false, Ordering::SeqCst);

    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"]["collaboration"]["excludedProjects"] =
        json!([{"id":"1002","store":"cloud"}]);
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 6);
    assert_eq!(subscription("1002")["status"], "closed");

    let mut settings = store.personal_stand_in(52, "mac").unwrap();
    settings["primary"]["collaboration"]["allProjects"] = json!(false);
    settings["primary"]["collaboration"]["projects"] =
        json!([{"id":"1001","store":"cloud"},{"id":"1003","store":"cloud"}]);
    store.save_personal_stand_in(52, "mac", settings).unwrap();
    handler.collect_stand_in_issue_events().await.unwrap();
    assert_eq!(ids(&polled()), ["1001", "1003"]);
    assert_eq!(discoveries.load(Ordering::SeqCst), 6);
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
    assert_eq!(discoveries.load(Ordering::SeqCst), 6);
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
        .route("/api/v1/personal-assistant", get(|| async { axum::http::StatusCode::NOT_FOUND }))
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
