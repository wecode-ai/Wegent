// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use flate2::read::GzDecoder;
use rusqlite::Connection;
use serde_json::{json, Value};
use tokio::sync::{Mutex, MutexGuard};
use wegent_executor::{
    local::app_ipc::{AppIpcServer, RuntimeWorkHandler},
    runtime_work::RuntimeWorkRpcHandler,
};

async fn env_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let guard = LOCK.get_or_init(|| Mutex::new(())).lock().await;
    std::env::set_var("WEGENT_DISABLE_CODEX_APP_NOTIFY", "1");
    guard
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        if let Some(previous) = &self.previous {
            std::env::set_var(self.key, previous);
        } else {
            std::env::remove_var(self.key);
        }
    }
}

fn set_temp_codex_home(prefix: &str) -> EnvGuard {
    EnvGuard::set(
        "CODEX_HOME",
        &temp_path(prefix, "dir").display().to_string(),
    )
}

fn set_temp_codex_sqlite_home(prefix: &str) -> (EnvGuard, PathBuf) {
    let sqlite_home = temp_path(prefix, "dir");
    let guard = EnvGuard::set("CODEX_SQLITE_HOME", &sqlite_home.display().to_string());
    (guard, sqlite_home)
}

#[tokio::test]
async fn app_runtime_rejects_unsupported_task_create_schema_version() {
    let handler = RuntimeWorkRpcHandler::new("device-1", "codex".to_owned());

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "schemaVersion": 3,
                "runtime": "codex",
                "message": "unsupported contract"
            }
        }))
        .await
        .expect_err("unknown runtime task create schemas must be rejected");

    assert_eq!(error.code, "unsupported_schema_version");
    assert!(error.message.contains("schemaVersion 3"));
}

#[tokio::test]
async fn app_runtime_lists_codex_threads_through_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-list-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-list-codex-home");
    let log_path = temp_path("wegent-app-runtime-list-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let server = AppIpcServer::new()
        .with_device_id("device-1")
        .with_local_runtime_work_handler(fake_codex.display().to_string());

    let response = server
        .handle_line(
            &json!({
                "type": "request",
                "id": "req-list",
                "method": "runtime.tasks.list",
                "params": {}
            })
            .to_string(),
        )
        .await
        .expect("app IPC should return a response");

    assert_eq!(response["ok"], true);
    let result = &response["result"];
    assert_eq!(result["success"], true);
    assert_eq!(result["workspaces"][0]["workspacePath"], "/tmp/project");
    assert_eq!(result["workspaces"][0]["workspaceKind"], "workspace");
    assert_eq!(result["workspaces"][0]["tasks"][0]["taskId"], "thread-1");
    assert_eq!(result["workspaces"][0]["tasks"][0]["runtime"], "codex");
    assert_eq!(result["workspaces"][0]["tasks"][0]["title"], "Fix CI");
    assert_eq!(
        result["workspaces"][0]["tasks"][0]["runtimeHandle"]["threadId"],
        "thread-1"
    );

    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| call["method"] == "thread/list"));
}

#[tokio::test]
async fn app_runtime_preserves_codex_thread_list_recency_order() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-list-order-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-list-order-codex-home");
    let log_path = temp_path("wegent-app-runtime-list-order-log", "jsonl");
    let fake_codex = write_fake_codex_recency_order(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {}
        }))
        .await
        .expect("runtime task list should succeed");

    let task_ids = listed["workspaces"][0]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|task| task["taskId"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        task_ids,
        vec!["thread-recency-first", "thread-updated-first"]
    );
    assert_eq!(listed["workspaces"][0]["updatedAt"], 1780000060000_i64);
}

#[tokio::test]
async fn app_runtime_reads_codex_thread_transcript_through_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-transcript-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-transcript-codex-home");
    let fake_codex = write_fake_codex(&temp_path("wegent-app-runtime-transcript-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-1"},
                "limit": 50
            }
        }))
        .await
        .expect("runtime transcript should succeed");

    assert_eq!(response["success"], true);
    assert_eq!(response["taskId"], "thread-1");
    assert_eq!(response["workspacePath"], "/tmp/project");
    assert_eq!(response["runtime"], "codex");
    assert_eq!(response["messages"][0]["role"], "user");
    assert_eq!(response["messages"][0]["content"], "please fix ci");
    assert_eq!(
        response["messages"][0]["attachments"][0]["filename"],
        "screenshot.png"
    );
    assert_eq!(
        response["messages"][0]["attachments"][0]["local_preview_url"],
        "/tmp/codex-clipboard/screenshot.png"
    );
    assert_eq!(
        response["messages"][0]["attachments"][0]["mime_type"],
        "image/png"
    );
    assert_eq!(response["messages"][1]["role"], "assistant");
    assert_eq!(response["messages"][1]["content"], "done");
    assert_eq!(response["messages"][1]["blocks"][0]["type"], "thinking");
    assert_eq!(
        response["messages"][1]["blocks"][0]["content"],
        "inspect failure"
    );
    assert_eq!(response["messages"][1]["blocks"][1]["type"], "tool");
    assert_eq!(response["messages"][1]["blocks"][1]["tool_name"], "bash");
    assert_eq!(
        response["messages"][1]["blocks"][1]["tool_input"]["command"],
        "cargo test"
    );
    assert_eq!(
        response["messages"][1]["blocks"][1]["tool_output"],
        "test result: ok\n"
    );
    assert_eq!(response["hasMoreBefore"], false);
    assert_eq!(response["beforeCursor"], Value::Null);
}

#[tokio::test]
async fn app_runtime_restores_filtered_legacy_initial_user_message() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-legacy-preview-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-legacy-preview-codex-home");
    let fake_codex = write_fake_legacy_codex(
        &temp_path("wegent-app-runtime-legacy-preview-log", "jsonl"),
        false,
    );
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-legacy",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-legacy"},
                "limit": 50
            }
        }))
        .await
        .expect("legacy runtime transcript should succeed");

    assert_eq!(response["success"], true);
    assert_eq!(response["messages"].as_array().unwrap().len(), 2);
    assert_eq!(response["messages"][0]["role"], "user");
    assert_eq!(
        response["messages"][0]["content"],
        "Legacy initial task request"
    );
    assert_eq!(response["messages"][1]["role"], "assistant");
    assert_eq!(response["messages"][1]["content"], "Legacy answer");
}

