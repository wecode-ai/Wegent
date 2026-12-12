// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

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
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let executor_home = root.path().join("executor");
    let codex_home = root.path().join("codex");
    let _home = EnvGuard::set("HOME", home.to_str().unwrap());
    let _executor_home = EnvGuard::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let _codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
    let _direct_codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
    let log_path = root.path().join("codex.jsonl");
    let fake_codex = root.path().join("fake-codex");
    fs::rename(write_fake_codex(&log_path), &fake_codex).unwrap();
    fs::write(&log_path, "").unwrap();
    let index_path = executor_home.join("runtime-work/index.json");
    let writer_lock = index_path.with_file_name("index.json.writer.lock");
    fs::create_dir_all(&writer_lock).unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let mut create = json!({
        "method": "runtime.tasks.create",
        "payload": {
            "taskId": "standalone-chat-1",
            "title": "Standalone chat",
            "message": "ordinary device task",
            "clientUserMessageId": "first-message",
            "initialMessageSequence": {
                "id": "first-batch",
                "steps": [{
                    "id": "first-message",
                    "mode": "normal",
                    "content": "ordinary device task"
                }]
            },
            "executionRequest": {
                "task_id": 1904,
                "subtask_id": 1905,
                "user_id": 1,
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
    });
    let rejected = handler
        .handle_runtime_rpc(create.clone())
        .await
        .expect_err("admission cannot succeed without acquiring the legacy index writer");
    assert_eq!(
        rejected.code, "runtime_task_save_failed",
        "{}",
        rejected.message
    );
    let unsaved = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.get",
            "payload": {"taskId": "standalone-chat-1"}
        }))
        .await
        .unwrap();
    assert_eq!(unsaved["code"], "task_not_found");
    assert!(!read_json_lines(&log_path)
        .iter()
        .any(|call| matches!(call["method"].as_str(), Some("thread/start" | "turn/start"))));
    assert!(!index_path.exists());

    fs::remove_dir(&writer_lock).unwrap();
    create["payload"]["initialMessageSequence"]["id"] = json!("replacement-batch");
    let created = handler
        .handle_runtime_rpc(create)
        .await
        .expect("a different batch can create the same task after definite save failure");

    assert_eq!(created["accepted"], true);
    assert_eq!(created["taskId"], "standalone-chat-1");
    let workspace_path = created["workspacePath"].as_str().unwrap();
    assert!(workspace_path.contains("/Documents/Codex/"));
    assert!(workspace_path.ends_with("/standalone-chat-1"));
    let index: Value = serde_json::from_slice(&fs::read(index_path).unwrap()).unwrap();
    assert_eq!(
        index["tasks"]["standalone-chat-1"]["workspace_path"],
        workspace_path
    );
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
        let _codex_home = set_temp_codex_home("archive-cleanup-event");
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
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("executor");
    let codex_home = root.path().join("codex");
    let _workspace_root = EnvGuard::set("WORKSPACE_ROOT", root.path().to_str().unwrap());
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", home.to_str().unwrap());
    let _direct_codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
    let _no_managed_auth = EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false");
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
    write_default_codex_state_db_thread(&codex_home, false);
    let log_path = root.path().join("codex.jsonl");
    let fake_codex = root.path().join("fake-codex.sh");
    fs::rename(write_fake_codex(&log_path), &fake_codex).unwrap();
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let rename_request = |title: &str| {
        json!({
            "method": "runtime.tasks.rename",
            "payload": {
                "taskId": "thread-1",
                "workspacePath": "/tmp/project",
                "title": title
            }
        })
    };
    let renamed = handler
        .handle_runtime_rpc(rename_request("New Codex Title"))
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

    let index_path = home.join("runtime-work/index.json");
    let writer_lock = home.join("runtime-work/index.json.writer.lock");
    let saved_index = fs::read(&index_path).unwrap();
    fs::remove_file(&writer_lock).unwrap();
    fs::create_dir(&writer_lock).unwrap();

    let failed = handler
        .handle_runtime_rpc(rename_request("Retryable title"))
        .await
        .unwrap();
    assert_eq!(failed["accepted"], false);
    assert_eq!(failed["codexRename"]["nativeUpdated"], true);
    assert_eq!(failed["codexRename"]["stateUpdated"], false);
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("Retry the same rename"));
    assert!(read_json_lines(&log_path).iter().any(|call| {
        call["method"] == "thread/name/set" && call["params"]["name"] == "Retryable title"
    }));
    assert_eq!(fs::read(&index_path).unwrap(), saved_index);
    assert!(!std::iter::from_fn(|| event_rx.try_recv().ok())
        .any(|event| event["event"] == "runtime.task.title.updated"));

    fs::remove_dir(&writer_lock).unwrap();
    let retried = handler
        .handle_runtime_rpc(rename_request("Retryable title"))
        .await
        .unwrap();
    assert_eq!(retried["accepted"], true);
    assert_eq!(retried["codexRename"]["stateUpdated"], true);
    assert!(
        std::iter::from_fn(|| event_rx.try_recv().ok()).any(|event| {
            event["event"] == "runtime.task.title.updated"
                && event["payload"]["data"]["title"] == "Retryable title"
        })
    );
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
async fn app_runtime_fork_loads_paginated_transcript_before_returning() {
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
        .expect("fork should load its canonical transcript");

    assert_eq!(response["accepted"], true);
    assert_eq!(response["target"]["taskId"], "thread-1");
    let messages = response["transcript"]["messages"].as_array().unwrap();
    assert!(messages.iter().any(|message| message["content"] == "done"));
    assert!(!response["transcript"]["turns"]
        .as_array()
        .unwrap()
        .is_empty());
    let calls: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    for method in ["thread/fork", "thread/turns/list", "thread/timeline/list"] {
        assert!(
            calls.iter().any(|call| call["method"] == method),
            "{method}"
        );
    }
}

#[tokio::test]
async fn app_runtime_fork_discards_new_thread_when_its_link_cannot_be_saved() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let executor_home = root.path().join("executor");
    let codex_home = root.path().join("codex");
    let workspace = root.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _direct_codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
    let _no_managed_auth = EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false");
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
    let index_path = executor_home.join("runtime-work/index.json");
    fs::create_dir_all(&index_path).unwrap();
    let log_path = root.path().join("codex.jsonl");
    let binary = root.path().join("fake-codex.sh");
    fs::rename(write_fake_codex(&log_path), &binary).unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    let request = json!({
        "method": "runtime.tasks.fork_at_turn",
        "payload": {
            "taskId": "source-thread",
            "workspacePath": workspace,
            "runtimeHandle": {"threadId": "source-thread"},
            "lastTurnId": "01a0b60e-ba6d-7582-bc98-2025c7e40015"
        }
    });

    let error = handler
        .handle_runtime_rpc(request.clone())
        .await
        .expect_err("fork must fail when its task link cannot be saved");
    assert_eq!(error.code, "storage_error");
    assert!(
        error.message.contains("native fork was deleted"),
        "{error:?}"
    );
    let fork_and_delete: Vec<Value> = read_json_lines(&log_path)
        .into_iter()
        .filter(|call| {
            matches!(
                call["method"].as_str(),
                Some("thread/fork" | "thread/delete")
            )
        })
        .map(|call| json!([call["method"], call["params"]["threadId"]]))
        .collect();
    assert_eq!(
        fork_and_delete,
        vec![
            json!(["thread/fork", "source-thread"]),
            json!(["thread/delete", "thread-1"])
        ]
    );

    fs::remove_dir(&index_path).unwrap();
    let retry = handler.handle_runtime_rpc(request).await.unwrap();
    assert_eq!(retry["accepted"], true);
    assert_eq!(retry["target"]["taskId"], "thread-1");
    let persisted: Value = serde_json::from_slice(&fs::read(index_path).unwrap()).unwrap();
    assert_eq!(
        persisted["tasks"]["thread-1"]["parent"]["threadId"],
        "source-thread"
    );
}

