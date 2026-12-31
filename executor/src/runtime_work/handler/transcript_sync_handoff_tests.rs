// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{
    handler::{
        handoff::{HandoffPreparation, ParsedHandoffTarget},
        tests::{cleanup_event, install_native_history, isolated_runtime_work_handler_for_device},
    },
    store::{HandoffSessionCommit, HandoffWrite, PortableTurnStatus},
};
use sha2::{Digest, Sha256};

const TASK: &str = "conversation";

async fn complete_codex_turn(
    handler: &RuntimeWorkRpcHandler,
    db: &rusqlite::Connection,
    mut request: ExecutionRequest,
    thread: &str,
    answer: &str,
) {
    let (cancel, _cancelled) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution = handler.start_local_task_execution(TASK.into(), cancel, stop);
    let candidate = codex_portable_candidate_input(&request);
    let deliver = handler
        .prepare_codex_turn_input_delivery(TASK, &mut request, None, candidate)
        .await
        .unwrap()
        .unwrap();
    let handoff = thread != "thread-1";
    if handoff {
        assert!(providers::handoff_launch(&request).is_some());
        let mut stale = request.clone();
        stale
            .extra
            .insert("handoffLaunchToken".into(), json!("superseded"));
        assert!(!handler.register_thread_event_route(thread, TASK.into(), stale, true));
        assert!(!handler.register_thread_event_route(
            "thread-1",
            TASK.into(),
            request.clone(),
            true
        ));
        assert_eq!(
            handler
                .store
                .read_task(TASK, |task| task.thread_id.is_none()),
            Some(true)
        );
        // A metadata-only bind must never replace the whole task and its history.
        db.execute_batch(
            "CREATE TRIGGER reject_task_replacement BEFORE INSERT ON runtime_work_tasks
            BEGIN SELECT RAISE(ABORT,'unexpected full task write'); END;",
        )
        .unwrap();
    }
    assert!(handler.register_thread_event_route(thread, TASK.into(), request.clone(), true));
    if handoff {
        db.execute_batch("DROP TRIGGER reject_task_replacement")
            .unwrap();
        assert_eq!(handler.store.canonical_local_task_id(thread), TASK);
        assert!(handler
            .store
            .active_handoff_segment(TASK)
            .unwrap()
            .unwrap()
            .native_session_id
            .is_none());
    }
    deliver(thread, request.prompt.as_str()).unwrap();
    handler.route_codex_notification(json!({"method":"turn/started","params":{
        "threadId":thread,"turn":{"id":"turn-1","status":"inProgress"}
    }}));
    handler.bind_native_turn_start(TASK, &request, execution, thread, "turn-1");
    handler.record_runtime_turn_id(TASK, &request.subtask_id, "turn-1", None);
    request.subtask_id = "turn-1".into();
    handler.update_thread_event_route_request(thread, TASK, request.clone());
    if handoff {
        use crate::runtime_work::api_context::portable_handoff_context;
        assert!(portable_handoff_context(&request.extra).is_some());
        let routing = handler.thread_event_routing.lock().unwrap();
        let routed = &routing.routes[thread].request;
        assert!(portable_handoff_context(&routed.extra).is_none());
        assert_eq!(
            providers::handoff_launch(routed),
            providers::handoff_launch(&request)
        );
    }
    let done = |session: &str, reply: &str| {
        json!({"method":"turn/completed","params":{
            "threadId":session,"turn":{"id":"turn-1","status":"completed","items":[
                {"type":"agentMessage","id":"final","phase":"final_answer","text":reply}
            ]}
        }})
    };
    if handoff {
        handler.route_codex_notification(done("thread-1", "Late old answer"));
    }
    handler.route_codex_notification(done(thread, answer));
    handler.route_codex_notification(done(thread, "Duplicate answer"));
    if handoff {
        let generation = || {
            db.query_row("SELECT generation FROM runtime_work_import", [], |row| {
                row.get::<_, u64>(0)
            })
            .unwrap()
        };
        let before = generation();
        assert!(handler.register_thread_event_route(thread, TASK.into(), request.clone(), false));
        assert!(handler.register_thread_event_route(thread, TASK.into(), request, false));
        assert_eq!(generation(), before);
        assert_eq!(
            handler
                .store
                .read_task(TASK, |task| task.runtime_handle.get("messages").is_none()),
            Some(true)
        );
    }
    assert!(handler.finish_local_task_execution(TASK, execution));
}

