// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn restored_manager_persists_cancellation_before_reporting_stop() {
    for (runtime, queued) in [
        ("acp", false),
        ("claude_code", false),
        ("codex", false),
        ("codex", true),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut handler =
            super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device-1");
        let open = || {
            RuntimeWorkStore::open_device(
                root.path().join("index.json"),
                &root.path().join("manager.sqlite"),
                true,
            )
        };
        handler.store = open();
        let (events, mut rx) = broadcast::channel(16);
        handler.event_tx = Some(events);
        let task = "codex-queue-42-manager-initial";
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task.into(),
            ".".into(),
            "Manager".into(),
            runtime,
        );
        link.runtime_handle = json!({
            "origin":{"dispatchRole":"manager","dispatchId":"current"},
            "collaborationDispatchTaskId":"codex-queue-42",
            "cloudCollaborationRound":{"manager_runtime_task_id":task,"dispatch_id":"current","round_id":"r"}
        });
        if runtime == "acp" {
            link.runtime_handle["lastTurnId"] = json!("opening");
        } else if runtime == "codex" && !queued {
            link.thread_id = Some("thread-1".into());
            super::super::tests::install_native_history(&mut handler, root.path(), vec![], None);
        }
        link.status = "running".into();
        link.running = true;
        handler.store.try_upsert_task(link).unwrap();
        handler.store = open();
        let restored = handler.local_task_link(task).unwrap();
        let payload = json!({"taskId":task,"executionId":42,"deviceId":"device-1","collaborationDispatchTaskId":"codex-queue-42","dispatchId":"current"});
        if queued {
            assert_eq!(restored.status, "active");
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue_queued(SpawnTurnRequest::new(
                    task.into(),
                    runtime.into(),
                    ExecutionRequest {
                        task_id: task.into(),
                        subtask_id: "pending".into(),
                        ..Default::default()
                    },
                ));
            assert!(handler.is_queued_local_task(task));
        } else if runtime == "codex" {
            assert_eq!(restored.status, "active");
            assert!(restored.execution_state.is_none());
            // An empty turn list with an omitted thread status is inconclusive.
            let pending = handler.cancel_task(payload.clone()).await.unwrap();
            assert_eq!(pending["cleanupPending"], true);
            assert!(rx.try_recv().is_err());
            fs::write(
                root.path().join("thread_read.json"),
                json!({"thread":{"id":"thread-1","cwd":"/tmp/project","status":{"type":"idle"}}})
                    .to_string(),
            )
            .unwrap();
        } else {
            assert_eq!(restored.status, "interrupted");
        }
        let result = handler.cancel_task(payload).await.unwrap();
        assert_eq!(result["cleanupPending"], false);
        assert!(!handler.is_queued_local_task(task));
        let event = std::iter::from_fn(|| rx.try_recv().ok())
            .find(|event| event["event"] == "response.incomplete")
            .unwrap();
        assert_eq!(event["payload"]["taskId"], task);
        assert_eq!(event["payload"]["data"]["type"], "cancelled");
        handler.store = open();
        let stopped = handler.local_task_link(task).unwrap();
        assert_eq!(stopped.status, "cancelled");
        assert!(stopped.completed_at.is_some());
        assert!(stopped.runtime_handle.get(KEY).is_none());
    }
}