#[tokio::test]
async fn app_runtime_fork_retries_preserved_child_after_restart() {
    let _lock = env_lock().await;
    for associated_conflict in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let _workspace_root = EnvGuard::set("WORKSPACE_ROOT", root.path().to_str().unwrap());
        let executor_home = root.path().join("executor");
        let codex_home = root.path().join("codex");
        let workbench_home = root.path().join("workbench");
        let workspace = root.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
        let _workbench_home =
            EnvGuard::set("WEGENT_WORKBENCH_HOME", workbench_home.to_str().unwrap());
        let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
        let _direct_codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
        let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
        let _no_managed_auth = EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false");
        let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
        let index_path = executor_home.join("runtime-work/index.json");
        if associated_conflict {
            fs::create_dir_all(index_path.parent().unwrap()).unwrap();
            // A discovered native child was already indexed; a conflicting
            // parent makes the initial fork commit refuse to overwrite it.
            fs::write(
                &index_path,
                serde_json::to_vec(&json!({
                    "version": 1,
                    "tasks": {
                        "source-thread": {
                            "local_task_id": "source-thread",
                            "thread_id": "source-thread",
                            "workspace_path": workspace,
                            "title": "Source",
                            "runtime": "codex",
                            "continuable": true,
                            "runtime_handle": {"executionRequest": {
                                "user_id": 1,
                                "bot": [{"id": 42, "shell_type": "codex"}],
                                "team_id": 7,
                                "team_namespace": "default",
                                "team_name": "assistant",
                                "user_name": "alice"
                            }}
                        },
                        "thread-1": {
                            "local_task_id": "thread-1",
                            "thread_id": "thread-1",
                            "workspace_path": workspace,
                            "title": "Adopted child",
                            "runtime": "codex",
                            "continuable": true,
                            "parent": {"taskId": "other", "threadId": "other", "lastTurnId": "other"}
                        }
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        } else {
            fs::create_dir_all(&index_path).unwrap();
        }
        let log_path = root.path().join("codex.jsonl");
        let binary = root.path().join("fake-codex.sh");
        fs::rename(write_fake_codex(&log_path), &binary).unwrap();
        set_fake_codex_delete_error(&binary, "native deletion failed");
        set_fake_codex_incrementing_forks(&binary);
        if associated_conflict {
            let expected_home = workbench_home.join("agents/alice/default/assistant");
            fs::write(
                format!("{}.expected-home", log_path.display()),
                expected_home.as_os_str().as_encoded_bytes(),
            )
            .unwrap();
            let script = fs::read_to_string(&binary).unwrap();
            let guard = r#"      if [ "$CODEX_HOME" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"thread not found: thread-1"}}'
        continue
      fi
"#;
            fs::write(
                &binary,
                script
                    .replace(
                        "    *'\"method\":\"thread/read\"'*)\n",
                        &format!("    *'\"method\":\"thread/read\"'*)\n{guard}"),
                    )
                    .replace(
                        "    *'\"method\":\"thread/fork\"'*)\n",
                        &format!("    *'\"method\":\"thread/fork\"'*)\n{guard}"),
                    ),
            )
            .unwrap();
        }
        let request = json!({
            "method": "runtime.tasks.fork_at_turn",
            "payload": {
                "taskId": "source-thread",
                "workspacePath": workspace,
                "runtimeHandle": {"threadId": "source-thread"},
                "lastTurnId": "01a0b60e-ba6d-7582-bc98-2025c7e40015"
            }
        });

        {
            let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
            let error = handler
                .handle_runtime_rpc(request.clone())
                .await
                .unwrap_err();
            assert_eq!(error.code, "storage_error");
            let expected = if associated_conflict {
                "preserved the child"
            } else {
                "native fork cleanup failed"
            };
            assert!(error.message.contains(expected), "{error:?}");
        }
        if associated_conflict {
            let mut index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
            index["tasks"]["thread-1"]["parent"] = Value::Null;
            fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
        } else {
            fs::remove_dir(&index_path).unwrap();
        }

        // A fresh handler has no in-memory state from the failed request.
        let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
        let result = handler.handle_runtime_rpc(request.clone()).await.unwrap();
        assert_eq!(result["accepted"], true);
        assert_eq!(result["target"]["taskId"], "thread-1");
        let calls = read_json_lines(&log_path);
        assert_eq!(
            calls
                .iter()
                .filter(|call| call["method"] == "thread/fork")
                .count(),
            1,
            "retry must reuse the native child"
        );
        assert_eq!(
            calls
                .iter()
                .filter(|call| call["method"] == "thread/delete")
                .count(),
            usize::from(!associated_conflict),
            "only a definitely unassociated child may be deleted"
        );
        let persisted: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
        assert_eq!(
            persisted["tasks"]["thread-1"]["parent"]["threadId"],
            "source-thread"
        );
        if associated_conflict {
            assert_eq!(persisted["tasks"]["thread-1"]["title"], "Adopted child");
        }

        // The successful retry retired the receipt, so another intentional
        // fork at the same turn must create a distinct native child.
        let next = handler.handle_runtime_rpc(request).await.unwrap();
        assert_eq!(next["accepted"], true);
        assert_eq!(next["target"]["taskId"], "thread-2");
        assert_eq!(
            read_json_lines(&log_path)
                .iter()
                .filter(|call| call["method"] == "thread/fork")
                .count(),
            2
        );
    }
}

#[tokio::test]
async fn app_runtime_fork_recovers_committed_result_until_client_acknowledges() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workspace_root = EnvGuard::set("WORKSPACE_ROOT", root.path().to_str().unwrap());
    let executor_home = root.path().join("executor");
    let codex_home = root.path().join("codex");
    let workbench_home = root.path().join("workbench");
    let workspace = root.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let _workbench_home = EnvGuard::set("WEGENT_WORKBENCH_HOME", workbench_home.to_str().unwrap());
    let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _direct_codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
    let _no_managed_auth = EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false");
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
    let index_path = executor_home.join("runtime-work/index.json");
    let native_turn_id = "01a0b60e-ba6d-7582-bc98-2025c7e40015";
    let turn_alias = "reply-before-edit";
    fs::create_dir_all(index_path.parent().unwrap()).unwrap();
    fs::write(
        &index_path,
        serde_json::to_vec(&json!({
            "version":1, "tasks":{"source-thread":{
                "local_task_id":"source-thread", "thread_id":"source-thread",
                "workspace_path":workspace, "title":"Source", "runtime":"codex", "continuable":true,
                "runtime_handle":{"turnIdsBySubtask":{(turn_alias):native_turn_id},"executionRequest":{
                    "user_id": 1, "bot": [{"id": 42, "shell_type": "codex"}],
                    "team_id": 7, "team_namespace": "default", "team_name": "assistant",
                    "user_name": "alice"
                }}
            }}
        }))
        .unwrap(),
    )
    .unwrap();
    let log_path = root.path().join("codex.jsonl");
    let binary = root.path().join("fake-codex.sh");
    fs::rename(write_fake_codex(&log_path), &binary).unwrap();
    set_fake_codex_incrementing_forks(&binary);
    let named_home = workbench_home.join("agents/alice/default/assistant");
    fs::write(
        format!("{}.expected-home", log_path.display()),
        named_home.as_os_str().as_encoded_bytes(),
    )
    .unwrap();
    let delete_blocked = PathBuf::from(format!("{}.delete-blocked", log_path.display()));
    let child_missing = PathBuf::from(format!("{}.child-missing", log_path.display()));
    let delete_receipt_fault =
        PathBuf::from(format!("{}.delete-receipt-fault", log_path.display()));
    let expected_archived_thread =
        PathBuf::from(format!("{}.expected-archived-thread", log_path.display()));
    let delete_writer_fault = PathBuf::from(format!("{}.delete-writer-fault", log_path.display()));
    let delete_journal_fault =
        PathBuf::from(format!("{}.delete-journal-fault", log_path.display()));
    let delete_disconnect = PathBuf::from(format!("{}.delete-disconnect", log_path.display()));
    fs::write(&expected_archived_thread, b"thread-2").unwrap();
    let script = fs::read_to_string(&binary).unwrap();
    let action_guard = r#"      expected=$(cat "$LOG_PATH.expected-archived-thread")
      case "$line" in
        *'"threadId":"'"$expected"'"'*) ;;
        *)
          printf '%s\n' '{"id":'"$request_id"',"error":{"message":"unexpected archived thread"}}'
          continue
          ;;
      esac
      if [ "$CODEX_HOME" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"unexpected Codex Home"}}'
        continue
      fi
"#;
    let delete_guard = r#"      if [ -f "$LOG_PATH.delete-disconnect" ]; then
        rm "$LOG_PATH.delete-disconnect"
        touch "$LOG_PATH.delete-absent"
        exit 0
      fi
      if [ -f "$LOG_PATH.delete-blocked" ]; then
        if [ -f "$LOG_PATH.delete-journal-fault" ]; then
          journal=$(cat "$LOG_PATH.delete-journal-fault")
          if ! rm "$LOG_PATH.delete-journal-fault" "$journal" || ! mkdir "$journal"; then
            printf '%s\n' '{"id":'"$request_id"',"error":{"message":"could not inject journal fault"}}'
            continue
          fi
        fi
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"no rollout found for thread id thread-2"}}'
        continue
      fi
      if [ -f "$LOG_PATH.delete-receipt-fault" ]; then
        receipt=$(cat "$LOG_PATH.delete-receipt-fault")
        if ! rm "$LOG_PATH.delete-receipt-fault" "$receipt" || ! mkdir "$receipt"; then
          printf '%s\n' '{"id":'"$request_id"',"error":{"message":"could not inject receipt fault"}}'
          continue
        fi
      fi
      if [ -f "$LOG_PATH.delete-writer-fault" ]; then
        writer=$(cat "$LOG_PATH.delete-writer-fault")
        if ! rm "$LOG_PATH.delete-writer-fault" "$writer" || ! mkdir "$writer"; then
          printf '%s\n' '{"id":'"$request_id"',"error":{"message":"could not inject writer fault"}}'
          continue
        fi
      fi
      if [ -f "$LOG_PATH.delete-absent" ]; then
        rm "$LOG_PATH.delete-absent"
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"thread not found: '"$expected"'"}}'
        continue
      fi
