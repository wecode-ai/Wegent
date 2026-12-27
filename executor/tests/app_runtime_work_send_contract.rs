// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use rusqlite::Connection;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, Mutex as AsyncMutex, OwnedMutexGuard};
use wegent_executor::{
    agents::{
        run_codex_app_server_turn_with_cancel, CodexAppServerClient, CodexAppServerTurnOptions,
    },
    local::app_ipc::{LocalEndpointRole, RuntimeWorkHandler},
    protocol::ExecutionRequest,
    runner::ExecutionOutcome,
    runtime_work::RuntimeWorkRpcHandler,
};

#[path = "support/runtime_side_source_contract.rs"]
mod runtime_side_source_contract;

#[path = "support/runtime_compaction_context.rs"]
mod runtime_compaction_context;

#[path = "support/runtime_task_project_move.rs"]
mod runtime_task_project_move;

#[cfg(unix)]
#[path = "support/runtime_model_query_activation.rs"]
mod runtime_model_query_activation;

#[cfg(unix)]
#[path = "support/runtime_capability_startup.rs"]
mod runtime_capability_startup;

#[cfg(unix)]
#[path = "support/runtime_temporary_chat_persistence.rs"]
mod runtime_temporary_chat_persistence;

struct EnvLockGuard {
    // Restore the environment before deleting fixtures and releasing the lock.
    _environment: Vec<EnvGuard>,
    _root: tempfile::TempDir,
    _guard: OwnedMutexGuard<()>,
}

async fn env_lock() -> EnvLockGuard {
    static LOCK: OnceLock<Arc<AsyncMutex<()>>> = OnceLock::new();
    let guard = LOCK
        .get_or_init(|| Arc::new(AsyncMutex::new(())))
        .clone()
        .lock_owned()
        .await;
    let root = tempfile::tempdir().unwrap();
    let mut environment = Vec::new();
    for (key, directory) in [
        ("HOME", "home"),
        ("CODEX_HOME", "codex"),
        ("WEGENT_EXECUTOR_HOME", "executor"),
        ("WEGENT_WORKBENCH_HOME", "workbench"),
        ("WEGENT_CAPABILITIES_HOME", "capabilities"),
    ] {
        let path = root.path().join(directory);
        fs::create_dir_all(&path).unwrap();
        environment.push(EnvGuard::set(key, path.to_str().unwrap()));
    }
    environment.push(EnvGuard::remove("WEGENT_CODEX_HOME"));
    environment.push(EnvGuard::remove("CODEX_SQLITE_HOME"));
    environment.push(EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "false"));
    EnvLockGuard {
        _environment: environment,
        _root: root,
        _guard: guard,
    }
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn remove(key: &'static str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::remove_var(key);
        Self { key, previous }
    }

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

fn codex_execution_request(prompt: &str, workspace_path: &str, model_id: &str) -> Value {
    execution_request_with_model_config(
        prompt,
        workspace_path,
        json!({
            "model": "openai",
            "model_id": model_id,
            "api_format": "responses",
            "protocol": "openai-responses"
        }),
    )
}

fn execution_request_with_model_config(
    prompt: &str,
    workspace_path: &str,
    model_config: Value,
) -> Value {
    json!({
        "task_id": 1001,
        "subtask_id": 2001,
        "prompt": prompt,
        "project_workspace_path": workspace_path,
        "bot": [{"shell_type": "ClaudeCode"}],
        "model_config": model_config
    })
}

fn seed_persisted_runtime_task(executor_home: &Path, local_task_id: &str, thread_id: &str) {
    seed_persisted_runtime_task_at_workspace(
        executor_home,
        local_task_id,
        thread_id,
        "/tmp/project",
    )
}

fn seed_persisted_runtime_task_at_workspace(
    executor_home: &Path,
    local_task_id: &str,
    thread_id: &str,
    workspace_path: &str,
) {
    seed_runtime_task(
        executor_home,
        local_task_id,
        thread_id,
        workspace_path,
        json!({"threadId": thread_id}),
        false,
    );
}

fn seed_runtime_task(
    executor_home: &Path,
    local_task_id: &str,
    thread_id: &str,
    workspace_path: &str,
    runtime_handle: Value,
    ephemeral: bool,
) {
    let index_path = executor_home.join("runtime-work").join("index.json");
    fs::create_dir_all(index_path.parent().unwrap()).unwrap();
    fs::write(
        index_path,
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "tasks": {
                local_task_id: {
                    "local_task_id": local_task_id,
                    "thread_id": thread_id,
                    "workspace_path": workspace_path,
                    "title": "Persisted runtime task",
                    "runtime": "codex",
                    "status": "active",
                    "running": false,
                    "continuable": true,
                    "ephemeral": ephemeral,
                    "created_at": 1780000000000_i64,
                    "updated_at": 1780000060000_i64,
                    "runtime_handle": runtime_handle,
                    "parent": null
                }
            },
            "workspaces": {}
        }))
        .unwrap(),
    )
    .unwrap();
}

struct TestHoldFile {
    path: PathBuf,
}

impl TestHoldFile {
    fn create(path: PathBuf) -> Self {
        fs::write(&path, "").unwrap();
        Self { path }
    }

    fn release(self) {
        fs::remove_file(&self.path).unwrap();
    }
}

impl Drop for TestHoldFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn turn_start_input_text(call: &Value) -> String {
    call["params"]["input"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "text")
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn runtime_task_forwards_all_local_project_roots_to_codex() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-multi-root-home", "dir")
            .display()
            .to_string(),
    );
    let codex_home = temp_path("runtime-multi-root-codex-home", "dir");
    let _codex_home = EnvGuard::set("CODEX_HOME", &codex_home.display().to_string());
    let first_root = temp_path("runtime-multi-root-web", "dir");
    let second_root = temp_path("runtime-multi-root-api", "dir");
    fs::create_dir_all(&first_root).unwrap();
    fs::create_dir_all(&second_root).unwrap();
    let first_root = first_root.display().to_string();
    let second_root = second_root.display().to_string();
    let log_path = temp_path("runtime-multi-root-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());
    let project_response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.projects.upsert_local",
            "payload": {
                "runtime": "codex",
                "projectKey": "product",
                "name": "Product",
                "roots": [first_root, second_root]
            }
        }))
        .await
        .expect("local project should be persisted");
    assert_eq!(project_response["accepted"], true);

    let mut execution_request =
        codex_execution_request("inspect both folders", &first_root, "gpt-5.5");
    execution_request["runtime_project_key"] = json!("product");
    execution_request["runtime_project_name"] = json!("Product");

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-multi-root",
                "workspacePath": first_root,
                "message": "inspect both folders",
                "runtimeProjectKey": "product",
                "runtimeProjectName": "Product",
                "executionRequest": execution_request
            }
        }))
        .await
        .expect("task should be accepted");
    assert_eq!(created["accepted"], true);
    wait_for_turn_count(&log_path, 1).await;

    let calls = read_json_lines(&log_path);
    for method in ["thread/start", "turn/start"] {
        let call = calls
            .iter()
            .find(|call| call["method"] == method)
            .unwrap_or_else(|| panic!("{method} should be recorded"));
        assert_eq!(
            call["params"]["runtimeWorkspaceRoots"],
            json!([first_root, second_root])
        );
    }
    let thread_start = calls
        .iter()
        .find(|call| call["method"] == "thread/start")
        .expect("thread/start should be recorded");
    assert_eq!(thread_start["params"]["historyMode"], "paginated");
    assert!(
        calls.iter().all(|call| call["method"] != "thread/name/set"),
        "new paginated threads must not use the unsupported legacy name mutation"
    );

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {"runtime": "codex"}
        }))
        .await
        .expect("multi-root task should remain listed");
    let product_workspaces = listed["workspaces"]
        .as_array()
        .map(|workspaces| {
            workspaces
                .iter()
                .filter(|workspace| workspace["projectKey"] == "product")
                .collect::<Vec<_>>()
        })
        .expect("workspace list should be present");
    assert_eq!(product_workspaces.len(), 1);
    assert_eq!(
        product_workspaces[0]["projectRoots"],
        json!([first_root, second_root])
    );
    assert_eq!(
        product_workspaces[0]["tasks"]
            .as_array()
            .expect("project workspace tasks should be present")
            .len(),
        1
    );
}

#[tokio::test]
async fn claude_runtime_task_uses_conversation_events_and_resumes_follow_up() {
    let _lock = env_lock().await;
    let claude_home = _lock._root.path().join("claude");
    let _claude_home = EnvGuard::set("WEGENT_CLAUDE_HOME", claude_home.to_str().unwrap());
    let _claude_config = EnvGuard::set("CLAUDE_CONFIG_DIR", claude_home.to_str().unwrap());
    let _file_edit_hook = EnvGuard::remove("WEGENT_FILE_EDIT_HOOK_COMMAND");
    let workspace = _lock._root.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let log_path = _lock._root.path().join("claude-args.jsonl");
    let fake_claude = write_fake_claude_runtime(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender("device-1", "/bin/false", event_tx);
    let workspace_path = workspace.display().to_string();

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "claude-task-1",
                "workspacePath": workspace_path,
                "runtime": "claude_code",
                "message": "first turn",
                "executionRequest": {
                    "task_id": 1001,
                    "subtask_id": 2001,
                    "prompt": "first turn",
                    "project_workspace_path": workspace_path,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {},
                    "runtime_executable_path": fake_claude
                }
            }
        }))
        .await
        .expect("Claude task should be accepted");
    assert_eq!(created["accepted"], true);
    assert_eq!(created["runtime"], "claude_code");
    let mut runtime_events = recv_events_until(&mut events, |runtime_events| {
        runtime_events.iter().any(|event| {
            event["event"] == "response.completed" && event["payload"]["runtime"] == "claude_code"
        })
    })
    .await;
    wait_for_text_occurrence_count(&log_path, "CALL\n", 1).await;

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "claude-task-1",
                "address": {
                    "deviceId": "device-1",
                    "taskId": "claude-task-1",
                    "workspacePath": workspace_path,
                    "runtime": "claude_code"
                },
                "message": "second turn",
                "executionRequest": {
                    "task_id": 1001,
                    "subtask_id": 2002,
                    "prompt": "second turn",
                    "project_workspace_path": workspace_path,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {}
                }
            }
        }))
        .await
        .expect("Claude follow-up should be accepted");
    assert_eq!(sent["accepted"], true);
    assert_eq!(sent["runtime"], "claude_code");
    runtime_events.extend(
        recv_events_until(&mut events, |runtime_events| {
            runtime_events.iter().any(|event| {
                event["event"] == "response.completed"
                    && event["payload"]["runtime"] == "claude_code"
            })
        })
        .await,
    );
    wait_for_text_occurrence_count(&log_path, "CALL\n", 2).await;

    let log = fs::read_to_string(&log_path).expect("Claude args should be logged");
    let calls = log
        .split("CALL\n")
        .skip(1)
        .map(|call| call.lines().collect::<Vec<_>>())
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 2);
    let expected_config = format!("CONFIG_DIR={}", claude_home.display());
    for (call, expected_prompt) in calls.iter().zip(["first turn", "second turn"]) {
        assert!(call.contains(&expected_config.as_str()));
        let input_format = call
            .iter()
            .position(|arg| *arg == "--input-format")
            .expect("Claude should receive stream-json input");
        assert_eq!(call[input_format + 1], "stream-json");
        let stdin = call
            .iter()
            .position(|line| *line == "STDIN")
            .expect("Claude should consume the request on stdin");
        let query: Value = serde_json::from_str(call[stdin + 1]).unwrap();
        assert_eq!(query["type"], "user");
        assert_eq!(query["message"]["role"], "user");
        assert_eq!(query["message"]["content"], expected_prompt);
    }
    assert!(!calls[0].contains(&"--resume"));
    let second_args = &calls[1];
    let resume_index = second_args
        .iter()
        .position(|arg| *arg == "--resume")
        .expect("Claude follow-up should resume the saved session");
    assert_eq!(second_args[resume_index + 1], "session-runtime-task");

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "claude-task-1",
                "address": {
                    "deviceId": "device-1",
                    "taskId": "claude-task-1",
                    "workspacePath": workspace_path,
                    "runtime": "claude_code"
                }
            }
        }))
        .await
        .expect("Claude transcript should load");
    let messages = transcript["messages"]
        .as_array()
        .expect("Claude transcript should contain messages");
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[2]["role"], "user");
    assert_eq!(messages[3]["role"], "assistant");

    assert!(runtime_events.iter().any(|event| {
        event["event"] == "response.created" && event["payload"]["runtime"] == "claude_code"
    }));
    assert!(runtime_events.iter().any(|event| {
        event["event"] == "response.completed"
            && event["payload"]["runtime"] == "claude_code"
            && event["payload"]["taskTitle"] == "first turn"
    }));
}

#[tokio::test]
async fn runtime_tasks_send_accepts_address_content_source_and_attachments() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-home", "dir").display().to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-codex-home", "dir")
            .display()
            .to_string(),
    );
    let sqlite_home = temp_path("runtime-send-sqlite", "dir");
    let _sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", &sqlite_home.display().to_string());
    write_codex_state_db_thread(&sqlite_home);
    let log_path = temp_path("runtime-send-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-1",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "collaborationMode": "default",
                "executionRequest": {
                    "task_id": 1001,
                    "subtask_id": 2001,
                    "prompt": "first turn",
                    "system_prompt": "Run focused project tests.",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses",
                        "base_url": "https://first-model.example.com/v1",
                        "api_key": "first-key"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);
    wait_for_thread_mapping(&handler, "local-task-1", "thread-1").await;
    wait_for_turn_count(&log_path, 1).await;
    wait_for_response_event(&mut events, "response.completed", "turn-1").await;
    wait_until_task_idle(&handler, "local-task-1").await;
    drain_events(&mut events);

    let source = json!({
        "source": "im",
        "external_id": "session-1",
        "channel_type": "telegram",
        "conversation_id": "conv-1",
        "sender_id": "sender-1"
    });
    let attachments_dir = tempfile::tempdir().unwrap();
    let attachment_path = attachments_dir.path().join("photo.png");
    fs::write(&attachment_path, b"image").expect("attachment image should be writable");
    let attachment_path = attachment_path.display().to_string();
    let attachment = json!({
        "id": 45,
        "original_filename": "photo.png",
        "mime_type": "image/png",
        "file_size": 1200,
        "subtask_id": 0,
        "file_extension": ".png",
        "local_path": attachment_path,
        "local_preview_url": attachment_path
    });
    let sent = handler
        .handle_app_runtime_rpc(
            json!({
                "method": "runtime.tasks.send",
                "payload": {
                    "address": {
                        "deviceId": "device-1",
                        "workspacePath": "/tmp/project",
                        "taskId": "local-task-1"
                    },
                    "content": "continue from content",
                    "clientUserMessageId": "runtime-local-pane-1",
                    "collaborationMode": "default",
                    "executionRequest": execution_request_with_model_config(
                        "continue from content",
                        "/tmp/project",
                        json!({
                            "model": "openai",
                            "model_id": "gpt-4.1",
                            "api_format": "responses",
                            "protocol": "openai-responses",
                            "base_url": "https://second-model.example.com/v1",
                            "api_key": "second-key",
                            "reasoning": {
                                "effort": "extra_high",
                                "summary": "concise"
                            },
                            "service_tier": "fast"
                        })
                    ),
                    "source": source,
                    "attachments": [attachment],
                    "additionalContext": {
                        "wework.terminal.current": {
                            "kind": "application",
                            "value": "terminal output"
                        }
                    }
                }
            }),
            LocalEndpointRole::Client,
        )
        .await
        .expect("send should be accepted");

    assert_eq!(sent["success"], true);
    assert_eq!(sent["accepted"], true);
    wait_for_turn_count(&log_path, 2).await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/unsubscribe")
            .count(),
        0,
        "a follow-up must keep the loaded thread and its background processes alive"
    );
    let resume = calls
        .iter()
        .find(|call| call["method"] == "thread/resume")
        .expect("send should resume the existing thread");
    assert_eq!(resume["params"]["threadId"], "thread-1");
    assert_eq!(resume["params"]["cwd"], "/tmp/project");
    assert_eq!(resume["params"]["model"], "gpt-4.1");
    assert!(resume["params"]["developerInstructions"]
        .as_str()
        .expect("developer instructions should be present")
        .contains("Run focused project tests."));
    assert_eq!(
        resume["params"]["config"]["model_reasoning_effort"],
        "xhigh"
    );
    assert_eq!(
        resume["params"]["config"]["model_reasoning_summary"],
        "concise"
    );
    assert_eq!(resume["params"]["config"]["service_tier"], "priority");
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/start")
            .count(),
        1,
        "only the initial create may start a thread"
    );

    let last_turn_start = calls
        .iter()
        .rev()
        .find(|call| call["method"] == "turn/start")
        .expect("send should start a turn");
    assert_eq!(last_turn_start["params"]["model"], "gpt-4.1");
    assert_eq!(last_turn_start["params"]["effort"], "xhigh");
    assert_eq!(last_turn_start["params"]["summary"], "concise");
    assert_eq!(
        last_turn_start["params"]["clientUserMessageId"],
        "runtime-local-pane-1"
    );
    assert_eq!(
        last_turn_start["params"]["collaborationMode"]["mode"],
        "default"
    );
    assert_eq!(
        last_turn_start["params"]["additionalContext"]["wework.terminal.current"]["value"],
        "terminal output"
    );
    let input = last_turn_start["params"]["input"].as_array().unwrap();
    assert!(input.iter().any(|item| {
        item["type"] == "text"
            && item["text"]
                .as_str()
                .is_some_and(|text| text.contains("continue from content"))
    }));
    assert_eq!(input[0]["type"], "text");
    assert!(input.iter().any(|item| {
        item["type"] == "localImage"
            && item["path"]
                .as_str()
                .is_some_and(|path| path == attachment_path)
    }));

    let runtime_events = recv_events_until(&mut events, |runtime_events| {
        find_runtime_event(runtime_events, "response.created", |event| {
            event["payload"]["source"] == source
        })
        .is_some()
            && find_runtime_event(runtime_events, "response.block.created", |event| {
                let block = &event["payload"]["data"]["block"];
                block["type"] == "text"
                    && block["content"] == "Inspecting "
                    && block["status"] == "streaming"
            })
            .is_some()
            && find_runtime_event(runtime_events, "response.block.updated", |event| {
                let data = &event["payload"]["data"];
                data["updates"]["content_delta"] == "workspace."
                    && data["updates"]["status"] == "streaming"
            })
            .is_some()
            && find_runtime_event(runtime_events, "response.output_text.delta", |event| {
                event["payload"]["data"]["delta"] == "done"
            })
            .is_some()
            && find_runtime_event(runtime_events, "response.output_text.done", |event| {
                event["payload"]["data"]["text"] == "done"
            })
            .is_some()
            && find_runtime_event(runtime_events, "response.completed", |event| {
                event["payload"]["data"]["value"] == "done"
            })
            .is_some()
    })
    .await;

    let created_event = find_runtime_event(&runtime_events, "response.created", |event| {
        event["payload"]["source"] == source
    })
    .expect("send should emit response.created with source");
    assert_eq!(created_event["payload"]["source"], source);
    let process_created = find_runtime_event(&runtime_events, "response.block.created", |event| {
        let block = &event["payload"]["data"]["block"];
        block["type"] == "text"
            && block["content"] == "Inspecting "
            && block["status"] == "streaming"
    })
    .expect("commentary delta should create a process text block");
    let process_block_id = process_created["payload"]["data"]["block"]["id"]
        .as_str()
        .expect("process block should have a generated id")
        .to_owned();
    assert_eq!(process_block_id, "progress-2");
    assert_eq!(process_created["payload"]["data"]["block"]["type"], "text");
    assert_eq!(
        process_created["payload"]["data"]["block"]["content"],
        "Inspecting "
    );
    assert_eq!(
        process_created["payload"]["data"]["block"]["status"],
        "streaming"
    );

    let process_updated = find_runtime_event(&runtime_events, "response.block.updated", |event| {
        let data = &event["payload"]["data"];
        data["block_id"].as_str() == Some(process_block_id.as_str())
            && data["updates"]["status"] == "streaming"
    })
    .expect("second commentary delta should update the process text block");
    assert_eq!(
        process_updated["payload"]["data"]["block_id"],
        process_block_id
    );
    assert_eq!(
        process_updated["payload"]["data"]["updates"]["content_delta"],
        "workspace."
    );
    assert_eq!(
        process_updated["payload"]["data"]["updates"]["status"],
        "streaming"
    );

    let final_delta_positions = runtime_events
        .iter()
        .enumerate()
        .filter_map(|(index, event)| {
            (event["event"] == "response.output_text.delta"
                && event["payload"]["data"]["delta"] == "done")
                .then_some(index)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        final_delta_positions.len(),
        1,
        "final-answer phase should emit exactly one matching output delta"
    );
    let final_delta_position = final_delta_positions[0];
    let final_delta = &runtime_events[final_delta_position];
    assert_eq!(final_delta["payload"]["data"]["item_id"], "final-2");
    assert_eq!(final_delta["payload"]["data"]["delta"], "done");
    let final_done_positions = runtime_events
        .iter()
        .enumerate()
        .filter_map(|(index, event)| {
            (event["event"] == "response.output_text.done"
                && event["payload"]["data"]["text"] == "done")
                .then_some(index)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        final_done_positions.len(),
        1,
        "completed final-answer item should emit exactly one matching output completion"
    );
    let final_done_position = final_done_positions[0];
    let final_done = &runtime_events[final_done_position];
    assert_eq!(final_done["payload"]["data"]["item_id"], "final-2");
    let completed_position = runtime_events
        .iter()
        .position(|event| {
            event["event"] == "response.completed" && event["payload"]["data"]["value"] == "done"
        })
        .expect("completed response should contain only the final answer");
    assert!(
        final_delta_position < final_done_position && final_done_position < completed_position,
        "final output events should be ordered delta, done, response.completed"
    );
    let completed = &runtime_events[completed_position];
    assert_eq!(completed["payload"]["data"]["value"], "done");
}

#[tokio::test]
async fn runtime_tasks_create_uses_goal_started_turn_without_explicit_turn_start() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-create-goal-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-create-goal-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-create-goal-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-goal",
                "workspacePath": "/tmp/project",
                "message": "ship goal-first",
                "initialGoal": {
                    "objective": "ship goal-first",
                    "status": "active",
                    "tokenBudget": null
                },
                "executionRequest": {
                    "task_id": 5001,
                    "subtask_id": 6001,
                    "prompt": "ship goal-first",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);
    wait_for_thread_mapping(&handler, "local-task-goal", "thread-1").await;
    wait_until_task_idle(&handler, "local-task-goal").await;

    let calls = read_json_lines(&log_path);
    let start_index = call_index(&calls, "thread/start");
    let goal_index = call_index(&calls, "thread/goal/set");
    let settings_index = call_index(&calls, "thread/settings/update");
    assert!(
        start_index < settings_index && settings_index < goal_index,
        "the Goal must have its tools selected before starting inference"
    );
    assert_eq!(
        calls[settings_index]["params"]["disabledPluginIds"],
        json!(["wework-web-search-builtin@wework-personal"])
    );
    assert!(
        calls.iter().all(|call| call["method"] != "turn/start"),
        "goal/set starts the turn, so an explicit turn/start would overlap it: {calls:?}"
    );

    let goal_call = &calls[goal_index];
    assert_eq!(goal_call["params"]["threadId"], "thread-1");
    assert_eq!(goal_call["params"]["objective"], "ship goal-first");
    assert_eq!(goal_call["params"]["status"], "active");
    assert!(goal_call["params"]["tokenBudget"].is_null());
}