#[tokio::test]
async fn only_stopped_bound_manager_replays_cancellation_and_retires_round() {
    let root = tempfile::tempdir().unwrap();
    let mut handler =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device-1");
    let (events, mut rx) = broadcast::channel(16);
    handler.event_tx = Some(events);
    let task = "codex-queue-42-manager-initial";
    let access = crate::runtime_work::remote_task_access::RemoteTaskAccess::new(
        root.path().join("access.json"),
    );
    let cancel = |payload: Value| {
        let mut envelope = json!({"method":"runtime.tasks.cancel","payload":payload});
        access
            .authorize_request("runtime.tasks.cancel", &mut envelope)
            .unwrap();
        handler.handle_runtime_rpc(envelope)
    };
    let mut payload = json!({"taskId":task,"executionId":42,"deviceId":"device-1","collaborationDispatchTaskId":"codex-queue-42","dispatchId":"previous"});
    let mut envelope = json!({"method":"runtime.tasks.cancel","payload":payload});
    assert_eq!(
        access
            .authorize_request("runtime.tasks.cancel", &mut envelope)
            .unwrap_err()
            .code,
        "remote_control_disabled"
    );
    access.update(json!({"enabled":true})).unwrap();
    assert!(cancel(payload.clone()).await.is_err());
    let mut link = RuntimeTaskLink::new_pending(task.into(), ".".into(), "Manager".into());
    link.runtime_handle = json!({
        "origin":{"dispatchRole":"manager","dispatchId":"current"},
        "collaborationDispatchTaskId":"codex-queue-42",
        "cloudCollaborationRound":{"manager_runtime_task_id":task,"dispatch_id":"current","round_id":"r"}
    });
    let mut stale = payload.clone();
    stale["dispatchId"] = json!("current");
    stale["dispatchExecutionId"] = json!(42);
    stale["executionId"] = json!(43);
    handler.store.upsert_task(link.clone());
    assert!(cancel(stale.clone()).await.is_err());
    assert!(handler
        .store
        .is_pending_collaboration_round(task, "current", "r")
        .unwrap());
    assert!(rx.try_recv().is_err());
    link.runtime_handle["origin"]["executionId"] = json!(44);
    link.runtime_handle["origin"]["collaboration_dispatch_execution_id"] = json!(42);
    handler.store.upsert_task(link);
    assert!(cancel(stale).await.is_err());
    assert!(cancel(payload.clone()).await.is_err());
    assert!(handler
        .store
        .is_pending_collaboration_round(task, "current", "r")
        .unwrap());
    payload["dispatchId"] = json!("current");
    // Even an accepted stop cannot resolve unknown provider state.
    let gate = handler.task_send_gate(task);
    let guard = gate.lock().await;
    handler.preparing_turns.lock().unwrap().insert(
        task.into(),
        PreparingTurn {
            client_user_message_id: Some(super::super::collaboration::cloud_manager_round_turn_id(
                "current", "r",
            )),
            owner_request: None,
            quota_recheck: None,
            reservation_owner: None,
            issue_grant_owner: None,
            cancellation_requested: false,
        },
    );
    let cancellation = cancel(payload.clone());
    tokio::pin!(cancellation);
    assert!(futures_util::poll!(cancellation.as_mut()).is_pending());
    assert!(
        handler
            .preparing_turns
            .lock()
            .unwrap()
            .remove(task)
            .unwrap()
            .cancellation_requested
    );
    drop(guard);
    let pending = cancellation.await.unwrap();
    assert_eq!(pending["cleanupPending"], true);
    assert_eq!(
        cancel(payload.clone()).await.unwrap()["cleanupPending"],
        true
    );
    assert!(rx.try_recv().is_err());
    assert!(!handler
        .store
        .is_pending_collaboration_round(task, "current", "r")
        .unwrap());
    handler
        .store
        .try_update_task(task, |link| link.status = "done".to_owned())
        .unwrap()
        .unwrap();
    let mut seq = 0;
    for _ in 0..2 {
        cancel(payload.clone()).await.unwrap();
        let event = rx.try_recv().unwrap();
        assert_eq!(event["event"], "response.incomplete");
        let data = &event["payload"];
        assert_eq!(data["taskId"], task);
        assert_eq!(data["deviceId"], "device-1");
        assert_eq!(data["data"]["type"], "cancelled");
        assert_eq!(
            data["data"]["requestTurnId"],
            "codex-queue-42-manager-initial-execution-42"
        );
        let current = data["eventSeq"].as_u64().unwrap();
        assert!(current > seq);
        seq = current;
    }
}

const TASK: &str = "codex-queue-42-manager-initial";
const BASE: &str = "codex-queue-42";