#[tokio::test]
async fn app_runtime_does_not_duplicate_legacy_multimodal_user_message() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-legacy-user-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-legacy-user-codex-home");
    let fake_codex = write_fake_legacy_codex(
        &temp_path("wegent-app-runtime-legacy-user-log", "jsonl"),
        true,
    );
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-legacy",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-legacy"},
                "limit": 50
            }
        }))
        .await
        .expect("legacy multimodal runtime transcript should succeed");

    let messages = response["messages"].as_array().unwrap();
    let user_messages = messages
        .iter()
        .filter(|message| message["role"] == "user")
        .collect::<Vec<_>>();
    assert_eq!(user_messages.len(), 1);
    assert_eq!(user_messages[0]["content"], "Legacy initial task request");
    assert_eq!(
        user_messages[0]["attachments"][0]["local_preview_url"],
        "/tmp/legacy-image.png"
    );
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[1]["content"], "Legacy answer");
}

#[tokio::test]
async fn app_runtime_pages_codex_thread_transcript_from_provider() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-transcript-page-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-transcript-page-codex-home");
    let log_path = temp_path("wegent-app-runtime-transcript-page-log", "jsonl");
    let fake_codex = write_fake_paginated_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let read = |extra: Value| {
        let mut payload = json!({"taskId":"thread-1","workspacePath":"/tmp/project","runtimeHandle":{"threadId":"thread-1"},"limit":1});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        json!({"method":"runtime.tasks.transcript","payload":payload})
    };
    let latest = handler.handle_runtime_rpc(read(json!({}))).await.unwrap();
    assert_eq!(latest["messages"][0]["content"], "new prompt");
    assert_eq!(latest["hasMoreBefore"], true);
    let cursor = latest["beforeCursor"].as_str().unwrap();
    assert!(cursor.starts_with("wework-codex-timeline:"));
    let older = handler
        .handle_runtime_rpc(read(json!({"beforeCursor":cursor})))
        .await
        .unwrap();
    assert_eq!(older["messages"][0]["content"], "old prompt");
    assert_eq!(older["messages"][1]["content"], "old answer");
    assert_eq!(older["hasMoreBefore"], false);
    let navigation = handler
        .handle_runtime_rpc(read(json!({"navigationOnly":true})))
        .await
        .unwrap();
    let cached_navigation = handler
        .handle_runtime_rpc(read(json!({"navigationOnly":true})))
        .await
        .unwrap();
    assert_eq!(navigation["messages"], json!([]));
    assert_eq!(navigation["turns"], json!([]));
    assert_eq!(navigation["turnNavigation"].as_array().unwrap().len(), 2);
    assert_eq!(
        navigation["turnNavigation"],
        cached_navigation["turnNavigation"]
    );
    let target = navigation["turnNavigation"][0]["cursor"].as_str().unwrap();
    assert!(target.starts_with("wework-codex-turn:"));
    let targeted = handler
        .handle_runtime_rpc(read(json!({"beforeCursor":target})))
        .await
        .unwrap();
    assert_eq!(targeted["messages"][0]["content"], "old prompt");
    let calls = read_json_lines(&log_path);
    assert!(!calls
        .iter()
        .any(|call| call["method"] == "thread/items/list"));
    assert!(calls
        .iter()
        .any(|call| call["method"] == "thread/timeline/list"
            && call["params"]["cursor"] == "opaque-older"));
}

#[tokio::test]
async fn app_runtime_pages_codex_turn_items_before_older_turns() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-item-page-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-item-page-codex-home");
    let log_path = temp_path("wegent-app-runtime-item-page-log", "jsonl");
    let fake_codex = write_fake_incremental_items_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let latest = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-1"},
                "limit": 1
            }
        }))
        .await
        .expect("latest transcript page should succeed");
    let item_cursor = latest["beforeCursor"]
        .as_str()
        .expect("partial turn should return an item cursor");
    assert!(item_cursor.starts_with("wework-codex-timeline:"));
    assert_eq!(latest["messages"][0]["content"], "new answer");
    assert_eq!(
        latest["turns"][0]["items"]
            .as_array()
            .expect("latest turn items")
            .len(),
        100
    );

    let older_items = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-1"},
                "limit": 1,
                "beforeCursor": item_cursor
            }
        }))
        .await
        .expect("older item page should succeed");

    assert_eq!(older_items["beforeCursor"], Value::Null);
    assert_eq!(older_items["turns"][0]["items"][0]["position"], 0);
    assert_eq!(older_items["turns"][0]["items"][0]["type"], "user_message");
    assert_eq!(older_items["turns"][0]["items"][1]["type"], "block");
    assert_eq!(
        older_items["turns"][0]["items"][1]["block"]["tool_input"]["command"],
        "older-tool"
    );

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/timeline/list")
            .count(),
        2
    );
    assert!(calls
        .iter()
        .any(|call| call["method"] == "thread/timeline/list"
            && call["params"]["cursor"] == "opaque-older"));
    assert!(!calls
        .iter()
        .any(|call| call["method"] == "thread/items/list"));
}

#[tokio::test]
async fn app_runtime_loads_full_codex_transcript_across_opaque_pages() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-full-transcript-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-full-transcript-codex-home");
    let log_path = temp_path("wegent-app-runtime-full-transcript-log", "jsonl");
    let fake_codex = write_fake_paginated_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "thread-1"},
                "limit": 1,
                "includeFullContent": true
            }
        }))
        .await
        .expect("full transcript should succeed");

    let messages = transcript["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["content"], "old prompt");
    assert_eq!(messages[1]["content"], "old answer");
    assert_eq!(messages[2]["content"], "new prompt");
    assert_eq!(messages[3]["content"], "new answer");
    assert_eq!(transcript["fullContent"], true);
    assert_eq!(transcript["hasMoreBefore"], false);
    assert_eq!(transcript["beforeCursor"], Value::Null);
    assert_eq!(transcript["hasMoreAfter"], false);
    assert_eq!(transcript["afterCursor"], Value::Null);

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/timeline/list")
            .count(),
        2
    );
    assert!(!calls
        .iter()
        .any(|call| call["method"] == "thread/items/list"));
}