async fn switch_to(
    handler: &RuntimeWorkRpcHandler,
    runtime: &str,
    text: &str,
) -> Result<ExecutionRequest, AppIpcError> {
    let link = handler.store.get_task(TASK).unwrap();
    let target = ParsedHandoffTarget {
        expected_segment_id: link.active_segment_id.clone(),
        runtime: runtime.into(),
        model_label: runtime.into(),
        reason: "provider_switch".into(),
        ..Default::default()
    };
    let mut request = ExecutionRequest {
        task_id: TASK.into(),
        prompt: json!(text),
        ..Default::default()
    };
    let mut payload = json!({"taskId":TASK,"clientUserMessageId":text,"message":text});
    let prepared = handler
        .prepare_and_commit_handoff(TASK, &link, &target, &mut payload, &mut request, false)
        .await?;
    assert!(matches!(prepared, HandoffPreparation::Launch { .. }));
    let (scope, generation) = handler.verified_portable_scope().unwrap();
    handler
        .store
        .enroll_portable_continuation(TASK, &request.subtask_id, &scope, &generation)
        .unwrap();
    if runtime == "claude_code" {
        assert!(handler.record_shell_user_message(
            TASK,
            &link.workspace_path,
            &request,
            &payload,
            None
        ));
    }
    Ok(request)
}

