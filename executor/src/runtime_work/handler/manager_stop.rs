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
        if payload.get("dispatchExecutionId").is_some() {
            return self
                .cancel_manager_reply(&task, execution_id, payload, deadline)
                .await;
        }
        let link = self.retire_manager_round(&task, payload)?;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let mut response = self
            .cancel_task_under_send_gate(&task, Some(&link), None, remaining, true, None)
            .await?;
        if response["cleanupPending"] == true
            || self.is_busy_local_task(&task)
            || self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .active_task_ids
                .contains_key(&task)
            || tokio::time::Instant::now() >= deadline
        {
            response["cleanupPending"] = json!(true);
            return Ok(response);
        }
        if response["cleanupPending"] == false && !terminal(&link) {
            self.settle_stopped_manager(&task, payload)?;
        }
        let stopped = self.store.read_task(&task, |link| {
            retired_manager(link, payload) && terminal(link)
        });
        if stopped == Some(true) && tokio::time::Instant::now() < deadline {
            self.publish_manager_stop(&task, &link.runtime, execution_id);
        } else {
            response["cleanupPending"] = json!(true);
        }
        Ok(response)
    }

    // Restart and queue removal can leave a manager without a terminal provider
    // turn. Persist the verified stop while the send gate still excludes a restart.
    fn settle_stopped_manager(&self, task: &str, payload: &Value) -> Result<(), AppIpcError> {
        self.store
            .try_settle_task_when(
                task,
                |link| {
                    retired_manager(link, payload)
                        && matches!(link.runtime.as_str(), "codex" | "acp" | "claude_code")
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
        if payload.get("dispatchExecutionId").is_some() {
            return Ok(());
        }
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

    fn publish_manager_stop(&self, task: &str, runtime: &str, execution_id: i64) {
        // The transport ACK only accepts the request. Re-emit the authenticated
        // terminal event on a retry in case the previous notification was lost.
        let request = ExecutionRequest {
            task_id: task.to_owned(),
            subtask_id: format!("{task}-execution-{execution_id}"),
            ..Default::default()
        };
        crate::runtime_work::events::broadcast_shell_response_event(
            &self.event_tx,
            &self.device_id,
            runtime,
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

pub(super) struct ManagerReply {
    task: String,
    dispatch: String,
    parent: i64,
    execution: i64,
}

impl ManagerReply {
    pub(super) fn from_send(payload: &Value) -> Option<Self> {
        if payload["runtimeAction"] != "send" {
            return None;
        }
        let origin = &payload["origin"];
        if origin["type"] != "board_comment" || origin["dispatchRole"] != "manager" {
            return None;
        }
        let task = payload["taskId"].as_str()?;
        let parent = origin["collaboration_dispatch_execution_id"].as_i64()?;
        let execution = origin["executionId"].as_i64()?;
        let base = payload["runtimeHandle"]["collaborationDispatchTaskId"].as_str()?;
        if parent <= 0
            || execution <= 0
            || execution == parent
            || task.strip_suffix("-manager-initial") != Some(base)
            || payload["executionRequest"]["subtask_id"] != format!("{task}-execution-{execution}")
        {
            return None;
        }
        Some(Self {
            task: task.into(),
            dispatch: origin["dispatchId"].as_str()?.into(),
            parent,
            execution,
        })
    }

    // Keep cancellation excluded by the send gate. Fail before scheduling if
    // the durable binding cannot be written, including for queued turns.
    pub(super) fn bind(
        self,
        handler: &RuntimeWorkRpcHandler,
        subtask: &str,
    ) -> Result<ReplyReservation, AppIpcError> {
        let matches = handler
            .store
            .read_task(&self.task, |link| {
                let handle = &link.runtime_handle;
                let origin = &handle["origin"];
                origin["dispatchRole"] == "manager"
                    && origin["dispatchId"] == self.dispatch
                    && handle["collaborationDispatchTaskId"].as_str()
                        == self.task.strip_suffix("-manager-initial")
                    && parent_execution(origin).map_or_else(
                        || {
                            handle["collaborationDispatchTaskId"]
                                == format!("codex-queue-{}", self.parent)
                        },
                        |id| id == self.parent,
                    )
            })
            .unwrap_or(false);
        if !matches || subtask.is_empty() {
            return Err(unbound());
        }
        let previous = self.lookup(handler)?;
        self.write(handler, Some((subtask, false)))?;
        let cleared = handler.store.try_update_task_when(
            &self.task,
            |link| link.runtime_handle["collaborationDispatchStopped"] == self.dispatch,
            |link| {
                if let Some(obj) = link.runtime_handle.as_object_mut() {
                    obj.remove("collaborationDispatchStopped");
                }
            },
        );
        let reservation = ReplyReservation {
            reply: self,
            previous,
            cleared: matches!(cleared, Ok(Some(_))),
        };
        if cleared.is_err() {
            reservation.rollback(handler)?;
            return Err(binding_error());
        }
        Ok(reservation)
    }

    fn lookup(
        &self,
        handler: &RuntimeWorkRpcHandler,
    ) -> Result<Option<(String, bool)>, AppIpcError> {
        handler
            .store
            .manager_reply(&self.task, &self.dispatch, self.parent, self.execution)
            .map_err(|_| binding_error())
    }

    fn write(
        &self,
        handler: &RuntimeWorkRpcHandler,
        value: Option<(&str, bool)>,
    ) -> Result<(), AppIpcError> {
        handler
            .store
            .set_manager_reply(
                &self.task,
                &self.dispatch,
                self.parent,
                self.execution,
                value,
            )
            .map_err(|_| binding_error())
    }
}

fn binding_error() -> AppIpcError {
    AppIpcError::new("storage_error", "Cannot access manager reply binding")
}

pub(super) struct ReplyReservation {
    reply: ManagerReply,
    previous: Option<(String, bool)>,
    cleared: bool,
}

impl ReplyReservation {
    pub(super) fn rollback(self, handler: &RuntimeWorkRpcHandler) -> Result<(), AppIpcError> {
        self.reply.write(
            handler,
            self.previous
                .as_ref()
                .map(|(id, stop)| (id.as_str(), *stop)),
        )?;
        if self.cleared {
            handler
                .store
                .try_update_task_when(
                    &self.reply.task,
                    |link| link.runtime_handle["origin"]["dispatchId"] == self.reply.dispatch,
                    |link| {
                        link.runtime_handle["collaborationDispatchStopped"] =
                            json!(self.reply.dispatch)
                    },
                )
                .map_err(|_| binding_error())?;
        }
        Ok(())
    }
}

enum RestoredReply {
    Stopped,
    Codex { thread: String, turn: String },
}

impl RuntimeWorkRpcHandler {
    async fn cancel_manager_reply(
        &self,
        task: &str,
        execution: i64,
        payload: &Value,
        deadline: tokio::time::Instant,
    ) -> Result<Value, AppIpcError> {
        let (runtime, retired) = self
            .store
            .read_task(task, |link| {
                bound_manager(link, payload).then(|| {
                    (
                        link.runtime.clone(),
                        retired_manager(link, payload) && terminal(link),
                    )
                })
            })
            .flatten()
            .ok_or_else(unbound)?;
        let reply = ManagerReply {
            task: task.into(),
            dispatch: payload["dispatchId"].as_str().ok_or_else(unbound)?.into(),
            parent: payload["dispatchExecutionId"]
                .as_i64()
                .ok_or_else(unbound)?,
            execution,
        };
        let (subtask, stopped) = reply.lookup(self)?.ok_or_else(unbound)?;
        if !stopped {
            let confirmed = retired
                || self.remove_queued_manager_reply(task, &subtask).await?
                || self.stop_running_reply(task, &subtask, deadline).await?;
            if !confirmed {
                return Ok(
                    json!({"accepted":true,"success":true,"taskId":task,"cleanupPending":true}),
                );
            }
            // A sibling still owns the round while it is queued or running.
            if !self.is_busy_local_task(task)
                && !self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .active_task_ids
                    .contains_key(task)
            {
                self.retire_manager_round(task, payload)?;
                self.settle_stopped_manager(task, payload)?;
            }
            reply.write(self, Some((&subtask, true)))?;
        }
        self.publish_manager_stop(task, &runtime, execution);
        Ok(json!({"accepted":true,"success":true,"taskId":task,"cleanupPending":false}))
    }

    async fn stop_running_reply(
        &self,
        task: &str,
        subtask: &str,
        deadline: tokio::time::Instant,
    ) -> Result<bool, AppIpcError> {
        // A generation check inside abort prevents stopping the next queued turn.
        let generation = self
            .active_local_executions
            .lock()
            .expect("active execution map poisoned")
            .get(task)
            .map(|control| {
                let id = control
                    .provider_turn_id
                    .as_deref()
                    .or_else(|| control.request.as_ref().map(|r| r.subtask_id.as_str()));
                (id == Some(subtask)).then_some(control.execution_id)
            });
        let remaining = || deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Some(target) = generation {
            let Some(id) = target else { return Ok(false) };
            let terminals = self.stopping_turn_terminals(task);
            let stopped = self
                .abort_local_task_execution_with_timeout(task, id, remaining())
                .await;
            let cleaned = self
                .finish_stopping_turn_terminals(task, &terminals, deadline)
                .await;
            return Ok(stopped && cleaned);
        }
        self.stop_restored_reply(task, subtask, deadline).await
    }

    async fn stop_restored_reply(
        &self,
        task: &str,
        subtask: &str,
        deadline: tokio::time::Instant,
    ) -> Result<bool, AppIpcError> {
        // After restart only interrupt a provider with an exact persisted turn.
        {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if scheduler.queued_manager_reply(task, subtask)
                || scheduler.active_task_ids.contains_key(task)
            {
                return Ok(false);
            }
        }
        let restored = self
            .store
            .read_task(task, |link| {
                let handle = &link.runtime_handle;
                let turn = handle["lastTurnId"].as_str()?;
                if handle["lastRequestTurnId"].as_str().unwrap_or(turn) != subtask {
                    return None;
                }
                if terminal(link)
                    || (matches!(link.runtime.as_str(), "claude_code" | "acp")
                        && link.status == "interrupted"
                        && idle(link))
                {
                    return Some(RestoredReply::Stopped);
                }
                if link.runtime != "codex" {
                    return None;
                }
                Some(RestoredReply::Codex {
                    thread: runtime_session_id_from_link(link)?,
                    turn: turn.to_owned(),
                })
            })
            .flatten();
        let Some(provider) = restored else {
            return Ok(false);
        };
        let RestoredReply::Codex { thread, turn } = provider else {
            return Ok(true);
        };
        let terminals = self.stopping_turn_terminals(task);
        let outcome = tokio::time::timeout_at(
            deadline,
            self.interrupt_codex_active_turn(&thread, Some(&turn)),
        )
        .await;
        Ok(
            matches!(outcome, Ok(super::archives::CodexInterruptOutcome::Stopped))
                && self
                    .finish_stopping_turn_terminals(task, &terminals, deadline)
                    .await,
        )
    }
}

fn parent_execution(origin: &Value) -> Option<&Value> {
    origin
        .get("collaboration_dispatch_execution_id")
        .filter(|id| !id.is_null())
        .or_else(|| origin.get("executionId"))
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
    let binding = parent_execution(origin);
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

pub(super) fn terminal(link: &RuntimeTaskLink) -> bool {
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
    async fn restored_manager_persists_cancellation_before_reporting_stop() {
        for (runtime, queued) in [
            ("acp", false),
            ("claude_code", false),
            ("codex", false),
            ("codex", true),
        ] {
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
            } else if runtime == "codex" && !queued {
                link.thread_id = Some("thread-1".into());
                super::super::tests::install_native_history(
                    &mut handler,
                    root.path(),
                    vec![],
                    None,
                );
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
                    json!({"thread":{"id":"thread-1","cwd":"/tmp/project","status":{"type":"idle"}}}).to_string(),
                ).unwrap();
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
            let sent = handler.handle_runtime_rpc(json!({"method":"runtime.tasks.send","payload":{
                "runtimeAction":"send","taskId":task,"runtime":"claude_code","message":"Continue",
                "queueIfBusy":true,"clientUserMessageId":format!("answer-{id}"),"origin":comment,
                "runtimeHandle":{"collaborationDispatchTaskId":base},
                "executionRequest":{"task_id":task,"subtask_id":format!("{task}-execution-{id}"),
                    "prompt":"Continue","origin":comment,"new_session":false}
            }})).await.unwrap();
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
                handler
                    .handle_runtime_rpc(json!({"method":"runtime.tasks.cancel","payload":payload}))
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
            let (cancel_tx, mut cancel_rx) = oneshot::channel();
            let (stopped_tx, stopped_rx) = oneshot::channel();
            let generation = handler.start_local_task_execution(TASK.into(), cancel_tx, stopped_rx);
            handler
                .active_local_executions
                .lock()
                .unwrap()
                .get_mut(TASK)
                .unwrap()
                .request = Some(active.request);
            let (events, mut rx) = broadcast::channel(16);
            handler.event_tx = Some(events);

            let cancel =
                handler.handle_runtime_rpc(json!({"method":"runtime.tasks.cancel","payload":{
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
}
