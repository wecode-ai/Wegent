use super::*;

async fn check_replacement_is_not_cancelled(with_execution: bool) {
    let (handler, root) =
        super::super::tests::isolated_runtime_work_handler("preparation-cancel-generation");
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/project".into(),
        "Task".into(),
    ));
    handler.preparing_turns.lock().unwrap().insert(
        "task".into(),
        PreparingTurn {
            client_user_message_id: None,
            owner_request: None,
            quota_recheck: None,
            reservation_owner: None,
            issue_grant_owner: None,
            cancellation_requested: false,
        },
    );
    let (cancel, mut cancelled) = oneshot::channel();
    let (_stopped, stopped) = oneshot::channel();
    let original =
        with_execution.then(|| handler.start_local_task_execution("task".into(), cancel, stopped));
    let gate = handler.task_send_gate("task");
    let owned_gate = gate.lock().await;
    let queue_operation = handler.turn_queue_operation.lock().await;
    let competing_send = gate.lock();
    tokio::pin!(competing_send);
    assert!(futures_util::poll!(competing_send.as_mut()).is_pending());
    let first = handler.cancel_task(json!({"taskId":"task"}));
    let repeated = handler.cancel_task(json!({"taskId":"task"}));
    tokio::pin!(first, repeated);
    let std::task::Poll::Ready(response) = futures_util::poll!(first.as_mut()) else {
        panic!("Cancellation must acknowledge before either send gate owner can release");
    };
    assert_eq!(response.unwrap()["accepted"], true);
    if with_execution {
        assert_eq!(cancelled.try_recv(), Ok(()));
    }
    let std::task::Poll::Ready(response) = futures_util::poll!(repeated.as_mut()) else {
        panic!("Repeated preparation cancellation must acknowledge without waiting");
    };
    assert_eq!(response.unwrap()["accepted"], true);
    assert!(handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);

    if let Some(original) = original {
        handler.finish_local_task_execution("task", original);
    }
    drop(owned_gate);
    let competing_owner = tokio::time::timeout(Duration::from_secs(1), competing_send.as_mut())
        .await
        .unwrap();
    handler.preparing_turns.lock().unwrap().insert(
        "task".into(),
        PreparingTurn {
            client_user_message_id: None,
            owner_request: None,
            quota_recheck: None,
            reservation_owner: None,
            issue_grant_owner: None,
            cancellation_requested: false,
        },
    );
    let (cancel, mut replacement_cancelled) = oneshot::channel();
    let (_replacement_stopped, stopped) = oneshot::channel();
    let replacement = handler.start_local_task_execution("task".into(), cancel, stopped);
    assert!(handler.is_local_task_execution_accepting_notifications("task", replacement));
    assert!(!handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);
    assert!(matches!(
        replacement_cancelled.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    drop(competing_owner);
    drop(queue_operation);
    handler.finish_local_task_execution("task", replacement);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn captured_worktree_cancellation_acknowledges_before_a_competing_send() {
    check_replacement_is_not_cancelled(false).await;
}

#[tokio::test]
async fn captured_quota_cancellation_acknowledges_before_a_competing_send() {
    check_replacement_is_not_cancelled(true).await;
}

#[tokio::test]
async fn pending_message_cancel_does_not_stop_another_message_on_the_same_task() {
    let (handler, _root) =
        super::super::tests::isolated_runtime_work_handler("scoped-preparation-cancel");
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/project".into(),
        "Task".into(),
    ));
    handler.preparing_turns.lock().unwrap().insert(
        "task".into(),
        PreparingTurn {
            client_user_message_id: Some("replacement".into()),
            owner_request: None,
            quota_recheck: None,
            reservation_owner: None,
            issue_grant_owner: None,
            cancellation_requested: false,
        },
    );
    for _ in 0..2 {
        let response = handler
            .cancel_task(json!({"taskId":"task","clientUserMessageId":"old"}))
            .await
            .unwrap();
        assert_eq!(response["accepted"], true);
        assert!(!handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);
        assert_eq!(handler.local_task_link("task").unwrap().status, "active");
    }
    assert_eq!(
        handler.cancelled_pending_sends.lock().unwrap()["task"],
        HashSet::from(["old".to_owned()]),
    );
    let response = handler
        .cancel_task(json!({"taskId":"task","clientUserMessageId":"replacement"}))
        .await
        .unwrap();
    assert_eq!(response["accepted"], true);
    assert!(handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);
}