#[tokio::test]
async fn app_runtime_persists_local_task_thread_mapping() {
    let _lock = env_lock().await;
    let executor_home = temp_path("wegent-app-runtime-store-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let codex_home = temp_path("wegent-app-runtime-store-codex-home", "dir");
    let _codex_home = EnvGuard::set("CODEX_HOME", &codex_home.display().to_string());
    fs::create_dir_all(&codex_home).unwrap();
    let legacy_path = codex_home.join(".codex-global-state.json");
    fs::write(
        &legacy_path,
        serde_json::to_vec_pretty(&json!({
            "electron-saved-workspace-roots": ["/tmp/project"],
            "project-order": ["/tmp/project"],
            "thread-workspace-root-hints": {},
            "projectless-thread-ids": ["thread-1"]
        }))
        .unwrap(),
    )
    .unwrap();
    let legacy_state = fs::read(&legacy_path).unwrap();
    let (_sqlite_home_guard, sqlite_home) =
        set_temp_codex_sqlite_home("wegent-app-runtime-store-sqlite");
    write_default_codex_state_db_thread(&sqlite_home, false);
    let fake_codex = write_fake_codex(&temp_path("wegent-app-runtime-store-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-1",
                "workspacePath": "/tmp/project",
                "title": "Persist me",
                "executionRequest": {
                    "prompt": "please persist",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5",
                        "api_format": "responses",
                        "protocol": "openai-responses"
                    },
                    "project_workspace_path": "/tmp/project"
                }
            }
        }))
        .await
        .expect("create should be accepted");

    assert_eq!(created["accepted"], true);
    assert_eq!(created["taskId"], "local-task-1");

    wait_for_persisted_mapping(&handler).await;

    let restored_handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());
    let restored = wait_for_persisted_mapping(&restored_handler).await;

    assert_eq!(
        restored["workspaces"][0]["tasks"][0]["taskId"],
        "local-task-1"
    );
    assert_eq!(
        restored["workspaces"][0]["tasks"][0]["runtimeHandle"]["threadId"],
        "thread-1"
    );
    let project_state: Value = serde_json::from_str(
        &fs::read_to_string(executor_home.join("runtime-work/project-state.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        project_state["thread-workspace-root-hints"]["thread-1"],
        "/tmp/project"
    );
    assert_eq!(project_state["projectless-thread-ids"], json!([]));
    assert_eq!(fs::read(&legacy_path).unwrap(), legacy_state);
}

#[tokio::test]
async fn app_runtime_create_standalone_chat_generates_default_workspace() {
    let _lock = env_lock().await;
    let home = temp_path("wegent-app-runtime-chat-home", "dir");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _executor_home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-chat-store-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-chat-codex-home");
    let fake_codex = write_fake_codex(&temp_path("wegent-app-runtime-chat-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "standalone-chat-1",
                "title": "Standalone chat",
                "executionRequest": {
                    "task_id": 1904,
                    "subtask_id": 1905,
                    "prompt": "ordinary device task",
                    "bot": [{"shell_type": "Codex"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5",
                        "api_format": "responses",
                        "protocol": "openai-responses"
                    },
                    "project_id": 0,
                    "standalone_chat_workspace": true
                }
            }
        }))
        .await
        .expect("standalone chat create should be accepted");

    assert_eq!(created["accepted"], true);
    assert_eq!(created["taskId"], "standalone-chat-1");
    let workspace_path = created["workspacePath"].as_str().unwrap();
    assert!(workspace_path.contains("/Documents/Codex/"));
    assert!(workspace_path.ends_with("/standalone-chat-1"));
}

#[tokio::test]
async fn app_runtime_archives_and_unarchives_codex_threads_through_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-archive-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-archive-codex-home");
    let (_sqlite_home_guard, sqlite_home) =
        set_temp_codex_sqlite_home("wegent-app-runtime-archive-sqlite");
    write_default_codex_state_db_thread(&sqlite_home, false);
    let log_path = temp_path("wegent-app-runtime-archive-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let archived = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should succeed");

    assert_eq!(archived["success"], true);
    assert_eq!(archived["accepted"], true);
    assert_eq!(archived["taskId"], "thread-1");
    assert_eq!(archived["workspacePath"], "/tmp/project");
    let changed = std::iter::from_fn(|| event_rx.try_recv().ok())
        .find(|event| event["event"] == "runtime.work.changed")
        .expect("successful archival must invalidate every subscribed task source");
    assert_eq!(changed["payload"]["deviceId"], "device-1");
    assert_eq!(changed["payload"]["taskId"], "thread-1");

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.archived_conversations.list",
            "payload": {}
        }))
        .await
        .expect("archived list should succeed");

    assert_eq!(listed["total"], 1);
    assert_eq!(listed["items"][0]["taskId"], "thread-1");
    assert_eq!(listed["items"][0]["workspacePath"], "/tmp/project");
    assert_eq!(listed["items"][0]["source"], "local");

    let unarchived = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.archived_conversations.unarchive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("unarchive should succeed");

    assert_eq!(unarchived["success"], true);
    assert_eq!(unarchived["accepted"], true);
    assert_eq!(unarchived["taskId"], "thread-1");

    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| call["method"] == "thread/archive"));
    assert!(calls
        .iter()
        .any(|call| call["method"] == "thread/unsubscribe"));
    assert!(calls
        .iter()
        .any(|call| call["method"] == "thread/unarchive"));
    assert!(calls
        .iter()
        .any(|call| { call["method"] == "thread/list" && call["params"]["archived"] == true }));
}

