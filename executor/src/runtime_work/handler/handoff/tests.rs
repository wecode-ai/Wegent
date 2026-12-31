// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::transcript_read_link::handoff_page;
use crate::runtime_work::store::HandoffWrite;
use rusqlite::Connection;

fn sqlite_test_handler() -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
    let dir = tempfile::tempdir().unwrap();
    let handler = sqlite_handler_in(dir.path());
    (dir, handler)
}

fn sqlite_handler_in(dir: &std::path::Path) -> RuntimeWorkRpcHandler {
    std::fs::create_dir_all(dir.join("workspace")).unwrap();
    let index_path = dir.join("index.json");
    let db_path = dir.join("tasks.sqlite");
    let (event_tx, _) = tokio::sync::broadcast::channel(16);
    let mut handler =
        RuntimeWorkRpcHandler::with_event_sender("device-test", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::open_device(index_path, &db_path, true);
    handler
}

#[test]
fn archived_handoff_retries_failed_managed_profile_cleanup() {
    use crate::runtime_work::handler::providers::antigravity::{self, catalog};
    use std::fs;

    crate::test_env::run_with_executor_home(async {
        let (dir, mut handler) = sqlite_test_handler();
        let workspace = dir.path().join("workspace");
        let mut launch = antigravity::launch("agy", None, workspace.clone());
        let route = catalog::bind(&mut launch, "task", &json!({
            "wework_model_kind":"model-interface", "upstream_api_format":"openai-chat-completions",
            "base_url":"http://127.0.0.1:1/v1", "model_id":"review", "api_key":"fixture"
        })).await.unwrap();
        let profile = std::path::PathBuf::from(&launch.env["GEMINI_HOME"]);
        assert!(profile.join("config/config.json").is_file());
        drop(route);
        let source = handler
            .store
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                workspace_path: workspace.to_string_lossy().into_owned(),
                runtime: "acp".into(),
                status: "done".into(),
                runtime_handle: json!({
                    "providerInstanceId": antigravity::ANTIGRAVITY_ID,
                    "providerRevision": catalog::MANAGED_REVISION,
                    "executorSession":{"sessionId":"original"},
                    "messages":[{"id":"first","role":"user","turnId":"first","content":"Draft"}]
                }),
                ..Default::default()
            })
            .unwrap();
        let target = ParsedHandoffTarget {
            runtime: "claude_code".into(),
            model_label: "Claude Code".into(),
            reason: "provider_switch".into(),
            ..Default::default()
        };
        let mut request = ExecutionRequest {
            task_id: "task".into(),
            prompt: json!("Continue"),
            ..Default::default()
        };
        let mut payload =
            json!({"taskId":"task","clientUserMessageId":"second","message":"Continue"});
        let HandoffPreparation::Launch { segment_id, .. } = handler
            .prepare_and_commit_handoff("task", &source, &target, &mut payload, &mut request, false)
            .await
            .unwrap()
        else {
            panic!("Expected a new Claude segment")
        };
        assert!(handler
            .store
            .finish_handoff_segment_first_turn(
                "task",
                &segment_id,
                HandoffExecutionState::Completed,
                Some("current"),
            )
            .unwrap());
        let address = json!({"taskId":"task"});
        let archived = handler.archive_task(address.clone()).await.unwrap();
        assert_eq!(archived["accepted"], true, "{archived}");
        assert!(profile.is_dir());

        // Make cleanup fail on the original profile path, then repair the filesystem.
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        drop(rx);
        handler.archived_delete_tx = tx;
        let saved = profile.with_extension("saved");
        fs::rename(&profile, &saved).unwrap();
        fs::write(&profile, "occupied").unwrap();
        let failed = handler.delete_archived_task(address.clone()).await.unwrap();
        assert_eq!(failed["accepted"], false, "{failed}");
        let retained = handler.store.get_task("task").unwrap();
        assert_eq!(retained.runtime, "claude_code");
        assert!(!handler.archived_link_is_deleted(&retained));
        fs::remove_file(&profile).unwrap();
        fs::rename(saved, &profile).unwrap();

        // Hold the restore at worktree acquisition. A concurrent deletion must
        // check the restored revision before touching any provider data.
        let paths = retained.associated_worktree_paths();
        {
            let held = handler.lock_worktree_lifecycle_paths(&paths).await;
            let mut restoring = Box::pin(handler.unarchive_task(address.clone()));
            assert!(futures_util::poll!(&mut restoring).is_pending());
            let mut stale_delete = Box::pin(handler.delete_archived_task(address.clone()));
            assert!(futures_util::poll!(&mut stale_delete).is_pending());
            drop(held);
            let (restored, stale) = tokio::join!(restoring, stale_delete);
            assert_eq!(restored.unwrap()["accepted"], true);
            assert_eq!(stale.unwrap()["accepted"], false);
            assert_eq!(handler.store.get_task("task").unwrap().status, "active");
            assert!(profile.is_dir());
        }
        let archived = handler.archive_task(address.clone()).await.unwrap();
        assert_eq!(archived["accepted"], true, "{archived}");

        // A second executor has an independent send gate. Its in-flight
        // restore must still respect a deletion committed in the same database.
        let peer = sqlite_handler_in(dir.path());
        let held = peer.lock_worktree_lifecycle_paths(&paths).await;
        let mut restoring = Box::pin(peer.unarchive_task(address.clone()));
        assert!(futures_util::poll!(&mut restoring).is_pending());

        // Queue deletion before starting the worker, leaving a deterministic
        // interval between the durable receipt and removal of the old profile.
        let (tx, pending) = tokio::sync::mpsc::unbounded_channel();
        handler.archived_delete_tx = tx;
        let deleted = handler.delete_archived_task(address.clone()).await.unwrap();
        assert_eq!(deleted["deleted"], true, "{deleted}");
        assert_eq!(deleted["cleanup"]["background"], true);
        drop(held);
        assert_eq!(restoring.await.unwrap_err().code, "unarchive_failed");
        let rejected = handler.unarchive_task(address).await.unwrap();
        assert_eq!(rejected["accepted"], false, "{rejected}");
        assert_eq!(handler.store.get_task("task").unwrap().status, "archived");
        assert!(profile.is_dir());

        // Recover the committed request even if the original queue was lost.
        drop(pending);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let (events, mut receiver) = tokio::sync::broadcast::channel(16);
        handler.archived_delete_tx = tx;
        handler.event_tx = Some(events);
        handler.spawn_archived_delete_worker(rx);
        let event = crate::runtime_work::handler::tests::cleanup_event(&mut receiver).await;
        assert_eq!(
            event["payload"]["data"]["archiveCleanup"]["errors"],
            json!([])
        );
        assert!(!profile.try_exists().unwrap());
        assert!(handler.store.get_task("task").is_none());
    });
}

#[test]
fn handoff_preserves_a_paused_sequence_and_rejects_goals_on_acp_before_switching() {
    crate::test_env::run_with_executor_home(async {
        let (dir, handler) = sqlite_test_handler();
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: "task".into(),
            runtime: "claude_code".into(),
            workspace_path: dir.path().join("workspace").to_string_lossy().into_owned(),
            status: "done".into(),
            goal_status: Some("paused".into()),
            runtime_handle: json!({
                "goal":{"objective":"Write a draft","status":"paused"},
                "executorSession":{"sessionId":"source"},
                "messages":[{"id":"original","role":"user","turnId":"first","content":"Draft"}]
            }),
            ..Default::default()
        });
        let rpc = |method: &str, payload: Value| {
            handler.handle_app_runtime_rpc(
                json!({"method":method,"payload":payload}),
                LocalEndpointRole::Owner,
            )
        };
        rpc("runtime.tasks.sequence.append", json!({
            "taskId":"task", "batch":{"id":"group","steps":[{"id":"step","mode":"normal","content":"Proofread"}]}
        })).await.unwrap();
        let cleared = rpc("runtime.tasks.goal.clear", json!({"taskId":"task"}))
            .await
            .unwrap();
        assert_eq!(cleared["cleared"], true);
        let before = rpc("runtime.tasks.sequence.get", json!({"taskId":"task"}))
            .await
            .unwrap();
        assert_eq!(before["stopReason"], "goal_removed");
        let send = json!({
            "address":{"deviceId":"device-test","runtime":"claude_code"},
            "handoffTaskId":"task","handoffTarget":{"runtime":"codex"},
            "message":"Continue","clientUserMessageId":"next",
            "executionRequest":{"task_id":"task","subtask_id":"next","prompt":"Continue","new_session":true}
        });
        let blocked = rpc("runtime.tasks.send", send.clone()).await.unwrap_err();
        assert_eq!(blocked.code, "task_busy");
        assert_eq!(
            rpc("runtime.tasks.sequence.get", json!({"taskId":"task"}))
                .await
                .unwrap(),
            before
        );
        rpc("runtime.tasks.sequence.change",json!({
            "taskId":"task","revision":before["revision"],"change":{"action":"remove","id":"step"}
        })).await.unwrap();
        for key in ["initialGoal", "initial_goal"] {
            let mut goal = send.clone();
            goal["handoffTarget"] = json!({"runtime":"acp","providerInstanceId":"local-provider"});
            goal[key] = json!({"objective":"Continue"});
            assert_eq!(
                rpc("runtime.tasks.send", goal).await.unwrap_err().code,
                "handoff_not_allowed"
            );
        }
        assert!(handler
            .store
            .active_handoff_segment("task")
            .unwrap()
            .is_none());
        let receipt = rpc("runtime.tasks.send", send.clone()).await.unwrap();
        assert_eq!(receipt["runtime"], "codex");
        assert_eq!(receipt["status"], "queued");
        assert_eq!(receipt["queuePosition"], 1);
        let replay = rpc("runtime.tasks.send", send.clone()).await.unwrap();
        assert_eq!(replay["replayed"], true);
        assert_eq!(replay["accepted"], true);
        assert_eq!(replay["status"], "queued");
        assert_eq!(replay["queuePosition"], receipt["queuePosition"]);
        assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.len(), 1);
        assert_eq!(
            handler
                .store
                .active_handoff_segment("task")
                .unwrap()
                .unwrap()
                .runtime,
            "codex"
        );

        let mut attempt = replay["segment"].clone();
        for _ in 0..2 {
            rpc("runtime.tasks.cancel", json!({"taskId":"task"}))
                .await
                .unwrap();
            let cancelled = rpc("runtime.tasks.send", send.clone()).await.unwrap();
            assert_eq!(cancelled["recoveryRequired"], true);
            assert_ne!(cancelled["status"], "queued");
            assert!(cancelled["queuePosition"].is_null());

            let retry = rpc(
                "runtime.tasks.handoff.retry",
                json!({
                    "taskId":"task", "segmentId":attempt["segmentId"],
                    "expectedFirstTurnId":attempt["firstTurnId"]
                }),
            )
            .await
            .unwrap();
            assert_eq!(retry["status"], "queued");
            assert_eq!(retry["queuePosition"], 1);
            let stale = rpc("runtime.tasks.send", send.clone()).await.unwrap();
            assert_eq!(stale["replayed"], true);
            assert_ne!(stale["status"], "queued");
            assert!(stale["queuePosition"].is_null());
            assert_ne!(stale["segment"]["firstTurnId"], attempt["firstTurnId"]);
            assert_eq!(
                stale["segment"]["handoffMeta"]["retryClientMessageId"],
                retry["clientUserMessageId"]
            );
            attempt = stale["segment"].clone();
        }
    });
}

#[test]
fn handoff_commit_does_not_block_other_codex_notifications() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _home = crate::test_env::isolated_executor_home(home.path());
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
        .block_on(verify_handoff_notification_delivery());
}

async fn verify_handoff_notification_delivery() {
    let (dir, mut handler) = sqlite_test_handler();
    let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
    super::super::tests::install_native_history(
        &mut handler,
        dir.path(),
        vec![
            json!({"id":"first","status":"completed","items":[{"id":"input","type":"userMessage","content":[{"type":"text","text":"Start"}]}]}),
        ],
        None,
    );
    for (task, thread) in [("a", "thread-1"), ("b", "thread-2")] {
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: task.into(),
            thread_id: Some(thread.into()),
            runtime: "codex".into(),
            workspace_path: dir.path().join("workspace").display().to_string(),
            status: "done".into(),
            ..Default::default()
        });
        assert!(handler.register_thread_event_route(
            thread,
            task.into(),
            ExecutionRequest {
                task_id: task.into(),
                subtask_id: "first".into(),
                ..Default::default()
            },
            false
        ));
    }
    db.execute_batch("CREATE TRIGGER reject_switch BEFORE INSERT ON runtime_work_handoff_segments BEGIN SELECT RAISE(ABORT,'interrupted'); END;").unwrap();
    let gate = handler.task_send_gate("a");
    for interrupted in [true, false] {
        let (start, started) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        *gate.before_handoff_publish.lock().unwrap() = Some(Box::new(move || {
            start.send(()).unwrap();
            tokio::task::block_in_place(|| wait.recv_timeout(Duration::from_secs(10))).unwrap();
        }));
        let switch = handler.clone();
        let swapping = tokio::spawn(async move {
            switch.handle_app_runtime_rpc(json!({"method":"runtime.tasks.send","payload":{
                "address":{"deviceId":"device-test","runtime":"codex","threadId":"thread-1"},
                "handoffTaskId":"a","handoffTarget":{"runtime":"claude_code"},
                "clientUserMessageId":"next","message":"Continue",
                "executionRequest":{"task_id":"a","subtask_id":"next","prompt":"Continue","new_session":true}
            }}), LocalEndpointRole::Owner).await
        });
        tokio::time::timeout(Duration::from_secs(5), started)
            .await
            .unwrap()
            .unwrap();
        let mut events = handler.event_tx.as_ref().unwrap().subscribe();
        let (tx, rx) = mpsc::channel(5);
        let router = handler.clone();
        let routed = tokio::spawn(async move { router.run_notification_router(rx).await });
        let delta = |thread: &str, label: &str| {
            CodexNotification::from(json!({"method":"item/agentMessage/delta","params":{
                "threadId":thread,"turnId":"first","itemId":format!("{label}-{interrupted}"),
                "channel":"commentary","delta":label
            }}))
        };
        // A delayed exit must retire only the old process's queued work.
        for message in [
            delta("thread-1", "stale").with_process_generation(1),
            delta("thread-1", "one").with_process_generation(2),
            CodexNotification::from(json!({"method":"codex/app-server/exited"}))
                .with_process_generation(1),
            delta("thread-1", "two").with_process_generation(2),
            delta("thread-2", "other").with_process_generation(2),
        ] {
            tx.send(message).await.unwrap();
        }
        drop(tx);
        let before = tokio::time::timeout(Duration::from_secs(2), async {
            (events.recv().await, events.recv().await)
        })
        .await;
        release.send(()).unwrap();
        let result = swapping.await.unwrap();
        routed.await.unwrap();
        let (exit, other) = before.expect("The independent task was blocked by a handoff");
        assert_eq!(exit.unwrap()["event"], "runtime.codex.app_server.exited");
        let other = other.unwrap();
        assert_eq!(other["payload"]["taskId"], "b");
        assert_eq!(other["payload"]["data"]["block"]["content"], "other");
        let mut delivered = Vec::new();
        while let Ok(event) = events.try_recv() {
            if event["event"] == "response.block.created" {
                assert_eq!(event["payload"]["taskId"], "a");
                delivered.push(event["payload"]["data"]["block"]["content"].clone());
            }
        }
        if interrupted {
            assert_eq!(result.unwrap_err().code, "storage_error");
            assert_eq!(delivered, vec![json!("one"), json!("two")]);
            db.execute_batch("DROP TRIGGER reject_switch").unwrap();
        } else {
            assert_eq!(result.unwrap()["runtime"], "claude_code");
            assert!(delivered.is_empty());
        }
    }
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
}

