// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn read_positions(path: &Path) -> Vec<i64> {
    let db = rusqlite::Connection::open(path).unwrap();
    let mut stmt = db
        .prepare("SELECT position FROM records WHERE kind = 1 ORDER BY position ASC")
        .unwrap();
    stmt.query_map([], |row| row.get(0))
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

#[tokio::test]
async fn archive_drains_queued_turns_and_waits_for_active_turn_stop() {
    let (handler, root) = isolated_runtime_work_handler("archive-queued-active-stop");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);

    let active_req = ExecutionRequest {
        task_id: "task-1".to_owned(),
        subtask_id: "sub-active".to_owned(),
        ..Default::default()
    };
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_forced(SpawnTurnRequest::new(
            "task-1".to_owned(),
            "claude_code".to_owned(),
            active_req,
        ));
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);

    for subtask_id in ["sub-queued-1", "sub-queued-2"] {
        let req = ExecutionRequest {
            task_id: "task-1".to_owned(),
            subtask_id: subtask_id.to_owned(),
            ..Default::default()
        };
        handler
            .queue_turn(SpawnTurnRequest::new(
                "task-1".to_owned(),
                "claude_code".to_owned(),
                req,
            ))
            .await
            .unwrap();
    }

    let archive = {
        let handler = handler.clone();
        tokio::spawn(async move {
            handler
                .archive_task(json!({
                    "taskId": "task-1",
                    "workspacePath": "/tmp/project"
                }))
                .await
        })
    };

    tokio::time::timeout(Duration::from_secs(1), cancel_rx)
        .await
        .expect("archive must cancel the active turn even when queued turns exist")
        .expect("runtime cancellation channel should remain open");
    tokio::task::yield_now().await;
    assert!(!archive.is_finished());
    assert!(!handler.is_queued_local_task("task-1"));
    assert_ne!(handler.store.get_task("task-1").unwrap().status, "archived");

    stopped_tx
        .send(())
        .expect("runtime stopped acknowledgement should be delivered");
    let response = archive
        .await
        .expect("archive task should finish")
        .expect("archive should succeed after active turn stops");

    assert_eq!(response["accepted"], true);
    assert_eq!(handler.store.get_task("task-1").unwrap().status, "archived");
    assert!(!handler.is_active_local_task("task-1"));
    assert!(!handler.is_queued_local_task("task-1"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn archive_refuses_to_archive_when_active_turn_stop_times_out() {
    let (handler, root) = isolated_runtime_work_handler("archive-stop-timeout");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);

    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (_stopped_tx, stopped_rx) = oneshot::channel();
    let execution_id =
        handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);

    let response = handler
        .archive_task_with_stop_timeout(
            json!({
                "taskId": "task-1",
                "workspacePath": "/tmp/project"
            }),
            Duration::from_millis(20),
        )
        .await
        .expect("archive should return an IPC response on stop timeout");

    tokio::time::timeout(Duration::from_secs(1), cancel_rx)
        .await
        .expect("archive should still send cancellation before timing out")
        .expect("runtime cancellation channel should remain open");
    assert_eq!(response["success"], false);
    assert_eq!(response["accepted"], false);
    assert_eq!(response["code"], "runtime_task_stop_timeout");
    assert_ne!(handler.store.get_task("task-1").unwrap().status, "archived");
    assert!(handler.is_active_local_task("task-1"));

    assert!(handler.finish_local_task_execution("task-1", execution_id));
    let retry = handler
        .archive_task_with_stop_timeout(
            json!({
                "taskId": "task-1",
                "workspacePath": "/tmp/project"
            }),
            Duration::from_secs(1),
        )
        .await
        .expect("archive retry should succeed after execution exits");
    assert_eq!(retry["accepted"], true);
    assert_eq!(handler.store.get_task("task-1").unwrap().status, "archived");
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn archive_blocks_already_dequeued_turn_from_launching_even_after_unarchive() {
    let (handler, root) = isolated_runtime_work_handler("archive-dequeued-race");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);

    // Simulate a turn already popped from queued_turns into active_task_ids
    // right before dispatch_queued_turns calls start_queued_turn / prepare_authorized_launch.
    let req = ExecutionRequest {
        task_id: "task-1".to_owned(),
        subtask_id: "sub-dequeued".to_owned(),
        ..Default::default()
    };
    let dequeued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_forced(SpawnTurnRequest::new(
            "task-1".to_owned(),
            "claude_code".to_owned(),
            req,
        ));
    assert!(dequeued.reservation_owner().is_some());

    let archived = handler
        .archive_task(json!({
            "taskId": "task-1",
            "workspacePath": "/tmp/project"
        }))
        .await
        .expect("archive should succeed");
    assert_eq!(archived["accepted"], true);
    assert_eq!(handler.store.get_task("task-1").unwrap().status, "archived");

    // Even if the stale dequeued turn runs while archived, it must not launch.
    let operation = handler.turn_queue_operation.clone().lock_owned().await;
    handler.dispatch_queued_turns(operation, vec![dequeued.clone()]);
    tokio::task::yield_now().await;
    assert!(!handler.is_active_local_task("task-1"));
    assert_eq!(handler.store.get_task("task-1").unwrap().status, "archived");

    // Even after an immediate unarchive, the revoked stale reservation cannot launch.
    let unarchived = handler
        .unarchive_task(json!({
            "taskId": "task-1",
            "workspacePath": "/tmp/project"
        }))
        .await
        .expect("unarchive should succeed");
    assert_eq!(unarchived["accepted"], true);
    assert!(handler
        .prepare_authorized_launch(dequeued, None, None, None)
        .is_none());
    assert!(!handler.is_active_local_task("task-1"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn archive_cancellation_clears_worktree_preparation_for_subsequent_archive() {
    let (handler, root) = isolated_runtime_work_handler("archive-clears-worktree-prep");
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);

    let mut req = ExecutionRequest {
        task_id: "task-1".to_owned(),
        subtask_id: "sub-prep".to_owned(),
        ..Default::default()
    };
    req.extra.insert(
        "deferred_worktree_source_path".to_owned(),
        json!("/tmp/project"),
    );
    let dequeued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_forced(SpawnTurnRequest::new(
            "task-1".to_owned(),
            "claude_code".to_owned(),
            req,
        ));
    handler.reserve_turn_preparation(&dequeued);
    assert!(handler
        .preparing_turns
        .lock()
        .unwrap()
        .contains_key("task-1"));

    // Mark archived and run the stale dequeued turn through prepare_authorized_launch.
    handler.store.update_task("task-1", |link| {
        link.status = "archived".to_owned();
        link.running = false;
    });
    assert!(handler
        .prepare_authorized_launch(dequeued, None, None, None)
        .is_none());
    assert!(
        !handler
            .preparing_turns
            .lock()
            .unwrap()
            .contains_key("task-1"),
        "cancelling an unlaunched archived turn must clear its worktree preparation record"
    );

    // Unarchive and archive again: must not hang on stale preparing_turns.
    let unarchived = handler
        .unarchive_task(json!({
            "taskId": "task-1",
            "workspacePath": "/tmp/project"
        }))
        .await
        .expect("unarchive should succeed");
    assert_eq!(unarchived["accepted"], true);
    let archived = handler
        .archive_task(json!({
            "taskId": "task-1",
            "workspacePath": "/tmp/project"
        }))
        .await
        .expect("subsequent archive must not time out on stale worktree preparation");
    assert_eq!(archived["accepted"], true);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn archive_still_checks_codex_after_draining_queued_turns() {
    let (mut handler, root) = isolated_runtime_work_handler("archive-queued-then-codex-stop");
    native_history_test_support::install_native_history(
        &mut handler,
        &root,
        vec![json!({"id": "turn-active", "status": "inProgress", "items": []})],
        None,
    );
    fs::write(
        root.join("thread_read.json"),
        json!({"thread": {"id": "thread-1", "cwd": "/tmp/project", "status": {"type": "active"}}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        root.join("turn_interrupt.error-once.json"),
        json!({"code": -32000, "message": "simulated interrupt failure"}).to_string(),
    )
    .unwrap();
    fs::write(root.join("thread_archive.json"), "{}").unwrap();
    let mut link = RuntimeTaskLink::new_pending(
        "task-codex".to_owned(),
        "/tmp/project".to_owned(),
        "Codex Task".to_owned(),
    );
    link.runtime = "codex".to_owned();
    link.thread_id = Some("thread-1".to_owned());
    link.running = false;
    link.status = "done".to_owned();
    handler.upsert_local_task(link);

    // Enqueue a queued turn while local running=false but Codex still has an active turn.
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_queued(SpawnTurnRequest::new(
            "task-codex".to_owned(),
            "codex".to_owned(),
            ExecutionRequest {
                task_id: "task-codex".to_owned(),
                subtask_id: "sub-queued".to_owned(),
                ..Default::default()
            },
        ));

    let rejected = handler
        .archive_task_with_stop_timeout(
            json!({
                "taskId": "task-codex",
                "workspacePath": "/tmp/project"
            }),
            Duration::from_millis(500),
        )
        .await
        .expect("archive should return structured timeout refusal");
    assert_eq!(rejected["accepted"], false);
    assert_eq!(rejected["code"], "runtime_task_stop_timeout");
    assert!(
        handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .is_empty(),
        "queued turns must still be drained before checking Codex stop"
    );
    assert_ne!(
        handler.store.get_task("task-codex").unwrap().status,
        "archived"
    );
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn force_start_returns_not_queued_when_fenced_by_archive() {
    let (handler, root) = isolated_runtime_work_handler("force-start-fenced-by-archive");
    let mut link = RuntimeTaskLink::new_pending(
        "task-force".to_owned(),
        "/tmp/project".to_owned(),
        "Force start task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_queued(SpawnTurnRequest::new(
            "task-force".to_owned(),
            "claude_code".to_owned(),
            ExecutionRequest {
                task_id: "task-force".to_owned(),
                subtask_id: "sub-force".to_owned(),
                ..Default::default()
            },
        ));

    let _fence = handler.begin_archive_fence("task-force");
    let response = handler
        .force_start_task(json!({"taskId": "task-force"}))
        .await
        .expect("force start should return structured refusal");
    assert_eq!(response["success"], false);
    assert_eq!(response["accepted"], false);
    assert_ne!(response["started"], true);
    assert!(!handler.is_active_local_task("task-force"));
    drop(_fence);

    // Even after a turn is already dequeued and passes the initial launch check,
    // if archival revokes its reservation before prepare_authorized_launch registers
    // it, launch_reserved_turn must return Ok(false) rather than reporting started.
    let reserved = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .force_start("task-force")
        .expect("queued task should dequeue for forced launch");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .release_session_and_bound("task-force");
    let started = handler
        .launch_reserved_turn(reserved)
        .await
        .expect("revoked launch should settle cleanly");
    assert!(
        !started,
        "launch_reserved_turn must return false when registration is intercepted"
    );
    assert!(!handler.is_active_local_task("task-force"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn remove_all_queued_turns_front_removal_preserves_remaining_sqlite_positions() {
    let (handler, root) = isolated_runtime_work_handler("remove-all-queued-stable-positions");
    {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        scheduler.settings.max_concurrent_tasks = 1;
        scheduler.enqueue_forced(SpawnTurnRequest::new(
            "blocker".to_owned(),
            "claude_code".to_owned(),
            ExecutionRequest {
                task_id: "blocker".to_owned(),
                subtask_id: "sub-blocker".to_owned(),
                ..Default::default()
            },
        ));
    }
    for id in ["t1", "t2", "t3", "t4", "t5"] {
        let mut link = RuntimeTaskLink::new_pending(
            id.to_owned(),
            "/tmp/project".to_owned(),
            format!("Task {id}"),
        );
        link.runtime = "claude_code".to_owned();
        handler.upsert_local_task(link);
    }
    for id in ["t1", "t2", "t3", "t4"] {
        handler
            .queue_turn(SpawnTurnRequest::new(
                id.to_owned(),
                "claude_code".to_owned(),
                ExecutionRequest {
                    task_id: id.to_owned(),
                    subtask_id: format!("sub-{id}"),
                    ..Default::default()
                },
            ))
            .await
            .unwrap();
    }

    let before_positions = read_positions(&handler.turn_queue_path);
    assert_eq!(before_positions.len(), 4);

    assert!(handler.remove_all_queued_turns("t1").await.unwrap());
    let after_positions = read_positions(&handler.turn_queue_path);
    assert_eq!(
        after_positions,
        before_positions[1..].to_vec(),
        "removing the front task must not rewrite remaining rows' SQLite positions"
    );

    // A subsequent enqueue must receive a strictly larger position without colliding.
    handler
        .queue_turn(SpawnTurnRequest::new(
            "t5".to_owned(),
            "claude_code".to_owned(),
            ExecutionRequest {
                task_id: "t5".to_owned(),
                subtask_id: "sub-t5".to_owned(),
                ..Default::default()
            },
        ))
        .await
        .unwrap();
    let final_positions = read_positions(&handler.turn_queue_path);
    assert_eq!(final_positions.len(), 4);
    assert_eq!(&final_positions[..3], &after_positions[..]);
    assert!(final_positions[3] > after_positions[2]);

    let restored = turn_queue_store::read(&handler.turn_queue_path).unwrap();
    let restored_ids: Vec<&str> = restored
        .queued_turns
        .iter()
        .map(|turn| turn.local_task_id.as_str())
        .collect();
    assert_eq!(restored_ids, vec!["t2", "t3", "t4", "t5"]);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn force_start_restored_turn_waits_for_permit_and_returns_false_when_archived() {
    let (handler, root) =
        isolated_runtime_work_handler("force-start-restored-archived-before-permit");
    let mut link = RuntimeTaskLink::new_pending(
        "task-restored".to_owned(),
        "/tmp/project".to_owned(),
        "Restored task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);

    let mut request = ExecutionRequest {
        task_id: "task-restored".to_owned(),
        subtask_id: "sub-restored".to_owned(),
        ..Default::default()
    };
    request
        .extra
        .insert(RESTORED_TURN_MARKER.to_owned(), json!(true));
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_queued(SpawnTurnRequest::new(
            "task-restored".to_owned(),
            "claude_code".to_owned(),
            request,
        ));

    // Exhaust all restore startup permits so launch_restored_turn must wait.
    let available = handler.restore_startup_semaphore.available_permits() as u32;
    let held_permits = Arc::clone(&handler.restore_startup_semaphore)
        .acquire_many_owned(available)
        .await
        .unwrap();

    let force_handler = handler.clone();
    let force_task = tokio::spawn(async move {
        force_handler
            .force_start_task(json!({"taskId": "task-restored"}))
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        while !handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .is_empty()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("restored turn should dequeue for force start");
    tokio::task::yield_now().await;
    assert!(
        !force_task.is_finished(),
        "force_start_task must not report started before restore startup permit is acquired"
    );

    let archived = handler
        .archive_task(json!({
            "taskId": "task-restored",
            "workspacePath": "/tmp/project"
        }))
        .await
        .unwrap();
    assert_eq!(archived["accepted"], true);

    drop(held_permits);
    let response = tokio::time::timeout(Duration::from_secs(2), force_task)
        .await
        .expect("force_start_task should settle once restore permit is released")
        .unwrap()
        .unwrap();
    assert_eq!(response["accepted"], false, "{response}");
    assert_ne!(response["started"], true, "{response}");
    assert!(!handler.is_active_local_task("task-restored"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn remove_all_queued_turns_emits_work_changed_and_updates_subsequent_queue_position() {
    let (mut handler, root) =
        isolated_runtime_work_handler("remove-all-queued-notifies-sidebar-positions");
    let (event_tx, mut event_rx) = broadcast::channel(16);
    handler.event_tx = Some(event_tx);
    {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        scheduler.settings.max_concurrent_tasks = 1;
        scheduler.enqueue_forced(SpawnTurnRequest::new(
            "t1".to_owned(),
            "codex".to_owned(),
            ExecutionRequest {
                task_id: "t1".to_owned(),
                subtask_id: "sub-t1-active".to_owned(),
                ..Default::default()
            },
        ));
    }
    for id in ["t1", "t2"] {
        handler.upsert_local_task(RuntimeTaskLink::new_pending(
            id.to_owned(),
            "/tmp/project".to_owned(),
            format!("Task {id}"),
        ));
    }
    for (id, sub) in [("t1", "sub-t1-queued"), ("t2", "sub-t2-queued")] {
        handler
            .queue_turn(SpawnTurnRequest::new(
                id.to_owned(),
                "codex".to_owned(),
                ExecutionRequest {
                    task_id: id.to_owned(),
                    subtask_id: sub.to_owned(),
                    ..Default::default()
                },
            ))
            .await
            .unwrap();
    }
    while event_rx.try_recv().is_ok() {}
    let before = handler.get_task(&json!({"taskId": "t2"})).unwrap();
    assert_eq!(before["task"]["queuePosition"], 2);

    // t1 remains active while its front queued follow-up is removed; desktop sidebar
    // must still receive runtime.work.changed and observe t2 shifted to position 1.
    assert!(handler.remove_all_queued_turns("t1").await.unwrap());
    let mut saw_work_changed = false;
    while let Ok(event) = event_rx.try_recv() {
        if event["event"] == "runtime.work.changed" {
            saw_work_changed = true;
        }
    }
    assert!(
        saw_work_changed,
        "removing front queued turns must emit runtime.work.changed for sidebar refresh"
    );
    let after = handler.get_task(&json!({"taskId": "t2"})).unwrap();
    assert_eq!(after["task"]["queuePosition"], 1);
    let snapshot = handler
        .project_task_snapshot(&json!({"taskId": "t2"}))
        .unwrap();
    assert_eq!(snapshot["task"]["queuePosition"], 1);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn force_start_with_async_issue_grant_waits_and_returns_false_when_archived() {
    let (handler, root) = isolated_runtime_work_handler("force-start-async-auth-archived");
    let mut link = RuntimeTaskLink::new_pending(
        "task-async-auth".to_owned(),
        "/tmp/project".to_owned(),
        "Async auth task".to_owned(),
    );
    link.runtime = "claude_code".to_owned();
    handler.upsert_local_task(link);
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_queued(SpawnTurnRequest::new(
            "task-async-auth".to_owned(),
            "claude_code".to_owned(),
            ExecutionRequest {
                task_id: "task-async-auth".to_owned(),
                subtask_id: "sub-async-auth".to_owned(),
                ..Default::default()
            },
        ));

    let reserved = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .force_start("task-async-auth")
        .expect("queued task should dequeue for force start");
    let owner = reserved.reservation_owner();
    handler.preparing_turns.lock().unwrap().insert(
        "task-async-auth".to_owned(),
        PreparingTurn {
            client_user_message_id: None,
            owner_request: None,
            quota_recheck: None,
            reservation_owner: owner,
            issue_grant_owner: owner,
            cancellation_requested: false,
        },
    );

    // Hold task_send_gate so finish_authorized_turn_async suspends inside the async
    // authorization branch (turns.rs:2324) before prepare_authorized_launch runs.
    let send_gate = handler.task_send_gate("task-async-auth");
    let send_guard = send_gate.lock().await;
    let launch_handler = handler.clone();
    let launch_task =
        tokio::spawn(async move { launch_handler.launch_force_started_turn(reserved).await });
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(
        !launch_task.is_finished(),
        "launch_force_started_turn must await async authorization before reporting started"
    );

    // Archive intercepts before prepare_authorized_launch registers execution.
    let _fence = handler.begin_archive_fence("task-async-auth");
    drop(send_guard);

    let outcome = tokio::time::timeout(Duration::from_secs(2), launch_task)
        .await
        .expect("async authorization launch should complete after send gate release")
        .unwrap()
        .unwrap();
    assert_eq!(
        outcome,
        super::super::turns::ForceStartOutcome::NotStarted,
        "force start must report NotStarted when archive intercepts during async authorization"
    );
    assert!(!handler.is_active_local_task("task-async-auth"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn release_scheduled_turn_uses_delta_persistence_and_preserves_remaining_positions() {
    let (handler, root) = isolated_runtime_work_handler("release-scheduled-turn-delta-persistence");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .settings
        .max_concurrent_tasks = 1;

    for id in ["active-t", "q1", "q2", "q3"] {
        let mut link =
            RuntimeTaskLink::new_pending(id.to_owned(), "/tmp/project".to_owned(), id.to_owned());
        link.runtime = "claude_code".to_owned();
        handler.upsert_local_task(link);
    }
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .enqueue_forced(SpawnTurnRequest::new(
            "active-t".to_owned(),
            "claude_code".to_owned(),
            ExecutionRequest {
                task_id: "active-t".to_owned(),
                subtask_id: "sub-active".to_owned(),
                ..Default::default()
            },
        ));
    for id in ["q1", "q2", "q3"] {
        handler
            .queue_turn(SpawnTurnRequest::new(
                id.to_owned(),
                "claude_code".to_owned(),
                ExecutionRequest {
                    task_id: id.to_owned(),
                    subtask_id: format!("sub-{id}"),
                    ..Default::default()
                },
            ))
            .await
            .unwrap();
    }
    assert!(handler.queue_reconciled.load(Ordering::Acquire));

    let before_positions = read_positions(&handler.turn_queue_path);
    assert_eq!(before_positions.len(), 3);

    // Block q1 launch via archive fence so releasing active-t exercises steady-state delta
    // admission cleanly without starting an external runtime binary.
    let _fence = handler.begin_archive_fence("q1");
    handler.finish_scheduled_turn("active-t").await;

    let after_positions = read_positions(&handler.turn_queue_path);
    assert_eq!(
        after_positions,
        before_positions[1..].to_vec(),
        "delta dequeue must delete only the admitted entry without rewriting remaining positions"
    );
    let restored = turn_queue_store::read(&handler.turn_queue_path).unwrap();
    let remaining_ids: Vec<&str> = restored
        .queued_turns
        .iter()
        .map(|turn| turn.local_task_id.as_str())
        .collect();
    assert_eq!(remaining_ids, vec!["q2", "q3"]);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn startup_reconciliation_projects_recovering_phase_before_delta_drain() {
    let (handler, root) =
        isolated_runtime_work_handler("startup-reconcile-recovering-before-delta-drain");
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .settings
        .max_concurrent_tasks = 1;

    for id in ["goal-1", "goal-2"] {
        let mut link =
            RuntimeTaskLink::new_pending(id.to_owned(), "/tmp/project".to_owned(), id.to_owned());
        link.runtime = "codex".to_owned();
        handler.upsert_local_task(link);
        let mut req = ExecutionRequest {
            task_id: id.to_owned(),
            subtask_id: format!("sub-{id}"),
            ..Default::default()
        };
        req.extra
            .insert(RESUME_GOAL_ONLY_MARKER.to_owned(), json!(true));
        handler
            .turn_scheduler
            .lock()
            .unwrap()
            .enqueue_queued(SpawnTurnRequest::new(
                id.to_owned(),
                "codex".to_owned(),
                req,
            ));
    }

    // Startup reconciliation (previous = None) marks queue_reconciled = true and must project
    // NativeExecutionPhase::Recovering onto restored Goal turns before delta drain admits goal-1.
    let snapshot = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .snapshot_with_seq();
    handler
        .persist_turn_queue(snapshot, None, &[])
        .await
        .unwrap();
    assert!(handler.queue_reconciled.load(Ordering::Acquire));

    let _fence = handler.begin_archive_fence("goal-1");
    let _ = handler.drain_queued_turns().await.unwrap();

    let queued_goal = handler.local_task_link("goal-2").unwrap();
    let state = crate::runtime_work::lifecycle::native_execution_state(&queued_goal)
        .expect("remaining restored goal should have projected execution state");
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Recovering
    );
    let _ = fs::remove_dir_all(root);
}