#[tokio::test]
async fn app_runtime_archive_cleans_codex_threads_with_missing_rollout() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-missing-rollout-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-missing-rollout-codex-home");
    let log_path = temp_path("wegent-app-runtime-missing-rollout-log", "jsonl");
    let fake_codex = write_fake_codex_missing_rollout_on_archive(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let archived = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive cleanup should succeed");

    assert_eq!(archived["success"], true);
    assert_eq!(archived["accepted"], true);
    assert_eq!(archived["cleaned"], true);
    assert_eq!(archived["cleanupReason"], "missing_rollout");

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {}
        }))
        .await
        .expect("runtime task list should succeed");
    let active_task_ids = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|workspace| workspace["tasks"].as_array().unwrap().iter())
        .map(|task| task["taskId"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(!active_task_ids.contains(&"thread-1"));

    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| call["method"] == "thread/archive"));
    assert!(calls.iter().any(|call| call["method"] == "thread/delete"));
}

#[tokio::test]
async fn app_runtime_archive_rejects_when_codex_active_turn_interrupt_fails_without_local_running_flag(
) {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = set_temp_codex_home("wegent-app-runtime-archive-interrupt-fail");
    let log_path = root.path().join("calls.jsonl");
    let fail_interrupt_marker = root.path().join("fail-interrupt");
    let fail_read_marker = root.path().join("fail-interrupt.read-fail");
    fs::write(&fail_interrupt_marker, "1").unwrap();
    fs::write(&fail_read_marker, "1").unwrap();
    let fake_codex = write_fake_codex_active_interrupt_failure(&log_path, &fail_interrupt_marker);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    // Materialize the thread in local store with running=false so archiving exercises
    // the Codex provider-active stop check without any local running flag.
    let renamed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rename",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "title": "Active thread"
            }
        }))
        .await
        .expect("rename should materialize the local task");
    assert_eq!(renamed["accepted"], true);

    // A provider read error (other than missing_rollout) must refuse archival
    // even when the local task has running=false.
    let read_rejected = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should return a structured timeout refusal on Codex read failure");
    assert_eq!(read_rejected["success"], false);
    assert_eq!(read_rejected["accepted"], false);
    assert_eq!(read_rejected["code"], "runtime_task_stop_timeout");
    assert!(!read_json_lines(&log_path)
        .iter()
        .any(|call| call["method"] == "thread/archive"));

    fs::remove_file(&fail_read_marker).unwrap();
    let rejected = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should return a structured timeout refusal");
    assert_eq!(rejected["success"], false);
    assert_eq!(rejected["accepted"], false);
    assert_eq!(rejected["code"], "runtime_task_stop_timeout");

    let calls_before_retry = read_json_lines(&log_path);
    assert!(calls_before_retry
        .iter()
        .any(|call| call["method"] == "turn/interrupt"));
    assert!(!calls_before_retry
        .iter()
        .any(|call| call["method"] == "thread/archive"));

    fs::remove_file(&fail_interrupt_marker).unwrap();
    let accepted = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive retry should succeed once Codex turn stops");
    assert_eq!(accepted["success"], true);
    assert_eq!(accepted["accepted"], true);

    let calls_after_retry = read_json_lines(&log_path);
    assert!(calls_after_retry
        .iter()
        .any(|call| call["method"] == "thread/archive"));
}

#[tokio::test]
async fn app_runtime_background_archive_cleanup_emits_completion_event() {
    let _lock = env_lock().await;
    for (delete_error, cleanup_succeeded) in [
        (None, true),
        (Some("thread not found: thread-1"), true),
        (Some("no rollout found for thread id thread-1"), true),
        (Some("thread not found: other-thread"), false),
        (Some("failed to delete thread: permission denied"), false),
    ] {
        let root = tempfile::tempdir().unwrap();
        let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let _codex_home = EnvGuard::set(
            "WEGENT_CODEX_HOME",
            root.path().join("codex").to_str().unwrap(),
        );
        let fake_codex = write_fake_codex(&root.path().join("calls.jsonl"));
        if let Some(message) = delete_error {
            set_fake_codex_delete_error(&fake_codex, message);
        }
        let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
        let handler = RuntimeWorkRpcHandler::with_event_sender(
            "device-1",
            fake_codex.display().to_string(),
            event_tx,
        );
        let address = json!({"taskId": "thread-1", "workspacePath": "/tmp/project"});
        for method in [
            "runtime.tasks.archive",
            "runtime.archived_conversations.delete",
        ] {
            let result = handler
                .handle_runtime_rpc(json!({"method": method, "payload": address}))
                .await
                .unwrap();
            assert_eq!(result["accepted"], true);
        }
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let event = event_rx.recv().await.unwrap();
                if event["payload"]["data"]["archiveCleanup"].is_object() {
                    break event;
                }
            }
        })
        .await
        .expect("the background worker must publish its actual cleanup result");
        assert_eq!(event["payload"]["deviceId"], "device-1");
        assert_eq!(event["payload"]["taskId"], "thread-1");
        assert_eq!(
            event["payload"]["data"]["archiveCleanup"]["errors"]
                .as_array()
                .unwrap()
                .is_empty(),
            cleanup_succeeded,
            "{delete_error:?}"
        );
        let archived = handler
            .handle_runtime_rpc(
                json!({"method": "runtime.archived_conversations.list", "payload": {}}),
            )
            .await
            .unwrap();
        assert_eq!(
            archived["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["taskId"] == "thread-1"),
            !cleanup_succeeded,
            "{delete_error:?}"
        );
    }
}

