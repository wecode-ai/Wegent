// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{
    codex_notifications::is_root_codex_turn_event, events::next_runtime_event_sequence,
    util::timestamp_ms_field,
};

use crate::runtime_work::lifecycle::*;
use wegent_protocol::chat_errors::error_info;

// Only accepted native boundaries can retire recommendations. Reprojecting a
// snapshot, entering the queue or recovering the same turn must not change them.
fn project_native_turn(link: &mut RuntimeTaskLink, state: &NativeExecutionState) {
    if link.status == "archived" {
        return;
    }
    if let (Some(turn), Some(supervisor)) = (&state.latest_turn_id, &mut link.supervisor) {
        let previous = link
            .execution_state
            .as_ref()
            .filter(|prior| prior.epoch == state.epoch)
            .and_then(|prior| prior.latest_turn_id.as_deref())
            .or_else(|| link.runtime_handle["lastTurnId"].as_str());
        if Some(turn.as_str()) != previous {
            supervisor.supersede_pending();
        }
    }
    project_native_execution(link, state);
}

pub(super) fn clear_preparation_failure(link: &mut RuntimeTaskLink) {
    if let Some(handle) = link.runtime_handle.as_object_mut() {
        if handle.remove("startupFailure").is_some() {
            handle.remove("lastError");
            handle.remove("lastErrorCode");
        }
    }
}

fn settle_inactive_goal_continuation(
    link: &RuntimeTaskLink,
    state: &mut NativeExecutionState,
) -> bool {
    if state.phase != NativeExecutionPhase::Continuing
        || link.goal_status.as_deref() == Some("active")
    {
        return false;
    }
    state.phase = NativeExecutionPhase::Idle;
    state.execution_outcome = state.outcome.clone();
    true
}

impl RuntimeWorkRpcHandler {
    pub(super) fn settle_completed_goal_turn(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        turn: &ActiveCodexTurn,
    ) {
        let mut changed = false;
        let link = self.store.update_task(task_id, |link| {
            let Some(mut state) = native_execution_state(link) else {
                return;
            };
            if link.thread_id.as_deref() != Some(turn.thread_id.as_str())
                || state.latest_turn_id.as_deref() != Some(turn.turn_id.as_str())
                || !settle_inactive_goal_continuation(link, &mut state)
            {
                return;
            }
            state.revision = next_runtime_event_sequence().to_string();
            state.updated_at = now_ms();
            project_native_execution(link, &state);
            changed = true;
        });
        if let Some(link) = link.filter(|_| changed) {
            self.publish_native_execution(task_id, request, link);
        }
    }

    pub(super) fn native_task_holds_capacity(&self, task_id: &str) -> bool {
        self.store
            .read_task(task_id, native_task_holds_capacity_for_link)
            .unwrap_or(false)
    }
}

pub(super) fn native_task_holds_capacity_for_link(link: &RuntimeTaskLink) -> bool {
    link.runtime == "codex"
        && native_execution_state(link).is_some_and(|state| {
            state.process_generation.is_some()
                && state.phase != NativeExecutionPhase::Idle
                && !state.awaits_admission()
        })
}