"#;
    let action_reply = r#"      printf '%s\n' '{"id":'"$request_id"',"result":{"thread":{"id":"'"$expected"'"}}}'
      continue
"#;
    let recovery_guard = r#"      if [ -f "$LOG_PATH.child-missing" ]; then
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"thread not found: thread-1"}}'
        continue
      fi
      if [ "$CODEX_HOME" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"unexpected Codex Home"}}'
        continue
      fi
"#;
    fs::write(
        &binary,
        script
            .replace(
                "    *'\"method\":\"thread/read\"'*)\n",
                &format!("    *'\"method\":\"thread/read\"'*)\n{recovery_guard}"),
            )
            .replace(
                "    *'\"method\":\"thread/archive\"'*)\n",
                &format!("    *'\"method\":\"thread/archive\"'*)\n{action_guard}{action_reply}"),
            )
            .replace(
                "    *'\"method\":\"thread/unarchive\"'*)\n",
                &format!("    *'\"method\":\"thread/unarchive\"'*)\n{action_guard}{action_reply}"),
            )
            .replace(
                "    *'\"method\":\"thread/delete\"'*)\n",
                &format!("    *'\"method\":\"thread/delete\"'*)\n{action_guard}{delete_guard}{action_reply}"),
            )
            .replace(
                "    *'\"method\":\"thread/name/set\"'*)\n",
                &format!("    *'\"method\":\"thread/name/set\"'*)\n{action_guard}{action_reply}"),
            ),
    )
    .unwrap();
    let operation_id = "550e8400-e29b-41d4-a716-446655440000";
    let request = json!({
        "method": "runtime.tasks.fork_at_turn",
        "payload": {
            "taskId":"source-thread", "workspacePath":workspace,
            "runtimeHandle":{"threadId":"source-thread"},
            "source":{"taskId":"source-thread","deviceId":"device-1",
                "runtimeHandle":{"threadId":"source-thread","snapshotRevision":"before"}},
            "target":{"deviceId":"device-1","workspacePath":workspace},
            "lastTurnId":turn_alias,
            "forkOperationId":operation_id,
        }
    });
    let fork_count = || {
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count()
    };
    let receipt = index_path.with_file_name(format!("fork-pending-{operation_id}.json"));
    {
        let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
        let lost_reply = handler.handle_runtime_rpc(request.clone()).await.unwrap();
        assert_eq!(lost_reply["accepted"], true);
        assert_eq!(lost_reply["target"]["taskId"], "thread-1");
        assert_eq!(lost_reply["target"]["threadId"], "thread-1");
        // The response is never acknowledged by its caller.
        drop(lost_reply);
        // Transcript synchronization may change the local task IDs but must
        // keep the native source and child threads available for a replay.
        for (task_id, transcript_id) in [
            ("source-thread", "rekeyed-source"),
            ("thread-1", "rekeyed-child"),
        ] {
            let sync = handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.tasks.transcript.acknowledge",
                    "payload": {
                        "taskId": task_id,
                        "transcriptId": transcript_id,
                        "sequence": 1,
                        "rolloutEnd": 240,
                    }
                }))
                .await
                .unwrap();
            assert_eq!(sync["taskId"], transcript_id);
            assert_eq!(sync["available"], true);
        }
    }
    assert!(receipt.is_file());
    assert_eq!(fork_count(), 1);

    // A refreshed address can have a new local ID and runtime metadata while
    // still identifying the same native source thread and requested turn.
    let mut request = request;
    request["payload"]["taskId"] = json!("rekeyed-source");
    request["payload"]["source"]["taskId"] = json!("rekeyed-source");
    request["payload"]["source"]["runtimeHandle"]["snapshotRevision"] = json!("after");
    request["payload"]
        .as_object_mut()
        .unwrap()
        .remove("runtimeHandle");

    let restart_binary = root.path().join("restarted-codex.sh");
    fs::copy(&binary, &restart_binary).unwrap();
    let native_calls = read_json_lines(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", restart_binary.display().to_string());
    let committed_receipt = fs::read(&receipt).unwrap();
    let mut child_receipt: Value = serde_json::from_slice(&committed_receipt).unwrap();
    child_receipt["receipt"]["state"] = json!("child");
    child_receipt["receipt"]["source_thread_id"] = json!("source-thread");
    child_receipt["receipt"]["turn_id"] = json!(native_turn_id);
    // A failed receipt promotion can leave Child with a committed link.
    let mut receipt_replay = request.clone();
    receipt_replay["method"] = json!("runtime.tasks.replay_fork_at_turn");
    let mut index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    let child_receipt = serde_json::to_vec(&child_receipt).unwrap();
    // A history edit can remove the alias or point it at a different turn.
    for mappings in [json!({(turn_alias):"different-native-turn"}), json!({})] {
        index["tasks"]["rekeyed-source"]["runtime_handle"]["turnIdsBySubtask"] = mappings;
        fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
        for stored in [&committed_receipt, &child_receipt] {
            fs::write(&receipt, stored).unwrap();
            let replay = handler
                .handle_runtime_rpc(receipt_replay.clone())
                .await
                .unwrap();
            assert_eq!(replay["accepted"], true, "{replay:?}");
            assert_eq!(replay["target"]["taskId"], "rekeyed-child");
            assert_eq!(replay["target"]["threadId"], "thread-1");
            assert_eq!(replay["forkOperationId"], operation_id);
            assert!(replay["transcript"].is_null());
            assert_eq!(
                read_json_lines(&log_path),
                native_calls,
                "a durable child must recover without starting a fresh native server or reading a transcript"
            );
        }
    }
    index["tasks"]["rekeyed-source"]["status"] = json!("archived");
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    for stored in [&committed_receipt, &child_receipt] {
        fs::write(&receipt, stored).unwrap();
        let archived_source = handler
            .handle_runtime_rpc(receipt_replay.clone())
            .await
            .unwrap();
        assert_eq!(archived_source["accepted"], true, "{archived_source:?}");
        assert_eq!(archived_source["target"]["threadId"], "thread-1");
        assert_eq!(read_json_lines(&log_path), native_calls);
    }

    index["tasks"]["rekeyed-source"]["status"] = json!("active");
    index["tasks"]["rekeyed-source"]["thread_id"] = json!("rebound-thread");
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    for stored in [&committed_receipt, &child_receipt] {
        fs::write(&receipt, stored).unwrap();
        let replay = handler
            .handle_runtime_rpc(receipt_replay.clone())
            .await
            .unwrap();
        assert_eq!(replay["accepted"], true, "{replay:?}");
        assert_eq!(replay["target"]["taskId"], "rekeyed-child");
        assert_eq!(replay["target"]["threadId"], "thread-1");
        assert_eq!(replay["forkOperationId"], operation_id);
    }
    // The same old address is stale for an operation that never reached the
    // executor. Keep the alias resolvable so a missing turn cannot reject it.
    index["tasks"]["rekeyed-source"]["runtime_handle"]["turnIdsBySubtask"] =
        json!({(turn_alias): native_turn_id});
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    let undispatched_id = "550e8400-e29b-41d4-a716-446655440003";
    let mut stale_replay = receipt_replay.clone();
    stale_replay["payload"]["forkOperationId"] = json!(undispatched_id);
    let undispatched = handler.handle_runtime_rpc(stale_replay).await.unwrap();
    assert_eq!(undispatched["accepted"], false);
    assert_eq!(undispatched["code"], "fork_not_dispatched");
    assert_eq!(undispatched["error"], "Fork source thread has changed");
    assert_eq!(undispatched["forkOperationId"], undispatched_id);
    assert!(!index_path
        .with_file_name(format!("fork-pending-{undispatched_id}.json"))
        .exists());
    assert_eq!(read_json_lines(&log_path), native_calls);
    index["tasks"]["rekeyed-source"]["thread_id"] = json!("source-thread");
    index["tasks"]["rekeyed-source"]["runtime_handle"]["turnIdsBySubtask"] = json!({});

    // The native child exists but its link did not persist. Its saved native
    // turn must still recover the child after the submitted alias is removed.
    let mut missing_link = index.clone();
    missing_link["tasks"]
        .as_object_mut()
        .unwrap()
        .remove("rekeyed-child");
    fs::write(&index_path, serde_json::to_vec(&missing_link).unwrap()).unwrap();
    fs::write(&receipt, &child_receipt).unwrap();
    let needs_model = handler
        .handle_runtime_rpc(receipt_replay.clone())
        .await
        .unwrap();
    assert_eq!(needs_model["code"], "fork_model_required");
    assert_eq!(read_json_lines(&log_path), native_calls);
    fs::write(&child_missing, b"").unwrap();
    let missing_child = handler
        .handle_runtime_rpc(request.clone())
        .await
        .unwrap_err();
    assert_eq!(missing_child.code, "fork_recovery_required");
    assert!(missing_child
        .message
        .contains("original reply is no longer available"));
    assert_eq!(fs::read(&receipt).unwrap(), child_receipt);
    assert_eq!(fork_count(), 1);
    fs::remove_file(&child_missing).unwrap();
    let recovered = handler.handle_runtime_rpc(request.clone()).await.unwrap();
    assert_eq!(recovered["accepted"], true, "{recovered:?}");
    assert_eq!(recovered["target"]["threadId"], "thread-1");
    let recovered_index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(
        recovered_index["tasks"][recovered["target"]["taskId"].as_str().unwrap()]["parent"]
            ["lastTurnId"],
        native_turn_id
    );
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    fs::write(&receipt, committed_receipt).unwrap();
    assert_eq!(fork_count(), 1);
    let native_calls = read_json_lines(&log_path);
    let mut invalid_keyed = request.clone();
    invalid_keyed["method"] = json!("runtime.tasks.fork_at_turn_keyed");
    invalid_keyed["payload"]
        .as_object_mut()
        .unwrap()
        .remove("forkOperationId");
    for invalid_id in [None, Some("invalid-operation")] {
        if let Some(invalid_id) = invalid_id {
            invalid_keyed["payload"]["forkOperationId"] = json!(invalid_id);
        }
        let error = handler
            .handle_runtime_rpc(invalid_keyed.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, "bad_request");
    }
    assert_eq!(read_json_lines(&log_path), native_calls);

    let mut stale_source = request.clone();
    stale_source["payload"]["forkOperationId"] = json!("550e8400-e29b-41d4-a716-446655440002");
    stale_source["payload"]["source"]["runtimeHandle"]["threadId"] = json!("stale-thread");
    let stale = handler.handle_runtime_rpc(stale_source).await.unwrap();
    assert_eq!(stale["accepted"], false);
    assert_eq!(stale["code"], "fork_not_dispatched");
    assert_eq!(fork_count(), 1);
    let mut different_intent = request.clone();
    different_intent["payload"]["title"] = json!("Another fork");
    assert!(handler
        .handle_runtime_rpc(different_intent.clone())
        .await
        .is_err());
    different_intent["payload"]["forkReceiptAckChildId"] = json!("thread-1");
    assert!(handler.handle_runtime_rpc(different_intent).await.is_err());

    let mut acknowledgement = request.clone();
    // The receipt tracks the native child, even if its local ID has changed.
    acknowledgement["payload"]["forkReceiptAckChildId"] = json!("rekeyed-child");
    assert!(handler
        .handle_runtime_rpc(acknowledgement.clone())
        .await
        .is_err());
    assert!(receipt.is_file());
    assert_eq!(fork_count(), 1);

    acknowledgement["payload"]["forkReceiptAckChildId"] = json!("thread-1");
    // An unreadable receipt must remain independent from any new intentional
    // fork. The removal-failure boundary is tested separately.
    let retained = receipt.with_extension("retained");
    fs::rename(&receipt, &retained).unwrap();
    fs::create_dir(&receipt).unwrap();
    let error = handler
        .handle_runtime_rpc(acknowledgement.clone())
        .await
        .unwrap_err();
    assert!(error.message.contains("read fork receipt"), "{error:?}");

    let next_id = "550e8400-e29b-41d4-a716-446655440001";
    let mut next = request;
    next["payload"]["forkOperationId"] = json!(next_id);
    let missing_turn = handler.handle_runtime_rpc(next.clone()).await.unwrap();
    assert_eq!(missing_turn["code"], "fork_not_dispatched");
    assert_eq!(missing_turn["forkOperationId"], next_id);
    assert_eq!(read_json_lines(&log_path), native_calls);
    next["payload"]["lastTurnId"] = json!(native_turn_id);
    let mut keyed = next.clone();
    keyed["method"] = json!("runtime.tasks.fork_at_turn_keyed");
    let result = handler.handle_runtime_rpc(keyed).await.unwrap();
    assert_eq!(result["accepted"], true);
    assert_eq!(result["forkOperationId"], next_id);
    assert_eq!(result["target"]["taskId"], "thread-2");
    assert_eq!(fork_count(), 2);
    let next_receipt = index_path.with_file_name(format!("fork-pending-{next_id}.json"));
    assert!(next_receipt.is_file());

    fs::remove_dir(&receipt).unwrap();
    fs::rename(&retained, &receipt).unwrap();
    // A post-index-write failure can leave a Child receipt. Its matching
    // parent must be durable before the acknowledgement may retire it.
    let mut child_receipt: Value = serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
    child_receipt["receipt"] = json!({
        "state": "child",
        "thread_id": "never-linked",
        "source_thread_id": "source-thread",
        "turn_id": "01a0b60e-ba6d-7582-bc98-2025c7e40015",
    });
    fs::write(&receipt, serde_json::to_vec(&child_receipt).unwrap()).unwrap();
    let mut unlinked_ack = acknowledgement.clone();
    unlinked_ack["payload"]["forkReceiptAckChildId"] = json!("never-linked");
    assert_eq!(
        handler
            .handle_runtime_rpc(unlinked_ack)
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    child_receipt["receipt"]["thread_id"] = json!("thread-1");
    child_receipt["receipt"]["source_thread_id"] = json!("different-source");
    fs::write(&receipt, serde_json::to_vec(&child_receipt).unwrap()).unwrap();
    assert_eq!(
        handler
            .handle_runtime_rpc(acknowledgement.clone())
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    child_receipt["receipt"]["source_thread_id"] = json!("source-thread");
    fs::write(&receipt, serde_json::to_vec(&child_receipt).unwrap()).unwrap();
    let before_ack = read_json_lines(&log_path);
    for method in [
        "runtime.tasks.replay_fork_at_turn",
        "runtime.tasks.fork_at_turn",
    ] {
        let mut ack = acknowledgement.clone();
        ack["method"] = json!(method);
        let ack = handler.handle_runtime_rpc(ack).await.unwrap();
        assert_eq!(ack["accepted"], true);
    }
    assert_eq!(read_json_lines(&log_path), before_ack);
    assert!(!receipt.exists());
    assert!(next_receipt.is_file());
    let next_receipt_bytes = fs::read(&next_receipt).unwrap();
    let wait_for_cleanup =
        async |events: &mut tokio::sync::broadcast::Receiver<Value>, task_id: &str, completed| {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let event = events.recv().await.unwrap();
                    if event["payload"]["taskId"] == task_id
                        && event["payload"]["data"]["archiveCleanup"]["errors"]
                            .as_array()
                            .is_some_and(|errors| errors.is_empty() == completed)
                    {
                        break event;
                    }
                }
            })
            .await
            .expect("background cleanup must report its outcome")
        };
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        restart_binary.display().to_string(),
        event_tx,
    );
    // The default instance reports this child absent. The named instance
    // still has its exact native index row and cannot confirm deletion.
    let rollout = named_home.join("thread-2.jsonl");
    write_codex_state_db_thread(
        &named_home,
        CodexStateDbThread {
            id: "thread-2",
            cwd: workspace.to_str().unwrap(),
            title: "Fork to remove",
            preview: "",
            rollout_path: rollout.to_str().unwrap(),
            created_at_ms: 1780000000000,
            updated_at_ms: 1780000060000,
            archived: false,
        },
    );
    let rename = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rename",
            "payload": {"taskId": "thread-2", "workspacePath": workspace, "title": "Named fork"},
        }))
        .await
        .unwrap();
    assert_eq!(rename["accepted"], true, "{rename:?}");
    let index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(index["tasks"]["thread-2"]["title"], "Named fork");
    assert!(read_json_lines(&log_path).iter().any(|call| {
        call["method"] == "thread/name/set"
            && call["params"]["threadId"] == "thread-2"
            && call["params"]["name"] == "Named fork"
    }));
    fs::write(&delete_blocked, b"").unwrap();
    let journal_lock = index_path.with_file_name("index.json.fork-deletions.writer.lock");
    fs::write(
        &delete_journal_fault,
        journal_lock.as_os_str().as_encoded_bytes(),
    )
    .unwrap();
    for method in [
        "runtime.tasks.archive",
        "runtime.archived_conversations.unarchive",
        "runtime.tasks.archive",
        "runtime.archived_conversations.delete",
    ] {
        let result = handler
            .handle_runtime_rpc(json!({
                "method": method,
                "payload": {"taskId": "thread-2", "workspacePath": workspace},
            }))
            .await
            .unwrap();
        assert_eq!(result["accepted"], true, "{method}: {result:?}");
    }
    let event = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
    assert!(event["payload"]["data"]["archiveCleanup"]["errors"][0]
        .as_str()
        .is_some_and(|error| error.contains("original Codex Home")));
    assert!(event["payload"]["data"]["archiveCleanup"]["errors"][1]
        .as_str()
        .is_some_and(|error| error.contains("lock archived fork deletion journal")));
    fs::remove_dir(&journal_lock).unwrap();
    let restored = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
    assert_eq!(
        restored["payload"]["data"]["archiveCleanup"]["errors"],
        json!([event["payload"]["data"]["archiveCleanup"]["errors"][0]])
    );
    let archived = handler
        .handle_runtime_rpc(json!({"method": "runtime.archived_conversations.list", "payload": {}}))
        .await
        .unwrap();
    assert!(archived["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == "thread-2"));
    assert_eq!(fs::read(&next_receipt).unwrap(), next_receipt_bytes);
    {
        let _invalid_home = EnvGuard::set("WEGENT_WORKBENCH_HOME", "invalid-relative-home");
        let rejected = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.archived_conversations.delete",
                "payload": {"taskId": "thread-2", "workspacePath": workspace},
            }))
            .await
            .unwrap();
        assert_eq!(rejected["accepted"], false, "{rejected:?}");
        assert_eq!(rejected["error"], "Named Agent Home identity is incomplete");
        let index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
        assert!(index["deleted_archived_task_ids"].get("thread-2").is_none());
        assert!(!index_path
            .with_file_name("index.json.fork-deletions")
            .join(format!("{next_id}.json"))
            .exists());
    }
    fs::remove_file(&delete_blocked).unwrap();

    // A successful native cleanup followed by an unreadable receipt must
    // keep the deleted child hidden until the local writes can be retried.
    fs::write(
        &delete_receipt_fault,
        next_receipt.as_os_str().as_encoded_bytes(),
    )
    .unwrap();
    let result = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.archived_conversations.delete",
            "payload": {"taskId": "thread-2", "workspacePath": workspace},
        }))
        .await
        .unwrap();
    assert_eq!(result["accepted"], true, "{result:?}");
    let event = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
    assert!(event["payload"]["data"]["archiveCleanup"]["errors"][0]
        .as_str()
        .is_some_and(|error| error.contains("read fork receipt")));
    let interrupted: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(interrupted["tasks"]["thread-2"]["archived"], true);
    assert!(interrupted["deleted_archived_task_ids"]["thread-2"].is_number());
    let delete_count = || {
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "thread/delete")
            .count()
    };
    assert_eq!(delete_count(), 2);
    fs::remove_dir(&next_receipt).unwrap();
    fs::write(&next_receipt, next_receipt_bytes).unwrap();
    wait_for_cleanup(&mut event_rx, "thread-2", true).await;
    assert_eq!(delete_count(), 2, "only the local writes may be retried");
    let cleaned_bytes = fs::read(&next_receipt).unwrap();
    let cleaned: Value = serde_json::from_slice(&cleaned_bytes).unwrap();
    assert_eq!(cleaned["receipt"]["state"], "cleanup_finished");
    let retained_index = index_path.with_extension("retained");
    fs::rename(&index_path, &retained_index).unwrap();
    assert!(handler.handle_runtime_rpc(next.clone()).await.is_err());
    assert_eq!(fs::read(&next_receipt).unwrap(), cleaned_bytes);
    fs::rename(&retained_index, &index_path).unwrap();
    drop(handler);

    // Simulate a process stopping after recording native success but before
    // replacing the index. A transient receipt read error at startup must
    // leave the row hidden and retry reading before considering native cleanup.
    fs::write(&index_path, serde_json::to_vec(&interrupted).unwrap()).unwrap();
    fs::write(&delete_blocked, b"").unwrap();
    let retained_receipt = next_receipt.with_extension("retained");
    fs::rename(&next_receipt, &retained_receipt).unwrap();
    fs::create_dir(&next_receipt).unwrap();
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        restart_binary.display().to_string(),
        event_tx,
    );
    let event = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
    assert!(event["payload"]["data"]["archiveCleanup"]["errors"][0]
        .as_str()
        .is_some_and(|error| error.contains("read fork receipt")));
    assert_eq!(delete_count(), 2);
    let archived = handler
        .handle_runtime_rpc(json!({"method": "runtime.archived_conversations.list", "payload": {}}))
        .await
        .unwrap();
    assert!(!archived["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == "thread-2"));
    fs::remove_dir(&next_receipt).unwrap();
    fs::rename(&retained_receipt, &next_receipt).unwrap();
    wait_for_cleanup(&mut event_rx, "thread-2", true).await;
    assert_eq!(delete_count(), 2, "startup must not replay native cleanup");
    assert_eq!(fs::read(&next_receipt).unwrap(), cleaned_bytes);
    let index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert!(index["tasks"].get("thread-2").is_none());
    drop(handler);

    // Exercise startup and explicit re-marking in separate fresh runtimes.
    // In both cases the worker must inspect the unreadable receipt before it
    // gets repaired, even after the ordinary deletion marker has expired.
    let mut expired = interrupted;
    expired["deleted_archived_task_ids"]["thread-2"] = json!(1);
    let recover = |remark| {
        let binary = restart_binary.clone();
        let workspace = workspace.clone();
        let index_path = index_path.clone();
        let next_receipt = next_receipt.clone();
        let retained_receipt = retained_receipt.clone();
        let log_path = log_path.clone();
        let expired = expired.clone();
        let cleaned_bytes = cleaned_bytes.clone();
        tokio::task::spawn_blocking(move || {
            fs::write(&index_path, serde_json::to_vec(&expired).unwrap()).unwrap();
            fs::rename(&next_receipt, &retained_receipt).unwrap();
            fs::create_dir(&next_receipt).unwrap();
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
                    let handler = RuntimeWorkRpcHandler::with_event_sender(
                        "device-1",
                        binary.display().to_string(),
                        event_tx,
                    );
                    let event = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
                    assert!(
                        event["payload"]["data"]["archiveCleanup"]["errors"][0]
                            .as_str()
                            .is_some_and(|error| error.contains("read fork receipt")),
                        "{event:?}"
                    );
                    let delete_count = || {
                        read_json_lines(&log_path)
                            .iter()
                            .filter(|call| call["method"] == "thread/delete")
                            .count()
                    };
                    assert_eq!(delete_count(), 2);
                    if remark {
                        let result = handler
                            .handle_runtime_rpc(json!({
                                "method": "runtime.archived_conversations.delete",
                                "payload": {"taskId": "thread-2", "workspacePath": workspace},
                            }))
                            .await
                            .unwrap();
                        assert_eq!(result["accepted"], true, "{result:?}");
                        let archived = handler
                            .handle_runtime_rpc(json!({
                                "method": "runtime.archived_conversations.list", "payload": {},
                            }))
                            .await
                            .unwrap();
                        assert!(!archived["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|item| item["taskId"] == "thread-2"));
                    } else {
                        let writer = index_path.with_file_name("index.json.writer.lock");
                        fs::remove_file(&writer).unwrap();
                        fs::create_dir(&writer).unwrap();
                    }
                    fs::remove_dir(&next_receipt).unwrap();
                    fs::rename(&retained_receipt, &next_receipt).unwrap();
                    if !remark {
                        let event = wait_for_cleanup(&mut event_rx, "thread-2", false).await;
                        assert!(
                            event["payload"]["data"]["archiveCleanup"]["errors"][0]
                                .as_str()
                                .is_some_and(|error| error.contains("index writer lock")),
                            "{event:?}"
                        );
                        fs::remove_dir(index_path.with_file_name("index.json.writer.lock"))
                            .unwrap();
                    }
                    wait_for_cleanup(&mut event_rx, "thread-2", true).await;
                    assert_eq!(
                        delete_count(),
                        2,
                        "recovery must not replay completed native cleanup"
                    );
                    let index: Value =
                        serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
                    assert!(index["tasks"].get("thread-2").is_none());
                    assert_eq!(fs::read(&next_receipt).unwrap(), cleaned_bytes);
                });
        })
    };
    recover(false).await.unwrap();
    recover(true).await.unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", restart_binary.display().to_string());
    for _ in 0..2 {
        let deleted = handler.handle_runtime_rpc(next.clone()).await.unwrap();
        assert_eq!(deleted["accepted"], false);
        assert_eq!(deleted["code"], "fork_child_deleted");
        assert_eq!(deleted["forkOperationId"], next_id);
        assert_eq!(deleted["target"]["threadId"], "thread-2");
        assert!(
            next_receipt.is_file(),
            "a lost terminal response remains recoverable"
        );
        let retained: Value = serde_json::from_slice(&fs::read(&next_receipt).unwrap()).unwrap();
        assert_eq!(retained["receipt"]["state"], "deleted");
        assert_eq!(fork_count(), 2);
    }
    next["payload"]["forkReceiptAckChildId"] = json!("thread-2");
    assert_eq!(
        handler.handle_runtime_rpc(next).await.unwrap()["accepted"],
        true
    );
    assert!(!next_receipt.exists());
    assert_eq!(fork_count(), 2);

    // The first fork was already acknowledged. A receipt read failure blocks
    // native deletion, but the accepted deletion must survive a restart and
    // tombstone expiry. The resumed native delete will hit an index fault.
    drop(handler);
    fs::remove_file(&delete_blocked).unwrap();
    fs::create_dir(&receipt).unwrap();
    fs::write(&expected_archived_thread, b"thread-1").unwrap();
    let writer_lock = index_path.with_file_name("index.json.writer.lock");
    fs::write(
        &delete_writer_fault,
        writer_lock.as_os_str().as_encoded_bytes(),
    )
    .unwrap();
    let first_child_id = "rekeyed-child";
    let deletion_binary = restart_binary.clone();
    let deletion_workspace = workspace.clone();
    tokio::task::spawn_blocking(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
                let handler = RuntimeWorkRpcHandler::with_event_sender(
                    "device-1",
                    deletion_binary.display().to_string(),
                    event_tx,
                );
                for method in ["runtime.tasks.archive", "runtime.archived_conversations.delete"] {
                    let result = handler
                        .handle_runtime_rpc(json!({
                            "method": method,
                            "payload": {"taskId": first_child_id, "workspacePath": deletion_workspace},
                        }))
                        .await
                        .unwrap();
                    assert_eq!(result["accepted"], true, "{method}: {result:?}");
                }
                let event = wait_for_cleanup(&mut event_rx, first_child_id, false).await;
                assert!(event["payload"]["data"]["archiveCleanup"]["errors"][0]
                    .as_str()
                    .is_some_and(|error| error.contains("read fork receipt")), "{event:?}");
            });
    })
    .await
    .unwrap();
    assert_eq!(delete_count(), 2);
    let mut interrupted: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    interrupted["deleted_archived_task_ids"][first_child_id] = json!(1);
    interrupted["deleted_archived_task_ids"]["thread-1"] = json!(1);
    fs::write(&index_path, serde_json::to_vec(&interrupted).unwrap()).unwrap();
    fs::remove_dir(&receipt).unwrap();

    let cleanup_path = index_path
        .with_file_name("index.json.fork-deletions")
        .join(format!("{operation_id}.json"));
    {
        let _invalid_home = EnvGuard::set("WEGENT_WORKBENCH_HOME", "invalid-relative-home");
        let blocked_binary = restart_binary.clone();
        tokio::task::spawn_blocking(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
                    let _handler = RuntimeWorkRpcHandler::with_event_sender(
                        "device-1",
                        blocked_binary.display().to_string(),
                        event_tx,
                    );
                    let error = wait_for_cleanup(&mut event_rx, first_child_id, false).await;
                    assert_eq!(
                        error["payload"]["data"]["archiveCleanup"]["errors"][0],
                        "Named Agent Home identity is incomplete"
                    );
                });
        })
        .await
        .unwrap();
        let pending: Value = serde_json::from_slice(&fs::read(&cleanup_path).unwrap()).unwrap();
        assert_eq!(pending["finished"], false);
        assert_eq!(pending["cancelled"], false);
        assert_eq!(delete_count(), 2, "invalid Home must not dispatch");
    }
    fs::write(&delete_disconnect, b"").unwrap();
    let resumed_cleanup_path = cleanup_path.clone();
    let resumed_binary = restart_binary.clone();
    tokio::task::spawn_blocking(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
                let _handler = RuntimeWorkRpcHandler::with_event_sender(
                    "device-1",
                    resumed_binary.display().to_string(),
                    event_tx,
                );
                let unknown = wait_for_cleanup(&mut event_rx, first_child_id, false).await;
                assert!(
                    unknown["payload"]["data"]["archiveCleanup"]["errors"][0]
                        .as_str()
                        .is_some_and(|error| error.contains("app-server")),
                    "{unknown:?}"
                );
                assert!(
                    resumed_cleanup_path.is_file(),
                    "disconnect must retain the intent"
                );
                let event = wait_for_cleanup(&mut event_rx, first_child_id, false).await;
                assert!(
                    event["payload"]["data"]["archiveCleanup"]["errors"][0]
                        .as_str()
                        .is_some_and(|error| error.contains("index writer lock")),
                    "{event:?}"
                );
            });
    })
    .await
    .unwrap();
    assert_eq!(
        delete_count(),
        4,
        "a durable deletion intent survives tombstone expiry and a disconnected result"
    );
    assert!(
        !receipt.exists(),
        "archive cleanup must not recreate the fork receipt"
    );
    let cleanup: Value = serde_json::from_slice(&fs::read(&cleanup_path).unwrap()).unwrap();
    assert_eq!(cleanup["thread_id"], "thread-1");
    assert_eq!(cleanup["finished"], true);
    let mut index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(index["tasks"][first_child_id]["archived"], true);
    assert_eq!(cleanup["parent"], index["tasks"][first_child_id]["parent"]);
    index["deleted_archived_task_ids"][first_child_id] = json!(1);
    index["deleted_archived_task_ids"]["thread-1"] = json!(1);
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    fs::remove_dir(&writer_lock).unwrap();
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(64);
    let _restarted = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        restart_binary.display().to_string(),
        event_tx,
    );
    wait_for_cleanup(&mut event_rx, first_child_id, true).await;
    let index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert!(index["tasks"].get(first_child_id).is_none());
    assert_eq!(
        delete_count(),
        4,
        "startup must not delete the native child again"
    );
    assert!(
        !cleanup_path.exists(),
        "durable local absence retires cleanup proof"
    );
}