async fn switch_while_delivery_waits(
    handler: &RuntimeWorkRpcHandler,
    outgoing: &str,
    text: &str,
) -> Result<ExecutionRequest, AppIpcError> {
    let delivery = handler.codex_notification_delivery.clone();
    let (started, blocked) = oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let barrier = tokio::task::spawn_blocking(move || {
        let _delivery = delivery.lock().unwrap();
        started.send(()).unwrap();
        wait.recv_timeout(Duration::from_secs(10))
            .expect("release delivery after handoff");
    });
    blocked.await.unwrap();
    let child = format!("child-{text}");
    let mut router = handler.clone();
    let (tx, mut rx) = broadcast::channel(16);
    router.event_tx = Some(tx);
    let message = json!({
        "method":"item/completed","params":{"threadId":outgoing,"turnId":"turn-1",
            "item":{"id":text,"type":"collabAgentToolCall","tool":"spawnAgent",
                "receiverThreadIds":[child],"status":"completed"}}
    });
    let event = tokio::task::spawn_blocking(move || router.route_codex_notification(message));
    // Registration proves the notification passed the original session check.
    tokio::time::timeout(Duration::from_secs(3), async {
        while !handler.thread_event_route_exists(&child) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("nested route before delivery");
    let result = switch_to(handler, "claude_code", text).await;
    release.send(()).unwrap();
    barrier.await.unwrap();
    event.await.unwrap();
    if result.is_ok() {
        assert!(!handler.thread_event_route_exists(&child));
        assert!(
            rx.is_empty(),
            "retired notification reached the new conversation"
        );
    } else {
        assert!(handler.thread_event_route_exists(&child));
        assert_eq!(
            rx.try_recv().unwrap()["event"],
            "response.subagent.activity"
        );
    }
    result
}

fn install_previous_codex_turn(
    handler: &mut RuntimeWorkRpcHandler,
    history: PathBuf,
    thread: &str,
    old_text: &str,
) {
    install_native_history(
        handler,
        &history,
        vec![json!({
            "id":"turn-1","status":"completed","items":[
                {"id":"input","type":"userMessage","content":[{"type":"text","text":old_text}]},
                {"id":"final","type":"agentMessage","text":format!("{old_text} answer"),"phase":"final_answer"}
            ]
        })],
        None,
    );
    fs::write(
        history.join("thread_read.json"),
        json!({"thread":{"id":thread,"cwd":history,"historyMode":"paginated"}}).to_string(),
    )
    .unwrap();
}

fn complete_claude_turn(handler: &RuntimeWorkRpcHandler, claude: &ExecutionRequest, text: &str) {
    let session = uuid::Uuid::new_v4().to_string();
    assert!(handler
        .deliver_portable_shell_input(TASK, &claude.subtask_id, None)
        .unwrap());
    let (segment, token) = providers::handoff_launch(claude).unwrap();
    let reply = TurnSettlement::from_outcome(Ok(&ExecutionOutcome::Completed {
        content: format!("{text} answer"),
    }))
    .unwrap()
    .assistant_message(TASK, claude, Vec::new(), now_ms());
    handler
        .store
        .record_shell_outcome_if(
            TASK,
            &claude.subtask_id,
            reply,
            now_ms(),
            Some(PortableTurnStatus::Completed),
            Some(HandoffWrite::Bind(HandoffSessionCommit {
                segment,
                token,
                runtime: "claude_code",
                session: &session,
                portable_session: &session,
            })),
            |_| true,
            |link| link.runtime_handle["executorSession"] = json!({"sessionId":session}),
        )
        .unwrap()
        .unwrap();
}

#[test]
fn codex_handoff_sync_keeps_reused_native_turn_ids_separate_after_restart() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let database = root.path().join("index.sqlite");
        let index = root.path().join("index.json");
        let mut handler = isolated_runtime_work_handler_for_device(root.path(), "device");
        handler.store = RuntimeWorkStore::open_device(index.clone(), &database, true);
        let scope = format!(
            "{:x}",
            Sha256::digest(br#"["wework-sync-account-v1","https://backend.test/api",7]"#)
        );
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "https://backend.test".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        handler.set_portable_scope(Some(&scope)).unwrap();
        let mut link = RuntimeTaskLink::new_pending(
            TASK.into(),
            workspace.display().to_string(),
            "Chat".into(),
        );
        link.runtime_handle["portableInitialCodexTurn"] = json!({"requestTurnId":"first"});
        set_runtime_handle_messages(
            &mut link.runtime_handle,
            vec![json!({
                "id":"opening","turnId":"first","role":"user","content":"First","status":"done"
            })],
        );
        handler
            .store
            .try_create_scoped_task(link, &scope, "first")
            .unwrap();
        let first = ExecutionRequest {
            task_id: TASK.into(),
            subtask_id: "first".into(),
            prompt: json!("First"),
            ..Default::default()
        };
        let db = rusqlite::Connection::open(&database).unwrap();
        complete_codex_turn(&handler, &db, first, "thread-1", "First answer").await;

        let mut expected = vec![("first".to_owned(), "First", Some("thread-1"))];
        for (outgoing, old_text, middle, incoming, text) in [
            ("thread-1", "First", "Second", "thread-2", "Third"),
            ("thread-2", "Third", "Fourth", "thread-3", "Fifth"),
        ] {
            let history = root.path().join(outgoing);
            install_previous_codex_turn(&mut handler, history, outgoing, old_text);
            if outgoing == "thread-1" {
                db.execute_batch(
                    "CREATE TRIGGER reject_switch BEFORE INSERT ON runtime_work_handoff_segments
                    BEGIN SELECT RAISE(ABORT,'switch interrupted'); END;",
                )
                .unwrap();
                let rejected = switch_while_delivery_waits(&handler, outgoing, "interrupted")
                    .await
                    .unwrap_err();
                assert_eq!(rejected.code, "storage_error");
                db.execute_batch("DROP TRIGGER reject_switch").unwrap();
            }
            let claude = switch_while_delivery_waits(&handler, outgoing, middle)
                .await
                .unwrap();
            assert!(!handler.thread_event_route_exists(outgoing));
            assert!(!handler.thread_event_route_exists("child-interrupted"));
            assert!(!handler.register_thread_event_route(
                outgoing,
                TASK.to_owned(),
                ExecutionRequest::default(),
                true
            ));
            handler
                .codex_app_server
                .request("test/stop", json!({}))
                .await
                .unwrap();
            complete_claude_turn(&handler, &claude, middle);
            expected.push((claude.subtask_id, middle, None));
            let next = switch_to(&handler, "codex", text).await.unwrap();
            expected.push((next.subtask_id.clone(), text, Some(incoming)));
            complete_codex_turn(&handler, &db, next, incoming, &format!("{text} answer")).await;
            let stale = handler
                .compact_task(json!({"taskId":TASK,"threadId":outgoing}))
                .await
                .unwrap_err();
            assert_eq!(stale.code, "stale_handoff_session");
            assert!(!handler.thread_event_route_exists(outgoing));
            assert!(handler.thread_event_route_exists(incoming));
        }
        handler.store = RuntimeWorkStore::open_device(index, &database, false);
        assert_eq!(handler.store.canonical_local_task_id("thread-3"), TASK);
        assert!(handler
            .store
            .has_user_message_presentation(TASK, "Second")
            .unwrap());
        let page = handler
            .read_scoped_portable_feed(json!({"accountScope":scope}))
            .unwrap();
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), expected.len());
        for (item, (request, text, thread)) in items.iter().zip(expected) {
            assert_eq!(item["turnId"], request);
            let turn = handler
                .read_scoped_portable_feed(json!({
                    "accountScope":scope,"receiptId":item["receiptId"]
                }))
                .unwrap();
            assert_eq!(
                turn,
                json!({"status":"completed","userText":text,"assistantText":format!("{text} answer")})
            );
            if let Some(thread) = thread {
                let identity: (String, String) = db
                    .query_row(
                        "SELECT native_session_id, native_turn_id FROM runtime_work_portable_feed
                         WHERE task_id=?1 AND turn_id=?2",
                        [TASK, request.as_str()],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(identity, (thread.to_owned(), "turn-1".to_owned()));
            }
        }
        Box::pin(verify_archive_after_handoffs(
            &mut handler,
            root.path().join("archive"),
            &scope,
        ))
        .await;
    });
}