#[tokio::test]
async fn runtime_tasks_send_goal_does_not_start_a_second_overlapping_turn() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-goal-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-goal-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-send-goal-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-goal-follow-up",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request(
                    "first turn",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_turn_count(&log_path, 1).await;
    wait_until_task_idle(&handler, "local-task-goal-follow-up").await;

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "local-task-goal-follow-up",
                "workspacePath": "/tmp/project",
                "message": "finish the goal",
                "initialGoal": {
                    "objective": "finish the goal",
                    "status": "active",
                    "tokenBudget": null
                },
                "executionRequest": codex_execution_request(
                    "finish the goal",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("goal follow-up should be accepted");
    assert_eq!(sent["accepted"], true);
    wait_until_task_idle(&handler, "local-task-goal-follow-up").await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/goal/set")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        1,
        "the goal follow-up must use the turn started by goal/set"
    );
}

#[tokio::test]
async fn runtime_tasks_reject_side_source_workspace_conflicts() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-side-workspace-conflict-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-side-workspace-conflict-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-side-workspace-conflict-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "side-chat-conflict",
                "workspacePath": "/tmp/other-project",
                "message": "quick side question",
                "ephemeral": true,
                "sideSource": {
                    "deviceId": "device-1",
                    "taskId": "main-task-1",
                    "workspacePath": "/tmp/project",
                    "runtimeHandle": {
                        "threadId": "parent-thread-1"
                    }
                },
                "executionRequest": {
                    "task_id": "side-chat-conflict",
                    "subtask_id": "side-turn-conflict",
                    "prompt": "quick side question",
                    "project_workspace_path": "/tmp/other-project",
                    "ephemeral": true,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect_err("conflicting side source workspace should be rejected");

    assert_eq!(error.code, "bad_request");
    assert_eq!(
        error.message,
        "sideSource workspacePath conflicts with the requested workspace"
    );
    assert!(
        read_json_lines(&log_path).is_empty(),
        "a rejected side conversation must not call Codex"
    );
}

#[tokio::test]
async fn runtime_tasks_reject_side_source_without_parent_workspace() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-side-missing-workspace-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-side-missing-workspace-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-side-missing-workspace-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "side-chat-missing-workspace",
                "workspacePath": "/tmp/fallback-project",
                "message": "quick side question",
                "ephemeral": true,
                "sideSource": {
                    "deviceId": "device-1",
                    "taskId": "main-task-1",
                    "runtimeHandle": {
                        "threadId": "parent-thread-1"
                    }
                },
                "executionRequest": {
                    "task_id": "side-chat-missing-workspace",
                    "subtask_id": "side-turn-missing-workspace",
                    "prompt": "quick side question",
                    "project_workspace_path": "/tmp/fallback-project",
                    "ephemeral": true,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect_err("side source without its parent workspace should be rejected");

    assert_eq!(error.code, "bad_request");
    assert_eq!(error.message, "sideSource workspacePath is required");
    assert!(
        read_json_lines(&log_path).is_empty(),
        "a rejected side conversation must not call Codex"
    );
}

#[tokio::test]
async fn runtime_tasks_fork_completed_turn_preserves_workspace_model_and_rejects_missing_turn() {
    assert_runtime_tasks_fork_completed_turn(false).await;
}

#[tokio::test]
async fn runtime_tasks_fork_cloud_model_without_a_registered_source_route() {
    assert_runtime_tasks_fork_completed_turn(true).await;
}

async fn assert_runtime_tasks_fork_completed_turn(cloud_model: bool) {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-fork-turn-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-fork-turn-codex-home", "dir")
            .display()
            .to_string(),
    );
    let _wework_codex_home = EnvGuard::set(
        "WEGENT_CODEX_HOME",
        &temp_path("runtime-fork-wework-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-fork-turn-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "source-task-1",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("source task should be accepted");
    assert_eq!(created["accepted"], true);
    wait_for_thread_mapping(&handler, "source-task-1", "thread-1").await;
    wait_until_task_idle(&handler, "source-task-1").await;

    let fork_model_config = if cloud_model {
        json!({
            "model": "openai",
            "model_id": "gpt-5.6-sol",
            "base_url": "https://cloud-model.example/v1",
            "api_key": "test-cloud-key",
            "api_format": "responses",
            "codex_responses_compat_proxy": true
        })
    } else {
        json!({ "model": "openai", "model_id": "gpt-5.6-sol" })
    };
    let forked = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.fork_at_turn",
            "payload": {
                "taskId": "source-task-1",
                "lastTurnId": "turn-1",
                "modelSelection": {
                    "modelName": "gpt-5.6-sol",
                    "modelType": "runtime",
                    "options": {"reasoning": "high"}
                },
                "modelConfig": fork_model_config
            }
        }))
        .await
        .expect("completed turn should fork");
    assert_eq!(forked["accepted"], true);
    assert_eq!(forked["source"]["taskId"], "source-task-1");
    assert_eq!(forked["source"]["workspacePath"], "/tmp/project");
    assert_eq!(forked["target"]["taskId"], "thread-fork-1");
    assert_eq!(forked["target"]["workspacePath"], "/tmp/project");
    assert!(forked.get("transcript").is_none());
    assert!(forked.get("setupError").is_none());

    let listed = handler
        .handle_runtime_rpc(json!({"method": "runtime.tasks.list", "payload": {}}))
        .await
        .expect("runtime task list should succeed");
    let tasks = listed["workspaces"][0]["tasks"]
        .as_array()
        .expect("workspace tasks should be present");
    assert_eq!(tasks.len(), 2);
    assert!(tasks
        .iter()
        .all(|task| task["workspacePath"] == "/tmp/project"));
    let forked_task = tasks
        .iter()
        .find(|task| task["taskId"] == "thread-fork-1")
        .expect("forked task should be listed");
    assert_eq!(
        forked_task["runtimeHandle"]["executionRequest"]["model_config"]["model_id"],
        "gpt-5.6-sol"
    );
    assert_eq!(
        forked_task["runtimeHandle"]["modelSelection"]["modelName"],
        "gpt-5.6-sol"
    );

    let calls = read_json_lines(&log_path);
    let fork_call = calls
        .iter()
        .find(|call| call["method"] == "thread/fork" && call["params"]["lastTurnId"] == "turn-1")
        .expect("turn-bounded thread/fork should be called");
    assert_eq!(fork_call["params"]["threadId"], "thread-1");
    assert_eq!(fork_call["params"]["cwd"], "/tmp/project");
    assert_eq!(fork_call["params"]["model"], "gpt-5.6-sol");
    assert_eq!(fork_call["params"]["modelProvider"], "~");
    assert_eq!(fork_call["params"]["excludeTurns"], true);

    let mut follow_up_request = if cloud_model {
        execution_request_with_model_config("follow up", "/tmp/project", fork_model_config)
    } else {
        codex_execution_request("follow up", "/tmp/project", "gpt-5.5")
    };
    follow_up_request["task_id"] = json!("thread-fork-1");
    let follow_up = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "thread-fork-1",
                "workspacePath": "/tmp/project",
                "message": "follow up",
                "executionRequest": follow_up_request
            }
        }))
        .await
        .expect("fork follow-up should be accepted");
    assert_eq!(follow_up["accepted"], true);
    wait_for_turn_count(&log_path, 2).await;
    wait_until_task_idle(&handler, "thread-fork-1").await;

    let calls = read_json_lines(&log_path);
    let resume_call = calls
        .iter()
        .find(|call| {
            call["method"] == "thread/resume" && call["params"]["threadId"] == "thread-fork-1"
        })
        .expect("fork follow-up should resume the forked thread");
    assert_eq!(
        resume_call["params"]["model"],
        if cloud_model {
            "gpt-5.6-sol"
        } else {
            "gpt-5.5"
        }
    );
    assert_eq!(resume_call["params"]["modelProvider"], "~");
    if cloud_model {
        let fork_proxy_url = fork_call["params"]["config"]["model_providers.~"]["base_url"]
            .as_str()
            .expect("cloud fork should configure an authenticated proxy route");
        assert_eq!(
            resume_call["params"]["config"]["model_providers.~"]["base_url"].as_str(),
            Some(fork_proxy_url),
            "fork follow-up should reuse its own authenticated route"
        );
    }

    let missing = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.fork_at_turn",
            "payload": {
                "taskId": "source-task-1",
                "lastTurnId": "missing-turn"
            }
        }))
        .await
        .expect("missing turn should return a structured failure");
    assert_eq!(missing["accepted"], false);
    assert!(missing["error"]
        .as_str()
        .is_some_and(|error| error.contains("fork turn was not found")));
}

#[tokio::test]
async fn runtime_tasks_send_ephemeral_codex_thread_uses_loaded_thread_directly() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-ephemeral-follow-up-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-ephemeral-follow-up-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-ephemeral-follow-up-log", "jsonl");
    let fake_codex = write_fake_codex_ephemeral_two_turns(&log_path);
    seed_persisted_runtime_task(&executor_home, "side-chat-follow-up", "thread-ephemeral");
    let index_path = executor_home.join("runtime-work/index.json");
    let mut index: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    index["tasks"]["side-chat-follow-up"]["ephemeral"] = json!(true);
    fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
    // Existing sessions have no persistence marker and must keep their loaded owner.
    CodexAppServerClient::new(fake_codex.display().to_string())
        .request(
            "thread/fork",
            json!({"threadId": "parent", "ephemeral": true}),
        )
        .await
        .unwrap();
    let (event_tx, mut events) = broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "side-chat-follow-up",
                "workspacePath": "/tmp/project",
                "message": "quick side question",
                "ephemeral": true,
                "sideSource": {
                    "deviceId": "device-1",
                    "taskId": "main-task-1",
                    "workspacePath": "/tmp/project",
                    "runtimeHandle": {
                        "threadId": "parent-thread-1",
                        "threadPath": "/tmp/codex/parent-thread-1.jsonl"
                    }
                },
                "executionRequest": {
                    "task_id": "side-chat-follow-up",
                    "subtask_id": "side-turn-1",
                    "prompt": "quick side question",
                    "project_workspace_path": "/tmp/project",
                    "ephemeral": true,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("legacy temporary-chat send should be accepted");
    wait_for_turn_count(&log_path, 1).await;
    recv_events_until(&mut events, |received| {
        received
            .iter()
            .any(|event| event["event"] == "response.completed")
    })
    .await;

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "side-chat-follow-up",
                "workspacePath": "/tmp/project",
                "refresh": true
            }
        }))
        .await
        .expect("ephemeral transcript should use the runtime cache");
    assert_eq!(transcript["success"], true);

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "side-chat-follow-up",
                "workspacePath": "/tmp/project",
                "message": "follow up",
                "executionRequest": {
                    "task_id": "side-chat-follow-up",
                    "subtask_id": "side-turn-2",
                    "prompt": "follow up",
                    "project_workspace_path": "/tmp/project",
                    "ephemeral": true,
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("ephemeral follow-up should be accepted");
    assert_eq!(sent["accepted"], true);
    wait_for_turn_count(&log_path, 2).await;
    recv_events_until(&mut events, |received| {
        received
            .iter()
            .any(|event| event["event"] == "response.completed")
    })
    .await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/resume")
            .count(),
        0
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/read")
            .count(),
        0
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/turns/list")
            .count(),
        0
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/unsubscribe")
            .count(),
        0
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        2
    );

    CodexAppServerClient::new(fake_codex.display().to_string())
        .restart()
        .await;
    handler.handle_runtime_rpc(json!({
        "method":"runtime.tasks.send",
        "payload":{"taskId":"side-chat-follow-up", "workspacePath":"/tmp/project",
            "message":"after reload", "executionRequest":{
                "task_id":"side-chat-follow-up", "subtask_id":"side-turn-3",
                "prompt":"after reload", "project_workspace_path":"/tmp/project",
                "ephemeral":true, "bot":[{"shell_type":"Codex"}],
                "model_config":{"model":"openai", "model_id":"gpt-5.5", "api_format":"responses"}
            }}
    })).await.unwrap();
    let failed = recv_events_until(&mut events, |received| {
        received
            .iter()
            .any(|event| event["event"] == "response.failed")
    })
    .await;
    assert!(failed
        .iter()
        .any(|event| event.to_string().contains("Open a new temporary chat")));
    CodexAppServerClient::new(fake_codex.display().to_string())
        .restart()
        .await;
}

#[tokio::test]
async fn runtime_tasks_keep_subscription_between_turns_and_release_it_on_archive() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-persistent-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-persistent-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-persistent-log", "jsonl");
    let fake_codex = write_fake_codex_persistent_two_turns(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-persistent",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": {
                    "task_id": 5101,
                    "subtask_id": 6101,
                    "prompt": "first turn",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);
    wait_for_thread_mapping(&handler, "local-task-persistent", "thread-persistent").await;
    wait_until_task_idle(&handler, "local-task-persistent").await;

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "local-task-persistent",
                "workspacePath": "/tmp/project",
                "message": "second turn",
                "executionRequest": {
                    "task_id": 5101,
                    "subtask_id": 6102,
                    "prompt": "second turn",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("send should be accepted");
    assert_eq!(sent["accepted"], true);
    wait_for_turn_count(&log_path, 2).await;
    wait_until_task_idle(&handler, "local-task-persistent").await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/start")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/resume")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/unsubscribe")
            .count(),
        0
    );

    let archived = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.archive",
            "payload": {
                "taskId": "local-task-persistent",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("archive should succeed");
    assert_eq!(archived["success"], true);
    wait_for_method_count(&log_path, "thread/unsubscribe", 1).await;
}

