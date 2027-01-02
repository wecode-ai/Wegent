// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn next_admission_cannot_change_the_snapshot_bound_to_a_completed_turn_result() {
    let directory = tempfile::tempdir().unwrap();
    let (events, mut receiver) = broadcast::channel(16);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "/bin/false", events);
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let mut link = RuntimeTaskLink::new_pending("task".into(), "/project".into(), "Task".into());
    link.thread_id = Some("thread".into());
    handler.upsert_local_task(link);
    let request = ExecutionRequest {
        task_id: "task".into(),
        subtask_id: "turn".into(),
        ..Default::default()
    };
    for method in ["turn/started", "turn/completed"] {
        handler.apply_native_lifecycle(
            "task",
            &request,
            &json!({"method": method, "params": {
                "threadId": "thread", "turn": {"id": "turn", "status": "completed"}
            }})
            .into(),
        );
    }
    while receiver.try_recv().is_ok() {}
    handler.record_runtime_turn_id("task", "task-execution-1", "turn", None);
    let snapshot = handler.local_task_link("task").unwrap();
    handler.store.update_task("task", begin_native_request);
    let result = crate::agents::completed_native_codex_turn(
        "thread",
        &json!({
            "id": "turn", "status": "completed", "items": [{
                "id": "text", "type": "agentMessage", "text": "First result", "phase": "final_answer"
            }]
        }),
    );
    handler.publish_native_turn_result("task", &request, "turn", snapshot, result, None);
    let event = receiver.try_recv().unwrap();
    assert_eq!(event["payload"]["subtaskId"], "turn");
    assert_eq!(
        event["payload"]["data"]["requestTurnId"],
        "task-execution-1"
    );
    assert_eq!(event["payload"]["data"]["value"], "First result");
    assert_eq!(
        event["payload"]["data"]["task"]["executionState"]["outcome"],
        "succeeded"
    );
    assert_eq!(
        handler
            .local_task_link("task")
            .unwrap()
            .execution_state
            .unwrap()
            .phase,
        NativeExecutionPhase::Starting
    );
}

#[test]
fn native_turn_settlement_emits_deferred_remote_role_result_hint() {
    let directory = tempfile::tempdir().unwrap();
    let _guard = crate::test_env::lock();
    let _home = super::super::tests::ScalarEnv::set(
        "WEGENT_EXECUTOR_HOME",
        directory.path().to_str().unwrap(),
    );
    let (events, mut receiver) = broadcast::channel(16);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("cloud", "/bin/false", events);
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    handler.task_store_path = Arc::new(directory.path().join("tasks.sqlite"));

    let setup_task = |handler: &RuntimeWorkRpcHandler, task_id: &str| {
        let mut link =
            RuntimeTaskLink::new_pending(task_id.into(), "/project".into(), "Task".into());
        link.runtime = "codex".into();
        link.thread_id = Some(format!("thread-{task_id}"));
        link.runtime_handle = json!({
            "origin": {"type": "stand_in_task", "userId": 7, "deviceId": "cloud"},
            "executionRequest": {
                "user_id": 7,
                "runtime_command_id": format!("cmd-{task_id}"),
                "standInDelegation": {"sourceRoute": "desktop", "userId": 7, "attempt": 0}
            }
        });
        handler.upsert_local_task(link);
        let request = ExecutionRequest {
            task_id: task_id.into(),
            subtask_id: format!("turn-{task_id}"),
            ..Default::default()
        };
        handler.apply_native_lifecycle(
            task_id,
            &request,
            &json!({"method": "turn/started", "params": {
                "threadId": format!("thread-{task_id}"),
                "turn": {"id": format!("turn-{task_id}"), "status": "inProgress"}
            }})
            .into(),
        );
        request
    };

    let result_ready_events = |receiver: &mut broadcast::Receiver<Value>| {
        let mut hints = Vec::new();
        while let Ok(event) = receiver.try_recv() {
            if event["event"] == "runtime.stand_in.role_task.result_ready" {
                hints.push(event["payload"].clone());
            }
        }
        hints
    };

    // Race order: local turn cleanup settles standInResult before native turn/completed.
    let raced_request = setup_task(&handler, "raced-task");
    let _ = result_ready_events(&mut receiver);
    handler.record_stand_in_completion_outbox("raced-task", "done");
    assert!(result_ready_events(&mut receiver).is_empty());

    handler.apply_native_lifecycle(
        "raced-task",
        &raced_request,
        &json!({"method": "turn/completed", "params": {
            "threadId": "thread-raced-task",
            "turn": {"id": "turn-raced-task", "status": "completed"}
        }})
        .into(),
    );
    assert_eq!(
        result_ready_events(&mut receiver),
        vec![json!({
            "sourceRoute": "desktop",
            "userId": 7,
            "taskId": "raced-task",
            "attempt": 0
        })]
    );

    // Normal order: native turn/completed arrives before local turn cleanup.
    let ordered_request = setup_task(&handler, "ordered-task");
    let _ = result_ready_events(&mut receiver);
    handler.apply_native_lifecycle(
        "ordered-task",
        &ordered_request,
        &json!({"method": "turn/completed", "params": {
            "threadId": "thread-ordered-task",
            "turn": {"id": "turn-ordered-task", "status": "completed"}
        }})
        .into(),
    );
    assert!(result_ready_events(&mut receiver).is_empty());

    handler.record_stand_in_completion_outbox("ordered-task", "done");
    assert_eq!(
        result_ready_events(&mut receiver),
        vec![json!({
            "sourceRoute": "desktop",
            "userId": 7,
            "taskId": "ordered-task",
            "attempt": 0
        })]
    );
}

#[test]
fn goal_notifications_preserve_settled_turns_and_their_supervisor_deadlines() {
    let root = tempfile::tempdir().unwrap();
    let handler = crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device(
        root.path(),
        "device",
    );
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/project".into(), "Task".into());
    task.thread_id = Some("thread".into());
    task.runtime_handle["lastTurnId"] = json!("turn");
    begin_native_request(&mut task);
    settle_native_execution_at(&mut task, "succeeded", 200);
    task.supervisor = Some(crate::runtime_work::response::RuntimeSupervisorState {
        mode: "suggest".into(),
        last_evaluated_at: Some(300),
        last_content_hash: Some("reviewed".into()),
        ..Default::default()
    });
    handler.upsert_local_task(task);
    let request = ExecutionRequest::default();
    for notification in [
        json!({"method":"thread/goal/cleared","params":{"threadId":"thread"}}),
        json!({"method":"thread/goal/updated","params":{"threadId":"thread","goal":{"status":"complete"}}}),
    ] {
        let message: CodexNotification = notification.into();
        handler.apply_native_lifecycle("task", &request, &message);
        let saved = handler.local_task_link("task").unwrap();
        assert_eq!(
            saved.execution_state.unwrap().native_sequence,
            message.sequence()
        );
        assert_eq!(saved.completed_at, Some(200));
        assert!(handler.scan_due_supervised_task_ids(now_ms()).is_empty());
    }
}