#[tokio::test]
async fn app_runtime_retries_archived_thread_delete_after_fork_reference_is_released() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = set_temp_codex_home("archive-fork-retry");
    let log_path = root.path().join("calls.jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let marker = root.path().join("thread-delete-failed-once");
    set_fake_codex_delete_error_once(
        &fake_codex,
        "cannot delete thread thread-1: forked history still references it",
        &marker,
    );
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );
    let address = json!({"taskId": "thread-1", "workspacePath": "/tmp/project"});
    for method in [
        "runtime.tasks.archive",
        "runtime.archived_conversations.delete",
    ] {
        let result = handler
            .handle_runtime_rpc(json!({"method": method, "payload": address.clone()}))
            .await
            .unwrap();
        assert_eq!(result["accepted"], true);
    }

    let event = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let event = event_rx.recv().await.unwrap();
            if event["payload"]["data"]["archiveCleanup"].is_object() {
                break event;
            }
        }
    })
    .await
    .expect("fork-reference retry must finish archive cleanup");

    assert_eq!(
        event["payload"]["data"]["archiveCleanup"]["errors"],
        json!([])
    );
    let archived = handler
        .handle_runtime_rpc(json!({"method": "runtime.archived_conversations.list", "payload": {}}))
        .await
        .unwrap();
    assert!(!archived["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == "thread-1"));
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/delete")
            .count(),
        2,
        "the deferred cleanup must retry thread/delete exactly once"
    );
}

#[tokio::test]
async fn app_runtime_reports_persistent_fork_reference_after_bounded_retries() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = set_temp_codex_home("archive-fork-retry-exhausted");
    let log_path = root.path().join("calls.jsonl");
    let fake_codex = write_fake_codex(&log_path);
    set_fake_codex_delete_error(
        &fake_codex,
        "cannot delete thread thread-1: forked history still references it",
    );
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );
    let address = json!({"taskId": "thread-1", "workspacePath": "/tmp/project"});
    for method in [
        "runtime.tasks.archive",
        "runtime.archived_conversations.delete",
    ] {
        let result = handler
            .handle_runtime_rpc(json!({"method": method, "payload": address.clone()}))
            .await
            .unwrap();
        assert_eq!(result["accepted"], true);
    }

    let event = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let event = event_rx.recv().await.unwrap();
            if event["payload"]["data"]["archiveCleanup"].is_object() {
                break event;
            }
        }
    })
    .await
    .expect("persistent fork-reference retries must eventually report the failure");

    let errors = event["payload"]["data"]["archiveCleanup"]["errors"]
        .as_array()
        .unwrap();
    assert_eq!(errors.len(), 1);
    assert!(errors[0]
        .as_str()
        .unwrap()
        .contains("forked history still references it"));
    let archived = handler
        .handle_runtime_rpc(json!({"method": "runtime.archived_conversations.list", "payload": {}}))
        .await
        .unwrap();
    assert!(archived["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == "thread-1"));
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/delete")
            .count(),
        4,
        "the cleanup must stop retrying after the configured retry limit"
    );
}

#[tokio::test]
async fn app_runtime_deletes_archived_codex_threads_through_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-delete-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-delete-codex-home");
    let log_path = temp_path("wegent-app-runtime-delete-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should succeed");

    let deleted = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.archived_conversations.delete",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("delete should succeed");

    assert_eq!(deleted["success"], true);
    assert_eq!(deleted["accepted"], true);
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["taskId"], "thread-1");

    let calls = wait_for_codex_method(&log_path, "thread/delete").await;
    assert!(calls.iter().any(|call| call["method"] == "thread/delete"));
}

#[tokio::test]
async fn app_runtime_renames_codex_threads_through_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-rename-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-rename-codex-home");
    let (_sqlite_home_guard, sqlite_home) =
        set_temp_codex_sqlite_home("wegent-app-runtime-rename-sqlite");
    write_default_codex_state_db_thread(&sqlite_home, false);
    let log_path = temp_path("wegent-app-runtime-rename-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let renamed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rename",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "title": "New Codex Title"
            }
        }))
        .await
        .expect("rename should succeed");

    assert_eq!(renamed["success"], true);
    assert_eq!(renamed["accepted"], true);
    assert_eq!(renamed["taskId"], "thread-1");
    assert!(
        std::iter::from_fn(|| event_rx.try_recv().ok()).any(|event| {
            event["event"] == "runtime.task.title.updated"
                && event["payload"]["taskId"] == "thread-1"
                && event["payload"]["deviceId"] == "device-1"
                && event["payload"]["data"]["title"] == "New Codex Title"
        }),
        "A committed rename must publish its title before its RPC completes"
    );

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {}
        }))
        .await
        .expect("runtime task list should succeed");

    assert_eq!(
        listed["workspaces"][0]["tasks"][0]["title"],
        "New Codex Title"
    );

    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| {
        call["method"] == "thread/name/set" && call["params"]["name"] == "New Codex Title"
    }));
}

#[tokio::test]
async fn app_runtime_searches_codex_titles_and_transcripts() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-search-home", "dir")
            .display()
            .to_string(),
    );
    let codex_home = temp_path("wegent-app-runtime-search-codex-home", "dir");
    let _codex_home = EnvGuard::set("CODEX_HOME", &codex_home.display().to_string());
    fs::create_dir_all(&codex_home).unwrap();
    fs::write(
        codex_home.join(".codex-global-state.json"),
        json!({
            "local-projects": {"assigned": {"id": "assigned", "name": "Assigned project"}},
            "project-writable-roots": {
                "assigned": [{"kind": "local", "path": "/tmp/assigned-project"}]
            },
            "thread-project-assignments": {"thread-1": {"projectId": "assigned"}},
        })
        .to_string(),
    )
    .unwrap();
    let (_sqlite_home_guard, sqlite_home) =
        set_temp_codex_sqlite_home("wegent-app-runtime-search-sqlite");
    write_default_codex_state_db_thread(&sqlite_home, false);
    let fake_codex = write_fake_codex(&temp_path("wegent-app-runtime-search-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let title_result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.search",
            "payload": {"query": "fix", "limit": 10}
        }))
        .await
        .expect("title search should succeed");

    assert_eq!(title_result["success"], true);
    assert_eq!(title_result["items"][0]["address"]["taskId"], "thread-1");
    assert_eq!(title_result["items"][0]["address"]["deviceId"], "device-1");
    assert_eq!(
        title_result["items"][0]["address"]["runtimeHandle"]["threadId"],
        "thread-1"
    );
    assert_eq!(title_result["items"][0]["title"], "Fix CI");
    assert_eq!(title_result["items"][0]["snippet"], "Fix CI");
    assert_eq!(title_result["items"][0]["messageRole"], "title");
    assert_eq!(title_result["items"][0]["projectKey"], "assigned");
    assert_eq!(title_result["items"][0]["projectName"], "Assigned project");
    assert_eq!(
        title_result["items"][0]["address"]["workspacePath"],
        "/tmp/project"
    );

    let transcript_from_search_result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": title_result["items"][0]["address"].clone()
        }))
        .await
        .expect("search result address should load transcript");

    assert_eq!(transcript_from_search_result["success"], true);
    assert_eq!(
        transcript_from_search_result["messages"][0]["content"],
        "please fix ci"
    );

    let transcript_result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.search",
            "payload": {"query": "please", "limit": 10}
        }))
        .await
        .expect("transcript search should succeed");

    assert_eq!(transcript_result["success"], true);
    assert_eq!(
        transcript_result["items"][0]["address"]["taskId"],
        "thread-1"
    );
    assert_eq!(transcript_result["items"][0]["snippet"], "please fix ci");
    assert_eq!(transcript_result["items"][0]["messageRole"], "user");
    assert_eq!(transcript_result["items"][0]["projectKey"], "assigned");
}