#[tokio::test]
async fn runtime_tasks_reload_a_generic_codex_thread_when_project_space_is_bound() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-project-space-upgrade-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-project-space-upgrade-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-project-space-upgrade-log", "jsonl");
    let fake_codex = write_fake_codex_persistent_two_turns(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-project-space-upgrade",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": {
                    "task_id": 5201,
                    "subtask_id": 6201,
                    "prompt": "first turn",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("generic task creation should be accepted");
    wait_for_thread_mapping(
        &handler,
        "local-task-project-space-upgrade",
        "thread-persistent",
    )
    .await;
    wait_until_task_idle(&handler, "local-task-project-space-upgrade").await;

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "taskId": "local-task-project-space-upgrade",
                "workspacePath": "/tmp/project",
                "message": "read the bound Issue attachment",
                "executionRequest": {
                    "task_id": 5201,
                    "subtask_id": 6202,
                    "prompt": "read the bound Issue attachment",
                    "project_workspace_path": "/tmp/project",
                    "origin": {
                        "type": "board_task",
                        "projectStore": "local",
                        "cloudProjectId": "space-1",
                        "loopItemId": "issue-1"
                    },
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("bound follow-up should be accepted");
    assert_eq!(sent["accepted"], true);
    wait_for_turn_count(&log_path, 2).await;
    wait_until_task_idle(&handler, "local-task-project-space-upgrade").await;

    let calls = read_json_lines(&log_path);
    let unsubscribe_index = calls
        .iter()
        .position(|call| call["method"] == "thread/unsubscribe")
        .expect("the retained generic-thread subscription should be released");
    let resume_index = calls
        .iter()
        .position(|call| call["method"] == "thread/resume")
        .expect("the bound task should resume its Codex thread");
    assert!(
        unsubscribe_index < resume_index,
        "the thread must be unsubscribed before resume applies the project-space override"
    );
    let resume_call = &calls[resume_index];
    assert_eq!(
        resume_call["params"]["config"]["mcp_servers"]["wework_space"]["enabled"],
        true
    );
    assert!(resume_call["params"]["developerInstructions"]
        .as_str()
        .is_some_and(|instructions| instructions.contains("Wework 项目空间 routing:")));
}

#[tokio::test]
async fn runtime_tasks_share_one_codex_app_server_across_handlers() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-shared-handlers-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-shared-handlers-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-shared-handlers-log", "jsonl");
    let fake_codex = write_fake_codex_persistent_two_turns(&log_path);
    let codex_binary = fake_codex.display().to_string();
    let handler_a = RuntimeWorkRpcHandler::new("device-1", codex_binary.clone());
    let handler_b = RuntimeWorkRpcHandler::new("device-1", codex_binary);

    handler_a
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {}
        }))
        .await
        .expect("first handler list should succeed");
    handler_b
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {}
        }))
        .await
        .expect("second handler list should succeed");

    wait_for_method_count(&log_path, "thread/list", 2).await;
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "initialize")
            .count(),
        1,
        "handlers using the same Codex binary should share one app-server process"
    );
}

#[tokio::test]
async fn runtime_proxy_applies_before_auxiliary_rpc_and_task_share_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-shared-proxy-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-shared-proxy-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-shared-proxy-log", "jsonl");
    let fake_codex = write_fake_codex_auxiliary_rpc_then_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.codex.runtime_config.update",
            "payload": {"proxyUrl": "http://127.0.0.1:7890"}
        }))
        .await
        .expect("runtime proxy configuration should succeed");
    let startup = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.codex.ensure_started",
            "payload": {}
        }))
        .await
        .expect("Codex startup barrier should succeed");
    assert_eq!(startup["ready"], true);
    assert_eq!(startup["started"], true);
    assert!(startup["initializeElapsedMs"].as_u64().is_some());
    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.codex.rate_limits.read",
            "payload": {}
        }))
        .await
        .expect("rate limits should start the proxy-configured app-server");
    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-shared-proxy",
                "workspacePath": "/tmp/project",
                "message": "implement feature",
                "executionRequest": codex_execution_request(
                    "implement feature",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("task should be accepted");

    wait_until_task_idle(&handler, "local-task-shared-proxy").await;
    let calls = read_json_lines(&log_path);
    assert_eq!(calls[0]["env"]["HTTP_PROXY"], "http://127.0.0.1:7890");
    assert_eq!(calls[0]["env"]["HTTPS_PROXY"], "http://127.0.0.1:7890");
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "initialize")
            .count(),
        1,
        "auxiliary RPC and task should share one Codex app-server process"
    );
    assert!(calls
        .iter()
        .any(|call| call["method"] == "account/rateLimits/read"));
    assert!(calls.iter().any(|call| call["method"] == "turn/start"));
}

#[tokio::test]
async fn duplicate_runtime_proxy_update_does_not_wait_for_stalled_codex_startup() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-duplicate-proxy-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-duplicate-proxy-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-duplicate-proxy-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_initialize(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());
    let proxy_payload = json!({
        "method": "runtime.codex.runtime_config.update",
        "payload": {"proxyUrl": "http://127.0.0.1:7890"}
    });

    let configured = handler
        .handle_runtime_rpc(proxy_payload.clone())
        .await
        .expect("initial runtime proxy configuration should succeed");
    assert_eq!(configured["updated"], true);

    let stalled_models = {
        let handler = handler.clone();
        tokio::spawn(async move {
            handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.codex.models.list",
                    "payload": {}
                }))
                .await
        })
    };
    wait_for_method_count(&log_path, "initialize", 1).await;

    let duplicate = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        handler.handle_runtime_rpc(proxy_payload),
    )
    .await
    .expect("duplicate proxy update should not wait for Codex startup")
    .expect("duplicate proxy update should succeed");

    assert_eq!(duplicate["updated"], false);
    stalled_models.abort();
    let _ = stalled_models.await;
}

#[tokio::test]
async fn runtime_tasks_do_not_restart_shared_codex_app_server_after_turn_failure() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-turn-failure-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-turn-failure-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-turn-failure-log", "jsonl");
    let fake_codex = write_fake_codex_failed_first_turn_stays_alive(&log_path);
    let (event_tx, mut events) = broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let failed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-fail-once",
                "workspacePath": "/tmp/project",
                "message": "first turn fails",
                "executionRequest": {
                    "task_id": 5201,
                    "subtask_id": 6201,
                    "prompt": "first turn fails",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("failed turn create should still be accepted");
    assert_eq!(failed["accepted"], true);
    wait_for_response_event(&mut events, "response.failed", "6201").await;
    wait_until_task_idle(&handler, "local-task-fail-once").await;

    let recovered = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-after-failure",
                "workspacePath": "/tmp/project",
                "message": "second turn succeeds",
                "executionRequest": {
                    "task_id": 5201,
                    "subtask_id": 6202,
                    "prompt": "second turn succeeds",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("second create should be accepted on the same shared app-server");
    assert_eq!(recovered["accepted"], true);
    wait_for_response_event(&mut events, "response.completed", "turn-recovered").await;
    wait_until_task_idle(&handler, "local-task-after-failure").await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "initialize")
            .count(),
        1,
        "a failed turn must not restart the shared app-server while the process is still alive"
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        2
    );
}

#[tokio::test]
async fn runtime_tasks_route_interleaved_codex_notifications_by_thread_id() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-interleaved-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-interleaved-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-interleaved-log", "jsonl");
    let fake_codex = write_fake_codex_interleaved_threads(&log_path);
    let (event_tx, mut events) = broadcast::channel(128);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-a",
                "workspacePath": "/tmp/project",
                "message": "task a",
                "executionRequest": {
                    "task_id": 5301,
                    "subtask_id": 6301,
                    "prompt": "task a",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("first create should be accepted");
    wait_for_thread_mapping(&handler, "local-task-a", "thread-a").await;

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-b",
                "workspacePath": "/tmp/project",
                "message": "task b",
                "executionRequest": {
                    "task_id": 5302,
                    "subtask_id": 6302,
                    "prompt": "task b",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("second create should be accepted");

    let routed_events = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            event["payload"]["taskId"] == "local-task-a"
                && block["type"] == "text"
                && block["content"] == "alpha"
        })
        .is_some()
            && find_runtime_event(received, "response.block.created", |event| {
                let block = &event["payload"]["data"]["block"];
                event["payload"]["taskId"] == "local-task-b"
                    && block["type"] == "text"
                    && block["content"] == "beta"
            })
            .is_some()
            && find_runtime_event(received, "response.completed", |event| {
                event["payload"]["taskId"] == "local-task-a"
                    && event["payload"]["data"]["value"] == "alpha"
            })
            .is_some()
            && find_runtime_event(received, "response.completed", |event| {
                event["payload"]["taskId"] == "local-task-b"
                    && event["payload"]["data"]["value"] == "beta"
            })
            .is_some()
    })
    .await;

    assert!(
        find_runtime_event(&routed_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            event["payload"]["taskId"] == "local-task-a"
                && block["type"] == "text"
                && block["content"] == "beta"
        })
        .is_none(),
        "thread-b process text must not be routed to local-task-a"
    );
    assert!(
        find_runtime_event(&routed_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            event["payload"]["taskId"] == "local-task-b"
                && block["type"] == "text"
                && block["content"] == "alpha"
        })
        .is_none(),
        "thread-a process text must not be routed to local-task-b"
    );
    wait_until_task_idle(&handler, "local-task-a").await;
    wait_until_task_idle(&handler, "local-task-b").await;
}

#[tokio::test]
async fn runtime_tasks_keep_shared_codex_alive_for_goal_continuation() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-goal-continuation-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-goal-continuation-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-goal-continuation-log", "jsonl");
    let fake_codex = write_fake_codex_goal_continuation(&log_path);
    let (event_tx, mut events) = broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-goal-loop",
                "workspacePath": "/tmp/project",
                "message": "ship goal",
                "initialGoal": {
                    "objective": "ship goal",
                    "status": "active",
                    "tokenBudget": null
                },
                "executionRequest": {
                    "task_id": 5002,
                    "subtask_id": 6002,
                    "prompt": "ship goal",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);

    wait_for_thread_mapping(&handler, "local-task-goal-loop", "thread-goal").await;
    let goal_events = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.completed", |event| {
            event["payload"]["subtaskId"] == "turn-2"
        })
        .is_some()
            && find_runtime_event(received, "runtime.goal.updated", |event| {
                event["payload"]["data"]["goal"]["status"] == "complete"
            })
            .is_some()
    })
    .await;
    assert!(
        find_runtime_event(&goal_events, "runtime.goal.updated", |event| {
            event["payload"]["data"]["goal"]["status"] == "complete"
        })
        .is_some()
    );
    wait_until_task_idle(&handler, "local-task-goal-loop").await;

    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/start")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        0
    );
    assert!(calls
        .iter()
        .any(|call| call["event"] == "goal-continuation-completed"));
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/unsubscribe")
            .count(),
        0,
        "a completed goal should retain the thread during the idle window"
    );
}

#[tokio::test]
async fn runtime_tasks_send_answers_pending_request_user_input_while_running() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-request-user-input-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-request-user-input-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-request-user-input-log", "jsonl");
    let fake_codex = write_fake_codex_request_user_input(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-input",
                "workspacePath": "/tmp/project",
                "message": "ask me",
                "executionRequest": {
                    "task_id": 3001,
                    "subtask_id": 4001,
                    "prompt": "ask me",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);

    let request_events = recv_events_until(&mut events, |runtime_events| {
        find_runtime_event(runtime_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            block["tool_name"] == "request_user_input" && block["render_payload"]["requestId"] == 99
        })
        .is_some()
    })
    .await;
    let block_event = find_runtime_event(&request_events, "response.block.created", |event| {
        event["payload"]["data"]["block"]["tool_name"] == "request_user_input"
    })
    .expect("request_user_input block should be emitted");
    assert_eq!(
        block_event["payload"]["data"]["block"]["render_payload"]["questions"][0]["id"],
        "goal"
    );
    recv_events_until(&mut events, |runtime_events| {
        find_runtime_event(runtime_events, "response.block.created", |event| {
            event["payload"]["data"]["block"]["id"] == "flood-sentinel"
        })
        .is_some()
    })
    .await;

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-task-input"
                },
                "message": "Work goal",
                "requestUserInputResponse": {
                    "requestId": 99,
                    "answers": {
                        "goal": { "answers": ["Work goal"] }
                    }
                }
            }
        }))
        .await
        .expect("request_user_input answer should be accepted");

    assert_eq!(sent["success"], true);
    assert_eq!(sent["accepted"], true);
    wait_until_task_idle(&handler, "local-task-input").await;

    wait_for_json_call(&log_path, |call| {
        call["id"] == 99 && call["result"]["answers"]["goal"]["answers"][0] == "Work goal"
    })
    .await;
}

#[tokio::test]
async fn runtime_tasks_forward_and_accept_mcp_form_elicitation() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-mcp-elicitation-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-mcp-elicitation-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-mcp-elicitation-log", "jsonl");
    let fake_codex = write_fake_codex_mcp_elicitation(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-mcp-elicitation",
                "workspacePath": "/tmp/project",
                "message": "confirm access",
                "executionRequest": {
                    "task_id": 3002,
                    "subtask_id": 4002,
                    "prompt": "confirm access",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);

    let request_events = recv_events_until(&mut events, |runtime_events| {
        find_runtime_event(runtime_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            block["tool_name"] == "request_user_input" && block["render_payload"]["requestId"] == 99
        })
        .is_some()
    })
    .await;
    let block_event = find_runtime_event(&request_events, "response.block.created", |event| {
        event["payload"]["data"]["block"]["tool_name"] == "request_user_input"
    })
    .expect("MCP form should be emitted as request_user_input");
    let render_payload = &block_event["payload"]["data"]["block"]["render_payload"];
    assert_eq!(
        render_payload["questions"][0]["options"][1],
        json!({"label": "仅自己", "description": "owner"})
    );
    assert_eq!(render_payload["interactionScope"], "turn-input");
    let mut response = json!({
        "requestId": render_payload["requestId"],
        "answers": {"audience": {"answers": ["仅自己"]}}
    });
    for scope in [None, Some("previous-turn")] {
        let mut invalid_response = response.clone();
        if let Some(scope) = scope {
            invalid_response["interactionScope"] = json!(scope);
        }
        let rejected = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.send",
                "payload": {
                    "taskId": "local-task-mcp-elicitation",
                    "requestUserInputResponse": invalid_response
                }
            }))
            .await
            .expect("invalid MCP answer should return a rejection");
        assert_eq!(rejected["success"], false, "{rejected}");
        assert_eq!(rejected["code"], "stale_request_user_input", "{rejected}");
    }
    response["interactionScope"] = render_payload["interactionScope"].clone();

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-task-mcp-elicitation"
                },
                "message": "仅自己",
                "requestUserInputResponse": response
            }
        }))
        .await
        .expect("MCP form answer should be accepted");

    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["accepted"], true);
    wait_until_task_idle(&handler, "local-task-mcp-elicitation").await;

    wait_for_json_call(&log_path, |call| {
        call["id"] == 99
            && call["result"]["action"] == "accept"
            && call["result"]["content"]["audience"] == "owner"
    })
    .await;
    let calls = read_json_lines(&log_path);
    for method in ["thread/start", "turn/start"] {
        let call = calls
            .iter()
            .find(|call| call["method"] == method)
            .expect("thread and turn requests should be logged");
        assert_eq!(
            call["params"]["approvalPolicy"]["granular"]["mcp_elicitations"],
            true
        );
    }
}

#[tokio::test]
async fn runtime_tasks_auto_approve_mcp_tool_calls_with_full_access() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-mcp-tool-approval-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-mcp-tool-approval-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-mcp-tool-approval-log", "jsonl");
    let fake_codex = write_fake_codex_mcp_tool_approval(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-mcp-tool-approval",
                "workspacePath": "/tmp/project",
                "message": "enable auto merge",
                "executionRequest": {
                    "task_id": 3003,
                    "subtask_id": 4003,
                    "prompt": "enable auto merge",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);

    wait_until_task_idle(&handler, "local-task-mcp-tool-approval").await;
    wait_for_json_call(&log_path, |call| {
        call["id"] == 99
            && call["result"]["action"] == "accept"
            && call["result"]["content"].is_null()
    })
    .await;

    let mut runtime_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        runtime_events.push(event);
    }
    assert!(
        find_runtime_event(&runtime_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            block["tool_name"] == "request_user_input" && block["render_payload"]["requestId"] == 99
        })
        .is_none(),
        "full access should not surface MCP tool approval as request_user_input"
    );
    assert_no_mcp_approval_history(&handler, "local-task-mcp-tool-approval").await;
}

