// SPDX-License-Identifier: Apache-2.0

//! Serialize a dispatch stop and the final handoff to its next manager turn.
use super::*;
use crate::runtime_work::store::collaboration_rounds::KEY;

impl RuntimeWorkRpcHandler {
    pub(super) async fn cancel_cloud_manager(
        &self,
        payload: &Value,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(payload).ok_or_else(unbound)?;
        let execution_id = payload["executionId"]
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(unbound)?;
        self.require_device_task_address(
            &task,
            runtime_session_id_from_payload(payload).as_deref(),
        )?;
        let deadline = tokio::time::Instant::now() + stop_timeout;
        let gate = self.task_send_gate(&task);
        let _guard = match gate.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                // Only signal the identified manager turn while another send holds the gate.
                tokio::time::timeout_at(deadline, self.stop_manager_preparation(&task, payload))
                    .await
                    .map_err(|_| busy())??;
                tokio::time::timeout_at(deadline, gate.lock())
                    .await
                    .map_err(|_| busy())?
            }
        };
        // Recheck the binding after taking the gate, even if we notified a preparation.
        let link = self.retire_manager_round(&task, payload)?;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let mut response = self
            .cancel_task_under_send_gate(&task, Some(&link), None, remaining, true, None)
            .await?;
        if response["cleanupPending"] == true
            || self.is_busy_local_task(&task)
            || tokio::time::Instant::now() >= deadline
        {
            response["cleanupPending"] = json!(true);
            return Ok(response);
        }
        if response["cleanupPending"] == false
            && matches!(link.runtime.as_str(), "acp" | "claude_code")
        {
            self.settle_stopped_shell_manager(&task, payload)?;
        }
        let stopped = self.store.read_task(&task, |link| {
            retired_manager(link, payload) && terminal(link)
        });
        if stopped == Some(true) && tokio::time::Instant::now() < deadline {
            self.publish_manager_stop(&link, execution_id);
        } else {
            response["cleanupPending"] = json!(true);
        }
        Ok(response)
    }

    // Restart and queue removal can leave a manager without a terminal provider
    // turn. Persist the verified stop while the send gate still excludes a restart.
    fn settle_stopped_shell_manager(&self, task: &str, payload: &Value) -> Result<(), AppIpcError> {
        self.store
            .try_settle_task_when(
                task,
                |link| {
                    retired_manager(link, payload)
                        && matches!(link.runtime.as_str(), "acp" | "claude_code")
                        && matches!(link.status.as_str(), "interrupted" | "queued" | "active")
                        && idle(link)
                },
                |link| {
                    super::execution_control::apply_shell_terminal_state(link, "cancelled");
                    (false, None)
                },
                || (),
            )
            .map_err(|_| AppIpcError::new("storage_error", "Cannot persist stopped manager"))?;
        Ok(())
    }

    async fn stop_manager_preparation(
        &self,
        task: &str,
        payload: &Value,
    ) -> Result<(), AppIpcError> {
        let turn = self
            .store
            .read_task(task, |link| {
                if !bound_manager(link, payload) {
                    return None;
                }
                let round = &link.runtime_handle[KEY];
                Some(super::collaboration::cloud_manager_round_turn_id(
                    round["dispatch_id"].as_str()?,
                    round["round_id"].as_str()?,
                ))
            })
            .flatten();
        if let Some(turn) = turn {
            self.stop_preparing_turn_before_send_gate(task, None, Some(&turn))
                .await?;
        }
        Ok(())
    }

    fn retire_manager_round(
        &self,
        task: &str,
        payload: &Value,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        self.store
            .try_update_task_when(
                task,
                |link| bound_manager(link, payload),
                |link| {
                    let handle = &mut link.runtime_handle;
                    handle["collaborationDispatchStopped"] = handle["origin"]["dispatchId"].clone();
                    if let Some(object) = handle.as_object_mut() {
                        object.remove(KEY);
                    }
                },
            )
            .map_err(|_| AppIpcError::new("storage_error", "Cannot retire manager round"))?
            .ok_or_else(unbound)
    }

    fn publish_manager_stop(&self, stopped: &RuntimeTaskLink, execution_id: i64) {
        let task = &stopped.local_task_id;
        // The transport ACK only accepts the request. Re-emit the authenticated
        // terminal event on a retry in case the previous notification was lost.
        let request = ExecutionRequest {
            task_id: task.clone(),
            subtask_id: format!("{task}-execution-{execution_id}"),
            ..Default::default()
        };
        crate::runtime_work::events::broadcast_shell_response_event(
            &self.event_tx,
            &self.device_id,
            &stopped.runtime,
            "response.incomplete",
            task,
            &request,
            json!({"type":"cancelled", "requestTurnId":request.subtask_id}),
        );
    }
}

fn busy() -> AppIpcError {
    AppIpcError::new("busy", "Manager send is still in progress")
}

