// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! A stop must end the commands its turn started: Codex keeps a command that
//! outlives its yield window alive across `turn/interrupt`.
use super::*;
use crate::runtime_work::handler::background_terminals::RunningCommands;
use crate::runtime_work::handler::tests::{install_native_history, isolated_runtime_work_handler};

const CLEAN: &str = "thread/backgroundTerminals/clean";

/// A running local Codex turn whose worker acknowledges the stop.
async fn running_turn(label: &str, command_status: &str) -> (RuntimeWorkRpcHandler, PathBuf) {
    let (handler, root) = prepare_turn(label, command_status);
    start_terminal_fixture(&handler).await;
    (handler, root)
}

// A running turn has already completed the app-server handshake. In particular,
// starting the Windows PowerShell fixture must not consume the stop deadline.
async fn start_terminal_fixture(handler: &RuntimeWorkRpcHandler) {
    handler
        .codex_app_server
        .ensure_started()
        .await
        .expect("terminal fixture should initialize before cancellation");
}

fn prepare_turn(label: &str, command_status: &str) -> (RuntimeWorkRpcHandler, PathBuf) {
    let (mut handler, root) = isolated_runtime_work_handler(label);
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    install_native_history(&mut handler, &root, vec![], None);
    start_execution(&handler);
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item(
        "task-1",
        "turn-1",
        &json!({"method": "item/started", "params": {"threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "command-1", "type": "commandExecution", "status": command_status,
            "command": "powershell -Command \"1..10 | % { New-Item STOP-$_.txt; Start-Sleep 10 }\"",
            "processId": "42",
        }}}),
    );
    (handler, root)
}

/// A local turn execution whose worker acknowledges the stop.
fn start_execution(handler: &RuntimeWorkRpcHandler) {
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);
    tokio::spawn(async move {
        let _ = cancel_rx.await;
        let _ = stopped_tx.send(());
    });
}

async fn cancel(handler: &RuntimeWorkRpcHandler) -> Value {
    handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response")
}

