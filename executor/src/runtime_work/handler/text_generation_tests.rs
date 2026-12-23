// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn remote_reply_prediction_only_refreshes_the_bound_cloud_model() {
    let mut source = RuntimeTaskLink::new_pending("a".into(), "/work".into(), "Reply".into());
    source.runtime_handle = json!({
        "modelSelection":{"modelType":"user","options":{
            "weworkCloudModelNamespace":"team","weworkCloudModelResourceUserId":"7"
        }},
        "executionRequest":{"model_config":{"model_id":"model","wework_model_kind":"cloud",
            "base_url":"https://gateway.example/api/runtime-work/llm-responses-proxy"}}
    });
    let mut payload = json!({
        "executionRequest":{"auth_token":"ignored"},
        "modelConfig":{"model_id":"model","api_key":"current","base_url":"https://other.example",
            "default_headers":{"X-Wegent-Model-Type":"user","X-Wegent-Model-Namespace":"team",
                "X-Wegent-Model-User-Id":"7","Other":"ignored"}}
    });
    let request = text_generation::app_prediction_request(&source, &payload).unwrap();
    assert_eq!(request.model_config["api_key"], "current");
    assert_eq!(
        request.model_config["base_url"],
        source.runtime_handle["executionRequest"]["model_config"]["base_url"]
    );
    assert!(request.auth_token.is_none());
    assert!(request.model_config["default_headers"]
        .get("Other")
        .is_none());
    source.runtime_handle["modelSelection"]["options"]["weworkCloudModelResourceUserId"] = json!(7);
    assert!(text_generation::app_prediction_request(&source, &payload).is_ok());
    payload["modelConfig"]["default_headers"]["X-Wegent-Model-User-Id"] = json!("8");
    assert!(text_generation::app_prediction_request(&source, &payload).is_err());
    source.runtime_handle["modelSelection"]["options"]["weworkCloudModelResourceUserId"] =
        json!("invalid");
    payload["modelConfig"]["default_headers"]["X-Wegent-Model-User-Id"] = json!("0");
    assert!(text_generation::app_prediction_request(&source, &payload).is_err());
}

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

#[test]
fn reply_prediction_waits_for_settling_completed_turn_and_stops_on_cancel_or_new_turn() {
    crate::test_env::run_with_executor_home(async {
        const THREAD_ID: &str = "12345678-0000-0000-0000-000000000003";
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        let mut task = RuntimeTaskLink::new_pending(
            "settling-task".into(),
            "/tmp/project".into(),
            "Prediction".into(),
        );
        task.thread_id = Some(THREAD_ID.into());
        handler.upsert_local_task(task);
        let request = ExecutionRequest {
            task_id: "settling-task".into(),
            subtask_id: "subtask-1".into(),
            ..Default::default()
        };
        let predict_payload = |request_id: &str| {
            json!({
                "method": "runtime.text.predict_reply",
                "payload": {
                    "taskId": "settling-task",
                    "requestId": request_id,
                    "latestTurnId": "turn-1",
                    "modelConfig": {},
                }
            })
        };
        let start_execution = || {
            let (cancel, _cancelled) = oneshot::channel();
            let (_stop, stopped) = oneshot::channel();
            handler.start_local_task_execution("settling-task".into(), cancel, stopped)
        };
        let turn_event = |method: &str, turn_id: &str| -> CodexNotification {
            json!({
                "method": method,
                "params": {
                    "threadId": THREAD_ID,
                    "turn": {"id": turn_id, "status": "completed", "agent_path": "/root"},
                }
            })
            .into()
        };

        // A genuinely running turn returns null immediately without waiting.
        let execution_1 = start_execution();
        handler.apply_native_lifecycle(
            "settling-task",
            &request,
            &turn_event("turn/started", "turn-1"),
        );
        let running_result = handler
            .handle_runtime_rpc(predict_payload("predict-running"))
            .await
            .unwrap();
        assert_eq!(running_result, json!({"suggestion": null}));

        // After native turn/completed, prediction waits for local settlement and proceeds.
        handler.apply_native_lifecycle(
            "settling-task",
            &request,
            &turn_event("turn/completed", "turn-1"),
        );
        assert!(handler.is_active_local_task("settling-task"));
        let waiting = tokio::spawn({
            let handler = handler.clone();
            let payload = predict_payload("predict-settling");
            async move { handler.handle_runtime_rpc(payload).await }
        });
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        assert!(handler.finish_local_task_execution("settling-task", execution_1));
        let settled_result = tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(settled_result.unwrap_err().code, "bad_request");

        // Cancelling a waiting prediction returns null immediately.
        let execution_2 = start_execution();
        handler.apply_native_lifecycle(
            "settling-task",
            &request,
            &turn_event("turn/started", "turn-2"),
        );
        handler.apply_native_lifecycle(
            "settling-task",
            &request,
            &turn_event("turn/completed", "turn-2"),
        );
        let cancelled = tokio::spawn({
            let handler = handler.clone();
            let payload = json!({
                "method": "runtime.text.predict_reply",
                "payload": {
                    "taskId": "settling-task",
                    "requestId": "predict-cancel",
                    "latestTurnId": "turn-2",
                    "modelConfig": {},
                }
            });
            async move { handler.handle_runtime_rpc(payload).await }
        });
        tokio::task::yield_now().await;
        handler
            .cancel_text_generation(json!({"taskId": "predict-cancel"}))
            .unwrap();
        let cancelled_result = tokio::time::timeout(Duration::from_secs(1), cancelled)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(cancelled_result, json!({"suggestion": null}));

        // A new turn superseding the settling execution aborts the wait and returns null.
        let superseded = tokio::spawn({
            let handler = handler.clone();
            let payload = json!({
                "method": "runtime.text.predict_reply",
                "payload": {
                    "taskId": "settling-task",
                    "requestId": "predict-superseded",
                    "latestTurnId": "turn-2",
                    "modelConfig": {},
                }
            });
            async move { handler.handle_runtime_rpc(payload).await }
        });
        tokio::task::yield_now().await;
        let execution_3 = start_execution();
        let superseded_result = tokio::time::timeout(Duration::from_secs(1), superseded)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(superseded_result, json!({"suggestion": null}));
        assert!(!handler.finish_local_task_execution("settling-task", execution_2));
        assert!(handler.finish_local_task_execution("settling-task", execution_3));
        assert!(handler.active_text_generations.lock().unwrap().is_empty());
    });
}