fn unbound() -> AppIpcError {
    AppIpcError::new("not_found", "Manager dispatch binding was not found")
}

fn bound_manager(link: &RuntimeTaskLink, payload: &Value) -> bool {
    let handle = &link.runtime_handle;
    let origin = &handle["origin"];
    let Some(base) = payload["collaborationDispatchTaskId"].as_str() else {
        return false;
    };
    // A comment turn and the initial execution share a manager. Authenticate
    // their common dispatch, but acknowledge each requested execution separately.
    let parent = payload.get("dispatchExecutionId");
    let dispatch_execution = parent.unwrap_or(&payload["executionId"]);
    if !dispatch_execution.as_i64().is_some_and(|id| id > 0)
        || (parent.is_some() && payload.get("dispatchId").is_none())
    {
        return false;
    }
    // A delayed comment stop cannot interrupt a different live continuation.
    // After the dispatch has stopped, all of its pending receipts may replay.
    if parent.is_some()
        && origin["executionId"] != payload["executionId"]
        && !(handle["collaborationDispatchStopped"] == origin["dispatchId"]
            && !handle[KEY].is_object()
            && terminal(link))
    {
        return false;
    }
    let binding = origin
        .get("collaboration_dispatch_execution_id")
        .filter(|id| !id.is_null())
        .or_else(|| origin.get("executionId"));
    let dispatch = &origin["dispatchId"];
    !base.is_empty()
        && link.local_task_id.strip_suffix("-manager-initial") == Some(base)
        && handle["collaborationDispatchTaskId"] == base
        && origin["dispatchRole"] == "manager"
        && binding.is_none_or(|id| id == dispatch_execution)
        && (parent.is_none()
            || binding.is_some()
            || base == format!("codex-queue-{dispatch_execution}"))
        && dispatch.as_str().is_some_and(|id| !id.is_empty())
        && match payload.get("dispatchId") {
            Some(id) => id == dispatch,
            None => base == format!("codex-queue-{}", payload["executionId"]),
        }
        && handle.get(KEY).is_none_or(|round| {
            round["manager_runtime_task_id"] == link.local_task_id
                && round["dispatch_id"] == *dispatch
        })
}

fn retired_manager(link: &RuntimeTaskLink, payload: &Value) -> bool {
    bound_manager(link, payload)
        && !link.runtime_handle[KEY].is_object()
        && link.runtime_handle["collaborationDispatchStopped"]
            == link.runtime_handle["origin"]["dispatchId"]
}

fn terminal(link: &RuntimeTaskLink) -> bool {
    idle(link)
        && matches!(
            link.status.as_str(),
            "done" | "completed" | "cancelled" | "failed"
        )
}

fn idle(link: &RuntimeTaskLink) -> bool {
    !link.running
        && !runtime_status_is_running(&link.thread_status)
        && link.execution_state.as_ref().is_none_or(|state| {
            state.phase == crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
        })
        && !link
            .turn_status
            .as_deref()
            .is_some_and(runtime_status_is_running)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restored_shell_manager_persists_cancellation_before_reporting_stop() {
        for runtime in ["acp", "claude_code"] {
            let root = tempfile::tempdir().unwrap();
            let mut handler = super::super::tests::isolated_runtime_work_handler_for_device(
                root.path(),
                "device-1",
            );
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
            }
            link.status = "running".into();
            link.running = true;
            handler.store.try_upsert_task(link).unwrap();
            handler.store = open();
            assert_eq!(handler.local_task_link(task).unwrap().status, "interrupted");
            let payload = json!({"taskId":task,"executionId":42,"deviceId":"device-1","collaborationDispatchTaskId":"codex-queue-42","dispatchId":"current"});
            let result = handler.cancel_task(payload).await.unwrap();
            assert_eq!(result["cleanupPending"], false);
            let event = rx.try_recv().unwrap();
            assert_eq!(event["event"], "response.incomplete");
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
                client_user_message_id: Some(
                    super::super::collaboration::cloud_manager_round_turn_id("current", "r"),
                ),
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

        // After a comment resumes the manager, either cancellation can arrive first.
        handler
            .store
            .try_update_task(task, |link| {
                let origin = &mut link.runtime_handle["origin"];
                origin["executionId"] = json!(43);
                origin["collaboration_dispatch_execution_id"] = json!(42);
            })
            .unwrap()
            .unwrap();
        let mut reply = payload.clone();
        reply["executionId"] = json!(43);
        reply["dispatchExecutionId"] = json!(41);
        assert!(cancel(reply.clone()).await.is_err());
        assert!(rx.try_recv().is_err());
        reply["dispatchExecutionId"] = json!(42);
        for request in [reply, payload] {
            let turn = format!("{task}-execution-{}", request["executionId"]);
            cancel(request).await.unwrap();
            assert_eq!(
                rx.try_recv().unwrap()["payload"]["data"]["requestTurnId"],
                turn
            );
        }
    }
}
