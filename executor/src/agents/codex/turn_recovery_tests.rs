// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runner::ExecutionOutcome;

pub(super) fn overload_error() -> Value {
    json!({
        "method": "error",
        "params": {
            "threadId": "root-thread",
            "turnId": "failed-turn",
            "willRetry": false,
            "error": {
                "message": "Selected model is at capacity. Please try a different model.",
                "codexErrorInfo": "serverOverloaded",
                "additionalDetails": null
            }
        }
    })
}

pub(super) fn completed(status: &str) -> Value {
    json!({
        "method": "turn/completed",
        "params": {
            "threadId": "root-thread",
            "turn": {"id": "failed-turn", "status": status}
        }
    })
}

pub(super) fn state() -> CodexRunState {
    let mut state = CodexRunState::default();
    state.set_root_thread_id("root-thread");
    state
}

#[tokio::test]
async fn recovery_scope_exit_notifies_the_native_owner_without_an_observer() {
    for restarted in [false, true] {
        let hub = super::super::CodexNotificationHub::new();
        let mut receiver = hub.subscribe_runtime();
        let mut recovery = TurnRecovery::new(Some(hub.clone()), None);
        recovery.observe(&overload_error(), &state());
        assert!(matches!(
            recovery.observe(&completed("failed"), &state()),
            RecoveryAction::Retry { .. }
        ));
        if restarted {
            recovery.observe(
                &json!({"method": "turn/started", "params": {
                    "threadId": "root-thread", "turn": {"id": "next-turn"}
                }}),
                &state(),
            );
        }
        drop(recovery);
        drop(hub);
        let message = tokio::time::timeout(Duration::from_secs(1), receiver.recv())
            .await
            .unwrap();
        if restarted {
            assert!(message.is_none());
        } else {
            let message = message.unwrap();
            assert_eq!(message["method"], "runtime/overloadRecoverySettled");
            assert_eq!(message["params"]["threadId"], "root-thread");
            assert_eq!(message["params"]["turnId"], "failed-turn");
        }
    }
}

#[tokio::test]
async fn overload_recovery_backoff_cancels_immediately() {
    let (sender, receiver) = oneshot::channel();
    let mut cancellation = Some(receiver);
    sender.send(()).unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(1),
        wait_for_retry(Duration::from_secs(60), &mut cancellation),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err(), CODEX_APP_SERVER_TURN_CANCELLED);
}

#[tokio::test]
async fn overload_recovery_backoff_completes_without_cancellation() {
    wait_for_retry(Duration::ZERO, &mut None).await.unwrap();
}

pub(super) fn shared_options(
    notifications: tokio::sync::mpsc::UnboundedSender<super::super::CodexNotification>,
    cancellation: Option<oneshot::Receiver<()>>,
) -> super::super::SharedTurnNotificationOptions {
    super::super::SharedTurnNotificationOptions {
        scoped_input_admission: None,
        defer_interactive_forms: false,
        recover_usage_limits: false,
        runtime_notifications: None,
        overload_turn_recovering: None,
        overload_continuation_params: json!({"threadId": "root-thread", "input": []}),
        active_turn_id: Some("failed-turn".to_owned()),
        expected_client_user_message_id: Some("original-user-message".to_owned()),
        notifications: Some(notifications),
        cancellation,
        request_user_input_answers: None,
        active_turn_started: None,
        active_turn_finished: None,
        wait_for_goal_continuation: false,
        mcp_tool_approval: crate::agents::codex::McpToolApproval::Native,
        auto_approve_commands: false,
        route_command_approvals: false,
        stand_in_single_approval: false,
    }
}

