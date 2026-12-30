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
        let stopped = self.store.read_task(&task, |link| {
            bound_manager(link, payload)
                && !link.runtime_handle[KEY].is_object()
                && link.runtime_handle["collaborationDispatchStopped"]
                    == link.runtime_handle["origin"]["dispatchId"]
                && terminal(link)
        });
        if stopped == Some(true) {
            self.publish_manager_stop(&link, execution_id);
        } else {
            response["cleanupPending"] = json!(true);
        }
        Ok(response)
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
    let dispatch = &origin["dispatchId"];
    !base.is_empty()
        && link.local_task_id.strip_suffix("-manager-initial") == Some(base)
        && handle["collaborationDispatchTaskId"] == base
        && origin["dispatchRole"] == "manager"
        && origin
            .get("executionId")
            .is_none_or(|id| id == &payload["executionId"])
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

fn terminal(link: &RuntimeTaskLink) -> bool {
    !link.running
        && !runtime_status_is_running(&link.thread_status)
        && link.execution_state.as_ref().is_none_or(|state| {
            state.phase == crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
        })
        && matches!(
            link.status.as_str(),
            "done" | "completed" | "cancelled" | "failed"
        )
        && !link
            .turn_status
            .as_deref()
            .is_some_and(runtime_status_is_running)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        handler.store.upsert_task(link);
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
    }
}