async fn queued_replies(root: &std::path::Path, ids: &[i64]) -> RuntimeWorkRpcHandler {
    let mut handler =
        super::super::tests::isolated_runtime_work_handler_for_device(root, "device-1");
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings::uniform(0),
        VecDeque::new(),
    )));
    let task = TASK;
    let base = BASE;
    let origin = json!({"type":"board_task","dispatchRole":"manager","dispatchId":"current",
            "dispatch_kind":"collaboration_group","cloudProjectId":"7","loopItemId":"issue","executionId":42});
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        task.into(),
        root.to_string_lossy().into_owned(),
        "Manager".into(),
        "claude_code",
    );
    link.status = "done".into();
    link.runtime_handle = json!({"origin":origin,"collaborationDispatchTaskId":base,
            "executionRequest":{"origin":origin},
            "cloudCollaborationRound":{"manager_runtime_task_id":task,"dispatch_id":"current","round_id":"r"}});
    handler.store.try_upsert_task(link).unwrap();

    for id in ids {
        let mut comment = origin.clone();
        comment["type"] = json!("board_comment");
        comment["executionId"] = json!(id);
        comment["collaboration_dispatch_execution_id"] = json!(42);
        comment["comment_trigger_message_id"] = json!(format!("answer-{id}"));
        comment["comment_continue_task_id"] = json!(task);
        let sent = handler
            .handle_runtime_rpc(json!({"method":"runtime.tasks.send","payload":{
                "runtimeAction":"send","taskId":task,"runtime":"claude_code","message":"Continue",
                "queueIfBusy":true,"clientUserMessageId":format!("answer-{id}"),"origin":comment,
                "runtimeHandle":{"collaborationDispatchTaskId":base},
                "executionRequest":{"task_id":task,"subtask_id":format!("{task}-execution-{id}"),
                    "prompt":"Continue","origin":comment,"new_session":false}
            }}))
            .await
            .unwrap();
        assert_eq!(sent["accepted"], true, "{sent}");
        assert_eq!(sent["status"], "queued");
        assert_eq!(
            handler.local_task_link(task).unwrap().runtime_handle["origin"],
            origin
        );
    }
    handler
}

fn assert_reply_queue(handler: &RuntimeWorkRpcHandler, ids: &[i64]) {
    let expected = ids
        .iter()
        .map(|id| format!("{TASK}-execution-{id}"))
        .collect::<Vec<_>>();
    let in_memory = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .iter()
        .map(|turn| turn.request.subtask_id.clone())
        .collect::<Vec<_>>();
    assert_eq!(in_memory, expected);
    let restored = turn_queue_store::read(&handler.turn_queue_path).unwrap();
    assert_eq!(
        restored
            .queued_turns
            .into_iter()
            .map(|turn| turn.request.subtask_id)
            .collect::<Vec<_>>(),
        expected
    );
}

#[tokio::test]
async fn accepted_manager_reply_can_stop_alone_or_with_its_archived_dispatch() {
    for cancellations in [
        vec![43],
        vec![42, 43],
        vec![43, 42],
        vec![43, 44],
        vec![43, 43, 44],
        vec![44, 43],
        vec![42, 44, 43],
        vec![43, 44, 42],
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut queued = if cancellations.contains(&44) {
            vec![43, 44]
        } else {
            vec![43]
        };
        let mut handler = queued_replies(root.path(), &queued).await;
        let task = TASK;
        let base = BASE;
        assert_reply_queue(&handler, &queued);
        let (events, mut rx) = broadcast::channel(16);
        handler.event_tx = Some(events);
        let cancel = |execution, parent: Option<i64>| {
            let mut payload = json!({"taskId":task,"deviceId":"device-1",
                "collaborationDispatchTaskId":base,"dispatchId":"current","executionId":execution});
            if let Some(parent) = parent {
                payload["dispatchExecutionId"] = json!(parent);
            }
            handler.handle_runtime_rpc(json!({"method":"runtime.tasks.cancel","payload":payload}))
        };
        assert!(cancel(43, Some(41)).await.is_err());
        assert!(cancel(40, Some(42)).await.is_err());
        assert!(handler
            .store
            .is_pending_collaboration_round(task, "current", "r")
            .unwrap());
        assert!(rx.try_recv().is_err());

        for id in cancellations {
            let receipt = cancel(id, (id != 42).then_some(42)).await.unwrap();
            assert_eq!(receipt["cleanupPending"], false, "{receipt}");
            let stops = std::iter::from_fn(|| rx.try_recv().ok())
                .filter(|event| event["event"] == "response.incomplete")
                .collect::<Vec<_>>();
            assert_eq!(stops.len(), 1, "{stops:?}");
            assert_eq!(
                stops[0]["payload"]["data"]["requestTurnId"],
                format!("{task}-execution-{id}")
            );
            assert_eq!(stops[0]["payload"]["data"]["type"], "cancelled");
            if id == 42 {
                queued.clear();
            } else {
                queued.retain(|other| *other != id);
            }
            assert_reply_queue(&handler, &queued);
            if queued.is_empty() {
                assert!(!handler
                    .store
                    .is_pending_collaboration_round(task, "current", "r")
                    .unwrap());
                assert!(handler.queued_local_task_position(task).is_none());
            } else {
                assert!(handler
                    .store
                    .is_pending_collaboration_round(task, "current", "r")
                    .unwrap());
            }
        }
    }
}