#[tokio::test]
async fn mcp_tool_approval_notifications_follow_manual_visibility_on_both_response_paths() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = EnvGuard::set("CODEX_HOME", root.path().join("codex").to_str().unwrap());
    for dedicated in [false, true] {
        for auto_approve in [false, true] {
            let log_path = root
                .path()
                .join(format!("approval-{dedicated}-{auto_approve}.jsonl"));
            let binary = write_fake_codex_mcp_tool_approval(&log_path);
            let client = CodexAppServerClient::new(binary.display().to_string());
            let mut request: ExecutionRequest = serde_json::from_value(codex_execution_request(
                "enable auto merge",
                "/tmp/project",
                "gpt-5.5",
            ))
            .unwrap();
            request.extra.insert(
                "runtime_permission_profile".to_owned(),
                json!(if auto_approve {
                    ":danger-full-access"
                } else {
                    ":workspace"
                }),
            );
            let (notification_tx, mut notifications) = mpsc::unbounded_channel();
            let (answer_tx, answers) = mpsc::channel(1);
            let manual_response = json!({
                "requestId": 99,
                "interactionScope": "turn-input",
                "answers": {"__mcp_approval": {"answers": ["Allow"]}}
            });
            if !auto_approve {
                answer_tx.send(manual_response.clone()).await.unwrap();
            }
            let options = CodexAppServerTurnOptions {
                notifications: Some(notification_tx),
                request_user_input_answers: Some(answers),
                ..Default::default()
            };
            let turn = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                if dedicated {
                    run_codex_app_server_turn_with_cancel(
                        binary.to_str().unwrap(),
                        request,
                        options,
                    )
                    .await
                } else {
                    client.run_turn_with_cancel(request, options).await
                }
            })
            .await
            .expect("approval fixture should finish")
            .expect("MCP approval should be accepted");
            assert_eq!(
                turn.outcome,
                ExecutionOutcome::Completed {
                    content: "answered".to_owned()
                },
                "dedicated={dedicated}, auto_approve={auto_approve}"
            );
            let messages = std::iter::from_fn(|| notifications.try_recv().ok()).collect::<Vec<_>>();
            let pending = messages
                .iter()
                .filter(|message| {
                    message["method"] == "mcpServer/elicitation/request" && message["id"] == 99
                })
                .collect::<Vec<_>>();
            let settled = messages
                .iter()
                .filter(|message| {
                    message["method"] == "wegent/mcpElicitation/settled" && message["id"] == 99
                })
                .collect::<Vec<_>>();
            assert_eq!(
                pending.len(),
                usize::from(!auto_approve),
                "dedicated={dedicated}"
            );
            assert_eq!(
                settled.len(),
                usize::from(!auto_approve),
                "dedicated={dedicated}"
            );
            if !auto_approve {
                assert_eq!(settled[0]["params"]["interactionStatus"], "answered");
                assert_eq!(settled[0]["params"]["response"], manual_response);
            }
            assert!(read_json_lines(&log_path)
                .iter()
                .any(|message| { message["id"] == 99 && message["result"]["action"] == "accept" }));
            client.restart().await;
        }
    }
}

#[tokio::test]
async fn auto_approved_mcp_tool_does_not_clear_another_pending_user_question() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = EnvGuard::set("CODEX_HOME", root.path().join("codex").to_str().unwrap());
    let log_path = root.path().join("concurrent-approval.jsonl");
    let ordinary_question = r#"{"id":98,"method":"item/tool/requestUserInput","params":{"threadId":"thread-input","turnId":"turn-input","itemId":"ordinary-question","questions":[{"id":"goal","header":"Goal","question":"Continue?","options":[{"label":"Yes","description":"Continue the task."}]}],"autoResolutionMs":null}}"#;
    let binary = write_fake_codex_interaction(
        &log_path,
        "fake-codex-concurrent-approval",
        &format!("{ordinary_question}\n{MCP_TOOL_APPROVAL_REQUEST}"),
        0,
        98,
    );
    let (event_tx, mut events) = broadcast::channel(64);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        binary.display().to_string(),
        event_tx,
    );
    let task_id = "local-task-concurrent-approval";
    let created = handler.handle_runtime_rpc(json!({
        "method": "runtime.tasks.create",
        "payload": {
            "taskId": task_id, "workspacePath": "/tmp/project", "message": "ask before continuing",
            "executionRequest": codex_execution_request("ask before continuing", "/tmp/project", "gpt-5.5")
        }
    })).await.unwrap();
    assert_eq!(created["accepted"], true);
    let received = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.block.created", |event| {
            event["payload"]["data"]["block"]["id"] == "auto-approval-sentinel"
        })
        .is_some()
    })
    .await;
    assert!(read_json_lines(&log_path)
        .iter()
        .any(|message| message["id"] == 99 && message["result"]["action"] == "accept"));
    assert!(
        find_runtime_event(&received, "response.block.created", |event| {
            event["payload"]["data"]["block"]["render_payload"]["requestId"] == 98
        })
        .is_some()
    );
    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list", "payload": {}
        }))
        .await
        .unwrap();
    let task = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
        .find(|task| task["taskId"] == task_id)
        .unwrap();
    assert_eq!(task["running"], true);
    assert_eq!(task["interactionStatus"], "waitingForUserInput");
    assert_no_mcp_approval_history(&handler, task_id).await;

    let sent = handler.handle_runtime_rpc(json!({
        "method": "runtime.tasks.send",
        "payload": {
            "address": {"deviceId": "device-1", "workspacePath": "/tmp/project", "taskId": task_id},
            "message": "Yes",
            "requestUserInputResponse": {"requestId": 98, "answers": {"goal": {"answers": ["Yes"]}}}
        }
    })).await.unwrap();
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["accepted"], true);
    wait_until_task_idle(&handler, task_id).await;
    assert!(read_json_lines(&log_path).iter().any(|message| {
        message["id"] == 98 && message["result"]["answers"]["goal"]["answers"][0] == "Yes"
    }));
    assert_no_mcp_approval_history(&handler, task_id).await;
}

#[tokio::test]
async fn manual_mcp_accept_keeps_another_pending_user_question() {
    assert_concurrent_user_input_status("accept", false).await;
}

#[tokio::test]
async fn manual_mcp_cancel_keeps_another_pending_user_question() {
    assert_concurrent_user_input_status("cancel", false).await;
}

#[tokio::test]
async fn manual_mcp_timeout_keeps_another_pending_user_question() {
    assert_concurrent_user_input_status("timeout", false).await;
}

#[tokio::test]
async fn ordinary_answer_keeps_another_pending_manual_mcp_form() {
    assert_concurrent_user_input_status("accept", true).await;
}

async fn assert_concurrent_user_input_status(action: &str, ordinary_first: bool) {
    let _lock = env_lock().await;
    let _schema = EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "3");
    let root = tempfile::tempdir().unwrap();
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = EnvGuard::set("CODEX_HOME", root.path().join("codex").to_str().unwrap());
    let log_path = root.path().join("concurrent-manual-input.jsonl");
    let ordinary_question = r#"{"id":98,"method":"item/tool/requestUserInput","params":{"threadId":"thread-input","turnId":"turn-input","itemId":"ordinary-question","questions":[{"id":"goal","question":"Continue?","options":[{"label":"Yes","description":"Continue the task."}]}],"autoResolutionMs":null}}"#;
    let mcp_question = r#"{"id":99,"method":"mcpServer/elicitation/request","params":{"threadId":"thread-input","turnId":"turn-input","serverName":"wegent-sites","mode":"form","message":"Choose access.","requestedSchema":{"type":"object","properties":{"audience":{"type":"string","enum":["all","owner"]}},"required":["audience"]}}}"#;
    // Keep the turn running after both replies, so turn completion cannot hide a status bug.
    let binary = write_fake_codex_interaction(
        &log_path,
        "fake-codex-concurrent-manual-input",
        &format!("{ordinary_question}\n{mcp_question}"),
        0,
        0,
    );
    let (event_tx, mut events) = broadcast::channel(128);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        binary.display().to_string(),
        event_tx,
    );
    let task_id = "local-task-concurrent-manual-input";
    let created = handler.handle_runtime_rpc(json!({
        "method": "runtime.tasks.create",
        "payload": {
            "taskId": task_id, "workspacePath": "/tmp/project", "message": "ask before continuing",
            "executionRequest": codex_execution_request("ask before continuing", "/tmp/project", "gpt-5.5")
        }
    })).await.unwrap();
    assert_eq!(created["accepted"], true);
    let initial = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.block.created", |event| {
            event["payload"]["data"]["block"]["id"] == "flood-sentinel"
        })
        .is_some()
    })
    .await;
    for request_id in [98, 99] {
        assert!(
            find_runtime_event(&initial, "response.block.created", |event| {
                event["payload"]["data"]["block"]["render_payload"]["requestId"] == request_id
            })
            .is_some(),
            "both questions must be pending"
        );
    }
    assert!(
        find_runtime_event(&initial, "runtime.work.changed", |event| {
            event["payload"]["taskId"] == task_id
        })
        .is_some(),
        "entering waiting state must notify subscribers"
    );
    assert_listed_and_persisted_interaction(&handler, root.path(), task_id, true).await;
    drain_events(&mut events);

    let ordinary_response = json!({
        "requestId": 98, "interactionScope": "turn-input",
        "answers": {"goal": {"answers": ["Yes"]}}
    });
    let mcp_response = json!({
        "requestId": 99, "interactionScope": "turn-input",
        "answers": if action == "cancel" { json!({}) } else { json!({"audience": {"answers": ["owner"]}}) }
    });
    if action == "timeout" {
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(301)).await;
        tokio::time::resume();
    } else {
        send_concurrent_input_answer(
            &handler,
            task_id,
            if ordinary_first {
                ordinary_response.clone()
            } else {
                mcp_response.clone()
            },
        )
        .await;
    }
    let first_sentinel = if ordinary_first {
        "ordinary-answer-sentinel"
    } else {
        "auto-approval-sentinel"
    };
    let mcp_status = match action {
        "accept" => "answered",
        "cancel" => "cancelled",
        "timeout" => "expired",
        _ => unreachable!(),
    };
    let first_events = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.block.created", |event| {
            event["payload"]["data"]["block"]["id"] == first_sentinel
        })
        .is_some()
            && (ordinary_first || contains_mcp_settlement(received, mcp_status))
    })
    .await;
    assert_listed_and_persisted_interaction(&handler, root.path(), task_id, true).await;
    assert!(
        find_runtime_event(&first_events, "runtime.work.changed", |event| {
            event["payload"]["taskId"] == task_id
        })
        .is_none(),
        "settling only one question must not broadcast a cleared waiting state"
    );

    send_concurrent_input_answer(
        &handler,
        task_id,
        if ordinary_first {
            mcp_response
        } else {
            ordinary_response
        },
    )
    .await;
    let last_sentinel = if ordinary_first {
        "auto-approval-sentinel"
    } else {
        "ordinary-answer-sentinel"
    };
    let last_events = recv_events_until(&mut events, |received| {
        find_runtime_event(received, "response.block.created", |event| {
            event["payload"]["data"]["block"]["id"] == last_sentinel
        })
        .is_some()
            && (!ordinary_first || contains_mcp_settlement(received, mcp_status))
    })
    .await;
    assert_listed_and_persisted_interaction(&handler, root.path(), task_id, false).await;
    assert!(
        find_runtime_event(&last_events, "runtime.work.changed", |event| {
            event["payload"]["taskId"] == task_id
        })
        .is_some(),
        "answering the final question must notify subscribers"
    );
    let calls = read_json_lines(&log_path);
    assert!(calls
        .iter()
        .any(|call| call["id"] == 98 && call["result"]["answers"]["goal"]["answers"][0] == "Yes"));
    assert!(calls.iter().any(|call| call["id"] == 99
        && call["result"]["action"]
            == if action == "accept" {
                "accept"
            } else {
                "cancel"
            }));
    let stopped = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel", "payload": {"taskId": task_id}
        }))
        .await
        .unwrap();
    assert_eq!(stopped["success"], true);
}

fn contains_mcp_settlement(events: &[Value], status: &str) -> bool {
    find_runtime_event(events, "response.block.updated", |event| {
        let payload = &event["payload"]["data"]["updates"]["render_payload"];
        payload["requestId"] == 99 && payload["interactionStatus"] == status
    })
    .is_some()
}

async fn send_concurrent_input_answer(
    handler: &RuntimeWorkRpcHandler,
    task_id: &str,
    response: Value,
) {
    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {"taskId": task_id, "requestUserInputResponse": response}
        }))
        .await
        .unwrap();
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["accepted"], true, "{sent}");
}

async fn assert_listed_and_persisted_interaction(
    handler: &RuntimeWorkRpcHandler,
    executor_home: &Path,
    task_id: &str,
    waiting: bool,
) {
    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list", "payload": {}
        }))
        .await
        .unwrap();
    let task = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
        .find(|task| task["taskId"] == task_id)
        .unwrap();
    assert_eq!(
        task["running"], true,
        "the turn must remain active throughout the assertions"
    );
    let expected = if waiting {
        json!("waitingForUserInput")
    } else {
        Value::Null
    };
    assert_eq!(
        task["interactionStatus"], expected,
        "task list must reflect all pending questions"
    );
    let db = Connection::open_with_flags(
        executor_home.join("data/tasks.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let metadata: Vec<u8> = db
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    let persisted: Value = serde_json::from_slice(&metadata).unwrap();
    assert_eq!(
        persisted["interaction_status"], expected,
        "the persisted task must agree with the broadcast state"
    );
}

async fn assert_no_mcp_approval_history(handler: &RuntimeWorkRpcHandler, task_id: &str) {
    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {"taskId": task_id, "workspacePath": "/tmp/project"}
        }))
        .await
        .unwrap();
    assert!(
        transcript["messages"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|message| message["blocks"].as_array().into_iter().flatten())
            .all(|block| block["tool_name"] != "request_user_input"
                || block["render_payload"]["requestId"] != 99),
        "automatic approval must not reappear in history: {transcript}"
    );
}

#[tokio::test]
async fn runtime_tasks_auto_approve_legacy_mcp_tool_prompts_with_full_access() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-mcp-tool-prompt-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-mcp-tool-prompt-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-mcp-tool-prompt-log", "jsonl");
    let fake_codex = write_fake_codex_mcp_tool_request_user_input(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    let created = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-mcp-tool-prompt",
                "workspacePath": "/tmp/project",
                "message": "read the current board item",
                "executionRequest": {
                    "task_id": 3004,
                    "subtask_id": 4004,
                    "prompt": "read the current board item",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    assert_eq!(created["accepted"], true);

    wait_until_task_idle(&handler, "local-task-mcp-tool-prompt").await;
    wait_for_json_call(&log_path, |call| {
        call["id"] == 99
            && call["result"]["answers"]["mcp_tool_call_approval_call-board"]["answers"][0]
                == "Allow"
    })
    .await;

    let mut runtime_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        runtime_events.push(event);
    }
    assert!(
        find_runtime_event(&runtime_events, "response.block.created", |event| {
            let block = &event["payload"]["data"]["block"];
            block["tool_name"] == "request_user_input" && block["render_payload"]["requestId"] == 99
        })
        .is_none(),
        "full access should not surface legacy MCP tool approval as request_user_input"
    );
}

#[tokio::test]
async fn runtime_tasks_interrupt_and_send_unblocks_pending_request_user_input() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-interrupt-input-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-interrupt-input-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-interrupt-input-log", "jsonl");
    let fake_codex = write_fake_codex_request_user_input(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-interrupt-input",
                "workspacePath": "/tmp/project",
                "message": "ask me",
                "executionRequest": {
                    "task_id": 3002,
                    "subtask_id": 4002,
                    "prompt": "ask me",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    recv_events_until(&mut events, |runtime_events| {
        find_runtime_event(runtime_events, "response.block.created", |event| {
            event["payload"]["data"]["block"]["tool_name"] == "request_user_input"
        })
        .is_some()
    })
    .await;

    let interrupted = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.interrupt_and_send",
            "payload": {
                "taskId": "local-task-interrupt-input",
                "workspacePath": "/tmp/project",
                "message": "use the new direction",
                "executionRequest": codex_execution_request(
                    "use the new direction",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("interrupt-and-send should unblock the pending request");

    assert_eq!(interrupted["accepted"], true);
    wait_for_method_count(&log_path, "turn/start", 2).await;
    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| {
        call["id"] == 99
            && call["result"]["answers"]
                .as_object()
                .is_some_and(serde_json::Map::is_empty)
    }));
}

#[tokio::test]
async fn runtime_tasks_send_includes_local_text_attachment_content() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-text-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-text-codex-home", "dir")
            .display()
            .to_string(),
    );
    let sqlite_home = temp_path("runtime-send-text-sqlite", "dir");
    let _sqlite_home = EnvGuard::set("CODEX_SQLITE_HOME", &sqlite_home.display().to_string());
    write_codex_state_db_thread(&sqlite_home);
    let log_path = temp_path("runtime-send-text-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-text",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": {
                    "task_id": 1002,
                    "subtask_id": 2002,
                    "prompt": "first turn",
                    "project_workspace_path": "/tmp/project",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses"
                    }
                }
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_thread_mapping(&handler, "local-task-text", "thread-1").await;
    wait_for_turn_count(&log_path, 1).await;
    wait_for_response_event(&mut events, "response.completed", "turn-1").await;
    wait_until_task_idle(&handler, "local-task-text").await;
    drain_events(&mut events);

    let attachments_dir = tempfile::tempdir().unwrap();
    let attachment_path = attachments_dir.path().join("clipboard-text.txt");
    fs::write(&attachment_path, "THE_USER_PASTED_TEXT_ATTACHMENT").unwrap();
    let attachment_path = attachment_path.display().to_string();
    let attachment = json!({
        "id": -46,
        "original_filename": "clipboard-text.txt",
        "mime_type": "text/plain",
        "file_size": 31,
        "local_path": attachment_path,
        "local_preview_url": attachment_path
    });

    let sent = handler
        .handle_app_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-task-text"
                },
                "content": "我贴的是啥",
                "executionRequest": codex_execution_request("我贴的是啥", "/tmp/project", "gpt-4.1"),
                "attachments": [attachment]
            }
        }), LocalEndpointRole::Client)
        .await
        .expect("send should be accepted");

    assert_eq!(sent["success"], true);
    wait_for_turn_count(&log_path, 2).await;

    let calls = read_json_lines(&log_path);
    let last_turn_start = calls
        .iter()
        .rev()
        .find(|call| call["method"] == "turn/start")
        .expect("send should start a turn");
    let input_text = last_turn_start["params"]["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "text")
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(input_text.contains("clipboard-text.txt"));
    assert!(input_text.contains("THE_USER_PASTED_TEXT_ATTACHMENT"));
    assert!(input_text.contains("我贴的是啥"));
}

#[tokio::test]
async fn runtime_tasks_create_rejects_missing_execution_request() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-create-missing-request-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-create-missing-request-codex-home", "dir")
            .display()
            .to_string(),
    );
    let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "first turn",
                "modelId": "gpt-5.5"
            }
        }))
        .await
        .expect_err("create without executionRequest should fail fast");

    assert_eq!(error.code, "bad_request");
    assert_eq!(error.message, "executionRequest is required");
}

#[tokio::test]
async fn runtime_tasks_send_rejects_missing_execution_request() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-missing-request-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-missing-request-codex-home", "dir")
            .display()
            .to_string(),
    );
    let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "second turn",
                "modelId": "gpt-5.5"
            }
        }))
        .await
        .expect_err("send without executionRequest should fail fast");

    assert_eq!(error.code, "bad_request");
    assert_eq!(error.message, "executionRequest is required");
}