#[tokio::test]
async fn committed_quota_stop_acknowledges_while_the_queue_is_busy() {
    let (handler, root) =
        super::super::tests::isolated_runtime_work_handler("preparation-quota-stop-receipt");
    let recheck = Arc::new(quota_recovery::QuotaRecheckCancellation::new(
        json!(["task", "turn", "quota-recheck", "native"]).to_string(),
    ));
    handler.preparing_turns.lock().unwrap().insert(
        "task".into(),
        PreparingTurn {
            client_user_message_id: None,
            owner_request: None,
            reservation_owner: None,
            issue_grant_owner: None,
            quota_recheck: Some(Arc::clone(&recheck)),
            cancellation_requested: false,
        },
    );
    handler
        .cancel_reserved_quota_recheck(&recheck)
        .await
        .unwrap();

    let operation = handler.turn_queue_operation.lock().await;
    let cancellation = handler.cancel_task(json!({"taskId": "task"}));
    tokio::pin!(cancellation);
    let std::task::Poll::Ready(result) = futures_util::poll!(cancellation.as_mut()) else {
        panic!("A successful durable cancellation must not wait for a second queue write");
    };
    assert_eq!(result.unwrap()["accepted"], true);
    drop(operation);
    let _ = fs::remove_dir_all(root);
}

fn owner_preparation(owner: &Value) -> SpawnTurnRequest {
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert(stand_in_proposal_continuations::OWNER.into(), owner.clone());
    request.extra.insert(
        "deferred_worktree_source_path".into(),
        json!("/tmp/project"),
    );
    SpawnTurnRequest::new("task".into(), "codex".into(), request)
}