#[tokio::test]
async fn app_runtime_search_excludes_archived_threads_by_default() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-search-archive-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-search-archive-codex-home");
    let (_sqlite_home_guard, sqlite_home) =
        set_temp_codex_sqlite_home("wegent-app-runtime-search-archive-sqlite");
    write_default_codex_state_db_thread(&sqlite_home, false);
    let fake_codex = write_fake_codex(&temp_path("wegent-app-runtime-search-archive-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should succeed");

    let default_result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.search",
            "payload": {"query": "fix", "limit": 10}
        }))
        .await
        .expect("default search should succeed");
    let archived_result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.search",
            "payload": {"query": "fix", "limit": 10, "includeArchived": true}
        }))
        .await
        .expect("archived search should succeed");

    assert_eq!(default_result["success"], true);
    assert_eq!(default_result["items"].as_array().unwrap().len(), 0);
    assert_eq!(archived_result["items"][0]["address"]["taskId"], "thread-1");
}

#[tokio::test]
async fn app_runtime_fork_defers_transcript_to_v2_transport() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("wegent-app-runtime-fork-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = set_temp_codex_home("wegent-app-runtime-fork-codex-home");
    let log_path = temp_path("wegent-app-runtime-fork-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.fork_at_turn",
            "payload": {
                "taskId": "source-thread",
                "workspacePath": "/tmp/project",
                "runtimeHandle": {"threadId": "source-thread"},
                "lastTurnId": "01a0b60e-ba6d-7582-bc98-2025c7e40015"
            }
        }))
        .await
        .expect("fork should succeed without loading its transcript");

    assert_eq!(response["accepted"], true);
    assert_eq!(response["target"]["taskId"], "thread-1");
    assert!(response.get("transcript").is_none());
    assert!(response.get("setupError").is_none());
    let calls: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(calls.iter().any(|call| call["method"] == "thread/fork"));
    for method in ["thread/turns/list", "thread/timeline/list"] {
        assert!(
            calls.iter().all(|call| call["method"] != method),
            "fork must not load transcript through {method}"
        );
    }

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "thread-1",
                "transcriptProtocolVersion": 2
            }
        }))
        .await
        .expect("forked transcript should load through the v2 transport");
    assert_eq!(transcript["transcriptProtocolVersion"], 2);
    assert_eq!(transcript["transfer"]["encoding"], "gzip+base64+json");
    let compressed = BASE64_STANDARD
        .decode(transcript["transfer"]["payload"].as_str().unwrap())
        .unwrap();
    let mut decoder = GzDecoder::new(compressed.as_slice());
    let mut packed = String::new();
    decoder.read_to_string(&mut packed).unwrap();
    let packed: Value = serde_json::from_str(&packed).unwrap();
    assert!(packed["transcript"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["content"] == "done"));
}