#[tokio::test]
async fn only_an_explicit_matching_stop_retires_a_waiting_manager_across_restart() {
    let (handler, root) = isolated_runtime_work_handler("manager-stop");
    let task = "codex-queue-15-manager-initial";
    let mut link =
        RuntimeTaskLink::new_pending(task.into(), "/tmp/project".into(), "Manager".into());
    link.running = false;
    link.status = "completed".into();
    link.runtime_handle = json!({
        "origin":{"dispatchRole":"manager","dispatchId":"old","executionId":15},
        "collaborationDispatchTaskId":"codex-queue-15",
        "cloudCollaborationRound":{"manager_runtime_task_id":task,"dispatch_id":"old","round_id":"r1"}
    });
    handler.upsert_local_task(link.clone());
    handler.cancel_task(json!({"taskId":task})).await.unwrap();
    assert!(handler
        .store
        .is_pending_collaboration_round(task, "old", "r1")
        .unwrap());

    let mut request = json!({"taskId":task, "executionId":15, "dispatchId":"old",
        "collaborationDispatchTaskId":"codex-queue-16"});
    assert!(handler.cancel_task(request.clone()).await.is_err());
    request["collaborationDispatchTaskId"] = json!("codex-queue-15");
    link.runtime_handle["origin"]["dispatchId"] = json!("current");
    link.runtime_handle["cloudCollaborationRound"]["dispatch_id"] = json!("current");
    link.runtime_handle["cloudCollaborationRound"]["round_id"] = json!("r2");
    handler.upsert_local_task(link);
    assert!(handler.cancel_task(request.clone()).await.is_err());
    assert!(handler
        .store
        .is_pending_collaboration_round(task, "current", "r2")
        .unwrap());

    request["dispatchId"] = json!("current");
    let result = handler.cancel_task(request.clone()).await.unwrap();
    assert_eq!(result["cleanupPending"], false);
    assert!(!handler
        .store
        .is_pending_collaboration_round(task, "current", "r2")
        .unwrap());
    drop(handler);
    let handler = super::isolated_runtime_work_handler_for_device(&root, "device-1");
    let reopened = handler.store.get_task(task).unwrap();
    assert_eq!(
        reopened.runtime_handle["collaborationDispatchStopped"],
        "current"
    );
    assert!(handler
        .store
        .pending_collaboration_rounds("", 1)
        .unwrap()
        .is_empty());
    let (cancel, mut cancelled) = oneshot::channel();
    let (done, stopped) = oneshot::channel();
    handler.start_local_task_execution(task.into(), cancel, stopped);
    let replay = handler
        .cancel_task_with_timeout(request, Duration::from_secs(1))
        .await
        .unwrap();
    assert_eq!(replay["cleanupPending"], false);
    assert!(matches!(
        cancelled.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    let _ = done.send(());
}

async fn clean_requests(handler: &RuntimeWorkRpcHandler, root: PathBuf) -> Vec<Value> {
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    let requests = fs::read_to_string(root.join("requests.jsonl")).unwrap_or_default();
    let cleans = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|request| request["method"] == CLEAN)
        .collect();
    let _ = fs::remove_dir_all(root);
    cleans
}

#[test]
fn only_an_in_progress_command_counts_as_running() {
    let (handler, root) = isolated_runtime_work_handler("cancel-terminal-running-detection");
    assert!(!handler.active_turn_has_running_command("task-1"));
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    let command = |status: &str| {
        json!({"method": "item/completed", "params": {"threadId": "thread-1", "turnId": "turn-1", "item": {
            "id": "command-1", "type": "commandExecution", "status": status, "command": "ls",
        }}})
    };
    handler.record_active_codex_transcript_item("task-1", "turn-1", &command("completed"));
    assert!(!handler.active_turn_has_running_command("task-1"));
    // A yielded command completes its item while the process keeps running.
    handler.record_active_codex_transcript_item("task-1", "turn-1", &command("inProgress"));
    assert!(handler.active_turn_has_running_command("task-1"));
    assert!(!handler.active_turn_has_running_command("task-2"));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn stopping_a_turn_with_a_running_command_cleans_its_background_terminals() {
    let (handler, root) = running_turn("cancel-terminal-clean", "inProgress").await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    let response = cancel(&handler).await;

    assert_eq!(response["accepted"], true);
    assert_eq!(response["cleanupPending"], false);
    let cleans = clean_requests(&handler, root).await;
    assert_eq!(cleans.len(), 1, "the stop must reach the running command");
    assert_eq!(cleans[0]["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn stopping_a_turn_without_a_running_command_keeps_other_terminals() {
    let (handler, root) = running_turn("cancel-terminal-none", "completed").await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    let response = cancel(&handler).await;

    assert_eq!(response["cleanupPending"], false);
    assert!(clean_requests(&handler, root).await.is_empty());
}

#[tokio::test]
async fn failed_terminal_cleanup_reports_the_stop_as_pending() {
    // No fixture: the fake app-server rejects the cleanup request.
    let (handler, root) = running_turn("cancel-terminal-clean-fails", "inProgress").await;

    let response = cancel(&handler).await;

    assert_eq!(response["accepted"], true);
    assert_eq!(
        response["cleanupPending"], true,
        "a command that may still run must not be reported as stopped"
    );
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

#[tokio::test]
async fn failed_terminal_cleanup_is_retried_by_the_next_stop() {
    let (mut handler, root) = running_turn("cancel-terminal-clean-retry", "inProgress").await;

    // The first cleanup fails: the obligation must outlive the settled turn.
    let first = cancel(&handler).await;
    assert_eq!(first["cleanupPending"], true);
    // The real worker clears the turn's active items when it settles.
    handler.clear_active_codex_transcript("task-1");
    assert!(!handler.active_turn_has_running_command("task-1"));
    // The obligation survives an executor restart that reloads task metadata.
    handler.store = RuntimeWorkStore::new(root.join("runtime-work/index.json"));
    assert_eq!(
        handler.local_task_link("task-1").unwrap().runtime_handle["pendingTerminalCleanupThreadId"],
        "thread-1"
    );

    // Stopping the next turn retries it even though that turn runs no command.
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    start_execution(&handler);
    let second = cancel(&handler).await;
    assert_eq!(second["cleanupPending"], false);
    assert!(handler.local_task_link("task-1").unwrap().runtime_handle
        ["pendingTerminalCleanupThreadId"]
        .is_null());

    // Once cleaned, a later stop without a running command leaves terminals alone.
    start_execution(&handler);
    let third = cancel(&handler).await;
    assert_eq!(third["cleanupPending"], false);
    assert_eq!(clean_requests(&handler, root).await.len(), 2);
}

#[tokio::test]
async fn handoff_retries_a_failed_stop_before_retiring_the_codex_thread() {
    for conflict in [None, Some(Conflict::Segment), Some(Conflict::Rename)] {
        retry_failed_stop(conflict).await;
    }
}

enum Conflict {
    Segment,
    Rename,
}

async fn retry_failed_stop(conflict: Option<Conflict>) {
    let (mut handler, root) = isolated_runtime_work_handler("cancel-terminal-handoff");
    let workspace = root.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    handler.store =
        RuntimeWorkStore::open_device(root.join("index.json"), &root.join("tasks.sqlite"), true);
    handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
    let mut link = RuntimeTaskLink::new_pending(
        "task-1".into(),
        workspace.display().to_string(),
        "Task".into(),
    );
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    install_native_history(
        &mut handler,
        &root,
        vec![json!({"id":"turn-1","status":"interrupted","items":[
            {"id":"input","type":"userMessage","content":[{"type":"text","text":"Start"}]}
        ]})],
        None,
    );
    start_terminal_fixture(&handler).await;
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    let execution = handler.start_local_task_execution("task-1".into(), cancel_tx, stopped_rx);
    let worker = handler.clone();
    let ended = tokio::spawn(async move {
        cancel_rx.await.unwrap();
        worker.persist_and_clear_active_codex_transcript("task-1", "cancelled", Some("turn-1"));
        assert!(worker.settle_cancelled_local_task_execution("task-1", execution));
        let _ = stopped_tx.send(());
    });
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");
    handler.record_active_codex_transcript_item("task-1", "turn-1", &late_command("inProgress"));

    let rpc = |method: &str, payload: Value| {
        handler.handle_app_runtime_rpc(
            json!({"method":method,"payload":payload}),
            LocalEndpointRole::Owner,
        )
    };
    let stopped = rpc("runtime.tasks.cancel", json!({"taskId":"task-1"}))
        .await
        .unwrap();
    ended.await.unwrap();
    assert_eq!(stopped["cleanupPending"], true);
    assert!(!handler.is_busy_local_task("task-1"));
    assert!(!handler.active_turn_has_running_command("task-1"));
    assert_eq!(
        handler
            .retained_terminal_cleanup_thread("task-1")
            .as_deref(),
        Some("thread-1")
    );
    let send = json!({
        "address":{"deviceId":"device-1","runtime":"codex","threadId":"thread-1"},
        "handoffTaskId":"task-1","handoffTarget":{"runtime":"claude_code"},
        "clientUserMessageId":"next","message":"Continue",
        "executionRequest":{"task_id":"task-1","subtask_id":"next","prompt":"Continue","new_session":true}
    });
    let rejected = rpc("runtime.tasks.send", send.clone()).await.unwrap_err();
    assert_eq!(rejected.code, "background_terminals_clean_failed");
    let source = handler.local_task_link("task-1").unwrap();
    assert_eq!(source.thread_id.as_deref(), Some("thread-1"));
    assert_eq!(source.handoff_count, 0);

    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    if let Some(conflict) = conflict {
        // A rejected switch must not carry an already fulfilled stop into a later turn.
        let mut stale = send.clone();
        let mut hold = None;
        match conflict {
            Conflict::Segment => stale["handoffTarget"]["expectedSegmentId"] = json!("old-segment"),
            Conflict::Rename => {
                hold = Some(
                    tempfile::Builder::new()
                        .prefix("thread_backgroundTerminals_clean.hold")
                        .rand_bytes(0)
                        .tempfile_in(&root)
                        .unwrap()
                        .into_temp_path(),
                );
            }
        }
        let rename = async {
            if let Some(hold) = hold {
                native_history_test_support::wait_for_nth_native_request(&root, CLEAN, 3).await;
                let renamed = handler
                    .commit_runtime_task_title(source.clone(), "Renamed".into(), None)
                    .unwrap();
                drop(hold);
                assert_ne!(renamed.snapshot_revision, source.snapshot_revision);
            }
        };
        let (result, ()) = tokio::join!(rpc("runtime.tasks.send", stale), rename);
        assert_eq!(result.unwrap_err().code, "segment_conflict");
        assert!(handler.retained_terminal_cleanup_thread("task-1").is_none());
        handler.persist_completed_codex_turn_from_notification("task-1", &json!({
        "method":"turn/completed", "params":{"threadId":"thread-1", "turn":{
            "id":"turn-2","status":"completed","items":[{"id":"service","type":"commandExecution","command":"pnpm dev","status":"inProgress","processId":"43"}]
        }}
    }));
        assert!(handler.background_terminal_count() > 0);
    }

    let receipt = rpc("runtime.tasks.send", send.clone()).await.unwrap();
    assert_eq!(receipt["runtime"], "claude_code");
    assert_eq!(receipt["status"], "queued");
    let replay = rpc("runtime.tasks.send", send).await.unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["segment"]["segmentId"], receipt["handoffSegmentId"]);
    let target = handler.local_task_link("task-1").unwrap();
    assert_eq!(target.handoff_count, 1);
    assert!(target.runtime_handle["pendingTerminalCleanupThreadId"].is_null());
    assert_eq!(
        handler
            .store
            .read_binding_task("task-1", |stored| {
                stored.runtime == "claude_code"
                    && stored.runtime_handle["pendingTerminalCleanupThreadId"].is_null()
            })
            .unwrap(),
        Some(true)
    );
    let requests = clean_requests(&handler, root).await;
    assert_eq!(requests.len(), 3);
    assert!(requests
        .iter()
        .all(|request| request["params"]["threadId"] == "thread-1"));
}

#[tokio::test]
async fn cancelling_a_queued_message_keeps_the_running_turns_commands() {
    let (handler, root) = running_turn("cancel-terminal-queued-message", "inProgress").await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    // The message is not the running turn's: the running turn must go on.
    handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project", "clientUserMessageId": "queued-2"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response");

    assert!(handler.is_active_local_task("task-1"));
    assert!(handler.active_turn_has_running_command("task-1"));
    assert!(clean_requests(&handler, root).await.is_empty());
}

#[tokio::test]
async fn cancelling_the_running_message_cleans_its_background_terminals() {
    let (handler, root) = running_turn("cancel-terminal-running-message", "inProgress").await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("client_user_message_id".into(), json!("message-1"));
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut("task-1")
        .unwrap()
        .request = Some(request);

    let response = handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project", "clientUserMessageId": "message-1"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response");

    assert!(!handler.is_active_local_task("task-1"));
    assert_eq!(response["cleanupPending"], false);
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

fn late_command(status: &str) -> CodexNotification {
    let method = if status == "inProgress" {
        "item/started"
    } else {
        "item/completed"
    };
    json!({"method": method, "params": {"threadId": "thread-1", "turnId": "turn-1", "item": {
        "id": "late-command", "type": "commandExecution", "status": status, "command": "loop",
    }}})
    .into()
}

/// A turn that runs no command when the stop is requested. Its worker then
/// observes one with each of `statuses`, and settles the way the real one does:
/// it clears the turn's active items before it acknowledges the stop.
async fn turn_with_late_command(
    label: &str,
    statuses: &'static [&'static str],
) -> (RuntimeWorkRpcHandler, PathBuf) {
    let (handler, root) = running_turn(label, "completed").await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("client_user_message_id".into(), json!("message-1"));
    let execution_id =
        handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut("task-1")
        .unwrap()
        .request = Some(request.clone());
    let worker = handler.clone();
    tokio::spawn(async move {
        let _ = cancel_rx.await;
        for status in statuses {
            let turn = ActiveCodexTurn {
                execution_id,
                thread_id: "thread-1".into(),
                turn_id: "turn-1".into(),
            };
            worker
                .observe_execution_codex_notification(
                    "task-1",
                    execution_id,
                    &request,
                    Some(turn),
                    late_command(status),
                )
                .await;
        }
        worker.persist_and_clear_active_codex_transcript("task-1", "cancelled", Some("turn-1"));
        let _ = stopped_tx.send(());
    });
    (handler, root)
}

#[tokio::test]
async fn a_command_that_starts_while_the_turn_is_stopping_is_cleaned() {
    let (handler, root) = turn_with_late_command("cancel-terminal-late", &["inProgress"]).await;
    assert!(!handler.active_turn_has_running_command("task-1"));

    let response = cancel(&handler).await;

    assert_eq!(response["cleanupPending"], false);
    let cleans = clean_requests(&handler, root).await;
    assert_eq!(cleans.len(), 1, "the stop must reach the late command");
    assert_eq!(cleans[0]["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn a_command_that_starts_while_its_message_is_stopping_is_cleaned() {
    let (handler, root) =
        turn_with_late_command("cancel-terminal-late-message", &["inProgress"]).await;

    let response = handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project", "clientUserMessageId": "message-1"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response");

    assert_eq!(response["cleanupPending"], false);
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

#[tokio::test]
async fn a_command_that_ends_while_the_turn_is_stopping_keeps_other_terminals() {
    let (handler, root) =
        turn_with_late_command("cancel-terminal-late-ended", &["inProgress", "completed"]).await;

    let response = cancel(&handler).await;

    assert_eq!(response["cleanupPending"], false);
    assert!(clean_requests(&handler, root).await.is_empty());
}

#[test]
fn a_continuation_turn_forgets_the_previous_turns_commands() {
    let commands = RunningCommands::default();
    commands.record(&late_command("inProgress"));
    assert!(commands.any());
    // Another event of the same turn keeps them.
    commands.record(&json!({"method": "turn/started", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "turn": {"id": "turn-1"},
    }}));
    assert!(commands.any());
    commands.record(&json!({"method": "turn/started", "params": {
        "threadId": "thread-1", "turn": {"id": "turn-2"},
    }}));
    assert!(!commands.any());
}

#[tokio::test]
async fn a_late_command_of_a_turn_without_a_local_execution_is_cleaned() {
    let (mut handler, root) = isolated_runtime_work_handler("cancel-terminal-late-native");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    install_native_history(&mut handler, &root, vec![], None);
    start_terminal_fixture(&handler).await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    handler.begin_active_codex_transcript("task-1", "thread-1", "turn-1");

    let stopping = handler.stopping_turn_terminals("task-1");
    handler.record_active_codex_transcript_item("task-1", "turn-1", &late_command("inProgress"));
    handler.persist_and_clear_active_codex_transcript("task-1", "cancelled", Some("turn-1"));

    assert!(
        handler
            .finish_stopping_turn_terminals(
                "task-1",
                &stopping,
                tokio::time::Instant::now() + Duration::from_secs(5)
            )
            .await
    );
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

#[tokio::test]
async fn retrying_a_retained_cleanup_does_not_hold_the_queue_of_other_tasks() {
    let (mut handler, root) = isolated_runtime_work_handler("cancel-terminal-queue-lock");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    link.runtime_handle = json!({"pendingTerminalCleanupThreadId": "thread-1"});
    handler.upsert_local_task(link);
    install_native_history(&mut handler, &root, vec![], None);
    start_terminal_fixture(&handler).await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    // Keep the cleanup waiting, as a slow Codex would.
    let gate = handler.terminal_cleanup_gate("thread-1");
    let held = gate.lock().await;

    let stopping = handler.clone();
    let cancel = tokio::spawn(async move {
        stopping
            .cancel_task_with_timeout(
                json!({"taskId": "task-1", "workspacePath": "/tmp/project", "clientUserMessageId": "gone"}),
                Duration::from_secs(10),
            )
            .await
    });
    // The cancelled message is recorded right before the queue lock is taken.
    while !handler
        .cancelled_pending_sends
        .lock()
        .unwrap()
        .contains_key("task-1")
    {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;

    let queue =
        tokio::time::timeout(Duration::from_secs(2), handler.turn_queue_operation.lock()).await;
    assert!(
        queue.is_ok(),
        "another task's queue must not wait for Codex"
    );
    assert!(!cancel.is_finished(), "the cleanup is still waiting");
    drop(queue);
    drop(held);

    let response = cancel.await.unwrap().unwrap();
    assert_eq!(response["cleanupPending"], false);
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

#[tokio::test]
async fn waiting_behind_another_cleanup_counts_against_the_stop_timeout() {
    // No RPC should pass the held gate. Start the fixture only after resuming time:
    // its blocking stdout read on Windows prevents Tokio's paused clock from advancing.
    let (handler, root) = prepare_turn("cancel-terminal-gate-timeout", "inProgress");
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
    // Another cleanup of the same thread is still waiting for Codex.
    let gate = handler.terminal_cleanup_gate("thread-1");
    let held = gate.lock().await;

    tokio::time::pause();
    let budget_start = tokio::time::Instant::now();
    let started = std::time::Instant::now();
    let response = handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project"}),
            Duration::from_millis(500),
        )
        .await
        .expect("cancel should return a successful IPC response");

    // The worker acknowledges on the next poll. Cleanup only gets the remaining budget.
    assert!(
        (Duration::from_millis(500)..=Duration::from_millis(501)).contains(&budget_start.elapsed())
    );
    tokio::time::resume();
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(response["cleanupPending"], true);
    assert_eq!(
        handler.local_task_link("task-1").unwrap().runtime_handle["pendingTerminalCleanupThreadId"],
        "thread-1"
    );
    drop(held);
    assert!(clean_requests(&handler, root).await.is_empty());
}

#[tokio::test]
async fn cancelling_an_unmatched_message_retries_a_retained_cleanup_only_when_idle() {
    let (mut handler, root) = isolated_runtime_work_handler("cancel-terminal-unmatched-message");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    link.runtime_handle = json!({"pendingTerminalCleanupThreadId": "thread-1"});
    handler.upsert_local_task(link);
    install_native_history(&mut handler, &root, vec![], None);
    start_terminal_fixture(&handler).await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    let response = handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project", "clientUserMessageId": "gone"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response");

    assert_eq!(response["cleanupPending"], false);
    assert!(handler.local_task_link("task-1").unwrap().runtime_handle
        ["pendingTerminalCleanupThreadId"]
        .is_null());
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

#[tokio::test]
async fn explicit_terminal_cleanup_settles_a_failed_stop_cleanup() {
    let (handler, root) = isolated_runtime_work_handler("cancel-terminal-explicit-clean");
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    // Explicit cleanup only addresses native Codex (UUID) threads.
    let thread_id = "019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d";
    link.thread_id = Some(thread_id.into());
    link.runtime_handle = json!({"pendingTerminalCleanupThreadId": thread_id});
    handler.upsert_local_task(link);
    let mut handler = handler;
    install_native_history(&mut handler, &root, vec![], None);
    start_terminal_fixture(&handler).await;
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    handler
        .clean_background_terminals(json!({"taskId": "task-1", "workspacePath": "/tmp/project"}))
        .await
        .expect("explicit cleanup should succeed");

    assert!(handler.local_task_link("task-1").unwrap().runtime_handle
        ["pendingTerminalCleanupThreadId"]
        .is_null());
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}

/// Mock of the reported Windows scenario: a real PowerShell loop writes ten
/// numbered files (scaled from 10 s to 1 s apart) as a Codex background
/// terminal, and the fake app-server kills it only on an explicit cleanup.
#[cfg(windows)]
mod powershell_loop {
    use super::*;
    use std::process::{Child, Command, Stdio};

    const FILES: usize = 10;
    const INTERVAL_MS: u64 = 1000;
    const OBSERVE: Duration = Duration::from_secs(4);

    struct Loop {
        child: Child,
        dir: PathBuf,
    }

    impl Loop {
        fn start(root: &Path) -> Self {
            let dir = root.join("model-test");
            fs::create_dir_all(&dir).unwrap();
            let script = format!(
                "1..{FILES} | ForEach-Object {{ \
                   $p = Join-Path '{}' ('STOP-R1-{{0:D2}}.txt' -f $_); \
                   if (Test-Path $p) {{ throw 'refusing to overwrite' }}; \
                   [IO.File]::WriteAllText($p, (Get-Date -Format o)); Write-Output $p; \
                   if ($_ -lt {FILES}) {{ Start-Sleep -Milliseconds {INTERVAL_MS} }} }}; \
                 Write-Output 'Created and verified {FILES}'",
                // A single-quoted PowerShell literal escapes `'` by doubling it.
                dir.display().to_string().replace('\'', "''")
            );
            let child = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("powershell.exe should start");
            // `thread/backgroundTerminals/clean` stops this process, like Codex does.
            fs::write(
                root.join("thread_backgroundTerminals_clean.kill-pid"),
                child.id().to_string(),
            )
            .unwrap();
            Self { child, dir }
        }

        fn files(&self) -> BTreeMap<String, String> {
            fs::read_dir(&self.dir)
                .unwrap()
                .map(|entry| {
                    let path = entry.unwrap().path();
                    let name = path.file_name().unwrap().to_string_lossy().into_owned();
                    (name, fs::read_to_string(&path).unwrap_or_default())
                })
                .collect()
        }

        async fn wait_for(&self, count: usize, limit: Duration) {
            let deadline = std::time::Instant::now() + limit;
            while self.files().len() < count {
                assert!(
                    std::time::Instant::now() < deadline,
                    "loop wrote only {} of {count} files",
                    self.files().len()
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }

    impl Drop for Loop {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    /// Teaches the fake app-server to kill the recorded process on cleanup.
    fn install_kill_on_clean(root: &Path) {
        let script = root.join("native-history.ps1");
        let source = fs::read_to_string(&script).unwrap();
        let hook = "$method = $request.method.Replace('/', '_')";
        assert!(source.contains(hook));
        let source = source.replace(
            hook,
            &format!(
                "{hook}\n  $killFile = Join-Path $PSScriptRoot ($method + '.kill-pid')\n  \
                 if (Test-Path $killFile) {{ Stop-Process -Id ([int][IO.File]::ReadAllText($killFile)) -Force -ErrorAction SilentlyContinue; Remove-Item $killFile }}"
            ),
        );
        fs::write(script, source).unwrap();
    }

    /// Stops after `stop_after` files; returns (files at stop, files after observing).
    async fn stop_after(
        label: &str,
        stop_after: usize,
        command_status: &str,
    ) -> (BTreeMap<String, String>, BTreeMap<String, String>, Value) {
        let (handler, root) = prepare_turn(label, command_status);
        install_kill_on_clean(&root);
        start_terminal_fixture(&handler).await;
        fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
        let shell = Loop::start(&root);
        shell.wait_for(stop_after, Duration::from_secs(30)).await;

        let response = cancel(&handler).await;
        let at_stop = shell.files();
        tokio::time::sleep(OBSERVE).await;
        let after = shell.files();
        drop(shell);
        clean_requests(&handler, root).await;
        (at_stop, after, response)
    }

    #[tokio::test]
    async fn stop_after_second_file_writes_nothing_more() {
        let (at_stop, after, response) = stop_after("ps-loop-stop-2", 2, "inProgress").await;
        assert_eq!(response["cleanupPending"], false);
        assert!(at_stop.len() >= 2 && at_stop.len() < FILES);
        assert_eq!(
            after, at_stop,
            "no new file and no changed content after stop"
        );
    }

    #[tokio::test]
    async fn stop_after_third_file_writes_nothing_more() {
        let (at_stop, after, response) = stop_after("ps-loop-stop-3", 3, "inProgress").await;
        assert_eq!(response["cleanupPending"], false);
        assert!(at_stop.len() >= 3 && at_stop.len() < FILES);
        assert_eq!(
            after, at_stop,
            "no new file and no changed content after stop"
        );
    }

    /// Without the cleanup (the behaviour before this fix) the loop keeps writing.
    #[tokio::test]
    async fn stop_without_terminal_cleanup_reproduces_the_reported_bug() {
        let (at_stop, after, _) = stop_after("ps-loop-stop-no-clean", 2, "completed").await;
        assert!(
            after.len() > at_stop.len(),
            "an uncleaned background terminal keeps writing after the stop"
        );
    }

    #[tokio::test]
    async fn uninterrupted_loop_writes_all_ten_files() {
        let (_handler, root) = isolated_runtime_work_handler("ps-loop-control");
        fs::create_dir_all(&root).unwrap();
        let shell = Loop::start(&root);
        shell
            .wait_for(
                FILES,
                Duration::from_millis(INTERVAL_MS * FILES as u64 + 20_000),
            )
            .await;
        let files = shell.files();
        assert_eq!(files.len(), FILES);
        assert!(files.values().all(|content| !content.is_empty()));
        drop(shell);
        let _ = fs::remove_dir_all(root);
    }
}