#[tokio::test]
async fn runtime_tasks_send_queues_running_local_task_only_when_requested() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-cancel-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-cancel-codex-home", "dir")
            .display()
            .to_string(),
    );
    let fake_codex = write_fake_codex_hanging_turn(&temp_path("runtime-send-cancel-log", "jsonl"));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-1",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_running(&handler, "local-task-1").await;
    let running_task = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {"runtime": "codex"}
        }))
        .await
        .expect("running task should remain listed");
    let running_execution_request = running_task["workspaces"]
        .as_array()
        .and_then(|workspaces| {
            workspaces
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
                .find(|task| task["taskId"] == "local-task-1")
        })
        .map(|task| task["runtimeHandle"]["executionRequest"].clone())
        .expect("running task should retain its execution request");

    let rejected = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "second turn"
            }
        }))
        .await
        .expect("running send should return a contract response");
    assert_eq!(
        rejected,
        json!({
            "success": false,
            "error": "runtime task is already running",
            "code": "bad_request"
        })
    );

    let queued = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "queued turn",
                "queueIfBusy": true,
                "executionRequest": codex_execution_request(
                    "queued turn",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("explicit queueing should be accepted");
    assert_eq!(queued["accepted"], true);
    assert_eq!(queued["status"], "queued");
    assert_eq!(queued["queuePosition"], 1);
    let queued_task = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {"runtime": "codex"}
        }))
        .await
        .expect("queued task should remain listed");
    let queued_execution_request = queued_task["workspaces"]
        .as_array()
        .and_then(|workspaces| {
            workspaces
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
                .find(|task| task["taskId"] == "local-task-1")
        })
        .map(|task| task["runtimeHandle"]["executionRequest"].clone())
        .expect("queued task should retain its active execution request");
    assert_eq!(
        queued_execution_request, running_execution_request,
        "queueing a follow-up must not replace the active turn context before it starts"
    );

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1"
            }
        }))
        .await
        .expect("cancel should be accepted");
    assert_eq!(cancelled["accepted"], true);
}

#[tokio::test]
async fn runtime_tasks_send_delegates_provider_turn_admission_to_codex() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-send-provider-active-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-provider-active-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-task-1", "thread-1");
    let log_path = temp_path("runtime-send-provider-active-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "second turn",
                "executionRequest": codex_execution_request(
                    "second turn",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("provider-active send should be delegated to Codex");

    assert_eq!(
        sent,
        json!({
            "success": true,
            "accepted": true,
            "deviceId": "device-1",
            "taskId": "local-task-1",
            "runtime": "codex",
            "status": "running",
            "queuePosition": null
        })
    );
    wait_for_codex_call(&log_path, "turn/start").await;
    let calls = read_json_lines(&log_path);
    assert!(
        calls
            .iter()
            .all(|call| call["method"] != "thread/read" && call["method"] != "thread/turns/list"),
        "Executor must not use a provider state snapshot to decide turn admission: {calls:?}"
    );
    assert!(
        calls.iter().any(|call| call["method"] == "turn/start"),
        "Codex must atomically decide whether the turn is started or steered: {calls:?}"
    );

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1"
            }
        }))
        .await
        .expect("delegated turn should remain cancellable");
    assert_eq!(cancelled["accepted"], true);
}

#[tokio::test]
async fn runtime_tasks_send_keeps_the_persisted_workspace_when_payload_project_changes() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-send-workspace-authority-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-workspace-authority-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task_at_workspace(
        &executor_home,
        "local-task-1",
        "thread-1",
        "/tmp/task-workspace",
    );
    let log_path = temp_path("runtime-send-workspace-authority-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/current-project",
                "taskId": "local-task-1",
                "message": "continue the existing task",
                "executionRequest": codex_execution_request(
                    "continue the existing task",
                    "/tmp/current-project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("send should be accepted");

    assert_eq!(sent["accepted"], true);
    wait_for_method_count(&log_path, "thread/resume", 1).await;
    let calls = read_json_lines(&log_path);
    let resume = calls
        .iter()
        .find(|call| call["method"] == "thread/resume")
        .expect("send should resume the existing thread");
    assert_eq!(resume["params"]["cwd"], "/tmp/task-workspace");

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list",
            "payload": {"runtime": "codex"}
        }))
        .await
        .expect("task list should load");
    let task = listed["workspaces"]
        .as_array()
        .and_then(|workspaces| {
            workspaces
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
                .find(|task| task["taskId"] == "local-task-1")
        })
        .expect("persisted task should remain listed");
    assert_eq!(task["workspacePath"], "/tmp/task-workspace");
}

#[tokio::test]
async fn concurrent_runtime_task_sends_start_only_one_turn() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-concurrent-send-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-concurrent-send-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-task-1", "thread-1");
    let log_path = temp_path("runtime-concurrent-send-log", "jsonl");
    let fake_codex = write_fake_codex_concurrent_send(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());
    let payload = json!({
        "workspacePath": "/tmp/project",
        "taskId": "local-task-1",
        "message": "next turn",
        "executionRequest": codex_execution_request("next turn", "/tmp/project", "gpt-5.5")
    });
    let first_handler = handler.clone();
    let second_handler = handler.clone();
    let first_payload = payload.clone();
    let second_payload = payload;

    let (first, second) = tokio::join!(
        first_handler.handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": first_payload
        })),
        second_handler.handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": second_payload
        }))
    );
    let responses = [
        first.expect("first concurrent send should return a contract response"),
        second.expect("second concurrent send should return a contract response"),
    ];

    assert_eq!(
        responses
            .iter()
            .filter(|response| response["accepted"] == true)
            .count(),
        1
    );
    assert_eq!(
        responses
            .iter()
            .filter(|response| response["code"] == "bad_request")
            .count(),
        1
    );
    wait_for_method_count(&log_path, "turn/start", 1).await;
    assert_eq!(
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        1
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1"
            }
        }))
        .await
        .expect("cleanup cancel should succeed");
}

#[tokio::test]
async fn queued_worktree_task_does_not_create_worktree_before_slot_is_available() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-queued-worktree-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let workspace_root = temp_path("runtime-queued-worktree-workspace", "dir");
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let _device_type = EnvGuard::set("DEVICE_TYPE", "cloud");
    let _persistent_storage = EnvGuard::set("WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED", "true");
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-queued-worktree-codex-home", "dir")
            .display()
            .to_string(),
    );
    let source = temp_path("runtime-queued-worktree-source", "dir");
    initialize_git_repository(&source);
    let log_path = temp_path("runtime-queued-worktree-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.settings.update",
            "payload": {"maxConcurrentTasks": 1}
        }))
        .await
        .expect("runtime concurrency setting should update");
    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "active-task",
                "workspacePath": "/tmp/project",
                "message": "hold the only slot",
                "executionRequest": codex_execution_request(
                    "hold the only slot",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("active task should be accepted");

    let source_path = source.display().to_string();
    let queued = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "queued-worktree-task",
                "workspacePath": source_path,
                "message": "wait for a slot",
                "execution": {
                    "workspace": {
                        "source": "git_worktree"
                    }
                },
                "executionRequest": {
                    "task_id": 1002,
                    "subtask_id": 2002,
                    "prompt": "wait for a slot",
                    "project_workspace_path": source.display().to_string(),
                    "workspace_source": "git_worktree",
                    "bot": [{"shell_type": "ClaudeCode"}],
                    "model_config": {
                        "model": "openai",
                        "model_id": "gpt-5.5",
                        "api_format": "responses",
                        "protocol": "openai-responses"
                    }
                }
            }
        }))
        .await
        .expect("worktree task should be queued");

    let planned_path = PathBuf::from(
        queued["workspacePath"]
            .as_str()
            .expect("queued task should return its planned worktree path"),
    );
    assert_eq!(queued["status"], "queued");
    assert_eq!(queued["queuePosition"], 1);
    assert_eq!(
        planned_path,
        workspace_root
            .join("worktrees/queued-worktree-task")
            .join(source.file_name().unwrap())
    );
    assert!(
        !planned_path.exists(),
        "queued task must not create a worktree before acquiring a slot"
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": planned_path.display().to_string(),
                "taskId": "queued-worktree-task"
            }
        }))
        .await
        .expect("queued task cleanup should succeed");
    assert!(
        !planned_path.exists(),
        "cancelling a queued Worktree task must not leave its planned path"
    );
    assert!(
        !planned_path.parent().unwrap().exists(),
        "cancelling a queued Worktree task must not leave its task container"
    );
    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "active-task"
            }
        }))
        .await
        .expect("active task cleanup should succeed");
}

#[tokio::test]
async fn runtime_tasks_guidance_steers_running_codex_turn() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-guidance-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-guidance-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-guidance-log", "jsonl");
    let attachments_dir = tempfile::tempdir().unwrap();
    let attachment_path = attachments_dir.path().join("notes.txt");
    std::fs::write(&attachment_path, "guidance attachment contents").unwrap();
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-guide",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_running(&handler, "local-task-guide").await;
    wait_for_method_count(&log_path, "turn/start", 1).await;
    wait_until_native_turn_recorded(&handler, "local-task-guide").await;

    let unavailable = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.guidance",
            "payload": {
                "taskId": "local-task-guide",
                "message": "do not send this partial message",
                "attachments": [{"id": -2, "filename": "missing.txt"}]
            }
        }))
        .await
        .expect_err("a missing file should reject the entire guidance");
    assert_eq!(unavailable.code, "guidance_attachment_unavailable");
    assert!(unavailable.message.contains("missing.txt"));

    let guidance = json!({
        "method": "runtime.tasks.guidance",
        "payload": {
            "workspacePath": "/tmp/project",
            "taskId": "local-task-guide",
            "attachments": [{
                "id": "-1",
                "filename": "notes.txt",
                "mime_type": "text/plain",
                "local_path": attachment_path,
            }],
            "clientGuidanceId": "guide-1",
            "additionalContext": {
                "wework.terminal.current": {
                    "kind": "application",
                    "value": "terminal output"
                }
            }
        }
    });
    // The same on-disk file is only available to the desktop IPC caller.
    let remote_error = handler
        .handle_runtime_rpc(guidance.clone())
        .await
        .expect_err("remote guidance must not read a caller-supplied local path");
    assert_eq!(remote_error.code, "guidance_attachment_unavailable");
    assert!(remote_error.message.contains("notes.txt"));

    let guided = handler
        .handle_app_runtime_rpc(guidance, LocalEndpointRole::Client)
        .await
        .expect("guidance should return a contract response");

    assert_eq!(
        guided,
        json!({
            "success": true,
            "accepted": true,
            "guidance_id": "guide-1",
            "guidanceId": "guide-1",
            "taskId": "local-task-guide",
            "turnId": "turn-1",
            "runtime": "codex"
        })
    );
    wait_for_method_count(&log_path, "turn/steer", 1).await;
    let calls = read_json_lines(&log_path);
    let steer = calls
        .iter()
        .find(|call| call["method"] == "turn/steer")
        .expect("guidance should steer the active turn");
    assert_eq!(
        steer["params"]["additionalContext"]["wework.terminal.current"]["value"],
        "terminal output"
    );
    assert!(steer["params"]["input"][0]["text"]
        .as_str()
        .is_some_and(|text| text.contains("guidance attachment contents")));
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/steer")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/interrupt")
            .count(),
        0
    );
}

#[tokio::test]
async fn runtime_tasks_guidance_corrects_a_stale_turn_id_and_retries_once() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-guidance-retry-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-guidance-retry-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-guidance-retry-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn_with_steer_mismatch(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-guide-retry",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_running(&handler, "local-task-guide-retry").await;
    wait_for_method_count(&log_path, "turn/start", 1).await;

    let guided = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.guidance",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-guide-retry",
                "message": "correct the active turn",
                "clientGuidanceId": "guide-retry"
            }
        }))
        .await
        .expect("guidance should retry with the actual active turn");

    assert_eq!(guided["accepted"], true);
    assert_eq!(guided["turnId"], "turn-1");
    wait_for_method_count(&log_path, "turn/steer", 2).await;
    let steer_turn_ids = read_json_lines(&log_path)
        .into_iter()
        .filter(|call| call["method"] == "turn/steer")
        .map(|call| {
            call["params"]["expectedTurnId"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect::<Vec<_>>();
    assert_eq!(steer_turn_ids, vec!["turn-stale", "turn-1"]);
}

#[tokio::test]
async fn completed_turn_accepts_follow_up_after_late_guidance_response() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-guidance-completion-race-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-guidance-completion-race-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-guidance-completion-race-log", "jsonl");
    let steer_release_path = temp_path("runtime-guidance-completion-race-release", "flag");
    let fake_codex = write_fake_codex_turn_completes_during_steer(&log_path, &steer_release_path);
    let (event_tx, mut events) = broadcast::channel(32);
    let handler = RuntimeWorkRpcHandler::with_event_sender(
        "device-1",
        fake_codex.display().to_string(),
        event_tx,
    );

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-guidance-completion-race",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request(
                    "first turn",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_running(&handler, "local-task-guidance-completion-race").await;

    let guidance_handler = handler.clone();
    let guidance = tokio::spawn(async move {
        guidance_handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.guidance",
                "payload": {
                    "workspacePath": "/tmp/project",
                    "taskId": "local-task-guidance-completion-race",
                    "message": "finish with this guidance",
                    "clientGuidanceId": "guide-completion-race"
                }
            }))
            .await
    });
    wait_for_response_event(&mut events, "response.completed", "turn-1").await;
    fs::write(&steer_release_path, b"release").expect("steer response should be released");
    let guided = guidance
        .await
        .expect("guidance task should not panic")
        .expect("guidance should finish after the turn completes");
    assert_eq!(guided["accepted"], true);

    let follow_up = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-guidance-completion-race",
                "message": "follow up after the visible completion",
                "executionRequest": codex_execution_request(
                    "follow up after the visible completion",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("follow-up should return a contract response");

    assert_eq!(
        follow_up["accepted"], true,
        "a late guidance response must not restore the completed task's running state: {follow_up}"
    );
}

#[tokio::test]
async fn refreshed_transcript_resumes_the_thread_before_reading_its_snapshot() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-transcript-refresh-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-transcript-refresh-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-transcript-refresh-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-transcript-refresh",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_idle(&handler, "local-task-transcript-refresh").await;

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "local-task-transcript-refresh",
                "workspacePath": "/tmp/project",
                "refresh": true
            }
        }))
        .await
        .expect("refresh should resume and read the thread");

    assert_eq!(transcript["success"], true);
    wait_for_method_count(&log_path, "thread/resume", 1).await;
    wait_for_method_count(&log_path, "thread/turns/list", 1).await;
    let calls = read_json_lines(&log_path);
    let resume_index = calls
        .iter()
        .rposition(|call| call["method"] == "thread/resume")
        .expect("refresh should resume the thread");
    let read_index = calls
        .iter()
        .rposition(|call| call["method"] == "thread/read")
        .expect("refresh should read thread metadata");
    let list_index = calls
        .iter()
        .rposition(|call| call["method"] == "thread/turns/list")
        .expect("refresh should list the thread turns");
    assert!(resume_index < read_index);
    assert!(read_index < list_index);
}

#[tokio::test]
async fn refreshed_transcript_reads_without_resuming_an_active_thread() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-active-transcript-refresh-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-active-transcript-refresh-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-active-transcript-refresh-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-active-transcript-refresh",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_method_count(&log_path, "turn/start", 1).await;
    wait_until_native_turn_recorded(&handler, "local-task-active-transcript-refresh").await;

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "local-task-active-transcript-refresh",
                "workspacePath": "/tmp/project",
                "refresh": true
            }
        }))
        .await
        .expect("refresh should read the active thread");

    assert_eq!(transcript["success"], true);
    wait_for_method_count(&log_path, "thread/turns/list", 1).await;
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/resume")
            .count(),
        0
    );
}

#[tokio::test]
async fn active_transcript_without_a_snapshot_reads_provider_history() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-active-transcript-no-snapshot-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-active-transcript-no-snapshot-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-active-transcript-no-snapshot-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-active-transcript-no-snapshot",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_method_count(&log_path, "turn/start", 1).await;
    wait_until_native_turn_recorded(&handler, "local-task-active-transcript-no-snapshot").await;

    let transcript = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.transcript",
            "payload": {
                "taskId": "local-task-active-transcript-no-snapshot",
                "workspacePath": "/tmp/project"
            }
        }))
        .await
        .expect("active transcript should restore provider history");

    assert_eq!(transcript["success"], true);
    wait_for_method_count(&log_path, "thread/turns/list", 1).await;
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/resume")
            .count(),
        0
    );
}

#[tokio::test]
async fn runtime_tasks_interrupt_and_send_starts_a_new_turn_after_interrupting() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-interrupt-send-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-interrupt-send-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-interrupt-send-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-interrupt-send",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_until_task_running(&handler, "local-task-interrupt-send").await;
    wait_for_method_count(&log_path, "turn/start", 1).await;

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.interrupt_and_send",
            "payload": {
                "taskId": "local-task-interrupt-send",
                "workspacePath": "/tmp/project",
                "message": "replace the current direction",
                "executionRequest": codex_execution_request(
                    "replace the current direction",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("interrupt-and-send should be accepted");

    assert_eq!(response["accepted"], true);
    wait_for_method_count(&log_path, "turn/start", 2).await;
    let methods = read_json_lines(&log_path)
        .into_iter()
        .filter_map(|call| call["method"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    let interrupt_index = methods
        .iter()
        .position(|method| method == "turn/interrupt")
        .expect("active turn should be interrupted");
    let second_start_index = methods
        .iter()
        .enumerate()
        .filter(|(_, method)| method.as_str() == "turn/start")
        .nth(1)
        .map(|(index, _)| index)
        .expect("a second turn should start");
    assert!(interrupt_index < second_start_index);
}

#[tokio::test]
async fn runtime_tasks_interrupt_and_send_interrupts_a_provider_only_active_turn() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-provider-interrupt-send-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-provider-interrupt-send-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-task-1", "thread-1");
    let log_path = temp_path("runtime-provider-interrupt-send-log", "jsonl");
    let fake_codex = write_fake_codex_hanging_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let response = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.interrupt_and_send",
            "payload": {
                "taskId": "local-task-1",
                "workspacePath": "/tmp/project",
                "message": "replace the recovered provider turn",
                "executionRequest": codex_execution_request(
                    "replace the recovered provider turn",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("provider-only interrupt-and-send should return a contract response");

    assert_eq!(response["accepted"], true);
    wait_for_method_count(&log_path, "turn/start", 1).await;
    let methods = read_json_lines(&log_path)
        .into_iter()
        .filter_map(|call| call["method"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    let interrupt_index = methods
        .iter()
        .position(|method| method == "turn/interrupt")
        .expect("the persisted provider turn should be interrupted");
    let start_index = methods
        .iter()
        .position(|method| method == "turn/start")
        .expect("the replacement turn should start");
    assert!(interrupt_index < start_index);
}

#[tokio::test]
async fn runtime_tasks_cancel_interrupts_running_codex_turn_without_killing_app_server() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-cancel-kill-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-cancel-kill-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-cancel-kill-log", "jsonl");
    let fake_codex = write_fake_codex_interruptible_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-cancel",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    let pid = wait_for_logged_pid(&log_path, "persistent-pid:").await;
    wait_for_method_count(&log_path, "turn/start", 1).await;

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-cancel"
            }
        }))
        .await
        .expect("cancel should be accepted");

    assert_eq!(cancelled["accepted"], true);
    wait_for_method_count(&log_path, "turn/interrupt", 1).await;
    assert_eq!(
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "thread/unsubscribe")
            .count(),
        0,
        "cancellation must keep the subscription until Codex terminal output is observed"
    );
    assert_process_alive(pid);
}

