// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::acp_providers::{AcpProvider, Discovery};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use wegent_execution_contracts::ipc::RuntimeWorkHandler;

fn write_fake_agy(directory: &Path, mode: &str, fork_id: &str, log_path: &Path) -> PathBuf {
    let script_path = directory.join("fake-agy");
    let created_marker = directory.join("fork-created");
    let release_marker = directory.join("fork-release");
    let script = r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '__LOG__'
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{},"close":{},"fork":{}}}}}\n' "$id"
      ;;
    *'"method":"session/fork"'*)
      mkdir -p "$GEMINI_HOME/antigravity-acp/conversations" "$GEMINI_HOME/antigravity-acp/brain/__FORK__/scratch"
      printf 'db' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db"
      printf 'wal' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db-wal"
      printf 'shm' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db-shm"
      if [ '__MODE__' = 'slow_fork' ]; then
        printf 'ready' > '__CREATED__'
        while [ ! -f '__RELEASE__' ]; do
          sleep 0.02
        done
      elif [ '__MODE__' = 'fork_invalid_id' ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"current_mode_update","currentModeId":"default"}}}'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":""}}\n' "$id"
        continue
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"__FORK__","models":{"currentModelId":"gemini-4-neon","availableModels":[{"modelId":"gemini-4-neon","name":"Neon"}]},"modes":{"currentModeId":"accept-edits","availableModes":[{"id":"default"},{"id":"accept-edits"}]}}}\n' "$id"
      ;;
    *'"method":"session/set_model"'*|*'"method":"session/set_mode"'*|*'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      if [ '__MODE__' = 'fenced' ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"```json\n{\"suggestion\":\"继续排查\"}\n```"}}}}'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      elif [ '__MODE__' = 'tool_call' ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","name":"read_file"}}}\n'
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"{\"suggestion\":\"should-not-accept\"}"}}}}\n'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      elif [ '__MODE__' = 'permission' ]; then
        printf '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"__FORK__","toolCall":{"toolCallId":"tc-2","name":"run_command"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}\n'
        while IFS= read -r next; do
          printf '%s\n' "$next" >> '__LOG__'
          case "$next" in
            *'"method":"session/cancel"'*)
              printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$id"
              break
              ;;
          esac
        done
      elif [ '__MODE__' = 'hang' ]; then
        while IFS= read -r next; do
          printf '%s\n' "$next" >> '__LOG__'
          case "$next" in
            *'"method":"session/cancel"'*)
              printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$id"
              break
              ;;
          esac
        done
      fi
      ;;
  esac
done
"#
    .replace("__LOG__", &log_path.to_string_lossy())
    .replace("__CREATED__", &created_marker.to_string_lossy())
    .replace("__RELEASE__", &release_marker.to_string_lossy())
    .replace("__FORK__", fork_id)
    .replace("__MODE__", mode);
    fs::write(&script_path, script).unwrap();
    fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();
    script_path
}

fn setup_antigravity_task(
    handler: &RuntimeWorkRpcHandler,
    executable: &Path,
    workspace: &Path,
    parent_session_id: &str,
) -> AcpProvider {
    let mut provider = AcpProvider::antigravity();
    provider.executable = executable.to_string_lossy().into_owned();
    handler
        .persist_acp_provider(&provider, &Discovery::available_for_test(), None)
        .unwrap();
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "agy-task".into(),
        workspace.to_string_lossy().into_owned(),
        "Antigravity".into(),
        "acp",
    );
    task.status = "done".into();
    task.running = false;
    task.runtime_handle = json!({
        "providerInstanceId": ANTIGRAVITY_ID,
        "providerRevision": provider.revision(),
        "lastTurnId": "turn-1",
        "executorSession": {
            "sessionId": parent_session_id,
            "modelId": "gemini-4-neon",
        },
    });
    handler.upsert_local_task(task);
    let parent_dir = antigravity_profile_root()
        .join("default")
        .join("antigravity-acp");
    fs::create_dir_all(parent_dir.join("conversations")).unwrap();
    fs::create_dir_all(parent_dir.join("brain").join(parent_session_id)).unwrap();
    fs::write(
        parent_dir
            .join("conversations")
            .join(format!("{parent_session_id}.db")),
        "parent-db",
    )
    .unwrap();
    provider
}