#[tokio::test]
async fn cancelling_a_manager_reply_preserves_the_other_running_or_queued_reply() {
    for target in [43, 44] {
        let root = tempfile::tempdir().unwrap();
        let mut handler = queued_replies(root.path(), &[43, 44]).await;
        let (generation, mut cancel_rx, stopped_tx) = start_next_reply(&handler).await;
        let (events, mut rx) = broadcast::channel(16);
        handler.event_tx = Some(events);

        let cancel = handler.handle_runtime_rpc(json!({"method":"runtime.tasks.cancel","payload":{
            "taskId":TASK, "deviceId":"device-1","collaborationDispatchTaskId":BASE,
            "dispatchId":"current","executionId":target,"dispatchExecutionId":42
        }}));
        tokio::pin!(cancel);
        if target == 43 {
            tokio::select! {
                stopped = tokio::time::timeout(Duration::from_secs(2), &mut cancel_rx) => {
                    stopped.expect("running manager must receive its stop request").unwrap();
                }
                result = &mut cancel => panic!("stop returned before the active turn acknowledged: {result:?}"),
            }
            assert_reply_queue(&handler, &[44]);
            assert!(!std::iter::from_fn(|| rx.try_recv().ok())
                .any(|event| event["event"] == "response.incomplete"));
            handler.turn_scheduler.lock().unwrap().release_session(TASK);
            stopped_tx.send(()).unwrap();
        }
        let receipt = cancel.await.unwrap();
        assert_eq!(receipt["cleanupPending"], false);
        if target == 43 {
            assert_reply_queue(&handler, &[44]);
            assert!(!handler.is_current_local_task_execution(TASK, generation));
        } else {
            assert_reply_queue(&handler, &[]);
            assert!(matches!(
                cancel_rx.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            assert!(handler.is_current_local_task_execution(TASK, generation));
        }
        let stops = std::iter::from_fn(|| rx.try_recv().ok())
            .filter(|event| event["event"] == "response.incomplete")
            .map(|event| event["payload"]["data"]["requestTurnId"].clone())
            .collect::<Vec<_>>();
        assert_eq!(stops, vec![json!(format!("{TASK}-execution-{target}"))]);
    }
}

async fn start_next_reply(
    handler: &RuntimeWorkRpcHandler,
) -> (u64, oneshot::Receiver<()>, oneshot::Sender<()>) {
    // Admit the first accepted turn, keeping its provider under test control.
    let (previous, active, queue) = {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        let previous = scheduler.clone();
        let first = scheduler.remove_queued_at(0).unwrap();
        let active = scheduler.enqueue_forced(first);
        (previous, active, scheduler.queued_turns.snapshot_with_seq())
    };
    handler
        .persist_turn_queue(queue, Some(&previous), std::slice::from_ref(&active))
        .await
        .unwrap();
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (stopped_tx, stopped_rx) = oneshot::channel();
    let generation = handler.start_local_task_execution(TASK.into(), cancel_tx, stopped_rx);
    let turn = active.request.subtask_id.clone();
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut(TASK)
        .unwrap()
        .request = Some(active.request);

    handler
        .store
        .try_update_task(TASK, |link| {
            link.runtime_handle["lastRequestTurnId"] = json!(turn);
            link.runtime_handle["lastTurnId"] = json!(turn);
        })
        .unwrap()
        .unwrap();
    (generation, cancel_rx, stopped_tx)
}

fn complete_reply(handler: &RuntimeWorkRpcHandler, generation: u64) {
    assert!(handler.finish_local_shell_task(TASK, generation, "done", Default::default()));
    handler.turn_scheduler.lock().unwrap().release_session(TASK);
}

async fn assert_old_reply_stop(handler: &mut RuntimeWorkRpcHandler) {
    let (events, mut rx) = broadcast::channel(16);
    handler.event_tx = Some(events);
    let receipt = handler
        .handle_runtime_rpc(json!({"method":"runtime.tasks.cancel","payload":{
            "taskId":TASK,"deviceId":"device-1","collaborationDispatchTaskId":BASE,
            "dispatchId":"current","executionId":43,"dispatchExecutionId":42
        }}))
        .await
        .unwrap();
    assert_eq!(receipt["cleanupPending"], false, "{receipt}");
    let stops = std::iter::from_fn(|| rx.try_recv().ok())
        .filter(|event| event["event"] == "response.incomplete")
        .map(|event| event["payload"]["data"]["requestTurnId"].clone())
        .collect::<Vec<_>>();
    assert_eq!(stops, vec![json!(format!("{TASK}-execution-43"))]);
    assert_eq!(
        handler
            .store
            .manager_reply(TASK, "current", 42, 43)
            .unwrap(),
        Some((format!("{TASK}-execution-43"), ReplyState::Stopped))
    );
}

#[tokio::test]
async fn completed_reply_can_be_cancelled_during_or_after_its_successor() {
    for successor_running in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let mut handler = queued_replies(root.path(), &[43, 44]).await;
        let (first, _first_cancel, _first_stopped) = start_next_reply(&handler).await;
        complete_reply(&handler, first);
        let (second, mut second_cancel, _second_stopped) = start_next_reply(&handler).await;
        if !successor_running {
            complete_reply(&handler, second);
        }
        let before = handler.local_task_link(TASK).unwrap();
        assert_eq!(
            before.runtime_handle["lastRequestTurnId"],
            format!("{TASK}-execution-44")
        );
        let sibling = handler
            .store
            .manager_reply(TASK, "current", 42, 44)
            .unwrap()
            .unwrap();
        assert_old_reply_stop(&mut handler).await;
        let after = handler.local_task_link(TASK).unwrap();
        assert_eq!(after.status, before.status);
        assert_eq!(after.runtime_handle[KEY], before.runtime_handle[KEY]);
        assert_eq!(
            after.runtime_handle["lastRequestTurnId"],
            before.runtime_handle["lastRequestTurnId"]
        );
        assert_eq!(
            handler
                .store
                .manager_reply(TASK, "current", 42, 44)
                .unwrap(),
            Some(sibling)
        );
        if successor_running {
            assert!(handler.is_current_local_task_execution(TASK, second));
            assert!(matches!(
                second_cancel.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            assert!(handler
                .store
                .is_pending_collaboration_round(TASK, "current", "r")
                .unwrap());
        }
    }
}

#[tokio::test]
async fn removed_reply_survives_restart_before_stop_publication() {
    let root = tempfile::tempdir().unwrap();
    let reply = ManagerReply {
        task: TASK.into(),
        dispatch: "current".into(),
        parent: 42,
        execution: 43,
    };
    let subtask = format!("{TASK}-execution-43");
    {
        let handler = queued_replies(root.path(), &[43]).await;
        assert!(reply.remove_queued(&handler, &subtask).await.unwrap());
        assert_reply_queue(&handler, &[]);
        // Crash after the durable queue deletion, before publishing a stop.
    }
    let mut restored =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device-1");
    assert_reply_queue(&restored, &[]);
    assert_eq!(
        reply.lookup(&restored).unwrap(),
        Some((subtask, ReplyState::Removing))
    );
    assert_old_reply_stop(&mut restored).await;
    drop(restored);
    let mut replay =
        super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device-1");
    assert_old_reply_stop(&mut replay).await;
}