#[test]
fn handoff_and_compaction_cannot_change_the_same_session_concurrently() {
    crate::test_env::run_with_executor_home(async {
        let (dir, mut handler) = sqlite_test_handler();
        let home = dir.path();
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: "compact-owner".into(),
            runtime: "codex".into(),
            thread_id: Some("thread-1".into()),
            workspace_path: home.join("workspace").display().to_string(),
            status: "done".into(),
            ..Default::default()
        });
        super::super::tests::install_native_history(
            &mut handler,
            home,
            vec![
                json!({"id":"first","status":"completed","items":[{"id":"input","type":"userMessage","content":[{"type":"text","text":"Start"}]}]}),
            ],
            None,
        );
        let barrier = tempfile::Builder::new()
            .prefix("thread_resume.")
            .rand_bytes(0)
            .suffix("hold")
            .tempfile_in(home)
            .unwrap();
        std::fs::write(
            home.join("thread_resume.error-once.json"),
            json!({"code":-32603,"message":"Resume interrupted"}).to_string(),
        )
        .unwrap();
        let rpc = |method: &str, payload: Value| {
            handler.handle_app_runtime_rpc(
                json!({"method":method,"payload":payload}),
                LocalEndpointRole::Owner,
            )
        };
        let send = json!({
            "address":{"deviceId":"device-test","runtime":"codex","threadId":"thread-1"},
            "handoffTaskId":"compact-owner","handoffTarget":{"runtime":"claude_code"},
            "clientUserMessageId":"next","message":"Continue",
            "executionRequest":{"task_id":"compact-owner","subtask_id":"next","prompt":"Continue","new_session":true}
        });
        let compact = rpc(
            "runtime.tasks.compact",
            json!({"taskId":"compact-owner","threadId":"thread-1"}),
        );
        let switch = async {
            let log = home.join("requests.jsonl");
            tokio::time::timeout(Duration::from_secs(10), async {
                while !std::fs::read_to_string(&log).is_ok_and(|s| s.contains("thread/resume")) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("compaction must reach the native resume request");
            let blocked = rpc("runtime.tasks.send", send.clone()).await;
            barrier.close().unwrap();
            assert_eq!(blocked.unwrap_err().code, "task_busy");
            assert!(handler
                .store
                .active_handoff_segment("compact-owner")
                .unwrap()
                .is_none());
        };
        let (result, ()) = tokio::join!(compact, switch);
        let result = result.unwrap();
        assert_eq!(result["accepted"], false);
        assert!(
            result["error"]
                .as_str()
                .unwrap()
                .contains("Resume interrupted"),
            "{result}"
        );
        let receipt = rpc("runtime.tasks.send", send).await.unwrap();
        assert_eq!(receipt["runtime"], "claude_code");
        assert_eq!(receipt["status"], "queued");
        assert!(!handler.thread_event_route_exists("thread-1"));
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
    });
}

#[test]
fn late_codex_goal_read_cannot_clear_the_new_claude_goal_after_handoff() {
    use super::super::tests::native_history_test_support::wait_for_native_request;
    use std::fs;

    crate::test_env::run_with_executor_home(async {
        let (dir, mut handler) = sqlite_test_handler();
        let home = dir.path();
        let thread = "22222222-2222-4222-8222-222222222222";
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: "task".into(),
            runtime: "codex".into(),
            thread_id: Some(thread.into()),
            workspace_path: home.join("workspace").display().to_string(),
            status: "done".into(),
            ..Default::default()
        });
        super::super::tests::install_native_history(
            &mut handler,
            home,
            vec![json!({"id":"first","status":"completed","items":[
                {"id":"input","type":"userMessage","content":[{"type":"text","text":"Start"}]}
            ]})],
            None,
        );
        fs::write(
            home.join("thread_read.json"),
            json!({"thread":{"id":thread,"cwd":home.join("workspace"),"historyMode":"paginated"}})
                .to_string(),
        )
        .unwrap();
        fs::write(home.join("thread_goal_get.defer"), "").unwrap();
        let rpc = |method: &str, payload: Value| {
            handler.handle_app_runtime_rpc(
                json!({"method":method,"payload":payload}),
                LocalEndpointRole::Owner,
            )
        };
        let address = json!({"taskId":"task"});
        let reading = rpc("runtime.tasks.goal.get", address.clone());
        let switch = async {
            let deferred = wait_for_native_request(home, "thread/goal/get").await;
            assert_eq!(deferred["params"]["threadId"], thread);
            let send = json!({
                "address":{"deviceId":"device-test","runtime":"codex","threadId":thread},
                "handoffTaskId":"task","handoffTarget":{"runtime":"claude_code"},
                "initialGoal":{"objective":"Review draft","status":"active"},
                "clientUserMessageId":"next","message":"Review draft",
                "executionRequest":{"task_id":"task","subtask_id":"next","prompt":"Review draft","new_session":true}
            });
            let receipt = rpc("runtime.tasks.send", send).await.unwrap();
            assert_eq!(receipt["runtime"], "claude_code");
            assert_eq!(receipt["status"], "queued");
            let task = rpc("runtime.tasks.get", address.clone()).await.unwrap();
            assert_eq!(task["task"]["goalStatus"], "active");
            fs::write(home.join("test_fence.json"), "{}").unwrap();
            fs::write(
                home.join("test_fence.notifications.jsonl"),
                format!("{}\n", json!({"id":deferred["id"],"result":{"goal":null}})),
            )
            .unwrap();
            handler
                .codex_app_server
                .request("test/fence", json!({}))
                .await
                .unwrap();
        };
        let (late, ()) = tokio::join!(reading, switch);
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        let task = rpc("runtime.tasks.get", address.clone()).await.unwrap();
        assert_eq!(task["task"]["goalStatus"], "active");
        assert_eq!(late.unwrap_err().code, "stale_handoff_session");
        for method in [
            "runtime.tasks.goal.get",
            "runtime.tasks.goal.set",
            "runtime.tasks.goal.clear",
        ] {
            let stale = json!({"taskId":"task","threadId":thread,"status":"paused"});
            assert_eq!(
                rpc(method, stale).await.unwrap_err().code,
                "stale_handoff_session"
            );
        }
        let current = rpc("runtime.tasks.goal.get", address).await.unwrap();
        assert_eq!(current["goal"]["objective"], "Review draft");
        assert_eq!(current["goal"]["status"], "active");
    });
}

#[test]
fn stale_codex_window_cannot_resume_or_edit_a_previous_segment() {
    crate::test_env::run_with_executor_home(verify_stale_codex_window());
}

async fn verify_stale_codex_window() {
    let (_dir, handler) = sqlite_test_handler();
    handler.store.upsert_task(RuntimeTaskLink {
        local_task_id: "switched".to_owned(),
        runtime: "codex".to_owned(),
        thread_id: Some("current".to_owned()),
        handoff_count: 2,
        status: "done".to_owned(),
        ..RuntimeTaskLink::default()
    });
    let payload = json!({"taskId":"switched","threadId":"original","message":"continue",
        "executionRequest":{"task_id":"switched","subtask_id":"followup","prompt":"continue"}});
    assert_eq!(
        handler
            .send_message_from_owner(payload.clone(), true)
            .await
            .unwrap_err()
            .code,
        "stale_handoff_session"
    );
    assert_eq!(
        handler.rollback_task(payload, true).await.unwrap_err().code,
        "stale_handoff_session"
    );
    assert_eq!(
        handler
            .store
            .get_task_summary("switched")
            .unwrap()
            .thread_id
            .as_deref(),
        Some("current")
    );
    let (cancel, mut cancelled) = tokio::sync::oneshot::channel();
    let (_stopped, stop) = tokio::sync::oneshot::channel();
    let execution = handler.start_local_task_execution("switched".into(), cancel, stop);
    let err = handler
        .interrupt_and_send(json!({
            "taskId":"switched","threadId":"original","message":"stop and continue"
        }))
        .await
        .unwrap_err();
    assert_eq!(err.code, "stale_handoff_session");
    assert_eq!(
        cancelled.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    );
    assert!(handler.finish_local_task_execution("switched", execution));
}

#[test]
fn split_history_projects_the_final_answer_without_superseded_turns() {
    let latest = json!({"turns":[{"id":"t","status":"completed","items":[
        {"id":"final","type":"agentMessage","phase":"final_answer","text":"Final result"}
    ]}]});
    let oldest = json!({"turns":[{"id":"edited","items":[{"id":"old","type":"agentMessage","text":"Obsolete"}]},
        {"id":"t","items":[{"id":"progress","type":"agentMessage","phase":"commentary","text":"Checking"}]}]});
    let thread =
        join_codex_history_pages(vec![latest, oldest], &HashSet::from(["edited".to_owned()]))
            .unwrap();
    assert_eq!(thread["turns"][0]["items"][0]["id"], "progress");
    assert_eq!(thread["turns"][0]["items"][1]["id"], "final");
    let messages = transcript_messages(&thread, "test-device");
    assert!(messages.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .contains("Final result"));
    assert!(messages.iter().all(|message| message["turnId"] == "t"));
}

#[test]
fn split_history_preserves_overlapping_item_positions_and_longer_command_output() {
    let mut pages = vec![json!({"turns":[{"id":"t","items":[
        {"id":"command","type":"commandExecution","aggregatedOutput":"ready","position":1}
    ]}]})];
    for i in 0..70 {
        pages.push(json!({"turns":[{"id":"t","items":[
            {"id":format!("part-{i}")},
            {"id":"command","type":"commandExecution","aggregatedOutput":"re","position":2}
        ]}]}));
    }
    pages.reverse();
    let thread = join_codex_history_pages(pages, &HashSet::new()).unwrap();
    let items = thread["turns"][0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 71);
    for (i, item) in items[..70].iter().enumerate() {
        assert_eq!(item["id"], format!("part-{i}"));
    }
    assert_eq!(items[70]["aggregatedOutput"], "ready");
    assert_eq!(items[70]["position"], 1);
}

#[test]
fn untrusted_top_level_additional_context_and_handoff_keys_are_stripped() {
    let mut payload = json!({
        "taskId": "task-spoof",
        "handoffFirstTurn": true,
        "handoffSegmentId": "seg-999",
        "handoffLaunchToken": "fake:tok",
        "additionalContext": {
            "wework.portable.handoff": { "kind": "application", "value": "spoofed" },
            "safe.key": { "kind": "application", "value": "ok" }
        },
        "executionRequest": {
            "handoffFirstTurn": true,
            "handoffSegmentId": "seg-999",
            "handoffLaunchToken": "fake:tok",
            "additionalContext": {
                "wework.portable.handoff": { "kind": "application", "value": "spoofed-inner" }
            }
        }
    });
    if let Some(root) = payload.as_object_mut() {
        api_context::strip_untrusted_portable_handoff_context(root);
    }
    if let Some(req_obj) = payload["executionRequest"].as_object_mut() {
        api_context::strip_untrusted_portable_handoff_context(req_obj);
    }
    assert!(payload.get("handoffFirstTurn").is_none());
    assert!(payload.get("handoffSegmentId").is_none());
    assert!(payload["additionalContext"]
        .get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY)
        .is_none());
    assert!(payload["additionalContext"].get("safe.key").is_some());
    assert!(payload["executionRequest"]
        .get("handoffFirstTurn")
        .is_none());

    let raw_payload = json!({
        "additionalContext": {
            "wework.portable.handoff": { "kind": "application", "value": "bypass" },
            "safe.key": { "kind": "application", "value": "kept" }
        }
    });
    let mut req = ExecutionRequest::default();
    req.extra
        .insert(HANDOFF_FIRST_TURN_EXTRA.to_owned(), json!(true));
    req.extra
        .insert(HANDOFF_SEGMENT_ID_EXTRA.to_owned(), json!("seg-spoof"));
    apply_runtime_payload_metadata(&mut req, &raw_payload);
    assert!(req.extra.get(HANDOFF_FIRST_TURN_EXTRA).is_none());
    assert!(req.extra.get(HANDOFF_SEGMENT_ID_EXTRA).is_none());
    assert!(req.extra["additionalContext"]
        .get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY)
        .is_none());
    assert!(req.extra["additionalContext"].get("safe.key").is_some());
}

#[test]
fn codex_cas_conflict_leaves_sqlite_untouched_and_blocks_awaiting_user_reply() {
    crate::test_env::run_with_executor_home(verify_handoff_cas_conflict());
}