impl RuntimeWorkRpcHandler {
    pub(super) fn release_settled_native_capacity(
        &self,
        task_id: &str,
        state: &NativeExecutionState,
    ) {
        if state.phase != NativeExecutionPhase::Idle {
            return;
        }
        // Native settlement can precede local cleanup or have no scheduler slot.
        // Drop the registry lock before waking waiters or dropping the gate.
        let gate = self
            .task_send_gates
            .lock()
            .expect("task send gate map lock should not be poisoned")
            .get(task_id)
            .and_then(Weak::upgrade);
        if let Some(gate) = gate {
            gate.native_settled.notify_waiters();
        }
        if self.is_active_local_task(task_id) {
            return;
        }
        if !self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .active_task_ids
            .contains_key(task_id)
        {
            return;
        }
        let handler = self.clone();
        let task_id = task_id.to_owned();
        let settled = state.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let operation = handler.turn_queue_operation.clone().lock_owned().await;
                // Recheck after admission: a newer local or native turn may now
                // own this task, so an older completion must not free its slot.
                // Snapshot revisions also include metadata, which does not transfer native ownership.
                let still_settled = handler.store.read_task(&task_id, |link| {
                    native_execution_state(link).is_some_and(|state| {
                        state.phase == NativeExecutionPhase::Idle
                            && state.epoch == settled.epoch
                            && state.process_generation == settled.process_generation
                            && state.native_sequence == settled.native_sequence
                            && state.latest_turn_id == settled.latest_turn_id
                    })
                }) == Some(true);
                if still_settled && !handler.is_active_local_task(&task_id) {
                    handler
                        .finish_scheduled_turn_locked(&task_id, operation)
                        .await;
                }
            });
        }
    }

    pub(super) fn bind_native_turn_start(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        execution_id: u64,
        thread_id: &str,
        turn_id: &str,
    ) {
        let mut changed = false;
        let link = self.update_current_execution_task(task_id, execution_id, |link| {
            let Some(mut state) = native_execution_state(link) else {
                return;
            };
            if link.thread_id.as_deref() != Some(thread_id) {
                return;
            }
            let starting = state.phase == NativeExecutionPhase::Starting && state.turn_id.is_none();
            let already_started = state.phase == NativeExecutionPhase::Running
                && state.turn_id.as_deref() == Some(turn_id)
                && state.request_turn_id.as_deref() == Some(turn_id);
            if !starting && !already_started {
                return;
            }
            if request
                .extra
                .contains_key(command_journal::INTERRUPTED_TURN)
            {
                let stored_request = &mut link.runtime_handle["executionRequest"];
                if request
                    .extra
                    .get("runtime_command_id")
                    .is_some_and(|id| stored_request["runtime_command_id"] == *id)
                {
                    // Keep the exact turn durable even before the async receipt update.
                    stored_request[command_journal::CONTINUATION_BINDING] =
                        json!({"threadId":thread_id,"turnId":turn_id});
                }
            }
            if !starting {
                return;
            }
            state.phase = NativeExecutionPhase::Running;
            state.turn_id = Some(turn_id.to_owned());
            state.latest_turn_id = Some(turn_id.to_owned());
            state.request_turn_id = Some(turn_id.to_owned());
            state.revision = next_runtime_event_sequence().to_string();
            state.updated_at = now_ms();
            clear_preparation_failure(link);
            project_native_turn(link, &state);
            changed = true;
        });
        if let Some(link) = link.filter(|_| changed) {
            self.publish_native_execution(task_id, request, link);
        }
    }

    pub(super) fn sync_native_queue_admissions(
        &self,
        mut previous: HashSet<String>,
        current: Vec<(String, bool)>,
    ) {
        let active = self
            .turn_scheduler
            .lock()
            .expect("runtime turn scheduler lock should not be poisoned")
            .active_task_ids
            .clone();
        let mut positions = HashMap::new();
        for (position, (task_id, recovering)) in current.into_iter().enumerate() {
            positions
                .entry(task_id.clone())
                .or_insert((position, recovering));
            previous.insert(task_id);
        }
        for task_id in previous {
            let mut changed = false;
            self.store.update_task_without_snapshot(&task_id, |link| {
                let before = native_execution_state(link);
                if active.contains_key(&task_id) {
                    if before
                        .as_ref()
                        .is_some_and(|state| state.awaits_admission())
                    {
                        begin_native_request(link);
                    }
                } else if let Some((position, recovering)) = positions.get(&task_id) {
                    queue_native_execution(link, *position, *recovering);
                } else if before
                    .as_ref()
                    .is_some_and(|state| state.awaits_admission())
                {
                    settle_native_execution(link, "cancelled");
                }
                changed = before != native_execution_state(link);
            });
            if changed {
                emit_runtime_work_changed(&self.event_tx, &self.device_id, &task_id);
            }
        }
    }

    pub(super) fn settle_native_transport_exit(&self, generation: u64) {
        let belongs_to_exited_process = |task: &RuntimeTaskLink| {
            native_execution_state(task).is_some_and(|state| {
                state.phase != NativeExecutionPhase::Idle
                    && !state.awaits_admission()
                    && state.process_generation == Some(generation)
            })
        };
        for task in self.local_task_links(true) {
            if !belongs_to_exited_process(&task) {
                continue;
            }
            let mut settled = false;
            if let Some(link) = self.store.update_task(&task.local_task_id, |link| {
                if belongs_to_exited_process(link) {
                    settle_native_execution(link, "cancelled");
                    settled = true;
                }
            }) {
                if !settled {
                    continue;
                }
                if let Some(thread) = link.thread_id.as_deref().filter(|_| {
                    super::super::conversation_sessions::is_identity_conversation(&link)
                }) {
                    self.store
                        .defer_segment_measurement(&task.local_task_id, thread);
                }
                let request = ExecutionRequest {
                    task_id: task.local_task_id.clone(),
                    ..Default::default()
                };
                self.publish_native_execution(&task.local_task_id, &request, link);
            }
        }
    }

    pub(super) fn emit_task_response(
        &self,
        event: &str,
        task_id: &str,
        request: &ExecutionRequest,
        mut data: Value,
    ) {
        let link = if event == "response.created" {
            self.store.get_task_summary(task_id)
        } else {
            self.local_task_link(task_id)
        };
        if let Some(link) = link {
            data["task"] = self.local_task_json_with_permissions(link);
        }
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            event,
            task_id,
            request,
            data,
        );
    }

    pub(super) fn settle_native_request_journal(
        &self,
        task_id: &str,
        completed_turn_id: Option<&str>,
        needs_attention: bool,
    ) {
        let goal_active = self.store.read_task(task_id, |link| {
            link.goal_status.as_deref() == Some("active")
        });
        if goal_active != Some(true) {
            if goal_active.is_some() {
                self.clear_active_goal_turn(task_id);
            }
            return;
        }
        // Order active Goal cleanup against its next native turn.
        let _delivery = self
            .codex_notification_delivery
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let settle = self.store.read_task(task_id, |link| {
            link.goal_status.as_deref() == Some("active")
                && native_execution_state(link).is_none_or(|state| {
                    let latest_turn = state.latest_turn_id.as_deref();
                    if completed_turn_id
                        .zip(latest_turn)
                        .is_some_and(|(completed, latest)| completed != latest)
                    {
                        return false;
                    }
                    // The final request result can beat its queued native completion.
                    state.phase == NativeExecutionPhase::Idle
                        || (needs_attention
                            && state.phase == NativeExecutionPhase::Running
                            && completed_turn_id.is_some()
                            && state.turn_id.as_deref() == completed_turn_id)
                })
        });
        if settle == Some(true) {
            if needs_attention {
                self.mark_active_goal_turn_needs_attention(task_id);
            } else {
                self.clear_active_goal_turn(task_id);
            }
        }
    }

    // The delivery owner feeds one lifecycle reducer; content mappers never own task state.
    pub(super) fn apply_native_lifecycle(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        message: &CodexNotification,
    ) {
        let notification = codex_notification(message);
        if !matches!(
            notification.method.as_str(),
            "turn/started"
                | "turn/completed"
                | "thread/goal/updated"
                | "thread/goal/cleared"
                | "error"
                | "runtime/overloadRecoverySettled"
        ) || !is_root_codex_turn_event(notification.params)
            || self.store.read_task(task_id, |link| {
                codex_notification_thread_id(message)
                    .is_some_and(|thread| link.thread_id.as_deref() != Some(thread.as_str()))
            }) == Some(true)
        {
            return;
        }
        if (notification.method == "error" && notification.params["willRetry"] == true)
            || notification.method == "runtime/overloadRecoverySettled"
        {
            self.apply_native_recovery(task_id, request, message);
            return;
        }
        if matches!(
            notification.method.as_str(),
            "thread/goal/updated" | "thread/goal/cleared"
        ) {
            if self
                .local_task_link(task_id)
                .and_then(|link| native_execution_state(&link))
                .is_some_and(|state| state.native_sequence >= message.sequence())
            {
                return;
            }
            if self.sync_runtime_task_goal_from_notification(task_id, message) {
                self.journal_active_goal_turn(task_id, self.active_codex_turn(task_id).as_ref());
            }
            self.cancel_quota_wait_for_goal_change(
                task_id,
                notification
                    .params
                    .get("goal")
                    .filter(|goal| !goal.is_null()),
            );
            let mut changed = false;
            let link = self.store.update_task(task_id, |link| {
                let Some(mut state) = native_execution_state(link) else {
                    return;
                };
                if state.native_sequence >= message.sequence() {
                    return;
                }
                settle_inactive_goal_continuation(link, &mut state);
                state.revision = next_runtime_event_sequence().to_string();
                state.native_sequence = message.sequence();
                state.updated_at = now_ms();
                project_native_execution(link, &state);
                changed = true;
            });
            if let Some(link) = link.filter(|_| changed) {
                self.publish_native_execution(task_id, request, link);
            }
            return;
        }
        if !matches!(
            notification.method.as_str(),
            "turn/started" | "turn/completed"
        ) || !is_root_codex_turn_event(notification.params)
        {
            return;
        }
        let result = self.persist_completed_codex_turn_from_notification(task_id, message);
        let Some(turn_id) = codex_notification_turn_id(message) else {
            return;
        };
        let thread_id = codex_notification_thread_id(message);
        let started = notification.method == "turn/started";
        let before = self
            .store
            .read_task(task_id, native_execution_state)
            .flatten();
        let opening_client_id = if started {
            self.active_local_executions
                .lock()
                .expect("active execution lock")
                .get(task_id)
                .and_then(|execution| execution.pending_generated_codex_input(request))
                .map(|(id, _)| id)
        } else {
            None
        };
        let owned_turn =
            before.as_ref().and_then(|state| state.turn_id.as_deref()) == Some(turn_id.as_str());
        log_executor_event(
            "runtime native turn boundary applying",
            &[
                ("local_task_id", task_id.to_owned()),
                ("method", notification.method.clone()),
                ("turn_id", turn_id.clone()),
                ("native_sequence", message.sequence().to_string()),
                (
                    "process_generation",
                    message.process_generation().to_string(),
                ),
                (
                    "previous_turn_id",
                    before
                        .as_ref()
                        .and_then(|state| state.latest_turn_id.clone())
                        .unwrap_or_default(),
                ),
                (
                    "previous_native_sequence",
                    before
                        .as_ref()
                        .map_or(0, |state| state.native_sequence)
                        .to_string(),
                ),
            ],
        );
        let mut changed = false;
        let mut goal_recovered = false;
        let settling_execution_id = (!started)
            .then(|| self.active_local_execution_id(task_id))
            .flatten();
        let apply = |link: &mut RuntimeTaskLink| {
            changed = false;
            goal_recovered = false;
            if thread_id.is_some() && thread_id != link.thread_id {
                return;
            }
            let previous = native_execution_state(link);
            if previous
                .as_ref()
                .is_some_and(|state| state.native_sequence >= message.sequence())
            {
                return;
            }
            if !started
                && previous.as_ref().is_some_and(|state| {
                    state.turn_id.as_ref().is_some_and(|id| id != &turn_id)
                        || (state.latest_turn_id.as_ref() == Some(&turn_id)
                            && (state.outcome.is_some()
                                || state.execution_outcome.is_some()
                                || state.phase == NativeExecutionPhase::Starting))
                })
            {
                return;
            }
            if started
                && previous.as_ref().is_some_and(|state| {
                    state.latest_turn_id.as_ref() == Some(&turn_id)
                        && (state.process_generation.is_some()
                            || state.phase != NativeExecutionPhase::Running
                            || state.outcome.is_some())
                })
            {
                return;
            }
            let turn = notification
                .params
                .get("turn")
                .unwrap_or(notification.params);
            let outcome = (!started).then(|| {
                match turn["status"].as_str() {
                    Some("failed") => "failed",
                    Some("interrupted" | "cancelled") => "cancelled",
                    _ => "succeeded",
                }
                .to_owned()
            });
            let continuing = !started
                && outcome.as_deref() == Some("succeeded")
                && link.goal_status.as_deref() == Some("active");
            let state = NativeExecutionState {
                revision: next_runtime_event_sequence().to_string(),
                epoch: native_execution_epoch().to_owned(),
                updated_at: now_ms(),
                native_sequence: message.sequence(),
                process_generation: Some(message.process_generation()),
                phase: if started {
                    NativeExecutionPhase::Running
                } else if continuing {
                    NativeExecutionPhase::Continuing
                } else {
                    NativeExecutionPhase::Idle
                },
                turn_id: started.then(|| turn_id.clone()),
                latest_turn_id: Some(turn_id.clone()),
                execution_outcome: if started || continuing {
                    None
                } else {
                    outcome.clone()
                },
                outcome,
                request_turn_id: previous
                    .as_ref()
                    .and_then(|state| state.request_turn_id.clone())
                    .or_else(|| Some(turn_id.clone())),
                continuation: previous
                    .as_ref()
                    .and_then(|state| state.request_turn_id.as_deref())
                    .is_some_and(|id| id != turn_id)
                    && link.goal_status.as_deref() == Some("active"),
                started_at: timestamp_ms_field(turn, "startedAt").or_else(|| {
                    (!started)
                        .then(|| previous.as_ref().and_then(|state| state.started_at))
                        .flatten()
                }),
                completed_at: (!started)
                    .then(|| timestamp_ms_field(turn, "completedAt"))
                    .flatten(),
                duration_ms: turn.get("durationMs").and_then(Value::as_i64),
                error: turn
                    .get("error")
                    .and_then(|error| string_field(error, "message")),
            };
            if started {
                clear_preparation_failure(link);
                // A refresh can see the native user item before turn/start returns.
                // Bind it in the same transaction that accepts the first native turn.
                if let Some(id) = opening_client_id
                    .as_deref()
                    .filter(|_| state.request_turn_id.as_deref() == Some(turn_id.as_str()))
                {
                    bind_runtime_handle_user_message_presentation_to_turn(
                        &mut link.runtime_handle,
                        id,
                        &turn_id,
                        link.thread_id.as_deref(),
                    );
                }
            }
            if started
                && link.goal_status.as_deref() == Some("active")
                && link.goal_execution_status.as_deref() == Some("needsAttention")
                && link
                    .thread_id
                    .as_deref()
                    .is_some_and(|thread_id| self.bind_active_goal_thread(task_id, thread_id))
            {
                link.goal_execution_status = Some("running".to_owned());
                goal_recovered = true;
            }
            project_native_turn(link, &state);
            if let (Some(thread), Some(outcome)) = (thread_id.as_deref(), state.outcome.as_deref())
            {
                super::stand_in_subagents::record_native_child_parent_outcome(
                    link,
                    thread,
                    &turn_id,
                    outcome == "succeeded",
                );
            }
            changed = true;
        };
        let updated = self.store.update_native_prompt(
            task_id,
            opening_client_id.as_deref(),
            apply,
            Clone::clone,
        );
        let Some(link) = updated.filter(|_| changed) else {
            return;
        };
        if !started
            && link.active_segment_id.is_none()
            && link.runtime_handle["portableInitialCodexTurn"].is_object()
        {
            log_executor_event(
                "codex portable terminal admission",
                &[
                    ("owned_turn", owned_turn.to_string()),
                    ("native_result_present", result.is_some().to_string()),
                ],
            );
        }
        if goal_recovered {
            self.persist_active_goal_thread(task_id);
        }
        // Capture the exact turn before publishing idle permits the next admission.
        let terminal_snapshot = (owned_turn && result.is_some()).then(|| {
            let delivery = link.thread_id.as_ref().and_then(|thread| {
                let mut routing = self
                    .thread_event_routing
                    .lock()
                    .expect("thread event routing lock");
                let route = routing.routes.get_mut(thread)?;
                if route.nested || route.local_task_id != task_id {
                    return None;
                }
                route
                    .chat_delivery
                    .take_if(|delivery| delivery.matches(&turn_id))
            });
            (link.clone(), delivery)
        });
        if let Some(execution_id) = settling_execution_id.filter(|_| {
            native_execution_state(&link).is_some_and(|state| {
                state.phase == NativeExecutionPhase::Idle
                    && state.execution_outcome.as_deref() == Some("succeeded")
            })
        }) {
            self.mark_active_local_execution_native_turn_settled(task_id, execution_id);
        }
        if owned_turn
            && settling_execution_id.is_some()
            && request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                == Some(&Value::Bool(true))
        {
            if let Some(completed) = result.as_ref().filter(|turn| {
                matches!(
                    turn.outcome,
                    ExecutionOutcome::Completed { .. }
                        | ExecutionOutcome::WaitingForUserInput { .. }
                ) && !turn.thread_id.trim().is_empty()
            }) {
                if !self.settle_codex_handoff(task_id, request, Some(&completed.thread_id)) {
                    // The terminal receipt reports the persistence failure. Release
                    // native capacity without publishing or syncing a successful reply.
                    if let Some(state) = native_execution_state(&link) {
                        self.release_settled_native_capacity(task_id, &state);
                    }
                    return;
                }
            }
        }
        self.publish_native_execution(task_id, request, link);
        if let (Some(result), Some((snapshot, delivery))) = (result, terminal_snapshot) {
            self.persist_portable_codex_completion(&snapshot, &turn_id, &result);
            let event_request = self.request_for_codex_event(task_id, request, Some(&turn_id));
            self.publish_native_turn_result(
                task_id,
                &event_request,
                &turn_id,
                snapshot,
                result,
                delivery,
            );
        }
    }

    fn publish_native_turn_result(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        turn_id: &str,
        snapshot: RuntimeTaskLink,
        result: crate::agents::CodexAppServerTurn,
        delivery: Option<crate::plugin_account_auth::broker::chat::Delivery>,
    ) {
        let mut data = json!({"turnId": turn_id, "itemId": result.response_item_id,
            "startedAt": result.started_at_ms, "completedAt": result.completed_at_ms,
            "durationMs": result.duration_ms});
        let event = match result.outcome {
            ExecutionOutcome::Completed { content } => {
                data["value"] = json!(content);
                data["valueOrigin"] = json!(result.response_value_origin.for_event(request));
                let handle = &snapshot.runtime_handle;
                if let Some(request_turn_id) = handle["lastRequestTurnId"].as_str().filter(|id| {
                    handle["lastTurnId"] == turn_id && handle["turnIdsBySubtask"][*id] == turn_id
                }) {
                    data["requestTurnId"] = json!(request_turn_id);
                }
                "response.completed"
            }
            ExecutionOutcome::Failed { message } => {
                let failure_info = error_info(result.error_type.as_deref(), Some(&message));
                data["type"] = failure_info["code"].clone();
                data["error"] = json!({"message": message, "code": failure_info["code"]});
                data["error_info"] = failure_info;
                "response.failed"
            }
            ExecutionOutcome::Cancelled { message } => {
                data["type"] = json!("cancelled");
                data["error"] = json!({"message": message});
                "response.incomplete"
            }
            _ => return,
        };
        if let Some(delivery) = delivery {
            delivery.finish(turn_id, event, &mut data);
        }
        data["task"] = self.local_task_json_with_permissions(snapshot);
        crate::runtime_work::events::broadcast_shell_response_event(
            &self.event_tx,
            &self.device_id,
            "codex",
            event,
            task_id,
            request,
            data,
        );
    }

    fn apply_native_recovery(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        message: &CodexNotification,
    ) {
        let turn_id = codex_notification_turn_id(message);
        let settled = message["method"] == "runtime/overloadRecoverySettled";
        let mut changed = false;
        let updated = self.store.update_task(task_id, |link| {
            let Some(mut state) = native_execution_state(link) else {
                return;
            };
            if state.native_sequence >= message.sequence()
                || state.latest_turn_id != turn_id
                || state.turn_id.is_some()
                || state.outcome.as_deref() != Some("failed")
                || state.process_generation != Some(message.process_generation())
                || (settled && state.phase != NativeExecutionPhase::Recovering)
            {
                return;
            }
            state.phase = if settled {
                NativeExecutionPhase::Idle
            } else {
                NativeExecutionPhase::Recovering
            };
            state.execution_outcome = settled.then(|| "cancelled".into());
            state.updated_at = now_ms();
            state.revision = next_runtime_event_sequence().to_string();
            state.native_sequence = message.sequence();
            project_native_execution(link, &state);
            changed = true;
        });
        if let Some(link) = updated.filter(|_| changed) {
            self.publish_native_execution(task_id, request, link);
            if settled {
                return;
            }
            let mut event_request = request.clone();
            if let Some(turn_id) = &turn_id {
                event_request.subtask_id = turn_id.clone();
            }
            self.emit_task_response(
                "response.recovered",
                task_id,
                &event_request,
                json!({"turnId": turn_id}),
            );
        }
    }

    pub(super) fn publish_native_execution(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
        link: RuntimeTaskLink,
    ) {
        let Some(state) = native_execution_state(&link) else {
            return;
        };
        if state.outcome.is_some()
            && crate::runtime_work::store::issue_publications::has_pending(
                &link,
                crate::runtime_work::store::issue_publications::PUBLIC_REPLIES,
            )
        {
            self.sync_public_issue_replies(task_id);
        }
        self.release_settled_native_capacity(task_id, &state);
        self.project_runtime_link_status_now(&link);
        if state.phase == NativeExecutionPhase::Idle {
            self.wake_message_sequence(task_id);
            self.report_settled_remote_role_result_ready(&link);
        }
        let turn_id = state.latest_turn_id.clone();
        let event_request = self.request_for_codex_event(task_id, request, turn_id.as_deref());
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.turn.updated",
            task_id,
            &event_request,
            json!({
                "status": if state.turn_id.is_some() { "started" } else { "settled" },
                "threadId": link.thread_id,
                "turnId": turn_id,
                "task": self.local_task_json_with_permissions(link),
            }),
        );
    }
}

#[cfg(test)]
mod publication_tests {
    use super::*;

    #[test]
    fn next_admission_cannot_change_the_snapshot_bound_to_a_completed_turn_result() {
        let directory = tempfile::tempdir().unwrap();
        let (events, mut receiver) = broadcast::channel(16);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "/bin/false", events);
        handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
        let mut link =
            RuntimeTaskLink::new_pending("task".into(), "/project".into(), "Task".into());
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
}