#[tokio::test]
async fn app_runtime_fork_requires_exact_confirmation_for_unknown_native_outcome() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workspace_root = EnvGuard::set("WORKSPACE_ROOT", root.path().to_str().unwrap());
    let executor_home = root.path().join("executor");
    let codex_home = root.path().join("codex");
    let workspace = root.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let _direct_codex_home = EnvGuard::set("CODEX_HOME", codex_home.to_str().unwrap());
    let _codex_sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", codex_home.to_str().unwrap());
    let _no_managed_auth = EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false");
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "2");
    let index_path = executor_home.join("runtime-work/index.json");
    fs::create_dir_all(index_path.parent().unwrap()).unwrap();
    fs::write(
        &index_path,
        serde_json::to_vec(&json!({
            "version":1, "tasks":{"source-thread":{
                "local_task_id":"source-thread", "thread_id":"source-thread",
                "workspace_path":workspace, "title":"Source", "runtime":"codex", "continuable":true
            }}
        }))
        .unwrap(),
    )
    .unwrap();
    let log_path = root.path().join("codex.jsonl");
    let binary = root.path().join("fake-codex.sh");
    fs::rename(write_fake_codex(&log_path), &binary).unwrap();
    set_fake_codex_incrementing_forks(&binary);
    let mut script = fs::read_to_string(&binary).unwrap();
    let branch = script.find("    *'\"method\":\"thread/read\"'*)").unwrap();
    let start = branch + script[branch..].find('\n').unwrap() + 1;
    let end = branch + script[branch..].find("      ;;").unwrap();
    let read_response =
        script[start..end].replace(r#""id":"thread-1""#, r#""id":"'"$thread_id"'""#);
    script.replace_range(
        start..end,
        &format!(
            r#"      thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
{read_response}"#
        ),
    );
    let startup = r#"      if [ -f "$LOG_PATH.fail-startup" ]; then
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"startup failed"}}'
        continue
      fi