fn write_fake_codex(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-app-runtime", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/list"'*'"archived":true'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Fix CI","preview":"fix ci","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"archived","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Fix CI","preview":"fix ci","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","name":"Fix CI","preview":"fix ci","path":"/tmp/codex/thread-1.jsonl","historyMode":"paginated","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}}}}}'
      ;;
    *'"method":"thread/timeline/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"turnId":"turn-1","item":{{"id":"user-1","type":"userMessage","content":[{{"type":"text","text":"please fix ci"}},{{"type":"localImage","path":"/tmp/codex-clipboard/screenshot.png"}}]}},"type":"item","position":0}},{{"turnId":"turn-1","item":{{"id":"reason-1","type":"reasoning","summary":["inspect failure"]}},"type":"item","position":1}},{{"turnId":"turn-1","item":{{"id":"cmd-1","type":"commandExecution","command":"cargo test","cwd":"/tmp/project","status":"completed","aggregatedOutput":"test result: ok\n","exitCode":0}},"type":"item","position":2}},{{"turnId":"turn-1","item":{{"id":"agent-1","type":"agentMessage","text":"done","phase":"final_answer"}},"type":"item","position":3}}],"nextCursor":null}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-1","createdAt":1780000000,"itemsView":"notLoaded","items":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/fork"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","historyMode":"paginated","turns":[]}}}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/archive"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"success":true}}}}'
      ;;
    *'"method":"thread/unarchive"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/delete"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","name":"New Codex Title"}}}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_legacy_codex(log_path: &Path, include_user_message: bool) -> PathBuf {
    let path = temp_path("fake-codex-app-runtime-legacy", "sh");
    let _ = fs::remove_file(log_path);
    let mut items = Vec::new();
    if include_user_message {
        items.push(json!({
            "id": "user-legacy",
            "type": "userMessage",
            "content": [
                {"type": "text", "text": "Legacy initial task request"},
                {"type": "localImage", "path": "/tmp/legacy-image.png"}
            ]
        }));
    }
    items.push(json!({
        "id": "agent-legacy",
        "type": "agentMessage",
        "text": "Legacy answer",
        "phase": "final_answer"
    }));
    let read_response = json!({
        "id": "__REQUEST_ID__",
        "result": {
            "thread": {
                "id": "thread-legacy",
                "cwd": "/tmp/project",
                "name": "Legacy task",
                "preview": "Legacy initial task request",
                "path": "/tmp/codex/thread-legacy.jsonl",
                "historyMode": "legacy",
                "createdAt": 1780000000_i64,
                "updatedAt": 1780000060_i64,
                "status": "idle",
                "turns": []
            }
        }
    });
    let turns_response = json!({
        "id": "__REQUEST_ID__",
        "result": {
            "data": [{
                "id": "turn-legacy",
                "startedAt": 1780000000_i64,
                "completedAt": 1780000060_i64,
                "status": "completed",
                "itemsView": "full",
                "items": items
            }],
            "nextCursor": null,
            "backwardsCursor": null
        }
    });
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' {} | sed 's/"__REQUEST_ID__"/'"$request_id"'/'
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' {} | sed 's/"__REQUEST_ID__"/'"$request_id"'/'
      ;;
  esac
done
"#,
        log_path.display(),
        shell_single_quote(&read_response.to_string()),
        shell_single_quote(&turns_response.to_string()),
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_paginated_codex(log_path: &Path) -> PathBuf {
    write_fake_native_pages(log_path, false)
}

fn write_fake_incremental_items_codex(log_path: &Path) -> PathBuf {
    write_fake_native_pages(log_path, true)
}

fn write_fake_native_pages(log_path: &Path, split_turn: bool) -> PathBuf {
    let path = write_fake_codex(log_path);
    let old_turn = if split_turn { "turn-new" } else { "turn-old" };
    let user = |id: &str, text: &str| json!({"id":id,"type":"userMessage","content":[{"type":"text","text":text}]});
    let answer = |id: &str, text: &str| json!({"id":id,"type":"agentMessage","text":text,"phase":"final_answer"});
    let mut older = vec![user(
        if split_turn { "user-new" } else { "user-old" },
        if split_turn {
            "new prompt"
        } else {
            "old prompt"
        },
    )];
    older.push(if split_turn {
        json!({"id":"tool-old","type":"commandExecution","command":"older-tool","status":"completed","aggregatedOutput":"old"})
    } else { answer("agent-old", "old answer") });
    let mut recent = Vec::new();
    if !split_turn {
        recent.push(user("user-new", "new prompt"));
    }
    while recent.len() < 99 {
        let index = recent.len();
        recent.push(json!({"id":format!("tool-new-{index}"),"type":"commandExecution","command":format!("newer-tool-{index}"),"status":"completed","aggregatedOutput":"new"}));
    }
    recent.push(answer("agent-new", "new answer"));
    let entries = |items: Vec<Value>, turn: &str, base: usize| {
        items.into_iter().enumerate().map(|(index,item)| json!({"type":"item","turnId":turn,"position":base+index,"item":item})).collect::<Vec<_>>()
    };
    let old_page = json!({"data":entries(older,old_turn,0),"nextCursor":null});
    let new_page = json!({"data":entries(recent,"turn-new",100),"nextCursor":"opaque-older"});
    let turns = if split_turn {
        json!([{"id":"turn-new","status":"completed","items":[]}])
    } else {
        json!([{"id":"turn-new","status":"completed","items":[]},{"id":"turn-old","status":"completed","items":[]}])
    };
    let mut script = fs::read_to_string(&path).unwrap();
    for method in ["thread/timeline/list", "thread/turns/list"] {
        let marker = format!("    *'\"method\":\"{method}\"'*)");
        let start = script.find(&marker).unwrap();
        let end = start + script[start..].find("      ;;").unwrap() + "      ;;".len();
        let response = if method == "thread/turns/list" {
            format!("    *'\"method\":\"thread/turns/list\"'*)\n      printf '%s\\n' '{{\"id\":'\"$request_id\"',\"result\":{}}}'\n      ;;", json!({"data":turns,"nextCursor":null}))
        } else {
            format!("    *'\"method\":\"thread/timeline/list\"'*'\"cursor\":\"opaque-older\"'*)\n      printf '%s\\n' '{{\"id\":'\"$request_id\"',\"result\":{old_page}}}'\n      ;;\n    *'\"method\":\"thread/timeline/list\"'*)\n      printf '%s\\n' '{{\"id\":'\"$request_id\"',\"result\":{new_page}}}'\n      ;;")
        };
        script.replace_range(start..end, &response);
    }
    fs::write(&path, script).unwrap();
    path
}

fn set_fake_codex_delete_error(path: &Path, message: &str) {
    let mut script = fs::read_to_string(path).unwrap();
    let branch = script
        .find("    *'\"method\":\"thread/delete\"'*)")
        .unwrap();
    let response_start = branch + script[branch..].find('\n').unwrap() + 1;
    let response_end = branch + script[branch..].find("      ;;").unwrap();
    let error = json!({"code": -32000, "message": message});
    script.replace_range(
        response_start..response_end,
        &format!("      printf '%s\\n' '{{\"id\":'\"$request_id\"',\"error\":{error}}}'\n"),
    );
    fs::write(path, script).unwrap();
}

fn set_fake_codex_delete_error_once(path: &Path, message: &str, marker: &Path) {
    let mut script = fs::read_to_string(path).unwrap();
    let branch = script
        .find("    *'\"method\":\"thread/delete\"'*)")
        .unwrap();
    let response_start = branch + script[branch..].find('\n').unwrap() + 1;
    let response_end = branch + script[branch..].find("      ;;").unwrap();
    let error = json!({"code": -32000, "message": message});
    let marker = shell_single_quote(marker.to_str().unwrap());
    let replacement = format!(
        "      if [ ! -f {marker} ]; then\n        : > {marker}\n        printf '%s\\n' '{{\"id\":'\"$request_id\"',\"error\":{error}}}'\n      else\n        printf '%s\\n' '{{\"id\":'\"$request_id\"',\"result\":{{\"thread\":{{\"id\":\"thread-1\"}}}}}}'\n      fi\n"
    );
    script.replace_range(response_start..response_end, &replacement);
    fs::write(path, script).unwrap();
}

fn write_fake_codex_missing_rollout_on_archive(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-app-runtime-missing-rollout", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Fix CI","preview":"fix ci","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/archive"'*)
      printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32000,"message":"no rollout found for thread id thread-1"}}}}'
      ;;
    *'"method":"thread/delete"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_active_interrupt_failure(log_path: &Path, fail_marker: &Path) -> PathBuf {
    let path = temp_path("fake-codex-app-runtime-active-interrupt-fail", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
FAIL_MARKER='{}'
INTERRUPTED_MARKER="$FAIL_MARKER.interrupted"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Active thread","preview":"active thread","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      if [ -f "$FAIL_MARKER.read-fail" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32000,"message":"simulated turns read failure"}}}}'
      elif [ -f "$INTERRUPTED_MARKER" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-active","status":"interrupted","completedAt":1780000070,"items":[]}}]}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-active","status":"inProgress","items":[]}}]}}}}'
      fi
      ;;
    *'"method":"thread/read"'*)
      if [ -f "$INTERRUPTED_MARKER" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","status":{{"type":"idle"}},"turns":[]}}}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","status":{{"type":"active"}},"turns":[]}}}}}}'
      fi
      ;;
    *'"method":"turn/interrupt"'*)
      if [ -f "$FAIL_MARKER" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32000,"message":"simulated interrupt failure"}}}}'
      else
        : > "$INTERRUPTED_MARKER"
        printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      fi
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/archive"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"notLoaded"}}}}'
      ;;
  esac
