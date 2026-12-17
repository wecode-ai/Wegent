// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn reply_prediction_does_not_resume_legacy_in_memory_chats() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _codex_home = ScalarEnv::set("CODEX_HOME", root.path().to_str().unwrap());
    let _wegent_codex_home = ScalarEnv::set("WEGENT_CODEX_HOME", root.path().to_str().unwrap());
    let _workbench_home = ScalarEnv::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            // A native RPC would fail: legacy chats must be rejected before process startup.
            let handler = RuntimeWorkRpcHandler::new("device-1", "unused-codex-binary");
            let mut link = RuntimeTaskLink::new_pending(
                "legacy-side-chat".into(),
                root.path().to_string_lossy().into_owned(),
                "Temporary chat".into(),
            );
            link.ephemeral = true;
            link.thread_id = Some("legacy-in-memory-thread".into());
            handler.upsert_local_task(link);

            let result = handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.text.predict_reply",
                    "payload": {
                        "taskId": "legacy-side-chat",
                        "requestId": "prediction-1"
                    }
                }))
                .await
                .unwrap();

            assert_eq!(result, json!({"suggestion": null}));
            assert!(handler.active_text_generations.lock().unwrap().is_empty());
        });
}

#[test]
fn reply_prediction_skips_completed_personal_issue_agent_runs() {
    crate::test_env::run_with_executor_home(async {
        let handler = RuntimeWorkRpcHandler::new("device-1", "unused-codex-binary");
        let mut task = RuntimeTaskLink::new_pending(
            "shared-issue".into(),
            "/tmp/project".into(),
            "Issue".into(),
        );
        task.thread_id = Some("persisted-thread".into());
        task.status = "completed".into();
        task.running = false;
        task.runtime_handle["origin"] = json!({"type":"personal_issue_agent_run"});
        task.runtime_handle["lastTurnId"] = json!("completed-turn");
        handler.upsert_local_task(task);
        let result = handler
            .handle_runtime_rpc(json!({
                "method":"runtime.text.predict_reply",
                "payload":{"taskId":"shared-issue","requestId":"after-completion"}
            }))
            .await
            .unwrap();
        assert_eq!(result, json!({"suggestion":null}));
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
    });
}

#[test]
fn reply_prediction_requires_public_task_and_thread_addresses() {
    crate::test_env::run_with_executor_home(async {
        const PRIVATE_THREAD: &str = "12345678-0000-0000-0000-000000000001";
        const PUBLIC_THREAD: &str = "12345678-0000-0000-0000-000000000002";
        let directory = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        handler.store = RuntimeWorkStore::open_device(
            directory.path().join("index.json"),
            &directory.path().join("tasks.sqlite"),
            true,
        );
        let make_task = |id: &str, thread: &str| {
            let mut link =
                RuntimeTaskLink::new_pending(id.into(), "/tmp/project".into(), "Prediction".into());
            link.thread_id = Some(thread.into());
            link.runtime_handle["lastTurnId"] = json!("completed-turn");
            link
        };
        handler
            .store
            .commit_scoped_native_restore(
                make_task("restored-task", PRIVATE_THREAD),
                None,
                &crate::runtime_work::store::NativeRestoreBinding {
                    task_id: "restored-task".into(),
                    thread_id: PRIVATE_THREAD.into(),
                    account_scope: "a".repeat(64),
                    transcript_id: "remote-transcript".into(),
                    sequence: 1,
                },
            )
            .unwrap();
        handler.upsert_local_task(make_task("ordinary-task", PUBLIC_THREAD));

        for (address, code) in [
            (json!({"taskId": "restored-task"}), "not_found"),
            (json!({"taskId": PRIVATE_THREAD}), "not_found"),
            (
                json!({"taskId": "ordinary-task", "threadId": PRIVATE_THREAD}),
                "not_found",
            ),
            (
                json!({"address": {"taskId": "ordinary-task", "threadId": PRIVATE_THREAD}}),
                "not_found",
            ),
            (json!({"taskId": "ordinary-task"}), "bad_request"),
            (json!({"taskId": PUBLIC_THREAD}), "bad_request"),
        ] {
            let mut payload = address;
            payload["requestId"] = json!("predict");
            payload["latestTurnId"] = json!("completed-turn");
            // An ordinary prediction reaches the existing model validation without spawning a CLI.
            payload["modelConfig"] = json!({});
            let result = handler
                .handle_runtime_rpc(
                    json!({"method":"runtime.text.predict_reply","payload":payload}),
                )
                .await;
            assert_eq!(result.unwrap_err().code, code, "{payload}");
            assert!(handler.active_text_generations.lock().unwrap().is_empty());
        }
    });
}