fn assert_fork_artifacts_removed_and_parent_preserved(parent_id: &str, fork_id: &str) {
    let app_data = antigravity_profile_root()
        .join("default")
        .join("antigravity-acp");
    for suffix in [".db", ".db-wal", ".db-shm"] {
        assert!(
            !app_data
                .join("conversations")
                .join(format!("{fork_id}{suffix}"))
                .exists(),
            "fork artifact {suffix} must be removed"
        );
    }
    assert!(!app_data.join("brain").join(fork_id).exists());
    assert!(app_data
        .join("conversations")
        .join(format!("{parent_id}.db"))
        .exists());
    assert!(app_data.join("brain").join(parent_id).exists());
}

#[test]
fn antigravity_prediction_forks_parses_fenced_json_and_cleans_up_fork_artifacts() {
    crate::test_env::run_with_executor_home(async {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let log = temp.path().join("calls.jsonl");
        let parent_id = "11111111-1111-4111-8111-111111111111";
        let fork_id = "22222222-2222-4222-8222-222222222222";
        let fake_agy = write_fake_agy(temp.path(), "fenced", fork_id, &log);
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

        let result = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.text.predict_reply",
                "payload": {
                    "taskId": "agy-task",
                    "requestId": "reply-prediction-1",
                    "latestTurnId": "turn-1",
                }
            }))
            .await
            .unwrap();
        assert_eq!(result, json!({"suggestion": "继续排查"}));

        let calls: Vec<Value> = fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let fork = calls
            .iter()
            .find(|c| c["method"] == "session/fork")
            .unwrap();
        assert_eq!(fork["params"]["sessionId"], parent_id);
        assert_eq!(fork["params"]["mcpServers"], json!([]));
        assert!(calls
            .iter()
            .any(|c| c["method"] == "session/set_mode" && c["params"]["modeId"] == "default"));

        assert_fork_artifacts_removed_and_parent_preserved(parent_id, fork_id);
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
        assert!(handler.active_task_predictions.lock().unwrap().is_empty());
    });
}

#[test]
fn antigravity_prediction_aborts_fail_closed_on_tool_call_or_permission() {
    for mode in ["tool_call", "permission"] {
        crate::test_env::run_with_executor_home(async move {
            let temp = tempfile::tempdir().unwrap();
            let workspace = temp.path().join("workspace");
            fs::create_dir_all(&workspace).unwrap();
            let log = temp.path().join("calls.jsonl");
            let parent_id = "11111111-1111-4111-8111-111111111111";
            let fork_id = "33333333-3333-4333-8333-333333333333";
            let fake_agy = write_fake_agy(temp.path(), mode, fork_id, &log);
            let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
            setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

            let result = handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.text.predict_reply",
                    "payload": {
                        "taskId": "agy-task",
                        "requestId": format!("reply-prediction-{mode}"),
                        "latestTurnId": "turn-1",
                    }
                }))
                .await
                .unwrap();
            assert_eq!(result, json!({"suggestion": null}), "mode={mode}");
            assert_fork_artifacts_removed_and_parent_preserved(parent_id, fork_id);
        });
    }
}

