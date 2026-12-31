// SPDX-License-Identifier: Apache-2.0

//! Serialize a dispatch stop and the final handoff to its next manager turn.
use super::*;
use crate::runtime_work::store::collaboration_rounds::KEY;
use crate::runtime_work::store::{ReplyState, CONFIRMED_MANAGER_STOP};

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
        // A lost confirmation can be replayed after unrelated work starts in this session.
        // Retiring a round alone is insufficient: provider cleanup may still be pending.
        if let Some((runtime, mut response)) = self
            .store
            .read_task(&task, |link| {
                (link.runtime_handle[CONFIRMED_MANAGER_STOP] == execution_id
                    && retired_manager(link, payload))
                .then(|| (link.runtime.clone(), task_action_success(link)))
            })
            .flatten()
        {
            self.publish_manager_stop(&task, &runtime, execution_id);
            response["cleanupPending"] = json!(false);
            return Ok(response);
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
        let stopped = response["cleanupPending"] == false
            && self.settle_stopped_manager(&task, payload, Some(execution_id))?;
        if stopped && tokio::time::Instant::now() < deadline {
            self.publish_manager_stop(&task, &link.runtime, execution_id);
        } else {
            response["cleanupPending"] = json!(true);
        }
        Ok(response)
    }

    // Restart and queue removal can leave a manager without a terminal provider
    // turn. Persist the verified stop while the send gate still excludes a restart.
    fn settle_stopped_manager(
        &self,
        task: &str,
        payload: &Value,
        confirmed_execution: Option<i64>,
    ) -> Result<bool, AppIpcError> {
        self.store
            .try_settle_task_when(
                task,
                |link| {
                    retired_manager(link, payload)
                        && ((confirmed_execution.is_some() && terminal(link))
                            || (matches!(link.runtime.as_str(), "codex" | "acp" | "claude_code")
                                && matches!(
                                    link.status.as_str(),
                                    "interrupted" | "queued" | "active"
                                )
                                && idle(link)))
                },
                |link| {
                    if !terminal(link) {
                        super::execution_control::apply_shell_terminal_state(link, "cancelled");
                    }
                    // A reply has its own receipt. Only the parent stop confirms the dispatch.
                    if let Some(execution_id) = confirmed_execution {
                        link.runtime_handle[CONFIRMED_MANAGER_STOP] = json!(execution_id);
                    }
                    (false, None)
                },
                || (),
            )
            .map(|saved| saved.is_some())
            .map_err(|_| AppIpcError::new("storage_error", "Cannot persist stopped manager"))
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
                        object.remove(CONFIRMED_MANAGER_STOP);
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
        self.write(handler, Some((subtask, ReplyState::Accepted)))?;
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

    async fn remove_queued(
        &self,
        handler: &RuntimeWorkRpcHandler,
        subtask: &str,
    ) -> Result<bool, AppIpcError> {
        handler
            .remove_queued_manager_reply(&self.task, subtask, || {
                self.write(handler, Some((subtask, ReplyState::Removing)))
            })
            .await
    }

    fn lookup(
        &self,
        handler: &RuntimeWorkRpcHandler,
    ) -> Result<Option<(String, ReplyState)>, AppIpcError> {
        handler
            .store
            .manager_reply(&self.task, &self.dispatch, self.parent, self.execution)
            .map_err(|_| binding_error())
    }

    fn write(
        &self,
        handler: &RuntimeWorkRpcHandler,
        value: Option<(&str, ReplyState)>,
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
    previous: Option<(String, ReplyState)>,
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

enum ReplyStop {
    Pending,
    NonCurrent,
    Confirmed,
}

enum RestoredReply {
    VerifyIdle(String),
    NonCurrent,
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
        let (subtask, state) = reply.lookup(self)?.ok_or_else(unbound)?;
        if state != ReplyState::Stopped {
            let outcome = if retired {
                ReplyStop::NonCurrent
            } else if self.queue_restore_failed || self.queue_isolation.tasks.contains(task) {
                ReplyStop::Pending
            } else if reply.remove_queued(self, &subtask).await? {
                ReplyStop::Confirmed
            } else {
                self.stop_running_reply(task, &subtask, state, deadline)
                    .await?
            };
            if matches!(outcome, ReplyStop::Pending) {
                return Ok(
                    json!({"accepted":true,"success":true,"taskId":task,"cleanupPending":true}),
                );
            }
            // Never retire a newer round on a delayed cancellation.
            if matches!(outcome, ReplyStop::Confirmed)
                && !self.is_busy_local_task(task)
                && !self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .active_task_ids
                    .contains_key(task)
            {
                self.retire_manager_round(task, payload)?;
                self.settle_stopped_manager(task, payload, None)?;
            }
            reply.write(self, Some((&subtask, ReplyState::Stopped)))?;
        }
        self.publish_manager_stop(task, &runtime, execution);
        Ok(json!({"accepted":true,"success":true,"taskId":task,"cleanupPending":false}))
    }

    async fn stop_running_reply(
        &self,
        task: &str,
        subtask: &str,
        state: ReplyState,
        deadline: tokio::time::Instant,
    ) -> Result<ReplyStop, AppIpcError> {
        if self
            .preparing_turns
            .lock()
            .expect("preparation map poisoned")
            .contains_key(task)
        {
            return Ok(ReplyStop::Pending);
        }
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
                id.filter(|id| !id.is_empty())
                    .map(|id| (id == subtask, control.execution_id))
            });
        let remaining = || deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Some(target) = generation {
            let Some((current, id)) = target else {
                return Ok(ReplyStop::Pending);
            };
            if !current {
                return Ok(ReplyStop::NonCurrent);
            }
            let terminals = self.stopping_turn_terminals(task);
            let stopped = self
                .abort_local_task_execution_with_timeout(task, id, remaining())
                .await;
            let cleaned = self
                .finish_stopping_turn_terminals(task, &terminals, deadline)
                .await;
            return Ok(if stopped && cleaned {
                ReplyStop::Confirmed
            } else {
                ReplyStop::Pending
            });
        }
        self.stop_restored_reply(task, subtask, state, deadline)
            .await
    }

    fn restored_reply(
        &self,
        task: &str,
        subtask: &str,
        state: ReplyState,
    ) -> Option<RestoredReply> {
        self.store
            .read_task(task, |link| {
                let handle = &link.runtime_handle;
                let turn = handle["lastTurnId"].as_str();
                let last = handle["lastRequestTurnId"]
                    .as_str()
                    .or(turn)
                    .filter(|id| !id.is_empty());
                if last.is_some_and(|id| id != subtask) {
                    return Some(RestoredReply::NonCurrent);
                }
                if last.is_none()
                    && state == ReplyState::Removing
                    && idle(link)
                    && (link.runtime != "codex" || runtime_session_id_from_link(link).is_none())
                {
                    return Some(RestoredReply::Stopped);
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
                let thread = runtime_session_id_from_link(link)?;
                match turn.filter(|id| !id.is_empty()) {
                    Some(turn) => Some(RestoredReply::Codex {
                        thread,
                        turn: turn.to_owned(),
                    }),
                    None if state == ReplyState::Removing => {
                        Some(RestoredReply::VerifyIdle(thread))
                    }
                    None => None,
                }
            })
            .flatten()
    }

    async fn stop_restored_reply(
        &self,
        task: &str,
        subtask: &str,
        state: ReplyState,
        deadline: tokio::time::Instant,
    ) -> Result<ReplyStop, AppIpcError> {
        // After restart only interrupt a provider with an exact persisted turn.
        {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if scheduler.queued_manager_reply(task, subtask)
                || scheduler.active_task_ids.contains_key(task)
            {
                return Ok(ReplyStop::Pending);
            }
        }
        let restored = self.restored_reply(task, subtask, state);
        let Some(provider) = restored else {
            return Ok(ReplyStop::Pending);
        };
        let (thread, turn) = match provider {
            // Missing turn identity after queue removal permits an idle check only.
            RestoredReply::VerifyIdle(thread) => {
                let observed =
                    tokio::time::timeout_at(deadline, self.read_codex_recent_turns(&thread)).await;
                return Ok(
                    if matches!(observed, Ok(Ok(snapshot)) if snapshot.is_inactive_for_owner_resolution())
                    {
                        ReplyStop::Confirmed
                    } else {
                        ReplyStop::Pending
                    },
                );
            }
            RestoredReply::NonCurrent => return Ok(ReplyStop::NonCurrent),
            RestoredReply::Stopped => return Ok(ReplyStop::Confirmed),
            RestoredReply::Codex { thread, turn } => (thread, turn),
        };
        let terminals = self.stopping_turn_terminals(task);
        let outcome = tokio::time::timeout_at(
            deadline,
            self.interrupt_codex_active_turn(&thread, Some(&turn)),
        )
        .await;
        Ok(
            if matches!(outcome, Ok(super::archives::CodexInterruptOutcome::Stopped))
                && self
                    .finish_stopping_turn_terminals(task, &terminals, deadline)
                    .await
            {
                ReplyStop::Confirmed
            } else {
                ReplyStop::Pending
            },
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
mod tests;
