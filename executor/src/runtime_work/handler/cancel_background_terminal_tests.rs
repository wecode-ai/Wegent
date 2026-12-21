// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! A stop must end the commands its turn started: Codex keeps a command that
//! outlives its yield window alive across `turn/interrupt`.
use super::*;
use crate::runtime_work::handler::tests::{install_native_history, isolated_runtime_work_handler};

const CLEAN: &str = "thread/backgroundTerminals/clean";

/// A running local Codex turn whose worker acknowledges the stop.
fn running_turn(label: &str, command_status: &str) -> (RuntimeWorkRpcHandler, PathBuf) {
    let (mut handler, root) = isolated_runtime_work_handler(label);
    let mut link =
        RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread-1".into());
    handler.upsert_local_task(link);
    install_native_history(&mut handler, &root, vec![], None);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);
    tokio::spawn(async move {
        let _ = cancel_rx.await;
        let _ = stopped_tx.send(());
    });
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

async fn cancel(handler: &RuntimeWorkRpcHandler) -> Value {
    handler
        .cancel_task_with_timeout(
            json!({"taskId": "task-1", "workspacePath": "/tmp/project"}),
            Duration::from_secs(5),
        )
        .await
        .expect("cancel should return a successful IPC response")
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
    let (handler, root) = running_turn("cancel-terminal-clean", "inProgress");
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
    let (handler, root) = running_turn("cancel-terminal-none", "completed");
    fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();

    let response = cancel(&handler).await;

    assert_eq!(response["cleanupPending"], false);
    assert!(clean_requests(&handler, root).await.is_empty());
}

#[tokio::test]
async fn failed_terminal_cleanup_reports_the_stop_as_pending() {
    // No fixture: the fake app-server rejects the cleanup request.
    let (handler, root) = running_turn("cancel-terminal-clean-fails", "inProgress");

    let response = cancel(&handler).await;

    assert_eq!(response["accepted"], true);
    assert_eq!(
        response["cleanupPending"], true,
        "a command that may still run must not be reported as stopped"
    );
    assert_eq!(clean_requests(&handler, root).await.len(), 1);
}