#[tokio::test]
async fn overload_recovery_shared_reader_keeps_failure_internal_and_cancels_backoff() {
    use super::super::{read_shared_turn_notifications, CodexAppServerClient};
    let client = CodexAppServerClient::new("overload-cancel-reader-test");
    let (sender, mut receiver) = tokio::sync::broadcast::channel(16);
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let (cancel_tx, cancel_rx) = oneshot::channel();
    sender.send(overload_error().into()).unwrap();
    sender.send(completed("failed").into()).unwrap();
    let mut state = state();
    let (recovery_tx, mut recovery_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut options = shared_options(notify_tx, Some(cancel_rx));
    options.overload_turn_recovering = Some(Box::new(move |thread_id, turn_id| {
        recovery_tx.send((thread_id, turn_id)).unwrap();
    }));
    let read = read_shared_turn_notifications(
        &client,
        &mut receiver,
        "root-thread",
        &mut state,
        30,
        tokio::time::Instant::now() + Duration::from_secs(30),
        options,
    );
    let cancel = async {
        let notification = notify_rx.recv().await.unwrap();
        assert_eq!(notification["method"], "error");
        assert_eq!(notification["params"]["willRetry"], true);
        assert!(
            notify_rx.try_recv().is_err(),
            "failed turn leaked to the UI"
        );
        cancel_tx.send(()).unwrap();
    };
    let (result, ()) =
        tokio::time::timeout(Duration::from_secs(1), async { tokio::join!(read, cancel) })
            .await
            .unwrap();
    assert_eq!(result.unwrap_err(), CODEX_APP_SERVER_TURN_CANCELLED);
    assert_eq!(
        recovery_rx.try_recv().unwrap(),
        ("root-thread".to_owned(), "failed-turn".to_owned())
    );
    assert!(recovery_rx.try_recv().is_err());
}

#[tokio::test]
async fn overload_recovery_shared_reader_does_not_retry_other_terminal_errors() {
    use super::super::{read_shared_turn_notifications, CodexAppServerClient};
    let client = CodexAppServerClient::new("overload-nonretryable-reader-test");
    let (sender, mut receiver) = tokio::sync::broadcast::channel(16);
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut error = overload_error();
    error["params"]["error"]["codexErrorInfo"] = json!("usageLimitExceeded");
    sender.send(error.clone().into()).unwrap();
    let mut state = state();
    let result = read_shared_turn_notifications(
        &client,
        &mut receiver,
        "root-thread",
        &mut state,
        30,
        tokio::time::Instant::now() + Duration::from_secs(30),
        shared_options(notify_tx, None),
    )
    .await
    .unwrap();
    assert!(matches!(result, ExecutionOutcome::Failed { .. }));
    assert_eq!(*notify_rx.recv().await.unwrap(), error);
}

#[cfg(unix)]
async fn recovery_reader(
    mut child: tokio::process::Child,
) -> (
    super::super::CodexAppServerClient,
    tokio::sync::broadcast::Receiver<super::super::CodexNotification>,
) {
    use super::super::*;
    let notifications = CodexNotificationHub::new();
    let rx = notifications.all.subscribe();
    let pending = Arc::new(Mutex::new(HashMap::new()));
    let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
    let stdout = CodexStdout::new(child.stdout.take().unwrap(), None);
    let reader_task = tokio::spawn(read_persistent_codex_app_server_stdout(
        stdout,
        CodexAppServerHandle {
            stdin: stdin.clone(),
            pending: pending.clone(),
            notifications: notifications.clone(),
        },
    ));
    let state = CodexAppServerSharedState {
        next_id: 2,
        process: Some(CodexAppServerProcess {
            child: child.into(),
            stdin,
            pending,
            notifications,
            reader_task,
        }),
        ..Default::default()
    };
    let client = CodexAppServerClient {
        binary: "test-codex".into(),
        home: None,
        state: SharedCodexState::new(state),
    };
    client.mark_thread_active("root-thread").await;
    (client, rx)
}

#[cfg(unix)]
#[tokio::test]
async fn overload_recovery_native_reader_continues_only_after_completion() {
    use std::process::Stdio;
    let script = format!(
        r#"printf '%s\n' '{{"id":1,"result":{{"turn":{{"id":"failed-turn"}}}}}}' '{{"method":"turn/started","params":{{"threadId":"root-thread","turn":{{"id":"failed-turn"}}}}}}' '{error}' '{completed}'
IFS= read -r continuation
printf '%s\n' "{{\"method\":\"test/continuation\",\"params\":$continuation}}" '{{"id":2,"result":{{}}}}'
printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"root-thread","turn":{{"id":"recovered-turn"}}}}}}'
printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"root-thread","turnId":"recovered-turn","delta":"recovered"}}}}'
printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"root-thread","turn":{{"id":"recovered-turn","status":"completed"}}}}}}'
"#,
        error = overload_error(),
        completed = completed("failed"),
    );
    let child = tokio::process::Command::new("sh")
        .args(["-c", &script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let (client, mut rx) = recovery_reader(child).await;
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let (recovery_tx, mut recovery_rx) = tokio::sync::mpsc::unbounded_channel();
    let (active_tx, mut active_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut state = state();
    let params = continuation_params(json!({
        "threadId": "root-thread", "model": "original-model",
        "input": [{"type": "text", "text": "original task"}],
        "clientUserMessageId": "original-user-message",
    }));
    let outcome = tokio::time::timeout(
        Duration::from_secs(20),
        super::super::read_shared_turn_notifications(
            &client,
            &mut rx,
            "root-thread",
            &mut state,
            20,
            tokio::time::Instant::now() + Duration::from_secs(20),
            super::super::SharedTurnNotificationOptions {
                scoped_input_admission: None,
                runtime_notifications: None,
                expected_client_user_message_id: None,
                cancellation: None,
                active_turn_finished: None,
                active_turn_id: None,
                recover_usage_limits: false,
                wait_for_goal_continuation: false,
                active_turn_started: Some(Box::new(move |thread_id, turn_id| {
                    active_tx.send((thread_id, turn_id)).unwrap();
                })),
                overload_turn_recovering: Some(Box::new(move |thread_id, turn_id| {
                    recovery_tx.send((thread_id, turn_id)).unwrap();
                })),
                overload_continuation_params: params,
                notifications: Some(notify_tx),
                request_user_input_answers: None,
                mcp_tool_approval: crate::agents::codex::McpToolApproval::Native,
                auto_approve_commands: false,
                route_command_approvals: false,
                stand_in_single_approval: false,
                defer_interactive_forms: false,
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "recovered".to_owned()
        }
    );
    let mut saw_continuation = false;
    let mut retry_notifications = 0;
    while let Ok(message) = notify_rx.try_recv() {
        if message["method"] == "test/continuation" {
            saw_continuation = true;
            assert_eq!(message["params"]["method"], "turn/start");
            assert_eq!(message["params"]["params"]["input"], json!([]));
            assert_eq!(message["params"]["params"]["model"], "original-model");
            assert!(message["params"]["params"]
                .get("clientUserMessageId")
                .is_none());
        } else if message["method"] == "error" {
            retry_notifications += 1;
            assert_eq!(message["params"]["willRetry"], true);
        } else if message["method"] == "turn/completed" {
            assert_eq!(message["params"]["turn"]["status"], "completed");
        }
    }
    assert!(saw_continuation);
    assert_eq!(retry_notifications, 1);
    assert_eq!(
        recovery_rx.try_recv().unwrap(),
        ("root-thread".to_owned(), "failed-turn".to_owned())
    );
    assert!(recovery_rx.try_recv().is_err());

    assert_eq!(
        active_rx.try_recv().unwrap(),
        ("root-thread".to_owned(), "failed-turn".to_owned())
    );
    assert_eq!(
        active_rx.try_recv().unwrap(),
        ("root-thread".to_owned(), "recovered-turn".to_owned())
    );
    assert!(active_rx.try_recv().is_err());
    assert!(client
        .state
        .lock()
        .await
        .process
        .as_mut()
        .unwrap()
        .child
        .wait()
        .await
        .unwrap()
        .success());
}

#[cfg(unix)]
#[tokio::test]
async fn overload_recovery_native_reader_restores_goal_and_waits_for_automatic_continuation() {
    use std::process::Stdio;
    let stopped = blocked_goal(json!("failed-turn"));
    let mut active = stopped.clone();
    active["params"]["turnId"] = Value::Null;
    active["params"]["goal"]["status"] = json!("active");
    let mut complete = active.clone();
    complete["params"]["goal"]["status"] = json!("complete");
    let script = format!(
        r#"printf '%s\n' '{{"id":1,"result":{{}}}}' '{stopped}' '{error}' '{failed}'
IFS= read -r goal_get
printf '%s\n' '{{"id":2,"result":{{"goal":{goal}}}}}'
IFS= read -r goal_set
printf '%s\n' "{{\"method\":\"test/resume\",\"params\":$goal_set}}" '{{"id":3,"result":{{"goal":{active_goal}}}}}' '{active}'
printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"root-thread","turn":{{"id":"recovered-turn"}}}}}}'
printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"root-thread","turnId":"recovered-turn","delta":"first turn"}}}}'
printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"root-thread","turn":{{"id":"recovered-turn","status":"completed"}}}}}}'
printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"root-thread","turn":{{"id":"goal-continuation"}}}}}}'
printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"root-thread","turnId":"goal-continuation","delta":"goal finished"}}}}' '{complete}'
printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"root-thread","turn":{{"id":"goal-continuation","status":"completed"}}}}}}'
"#,
        error = overload_error(),
        failed = completed("failed"),
        goal = stopped["params"]["goal"],
        active_goal = active["params"]["goal"],
    );
    let child = tokio::process::Command::new("sh")
        .args(["-c", &script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let (client, mut rx) = recovery_reader(child).await;
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut state = state();
    let outcome = tokio::time::timeout(
        Duration::from_secs(20),
        super::super::read_shared_turn_notifications(
            &client,
            &mut rx,
            "root-thread",
            &mut state,
            20,
            tokio::time::Instant::now() + Duration::from_secs(20),
            super::super::SharedTurnNotificationOptions {
                scoped_input_admission: None,
                runtime_notifications: None,
                expected_client_user_message_id: None,
                cancellation: None,
                active_turn_finished: None,
                active_turn_id: Some("failed-turn".into()),
                recover_usage_limits: false,
                wait_for_goal_continuation: false,
                active_turn_started: None,
                overload_turn_recovering: None,
                overload_continuation_params: json!({"threadId": "root-thread", "input": []}),
                notifications: Some(notify_tx),
                request_user_input_answers: None,
                mcp_tool_approval: crate::agents::codex::McpToolApproval::Native,
                auto_approve_commands: false,
                route_command_approvals: false,
                stand_in_single_approval: false,
                defer_interactive_forms: false,
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "goal finished".to_owned()
        }
    );
    assert_eq!(
        state.goal_status_snapshot(),
        (true, Some("complete".to_owned()))
    );
    let mut resume = None;
    while let Ok(message) = notify_rx.try_recv() {
        if message["method"] == "test/resume" {
            resume = Some(message["params"].clone());
        }
    }
    let resume = resume.expect("Goal was never resumed");
    assert_eq!(resume["method"], "thread/goal/set");
    assert_eq!(
        resume["params"],
        json!({"threadId": "root-thread", "status": "active", "origin": "automatic"})
    );
    assert!(client
        .state
        .lock()
        .await
        .process
        .as_mut()
        .unwrap()
        .child
        .wait()
        .await
        .unwrap()
        .success());
}

#[cfg(unix)]
#[tokio::test]
async fn overload_recovery_native_reader_settles_goal_mutation_without_stop_button_request() {
    use std::process::Stdio;
    let stopped = blocked_goal(json!("failed-turn"));
    let mut paused = stopped["params"]["goal"].clone();
    paused["status"] = json!("paused");
    let script = format!(
        r#"printf '%s\n' '{{"id":1,"result":{{}}}}' '{stopped}' '{error}' '{failed}'
IFS= read -r goal_get
printf '%s\n' '{{"id":2,"result":{{"goal":{paused}}}}}'
"#,
        error = overload_error(),
        failed = completed("failed"),
    );
    let child = tokio::process::Command::new("sh")
        .args(["-c", &script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let (client, mut rx) = recovery_reader(child).await;
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut state = state();
    let outcome = tokio::time::timeout(
        Duration::from_secs(20),
        super::super::read_shared_turn_notifications(
            &client,
            &mut rx,
            "root-thread",
            &mut state,
            20,
            tokio::time::Instant::now() + Duration::from_secs(20),
            super::super::SharedTurnNotificationOptions {
                scoped_input_admission: None,
                runtime_notifications: None,
                expected_client_user_message_id: None,
                cancellation: None,
                active_turn_finished: None,
                active_turn_id: Some("failed-turn".into()),
                recover_usage_limits: false,
                wait_for_goal_continuation: false,
                active_turn_started: None,
                overload_turn_recovering: None,
                overload_continuation_params: json!({"threadId": "root-thread", "input": []}),
                notifications: Some(notify_tx),
                request_user_input_answers: None,
                mcp_tool_approval: crate::agents::codex::McpToolApproval::Native,
                auto_approve_commands: false,
                route_command_approvals: false,
                stand_in_single_approval: false,
                defer_interactive_forms: false,
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(matches!(outcome, ExecutionOutcome::Cancelled { .. }));
    assert_eq!(
        state.goal_status_snapshot(),
        (true, Some("paused".to_owned()))
    );
    let mut last_goal = None;
    while let Ok(message) = notify_rx.try_recv() {
        if message["method"] == "thread/goal/updated" {
            last_goal = Some(message["params"]["goal"].clone());
        }
    }
    assert_eq!(last_goal, Some(paused));
    assert!(client
        .state
        .lock()
        .await
        .process
        .as_mut()
        .unwrap()
        .child
        .wait()
        .await
        .unwrap()
        .success());
}

#[cfg(unix)]
#[tokio::test]
async fn overload_recovery_serializes_user_mutations_between_goal_read_and_resume() {
    use super::super::{CodexAppServerClient, CodexAppServerProcess, CodexNotificationHub};
    use std::{
        collections::{BTreeMap, HashMap},
        process::Stdio,
        sync::Arc,
    };
    use tokio::{
        io::{AsyncBufReadExt, BufReader},
        sync::Mutex,
    };
    for method in ["thread/goal/set", "thread/goal/clear"] {
        let directory = tempfile::tempdir().unwrap();
        // Manually driven children must not join executor-wide shutdown or reload.
        let client = CodexAppServerClient {
            binary: format!("goal-recovery-gate-{method}"),
            home: Some(directory.path().to_path_buf()),
            state: super::super::SharedCodexState::new(
                super::super::CodexAppServerSharedState::default(),
            ),
        };
        client.mark_thread_active("root-thread").await;
        let mut command = tokio::process::Command::new("sh");
        command
            .args(["-c", "cat"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        super::super::configure_codex_app_server_process_group(&mut command);
        let mut child = command.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let mut requests = BufReader::new(child.stdout.take().unwrap()).lines();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut shared = client.state.lock().await;
            shared.process_environment =
                client.process_environment(&shared.runtime_proxy_env, &BTreeMap::new());
            shared.process = Some(CodexAppServerProcess {
                child: child.into(),
                stdin: Arc::new(Mutex::new(stdin)),
                pending: Arc::clone(&pending),
                notifications: CodexNotificationHub::new(),
                reader_task: tokio::spawn(async {}),
            });
        }
        let expected = blocked_goal(json!("failed-turn"))["params"]["goal"].clone();
        let gate = client.thread_lifecycle_gate("root-thread").await;
        let recovery_client = client.clone();
        let recovery_goal = expected.clone();
        let recovery = tokio::spawn(async move {
            resume_goal(&recovery_client, "root-thread", &recovery_goal, None).await
        });
        let read: Value =
            serde_json::from_str(&requests.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(read["method"], "thread/goal/get");
        let user_client = client.clone();
        let user_mutation = tokio::spawn(async move {
            user_client
                .mutate_thread_goal(
                    method,
                    json!({"threadId": "root-thread", "status": "paused"}),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while Arc::strong_count(&gate) < 3 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("user mutation must reach the gate while the recovery snapshot is held");
        assert!(!user_mutation.is_finished());
        pending
            .lock()
            .await
            .remove(&read["id"].as_u64().unwrap())
            .unwrap()
            .sender
            .send(Ok(json!({"goal": expected})))
            .unwrap();
        let resume: Value =
            serde_json::from_str(&requests.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(resume["method"], "thread/goal/set");
        assert_eq!(
            resume["params"]["status"], "active",
            "the user mutation interleaved before automatic recovery"
        );
        let mut active = expected.clone();
        active["status"] = json!("active");
        pending
            .lock()
            .await
            .remove(&resume["id"].as_u64().unwrap())
            .unwrap()
            .sender
            .send(Ok(json!({"goal": active})))
            .unwrap();
        assert!(recovery.await.unwrap().unwrap().1);
        let user: Value =
            serde_json::from_str(&requests.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(user["method"], method);
        assert_eq!(user["params"]["status"], "paused");
        let response = if method == "thread/goal/clear" {
            json!({"cleared": true})
        } else {
            json!({"goal": {"status": "paused"}})
        };
        pending
            .lock()
            .await
            .remove(&user["id"].as_u64().unwrap())
            .unwrap()
            .sender
            .send(Ok(response.clone()))
            .unwrap();
        assert_eq!(user_mutation.await.unwrap().unwrap(), response);
        client.restart().await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn overload_recovery_drains_user_resumed_turns_before_settling_changed_goal() {
    use super::super::{
        read_shared_turn_notifications, CodexAppServerClient, CodexAppServerProcess,
        CodexNotificationHub,
    };
    use std::{
        collections::{BTreeMap, HashMap},
        process::Stdio,
        sync::Arc,
    };
    use tokio::{
        io::{AsyncBufReadExt, BufReader},
        sync::Mutex,
    };

    for mode in ["completed", "in_flight", "paused", "cleared"] {
        let directory = tempfile::tempdir().unwrap();
        // Manually driven children must not join executor-wide shutdown or reload.
        let client = CodexAppServerClient {
            binary: format!("overload-drain-{mode}"),
            home: Some(directory.path().to_path_buf()),
            state: super::super::SharedCodexState::new(
                super::super::CodexAppServerSharedState::default(),
            ),
        };
        client.mark_thread_active("root-thread").await;
        let mut command = tokio::process::Command::new("sh");
        command
            .args(["-c", "cat"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        super::super::configure_codex_app_server_process_group(&mut command);
        let mut child = command.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let mut requests = BufReader::new(child.stdout.take().unwrap()).lines();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut shared = client.state.lock().await;
            shared.process_environment =
                client.process_environment(&shared.runtime_proxy_env, &BTreeMap::new());
            shared.process = Some(CodexAppServerProcess {
                child: child.into(),
                stdin: Arc::new(Mutex::new(stdin)),
                pending: Arc::clone(&pending),
                notifications: CodexNotificationHub::new(),
                reader_task: tokio::spawn(async {}),
            });
        }
        let (sender, mut receiver) = tokio::sync::broadcast::channel(32);
        let stopped = blocked_goal(json!("failed-turn"));
        sender.send(stopped.clone().into()).unwrap();
        sender.send(overload_error().into()).unwrap();
        sender.send(completed("failed").into()).unwrap();
        let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
        let (active_tx, mut active_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut options = shared_options(notify_tx, None);
        options.active_turn_started = Some(Box::new(move |_, turn_id| {
            active_tx.send(turn_id).unwrap();
        }));
        let mut state = state();
        let read = read_shared_turn_notifications(
            &client,
            &mut receiver,
            "root-thread",
            &mut state,
            30,
            tokio::time::Instant::now() + Duration::from_secs(30),
            options,
        );
        let resumed = matches!(mode, "completed" | "in_flight");
        let mut snapshot = stopped["params"]["goal"].clone();
        snapshot["status"] = json!(if resumed { "complete" } else { "paused" });
        if mode == "cleared" {
            snapshot = Value::Null;
        }
        let terminal = json!({"method":"turn/completed", "params":{
            "threadId":"root-thread", "turn":{"id":"continuation", "status":"completed"}
        }});
        let drive =
            async {
                let request: Value =
                    serde_json::from_str(&requests.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(request["method"], "thread/goal/get");
                if resumed {
                    let mut active = stopped.clone();
                    active["params"]["turnId"] = Value::Null;
                    active["params"]["goal"]["status"] = json!("active");
                    sender.send(active.into()).unwrap();
                    for id in ["recovered", "continuation"] {
                        sender
                            .send(
                                json!({"method":"turn/started", "params":{
                                    "threadId":"root-thread", "turn":{"id":id}
                                }})
                                .into(),
                            )
                            .unwrap();
                        sender
                            .send(
                                json!({"method":"item/agentMessage/delta", "params":{
                                    "threadId":"root-thread", "turnId":id, "delta":id
                                }})
                                .into(),
                            )
                            .unwrap();
                        if id == "recovered" {
                            sender.send(json!({"method":"turn/completed", "params":{
                            "threadId":"root-thread", "turn":{"id":id, "status":"completed"}
                        }}).into()).unwrap();
                        }
                    }
                    if mode == "completed" {
                        sender.send(json!({"method":"thread/goal/updated", "params":{
                        "threadId":"root-thread", "turnId":"continuation", "goal":snapshot
                    }}).into()).unwrap();
                        sender.send(terminal.clone().into()).unwrap();
                    }
                }
                pending
                    .lock()
                    .await
                    .remove(&request["id"].as_u64().unwrap())
                    .unwrap()
                    .sender
                    .send(Ok(json!({"goal":snapshot})))
                    .unwrap();
                let mut forwarded = Vec::new();
                while let Some(message) = notify_rx.recv().await {
                    if mode == "in_flight"
                        && message["method"] == "thread/goal/updated"
                        && message["params"]["goal"]["status"] == "complete"
                    {
                        sender.send(terminal.clone().into()).unwrap();
                    }
                    if message["method"] == "turn/completed" {
                        forwarded
                            .push(message["params"]["turn"]["id"].as_str().unwrap().to_owned());
                    }
                }
                forwarded
            };
        let (result, forwarded) =
            tokio::time::timeout(Duration::from_secs(20), async { tokio::join!(read, drive) })
                .await
                .unwrap();
        if resumed {
            assert_eq!(
                result.unwrap(),
                ExecutionOutcome::Completed {
                    content: "continuation".to_owned()
                }
            );
            assert_eq!(forwarded, ["recovered", "continuation"]);
            assert_eq!(active_rx.try_recv().unwrap(), "recovered");
            assert_eq!(active_rx.try_recv().unwrap(), "continuation");
            assert!(active_rx.try_recv().is_err());
        } else {
            assert!(matches!(
                result.unwrap(),
                ExecutionOutcome::Cancelled { .. }
            ));
            assert!(forwarded.is_empty());
            assert!(active_rx.try_recv().is_err());
        }
        assert_eq!(
            state.goal_status_snapshot(),
            (true, snapshot["status"].as_str().map(str::to_owned))
        );
        assert!(pending.lock().await.is_empty());
        client.restart().await;
    }
}

fn blocked_goal(turn_id: Value) -> Value {
    json!({"method": "thread/goal/updated", "params": {
        "threadId": "root-thread", "turnId": turn_id,
        "goal": {
            "threadId": "root-thread", "objective": "Finish the original task",
            "status": "blocked", "tokenBudget": 10000,
            "tokensUsed": 123, "timeUsedSeconds": 45,
            "createdAt": 1, "updatedAt": 2
        }
    }})
}

#[path = "turn_recovery_policy_tests.rs"]
mod policy;

#[test]
fn interrupted_recovery_preserves_active_child_and_settled_native_outcomes() {
    let child = json!({"id":"child-call","type":"collabAgentToolCall",
        "tool":"spawnAgent","receiverThreadIds":["child"],
        "agentsStates":{"child":{"status":"running"}}});
    let mut thread = json!({"timelineLatestTurnId":"previous","turns":[
        {"id":"previous","status":"interrupted","items":[child]},
    ]});
    let outcome = recovered_interrupted_turn("thread", "previous", &thread)
        .unwrap()
        .unwrap()
        .outcome;
    assert!(matches!(outcome, ExecutionOutcome::Cancelled { .. }));

    thread["turns"][0]["items"][0]["agentsStates"]["child"]["status"] = json!("completed");
    assert!(recovered_interrupted_turn("thread", "previous", &thread)
        .unwrap()
        .is_none());

    thread["turns"][0]["timelineCompleted"] = json!(true);
    let outcome = recovered_interrupted_turn("thread", "previous", &thread)
        .unwrap()
        .unwrap()
        .outcome;
    assert!(matches!(outcome, ExecutionOutcome::Cancelled { .. }));

    thread["turns"][0]["status"] = json!("completed");
    thread["turns"][0]["items"] = json!([
        {"id":"answer","type":"agentMessage","text":"Persisted answer","phase":"final_answer"}
    ]);
    let outcome = recovered_interrupted_turn("thread", "previous", &thread)
        .unwrap()
        .unwrap()
        .outcome;
    assert!(matches!(
        outcome, ExecutionOutcome::Completed { content } if content == "Persisted answer"
    ));

    // The newest turn need not have a persisted timeline item yet.
    thread["timelineLatestTurnId"] = json!("newer");
    assert!(recovered_interrupted_turn("thread", "previous", &thread).is_err());
}