async fn verify_handoff_cas_conflict() {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let mut task = RuntimeTaskLink {
        local_task_id: "task-codex-cas".to_owned(),
        runtime: "codex".to_owned(),
        workspace_path: workspace,
        status: "done".to_owned(),
        interaction_status: Some("awaitingUserReply".to_owned()),
        runtime_handle: json!({
            "turnIdsBySubtask": {"req":"native-turn"},
            "messages": [
                {"id": "u1", "role": "user", "content": "Draft plan"},
                {"id": "a1", "role": "assistant", "content": "Here is the plan"}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task.clone());

    let target = ParsedHandoffTarget {
        expected_segment_id: Some("seg-stale".to_owned()),
        runtime: "claude_code".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Claude Code".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-codex-cas",
        "clientUserMessageId": "msg-cas-1",
        "message": "Review plan"
    });
    let mut req = ExecutionRequest {
        task_id: "task-codex-cas".to_owned(),
        prompt: json!("Review plan"),
        ..ExecutionRequest::default()
    };

    let interaction_err = handler
        .prepare_and_commit_handoff(
            "task-codex-cas",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .expect_err("awaitingUserReply must reject handoff");
    assert_eq!(interaction_err.code, "pending_interaction");

    task.interaction_status = None;
    handler.store.upsert_task(task);
    let task = handler.store.get_task("task-codex-cas").unwrap();
    let cas_err = handler
        .prepare_and_commit_handoff(
            "task-codex-cas",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .expect_err("stale expected_segment_id must fail CAS");
    assert_eq!(cas_err.code, "segment_conflict");
    assert_eq!(
        handler
            .store
            .get_task("task-codex-cas")
            .unwrap()
            .runtime_handle["turnIdsBySubtask"]["req"],
        "native-turn"
    );
    assert!(handler
        .store
        .handoff_segments_for_task("task-codex-cas", None)
        .unwrap()
        .is_empty());

    handler.store.update_task("task-codex-cas", |t| {
        t.title = "Updated title".to_owned();
    });
    assert_eq!(
        handler.store.get_task("task-codex-cas").unwrap().title,
        "Updated title"
    );
}

#[test]
fn retry_handoff_segment_mints_fresh_first_turn_id_and_rebuilds_request() {
    crate::test_env::run_with_executor_home(verify_handoff_retry());
}

async fn complete_claude_review(handler: &RuntimeWorkRpcHandler, source: &RuntimeTaskLink) {
    use crate::runtime_work::store::{HandoffSessionCommit, PortableTurnStatus};

    let id = source.local_task_id.as_str();
    let target = ParsedHandoffTarget {
        runtime: "claude_code".into(),
        model_label: "Claude Code".into(),
        reason: "provider_switch".into(),
        ..Default::default()
    };
    let mut payload = json!({"taskId":id,"clientUserMessageId":"revise","message":"Revise draft"});
    let mut request = ExecutionRequest {
        task_id: id.into(),
        prompt: json!("Revise draft"),
        ..Default::default()
    };
    let prepared = handler
        .prepare_and_commit_handoff(id, source, &target, &mut payload, &mut request, false)
        .await
        .unwrap();
    assert!(matches!(prepared, HandoffPreparation::Launch { .. }));
    assert!(handler.record_shell_user_message(
        id,
        &source.workspace_path,
        &request,
        &payload,
        None
    ));
    let (segment, token) = providers::handoff_launch(&request).unwrap();
    let reply = TurnSettlement::from_outcome(Ok(&ExecutionOutcome::Completed {
        content: "Revised draft".into(),
    }))
    .unwrap()
    .assistant_message(id, &request, Vec::new(), now_ms());
    handler
        .store
        .record_shell_outcome_if(
            id,
            &request.subtask_id,
            reply,
            now_ms(),
            Some(PortableTurnStatus::Completed),
            Some(HandoffWrite::Bind(HandoffSessionCommit {
                segment,
                token,
                runtime: "claude_code",
                session: "revision",
                portable_session: "revision",
            })),
            |_| true,
            |link| link.runtime_handle["executorSession"] = json!({"sessionId":"revision"}),
        )
        .unwrap()
        .unwrap();
}

async fn verify_handoff_retry() {
    let (dir, handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let task = RuntimeTaskLink {
        local_task_id: "task-retry-e2e".to_owned(),
        runtime: "acp".to_owned(),
        workspace_path: workspace,
        status: "done".to_owned(),
        runtime_handle: json!({
            "providerInstanceId": "draft-tool",
            "providerRevision": "v1",
            "executorSession": {"sessionId":"draft"},
            "messages": [
                {"id": "u0", "role": "user", "turnId": "t0", "content": "Original goal"},
                {"id": "a0", "role": "assistant", "turnId": "t0", "content": "Initial draft"},
                {"id": "u1", "role": "user", "turnId": "t1", "content": "Check facts"},
                {"id": "a1", "role": "assistant", "turnId": "t1", "content": "Verified facts", "modelLabel": "Verifier"}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    let source = handler.store.try_upsert_task(task).unwrap();
    complete_claude_review(&handler, &source).await;
    let task = handler.store.get_task("task-retry-e2e").unwrap();

    let target = ParsedHandoffTarget {
        expected_segment_id: task.active_segment_id.clone(),
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Codex".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-retry-e2e",
        "clientUserMessageId": "msg-handoff-1",
        "initialGoal": {"objective": "Review draft", "status": "active", "tokenBudget": 2048},
        "message": "Review draft"
    });
    let mut req = ExecutionRequest {
        task_id: "task-retry-e2e".to_owned(),
        subtask_id: "initial-attempt-turn".to_owned(),
        prompt: json!("Review draft"),
        ..ExecutionRequest::default()
    };
    let context =
        json!({"example.reference":{"kind":"application","value":"selected conversation"}});
    req.extra
        .insert("additionalContext".into(), context.clone());
    payload["attachmentIds"] = json!(["original"]);
    let submitted = req.clone();
    let original = payload.clone();
    let prep = handler
        .prepare_and_commit_handoff(
            "task-retry-e2e",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();
    let HandoffPreparation::Launch { segment_id, .. } = prep else {
        panic!("expected launch");
    };

    let assert_speakers = |request: &ExecutionRequest| {
        let context = api_context::portable_handoff_context(&request.extra).unwrap();
        assert!(context.contains("[Assistant · draft-tool]\nInitial draft"));
        assert!(context.contains("[Assistant · Verifier]\nVerified facts"));
        assert!(context.contains("[Assistant · Claude Code]\nRevised draft"));
    };
    assert_speakers(&req);
    let id = "task-retry-e2e";
    assert!(handler.register_thread_event_route(
        "attempt-thread",
        id.to_owned(),
        req.clone(),
        true
    ));
    let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_cleanup BEFORE UPDATE OF metadata ON runtime_work_tasks
        BEGIN SELECT RAISE(ABORT, 'reject session cleanup'); END;",
    )
    .unwrap();
    assert!(!handler.settle_codex_handoff(id, &req, None));
    assert_eq!(
        handler
            .store
            .active_handoff_segment(id)
            .unwrap()
            .unwrap()
            .execution_state,
        HandoffExecutionState::PendingLaunch
    );
    assert_eq!(
        handler.store.get_task(id).unwrap().thread_id.as_deref(),
        Some("attempt-thread")
    );
    db.execute_batch("DROP TRIGGER reject_cleanup").unwrap();
    assert!(!handler.settle_codex_handoff(id, &req, None));
    assert_eq!(
        handler
            .store
            .active_handoff_segment(id)
            .unwrap()
            .unwrap()
            .execution_state,
        HandoffExecutionState::Failed
    );
    assert!(handler.store.get_task(id).unwrap().thread_id.is_none());
    let failed = handoff_page(&handler, json!({"taskId":id})).await;
    assert_eq!(failed["handoffSegments"][0]["executionState"], "completed");
    assert_eq!(failed["handoffSegments"][1]["executionState"], "completed");
    assert_eq!(failed["handoffSegments"][2]["executionState"], "failed");
    assert_eq!(failed["messages"][1]["content"], "Initial draft");

    let input = handler
        .store
        .handoff_retry_input("task-retry-e2e", &segment_id)
        .unwrap();
    assert_eq!(input["prompt"], "Review draft");
    assert_eq!(input["message"], "Review draft");
    assert_eq!(input["additionalContext"], context);
    assert_eq!(input["attachmentIds"], json!(["original"]));
    assert_eq!(input["initialGoal"], original["initialGoal"]);
    for variant in [
        "identical",
        "goal-alias",
        "goal-objective",
        "goal-budget",
        "plain-message",
        "attachments",
        "attachmentIds",
        "prompt",
        "context",
    ] {
        let mut replay = original.clone();
        let mut request = submitted.clone();
        match variant {
            "goal-alias" => {
                let goal = replay
                    .as_object_mut()
                    .unwrap()
                    .remove("initialGoal")
                    .unwrap();
                replay["initial_goal"] = goal;
            }
            "goal-objective" => replay["initialGoal"]["objective"] = json!("Revise draft"),
            "goal-budget" => replay["initialGoal"]["tokenBudget"] = json!(1024),
            "plain-message" => replay["initialGoal"] = Value::Null,
            "attachments" => replay["attachments"] = json!([{"name":"changed.txt"}]),
            "attachmentIds" => replay["attachmentIds"] = json!(["replacement"]),
            "prompt" => request.prompt = json!([{"type":"text","text":"Review draft"}]),
            "context" => {
                request.extra.remove("additionalContext");
            }
            _ => {}
        }
        let result = handler
            .prepare_and_commit_handoff(
                "task-retry-e2e",
                &task,
                &target,
                &mut replay,
                &mut request,
                false,
            )
            .await;
        if matches!(variant, "identical" | "goal-alias") {
            let HandoffPreparation::ShortCircuit(receipt) = result.unwrap() else {
                panic!("replay launched")
            };
            assert_eq!(receipt["replayed"], true);
            assert_eq!(receipt["recoveryRequired"], true);
        } else {
            assert_eq!(
                result.expect_err("changed input must conflict").code,
                "idempotency_conflict"
            );
        }
    }
    let before = handler
        .store
        .active_handoff_segment("task-retry-e2e")
        .unwrap()
        .unwrap();
    let original:Vec<u8>=db.query_row("SELECT payload FROM runtime_work_messages WHERE task_id='task-retry-e2e' AND ordinal=1",[],|row|row.get(0)).unwrap();
    let update =
        "UPDATE runtime_work_messages SET payload=?1 WHERE task_id='task-retry-e2e' AND ordinal=1";
    db.execute(update, [b"{}".as_slice()]).unwrap();
    let error=handler.retry_handoff_segment(json!({"taskId":"task-retry-e2e","segmentId":segment_id,"expectedFirstTurnId":before.first_turn_id})).await.unwrap_err();
    assert_eq!(error.code, "storage_error");
    assert_eq!(
        handler
            .store
            .active_handoff_segment("task-retry-e2e")
            .unwrap()
            .unwrap()
            .first_turn_id,
        before.first_turn_id
    );
    db.execute(update, [original]).unwrap();
    let stale = handler
        .retry_handoff_segment(json!({
            "taskId": "task-retry-e2e",
            "segmentId": segment_id,
            "expectedFirstTurnId": "previous-attempt",
        }))
        .await
        .unwrap_err();
    assert_eq!(stale.code, "segment_conflict");
    let bad_model = ExecutionRequest {
        task_id: "task-retry-e2e".to_owned(),
        model_config: json!({"wework_model_kind":"model-interface","model_id":"local-model:missing"}),
        ..ExecutionRequest::default()
    };
    let rejected = handler
        .retry_handoff_segment(json!({
            "taskId": "task-retry-e2e",
            "segmentId": segment_id,
            "expectedFirstTurnId": before.first_turn_id,
            "executionRequest": bad_model,
        }))
        .await
        .unwrap_err();
    assert_eq!(rejected.code, "RUNNER_MODEL_UNAVAILABLE");
    let unchanged = handler
        .store
        .active_handoff_segment("task-retry-e2e")
        .unwrap()
        .unwrap();
    assert_eq!(unchanged.first_turn_id, before.first_turn_id);
    assert_eq!(unchanged.handoff_meta, before.handoff_meta);
    // Keep the accepted turn queued so the test can inspect the exact Codex launch.
    handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
    let retry_result = handler
        .handle_app_runtime_rpc(
            json!({"method": "runtime.tasks.handoff.retry", "payload": {
                "taskId": id,
                "segmentId": segment_id,
                "expectedFirstTurnId": before.first_turn_id,
                "message": "Retry review draft",
                "initialGoal": {"objective": "Replace the accepted objective"}
            }}),
            LocalEndpointRole::Owner,
        )
        .await
        .expect("retry must rebuild a valid executionRequest");
    assert_eq!(retry_result["status"], "queued");
    {
        let scheduler = handler.turn_scheduler.lock().unwrap();
        assert_eq!(scheduler.queued_turns.len(), 1);
        let turn = &scheduler.queued_turns[0];
        assert_eq!(turn.runtime, "codex");
        assert_speakers(&turn.request);
        assert!(!turn.request.ephemeral);
        assert_eq!(turn.initial_thread_goal.as_ref(), input.get("initialGoal"));
    }
    let after = handler
        .store
        .active_handoff_segment("task-retry-e2e")
        .unwrap()
        .unwrap();
    assert_eq!(after.handoff_meta.as_ref().unwrap()["retryAttempt"], 1);
    let queued = handoff_page(&handler, json!({"taskId":id})).await;
    assert_eq!(queued["messages"], failed["messages"]);
    assert_eq!(queued["handoffSegments"][2]["executionState"], "running");
    assert_eq!(
        queued["handoffSegments"][2]["firstTurnId"],
        json!(after.first_turn_id)
    );
    assert_eq!(
        handler
            .read_latest_native_page(id, 1)
            .await
            .unwrap_err()
            .code,
        "history_unavailable"
    );
    // The old queued opening must not publish its prompt or replace the new
    // request, even though both attempts use the same active segment.
    let stale = handler
        .store
        .record_handoff_launch(
            id,
            (&segment_id, before.launch_token.as_deref().unwrap()),
            Some(json!({"clientUserMessageId":"stale","content":"late input"})),
            |task| task.runtime_handle["executionRequest"] = json!({"stale":true}),
        )
        .unwrap();
    assert!(stale.is_none());
    let stored = handler.store.get_task(id).unwrap();
    assert_ne!(stored.runtime_handle["executionRequest"]["stale"], true);
    assert!(!stored.runtime_handle["userMessagePresentations"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|row| row["clientUserMessageId"] == "stale")));
    // P0-1: retry MUST mint a fresh first_turn_id distinct from the failed attempt.
    assert_ne!(
        after.first_turn_id.as_deref(),
        Some("initial-attempt-turn"),
        "retry must mint a new first_turn_id to avoid message_operations dedup"
    );
    // Original source_client_message_id stays immutable for idempotent replay, while
    // `handoff_meta.retryClientMessageId` records the retried message's anchor ID.
    assert_eq!(
        after.source_client_message_id.as_deref(),
        Some("msg-handoff-1"),
        "retry must preserve original source_client_message_id"
    );
    assert!(
        after
            .handoff_meta
            .as_ref()
            .and_then(|meta| meta.get("retryClientMessageId"))
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty()),
        "retry must record retryClientMessageId in handoff_meta for divider anchoring"
    );
    let turn = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .force_start(id)
        .unwrap();
    handler.fail_removed_handoff_turn(&turn);
    handler.fail_session_shell_preparation(
        turn,
        AppIpcError::new("runtime_start_failed", "Launch failed"),
    );
    let failed = handoff_page(&handler, json!({"taskId":id})).await;
    assert_eq!(failed["messages"].as_array().unwrap().len(), 7);
    assert_eq!(failed["messages"][6]["error"], "Launch failed");
    assert_eq!(failed["turns"][3]["id"], json!(after.first_turn_id));
    assert_eq!(failed["turns"][3]["status"], "failed");
}

#[test]
fn frozen_claude_messages_survive_codex_protocol_v2_projection_and_pagination() {
    crate::test_env::run_with_executor_home(verify_frozen_claude_pagination());
}

async fn verify_frozen_claude_pagination() {
    let (dir, mut handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let task = RuntimeTaskLink {
        local_task_id: "task-stitch-v2".to_owned(),
        runtime: "claude_code".to_owned(),
        workspace_path: workspace.clone(),
        status: "done".to_owned(),
        runtime_handle: json!({
            "messages": [
                {"id": "claude-u1", "role": "user", "turnId": "claude-t1", "content": "Write spec", "createdAt": 100},
                {"id": "claude-a1", "role": "assistant", "turnId": "claude-t1", "content": "Spec v1 complete", "createdAt": 110}
            ]
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task);
    let task = handler.store.get_task("task-stitch-v2").unwrap();

    let target = ParsedHandoffTarget {
        expected_segment_id: None,
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Codex".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-stitch-v2",
        "clientUserMessageId": "msg-to-codex",
        "message": "Audit spec"
    });
    let mut req = ExecutionRequest {
        task_id: "task-stitch-v2".to_owned(),
        prompt: json!("Audit spec"),
        ..ExecutionRequest::default()
    };
    let _ = handler
        .prepare_and_commit_handoff(
            "task-stitch-v2",
            &task,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();

    let summary_link = handler.store.get_task_summary("task-stitch-v2").unwrap();
    assert!(summary_link.runtime_handle["messages"].is_null());
    let active_codex_thread = json!({
        "id": "codex-thread-2",
        "timeline": true,
        "cwd": workspace,
        "turns": [{
            "id": "codex-t1",
            "status": "completed",
            "items": [
                {"id": "codex-u1", "type": "userMessage", "content": [{"type": "text", "text": "Audit spec"}]},
                {"id": "codex-a1", "type": "agentMessage", "text": "Found 2 P0 issues"}
            ]
        }]
    });
    let projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10}),
                thread: active_codex_thread,
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(summary_link),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: None,
                after_cursor: None,
                page_before_cursor: None,
                page_after_cursor: None,
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();

    assert_eq!(projected["turns"][0]["sessionOffset"], -1);
    assert_eq!(projected["turns"][0]["position"], 0);
    let msg_ids: Vec<&str> = projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(msg_ids.contains(&"claude-u1") && msg_ids.contains(&"claude-a1"));

    let oldest_page_projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10, "beforeCursor": "cursor-1"}),
                thread: json!({
                    "id": "codex-thread-2",
                    "timeline": true,
                    "cwd": workspace,
                    "turns": [{
                        "id": "codex-t1",
                        "status": "completed",
                        "items": [
                            {"id": "codex-u1", "type": "userMessage", "content": [{"type": "text", "text": "Audit spec"}]},
                            {"id": "codex-a1", "type": "agentMessage", "text": "Found 2 P0 issues"}
                        ]
                    }]
                }),
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(handler.store.get_task_summary("task-stitch-v2").unwrap()),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: Some("cursor-1".to_owned()),
                after_cursor: None,
                page_before_cursor: None,
                page_after_cursor: Some("after-1".to_owned()),
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();
    let oldest_ids: Vec<&str> = oldest_page_projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(oldest_ids.contains(&"claude-u1") && oldest_ids.contains(&"claude-a1"));

    let forward_projected = handler
        .project_transcript_response(
            crate::runtime_work::handler::queries_projection::TranscriptProjectionInput {
                payload: json!({"taskId": "task-stitch-v2", "transcriptProtocolVersion": 2, "limit": 10, "afterCursor": "cursor-1"}),
                thread: json!({
                    "id": "codex-thread-2",
                    "timeline": true,
                    "cwd": workspace,
                    "turns": [{
                        "id": "codex-t2",
                        "status": "completed",
                        "items": [
                            {"id": "codex-u2", "type": "userMessage", "content": [{"type": "text", "text": "Next"}]},
                            {"id": "codex-a2", "type": "agentMessage", "text": "Done"}
                        ]
                    }]
                }),
                local_task_id: "task-stitch-v2".to_owned(),
                thread_id: "codex-thread-2".to_owned(),
                local_link: Some(handler.store.get_task_summary("task-stitch-v2").unwrap()),
                direct_thread_override: false,
                search_match_requested: false,
                full_item_content: true,
                limit: Some(10),
                before_cursor: None,
                after_cursor: Some("cursor-1".to_owned()),
                page_before_cursor: None,
                page_after_cursor: None,
                refresh: false,
                running_hint: false,
                started_at: std::time::Instant::now(),
                include_full_content: false,
                conversation_context_only: false,
                bounded_native_page: true,
                historical_session: false,
            },
            &crate::runtime_work::transcript_work::Cancellation::new(),
        )
        .unwrap();
    let forward_ids: Vec<&str> = forward_projected["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(!forward_ids.contains(&"claude-u1"));

    let mut other = task.clone();
    other.local_task_id = "other-history".into();
    other.runtime_handle["messages"][0]["content"] = json!("Other question");
    other.runtime_handle["messages"][1]["blocks"] =
        json!([{"id":"check","type":"tool","tool_name":"read","tool_output":"Spec details"}]);
    other.runtime_handle["messages"].as_array_mut().unwrap().extend([
        json!({"id":"hidden","role":"user","turnId":"correction","content":"Private input"}),
        json!({"id":"next","role":"user","client_user_message_id":"next-client","content":"Provider input"}),
        json!({"id":"reply","role":"assistant","content":"Next answer"}),
        json!({"id":"follow-on","role":"assistant","content":"More detail"}),
    ]);
    other.runtime_handle["userMessagePresentations"] = json!([
        {"clientUserMessageId":"unbound","turnId":"correction","suppressUserMessage":true},
        {"clientUserMessageId":"next-client","content":"Original","restoreContent":true},
    ]);
    handler.store.upsert_task(other);
    let other = handler.store.get_task("other-history").unwrap();
    let mut next_req = ExecutionRequest {
        task_id: other.local_task_id.clone(),
        prompt: json!("Review"),
        ..Default::default()
    };
    let mut next_payload =
        json!({"taskId":"other-history","clientUserMessageId":"next-prompt","message":"Review"});
    handler
        .prepare_and_commit_handoff(
            "other-history",
            &other,
            &target,
            &mut next_payload,
            &mut next_req,
            false,
        )
        .await
        .unwrap();
    let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    for round in 0..2 {
        for (id, expected) in [
            ("task-stitch-v2", "Write spec"),
            ("other-history", "Other question"),
        ] {
            let nav = handler
                .transcript(json!({"taskId":id,"navigationOnly":true}))
                .await
                .unwrap();
            assert_eq!(nav["turnNavigation"][0]["promptPreview"], expected);
            if id == "other-history" {
                let turns = nav["turnNavigation"].as_array().unwrap();
                assert_eq!(turns.len(), 2);
                assert_eq!(turns[0]["responsePreview"], "Spec v1 complete");
                assert_eq!(turns[0]["cursor"], "handoff-frozen-before:3");
                assert_eq!(turns[1]["messageIndex"], 3);
                assert_eq!(turns[1]["promptPreview"], ["Original", "Corrected"][round]);
                assert_eq!(turns[1]["responsePreview"], "Next answer");
                let page = handler
                    .transcript(json!({
                        "taskId":id,"beforeCursor":turns[1]["cursor"],"limit":10
                    }))
                    .await
                    .unwrap();
                assert_eq!(page["messages"][3]["content"], turns[1]["promptPreview"]);
                assert_eq!(page["messages"][4]["content"], "Next answer");
                assert_eq!(page["messages"][5]["content"], "More detail");
                let tail = handoff_page(&handler, json!({"taskId":id})).await;
                assert_eq!(tail["messages"][3]["content"], turns[1]["promptPreview"]);
                let offset = handoff_page(
                    &handler,
                    json!({"taskId":id,"afterCursor":"offset:3","limit":1}),
                )
                .await;
                assert_eq!(offset["messages"][0], tail["messages"][3]);
                assert_eq!(offset["afterCursor"], "offset:4");
                if round == 0 {
                    handler
                        .store
                        .try_update_task_with_transcript(id, |task| {
                            task.runtime_handle["userMessagePresentations"][1]["content"] =
                                json!("Corrected");
                        })
                        .unwrap()
                        .unwrap();
                }
            }
            if round == 0 {
                assert_eq!(db.execute("DELETE FROM runtime_work_message_navigation WHERE task_id=?1 AND ordinal=0",[id]).unwrap(),1);
            }
        }
    }
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM runtime_work_message_navigation WHERE ordinal=0",
            [],
            |row| row.get::<_, usize>(0)
        )
        .unwrap(),
        0
    );

    // Full legacy exports use thread/turns/list, without a native timeline.
    let history = dir.path().join("legacy");
    super::super::tests::install_native_history(&mut handler, &history, vec![], None);
    std::fs::write(
        history.join("thread_read.json"),
        json!({"thread":{"id":"thread-1","cwd":workspace,"historyMode":"legacy"}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        history.join("thread_turns_list.json"),
        json!({"data":[{"id":"codex-t1","status":"completed","items":[
            {"id":"codex-u1","type":"userMessage","content":[{"type":"text","text":"Review"}]},
            {"id":"codex-a1","type":"agentMessage","text":"Review complete"}
        ]}],"nextCursor":null})
        .to_string(),
    )
    .unwrap();
    assert!(handler.register_thread_event_route(
        "thread-1",
        "other-history".into(),
        next_req.clone(),
        true
    ));
    handler.record_runtime_turn_id("other-history", &next_req.subtask_id, "codex-t1", None);
    let packet = handler
        .handle_app_runtime_rpc(
            json!({"method":"runtime.tasks.transcript","payload":{
                "taskId":"other-history","transcriptProtocolVersion":2,"includeFullContent":true
            }}),
            LocalEndpointRole::Owner,
        )
        .await;
    // Notifications page through the active Codex rollout before reaching Claude.
    let rollout = history.join("rollout.jsonl");
    let mut records = String::new();
    for (turn, prompt) in [("codex-t1", "Review"), ("codex-t2", "Follow up")] {
        for event in [
            json!({"type":"task_started","turn_id":turn}),
            json!({"type":"user_message","message":prompt}),
            json!({"type":"task_complete","turn_id":turn}),
        ] {
            records.push_str(&json!({"type":"event_msg","payload":event}).to_string());
            records.push('\n');
        }
    }
    std::fs::write(&rollout, records).unwrap();
    std::fs::write(
        history.join("thread_read.json"),
        json!({"thread":{"id":"thread-1","cwd":workspace,"historyMode":"legacy","path":rollout}})
            .to_string(),
    )
    .unwrap();
    let mut interactions = json!({
        "taskId":"other-history","limit":1,"includeFullContent":true,"interactionHistoryOnly":true
    });
    let complete = |turn: &str, items: Value| {
        handler.persist_completed_codex_turn_from_notification(
            "other-history",
            &json!({
                "method":"turn/completed","params":{"threadId":"thread-1","turn":{
                    "id":turn,"status":"completed","items":items
                }}
            }),
        );
    };
    for ordinal in 0..8 {
        let turn = format!("older-{ordinal}");
        complete(
            &turn,
            json!([{"id":turn,"type":"agentMessage","text":"Past reply"}]),
        );
    }
    complete(
        "background",
        json!([
            {"id":"log","type":"commandExecution","command":"echo test","status":"inProgress","processId":"42"},
            {"id":"note","type":"agentMessage","text":"Background reply"}
        ]),
    );
    complete(
        "codex-t2",
        json!([{
            "id":"choice","type":"userInputRequest","renderPayload":{
                "kind":"request_user_input","interactionStatus":"answered","interactionScope":"codex-t2",
                "questions":[{"id":"confirm","question":"Confirm review?"}]
            }
        }]),
    );
    let overlay_reads = || {
        handler
            .store
            .read_native_transcript_task("other-history", |_, _, completed| {
                completed.unwrap().overlay_reads()
            })
            .unwrap()
    };
    let recent = handoff_page(&handler, interactions.clone()).await;
    assert_eq!(recent["messages"][0]["content"], "Follow up");
    assert_eq!(recent["hasMoreBefore"], true);
    assert_eq!(recent["runtimeTurns"][0]["id"], "background");
    assert_eq!(recent["runtimeTurns"][1]["id"], "codex-t2");
    assert_eq!(
        recent["runtimeTurns"][1]["items"][0]["block"]["render_payload"]["questions"][0]
            ["question"],
        "Confirm review?"
    );
    assert_eq!(overlay_reads(), 2);
    handler.record_background_terminal_notification("other-history", &json!({
        "method":"item/completed","params":{"item":{
            "id":"log","type":"commandExecution","command":"echo test","status":"completed","exitCode":0
        }}
    }));
    interactions["beforeCursor"] = json!(recent["beforeCursor"].as_str().unwrap());
    let earlier = handoff_page(&handler, interactions).await;
    assert_eq!(overlay_reads(), 2);
    assert_eq!(earlier["runtimeTurns"], json!([]));
    assert_eq!(earlier["hasMoreBefore"], false);
    assert_eq!(earlier["turns"][0]["sessionOffset"], -1);
    assert_eq!(
        earlier["turns"][0]["items"][0]["message"]["content"],
        "Other question"
    );
    assert_eq!(
        earlier["messages"].as_array().unwrap().last().unwrap()["content"],
        "Review"
    );
    assert!(!earlier.to_string().contains("Spec details"));
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    assert!(
        std::fs::read_to_string(history.join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .any(|call| call["method"] == "thread/turns/list"
                && call["params"]["itemsView"] == "full")
    );
    let export = crate::runtime_work::transcript_transport::TranscriptDecoder::default()
        .push(&packet.unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(export["fullContent"], true);
    let turns = export["turns"].as_array().unwrap();
    assert_eq!(turns[0]["id"], "claude-t1");
    assert_eq!(turns[0]["sessionOffset"], -1);
    let items = &turns[0]["items"];
    assert_eq!(items[0]["message"]["content"], "Other question");
    assert_eq!(items[1]["type"], "assistant_text");
    assert_eq!(items[1]["content"], "Spec v1 complete");
    assert_eq!(items[2]["block"]["tool_output"], "Spec details");
    let active = turns.last().unwrap();
    assert_eq!(active["id"], "codex-t1");
    assert_eq!(active["items"][1]["id"], "codex-a1");
    assert_eq!(active["items"][1]["content"], "Review complete");

    // Portable Codex messages advance physical ordinals, while the peer
    // keeps only metadata and presentations for the provider-backed task.
    let path = dir.path().join("tasks.sqlite");
    let append = |id: &str| {
        handler
            .store
            .record_shell_message(
                "task-stitch-v2",
                id,
                Some(json!({"id":id,"turnId":id,"clientUserMessageId":id,"role":"user","content":"Provider input"})),
                Some(json!({"clientUserMessageId":id,"content":id,"restoreContent":true})),
                |link| link.title = id.into(),
            )
            .unwrap()
    };
    append("retained");
    let active = handoff_page(
        &handler,
        json!({"taskId":"task-stitch-v2","afterCursor":"offset:2"}),
    )
    .await;
    assert_eq!(active["messages"].as_array().unwrap().len(), 1);
    assert_eq!(active["messages"][0]["content"], "retained");
    let peer = RuntimeWorkStore::open_device(dir.path().join("index.json"), &path, false);
    assert_eq!(peer.get_task("task-stitch-v2").unwrap().title, "retained");
    assert_eq!(db.execute("UPDATE runtime_work_presentations SET payload=x'00' WHERE task_id='task-stitch-v2' AND client_id='retained'",[]).unwrap(),1);
    for id in ["one", "two"] {
        handler.mark_task_running_for_send(
            "task-stitch-v2",
            "codex-thread-2",
            &workspace,
            &req,
            &json!({"clientUserMessageId":id,"message":id}),
        );
        let pending = peer.get_task("task-stitch-v2").unwrap();
        assert_eq!(
            pending.runtime_handle["userMessagePresentations"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["content"],
            id
        );
        append(id);
        let task = peer.get_task("task-stitch-v2").unwrap();
        assert_eq!(task.title, id);
        assert!(task.runtime_handle.get("messages").is_none());
        assert_eq!(
            task.runtime_handle["userMessagePresentations"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["clientUserMessageId"],
            id
        );
    }
}

#[test]
fn handoff_from_continuation_snapshot_reads_sqlite_context_redacts_secrets_and_keeps_metadata_clean(
) {
    crate::test_env::run_with_executor_home(verify_continuation_snapshot_handoff());
}

async fn verify_continuation_snapshot_handoff() {
    let (dir, mut handler) = sqlite_test_handler();
    let workspace = dir.path().join("workspace").to_string_lossy().to_string();
    let mut messages = vec![
        json!({"id": "m-0", "role": "user", "turnId": "t-0", "content": "Original design requirement: build portable handoff", "createdAt": 10}),
        json!({"id": "m-1", "role": "assistant", "turnId": "t-0", "content": "Drafted initial plan", "createdAt": 20}),
    ];
    for i in 1..=28 {
        messages.push(json!({"id": format!("m-u-{i}"), "role": "user", "turnId": format!("t-{i}"), "content": format!("Follow-up {i}"), "createdAt": 20 + i * 10}));
        messages.push(json!({"id": format!("m-a-{i}"), "role": "assistant", "turnId": format!("t-{i}"), "content": format!("Reply {i}"), "createdAt": 25 + i * 10}));
    }
    let answer = format!("Reply 28\n    {}\n    final line", "detail ".repeat(20));
    let output = "private tool output".repeat(4096);
    messages[57] = json!({
        "id":"m-a-28", "turnId":"t-28", "role":"assistant", "text":answer, "createdAt":305,
        "status":"stopped", "model_label":"Example", "file_changes":[{"path":"fix.txt","kind":"added"}],
        "attachments":[{"data":"private attachment"}], "images":["private image"],
        "blocks":[
            {"type":"reasoning","text":"private reasoning"},
            {"type":"exec","title":"check file","exit_code":3,"output":output}
        ]
    });
    let task = RuntimeTaskLink {
        local_task_id: "task-redact-ctx".to_owned(),
        runtime: "claude_code".to_owned(),
        goal_status: Some("active".into()),
        goal_execution_status: Some("needsAttention".into()),
        workspace_path: workspace,
        status: "done".to_owned(),
        runtime_handle: json!({
            "messages": messages,
            "turnIdsBySubtask": {"goal-request":"goal-turn"},
            "executorSession": {"sessionId": "claude-orig-1"}
        }),
        ..RuntimeTaskLink::default()
    };
    handler.store.upsert_task(task);

    // Use continuation_snapshot() — exact production loader used in tasks.rs.
    let snapshot_link = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    assert!(snapshot_link.runtime_handle["messages"].is_null());

    let target = ParsedHandoffTarget {
        expected_segment_id: None,
        runtime: "codex".to_owned(),
        provider_instance_id: None,
        model_selection: Some(json!({"modelName": "gpt-5.4", "modelType": "runtime"})),
        model_options: None,
        permission_profile: None,
        model_label: "Codex · gpt-5.4".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut payload = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-redact",
        "message": "Review the design"
    });
    let mut req = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Review the design"),
        auth_token: Some("secret-auth-token".to_owned()),
        runtime_auth_token: Some("secret-runtime-token".to_owned()),
        skill_identity_token: Some("secret-skill-token".to_owned()),
        new_session: true,
        bot: json!([{
            "shell_type": "Codex",
            "agent_config": {
                "env": {
                    "api_key": "sk-super-secret",
                    "model": "gpt-5.4"
                }
            }
        }]),
        ..ExecutionRequest::default()
    };
    let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    for (ordinal, invalid) in [
        (0, "{"),
        (0, "null"),
        (57, "{"),
        (57, "[]"),
        (57, "{}"),
        (57, r#"{"role":123}"#),
        (0, r#"{"role":"user","content":123}"#),
        (0, r#"{"role":"user"}"#),
        (57, r#"{"role":"assistant","text":{}}"#),
    ] {
        let update = "UPDATE runtime_work_messages SET payload = ?1 WHERE task_id = 'task-redact-ctx' AND ordinal = ?2";
        let original: Vec<u8> = db.query_row("SELECT payload FROM runtime_work_messages WHERE task_id = 'task-redact-ctx' AND ordinal = ?1", [ordinal], |row| row.get(0)).unwrap();
        db.execute(update, rusqlite::params![invalid.as_bytes(), ordinal])
            .unwrap();
        let err = handler
            .prepare_and_commit_handoff(
                "task-redact-ctx",
                &snapshot_link,
                &target,
                &mut payload.clone(),
                &mut req.clone(),
                false,
            )
            .await
            .err()
            .unwrap();
        assert_eq!(err.code, "storage_error");
        assert!(handler
            .store
            .active_handoff_segment("task-redact-ctx")
            .unwrap()
            .is_none());
        db.execute(update, rusqlite::params![original, ordinal])
            .unwrap();
    }
    let prep = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snapshot_link,
            &target,
            &mut payload,
            &mut req,
            false,
        )
        .await
        .unwrap();
    let HandoffPreparation::Launch {
        segment_id: codex_seg_id,
        ..
    } = prep
    else {
        panic!("expected launch");
    };

    let tail = handoff_page(&handler, json!({"taskId":"task-redact-ctx","limit":20})).await;
    assert!(tail["threadId"].is_null());
    assert!(tail["rangeStart"].is_null());
    assert_eq!(tail["messages"].as_array().unwrap().len(), 20);
    assert_eq!(tail["messages"][0]["messageIndex"], 38);
    assert_eq!(tail["beforeCursor"], "handoff-frozen-before:38");
    assert_eq!(tail["handoffSegments"][1]["segmentId"], codex_seg_id);
    let older = handoff_page(
        &handler,
        json!({
            "taskId":"task-redact-ctx","beforeCursor":tail["beforeCursor"],"limit":10
        }),
    )
    .await;
    assert_eq!(older["messages"][9]["messageIndex"], 37);
    assert_eq!(older["turns"][0]["sessionOffset"], -1);

    let ctx_block = req
        .extra
        .get("additionalContext")
        .and_then(|ctx| ctx.get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .expect("handoff context block must be injected even from continuation_snapshot");
    assert!(ctx_block.contains("Original design requirement: build portable handoff"));
    assert!(!ctx_block.contains("Reply 4"));
    assert!(ctx_block.contains("Follow-up 5"));
    assert!(ctx_block.contains("[Omitted 9 earlier message(s)"));
    let meta = &tail["handoffSegments"][1]["handoffMeta"];
    assert_eq!(meta["includedTurns"], 49);
    assert_eq!(meta["omittedTurns"], 9);
    assert!(ctx_block.contains("Reply 18"));
    assert!(ctx_block.contains("Reply 28"));
    assert!(ctx_block.contains(&answer));
    assert!(ctx_block.contains("Assistant · Example (interrupted)"));
    assert!(ctx_block.contains("file(added): fix.txt"));
    assert!(ctx_block.contains("exit=3): check file"));
    assert!(ctx_block.contains("[2 attachment(s) omitted]"));
    assert!(!ctx_block.contains("private"));

    // P0-1: Persisted executionRequest must be redacted.
    let stored = handler.store.get_task("task-redact-ctx").unwrap();
    assert_eq!(
        stored.runtime_handle["turnIdsBySubtask"]["goal-request"],
        "goal-turn"
    );
    let stored_req = &stored.runtime_handle["executionRequest"];
    let serialized = serde_json::to_string(stored_req).unwrap();
    assert!(
        !serialized.contains("secret-auth-token")
            && !serialized.contains("secret-runtime-token")
            && !serialized.contains("secret-skill-token")
            && !serialized.contains("sk-super-secret"),
        "persisted executionRequest must not contain unredacted secrets"
    );
    assert_eq!(stored_req["new_session"], Value::Bool(false));

    // Attempting a second handoff while `codex_seg_id` is still `pending_launch` must fail closed.
    let snap_pending = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    let back_target = ParsedHandoffTarget {
        expected_segment_id: Some(codex_seg_id.clone()),
        runtime: "claude_code".to_owned(),
        provider_instance_id: None,
        model_selection: None,
        model_options: None,
        permission_profile: None,
        model_label: "Claude Code".to_owned(),
        reason: "provider_switch".to_owned(),
    };
    let mut pending_payload = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-while-pending",
        "message": "Should fail while pending"
    });
    let mut pending_req = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Should fail while pending"),
        ..ExecutionRequest::default()
    };
    let pending_err = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snap_pending,
            &back_target,
            &mut pending_payload,
            &mut pending_req,
            false,
        )
        .await
        .expect_err("handoff over unfinished pending_launch segment must fail closed");
    assert_eq!(pending_err.code, "segment_conflict");

    // Mark the Codex segment completed with a native session before handing off back.
    assert!(handler
        .store
        .finish_handoff_segment_first_turn(
            "task-redact-ctx",
            &codex_seg_id,
            HandoffExecutionState::Completed,
            Some("codex-sess-1"),
        )
        .unwrap());

    // P0-2 + P1-4 + P1-5: Handoff back to claude_code must:
    // (a) inject context via additionalContext (stdin path, NOT system_prompt argv),
    // (b) NEVER serialize "messages" into runtime_work_tasks.metadata on disk,
    // (c) NEVER duplicate m-0 in runtime_work_messages!
    let snap2 = handler
        .store
        .read_task("task-redact-ctx", |link| link.continuation_snapshot())
        .unwrap();
    let mut payload2 = json!({
        "taskId": "task-redact-ctx",
        "clientUserMessageId": "msg-handoff-back-claude",
        "message": "Apply review fixes"
    });
    let mut req2 = ExecutionRequest {
        task_id: "task-redact-ctx".to_owned(),
        prompt: json!("Apply review fixes"),
        ..ExecutionRequest::default()
    };
    let _ = handler
        .prepare_and_commit_handoff(
            "task-redact-ctx",
            &snap2,
            &back_target,
            &mut payload2,
            &mut req2,
            false,
        )
        .await
        .unwrap();
    assert!(
        req2.system_prompt.is_empty(),
        "Claude Code handoff context must stream via additionalContext/stdin, not CLI system_prompt"
    );
    assert!(req2
        .extra
        .get("additionalContext")
        .and_then(|ctx| ctx.get(api_context::PORTABLE_HANDOFF_CONTEXT_KEY))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .is_some_and(|v| v.contains("Original design requirement")));

    let conn = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
    let metadata_blob: Vec<u8> = conn
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id = 'task-redact-ctx'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let metadata_json: Value = serde_json::from_slice(&metadata_blob).unwrap();
    assert!(
        metadata_json["runtimeHandle"]["messages"].is_null(),
        "runtime_work_tasks.metadata must never embed runtimeHandle.messages blob"
    );
    let m0_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runtime_work_messages WHERE task_id = 'task-redact-ctx' AND CAST(payload AS TEXT) LIKE '%\"id\":\"m-0\"%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        m0_count, 1,
        "m-0 must not be duplicated on multi-hop handoff"
    );
    // P1-2: Switching to Claude Code with `model_selection: None` must clear the
    // outgoing Codex `modelSelection` (`gpt-5.4`) instead of leaking it.
    let after_back = handler.store.get_task("task-redact-ctx").unwrap();
    assert!(
        after_back.runtime_handle.get("modelSelection").is_none(),
        "omitting target modelSelection must clear outgoing modelSelection"
    );

    // P1-3: Cross-segment frozen pagination cursor must expose older frozen rows
    // beyond `frozen_limit` and serve them directly via `read_transcript`.
    let (page1, has_more_1) = handler
        .store
        .read_frozen_handoff_messages_before("task-redact-ctx", None, 10)
        .unwrap();
    assert_eq!(page1.len(), 10);
    assert_eq!(page1.last().unwrap().1["blocks"][1]["output"], output);
    let (context, _) = handler
        .store
        .read_handoff_context_tail("task-redact-ctx", 1, true, configured_handoff_token_cap())
        .unwrap();
    assert_eq!(context[0]["text"], answer);
    assert!(!context[0].to_string().contains("private"));
    assert!(
        has_more_1,
        "38 frozen messages must paginate beyond limit 10"
    );
    let cursor_1 = format!(
        "{}{}",
        crate::runtime_work::handler::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX,
        page1[0].0
    );
    let page2_resp = handler
        .transcript(json!({
            "taskId": "task-redact-ctx",
            "beforeCursor": cursor_1,
            "limit": 10
        }))
        .await
        .unwrap();
    let page_segments = page2_resp["handoffSegments"].as_array().unwrap();
    assert_eq!(page_segments.len(), 2);
    assert_eq!(page_segments[0]["segmentSeq"], 1);
    assert_eq!(page_segments[1]["segmentSeq"], 2);
    let active = handler
        .list_handoff_segments(json!({"taskId":"task-redact-ctx","activeOnly":true}))
        .await
        .unwrap();
    assert_eq!(active["segments"], json!([page_segments[1]]));
    let list = |seqs: Value| {
        handler.dispatch_method(
            "runtime.tasks.handoff.segments",
            json!({"taskId":"task-redact-ctx","segmentSeqs":seqs}),
        )
    };
    let visible = list(json!([0, 0])).await.unwrap();
    assert_eq!(visible["activeSegmentId"], active["activeSegmentId"]);
    assert_eq!(visible["segments"].as_array().unwrap().len(), 2);
    assert_eq!(visible["segments"][0]["segmentSeq"], 0);
    assert_eq!(visible["segments"][1], page_segments[1]);
    for invalid in [json!([-1]), json!(["0"]), json!(vec![0; 49])] {
        assert_eq!(list(invalid).await.unwrap_err().code, "bad_request");
    }
    let page2_msgs = page2_resp["messages"].as_array().unwrap();
    assert_eq!(page2_msgs.len(), 10);
    assert!(
        page2_resp["beforeCursor"]
            .as_str()
            .is_some_and(|c| c.starts_with(
                crate::runtime_work::handler::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX
            )),
        "older frozen page must emit next frozen cursor, got: {:?}",
        page2_resp["beforeCursor"]
    );
    // An interrupted first reply cannot leave a bound session without its transcript.
    let task = "task-redact-ctx";
    let segment = req2.extra[HANDOFF_SEGMENT_ID_EXTRA].as_str().unwrap();
    let token = req2.extra["handoffLaunchToken"].as_str().unwrap();
    let (_peer_home, mut peer) = sqlite_test_handler();
    peer.store = RuntimeWorkStore::open_device(
        dir.path().join("index.json"),
        &dir.path().join("tasks.sqlite"),
        false,
    );
    peer.reconcile_stale_handoff_segments();
    assert_eq!(
        peer.store
            .active_handoff_segment(task)
            .unwrap()
            .unwrap()
            .execution_state,
        HandoffExecutionState::PendingLaunch
    );
    let session = |id: &str, turn: &str| {
        json!({
            "agent":"ClaudeCode", "runtimeTaskId":task, "sessionId":id, "lastUserInput":{"turnId":turn}
        })
    };
    let commit = |token: &str| {
        handler.store.record_shell_outcome_if(
            task, &req2.subtask_id, json!({"id":"first-reply","role":"assistant","content":"ready","turnId":req2.subtask_id}),
            now_ms(), Some(crate::runtime_work::store::PortableTurnStatus::Completed),
            Some(HandoffWrite::Bind(crate::runtime_work::store::HandoffSessionCommit {
                segment,
                token,
                session: "new-session",
                runtime: "claude_code",
                portable_session: "new-session",
            })),
            |_|true, |link|link.runtime_handle["executorSession"]=session("new-session", &req2.subtask_id),
        )
    };
    assert!(commit("expired-launch").is_err());
    conn.execute_batch(
        "CREATE TRIGGER reject_terminal BEFORE INSERT ON runtime_work_portable_turns
        BEGIN SELECT RAISE(ABORT, 'reject terminal'); END;",
    )
    .unwrap();
    assert!(commit(token).is_err());
    let pending = handler.store.active_handoff_segment(task).unwrap().unwrap();
    assert!(pending.native_session_id.is_none());
    assert!(handler.store.handoff_retry_input(task, segment).is_ok());
    assert!(handler.store.get_task(task).unwrap().runtime_handle["executorSession"].is_null());
    conn.execute_batch("DROP TRIGGER reject_terminal").unwrap();
    assert!(commit(token).unwrap().is_some());
    let done = handler.store.active_handoff_segment(task).unwrap().unwrap();
    assert_eq!(done.execution_state, HandoffExecutionState::Completed);
    assert_eq!(done.native_session_id.as_deref(), Some("new-session"));
    assert_eq!(
        handler.store.get_task(task).unwrap().runtime_handle["executorSession"]["sessionId"],
        "new-session"
    );
    assert_eq!(
        handler
            .store
            .portable_turn(task, &req2.subtask_id)
            .unwrap()
            .unwrap()["status"],
        "completed"
    );

    // Reproduce an older writer serializing its known fields on a title
    // update. Keep the real change log, revision and segment rows intact.
    handler
        .store
        .update_task(task, |link| {
            link.supervisor = Some(crate::runtime_work::response::RuntimeSupervisorState {
                trigger_mode: "manual".into(),
                ..Default::default()
            });
        })
        .unwrap();
    let path = dir.path().join("tasks.sqlite");
    let open = || RuntimeWorkStore::open_device(dir.path().join("index.json"), &path, false);
    let writer = open();
    for title in ["First rename", "Second rename"] {
        conn.execute_batch("CREATE TRIGGER legacy_metadata AFTER UPDATE OF metadata ON runtime_work_tasks
            BEGIN UPDATE runtime_work_tasks SET metadata=CAST(json_remove(CAST(NEW.metadata AS TEXT),
                '$.active_segment_id','$.active_segment_seq','$.handoff_count','$.supervisor_config_revision','$.supervisor.triggerMode') AS BLOB)
                WHERE task_id=NEW.task_id; END;").unwrap();
        writer
            .update_task(task, |link| link.title = title.to_owned())
            .unwrap();
        conn.execute_batch("DROP TRIGGER legacy_metadata").unwrap();
        for store in [handler.store.clone(), open()] {
            handler.store = store;
            let restored = handler.store.get_task(task).unwrap();
            assert_eq!(restored.title, title);
            assert_eq!(restored.active_segment_id.as_deref(), Some(segment));
            assert_eq!(restored.active_segment_seq, Some(2));
            assert_eq!(restored.handoff_count, 2);
            assert_eq!(restored.supervisor.unwrap().trigger_mode, "manual");
            assert_eq!(
                restored.runtime_handle["messages"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            let nav = handler
                .transcript(json!({"taskId":task,"navigationOnly":true}))
                .await
                .unwrap();
            let entries = nav["turnNavigation"].as_array().unwrap();
            assert_eq!(entries.len(), 29);
            assert_eq!(
                entries[0]["promptPreview"],
                "Original design requirement: build portable handoff"
            );
        }
        handler
            .store
            .update_task(task, |link| link.title = format!("{title} restored"))
            .unwrap();
        assert_eq!(open().get_task(task).unwrap().handoff_count, 2);
    }

    // Editing the first turn forks Claude but keeps the original launch receipt.
    let mut generation = 0;
    for (source, previous, client) in [
        (req2.subtask_id.as_str(), "new-session", "first"),
        ("edit:first", "fork-first", "second"),
    ] {
        let next = format!("edit:{client}");
        let fork = format!("fork-{client}");
        let edit = || {
            let revision = crate::runtime_work::store::ShellTurnRevision {
                source_turn_id: source,
                source_session_id: previous,
                replacement_turn_id: &next,
                replacement_session: session(&fork, &next),
                user: json!({
                    "id":format!("user-{client}"), "role":"user", "turnId":next,
                    "clientUserMessageId":client, "content":client,
                }),
                reply: json!({
                    "id":format!("reply-{client}"), "role":"assistant", "turnId":next, "content":"revised",
                }),
                presentation: None,
                timestamp: now_ms(),
            };
            handler.store.record_shell_turn_revision(task, revision)
        };
        if generation == 0 {
            conn.execute_batch(
                "CREATE TRIGGER reject_edit BEFORE INSERT ON runtime_work_turn_revisions
                BEGIN SELECT RAISE(ABORT, 'reject edit'); END;",
            )
            .unwrap();
            assert!(edit().is_err());
            assert_eq!(open().active_handoff_segment(task).unwrap().unwrap(), done);
            conn.execute_batch("DROP TRIGGER reject_edit").unwrap();
        }
        edit().unwrap().unwrap();
        assert!(edit().unwrap().is_none());
        handler.store = open();
        let active = handler.store.active_handoff_segment(task).unwrap().unwrap();
        assert_eq!(active.launch_token, done.launch_token);
        assert_eq!(
            active.source_client_message_id,
            done.source_client_message_id
        );
        for known in [None, Some(previous), Some(fork.as_str())] {
            let response = handler
                .transcript(json!({
                    "taskId": task,
                    "knownCompletedHandoffSegmentId": segment,
                    "knownCompletedHandoffSessionId": known,
                }))
                .await
                .unwrap();
            if known == Some(fork.as_str()) {
                assert!(response.get("handoffSegments").is_none());
                continue;
            }
            let visible = response["handoffSegments"]
                .as_array()
                .unwrap()
                .last()
                .unwrap();
            assert_eq!(visible["firstTurnId"], next);
            assert_eq!(visible["nativeSessionId"], fork);
            assert_eq!(
                visible["handoffMeta"]["shellRevisionClientMessageId"],
                client
            );
            assert!(
                visible["handoffMeta"]["shellRevisionGeneration"]
                    .as_u64()
                    .unwrap()
                    > generation
            );
        }
        generation = active.handoff_meta.unwrap()["shellRevisionGeneration"]
            .as_u64()
            .unwrap();
    }

    // A conflicting identity must not hide healthy tasks or select a wrong segment.
    writer.upsert_task(RuntimeTaskLink {
        local_task_id: "unrelated".into(),
        runtime: "codex".into(),
        ..Default::default()
    });
    let watching = open();
    writer
        .update_task(task, |link| link.title = "Bad segment".into())
        .unwrap();
    conn.execute(
        "UPDATE runtime_work_tasks SET metadata=CAST(json_set(CAST(metadata AS TEXT),
        '$.active_segment_id','unrelated-segment') AS BLOB) WHERE task_id=?1",
        [task],
    )
    .unwrap();
    writer
        .update_task("unrelated", |link| link.title = "Healthy".into())
        .unwrap();
    for reader in [watching, open()] {
        assert!(reader.get_task(task).is_none());
        assert_eq!(reader.get_task("unrelated").unwrap().title, "Healthy");
        reader
            .update_task("unrelated", |link| link.title.push('!'))
            .unwrap();
        assert!(open().get_task("unrelated").unwrap().title.ends_with('!'));
        reader
            .update_task("unrelated", |link| link.title = "Healthy".into())
            .unwrap();
    }
}

async fn assert_handoff_interaction_pages(handler: &RuntimeWorkRpcHandler) {
    let mut request = json!({
        "taskId":"history","limit":100,"includeFullContent":true,"interactionHistoryOnly":true
    });
    let mut remaining = 510_usize;
    let mut saw_question = false;
    loop {
        let page = handoff_page(handler, request.clone()).await;
        let messages = page["messages"].as_array().unwrap();
        assert!((1..=100).contains(&messages.len()));
        assert!(!page.to_string().contains('雪'), "leaked tool output");
        for message in messages.iter().rev() {
            if message["role"] == "assistant" {
                assert!(!saw_question);
                assert_eq!(remaining, 10);
                let card = &message["blocks"][0]["render_payload"];
                assert_eq!(card["kind"], "request_user_input");
                assert_eq!(card["questions"][0]["question"], "Which question next?");
                saw_question = true;
            } else {
                assert_eq!(message["role"], "user");
                remaining = remaining.checked_sub(1).expect("duplicate prompt");
                assert_eq!(message["content"], format!("Question {remaining}"));
            }
        }
        assert_eq!(page["hasMoreBefore"], remaining > 0);
        if remaining == 0 {
            break;
        }
        request["beforeCursor"] = json!(page["beforeCursor"].as_str().unwrap());
    }
    assert!(saw_question);
}

#[test]
fn handoff_exports_every_rollout_page_and_keeps_long_answers() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _home = crate::test_env::isolated_executor_home(home.path());
    // Starting the named history client must never change the shared log filter.
    let shared = Connection::open(home.path().join("codex/logs_2.sqlite")).unwrap();
    shared
        .execute_batch(
            "CREATE TABLE logs(level TEXT);
        CREATE TRIGGER wework_codex_log_level_filter BEFORE INSERT ON logs
        BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap().block_on(async {
        let (dir, mut handler) = sqlite_test_handler();
        let root = dir.path().join("history");
        super::super::tests::install_native_history(&mut handler, &root, vec![], None);
        let rollout = root.join("history.jsonl");
        let first = "a".repeat(2 * 1024 * 1024 + 10) + " end";
        let mut data = String::new();
        for i in 0..510 {
            let id = format!("turn-{i}");
            for mut event in [
                json!({"type":"task_started","turn_id":id,"started_at":1780000000+i}),
                json!({"type":"item_completed","turn_id":id,"item":{"id":format!("user-{i}"),"type":"userMessage","content":[{"type":"text","text":format!("Question {i}")}]}}),
                json!({"type":"item_completed","turn_id":id,"item":{"id":format!("reply-{i}"),"type":"agentMessage","text":if i==0 {first.as_str()} else {"reply"}}}),
                json!({"type":"task_complete","turn_id":id,"completed_at":1780000001+i}),
            ] {
                if i == 0 && event["item"]["type"] == "userMessage" {
                    event["item"]["content"][0]["text"] = json!("replaced native instruction");
                }
                if i == 2 && event["item"]["type"] == "userMessage" {
                    event["item"]["content"][0] = json!({"type":"text","text":null,"content":"Question 2"});
                }
                if i == 1 && event["item"]["type"] == "userMessage" {
                    continue;
                }
                // The async question and its next user reply straddle a notification page.
                if i == 9 && event["item"]["type"] == "agentMessage" {
                    let item = json!({
                        "id":"ask","type":"agentMessage","delivery":"async",
                        "questions":[{"title":"Which question next?","options":["Question 10","Question 11"]}]
                    });
                    let payload = json!({"type":"item_completed","turn_id":id,"item":item});
                    data.push_str(&json!({"type":"event_msg","payload":payload}).to_string());
                    data.push('\n');
                }
                if i == 3 && event["item"]["type"] == "agentMessage" {
                    for n in 0..105 {
                        let body = format!("{}-{n}", "x\n\"雪\\".repeat(3_500));
                        let item = match n % 3 {
                            0 => json!({"id":format!("command-{n}"),"type":"commandExecution",
                            "command":"echo test","status":"completed","aggregatedOutput":body}),
                            1 => json!({"id":format!("function-{n}"),"type":"functionCallOutput","output":body}),
                            _ => json!({"id":format!("mcp-{n}"),"type":"mcpToolCall","server":"example","tool":"read","result":{"content":body.as_bytes().chunks(700).map(|chunk| json!({"type":"text","text":std::str::from_utf8(chunk).unwrap()})).collect::<Vec<_>>() }}),
                        };
                        let event = json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":id,"item":item}});
                        data.push_str(&event.to_string());
                        data.push('\n');
                    }
                }
                data.push_str(&json!({"type":"event_msg","payload":event}).to_string());
                data.push('\n');
            }
        }
        std::fs::write(&rollout, &data).unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::write(
            root.join("thread_read.json"),
            json!({"thread":{
                "id":"thread-1","cwd":workspace,"historyMode":"paginated","path":rollout
            }})
            .to_string(),
        )
        .unwrap();
        let task = RuntimeTaskLink {
            local_task_id: "history".into(),
            runtime: "codex".into(),
            status: "done".into(),
            workspace_path: workspace.to_string_lossy().into_owned(),
            thread_id: Some("thread-1".into()),
            supervisor: Some(serde_json::from_value(json!({
                "mode":"auto","status":"error","triggerMode":"on_turn_complete","lastEvaluatedAt":300,
                "instructions":"","suggestions":[],"completionFailures":{"id":"turn:turn-0","count":3}
            })).unwrap()),
            runtime_handle: json!({"cloudTranscript":{},"turnIdsBySubtask":{"request-a":"turn-0","alias":"turn-0"},"lastRequestTurnId":"request-a","completedTranscriptThreadId":"thread-1","completedTranscriptMessages":[{"id":"background","blocks":[{"id":"command","render_payload":{"kind":"command_execution","status":"inProgress"}}]}],"supersededTranscriptTurnIds":["edited","edited-again"],"overloadRecoveryTurnIds":["recovered"],"userMessagePresentations":[
                {"clientUserMessageId":"second-prompt","sessionThreadId":"thread-1","turnId":"turn-1","content":"Question 1","ensureVisible":true},
                {"clientUserMessageId":"first-prompt","restoreContent":true,"ensureVisible":true,"sessionThreadId":"thread-1","turnId":"turn-0","content":"Question 0"},
                {"clientUserMessageId":"other-session","sessionThreadId":"thread-2","turnId":"turn-0","content":"Unrelated"},
                {"clientUserMessageId":"retired","sessionThreadId":"thread-1","turnId":"edited","content":"Replaced original","ensureVisible":true},
                {"clientUserMessageId":"retired-again","sessionThreadId":"thread-1","turnId":"edited-again","content":"Second original","ensureVisible":true}
            ]}),
            ..Default::default()
        };
        handler.store.upsert_task(task);
        let task = handler.store.get_task("history").unwrap();
        let observer=RuntimeWorkStore::open_device(dir.path().join("index.json"),&dir.path().join("tasks.sqlite"),false);
        assert_eq!(observer.get_task("history").unwrap().runtime,"codex");
        let target = ParsedHandoffTarget {
            runtime: "claude_code".into(),
            model_label: "Claude".into(),
            reason: "provider_switch".into(),
            ..Default::default()
        };
        let mut req = ExecutionRequest {
            task_id: "history".into(),
            prompt: json!("Continue"),
            ..Default::default()
        };
        let mut input =
            json!({"taskId":"history","clientUserMessageId":"follow-up","message":"Continue"});
        assert_eq!(handler.store.background_terminal_count(),1);
        let result = handler
            .prepare_and_commit_handoff("history", &task, &target, &mut input, &mut req, false)
            .await;
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        assert!(matches!(result.unwrap(), HandoffPreparation::Launch { .. }));
        assert_eq!(handler.store.background_terminal_count(),0);
        // An unrelated presentation must not be decoded again on a switch.
        let db=Connection::open(dir.path().join("tasks.sqlite")).unwrap();
        let old:Vec<u8>=db.query_row("SELECT payload FROM runtime_work_presentations WHERE task_id='history' AND ordinal=2",[],|row|row.get(0)).unwrap();
        let update="UPDATE runtime_work_presentations SET payload=?1 WHERE task_id='history' AND ordinal=2";
        db.execute(update,[b"{bad".as_slice()]).unwrap();
        let switched=observer.get_task("history").unwrap();
        db.execute(update,[old]).unwrap();
        assert_eq!(switched.runtime,"claude_code");
        assert!(switched.runtime_handle.get("turnIdsBySubtask").is_none());
        assert_eq!(switched.runtime_handle["userMessagePresentations"][2]["content"],"Unrelated");
        for ordinal in [3, 4] {
            let prompt = &switched.runtime_handle["userMessagePresentations"][ordinal];
            assert_eq!(prompt["retiredByRevision"], true);
            assert_eq!(prompt["ensureVisible"], false);
        }
        let context = req.extra["additionalContext"][api_context::PORTABLE_HANDOFF_CONTEXT_KEY]["value"].as_str().unwrap();
        assert!(context.contains("Question 0"));
        assert!(!context.contains("replaced native instruction"));
        for store in [
            &handler.store,
            &RuntimeWorkStore::open_device(
                dir.path().join("index.json"),
                &dir.path().join("tasks.sqlite"),
                false,
            ),
        ] {
            let task = store.get_task("history").unwrap();
            assert!(task
                .runtime_handle
                .get("supersededTranscriptTurnIds")
                .is_none());
            assert!(task.runtime_handle.get("overloadRecoveryTurnIds").is_none());
            assert!(task.runtime_handle.get("turnIdsBySubtask").is_none());
            assert!(task.runtime_handle.get("lastRequestTurnId").is_none());
            let supervisor = task.supervisor.unwrap();
            assert_eq!(supervisor.failure_count("turn:turn-0"), 0);
            assert!(supervisor.last_evaluated_at.is_none());
        }
        let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        let metadata_reads = requests
            .lines()
            .filter(|line| serde_json::from_str::<Value>(line).unwrap()["method"] == "thread/read")
            .count();
        assert_eq!(metadata_reads, 1, "the export shares one metadata snapshot");
        assert_eq!(shared.execute("INSERT INTO logs VALUES ('ERROR')", []).unwrap(), 0);
        let items = data
            .lines()
            .filter(|line| line.contains("item_completed"))
            .count();
        assert!(items > 10 * crate::runtime_work::codex_rollout_page::ITEM_LIMIT);
        assert_handoff_interaction_pages(&handler).await;
        let export = handler
            .transcript(json!({"taskId":"history","includeFullContent":true,"limit":20}))
            .await
            .unwrap();
        let messages = export["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1020);
        let blocks = messages[7]["blocks"].as_array().unwrap();
        let outputs = blocks.iter().filter_map(|block| block.get("tool_output")).collect::<Vec<_>>();
        assert_eq!(outputs.len(), 105);
        for (n, output) in outputs.iter().enumerate() {
            let text = if n % 3 == 2 {
                output["content"].as_array().unwrap().iter().map(|part| part["text"].as_str().unwrap()).collect::<String>()
            } else { output.as_str().unwrap().to_owned() };
            assert_eq!(text, format!("{}-{n}", "x\n\"雪\\".repeat(3_500)));
            assert_eq!(&messages[7]["runtimeItems"][n]["block"]["tool_output"], *output);
        }
        for (i, pair) in messages.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(pair[0]["content"], format!("Question {i}"));
            assert_eq!(
                pair[1]["content"],
                if i == 0 { first.as_str() } else { "reply" }
            );
        }
        let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
        let (count,largest):(usize,usize) = db.query_row("SELECT COUNT(*),MAX(length(preview)) FROM runtime_work_message_navigation WHERE task_id='history'",[],|row|Ok((row.get(0)?,row.get(1)?))).unwrap();
        assert_eq!(count, 1020);
        assert!(largest < 1024);
        // A rolled-back desktop reads the canonical row without a body join.
        let legacy:Vec<u8>=db.query_row("SELECT payload FROM runtime_work_messages WHERE task_id='history' AND ordinal=7",[],|row|row.get(0)).unwrap();
        assert!(legacy.len()>2*1024*1024);
        assert_eq!(serde_json::from_slice::<Value>(&legacy).unwrap()["blocks"],messages[7]["blocks"]);
        // Simulate one pre-upgrade row, then exercise lazy repair via navigation.
        db.execute(
            "DELETE FROM runtime_work_message_navigation WHERE task_id='history' AND ordinal=0",
            [],
        )
        .unwrap();
        assert_eq!(messages[0]["content"], "Question 0");
        assert_eq!(messages[0]["clientUserMessageId"], "first-prompt");
        assert!(messages[1]["content"] == first);
        assert_eq!(messages[2]["content"], "Question 1");
        assert_eq!(messages[2]["clientUserMessageId"], "second-prompt");
        assert_eq!(messages[1018]["content"], "Question 509");
        assert_eq!(export["fullContent"], true);
        let nav = handler
            .transcript(json!({"taskId":"history","navigationOnly":true}))
            .await
            .unwrap();
        assert_eq!(nav["turnNavigation"].as_array().unwrap().len(), 510);
        assert_eq!(nav["turnNavigation"][0]["id"], "first-prompt");
        assert_eq!(nav["turnNavigation"][0]["promptPreview"], "Question 0");
        assert_eq!(nav["turnNavigation"][509]["responsePreview"], "reply");
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM runtime_work_message_navigation WHERE task_id='history'",
                [],
                |row| row.get::<_, usize>(0)
            )
            .unwrap(),
            count
        );
        // A second navigation must reuse the frozen prefix even across an active retry.
        db.execute("DELETE FROM runtime_work_message_navigation WHERE task_id='history' AND ordinal=1",[]).unwrap();
        handler.store.try_update_task("history",|link|link.title="renamed".into()).unwrap().unwrap();
        let segment = handler
            .store
            .active_handoff_segment("history")
            .unwrap()
            .unwrap();
        let workspace = task.workspace_path.as_str();
        handler.record_shell_user_message(
            "history",
            workspace,
            &req,
            &json!({"clientUserMessageId":"follow-up","message":"Continue"}),
            None,
        );
        assert!(handler
            .store
            .finish_handoff_segment_first_turn(
                "history",
                &segment.segment_id,
                HandoffExecutionState::Failed,
                None
            )
            .unwrap());
        let retry_writer=RuntimeWorkStore::open_device(dir.path().join("index.json"),&dir.path().join("tasks.sqlite"),false);
        assert!(retry_writer
            .prepare_handoff_segment_for_retry(
                "history",
                (
                    &segment.segment_id,
                    segment.first_turn_id.as_deref().unwrap()
                ),
                "next-launch",
                "next-attempt",
                Some("retry-prompt")
            )
            .unwrap());
        req.subtask_id = "next-attempt".into();
        handler.record_shell_user_message(
            "history",
            workspace,
            &req,
            &json!({"clientUserMessageId":"retry-prompt","message":"Continue"}),
            None,
        );
        for reopened in [false, true] {
            if reopened {
                handler.store = RuntimeWorkStore::open_device(
                    dir.path().join("index.json"),
                    &dir.path().join("tasks.sqlite"),
                    false,
                );
            }
            let nav = handler
                .transcript(json!({"taskId":"history","navigationOnly":true}))
                .await
                .unwrap();
            assert_eq!(nav["turnNavigation"].as_array().unwrap().len(), 511);
            assert_eq!(nav["turnNavigation"][510]["id"], "retry-prompt");
            assert_eq!(db.query_row("SELECT EXISTS(SELECT 1 FROM runtime_work_message_navigation WHERE task_id='history' AND ordinal=1)",[],|row|row.get::<_,bool>(0)).unwrap(),reopened);
            let export = handler
                .transcript(json!({"taskId":"history","includeFullContent":true}))
                .await
                .unwrap();
            assert_eq!(export["messages"].as_array().unwrap().len(), 1021);
            assert_eq!(
                export["messages"][1020]["clientUserMessageId"],
                "retry-prompt"
            );
        }
        // Both connections have loaded the retained prompt. Reloading all
        // presentations on any append would now fail to decode that row.
        let peer = RuntimeWorkStore::open_device(dir.path().join("index.json"),&dir.path().join("tasks.sqlite"),false);
        assert_eq!(peer.get_task("history").unwrap().runtime_handle["messages"][0]["clientUserMessageId"],"retry-prompt");
        let lagging = RuntimeWorkStore::open_device(dir.path().join("index.json"),&dir.path().join("tasks.sqlite"),false);
        assert_eq!(db.execute("UPDATE runtime_work_presentations SET payload=x'00' WHERE task_id='history' AND ordinal=0",[]).unwrap(),1);
        for (i, id) in ["reply-a","reply-b"].into_iter().enumerate() {
            if i == 0 {
                handler.store.record_shell_outcome_if(
                    "history","next-attempt",json!({"role":"assistant","id":id,"turnId":"next-attempt","content":"received"}),
                    100, Some(PortableTurnStatus::Completed),
                    Some(HandoffWrite::Bind(crate::runtime_work::store::HandoffSessionCommit {
                        segment:&segment.segment_id, token:"next-launch", session:"original",
                        runtime:"claude_code", portable_session:"original",
                    })),
                    |_|true, |link|link.runtime_handle["executorSession"]=json!({"sessionId":"original"}),
                ).unwrap().unwrap();
            } else {
                handler.store.record_shell_message("history",id,Some(json!({"role":"assistant","id":id,"turnId":id,"content":"received"})),None,|_|{}).unwrap();
            }
            let synced=peer.get_task("history").unwrap();
            assert_eq!(synced.runtime_handle["messages"][i+1]["id"],id);
        }
        use crate::runtime_work::store::{PortableTurnStatus,ShellTurnRevision};
        let session=|turn:&str|json!({"agent":"ClaudeCode","runtimeTaskId":"history","sessionId":turn,"lastUserInput":{"turnId":turn}});
        let prompt=|turn:&str|json!({"id":format!("user-{turn}"),"role":"user","turnId":turn,"content":turn,"clientUserMessageId":turn});
        let reply=|turn:&str|json!({"id":format!("reply-{turn}"),"role":"assistant","turnId":turn,"content":turn});
        handler.store.record_shell_message("history","original",Some(prompt("original")),Some(json!({"clientUserMessageId":"original","content":"original","ensureVisible":true})),|link|link.runtime_handle["executorSession"]=session("original")).unwrap();
        handler.store.record_shell_outcome("history","original",reply("original"),101,Some(PortableTurnStatus::Completed)).unwrap();
        assert_eq!(peer.get_task("history").unwrap().runtime_handle["messages"][4],reply("original"));
        for (source,next) in [("original","edited"),("edited","final")] {
            handler.store.record_shell_turn_revision("history",ShellTurnRevision{
                source_turn_id:source,source_session_id:source,replacement_turn_id:next,
                replacement_session:session(next),user:prompt(next),reply:reply(next),
                presentation:Some(json!({"clientUserMessageId":next,"turnId":next,"content":next,"ensureVisible":true})),timestamp:102,
            }).unwrap().unwrap();
            let active=peer.active_handoff_segment("history").unwrap().unwrap();
            assert_eq!(active.native_session_id.as_deref(),Some(next));
            assert_eq!(active.first_turn_id.as_deref(),Some("next-attempt"));
            assert_eq!(active.handoff_meta.unwrap()["retryClientMessageId"],"retry-prompt");
            let current=peer.get_task("history").unwrap();
            assert_eq!(&current.runtime_handle["messages"].as_array().unwrap()[3..],&[prompt(next),reply(next)]);
        }
        let latest=lagging.get_task("history").unwrap();
        assert_eq!(&latest.runtime_handle["messages"].as_array().unwrap()[3..],&[prompt("final"),reply("final")]);
        for reader in [handler.store.clone(),peer,lagging] {
            handler.store=reader;
            let nav=handler.transcript(json!({"taskId":"history","navigationOnly":true})).await.unwrap();
            let entries=nav["turnNavigation"].as_array().unwrap();
            assert_eq!(entries.len(),512);
            assert_eq!(entries[511]["promptPreview"],"final");
        }
    });
}

#[test]
fn handoff_restores_legacy_preview_when_only_the_reply_survives() {
    crate::test_env::run_with_executor_home(async {
        let (dir, mut handler) = sqlite_test_handler();
        let root = dir.path().join("history");
        super::super::tests::install_native_history(&mut handler, &root, vec![], None);
        let rollout = root.join("legacy.jsonl");
        let lines = [
            json!({"type":"task_started","turn_id":"first"}),
            json!({"type":"agent_message","message":"Answer"}),
            json!({"type":"task_complete","turn_id":"first"}),
        ]
        .map(|payload| json!({"type":"event_msg","payload":payload}).to_string());
        let mut lines = Vec::from(lines);
        for (index, reply) in (1..110)
            .map(|index| (index, "Kept"))
            .chain([(110, "Discarded"), (110, "Kept")])
        {
            let id = format!("legacy-{index}");
            if index == 110 && reply == "Kept" {
                lines.push(json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}).to_string());
            }
            for payload in [
                json!({"type":"task_started","turn_id":id}),
                json!({"type":"user_message","message":format!("Question {index}")}),
                json!({"type":"agent_message","message":reply}),
                json!({"type":"task_complete","turn_id":id}),
            ] {
                lines.push(json!({"type":"event_msg","payload":payload}).to_string());
            }
        }
        let workspace = dir.path().join("workspace");
        std::fs::write(root.join("thread_read.json"),json!({"thread":{
            "id":"thread-1","cwd":workspace,"historyMode":"legacy","path":rollout,"preview":"Initial task request"
        }}).to_string()).unwrap();
        let task = RuntimeTaskLink {
            local_task_id: "legacy".into(),
            runtime: "codex".into(),
            status: "done".into(),
            workspace_path: workspace.to_string_lossy().into_owned(),
            thread_id: Some("thread-1".into()),
            runtime_handle: json!({}),
            ..Default::default()
        };
        handler.store.upsert_task(task);
        let task = handler.store.get_task("legacy").unwrap();
        let target = ParsedHandoffTarget {
            runtime: "claude_code".into(),
            model_label: "Claude".into(),
            reason: "provider_switch".into(),
            ..Default::default()
        };
        let mut request = ExecutionRequest {
            task_id: "legacy".into(),
            prompt: json!("Continue"),
            ..Default::default()
        };
        let mut input =
            json!({"taskId":"legacy","clientUserMessageId":"follow-up","message":"Continue"});
        // Hold the provider read while another SQLite writer changes the
        // source task without changing its active segment.
        std::fs::write(&rollout, lines.join("\n")).unwrap();
        let peer = RuntimeWorkStore::open_device(
            dir.path().join("index.json"),
            &dir.path().join("tasks.sqlite"),
            false,
        );
        let hold = tempfile::Builder::new()
            .prefix("thread_read.hold")
            .rand_bytes(0)
            .tempfile_in(&root)
            .unwrap()
            .into_temp_path();
        let stale_revision = task.snapshot_revision.clone();
        let mut stale_request = request.clone();
        let mut stale_input = input.clone();
        let prepare = handler.prepare_and_commit_handoff(
            "legacy",
            &task,
            &target,
            &mut stale_input,
            &mut stale_request,
            false,
        );
        let edit =
            async {
                tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    loop {
                        match tokio::fs::read_to_string(root.join("requests.jsonl")).await {
                            Ok(calls)
                                if calls
                                    .lines()
                                    .any(|line| line.contains(r#""method":"thread/read""#)) =>
                            {
                                break
                            }
                            Ok(_) => (),
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                            Err(e) => panic!("{e}"),
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("Codex history request did not reach the provider");
                peer.record_shell_message("legacy", "concurrent", Some(json!({
                "role":"user","turnId":"concurrent","id":"concurrent","content":"Later message"
            })),None,|_|{}).unwrap();
                drop(hold);
            };
        let (result, ()) = tokio::join!(prepare, edit);
        assert_eq!(result.unwrap_err().code, "segment_conflict");
        assert!(peer
            .handoff_segments_for_task("legacy", None)
            .unwrap()
            .is_empty());
        let task = handler.store.get_task("legacy").unwrap();
        assert_eq!(task.runtime, "codex");
        assert_ne!(task.snapshot_revision, stale_revision);
        for invalid in [
            "{",
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":null}}"#,
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":{}}}"#,
            r#"{"type":"event_msg","payload":{"type":"user_message","message":123}}"#,
            r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"first"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Duplicate"}}"#,
        ] {
            std::fs::write(&rollout, lines.join("\n") + "\n" + invalid).unwrap();
            let error = handler
                .prepare_and_commit_handoff(
                    "legacy",
                    &task,
                    &target,
                    &mut input.clone(),
                    &mut request.clone(),
                    false,
                )
                .await
                .unwrap_err();
            assert_eq!(error.code, "handoff_history_incomplete");
            assert!(handler
                .store
                .active_handoff_segment("legacy")
                .unwrap()
                .is_none());
        }
        std::fs::write(&rollout, lines.join("\n")).unwrap();
        // Fail after the main transaction has copied messages from several
        // batches. The original visible row must survive, with no partial freeze.
        let db = Connection::open(dir.path().join("tasks.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_navigation BEFORE INSERT ON runtime_work_message_navigation
             WHEN NEW.task_id='legacy' AND NEW.ordinal=100
             BEGIN SELECT RAISE(ABORT,'reject navigation'); END;",
        )
        .unwrap();
        let failed = handler
            .prepare_and_commit_handoff(
                "legacy",
                &task,
                &target,
                &mut input.clone(),
                &mut request.clone(),
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(failed.code, "storage_error");
        assert!(failed.message.contains("reject navigation"));
        assert!(peer.active_handoff_segment("legacy").unwrap().is_none());
        let (visible, count) = peer
            .read_visible_messages_in_position_range("legacy", 0, 1)
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(visible[0]["id"], "concurrent");
        let stored: usize = db
            .query_row(
                "SELECT count(*) FROM runtime_work_messages WHERE task_id='legacy'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, 1);
        db.execute_batch("DROP TRIGGER reject_navigation").unwrap();
        // A different conversation may advance the database generation.
        peer.upsert_task(RuntimeTaskLink {
            local_task_id: "unrelated".into(),
            runtime: "codex".into(),
            ..Default::default()
        });
        let result = handler
            .prepare_and_commit_handoff("legacy", &task, &target, &mut input, &mut request, false)
            .await;
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        assert!(matches!(result.unwrap(), HandoffPreparation::Launch { .. }));
        let export = handler
            .transcript(json!({"taskId":"legacy","includeFullContent":true}))
            .await
            .unwrap();
        assert_eq!(export["messages"][0]["content"], "Initial task request");
        assert_eq!(export["messages"][1]["content"], "Answer");
        let messages = export["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 222);
        for (index, pair) in messages[2..].as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(pair[0]["content"], format!("Question {}", index + 1));
            assert_eq!(pair[1]["content"], "Kept");
        }
        let nav = handler
            .transcript(json!({"taskId":"legacy","navigationOnly":true}))
            .await
            .unwrap();
        assert_eq!(
            nav["turnNavigation"][0]["promptPreview"],
            "Initial task request"
        );
    });
}

#[test]
fn handoff_retires_only_missing_legacy_prompts_and_recovers_after_owner_exit() {
    const OWNER_ROOT: &str = "WEGENT_HANDOFF_TEST_OWNER_ROOT";
    // The executor keeps handler clones in its background workers. Only a real
    // process exit proves the OS releases a live owner's lock after a crash.
    let Some(root) = std::env::var_os(OWNER_ROOT) else {
        let root = tempfile::tempdir().unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env(OWNER_ROOT, root.path())
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        crate::test_env::run_with_executor_home(async {
            for legacy in [false, true] {
                let peer = sqlite_handler_in(&root.path().join(legacy.to_string()));
                let state = || {
                    peer.store
                        .active_handoff_segment("edits")
                        .unwrap()
                        .unwrap()
                        .execution_state
                };
                assert_eq!(state(), HandoffExecutionState::PendingLaunch);
                if legacy {
                    assert!(peer.reconcile_stale_handoff_segments());
                } else {
                    let segments = peer
                        .list_handoff_segments(json!({"taskId":"edits","activeOnly":true}))
                        .await
                        .unwrap();
                    assert_eq!(
                        segments["segments"][0]["executionState"],
                        "recovery_required"
                    );
                }
                assert_eq!(state(), HandoffExecutionState::RecoveryRequired);
            }
        });
        return;
    };
    crate::test_env::run_with_executor_home(async {
        for legacy in [false, true] {
            let dir = std::path::Path::new(&root).join(legacy.to_string());
            let mut handler = sqlite_handler_in(&dir);
            let path = dir.join("tasks.sqlite");
            let open = || RuntimeWorkStore::open_device(dir.join("index.json"), &path, false);
            let session = |turn: &str| json!({"agent":"ClaudeCode","runtimeTaskId":"edits","sessionId":turn,"lastUserInput":{"turnId":turn}});
            let message = |turn: &str, role: &str| json!({"id":format!("{turn}-{role}"),"role":role,"turnId":turn,"clientUserMessageId":turn,"content":turn});
            let prompt = |turn: &str| json!({"clientUserMessageId":turn,"ensureVisible":true,"content":turn});
            handler.store.upsert_task(RuntimeTaskLink {
                local_task_id: "edits".into(),
                runtime: "claude_code".into(),
                status: "done".into(),
                workspace_path: dir.join("workspace").to_string_lossy().into_owned(),
                runtime_handle: json!({"executorSession":session("one")}),
                ..Default::default()
            });
            handler
                .store
                .record_shell_message(
                    "edits",
                    "one",
                    Some(message("one", "user")),
                    Some(prompt("one")),
                    |_| {},
                )
                .unwrap();
            handler
                .store
                .record_shell_outcome(
                    "edits",
                    "one",
                    message("one", "assistant"),
                    100,
                    Some(crate::runtime_work::store::PortableTurnStatus::Completed),
                )
                .unwrap();
            // Keep one reader at the original turn so both legacy edits arrive in one delta.
            let lagging = legacy.then(open);
            let db = Connection::open(&path).unwrap();
            for (source, next) in [("one", "two"), ("two", "three")] {
                handler
                    .store
                    .record_shell_turn_revision(
                        "edits",
                        crate::runtime_work::store::ShellTurnRevision {
                            source_turn_id: source,
                            source_session_id: source,
                            replacement_turn_id: next,
                            replacement_session: session(next),
                            user: message(next, "user"),
                            reply: message(next, "assistant"),
                            presentation: Some(prompt(next)),
                            timestamp: 101,
                        },
                    )
                    .unwrap()
                    .unwrap();
            }
            if legacy {
                db.execute_batch("UPDATE runtime_work_tasks SET metadata=CAST(json_remove(CAST(metadata AS TEXT),'$.runtime_handle.lastRetiredShellRevisionTurnId') AS BLOB) WHERE task_id='edits';
                UPDATE runtime_work_presentations SET payload=CAST(json_remove(json_set(CAST(payload AS TEXT),'$.ensureVisible',json('true')),'$.retiredByRevision') AS BLOB) WHERE task_id='edits';").unwrap();
                handler.store = open();
            }
            db.execute_batch("CREATE TRIGGER no_repeat BEFORE UPDATE ON runtime_work_presentations BEGIN SELECT RAISE(ABORT,'already retired'); END;").unwrap();
            let (_peer_home, mut peer) = sqlite_test_handler();
            peer.store = open();
            assert_eq!(peer.store.get_task("edits").unwrap().runtime, "claude_code");
            let link = handler.store.get_task("edits").unwrap();
            if let Some(lagging) = lagging {
                let synced = lagging.get_task("edits").unwrap();
                assert_eq!(
                    synced.runtime_handle["userMessagePresentations"],
                    link.runtime_handle["userMessagePresentations"]
                );
            }
            let target = ParsedHandoffTarget {
                runtime: "codex".into(),
                model_label: "Codex".into(),
                reason: "provider_switch".into(),
                ..Default::default()
            };
            let mut payload =
                json!({"taskId":"edits","clientUserMessageId":"switch","message":"Continue"});
            let mut req = ExecutionRequest {
                task_id: "edits".into(),
                subtask_id: "switch-turn".into(),
                prompt: json!("Continue"),
                ..Default::default()
            };
            let result = handler
                .prepare_and_commit_handoff("edits", &link, &target, &mut payload, &mut req, false)
                .await
                .unwrap();
            assert!(matches!(result, HandoffPreparation::Launch { .. }));
            for store in [&peer.store, &handler.store, &open()] {
                let task = store.get_task("edits").unwrap();
                assert_eq!(task.runtime, "codex");
                let rows = &task.runtime_handle["userMessagePresentations"];
                assert_eq!(rows[0]["retiredByRevision"], true);
                assert_eq!(rows[1]["retiredByRevision"], true);
                assert_eq!(rows[2]["ensureVisible"], true);
            }
            if legacy {
                handler.store.upsert_task(RuntimeTaskLink {
                    local_task_id: "sibling".into(),
                    runtime: "codex".into(),
                    ..Default::default()
                });
                let preview:Vec<u8>=db.query_row("SELECT preview FROM runtime_work_message_navigation WHERE task_id='edits' AND ordinal=0",[],|row|row.get(0)).unwrap();
                let update="UPDATE runtime_work_message_navigation SET preview=?1 WHERE task_id='edits' AND ordinal=0";
                db.execute(update, [b"{bad".as_slice()]).unwrap();
                let reader = open();
                assert!(reader.get_task("sibling").is_some());
                assert!(reader.get_task("edits").is_none());
                db.execute(update, [preview]).unwrap();
            }
            let state = || {
                peer.store
                    .active_handoff_segment("edits")
                    .unwrap()
                    .unwrap()
                    .execution_state
            };
            peer.reconcile_stale_handoff_segments();
            let segments = peer
                .list_handoff_segments(json!({"taskId":"edits","activeOnly":true}))
                .await
                .unwrap();
            assert_eq!(segments["segments"][0]["executionState"], "pending_launch");
            assert_eq!(state(), HandoffExecutionState::PendingLaunch);
        }
    })
}