#[tokio::test]
async fn runtime_tasks_cancel_uses_startup_interrupt_before_first_turn_progress() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-cancel-startup-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-cancel-startup-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-cancel-startup-log", "jsonl");
    let fake_codex = write_fake_codex_startup_interrupt_race(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-cancel-startup",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_method_count(&log_path, "turn/start", 1).await;

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-cancel-startup"
            }
        }))
        .await
        .expect("cancel should be accepted");

    assert_eq!(cancelled["accepted"], true);
    wait_for_method_count(&log_path, "turn/interrupt", 1).await;
    let interrupt = read_json_lines(&log_path)
        .into_iter()
        .find(|call| call["method"] == "turn/interrupt")
        .expect("startup turn should be interrupted");
    assert_eq!(interrupt["params"]["turnId"], "");
}

#[tokio::test]
async fn runtime_tasks_cancel_does_not_kill_shared_app_server_process_group() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-cancel-group-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-cancel-group-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-cancel-group-log", "jsonl");
    let fake_codex = write_fake_codex_spawns_worker(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-task-cancel-group",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    let parent_pid = wait_for_logged_pid(&log_path, "persistent-pid:").await;
    let worker_pid = wait_for_logged_pid(&log_path, "worker-pid:").await;

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-cancel-group"
            }
        }))
        .await
        .expect("cancel should be accepted");

    assert_eq!(cancelled["accepted"], true);
    wait_for_method_count(&log_path, "turn/interrupt", 1).await;
    assert_process_alive(parent_pid);
    assert_process_alive(worker_pid);
    kill_process(worker_pid);
}

#[tokio::test]
async fn runtime_tasks_send_after_cancel_resumes_started_thread_not_local_task_id() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-guide-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-guide-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-send-guide-log", "jsonl");
    let fake_codex = write_fake_codex_slow_first_turn(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.create",
            "payload": {
                "taskId": "local-visible-task",
                "workspacePath": "/tmp/project",
                "message": "first turn",
                "executionRequest": codex_execution_request("first turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("create should be accepted");
    wait_for_thread_mapping(&handler, "local-visible-task", "thread-1").await;
    wait_for_method_count(&log_path, "turn/start", 1).await;

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-visible-task"
            }
        }))
        .await
        .expect("cancel should be accepted");

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-visible-task",
                "message": "second turn",
                "executionRequest": codex_execution_request("second turn", "/tmp/project", "gpt-5.5")
            }
        }))
        .await
        .expect("send should be accepted");
    assert_eq!(sent["accepted"], true);

    wait_for_method_count(&log_path, "thread/resume", 1).await;
    let calls = read_json_lines(&log_path);
    let resume = calls
        .iter()
        .rev()
        .find(|call| call["method"] == "thread/resume")
        .expect("send should resume a provider thread");
    assert_eq!(resume["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_cancel_rejects_the_matching_pre_dispatch_send() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-cancel-pre-dispatch-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-cancel-pre-dispatch-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-task-1", "thread-1");
    let log_path = temp_path("runtime-cancel-pre-dispatch-log", "jsonl");
    let fake_codex = write_fake_codex_concurrent_send(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "thread-1",
                "clientUserMessageId": "cancelled-before-dispatch"
            }
        }))
        .await
        .expect("cancel should be accepted");
    assert_eq!(cancelled["accepted"], true);

    let duplicate = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "taskId": "thread-1",
                "clientUserMessageId": "cancelled-before-dispatch"
            }
        }))
        .await
        .expect("repeating the same pending cancellation should be accepted");
    assert_eq!(duplicate["accepted"], true);

    let cancelled_again = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "thread-1",
                "clientUserMessageId": "cancelled-after-second-cancel"
            }
        }))
        .await
        .expect("a second pending cancel should be accepted");
    assert_eq!(cancelled_again["accepted"], true);

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list", "payload": {"runtime": "codex"}
        }))
        .await
        .expect("cancelled task should remain listed");
    let task = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
        .find(|task| task["taskId"] == "local-task-1")
        .expect("cancelled task should be present");
    assert_eq!(task["status"], "cancelled");
    assert_eq!(task["running"], false);

    let stale = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "stale prompt",
                "clientUserMessageId": "cancelled-before-dispatch",
                "executionRequest": codex_execution_request(
                    "stale prompt",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("stale send should return a contract response");
    assert_eq!(stale["accepted"], false);
    assert_eq!(stale["code"], "cancelled");
    assert_eq!(
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        0,
        "the cancelled pre-dispatch send must not start a native turn"
    );

    let later_stale = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "second stale prompt",
                "clientUserMessageId": "cancelled-after-second-cancel",
                "executionRequest": codex_execution_request(
                    "second stale prompt",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("second stale send should return a contract response");
    assert_eq!(later_stale["accepted"], false);
    assert_eq!(later_stale["code"], "cancelled");
    assert_eq!(
        read_json_lines(&log_path)
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        0,
        "a second pending cancel must not overwrite the first cancellation record"
    );

    let replacement = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1",
                "message": "replacement prompt",
                "clientUserMessageId": "replacement-prompt",
                "executionRequest": codex_execution_request(
                    "replacement prompt",
                    "/tmp/project",
                    "gpt-5.5"
                )
            }
        }))
        .await
        .expect("replacement send should be accepted");
    assert_eq!(replacement["accepted"], true);
    wait_for_method_count(&log_path, "turn/start", 1).await;
}

#[tokio::test]
async fn runtime_tasks_cancel_preserves_a_completed_terminal_turn() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-cancel-completed-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-cancel-completed-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-task-1", "thread-1");
    let log_path = temp_path("runtime-cancel-completed-log", "jsonl");
    let fake_codex = write_fake_codex_concurrent_send(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list", "payload": {"runtime": "codex"}
        }))
        .await
        .expect("task list should initialize the shared provider");

    let cancelled = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.cancel",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "local-task-1"
            }
        }))
        .await
        .expect("cancel should be accepted");
    assert_eq!(cancelled["accepted"], true);

    let listed = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.list", "payload": {"runtime": "codex"}
        }))
        .await
        .expect("completed task should remain listed");
    let task = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
        .find(|task| task["taskId"] == "local-task-1")
        .expect("completed task should be present");
    assert_eq!(task["status"], "done");
    assert_eq!(task["running"], false);
}

#[tokio::test]
async fn runtime_tasks_send_uses_nested_address_runtime_handle_without_local_index() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-address-handle-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-address-handle-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-send-address-handle-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-visible-task",
                    "runtimeHandle": {
                        "threadId": "thread-1"
                    }
                },
                "content": "continue from address handle",
                "executionRequest": codex_execution_request(
                    "continue from address handle",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("send should be accepted");
    assert_eq!(sent["accepted"], true);

    wait_for_method_count(&log_path, "thread/resume", 1).await;
    let calls = read_json_lines(&log_path);
    let resume = calls
        .iter()
        .find(|call| call["method"] == "thread/resume")
        .expect("send should resume the nested runtime handle");
    assert_eq!(resume["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_send_recovers_thread_from_unique_workspace_when_visible_task_id_is_stale() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-send-stale-visible-id-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-send-stale-visible-id-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-send-stale-visible-id-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let sent = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "runtime-visible-stale-id",
                "message": "continue stale visible task",
                "executionRequest": codex_execution_request(
                    "continue stale visible task",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("send should be accepted");
    assert_eq!(sent["accepted"], true);

    wait_for_method_count(&log_path, "thread/resume", 1).await;
    let calls = read_json_lines(&log_path);
    let list = calls
        .iter()
        .find(|call| call["method"] == "thread/list")
        .expect("send should recover from thread list");
    assert_eq!(list["params"]["sortKey"], "recency_at");
    let resume = calls
        .iter()
        .find(|call| call["method"] == "thread/resume")
        .expect("send should resume the recovered provider thread");
    assert_eq!(resume["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_rollback_reverts_the_source_turn_before_the_replacement_turn() {
    verify_rollback_inference_context(true).await
}

#[tokio::test]
async fn runtime_tasks_rollback_restores_the_api_provider_after_cold_control_resume() {
    verify_rollback_inference_context(false).await
}

async fn verify_rollback_inference_context(native: bool) {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-rollback-address-handle-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-address-handle-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-rollback-address-handle-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    std::fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-visible-task",
                    "runtimeHandle": {
                        "threadId": "thread-1"
                    }
                },
                "message": "edited from address handle",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": execution_request_with_model_config(
                    "edited from address handle",
                    "/tmp/project",
                    if native { json!({"model":"openai","model_id":"gpt-4.1","protocol":"openai-responses"}) }
                    else { json!({"model":"api-provider","model_id":"api-model","protocol":"openai-responses","base_url":"http://127.0.0.1:9/v1","api_key":"test-key"}) }
                )
            }
        }))
        .await
        .expect("rollback should be accepted");
    assert_eq!(rollback["accepted"], true);

    wait_for_method_count(&log_path, "turn/start", 1).await;
    wait_for_thread_mapping(&handler, "local-visible-task", "thread-1").await;
    let calls = read_json_lines(&log_path);
    assert!(
        calls.iter().all(|call| call["method"] != "thread/rollback"),
        "message editing must not use the deprecated provider rollback"
    );
    let revert = calls
        .iter()
        .find(|call| call["method"] == "thread/revert")
        .expect("editing should revert the provider thread before the source turn");
    assert_eq!(revert["params"]["threadId"], "thread-1");
    assert_eq!(revert["params"]["beforeTurnId"], "turn-1");
    let resume_index = calls
        .iter()
        .position(|call| call["method"] == "thread/resume")
        .expect("editing must load the thread before reverting its history");
    let revert_index = calls
        .iter()
        .position(|call| call["method"] == "thread/revert")
        .expect("editing should revert the loaded thread");
    assert!(
        resume_index < revert_index,
        "revert must run only after thread/resume has loaded the thread"
    );
    let inference_resume = calls
        .iter()
        .enumerate()
        .find(|(index, call)| *index > revert_index && call["method"] == "thread/resume")
        .expect("the replacement must restore its inference context after control-only revert");
    assert_eq!(inference_resume.1["params"]["modelProvider"], "~");
    assert_eq!(
        inference_resume.1["params"]["config"]["model_providers.~"]["supports_websockets"], false,
        "replacement inference context must use HTTP Responses"
    );
    assert_eq!(
        inference_resume.1["params"]["config"]["model_providers.~"]["requires_openai_auth"],
        native
    );
    let turn_start = calls
        .iter()
        .find(|call| call["method"] == "turn/start")
        .expect("editing should start a replacement turn");
    assert_eq!(turn_start["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_rollback_keeps_replacement_turn_for_legacy_threads() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-rollback-legacy-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-legacy-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-rollback-legacy-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-visible-task",
                    "runtimeHandle": {
                        "threadId": "thread-1"
                    }
                },
                "message": "edited legacy thread",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": codex_execution_request(
                    "edited legacy thread",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("legacy rollback should be accepted");
    assert_eq!(rollback["accepted"], true);

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    assert!(
        calls.iter().all(|call| call["method"] != "thread/revert"),
        "legacy threads must not call thread/revert"
    );
    let resume = calls
        .iter()
        .find(|call| call["method"] == "thread/resume")
        .expect("legacy editing should resume the thread");
    assert_eq!(resume["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_rollback_reverts_persisted_temporary_threads() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-rollback-temporary-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-temporary-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_runtime_task(
        &executor_home,
        "temporary-task",
        "thread-1",
        "/tmp/project",
        json!({
            "threadId": "thread-1",
            "executionRequest": {
                "ephemeral": true,
                "persist_runtime_thread": true
            }
        }),
        true,
    );
    let log_path = temp_path("runtime-rollback-temporary-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    std::fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "temporary-task",
                    "runtimeHandle": {"threadId": "thread-1"}
                },
                "message": "edited temporary chat",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": codex_execution_request(
                    "edited temporary chat",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("editing a persisted temporary chat should be accepted");
    assert_eq!(rollback["accepted"], true);

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    let resume_index = calls
        .iter()
        .position(|call| call["method"] == "thread/resume")
        .expect("editing a persisted temporary chat must load its native thread");
    let revert_index = calls
        .iter()
        .position(|call| call["method"] == "thread/revert")
        .expect("persisted temporary history must be reverted instead of appended");
    assert!(resume_index < revert_index);
}

#[tokio::test]
async fn runtime_tasks_rollback_keeps_ephemeral_threads_direct() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-rollback-ephemeral-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-ephemeral-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_runtime_task(
        &executor_home,
        "ephemeral-task",
        "thread-1",
        "/tmp/project",
        json!({
            "threadId": "thread-1",
            "executionRequest": {
                "ephemeral": true
            }
        }),
        true,
    );
    let log_path = temp_path("runtime-rollback-ephemeral-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "ephemeral-task",
                    "runtimeHandle": {"threadId": "thread-1"}
                },
                "message": "edited ephemeral chat",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": codex_execution_request(
                    "edited ephemeral chat",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("editing an ephemeral chat should be accepted");
    assert_eq!(rollback["accepted"], true);

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    assert!(
        calls.iter().all(|call| call["method"] != "thread/revert"),
        "ephemeral threads do not support thread/revert"
    );
    assert!(
        calls.iter().all(|call| call["method"] != "thread/resume"),
        "ephemeral edits must keep the loaded thread direct"
    );
    let turn_start = calls
        .iter()
        .find(|call| call["method"] == "turn/start")
        .expect("ephemeral editing should start the replacement turn");
    assert_eq!(turn_start["params"]["threadId"], "thread-1");
}

#[tokio::test]
async fn runtime_tasks_rollback_uses_the_task_agent_home() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-rollback-agent-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let workbench_home = temp_path("runtime-rollback-workbench-home", "dir");
    let _workbench_home = EnvGuard::set(
        "WEGENT_WORKBENCH_HOME",
        &workbench_home.display().to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-agent-default-home", "dir")
            .display()
            .to_string(),
    );
    seed_runtime_task(
        &executor_home,
        "agent-home-task",
        "thread-1",
        "/tmp/project",
        json!({
            "threadId": "thread-1",
            "executionRequest": {
                "user_id": 1,
                "bot": [{"id": 42, "shell_type": "codex"}],
                "team_id": 7,
                "team_namespace": "default",
                "team_name": "assistant",
                "user_name": "alice"
            }
        }),
        false,
    );
    let log_path = temp_path("runtime-rollback-agent-home-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    std::fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    let expected_home = workbench_home.join("agents/alice/default/assistant");
    std::fs::write(
        format!("{}.expected-home", log_path.display()),
        expected_home.display().to_string(),
    )
    .unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "agent-home-task",
                    "runtimeHandle": {"threadId": "thread-1"}
                },
                "message": "edited in the named agent home",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": codex_execution_request(
                    "edited in the named agent home",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("editing should use the task's named agent home");
    assert_eq!(rollback["accepted"], true);

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    assert!(calls.iter().any(|call| call["method"] == "thread/revert"));
}