"#;
    let ambiguous = r#"      if [ "$(grep -c '"method":"thread/fork"' "$LOG_PATH")" -eq 1 ] || [ -f "$LOG_PATH.fail-next-fork" ]; then
        rm -f "$LOG_PATH.fail-next-fork"
        printf '%s\n' '{"id":'"$request_id"',"error":{"message":"native outcome unknown"}}'
        continue
      fi
"#;
    // The transcript read occurs after the index mutation, before receipt retirement.
    let unlink_failure = r#"      if [ -f "$LOG_PATH.fail-retire" ]; then
        rm "$LOG_PATH.fail-retire"
        for receipt in "$(dirname "$LOG_PATH")"/executor/runtime-work/fork-pending-*.json; do
          mv "$receipt" "$receipt.retained" && mkdir "$receipt"
        done
      fi
"#;
    fs::write(
        &binary,
        script
            .replace(
                "    *'\"method\":\"initialize\"'*)\n",
                &format!("    *'\"method\":\"initialize\"'*)\n{startup}"),
            )
            .replace(
                "    *'\"method\":\"thread/fork\"'*)\n",
                &format!("    *'\"method\":\"thread/fork\"'*)\n{ambiguous}"),
            )
            .replace(
                "    *'\"method\":\"thread/timeline/list\"'*)\n",
                &format!("    *'\"method\":\"thread/timeline/list\"'*)\n{unlink_failure}"),
            ),
    )
    .unwrap();
    let request = json!({
        "method": "runtime.tasks.fork_at_turn",
        "payload": {
            "taskId": "source-thread", "workspacePath": workspace,
            "runtimeHandle": {"threadId": "source-thread"},
            "lastTurnId": "01a0b60e-ba6d-7582-bc98-2025c7e40015"
        }
    });
    let fork_count = || {
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count()
    };
    let receipts = || {
        fs::read_dir(index_path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name().is_some_and(|name| {
                    name.to_string_lossy().starts_with("fork-pending-")
                        && name.to_string_lossy().ends_with(".json")
                })
            })
            .collect::<Vec<_>>()
    };

    let startup_marker = format!("{}.fail-startup", log_path.display());
    fs::write(&startup_marker, "").unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    let operation_id = "550e8400-e29b-41d4-a716-446655440004";
    let mut replay = request.clone();
    replay["payload"]["forkOperationId"] = json!(operation_id);
    for invalid in [json!("true"), Value::Null] {
        let mut malformed = replay.clone();
        malformed["payload"]["forkReceiptAckAbandoned"] = invalid;
        let rejected = handler.handle_runtime_rpc(malformed).await.unwrap_err();
        assert_eq!(rejected.code, "bad_request");
        assert_eq!(
            rejected.message,
            "forkReceiptAckAbandoned must be a boolean"
        );
    }
    replay["method"] = json!("runtime.tasks.replay_fork_at_turn");
    let no_receipt = handler.handle_runtime_rpc(replay.clone()).await.unwrap();
    assert_eq!(no_receipt["accepted"], false);
    assert_eq!(no_receipt["code"], "fork_receipt_missing");
    assert_eq!(no_receipt["forkOperationId"], operation_id);

    replay["payload"]["lastTurnId"] = json!("missing-turn");
    let not_dispatched = handler.handle_runtime_rpc(replay).await.unwrap();
    assert_eq!(not_dispatched["accepted"], false);
    assert_eq!(not_dispatched["code"], "fork_not_dispatched");
    assert_eq!(not_dispatched["forkOperationId"], operation_id);
    assert!(
        !log_path.exists(),
        "neither probe should start the native server"
    );
    assert!(receipts().is_empty());

    let first = handler.handle_runtime_rpc(request.clone()).await.unwrap();
    assert_eq!(first["accepted"], false);
    assert!(first["forkRecoveryToken"].is_null());
    assert_eq!(fork_count(), 0);
    assert!(
        receipts().is_empty(),
        "pre-dispatch failure must not create ambiguity"
    );
    fs::remove_file(startup_marker).unwrap();
    let unknown = handler.handle_runtime_rpc(request.clone()).await.unwrap();
    assert_eq!(unknown["code"], "fork_recovery_required");
    let token = unknown["forkRecoveryToken"].as_str().unwrap();
    assert_eq!(fork_count(), 1);
    let receipt = receipts().pop().unwrap();
    // A new handler must read the same persisted attempt instead of dispatching.
    let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    let repeated = handler.handle_runtime_rpc(request.clone()).await.unwrap();
    assert_eq!(repeated["forkRecoveryToken"], token);
    let mut confirmed = request.clone();
    confirmed["payload"]["forkRecoveryToken"] = json!("stale-token");
    assert!(handler.handle_runtime_rpc(confirmed.clone()).await.is_err());
    assert_eq!(fork_count(), 1);

    confirmed["payload"]["forkRecoveryToken"] = json!(token);
    confirmed["payload"]["forkReceiptAckAbandoned"] = json!(false);
    confirmed["payload"]["forkRecoveryAbandon"] = json!(false);
    fs::write(format!("{}.fail-retire", log_path.display()), "").unwrap();
    let result = handler.handle_runtime_rpc(confirmed.clone()).await.unwrap();
    assert_eq!(result["accepted"], true);
    assert_eq!(result["target"]["taskId"], "thread-2");
    assert!(result["setupError"]
        .as_str()
        .unwrap()
        .contains("retire fork receipt"));
    assert_eq!(fork_count(), 2);
    let persisted: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(
        persisted["tasks"]["thread-2"]["parent"]["threadId"],
        "source-thread"
    );

    // Restore the retained receipt, then verify successful reuse and retirement.
    fs::remove_dir(&receipt).unwrap();
    fs::rename(format!("{}.retained", receipt.display()), &receipt).unwrap();
    assert!(handler.handle_runtime_rpc(confirmed).await.is_err());
    assert_eq!(fork_count(), 2);
    let replay = handler.handle_runtime_rpc(request).await.unwrap();
    assert_eq!(replay["accepted"], true);
    assert_eq!(replay["target"]["taskId"], "thread-2");
    assert_eq!(fork_count(), 2);
    assert!(receipts().is_empty());

    let alias = "reply-before-history-edit";
    let native_turn = "01a0b60e-ba6d-7582-bc98-2025c7e40015";
    let mut index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    let set_alias = |index: &mut Value, mapping: Value| {
        index["tasks"]["source-thread"]["runtime_handle"]["turnIdsBySubtask"] = mapping;
        fs::write(&index_path, serde_json::to_vec(index).unwrap()).unwrap();
    };
    set_alias(&mut index, json!({(alias):native_turn}));
    let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    let mut fork = json!({
        "method": "runtime.tasks.fork_at_turn",
        "payload": {
            "taskId": "source-thread", "workspacePath": workspace,
            "lastTurnId": alias, "forkOperationId": operation_id,
        }
    });
    fs::write(format!("{}.fail-next-fork", log_path.display()), "").unwrap();
    let unknown = handler.handle_runtime_rpc(fork.clone()).await.unwrap();
    assert_eq!(unknown["code"], "fork_recovery_required");
    assert_eq!(unknown["forkOperationId"], operation_id);
    assert_eq!(fork_count(), 3);
    let token = unknown["forkRecoveryToken"].as_str().unwrap();
    let receipt = receipts().pop().unwrap();
    let native_calls = read_json_lines(&log_path);
    fork["method"] = json!("runtime.tasks.replay_fork_at_turn");

    // A legacy Creating receipt lacks a saved native turn. Older imported
    // opaque IDs may appear only as values, so defer checking those until confirmation.
    let saved_receipt = fs::read(&receipt).unwrap();
    let mut legacy_receipt: Value = serde_json::from_slice(&saved_receipt).unwrap();
    legacy_receipt["receipt"]
        .as_object_mut()
        .unwrap()
        .remove("turn_id");
    fs::write(&receipt, serde_json::to_vec(&legacy_receipt).unwrap()).unwrap();
    for (mapping, confirmed_code) in [
        (json!({"imported-reply":alias}), "fork_model_required"),
        (
            json!({"other-reply":"a-different-opaque-native-turn"}),
            "fork_recovery_turn_unavailable",
        ),
    ] {
        set_alias(&mut index, mapping);
        let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
        let prompt = handler.handle_runtime_rpc(fork.clone()).await.unwrap();
        assert_eq!(prompt["code"], "fork_recovery_required");
        assert_eq!(prompt["forkRecoveryToken"], token);
        let mut confirm = fork.clone();
        confirm["payload"]["forkRecoveryToken"] = json!(token);
        let confirmed = handler.handle_runtime_rpc(confirm).await.unwrap();
        assert_eq!(confirmed["code"], confirmed_code);
        assert_eq!(confirmed["forkOperationId"], operation_id);
        assert_eq!(read_json_lines(&log_path), native_calls);
        assert!(receipt.is_file());
    }
    fs::write(&receipt, saved_receipt).unwrap();

    for mapping in [json!({(alias):"remapped-native-turn"}), json!({})] {
        set_alias(&mut index, mapping);
        let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
        let unavailable = handler.handle_runtime_rpc(fork.clone()).await.unwrap();
        assert_eq!(unavailable["code"], "fork_recovery_turn_unavailable");
        assert_eq!(unavailable["forkRecoveryToken"], token);
        assert_eq!(unavailable["forkOperationId"], operation_id);
        let mut confirm = fork.clone();
        confirm["payload"]["forkRecoveryToken"] = json!(token);
        let unavailable = handler.handle_runtime_rpc(confirm.clone()).await.unwrap();
        assert_eq!(unavailable["code"], "fork_recovery_turn_unavailable");
        confirm["payload"]["forkRecoveryAbandon"] = json!(true);
        confirm["payload"]["forkRecoveryToken"] = json!("stale-token");
        assert!(handler.handle_runtime_rpc(confirm).await.is_err());
        assert_eq!(read_json_lines(&log_path), native_calls);
        assert!(receipt.is_file());
    }

    // The chosen action must still close without dispatch if the original
    // turn comes back while the confirmation dialog is open.
    set_alias(&mut index, json!({(alias):native_turn}));
    let handler = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    let mut close = fork.clone();
    close["payload"]["forkRecoveryToken"] = json!(token);
    for invalid in [json!("true"), Value::Null] {
        let mut malformed = close.clone();
        malformed["method"] = json!("runtime.tasks.fork_at_turn");
        malformed["payload"]["forkRecoveryAbandon"] = invalid;
        let rejected = handler.handle_runtime_rpc(malformed).await.unwrap_err();
        assert_eq!(rejected.code, "bad_request");
        assert_eq!(rejected.message, "forkRecoveryAbandon must be a boolean");
        assert_eq!(read_json_lines(&log_path), native_calls);
        assert!(receipt.is_file());
    }
    close["payload"]["forkRecoveryAbandon"] = json!(true);
    let terminal = handler.handle_runtime_rpc(close).await.unwrap();
    assert_eq!(terminal["accepted"], false);
    assert_eq!(terminal["code"], "fork_recovery_abandoned");
    assert_eq!(terminal["forkOperationId"], operation_id);
    assert!(receipt.is_file());

    // If the close response is lost, replay still returns the same terminal
    // outcome without starting a new fork. Only the matching ACK retires it.
    let restarted = RuntimeWorkRpcHandler::new("device-1", binary.display().to_string());
    assert_eq!(
        restarted.handle_runtime_rpc(fork.clone()).await.unwrap(),
        terminal
    );
    fork["method"] = json!("runtime.tasks.replay_fork_at_turn");
    fork["payload"]["forkReceiptAckAbandoned"] = json!(true);
    assert_eq!(
        restarted.handle_runtime_rpc(fork).await.unwrap()["accepted"],
        true
    );
    assert!(receipts().is_empty());
    assert_eq!(read_json_lines(&log_path), native_calls);
}

fn set_fake_codex_incrementing_forks(path: &Path) {
    let mut script = fs::read_to_string(path).unwrap();
    let branch = script.find("    *'\"method\":\"thread/fork\"'*)").unwrap();
    let start = branch + script[branch..].find('\n').unwrap() + 1;
    let end = branch + script[branch..].find("      ;;").unwrap();
    script.replace_range(
        start..end,
        r#"      fork_count=$(grep -c '"method":"thread/fork"' "$LOG_PATH")
      printf '%s\n' '{"id":'"$request_id"',"result":{"thread":{"id":"thread-'"$fork_count"'","historyMode":"paginated","turns":[]}}}'
"#,
    );
    fs::write(path, script).unwrap();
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