#[test]
fn antigravity_prediction_cancels_when_parent_starts_new_turn_and_skips_ineligible_tasks() {
    crate::test_env::run_with_executor_home(async {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let log = temp.path().join("calls.jsonl");
        let parent_id = "11111111-1111-4111-8111-111111111111";
        let fork_id = "44444444-4444-4444-8444-444444444444";
        let fake_agy = write_fake_agy(temp.path(), "hang", fork_id, &log);
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

        for (task_id, instance, revision, status, turn_id) in [
            (
                "managed-task",
                ANTIGRAVITY_ID,
                catalog::MANAGED_REVISION,
                "done",
                "turn-1",
            ),
            ("opencode-task", "acp-opencode", "rev", "done", "turn-1"),
            ("failed-task", ANTIGRAVITY_ID, "rev", "failed", "turn-1"),
            ("stale-turn-task", ANTIGRAVITY_ID, "rev", "done", "turn-0"),
        ] {
            let mut task = RuntimeTaskLink::new_pending_with_runtime(
                task_id.into(),
                workspace.to_string_lossy().into_owned(),
                "Skip".into(),
                "acp",
            );
            task.status = status.into();
            task.running = false;
            task.runtime_handle = json!({
                "providerInstanceId": instance,
                "providerRevision": revision,
                "lastTurnId": turn_id,
                "executorSession": {"sessionId": parent_id},
            });
            handler.upsert_local_task(task);
            let res = handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.text.predict_reply",
                    "payload": {
                        "taskId": task_id,
                        "requestId": format!("req-{task_id}"),
                        "latestTurnId": "turn-1",
                    }
                }))
                .await
                .unwrap();
            assert_eq!(res, json!({"suggestion": null}), "{task_id}");
        }

        let prediction = tokio::spawn({
            let handler = handler.clone();
            async move {
                handler
                    .handle_runtime_rpc(json!({
                        "method": "runtime.text.predict_reply",
                        "payload": {
                            "taskId": "agy-task",
                            "requestId": "req-inflight",
                            "latestTurnId": "turn-1",
                        }
                    }))
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if log.exists()
                    && fs::read_to_string(&log)
                        .unwrap_or_default()
                        .contains("\"method\":\"session/prompt\"")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("prediction did not reach session/prompt");

        let (cancel, _cancelled) = oneshot::channel();
        let (_stop, stopped) = oneshot::channel();
        let exec_id = handler.start_local_task_execution("agy-task".into(), cancel, stopped);
        let cancelled_result = tokio::time::timeout(Duration::from_secs(5), prediction)
            .await
            .expect("prediction did not cancel after parent turn started")
            .unwrap()
            .unwrap();
        assert_eq!(cancelled_result, json!({"suggestion": null}));
        assert!(handler.finish_local_task_execution("agy-task", exec_id));
        assert_fork_artifacts_removed_and_parent_preserved(parent_id, fork_id);
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
        assert!(handler.active_task_predictions.lock().unwrap().is_empty());
    });
}

#[test]
fn antigravity_prediction_cleans_up_fork_artifacts_when_cancelled_during_session_fork() {
    crate::test_env::run_with_executor_home(async {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let log = temp.path().join("calls.jsonl");
        let created_marker = temp.path().join("fork-created");
        let release_marker = temp.path().join("fork-release");
        let parent_id = "11111111-1111-4111-8111-111111111111";
        let fork_id = "55555555-5555-4555-8555-555555555555";
        let fake_agy = write_fake_agy(temp.path(), "slow_fork", fork_id, &log);
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

        let prediction = tokio::spawn({
            let handler = handler.clone();
            async move {
                handler
                    .handle_runtime_rpc(json!({
                        "method": "runtime.text.predict_reply",
                        "payload": {
                            "taskId": "agy-task",
                            "requestId": "req-cancel-mid-fork",
                            "latestTurnId": "turn-1",
                        }
                    }))
                    .await
            }
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            while !created_marker.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake agy did not create fork files during session/fork");

        let cancelled = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.text.cancel",
                "payload": {
                    "taskId": "req-cancel-mid-fork",
                }
            }))
            .await
            .unwrap();
        assert_eq!(cancelled, json!({"success": true, "cancelled": true}));

        // Allow the in-flight session/fork reply to complete within the cancel grace window.
        fs::write(&release_marker, "go").unwrap();

        let result = tokio::time::timeout(Duration::from_secs(5), prediction)
            .await
            .expect("prediction did not finish after mid-fork cancel")
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({"suggestion": null}));

        let calls = fs::read_to_string(&log).unwrap();
        assert!(
            !calls.contains("\"method\":\"session/prompt\""),
            "cancelled mid-fork prediction must never send session/prompt"
        );
        assert_fork_artifacts_removed_and_parent_preserved(parent_id, fork_id);
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
        assert!(handler.active_task_predictions.lock().unwrap().is_empty());
    });
}

#[test]
fn antigravity_prediction_cleans_up_fork_artifacts_when_open_errors_after_fork_update() {
    crate::test_env::run_with_executor_home(async {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let log = temp.path().join("calls.jsonl");
        let parent_id = "11111111-1111-4111-8111-111111111111";
        let fork_id = "66666666-6666-4666-8666-666666666666";
        let fake_agy = write_fake_agy(temp.path(), "fork_invalid_id", fork_id, &log);
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

        let err = handler
            .handle_runtime_rpc(json!({
                "method": "runtime.text.predict_reply",
                "payload": {
                    "taskId": "agy-task",
                    "requestId": "req-invalid-fork-id",
                    "latestTurnId": "turn-1",
                }
            }))
            .await
            .unwrap_err();
        assert_eq!(err.code, "model_request_failed");
        assert_fork_artifacts_removed_and_parent_preserved(parent_id, fork_id);
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
        assert!(handler.active_task_predictions.lock().unwrap().is_empty());
    });
}