#[tokio::test]
async fn runtime_tasks_rollback_serializes_with_concurrent_send() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-edit-send-race-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-edit-send-race-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-edit-race", "thread-1");
    let log_path = temp_path("runtime-edit-send-race-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    let hold_revert =
        TestHoldFile::create(PathBuf::from(format!("{}.hold-revert", log_path.display())));
    let hold_turn =
        TestHoldFile::create(PathBuf::from(format!("{}.hold-turn", log_path.display())));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let rollback_handler = handler.clone();
    let rollback = tokio::spawn(async move {
        rollback_handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.rollback",
                "payload": {
                    "address": {
                        "deviceId": "device-1",
                        "workspacePath": "/tmp/project",
                        "taskId": "local-edit-race",
                        "runtimeHandle": {"threadId": "thread-1"}
                    },
                    "message": "edited prompt",
                    "messageId": "user-last",
                    "retrySourceTurnId": "turn-1",
                    "executionRequest": codex_execution_request(
                        "edited prompt",
                        "/tmp/project",
                        "gpt-4.1"
                    )
                }
            }))
            .await
    });
    wait_for_method_count(&log_path, "thread/revert", 1).await;

    let send_handler = handler.clone();
    let send = tokio::spawn(async move {
        send_handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.send",
                "payload": {
                    "workspacePath": "/tmp/project",
                    "taskId": "thread-1",
                    "message": "follow up after edit",
                    "queueIfBusy": true,
                    "executionRequest": codex_execution_request(
                        "follow up after edit",
                        "/tmp/project",
                        "gpt-4.1"
                    )
                }
            }))
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/revert")
            .count(),
        1,
        "a concurrent send must not start another history edit"
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count(),
        0,
        "a concurrent send must wait for the edit to admit its replacement turn"
    );
    assert!(
        !send.is_finished(),
        "the concurrent send should still be blocked by the shared task gate"
    );

    hold_revert.release();
    let rollback_response = tokio::time::timeout(std::time::Duration::from_secs(10), rollback)
        .await
        .expect("rollback should finish after the held revert is released")
        .expect("rollback task should not panic")
        .expect("rollback should be accepted");
    assert_eq!(rollback_response["accepted"], true);
    let send_response = tokio::time::timeout(std::time::Duration::from_secs(10), send)
        .await
        .expect("queued send should finish after the edit admits its turn")
        .expect("send task should not panic")
        .expect("queued send should return a response");
    assert_eq!(send_response["accepted"], true);
    assert_eq!(
        send_response["status"], "queued",
        "the follow-up must queue behind the replacement turn"
    );
    let unqueued_send = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.send",
            "payload": {
                "workspacePath": "/tmp/project",
                "taskId": "thread-1",
                "message": "must not start while the edited turn is active",
                "queueIfBusy": false,
                "executionRequest": codex_execution_request(
                    "must not start while the edited turn is active",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect("busy send should return a contract response");
    assert_eq!(unqueued_send["success"], false);
    assert_eq!(unqueued_send["code"], "bad_request");

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    let first_turn_start = calls
        .iter()
        .find(|call| call["method"] == "turn/start")
        .expect("the edit should start its replacement turn");
    assert!(
        turn_start_input_text(first_turn_start).contains("edited prompt"),
        "the first turn must preserve the edited prompt"
    );

    hold_turn.release();
    wait_for_method_count(&log_path, "turn/start", 2).await;
    let calls = read_json_lines(&log_path);
    let turn_starts = calls
        .iter()
        .filter(|call| call["method"] == "turn/start")
        .collect::<Vec<_>>();
    assert_eq!(turn_starts.len(), 2);
    assert!(
        turn_start_input_text(turn_starts[1]).contains("follow up after edit"),
        "the queued follow-up must start after the edited turn"
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/revert")
            .count(),
        1,
        "the follow-up must not trigger another history revert"
    );
}

#[tokio::test]
async fn runtime_tasks_rollback_serializes_concurrent_edits() {
    let _lock = env_lock().await;
    let executor_home = temp_path("runtime-edit-edit-race-home", "dir");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-edit-edit-race-codex-home", "dir")
            .display()
            .to_string(),
    );
    seed_persisted_runtime_task(&executor_home, "local-edit-race", "thread-1");
    let log_path = temp_path("runtime-edit-edit-race-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    let hold_revert =
        TestHoldFile::create(PathBuf::from(format!("{}.hold-revert", log_path.display())));
    let hold_turn =
        TestHoldFile::create(PathBuf::from(format!("{}.hold-turn", log_path.display())));
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let first_handler = handler.clone();
    let first = tokio::spawn(async move {
        first_handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.rollback",
                "payload": {
                    "address": {
                        "deviceId": "device-1",
                        "workspacePath": "/tmp/project",
                        "taskId": "local-edit-race",
                        "runtimeHandle": {"threadId": "thread-1"}
                    },
                    "message": "first edit wins",
                    "messageId": "user-last",
                    "retrySourceTurnId": "turn-1",
                    "executionRequest": codex_execution_request(
                        "first edit wins",
                        "/tmp/project",
                        "gpt-4.1"
                    )
                }
            }))
            .await
    });
    wait_for_method_count(&log_path, "thread/revert", 1).await;

    let second_handler = handler.clone();
    let second = tokio::spawn(async move {
        second_handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.rollback",
                "payload": {
                    "address": {
                        "deviceId": "device-1",
                        "workspacePath": "/tmp/project",
                        "taskId": "thread-1",
                        "runtimeHandle": {"threadId": "thread-1"}
                    },
                    "message": "second edit must not interleave",
                    "messageId": "user-last",
                    "retrySourceTurnId": "turn-1",
                    "executionRequest": codex_execution_request(
                        "second edit must not interleave",
                        "/tmp/project",
                        "gpt-4.1"
                    )
                }
            }))
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let calls = read_json_lines(&log_path);
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/revert")
            .count(),
        1,
        "concurrent edits must not revert the same history twice"
    );
    assert!(
        !second.is_finished(),
        "the second edit should wait for the first edit's turn admission"
    );

    hold_revert.release();
    let first_response = tokio::time::timeout(std::time::Duration::from_secs(10), first)
        .await
        .expect("first edit should finish after the held revert is released")
        .expect("first edit task should not panic")
        .expect("first edit should be accepted");
    assert_eq!(first_response["accepted"], true);
    let second_response = tokio::time::timeout(std::time::Duration::from_secs(10), second)
        .await
        .expect("second edit should return while the replacement turn is active")
        .expect("second edit task should not panic")
        .expect("second edit should return a contract response");
    assert_eq!(second_response["accepted"], false);
    assert_eq!(second_response["code"], "bad_request");
    wait_until_task_running(&handler, "local-edit-race").await;

    wait_for_method_count(&log_path, "turn/start", 1).await;
    let calls = read_json_lines(&log_path);
    let turn_starts = calls
        .iter()
        .filter(|call| call["method"] == "turn/start")
        .collect::<Vec<_>>();
    assert_eq!(turn_starts.len(), 1);
    assert!(
        turn_start_input_text(turn_starts[0]).contains("first edit wins"),
        "the winning edit must remain the admitted prompt"
    );
    assert!(
        !turn_start_input_text(turn_starts[0]).contains("second edit must not interleave"),
        "the blocked edit must not replace the admitted prompt"
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/revert")
            .count(),
        1,
        "the blocked edit must not revert history"
    );
    hold_turn.release();
}

#[tokio::test]
async fn runtime_tasks_rollback_does_not_send_after_a_failed_revert() {
    let _lock = env_lock().await;
    let _home = EnvGuard::set(
        "WEGENT_EXECUTOR_HOME",
        &temp_path("runtime-rollback-failure-home", "dir")
            .display()
            .to_string(),
    );
    let _codex_home = EnvGuard::set(
        "CODEX_HOME",
        &temp_path("runtime-rollback-failure-codex-home", "dir")
            .display()
            .to_string(),
    );
    let log_path = temp_path("runtime-rollback-failure-log", "jsonl");
    let fake_codex = write_fake_codex(&log_path);
    std::fs::write(format!("{}.paginated-thread", log_path.display()), "").unwrap();
    std::fs::write(format!("{}.fail-revert", log_path.display()), "").unwrap();
    let handler = RuntimeWorkRpcHandler::new("device-1", fake_codex.display().to_string());

    let error = handler
        .handle_runtime_rpc(json!({
            "method": "runtime.tasks.rollback",
            "payload": {
                "address": {
                    "deviceId": "device-1",
                    "workspacePath": "/tmp/project",
                    "taskId": "local-visible-task",
                    "runtimeHandle": {
                        "threadId": "thread-1"
                    }
                },
                "message": "edited after revert failure",
                "messageId": "user-last",
                "retrySourceTurnId": "turn-1",
                "executionRequest": codex_execution_request(
                    "edited after revert failure",
                    "/tmp/project",
                    "gpt-4.1"
                )
            }
        }))
        .await
        .expect_err("failed revert must not be reported as accepted");

    assert_eq!(error.code, "thread_revert_failed");
    let calls = read_json_lines(&log_path);
    assert!(
        calls.iter().all(|call| call["method"] != "turn/start"),
        "a failed revert must not start the replacement turn"
    );
}

fn write_fake_codex(log_path: &Path) -> PathBuf {
    // Share one executable across the suite while keeping per-case process identities and logs.
    static BINARY: OnceLock<PathBuf> = OnceLock::new();
    let path = log_path.with_extension("sh");
    assert_eq!(log_path.extension().unwrap(), "jsonl");
    fs::hard_link(BINARY.get_or_init(create_fake_codex), &path).unwrap();
    path
}

fn create_fake_codex() -> PathBuf {
    let path = temp_path("fake-codex-send", "sh");
    let content = format!(
        r#"#!/bin/sh
LOG_PATH="${{0%.sh}}.{}"
turn_count=0
active_thread_id=thread-1
reverted=0
thread_loaded=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/read"'*)
      if [ -f "$LOG_PATH.expected-home" ] && [ "${{CODEX_HOME:-}}" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32603,"message":"thread/read used the wrong Codex home"}}}}'
        continue
      fi
      history_mode=legacy
      if [ -f "$LOG_PATH.paginated-thread" ]; then
        history_mode=paginated
      fi
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","historyMode":"'"$history_mode"'","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      if [ "$reverted" = 1 ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-1","createdAt":1780000000,"itemsView":"notLoaded"}}],"nextCursor":null,"backwardsCursor":null}}}}'
      fi
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"turnId":"turn-1","item":{{"id":"user-1","type":"userMessage","content":[{{"type":"text","text":"first turn"}}]}}}},{{"turnId":"turn-1","item":{{"id":"agent-1","type":"agentMessage","text":"done","phase":"final_answer"}}}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      thread_loaded=1
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      if [ -f "$LOG_PATH.expected-home" ] && [ "${{CODEX_HOME:-}}" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32603,"message":"thread/resume used the wrong Codex home"}}}}'
        continue
      fi
      case "$line" in
        *'"threadId":"thread-fork-1"'*)
          active_thread_id=thread-fork-1
          ;;
        *)
          active_thread_id=thread-1
          ;;
      esac
      thread_loaded=1
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"'"$active_thread_id"'"}}}}}}'
      ;;
    *'"method":"thread/fork"'*)
      thread_loaded=1
      case "$line" in
        *'"lastTurnId":"missing-turn"'*)
          printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32602,"message":"fork turn was not found"}}}}'
          ;;
        *'"lastTurnId":"turn-1"'*)
          active_thread_id=thread-fork-1
          printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-fork-1"}}}}}}'
          ;;
        *)
          printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
          ;;
      esac
      ;;
    *'"method":"thread/inject_items"'*|*'"method":"thread/settings/update"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/goal/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":{{"threadId":"thread-1","objective":"ship goal-first","status":"active","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1780000000,"updatedAt":1780000000}}}}}}'
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-1","turn":{{"id":"goal-turn-1","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-1","turnId":"goal-turn-1","delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"thread/goal/updated","params":{{"threadId":"thread-1","turnId":"goal-turn-1","goal":{{"threadId":"thread-1","objective":"ship goal-first","status":"complete","tokenBudget":null,"tokensUsed":10,"timeUsedSeconds":1,"createdAt":1780000000,"updatedAt":1780000001}}}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"goal-turn-1","status":"completed"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/rollback"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/revert"'*)
      if [ -f "$LOG_PATH.expected-home" ] && [ "${{CODEX_HOME:-}}" != "$(cat "$LOG_PATH.expected-home")" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32603,"message":"thread/revert used the wrong Codex home"}}}}'
        continue
      fi
      while [ -f "$LOG_PATH.hold-revert" ]; do
        sleep 0.05
      done
      if [ "$thread_loaded" -eq 0 ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32603,"message":"thread not loaded: thread-1"}}}}'
        continue
      fi
      if [ -f "$LOG_PATH.fail-revert" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32603,"message":"revert failed"}}}}'
        continue
      fi
      reverted=1
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","historyMode":"paginated","path":"/tmp/codex/thread-1-reverted.jsonl"}},"turnsBackwardsCursor":"revert-turns","itemsBackwardsCursor":"revert-items"}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      turn_id="turn-$turn_count"
      progress_id="progress-$turn_count"
      final_id="final-$turn_count"
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"'"$turn_id"'","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"'"$active_thread_id"'","turn":{{"id":"'"$turn_id"'","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/started","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","item":{{"id":"'"$progress_id"'","type":"agentMessage","phase":"commentary"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","itemId":"'"$progress_id"'","delta":"Inspecting "}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","itemId":"'"$progress_id"'","delta":"workspace."}}}}'
      printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","item":{{"id":"'"$progress_id"'","type":"agentMessage","text":"Inspecting workspace.","phase":"commentary"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","itemId":"'"$final_id"'","delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"'"$active_thread_id"'","turnId":"'"$turn_id"'","item":{{"id":"'"$final_id"'","type":"agentMessage","text":"done","phase":"finalAnswer"}}}}}}'
      if [ -f "$LOG_PATH.hold-turn" ]; then
        (
          while [ -f "$LOG_PATH.hold-turn" ]; do
            sleep 0.05
          done
          printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"'"$active_thread_id"'","turn":{{"id":"'"$turn_id"'","status":"completed"}}}}}}'
        ) &
        continue
      fi
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"'"$active_thread_id"'","turn":{{"id":"'"$turn_id"'","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        "jsonl"
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_ephemeral_two_turns(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-ephemeral-two-turns", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
turn_count=0
thread_loaded=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"parent-thread-1","cwd":"/tmp/project","name":"Parent","preview":"parent","path":"/tmp/codex/parent-thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/fork"'*)
      thread_loaded=1
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-ephemeral"}}}}}}'
      ;;
    *'"method":"thread/inject_items"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"error":{{"message":"ephemeral threads do not support includeTurns"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"error":{{"message":"ephemeral thread should not resume"}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      thread_loaded=0
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"turn/start"'*)
      if [ "$thread_loaded" -eq 0 ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"message":"thread not found: thread-ephemeral"}}}}'
      else
        turn_count=$((turn_count + 1))
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-ephemeral","turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-ephemeral","turnId":"turn-'"$turn_count"'","itemId":"text-'"$turn_count"'","delta":"done '"$turn_count"'","phase":"finalAnswer"}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-ephemeral","turn":{{"id":"turn-'"$turn_count"'","status":"completed"}}}}}}'
      fi
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_goal_continuation(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-goal-continuation", "sh");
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-goal","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-goal.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-goal"}}}}}}'
      ;;
    *'"method":"thread/settings/update"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/goal/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":{{"threadId":"thread-goal","objective":"ship goal","status":"active","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1780000000,"updatedAt":1780000000}}}}}}'
      printf '%s\n' '{{"method":"thread/goal/updated","params":{{"threadId":"thread-goal","goal":{{"threadId":"thread-goal","objective":"ship goal","status":"active","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1780000000,"updatedAt":1780000000}}}}}}'
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-goal","turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-goal","turnId":"turn-1","delta":"first","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-goal","turn":{{"id":"turn-1","status":"completed"}}}}}}'
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-goal","turn":{{"id":"turn-2","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-goal","turnId":"turn-2","delta":"second","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"thread/goal/updated","params":{{"threadId":"thread-goal","turnId":"turn-2","goal":{{"threadId":"thread-goal","objective":"ship goal","status":"complete","tokenBudget":null,"tokensUsed":10,"timeUsedSeconds":2,"createdAt":1780000000,"updatedAt":1780000002}}}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-goal","turn":{{"id":"turn-2","status":"completed"}}}}}}'
      printf '%s\n' '{{"event":"goal-continuation-completed"}}' >> "$LOG_PATH"
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_persistent_two_turns(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-persistent-two-turns", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
turn_count=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-persistent","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-persistent.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-persistent"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-persistent"}}}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-persistent","cwd":"/tmp/project","turns":[]}}}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-1","status":"completed","itemsView":"notLoaded"}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/archive"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-persistent","turnId":"turn-'"$turn_count"'","delta":"done '"$turn_count"'","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-persistent","turn":{{"id":"turn-'"$turn_count"'","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_auxiliary_rpc_then_turn(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-auxiliary-rpc-then-turn", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
http_proxy=$(printenv HTTP_PROXY)
https_proxy=$(printenv HTTPS_PROXY)
printf '{{"env":{{"HTTP_PROXY":"%s","HTTPS_PROXY":"%s"}}}}\n' "$http_proxy" "$https_proxy" >> "$LOG_PATH"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"account/rateLimits/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"rateLimits":[]}}}}'
      ;;
    *'"method":"thread/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-shared-proxy"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-shared-proxy","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-shared-proxy","turnId":"turn-shared-proxy","delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-shared-proxy","turn":{{"id":"turn-shared-proxy","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_failed_first_turn_stays_alive(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-failed-first-turn", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
thread_start_count=0
turn_start_count=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      thread_start_count=$((thread_start_count + 1))
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-failure-'"$thread_start_count"'"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_start_count=$((turn_start_count + 1))
      if [ "$turn_start_count" -eq 1 ]; then
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"message":"synthetic turn failure"}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-recovered","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-failure-2","turn":{{"id":"turn-recovered","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-failure-2","turnId":"turn-recovered","delta":"recovered","phase":"finalAnswer"}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-failure-2","turn":{{"id":"turn-recovered","status":"completed"}}}}}}'
      fi
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_interleaved_threads(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-interleaved-threads", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
thread_start_count=0
turn_start_count=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      thread_start_count=$((thread_start_count + 1))
      if [ "$thread_start_count" -eq 1 ]; then
        thread_id='thread-a'
      else
        thread_id='thread-b'
      fi
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"'"$thread_id"'"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_start_count=$((turn_start_count + 1))
      if [ "$turn_start_count" -eq 1 ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-a","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-a","turn":{{"id":"turn-a","status":"inProgress"}}}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-b","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-b","turn":{{"id":"turn-b","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-a","turnId":"turn-a","item":{{"id":"text-a","type":"agentMessage","phase":"commentary","text":""}}}}}}'
        printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-b","turnId":"turn-b","item":{{"id":"text-b","type":"agentMessage","phase":"commentary","text":""}}}}}}'
        printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-a","turnId":"turn-a","itemId":"text-a","delta":"alpha"}}}}'
        printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-b","turnId":"turn-b","itemId":"text-b","delta":"beta"}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-a","turn":{{"id":"turn-a","status":"completed"}}}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-b","turn":{{"id":"turn-b","status":"completed"}}}}}}'
      fi
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_request_user_input(log_path: &Path) -> PathBuf {
    write_fake_codex_interaction(
        log_path,
        "fake-codex-request-user-input",
        r#"{"id":99,"method":"item/tool/requestUserInput","params":{"threadId":"thread-input","turnId":"turn-input","itemId":"item-input","questions":[{"id":"goal","header":"工作目标","question":"你希望我接下来问你哪些问题？","options":[{"label":"Work goal","description":"Focus on one concrete task."}]}],"autoResolutionMs":null}}"#,
        2200,
        99,
    )
}

fn write_fake_codex_mcp_elicitation(log_path: &Path) -> PathBuf {
    write_fake_codex_interaction(
        log_path,
        "fake-codex-mcp-elicitation",
        r#"{"id":99,"method":"mcpServer/elicitation/request","params":{"threadId":"thread-input","turnId":"turn-input","serverName":"wegent-sites","mode":"form","message":"请选择内网访问范围。","requestedSchema":{"type":"object","properties":{"audience":{"type":"string","title":"访问范围","enum":["all","owner"],"enumNames":["所有人","仅自己"]}},"required":["audience"]}}}"#,
        0,
        99,
    )
}