done
"#,
        log_path.display(),
        fail_marker.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_recency_order(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-app-runtime-list-order", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-recency-first","cwd":"/tmp/project","name":"Recency first","preview":"recency first","path":"/tmp/codex/thread-recency-first.jsonl","createdAt":1780000000,"updatedAt":1780000010,"status":"idle","turns":[]}},{{"id":"thread-updated-first","cwd":"/tmp/project","name":"Updated first","preview":"updated first","path":"/tmp/codex/thread-updated-first.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn temp_path(prefix: &str, extension: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    std::env::temp_dir().join(format!(
        "{prefix}-{}-{nanos}.{extension}",
        std::process::id(),
    ))
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

struct CodexStateDbThread<'a> {
    id: &'a str,
    cwd: &'a str,
    title: &'a str,
    preview: &'a str,
    rollout_path: &'a str,
    created_at_ms: i64,
    updated_at_ms: i64,
    archived: bool,
}

fn write_codex_state_db_thread(sqlite_home: &Path, thread: CodexStateDbThread<'_>) {
    fs::create_dir_all(sqlite_home).unwrap();
    let connection = Connection::open(sqlite_home.join("state_5.sqlite")).unwrap();
    connection
        .execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                source TEXT NOT NULL,
                model_provider TEXT NOT NULL,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                sandbox_policy TEXT NOT NULL DEFAULT '',
                approval_mode TEXT NOT NULL DEFAULT '',
                tokens_used INTEGER NOT NULL DEFAULT 0,
                has_user_event INTEGER NOT NULL DEFAULT 0,
                archived INTEGER NOT NULL DEFAULT 0,
                archived_at INTEGER,
                git_sha TEXT,
                git_branch TEXT,
                git_origin_url TEXT,
                cli_version TEXT NOT NULL DEFAULT '',
                first_user_message TEXT NOT NULL DEFAULT '',
                agent_nickname TEXT,
                agent_role TEXT,
                memory_mode TEXT NOT NULL DEFAULT 'enabled',
                model TEXT,
                reasoning_effort TEXT,
                agent_path TEXT,
                created_at_ms INTEGER,
                updated_at_ms INTEGER,
                thread_source TEXT,
                preview TEXT NOT NULL DEFAULT ''
            );
            "#,
        )
        .unwrap();
    connection
        .execute(
            r#"
            INSERT INTO threads (
                id, rollout_path, created_at, updated_at, source, model_provider,
                cwd, title, archived, cli_version, created_at_ms, updated_at_ms, preview
            )
            VALUES (?1, ?2, ?3, ?4, 'vscode', 'openai', ?5, ?6, ?7, 'test', ?8, ?9, ?10)
            "#,
            (
                thread.id,
                thread.rollout_path,
                thread.created_at_ms / 1000,
                thread.updated_at_ms / 1000,
                thread.cwd,
                thread.title,
                if thread.archived { 1_i64 } else { 0_i64 },
                thread.created_at_ms,
                thread.updated_at_ms,
                thread.preview,
            ),
        )
        .unwrap();
}

fn write_default_codex_state_db_thread(sqlite_home: &Path, archived: bool) {
    write_codex_state_db_thread(
        sqlite_home,
        CodexStateDbThread {
            id: "thread-1",
            cwd: "/tmp/project",
            title: "Fix CI",
            preview: "fix ci",
            rollout_path: "/tmp/codex/thread-1.jsonl",
            created_at_ms: 1780000000000,
            updated_at_ms: 1780000060000,
            archived,
        },
    );
}

fn read_json_lines(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

async fn wait_for_codex_method(path: &Path, method: &str) -> Vec<Value> {
    for _ in 0..50 {
        let calls = read_json_lines(path);
        if calls.iter().any(|call| call["method"] == method) {
            return calls;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("codex app-server method was not called: {method}");
}

async fn wait_for_persisted_mapping(handler: &RuntimeWorkRpcHandler) -> Value {
    for _ in 0..50 {
        let response = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.list",
                "payload": {}
            }))
            .await
            .expect("runtime task list should succeed");
        if response["workspaces"][0]["tasks"][0]["taskId"] == "local-task-1"
            && response["workspaces"][0]["tasks"][0]["runtimeHandle"]["threadId"] == "thread-1"
        {
            return response;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("persisted local task mapping was not restored");
}