async fn check_owner_invalidation(replacement_admitted: bool) {
    let (handler, root) =
        super::super::tests::isolated_runtime_work_handler("preparation-owner-cancellation");
    handler.upsert_local_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/project".into(),
        "Task".into(),
    ));
    let original = json!({
        "id":"original-owner", "revision":1, "taskId":"task", "userId":1,
        "deviceId":"device-1", "roleId":"assistant", "cancelled":false
    });
    let replacement = json!({
        "id":"replacement-owner", "revision":2, "taskId":"task", "userId":1,
        "deviceId":"device-1", "roleId":"assistant", "cancelled":false
    });
    handler.record_stand_in_owner_admission("task", &original);
    handler.reserve_turn_preparation(&owner_preparation(&original));
    if replacement_admitted {
        handler.record_stand_in_owner_admission("task", &replacement);
    }
    assert_eq!(
        handler.cancel_task(json!({"taskId":"task"})).await.unwrap()["accepted"],
        true
    );
    let owner = handler.local_task_link("task").unwrap().runtime_handle
        [stand_in_proposal_continuations::OWNER]
        .clone();
    if replacement_admitted {
        assert_eq!(owner, replacement);
    } else {
        assert_eq!(owner["cancelled"], true);
        let mut expected = original.clone();
        expected["cancelled"] = json!(true);
        assert_eq!(owner, expected);
    }
    assert_eq!(
        handler.cancel_task(json!({"taskId":"task"})).await.unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler.local_task_link("task").unwrap().runtime_handle
            [stand_in_proposal_continuations::OWNER],
        owner
    );
    assert!(handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn cancelling_preparation_invalidates_its_still_current_owner_request() {
    check_owner_invalidation(false).await;
}

#[tokio::test]
async fn cancelling_old_preparation_preserves_an_already_admitted_replacement_owner() {
    check_owner_invalidation(true).await;
}

async fn check_owner_persistence_failure(preparing: bool) {
    let (mut handler, root) =
        super::super::tests::isolated_runtime_work_handler("owner-cancellation-persistence");
    let owner = json!({
        "id":"original-owner", "revision":1, "taskId":"task", "userId":1,
        "deviceId":"device-1", "roleId":"assistant", "cancelled":false
    });
    let mut link =
        RuntimeTaskLink::new_pending("task".into(), "/tmp/project".into(), "Task".into());
    link.runtime_handle["origin"] = json!({"userId":1,"standInId":"assistant"});
    handler.upsert_local_task(link);
    handler.record_stand_in_owner_admission("task", &owner);
    if preparing {
        handler.reserve_turn_preparation(&owner_preparation(&owner));
    }
    let (cancel, mut cancelled) = oneshot::channel();
    let (_stopped, stopped) = oneshot::channel();
    let execution = handler.start_local_task_execution("task".into(), cancel, stopped);
    let gate = handler.task_send_gate("task");
    let guard = if preparing {
        Some(gate.lock().await)
    } else {
        None
    };
    // The valid index remains readable, but the atomic writer's additional
    // temporary-file suffix exceeds the filesystem's component length limit.
    let index = root.join("runtime-work").join("i".repeat(250));
    fs::copy(root.join("runtime-work/index.json"), &index).unwrap();
    handler.store = RuntimeWorkStore::new(index.clone());

    let result = handler.cancel_task(json!({"taskId":"task"}));
    tokio::pin!(result);
    let std::task::Poll::Ready(result) = futures_util::poll!(result.as_mut()) else {
        panic!("Persistence failure must not wait on provider I/O or its send gate");
    };
    assert_eq!(result.unwrap_err().code, "owner_request_persistence_failed");
    assert_eq!(cancelled.try_recv(), Ok(()));
    assert_eq!(
        handler.local_task_link("task").unwrap().runtime_handle
            [stand_in_proposal_continuations::OWNER],
        owner
    );
    assert_eq!(
        RuntimeWorkStore::new(index)
            .get_task("task")
            .unwrap()
            .runtime_handle[stand_in_proposal_continuations::OWNER],
        owner
    );
    if preparing {
        assert!(handler.preparing_turns.lock().unwrap()["task"].cancellation_requested);
    }
    drop(guard);
    handler.finish_local_task_execution("task", execution);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn preparation_stop_is_signalled_when_owner_persistence_fails() {
    check_owner_persistence_failure(true).await;
}

#[tokio::test]
async fn active_stop_is_signalled_when_owner_persistence_fails() {
    check_owner_persistence_failure(false).await;
}

#[tokio::test]
async fn stale_native_subagent_resume_keeps_the_completed_connection_turn() {
    check_expired_resume(false).await;
    check_expired_resume(true).await;
}

async fn check_expired_resume(deferred: bool) {
    use crate::runtime_work::lifecycle::{
        begin_native_request, native_execution_state, settle_native_execution, NativeExecutionPhase,
    };

    let root = tempfile::tempdir().unwrap();
    let mut handler =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device");
    handler.event_tx = Some(broadcast::channel(16).0);
    let mut link =
        RuntimeTaskLink::new_pending("task".into(), "/tmp/project".into(), "Task".into());
    link.thread_id = Some("thread".into());
    link.runtime_handle = json!({
        "origin": {"type": "issue_dispatch", "initiatedBy": "stand_in",
                   "publicConversation": true, "userId": 7, "deviceId": "device"},
        "executionRequest": {"user_id": 7}, "lastTurnId": "parent"
    });
    handler.upsert_local_task(link);
    let command = format!("{}thread:parent", stand_in_subagents::COMMAND_PREFIX);
    let mut request = ExecutionRequest::default();
    request.extra.extend([
        ("user_id".into(), json!(7)),
        ("runtime_command_id".into(), json!(command)),
        ("runtime_command_input".into(), json!(["child result"])),
        (stand_in_subagents::RESUME_MARKER.into(), json!(true)),
    ]);
    if deferred {
        request.extra.insert(
            super::super::project_preparation::DEFERRED_ENVIRONMENT.into(),
            json!({}),
        );
    }
    assert!(handler.stand_in_owner_request_matches(&request, "task"));
    let wake = SpawnTurnRequest::new("task".into(), "codex".into(), request);
    handler
        .persist_turn_queue(VecDeque::from([wake.clone()]), None, &[])
        .await
        .unwrap();

    // The earlier connection event completes before the child result gets its slot.
    let completed = handler.store.update_task("task", |link| {
        begin_native_request(link);
        let state = link.execution_state.as_mut().unwrap();
        state.latest_turn_id = Some("connection".into());
        state.turn_id = Some("connection".into());
        link.runtime_handle["executionRequest"]["runtime_command_id"] = json!("connection");
        link.runtime_handle["messages"] = json!([{"role":"assistant","turnId":"connection","content":"merged","status":"done"}]);
        settle_native_execution(link, "succeeded");
    }).unwrap();
    let reserved = handler.turn_scheduler.lock().unwrap().enqueue_forced(wake);
    handler
        .persist_turn_queue(VecDeque::new(), None, std::slice::from_ref(&reserved))
        .await
        .unwrap();
    handler.reserve_turn_preparation(&reserved);
    assert_eq!(
        handler.issue_grant_preparation_cancelled(&reserved),
        Some(false)
    );
    let mut events = handler.event_tx.as_ref().unwrap().subscribe();
    if deferred {
        assert!(!handler
            .prepare_and_start_reserved_turn(reserved)
            .await
            .unwrap());
        assert!(!handler.preparing_turns.lock().unwrap().contains_key("task"));
    } else {
        assert!(handler
            .prepare_authorized_launch(reserved, None, None, None)
            .is_none());
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            events.recv().await.unwrap();
            if handler.get_runtime_capacity().await.unwrap()["active"] == 0 {
                break;
            }
        }
    })
    .await
    .expect("cancelled resume must invalidate the session after releasing capacity");
    let state = turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
    let receipt = &state.commands[&command_journal::key("task", &command)];
    assert_eq!(receipt.state, command_journal::CommandState::Cancelled);
    assert!(receipt.native.is_none());
    let current = handler.local_task_link("task").unwrap();
    // Codex keeps the transcript in the native thread, outside the runtime index.
    assert_eq!(current.runtime_handle["messages"][0]["content"], "merged");
    assert_eq!(
        native_execution_state(&current).unwrap().phase,
        NativeExecutionPhase::Idle
    );
    let reopened = RuntimeWorkStore::new(root.path().join("runtime-work/index.json"));
    for task in [current, reopened.get_task("task").unwrap()] {
        assert!(!task.running);
        assert_eq!(task.status, "done");
        assert_eq!(task.thread_status, "idle");
        assert_eq!(task.completed_at, completed.completed_at);

        assert_eq!(task.runtime_handle["lastTurnId"], "connection");
        assert_eq!(task.thread_id.as_deref(), Some("thread"));
        assert_eq!(
            task.runtime_handle["executionRequest"]["runtime_command_id"],
            "connection"
        );
    }
}

#[tokio::test]
async fn cancelled_resume_only_settles_its_own_unbound_admission() {
    use crate::runtime_work::lifecycle::{begin_native_request, queue_native_execution};

    for replacement in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let handler =
            super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device");
        let mut link =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/project".into(), "Task".into());
        queue_native_execution(&mut link, 0, false);
        handler.upsert_local_task(link);
        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert(stand_in_subagents::RESUME_MARKER.into(), json!(true));
        let mut turn =
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue_forced(SpawnTurnRequest::new(
                    "task".into(),
                    "codex".into(),
                    request,
                ));
        let old = turn.clone();
        if replacement {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            scheduler.release_session("task");
            turn = scheduler.enqueue_forced(turn);
        }
        handler.store.update_task("task", begin_native_request);
        assert!(handler.local_task_link("task").unwrap().running);
        handler
            .finish_prepared_command(&old, command_journal::CommandState::Cancelled)
            .await;
        let current = handler.local_task_link("task").unwrap();
        assert_eq!(current.running, replacement);
        assert_eq!(
            current.thread_status,
            if replacement { "active" } else { "idle" }
        );
        assert_eq!(
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .reservation_owner("task"),
            if replacement {
                turn.reservation_owner()
            } else {
                None
            }
        );
    }
}