const MCP_TOOL_APPROVAL_REQUEST: &str = r#"{"id":99,"method":"mcpServer/elicitation/request","params":{"threadId":"thread-input","turnId":"turn-input","serverName":"GitHub","mode":"form","message":"Allow GitHub to enable pull request auto-merge?","requestedSchema":{"type":"object","properties":{}},"_meta":{"codex_approval_kind":"mcp_tool_call","persist":["session"]}}}"#;

fn write_fake_codex_mcp_tool_approval(log_path: &Path) -> PathBuf {
    write_fake_codex_interaction(
        log_path,
        "fake-codex-mcp-tool-approval",
        MCP_TOOL_APPROVAL_REQUEST,
        0,
        99,
    )
}

fn write_fake_codex_mcp_tool_request_user_input(log_path: &Path) -> PathBuf {
    write_fake_codex_interaction(
        log_path,
        "fake-codex-mcp-tool-request-user-input",
        r#"{"id":99,"method":"item/tool/requestUserInput","params":{"threadId":"thread-input","turnId":"turn-input","itemId":"call-board","questions":[{"id":"mcp_tool_call_approval_call-board","header":"Approve app tool call?","question":"Allow the wework_space MCP server to run tool \"get_board_item\"?","options":[{"label":"Allow","description":"Run the tool and continue."},{"label":"Allow for this session","description":"Run the tool and remember this choice for this session."},{"label":"Cancel","description":"Cancel this tool call."}]}],"autoResolutionMs":null}}"#,
        0,
        99,
    )
}

fn write_fake_codex_interaction(
    log_path: &Path,
    executable_prefix: &str,
    interaction_request: &str,
    notification_count: usize,
    completion_request_id: u64,
) -> PathBuf {
    let path = temp_path(executable_prefix, "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
turn_active=true
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  if printf '%s\n' "$line" | grep -q '"method":"initialize"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/list"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-input","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-input.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/start"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-input"}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/unsubscribe"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
    closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
    printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/resume"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-input"}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/read"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-input","cwd":"/tmp/project","turns":[]}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/turns/list"'; then
    if [ "$turn_active" = "true" ]; then
      turn_status='inProgress'
    else
      turn_status='interrupted'
    fi
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-input","status":"'"$turn_status"'","itemsView":"notLoaded"}}],"nextCursor":null,"backwardsCursor":null}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/items/list"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/goal/get"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"thread/name/set"'; then
    printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"turn/start"'; then
    turn_active=true
    printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-input","status":"inProgress"}}}}}}'
    printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-input","turn":{{"id":"turn-input","status":"inProgress"}}}}}}'
    printf '%s\n' '{}'
    sleep 0.1
    notification_index=0
    while [ "$notification_index" -lt {} ]; do
      printf '%s\n' '{{"method":"thread/name/updated","params":{{"threadId":"thread-noise","name":"waiting"}}}}'
      notification_index=$((notification_index + 1))
      if [ $((notification_index % 50)) -eq 0 ]; then
        sleep 0.002
      fi
    done
    printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-input","turnId":"turn-input","item":{{"id":"flood-sentinel","type":"commandExecution","status":"inProgress","command":"sentinel"}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"method":"turn/interrupt"'; then
    turn_active=false
    printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
    if [ {completion_request_id} -eq 0 ]; then
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-input","turn":{{"id":"turn-input","status":"interrupted"}}}}}}'
    fi
  elif printf '%s\n' "$line" | grep -q '"id":{}' && printf '%s\n' "$line" | grep -q '"result"'; then
    turn_active=false
    printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-input","turnId":"turn-input","itemId":"answered-message","delta":"answered","phase":"finalAnswer"}}}}'
    printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-input","turn":{{"id":"turn-input","status":"completed"}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"id":99' && printf '%s\n' "$line" | grep -q '"result"'; then
    printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-input","turnId":"turn-input","item":{{"id":"auto-approval-sentinel","type":"commandExecution","status":"inProgress","command":"approval returned"}}}}}}'
  elif printf '%s\n' "$line" | grep -q '"id":98' && printf '%s\n' "$line" | grep -q '"result"'; then
    printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-input","turnId":"turn-input","item":{{"id":"ordinary-answer-sentinel","type":"commandExecution","status":"inProgress","command":"ordinary answer returned"}}}}}}'
  fi
done
"#,
        log_path.display(),
        interaction_request,
        notification_count,
        completion_request_id
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_slow_first_turn(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-send-guide", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
turn_count=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"inProgress","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","turns":[]}}}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-1","status":"interrupted","itemsView":"notLoaded"}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
      case "$line" in
        *'second turn'*)
          printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-'"$turn_count"'","status":"completed"}}}}}}'
          ;;
      esac
      ;;
    *'"method":"turn/interrupt"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-'"$turn_count"'","status":"interrupted"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_hanging_turn(log_path: &Path) -> PathBuf {
    write_fake_codex_hanging_turn_inner(log_path, false)
}

fn write_fake_codex_hanging_turn_with_steer_mismatch(log_path: &Path) -> PathBuf {
    write_fake_codex_hanging_turn_inner(log_path, true)
}

fn write_fake_codex_turn_completes_during_steer(
    log_path: &Path,
    steer_release_path: &Path,
) -> PathBuf {
    let path = temp_path("fake-codex-guidance-completion-race", "sh");
    let _ = fs::remove_file(log_path);
    let _ = fs::remove_file(steer_release_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
STEER_RELEASE_PATH='{}'
turn_count=0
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"inProgress","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","turns":[]}}}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-1","turn":{{"id":"turn-'"$turn_count"'","status":"inProgress"}}}}}}'
      ;;
    *'"method":"turn/steer"'*)
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"completed","items":[]}}}}}}'
      while [ ! -f "$STEER_RELEASE_PATH" ]; do
        sleep 0.02
      done
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turnId":"turn-1"}}}}'
      ;;
  esac
done
"#,
        log_path.display(),
        steer_release_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_concurrent_send(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-concurrent-send", "sh");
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"idle","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/read"'*)
      (
        sleep 0.1
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","status":"idle","turns":[]}}}}}}'
      ) &
      ;;
    *'"method":"thread/turns/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"turn-0","status":"completed","completedAt":1780000000,"itemsView":"notLoaded"}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      ;;
    *'"method":"turn/interrupt"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"interrupted"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_hanging_turn_inner(log_path: &Path, steer_mismatch: bool) -> PathBuf {
    let path = temp_path("fake-codex-send-hang", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
STEER_MISMATCH='{}'
steer_count=0
turn_count=0
active_turn_id=turn-1
turn_active=true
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
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"thread-1","cwd":"/tmp/project","name":"Runtime task","preview":"runtime","path":"/tmp/codex/thread-1.jsonl","createdAt":1780000000,"updatedAt":1780000060,"status":"inProgress","turns":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"unsubscribed"}}}}'
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/read"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1","cwd":"/tmp/project","turns":[]}}}}}}'
      ;;
    *'"method":"thread/turns/list"'*)
      if [ "$turn_active" = "true" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"'"$active_turn_id"'","status":"inProgress","itemsView":"notLoaded","items":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[{{"id":"'"$active_turn_id"'","status":"interrupted","itemsView":"notLoaded","items":[]}}],"nextCursor":null,"backwardsCursor":null}}}}'
      fi
      ;;
    *'"method":"thread/items/list"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null,"backwardsCursor":null}}}}'
      ;;
    *'"method":"thread/goal/get"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"goal":null}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      turn_active=true
      turn_count=$((turn_count + 1))
      active_turn_id="turn-$turn_count"
      if [ "$STEER_MISMATCH" = "true" ]; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-stale","status":"inProgress"}}}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"'"$active_turn_id"'","status":"inProgress"}}}}}}'
      fi
      ;;
    *'"method":"turn/steer"'*)
      steer_count=$((steer_count + 1))
      if [ "$STEER_MISMATCH" = "true" ] && [ "$steer_count" -eq 1 ]; then
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-stale","status":"completed"}}}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-1","turn":{{"id":"'"$active_turn_id"'","status":"inProgress"}}}}}}'
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32602,"message":"expected active turn id `turn-stale` but found `turn-1`"}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"result":{{"turnId":"'"$active_turn_id"'"}}}}'
      fi
      ;;
    *'"method":"turn/interrupt"'*)
      turn_active=false
      if [ "$turn_count" -eq 0 ]; then turn_count=1; fi
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"'"$active_turn_id"'","status":"interrupted"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display(),
        steer_mismatch
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_hanging_initialize(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-hanging-initialize", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_interruptible_turn(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-cancel-kill", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
printf 'persistent-pid:%s\n' "$$" >> "$LOG_PATH"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      ;;
    *'"method":"turn/interrupt"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"interrupted"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_startup_interrupt_race(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-cancel-startup", "sh");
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
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      ;;
    *'"method":"turn/interrupt"'*)
      if printf '%s\n' "$line" | grep -q '"turnId":""'; then
        printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"interrupted"}}}}}}'
      else
        printf '%s\n' '{{"id":'"$request_id"',"error":{{"code":-32600,"message":"no active turn to interrupt"}}}}'
        printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      fi
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_codex_spawns_worker(log_path: &Path) -> PathBuf {
    let path = temp_path("fake-codex-cancel-group", "sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
printf 'persistent-pid:%s\n' "$$" >> "$LOG_PATH"
worker_pid=''
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"thread/name/set"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      if [ -z "$worker_pid" ]; then
        sh -c 'trap "" TERM; while true; do sleep 1; done' &
        worker_pid=$!
        printf 'worker-pid:%s\n' "$worker_pid" >> "$LOG_PATH"
      fi
      ;;
    *'"method":"turn/interrupt"'*)
      printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"interrupted"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    write_executable(
        &path,
        &wegent_executor_test_support::with_codex_bundled_catalog(&content),
    );
    path
}

fn write_fake_claude_runtime(log_path: &Path) -> PathBuf {
    let path = log_path.parent().unwrap().join("fake-claude-runtime.sh");
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
printf 'CALL\n' >> "$LOG_PATH"
previous_arg=''
input_format=''
for arg in "$@"; do
  printf '%s\n' "$arg" >> "$LOG_PATH"
  if [ "$previous_arg" = '--input-format' ]; then input_format="$arg"; fi
  previous_arg="$arg"
done
printf 'CONFIG_DIR=%s\n' "$CLAUDE_CONFIG_DIR" >> "$LOG_PATH"
if [ "$input_format" = 'stream-json' ]; then
  printf 'STDIN\n' >> "$LOG_PATH"
  cat >> "$LOG_PATH"
fi
printf '%s\n' '{{"type":"system","subtype":"init","session_id":"session-runtime-task"}}'
printf '%s\n' '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Claude reply"}}]}}}}'
printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"session_id":"session-runtime-task"}}'
"#,
        log_path.display()
    );
    write_executable(&path, &content);
    path
}

fn write_executable(path: &Path, content: &str) {
    fs::write(path, content).unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(path, permissions).unwrap();
    }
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

fn initialize_git_repository(path: &Path) {
    fs::create_dir_all(path).unwrap();
    for args in [
        vec!["init"],
        vec!["config", "user.name", "Wegent Test"],
        vec!["config", "user.email", "test@wegent.local"],
    ] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(path)
            .args(&args)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git -C {} {} failed: {}",
            path.display(),
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    fs::write(path.join("tracked.txt"), "base\n").unwrap();
    for args in [vec!["add", "."], vec!["commit", "-m", "base"]] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(path)
            .args(&args)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git -C {} {} failed: {}",
            path.display(),
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

fn write_codex_state_db_thread(sqlite_home: &Path) {
    fs::create_dir_all(sqlite_home).unwrap();
    let connection = Connection::open(sqlite_home.join("state_5.sqlite")).unwrap();
    connection
        .execute_batch(
            r#"
            CREATE TABLE threads (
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
            VALUES (
                'thread-1',
                '/tmp/codex/thread-1.jsonl',
                1780000000,
                1780000060,
                'vscode',
                'openai',
                '/tmp/project',
                'Runtime task',
                0,
                'test',
                1780000000000,
                1780000060000,
                'runtime'
            )
            "#,
            (),
        )
        .unwrap();
}

fn read_json_lines(path: &Path) -> Vec<Value> {
    let contents = fs::read_to_string(path).unwrap_or_default();
    let complete_length = contents.rfind('\n').map_or(0, |index| index + 1);
    contents[..complete_length]
        .lines()
        .filter(|line| line.trim_start().starts_with('{'))
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

fn call_index(calls: &[Value], method: &str) -> usize {
    calls
        .iter()
        .position(|call| call["method"] == method)
        .unwrap_or_else(|| panic!("expected {method} call in {calls:?}"))
}

// The first launch exports the bundled model catalog before starting the RPC server.
// Start the per-call budget only once the fake server has recorded activity.
async fn codex_call_deadline(log: &Path) -> tokio::time::Instant {
    let startup = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while !fs::metadata(log).is_ok_and(|file| file.len() > 0) {
        assert!(
            tokio::time::Instant::now() < startup,
            "fake Codex did not start logging to {log:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    tokio::time::Instant::now() + std::time::Duration::from_secs(5)
}

async fn wait_for_codex_call(path: &Path, method: &str) {
    let deadline = codex_call_deadline(path).await;
    loop {
        if read_json_lines(path)
            .iter()
            .any(|call| call["method"].as_str() == Some(method))
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "codex call {method} was not logged"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

async fn wait_for_thread_mapping(
    handler: &RuntimeWorkRpcHandler,
    local_task_id: &str,
    thread_id: &str,
) {
    for _ in 0..50 {
        let listed = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.list",
                "payload": {}
            }))
            .await
            .expect("list should succeed");
        let mapped = listed["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
            .any(|task| {
                task["taskId"] == local_task_id && task["runtimeHandle"]["threadId"] == thread_id
            });
        if mapped {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("runtime task mapping was not persisted");
}

async fn wait_for_method_count(log_path: &Path, method: &str, expected: usize) {
    for _ in 0..500 {
        let calls = read_json_lines(log_path);
        let count = calls.iter().filter(|call| call["method"] == method).count();
        if count >= expected {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("expected at least {expected} {method} calls");
}

async fn wait_for_logged_pid(log_path: &Path, prefix: &str) -> u32 {
    let deadline = codex_call_deadline(log_path).await;
    loop {
        let content = fs::read_to_string(log_path).unwrap_or_default();
        if let Some(pid) = content.lines().find_map(|line| {
            line.strip_prefix(prefix)
                .and_then(|value| value.trim().parse::<u32>().ok())
        }) {
            return pid;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for fake codex pid with prefix {prefix:?}; content:\n{content}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

fn assert_process_alive(pid: u32) {
    assert!(
        process_exists(pid),
        "cancel should not terminate shared fake codex process {pid}"
    );
}

fn kill_process(pid: u32) {
    let _ = std::process::Command::new("kill")
        .arg("-KILL")
        .arg(pid.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

fn process_exists(pid: u32) -> bool {
    std::process::Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

async fn wait_until_native_turn_recorded(handler: &RuntimeWorkRpcHandler, local_task_id: &str) {
    // A logged request precedes its response and the native turn's durable mapping.
    for _ in 0..50 {
        let listed = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.list",
                "payload": {}
            }))
            .await
            .expect("list should succeed");
        let started = listed["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
            .any(|task| {
                task["taskId"] == local_task_id
                    && task["running"] == true
                    && task["runtimeHandle"]["lastTurnId"] == "turn-1"
            });
        if started {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("native turn identity was not recorded");
}

async fn wait_until_task_running(handler: &RuntimeWorkRpcHandler, local_task_id: &str) {
    for _ in 0..50 {
        let listed = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.list",
                "payload": {}
            }))
            .await
            .expect("list should succeed");
        let running = listed["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
            .any(|task| task["taskId"] == local_task_id && task["running"] == true);
        if running {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("runtime task did not become running");
}

async fn wait_until_task_idle(handler: &RuntimeWorkRpcHandler, local_task_id: &str) {
    for _ in 0..50 {
        let listed = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.tasks.list",
                "payload": {}
            }))
            .await
            .expect("list should succeed");
        let running = listed["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
            .any(|task| task["taskId"] == local_task_id && task["running"] == true);
        if !running {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("runtime task did not become idle");
}

async fn wait_for_text_occurrence_count(log_path: &Path, pattern: &str, expected: usize) {
    for _ in 0..100 {
        let content = fs::read_to_string(log_path).unwrap_or_default();
        if content.matches(pattern).count() >= expected {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("expected at least {expected} occurrences of {pattern:?}");
}

async fn wait_for_turn_count(log_path: &Path, expected_turns: usize) {
    let deadline = codex_call_deadline(log_path).await;
    loop {
        let count = read_json_lines(log_path)
            .iter()
            .filter(|call| call["method"] == "turn/start")
            .count();
        if count >= expected_turns {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected at least {expected_turns} turn/start calls"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

async fn wait_for_json_call<F>(log_path: &Path, matches: F)
where
    F: Fn(&Value) -> bool,
{
    for _ in 0..50 {
        if read_json_lines(log_path).iter().any(&matches) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("expected JSON-RPC call was not recorded");
}

fn drain_events(events: &mut broadcast::Receiver<Value>) {
    while events.try_recv().is_ok() {}
}

async fn recv_events_until<F>(events: &mut broadcast::Receiver<Value>, mut done: F) -> Vec<Value>
where
    F: FnMut(&[Value]) -> bool,
{
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut received = Vec::new();
    loop {
        if done(&received) {
            return received;
        }

        let message = tokio::time::timeout_at(deadline, events.recv())
            .await
            .unwrap_or_else(|_| {
                let names = received
                    .iter()
                    .map(|event| event["event"].as_str().unwrap_or("<missing>"))
                    .collect::<Vec<_>>()
                    .join(", ");
                panic!("timed out waiting for expected runtime events; received: {names}");
            })
            .expect("runtime event channel should stay open");
        received.push(message);
    }
}

async fn wait_for_response_event(
    events: &mut broadcast::Receiver<Value>,
    event_name: &str,
    subtask_id: &str,
) {
    recv_events_until(events, |received| {
        find_runtime_event(received, event_name, |event| {
            event["payload"]["subtaskId"] == subtask_id
        })
        .is_some()
    })
    .await;
}

fn find_runtime_event<'a, F>(
    events: &'a [Value],
    event_name: &str,
    mut matches: F,
) -> Option<&'a Value>
where
    F: FnMut(&Value) -> bool,
{
    events
        .iter()
        .find(|event| event["event"] == event_name && matches(event))
}