async fn verify_archive_after_handoffs(
    handler: &mut RuntimeWorkRpcHandler,
    history: PathBuf,
    scope: &str,
) {
    install_previous_codex_turn(handler, history.clone(), "thread-3", "Fifth");
    let address = json!({"taskId": TASK});
    let fail_once = |method: &str, message: &str| {
        fs::write(
            history.join(format!("thread_{method}.error-once.json")),
            json!({"code":-32000,"message":message}).to_string(),
        )
        .unwrap();
    };
    fs::write(history.join("thread_archive.json"), "{}").unwrap();
    fs::write(history.join("thread_delete.json"), "{}").unwrap();
    fail_once("archive", "no rollout found for thread id thread-3");
    let rejected = handler.archive_task(address.clone()).await.unwrap();
    assert_eq!(rejected["accepted"], false, "{rejected}");
    assert!(rejected["error"]
        .as_str()
        .unwrap()
        .contains("no rollout found"));
    let feed = handler
        .read_scoped_portable_feed(json!({"accountScope":scope}))
        .unwrap();
    assert_eq!(feed["items"].as_array().unwrap().len(), 5);
    assert_eq!(handler.store.get_task(TASK).unwrap().handoff_count, 4);

    let archived = handler.archive_task(address.clone()).await.unwrap();
    assert_eq!(archived["accepted"], true, "{archived}");
    // Drive the inline cleanup path so the failure and retry have a deterministic boundary.
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    drop(rx);
    handler.archived_delete_tx = tx;
    fail_once("delete", "native deletion interrupted");
    let rejected = handler
        .delete_archived_tasks_bulk(json!({
            "items":[{"taskId":TASK,"threadId":"thread-3"}]
        }))
        .await
        .unwrap();
    assert_eq!(rejected["deletedCount"], 0, "{rejected}");
    assert_eq!(rejected["results"][0]["accepted"], false);
    let retained = handler.store.get_task(TASK).unwrap();
    assert_eq!(retained.status, "archived");
    assert_eq!(retained.handoff_count, 4);
    assert!(!handler.archived_link_is_deleted(&retained));
    for thread in ["thread-1", "thread-2", "thread-3"] {
        assert!(
            !handler.store.is_deleted_archived_task_id(thread),
            "{thread}"
        );
    }

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let (events, mut receiver) = tokio::sync::broadcast::channel(16);
    handler.archived_delete_tx = tx;
    handler.event_tx = Some(events);
    handler.spawn_archived_delete_worker(rx);
    // A later fork dependency must not replay the already deleted history.
    fs::write(
        history.join("thread_delete.error-after-first.json"),
        json!({"code":-32000,"message":"forked history still references it"}).to_string(),
    )
    .unwrap();
    let deleted = handler.delete_archived_task(address).await.unwrap();
    assert_eq!(deleted["deleted"], true, "{deleted}");
    assert_eq!(deleted["cleanup"]["background"], true);
    let event = cleanup_event(&mut receiver).await;
    assert_eq!(event["payload"]["taskId"], TASK);
    assert_eq!(
        event["payload"]["data"]["archiveCleanup"]["errors"],
        json!([])
    );
    assert!(handler.store.get_task(TASK).is_none());
    for thread in ["thread-1", "thread-2", "thread-3"] {
        assert!(
            handler.store.is_deleted_archived_task_id(thread),
            "{thread}"
        );
    }
    let calls = fs::read_to_string(history.join("requests.jsonl")).unwrap();
    let deleted = calls
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|call| call["method"] == "thread/delete")
        .map(|call| call["params"]["threadId"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(
        deleted,
        ["thread-2", "thread-2", "thread-1", "thread-1", "thread-3"]
    );
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
}
