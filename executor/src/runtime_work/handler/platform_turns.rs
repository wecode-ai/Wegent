// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::protocol::TaskStatus;
use wegent_execution_contracts::{
    ipc::{PlatformTurn, ShellTurn, TurnObserver},
    RunnerResult,
};

const CANCEL_NEXT: &str = "*";

pub(super) type Key = (String, String);

pub(super) struct Delivery {
    pub(super) job: Arc<dyn PlatformTurn>,
    shell: Arc<dyn ShellTurn>,
    pub(super) local_session: Option<String>,
    generation: AtomicU64,
    stop_requested: AtomicBool,
    done: tokio::sync::watch::Sender<bool>,
}

impl Delivery {
    pub(super) async fn deliver_queue_cancellation(
        &self,
        handler: &RuntimeWorkRpcHandler,
        key: &Key,
    ) -> Result<(), AppIpcError> {
        let outcome = crate::runner::ExecutionOutcome::Cancelled {
            message: "Task cancelled".into(),
        };
        let Some(event) = self.job.terminal(outcome).await else {
            return Ok(());
        };
        let saved = handler
            .persist_delivery_receipt(
                key,
                &event,
                Some((0, command_journal::CommandState::Cancelled)),
            )
            .await?;
        if !saved {
            return Ok(());
        }
        let result = handler
            .deliver_saved_terminal(key, self.job.as_ref(), event)
            .await;
        self.done.send_replace(true);
        result
    }
}

pub(super) type DeliveryBindings = BTreeMap<Key, Arc<Delivery>>;

fn submission(session: &str, subtask: &str, mut request: ExecutionRequest) -> SpawnTurnRequest {
    request
        .extra
        .insert("runtime_command_id".into(), json!(subtask));
    request.extra.insert(
        "runtime_command_input".into(),
        json!([
            subtask,
            request.task_id,
            request.subtask_id,
            request.prompt,
            request.workspace_source,
            request.project_workspace_path,
            request.resolved_shell_type()
        ]),
    );
    let runtime = request.resolved_shell_type().unwrap_or_default();
    let mut turn = SpawnTurnRequest::new(session.to_owned(), runtime, request);
    turn.platform_command = Some(subtask.to_owned());
    turn.task_kind = Some(RuntimeTaskKind::Agent);
    turn
}

impl RuntimeWorkRpcHandler {
    pub(super) fn active_platform_tasks(&self, scope: &str) -> Vec<String> {
        let active = self
            .active_local_executions
            .lock()
            .expect("execution registry poisoned");
        let mut tasks: Vec<_> = active
            .values()
            .filter_map(|entry| {
                let (session, delivery) = entry.platform_task.as_ref()?;
                let task = delivery.task_id();
                (delivery.authorized()
                    && *session == crate::runner::platform_session_key(scope, task))
                .then(|| task.to_owned())
            })
            .collect();
        tasks.sort_unstable();
        tasks
    }

    fn bound_local_session(
        &self,
        request: &ExecutionRequest,
        backend_origin: Option<&str>,
    ) -> Result<Option<String>, AppIpcError> {
        let Some(thread) = crate::agent_session::resumed_session_id(request) else {
            return Ok(None);
        };
        let owner = request
            .extra
            .get("user_id")
            .and_then(Value::as_i64)
            .filter(|owner| *owner > 0);
        let device = self.cloud_device_id()?;
        let mapped = owner.zip(backend_origin).and_then(|(owner, origin)| {
            let id = super::platform_continuation::continuation_id(
                origin,
                owner,
                &device,
                &request.task_id,
            );
            self.store
                .read_task(&id, RuntimeTaskLink::shell_execution_snapshot)
        });
        let Some(local) = mapped.or_else(|| self.local_task_by_thread_id(&thread)) else {
            return Ok(None);
        };
        let Some(provenance) = local.execution_backend.as_ref() else {
            // A historical session with no host-authenticated origin retains independent delivery.
            return Ok(None);
        };
        let Some(task_id) = provenance.task_id.as_deref() else {
            return Ok(None);
        };
        let local_origin = provenance.url.as_str();
        let same_backend = backend_origin.map(|url| url.trim_end_matches('/'))
            == Some(local_origin)
            && request
                .backend_url
                .as_ref()
                .is_none_or(|url| url.trim_end_matches('/') == local_origin);
        let same_shell = request
            .resolved_shell_type()
            .is_some_and(|shell| shell.eq_ignore_ascii_case(&local.runtime.replace('_', "")));
        if runtime_session_id_from_link(&local).as_deref() != Some(thread.as_str())
            || task_id != request.task_id
            || owner.is_none()
            || Some(provenance.owner) != owner
            || provenance.device != device
            || local.runtime_handle["executionRequest"]["user_id"].as_i64() != owner
            || request.device_id.as_deref() != Some(device.as_str())
            || !same_shell
            || !same_backend
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "The resumed session belongs to a different execution identity",
            ));
        }
        Ok(Some(local.local_task_id))
    }

    pub(super) async fn admit_platform_turn(
        &self,
        session: String,
        subtask: String,
        job: Arc<dyn PlatformTurn>,
        shell: Arc<dyn ShellTurn>,
    ) -> Result<RunnerResult, AppIpcError> {
        let turn = submission(&session, &subtask, job.request());
        let local_session = self.bound_local_session(&turn.request, job.backend_origin())?;
        let delivery = Arc::new(Delivery {
            job,
            shell,
            local_session,
            generation: AtomicU64::new(0),
            stop_requested: AtomicBool::new(false),
            done: tokio::sync::watch::channel(false).0,
        });
        let (_, status) = self
            .submit_turn(
                turn,
                super::turns::TurnAdmission::Normal,
                Some(((session, subtask), delivery)),
            )
            .await?;
        Ok(RunnerResult::accepted(status))
    }

    pub(super) async fn delivery_receipt_locked(
        &self,
        turn: &SpawnTurnRequest,
        key: &Key,
    ) -> Result<Option<TaskStatus>, AppIpcError> {
        let command = command_journal::RuntimeCommand::from_turn(
            turn,
            command_journal::CommandState::Queued,
        )?
        .expect("platform turn has command identity");
        let state = {
            let journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            command_journal::replayed_command(&journal, &command)?.map(|entry| entry.state.clone())
        };
        if let Some(state) = &state {
            use command_journal::CommandState::*;
            let status = match state {
                Queued
                    if !self
                        .turn_scheduler
                        .lock()
                        .expect("turn scheduler poisoned")
                        .platform_turns
                        .contains_key(key) =>
                {
                    None
                }
                Queued => Some(TaskStatus::Pending),
                Dispatching | Started | AwaitingUser => Some(TaskStatus::Running),
                Failed | RecoveryRequired => Some(TaskStatus::Failed),
                Settled => Some(TaskStatus::Completed),
                Cancelled => Some(TaskStatus::Cancelled),
            };
            if let Some(status) = status {
                return Ok(Some(status));
            }
        }
        let wildcard = command_journal::key(&key.0, CANCEL_NEXT);
        let pending_cancel = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .remove(&wildcard);
        if let Some(pending_cancel) = pending_cancel {
            let cancelled = command_journal::RuntimeCommand::from_turn(
                turn,
                command_journal::CommandState::Cancelled,
            )?
            .expect("platform turn has command identity");
            let key = cancelled.key();
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .insert(key.clone(), cancelled);
            if let Err(error) = self.write_commands_locked(&[&wildcard, &key]).await {
                let mut journal = self
                    .command_journal
                    .lock()
                    .expect("command journal poisoned");
                journal.remove(&key);
                journal.insert(wildcard, pending_cancel);
                return Err(error);
            }
            return Ok(Some(TaskStatus::Cancelled));
        }
        Ok(None)
    }

    fn platform_session_observer(
        &self,
        session: &str,
        generation: u64,
        request: &ExecutionRequest,
        opening_message: Option<Value>,
        transcript: Arc<Mutex<super::response_blocks::ResponseBlocks>>,
    ) -> TurnObserver {
        let handler = self.clone();
        let task = session.to_owned();
        let mut request = request.clone();
        let runtime = if request.resolved_agent_kind() == crate::protocol::AgentKind::CodeX {
            "codex"
        } else {
            "claude_code"
        };
        request.extra.insert("source".into(), json!({
            "source":"platform_projection", "task_id":request.task_id, "subtask_id":request.subtask_id,
            "execution_attempt_id":request.extra.get("execution_attempt_id")
        }));
        request.extra.remove("runtime_generated_user_message");
        if let Some(message) = &opening_message {
            request
                .extra
                .insert("client_user_message_id".into(), message["id"].clone());
            request.extra.insert("runtime_generated_user_message".into(), json!({
                "id": message["id"], "message": message["content"], "createdAt": message["createdAt"],
                "source": message["source"],
            }));
        }
        let opening_message = Mutex::new(opening_message);
        Arc::new(move |event| {
            if !handler.is_current_local_task_execution(&task, generation) {
                return;
            }
            // Keep failed writes pending through the terminal event. A storage
            // failure must not turn each streamed token into another write.
            if matches!(
                event.event_type.as_str(),
                "response.created" | "response.in_progress" | "error"
            ) || super::super::events::is_terminal_response_event(&event.event_type)
            {
                let mut pending = opening_message.lock().expect("platform input poisoned");
                if let Some(message) = pending.as_ref() {
                    let saved = if runtime == "codex" {
                        handler
                            .store
                            .append_codex_platform_input(&task, message.clone())
                    } else {
                        handler.store.record_shell_message(
                            &task,
                            &request.subtask_id,
                            Some(message.clone()),
                            None,
                            |_| {},
                        )
                    };
                    if saved.is_some() {
                        *pending = None;
                    }
                }
            }
            transcript
                .lock()
                .expect("turn transcript poisoned")
                .record(event);
            super::super::events::emit_shell_response_event(
                &handler.event_tx,
                &handler.device_id,
                runtime,
                &event.event_type,
                &task,
                &request,
                event.data.clone(),
            );
        })
    }

    pub(super) fn delivery_for_turn(&self, turn: &SpawnTurnRequest) -> Option<Arc<Delivery>> {
        let attempt = turn.platform_command.as_ref()?;
        self.turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .platform_turns
            .get(&(turn.local_task_id.clone(), attempt.clone()))
            .cloned()
    }

    pub(super) fn prepare_delivery_shell(
        &self,
        turn: SpawnTurnRequest,
        binding: Arc<Delivery>,
    ) -> PreparedShell<'_> {
        let reservation_owner = turn.reservation_owner();
        let handler = self.clone();
        let key = (
            turn.local_task_id,
            turn.platform_command
                .expect("authenticated platform attempt"),
        );
        let request = binding.job.request();
        let session = handler
            .bound_local_session(&request, binding.job.backend_origin())
            .and_then(|local| {
                if local == binding.local_session {
                    Ok(local)
                } else {
                    Err(AppIpcError::new(
                        "session_changed",
                        "The resumed session changed while the execution was queued",
                    ))
                }
            });
        let local_session = session.as_ref().ok().cloned().flatten();
        let control = local_session.clone().unwrap_or_else(|| key.0.clone());
        let session_key = control.clone();
        PreparedShell::new(
            session_key,
            key.0.clone(),
            Some(key.1.clone()),
            reservation_owner,
            Some(binding.job.clone()),
            move |generation, rx, guard| {
                binding.generation.store(generation, Ordering::SeqCst);
                if binding.stop_requested.load(Ordering::SeqCst) {
                    handler.request_execution_generation_stop(&control, generation);
                }
                let transcript =
                    Arc::new(Mutex::new(super::response_blocks::ResponseBlocks::default()));
                // Device delivery can precede the REST receipt. Match the
                // platform's user record and the assistant's execution turn.
                let display = request
                    .extra
                    .get("device_chat_user_message")
                    .and_then(Value::as_str);
                let mut user_message = local_session.as_deref().and_then(|local| {
                    let text = display
                        .map(str::to_owned)
                        .unwrap_or_else(|| prompt_text(&request.prompt));
                    let mut message =
                        cached_user_message(local, &request, &json!({"message":text}))?;
                    if display.is_some() {
                        // The event routes through the platform, but the echoed prompt
                        // came from a control continuation, not a human answer.
                        message["source"] = json!({"source":"wework_control"});
                        message["turnId"] = json!(request.subtask_id);
                        if let Some(id) = request
                            .extra
                            .get("user_subtask_id")
                            .and_then(Value::as_i64)
                            .filter(|id| *id > 0)
                        {
                            message["id"] = json!(format!("platform-user-{id}"));
                            message["subtaskId"] = json!(id.to_string());
                        }
                    }
                    Some(message)
                });
                let observer = local_session.as_deref().map(|local| {
                    handler.platform_session_observer(
                        local,
                        generation,
                        &request,
                        if display.is_some() {
                            user_message.take()
                        } else {
                            None
                        },
                        transcript.clone(),
                    )
                });
                binding.job.starting(observer);
                async move {
                    let completion = guard;
                    let job = &binding.job;
                    let launch = match &session {
                        Ok(_) => job.created().await,
                        Err(error) => Err(error.message.clone()),
                    };
                    let outcome = match launch {
                        Ok(()) => {
                            if let Some(local) = local_session.as_deref() {
                                if let Some(link) = handler.store.get_task_summary(local) {
                                    handler.publish_native_execution(local, &request, link);
                                }
                                if let Some(message) = user_message {
                                    handler.store.append_runtime_message(local, message);
                                }
                            }
                            crate::runner::run_bound_shell(
                                binding.shell.as_ref(),
                                rx,
                                "Task cancelled",
                            )
                            .await
                        }
                        Err(message) => crate::runner::ExecutionOutcome::Failed { message },
                    };
                    let terminal = job.terminal(outcome.clone()).await;
                    if handler.finish_local_task_execution(&control, generation)
                        && matches!(session, Ok(Some(_)))
                    {
                        if let Some(settlement) = TurnSettlement::from_outcome(Ok(&outcome)) {
                            let blocks = transcript
                                .lock()
                                .expect("turn transcript poisoned")
                                .blocks();
                            let waiting_for_user_input = matches!(
                                outcome,
                                crate::runner::ExecutionOutcome::WaitingForUserInput { .. }
                            );
                            let is_shell_history = handler
                                .store
                                .read_task(&control, |link| {
                                    matches!(link.runtime.as_str(), "claude_code" | "acp")
                                })
                                .unwrap_or(false);
                            let updated = if is_shell_history {
                                let timestamp = now_ms();
                                let message = settlement
                                    .assistant_message(&control, &request, blocks, timestamp);
                                handler
                                    .store
                                    .record_shell_settlement(
                                        &control,
                                        &request.subtask_id,
                                        message,
                                        |link| {
                                            let clear = super::execution_control::apply_terminal_execution_state(
                                                link,
                                                None,
                                                settlement.status,
                                            );
                                            if waiting_for_user_input {
                                                link.interaction_status =
                                                    Some(INTERACTION_AWAITING_USER_REPLY.into());
                                            }
                                            link.updated_at = timestamp;
                                            clear
                                        },
                                    )
                                    .and_then(|()| handler.store.get_task_summary(&control))
                            } else {
                                handler.store.append_completed_codex_messages(
                                    &control,
                                    |link| {
                                        let clear =
                                            super::execution_control::apply_terminal_execution_state(
                                                link,
                                                None,
                                                settlement.status,
                                            );
                                        if waiting_for_user_input {
                                            link.interaction_status =
                                                Some(INTERACTION_AWAITING_USER_REPLY.into());
                                        }
                                        let (appended, completed) = settlement
                                            .plan_assistant_message(link, &request, blocks);
                                        (clear, appended, completed)
                                    },
                                    |_, _| {},
                                    Clone::clone,
                                )
                            };
                            if let Some(link) = updated {
                                if link.runtime != "codex"
                                    && matches!(&outcome, crate::runner::ExecutionOutcome::Completed {content} if !content.trim().is_empty())
                                {
                                    handler.record_conversation_output(
                                        &request,
                                        &control,
                                        json!(request.subtask_id),
                                    );
                                }
                                if link.runtime == "codex" {
                                    handler.publish_native_execution(&control, &request, link);
                                } else {
                                    handler.project_runtime_link_status_now(&link);
                                }
                            }
                        }
                    }
                    let mut state = command_journal::CommandState::from_execution(&outcome);
                    if let Some(event) = terminal {
                        let saved = handler
                            .persist_delivery_receipt(
                                &key,
                                &event,
                                Some((generation, state.clone())),
                            )
                            .await;
                        if let Err(error) = saved {
                            state = command_journal::CommandState::RecoveryRequired;
                            log_executor_event(
                                "platform terminal persistence failed",
                                &[("code", error.code)],
                            );
                        }
                        completion.deliver_after_release(job.clone(), event);
                    }
                    completion.settle(state);
                }
            },
        )
    }

    /// Commit the exact Socket frame under the same encrypted queue transaction as the outcome.
    /// A lost acknowledgement replays this frame without re-running the Shell or the local observer.
    pub(super) async fn persist_delivery_receipt(
        &self,
        key: &Key,
        terminal: &crate::emitter::EventEnvelope,
        new_outcome: Option<(u64, command_journal::CommandState)>,
    ) -> Result<bool, AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        let id = command_journal::key(&key.0, &key.1);
        let previous = {
            let mut journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            let command = journal
                .get_mut(&id)
                .ok_or_else(|| AppIpcError::new("command_missing", "Missing terminal command"))?;
            let previous = command.clone();
            if let Some((generation, state)) = new_outcome {
                let queued_cancel = generation == 0
                    && state == command_journal::CommandState::Cancelled
                    && command.state == state;
                if queued_cancel && command.pending_terminal.is_some() {
                    return Ok(false);
                }
                if !queued_cancel && !command.finish(Some(generation), state) {
                    return Err(AppIpcError::new(
                        "command_changed",
                        "Terminal execution no longer owns command",
                    ));
                }
                command.pending_terminal = Some(command_journal::TerminalDelivery::Pending(
                    Box::new(terminal.clone()),
                ));
            } else if matches!(command.pending_terminal.as_ref(), Some(command_journal::TerminalDelivery::Pending(event)) if event.as_ref() == terminal)
            {
                command.pending_terminal = Some(command_journal::TerminalDelivery::Acknowledged);
            } else {
                return Ok(false);
            }
            previous
        };
        if let Err(error) = self.write_commands_locked(&[&id]).await {
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .insert(id, previous);
            return Err(error);
        }
        Ok(true)
    }

    pub(super) async fn deliver_saved_terminal(
        &self,
        key: &Key,
        job: &dyn PlatformTurn,
        event: crate::emitter::EventEnvelope,
    ) -> Result<(), AppIpcError> {
        job.deliver_terminal(event.clone())
            .await
            .map_err(|error| AppIpcError::new("delivery_unconfirmed", error))?;
        self.persist_delivery_receipt(key, &event, None)
            .await
            .map(|_| ())
    }

    pub(super) fn close_delivery(&self, session: &str, command: &str, generation: u64) {
        let key = (session.to_owned(), command.to_owned());
        let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
        if scheduler
            .platform_turns
            .get(&key)
            .is_some_and(|delivery| delivery.generation.load(Ordering::Acquire) == generation)
        {
            let delivery = scheduler
                .remove_platform_turn(&key)
                .expect("registered delivery");
            delivery.done.send_replace(true);
        }
    }

    pub(super) async fn stop_platform_turn_locked(
        &self,
        session: String,
        subtask: Option<String>,
        remember: bool,
        suspended: wegent_execution_contracts::ipc::CancelSuspendedTurn,
        operation: tokio::sync::MutexGuard<'_, ()>,
    ) -> bool {
        let (binding, has_queued) = {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            let has_queued = scheduler.has_queued_platform_task(&session);
            let binding = match subtask.as_ref() {
                Some(id) => scheduler
                    .platform_turns
                    .get_key_value(&(session.clone(), id.clone())),
                None => {
                    let bindings = || {
                        scheduler
                            .platform_turns
                            .range((session.clone(), String::new())..)
                            .take_while(|((task, _), _)| task == &session)
                    };
                    let active = bindings().find(|((task, _), binding)| {
                        task == &session
                            && self.is_current_local_task_execution(
                                binding.local_session.as_deref().unwrap_or(task),
                                binding.generation.load(Ordering::Acquire),
                            )
                    });
                    active
                        .or_else(|| {
                            if !has_queued {
                                return None;
                            }
                            scheduler.queued_turns.iter().find_map(|turn| {
                                (turn.local_task_id == session)
                                    .then(|| {
                                        scheduler.platform_turns.get_key_value(&(
                                            session.clone(),
                                            turn.platform_command.clone()?,
                                        ))
                                    })
                                    .flatten()
                            })
                        })
                        .or_else(|| {
                            bindings().find(|((task, _), binding)| {
                                task == &session && binding.generation.load(Ordering::Acquire) == 0
                            })
                        })
                }
            }
            .map(|(key, binding)| (key.clone(), binding.clone()));
            (binding, has_queued)
        };
        let Some((key, binding)) = binding else {
            if let Some((attempt, deliver)) = suspended() {
                let key = command_journal::key(&session, &attempt);
                let cancelled = self
                    .command_journal
                    .lock()
                    .expect("command journal poisoned")
                    .get_mut(&key)
                    .is_some_and(|command| {
                        if command.state != command_journal::CommandState::AwaitingUser {
                            return false;
                        }
                        command.state = command_journal::CommandState::Cancelled;
                        true
                    });
                if cancelled {
                    if let Err(error) = self.write_commands_locked(&[&key]).await {
                        self.retry_queue_record(&session, turns::QueueRecord::Command(key));
                        log_executor_event(
                            "suspended cancellation persistence failed",
                            &[("code", error.code)],
                        );
                    }
                }
                // The engine already consumed the interaction; this future owns its terminal event.
                drop(operation);
                return deliver.await;
            }
            if !remember {
                if !has_queued {
                    return true;
                }
                return matches!(
                    self.remove_queued_command_locked(&session, None, false)
                        .await,
                    Ok(None)
                );
            }
            let id = subtask.as_deref().unwrap_or(CANCEL_NEXT);
            let key = command_journal::key(&session, id);
            let marker = submission(
                &session,
                id,
                ExecutionRequest {
                    subtask_id: id.to_owned(),
                    ..Default::default()
                },
            );
            // A restored queued command still carries its original owner and fingerprint.
            // Cancelling the queue entry retires it through the common journal transaction.
            match self
                .remove_queued_command_locked(&session, Some(id), false)
                .await
            {
                Ok(Some(_)) => return true,
                Err(_) => return false,
                Ok(None) => {}
            }
            let Ok(Some(cancelled)) = command_journal::RuntimeCommand::from_turn(
                &marker,
                command_journal::CommandState::Cancelled,
            ) else {
                return false;
            };
            {
                let mut journal = self
                    .command_journal
                    .lock()
                    .expect("command journal poisoned");
                if journal.contains_key(&key) {
                    return false;
                }
                journal.insert(key.clone(), cancelled);
            }
            if self.write_commands_locked(&[&key]).await.is_err() {
                self.command_journal
                    .lock()
                    .expect("command journal poisoned")
                    .remove(&key);
                return false;
            }
            return true;
        };
        if !binding.job.authorized() {
            return false;
        }
        let removed = if has_queued {
            match self
                .remove_queued_command_locked(&key.0, Some(&key.1), false)
                .await
            {
                Ok(removed) => removed,
                Err(_) => return false,
            }
        } else {
            None
        };
        if removed.is_none() {
            let mut done = binding.done.subscribe();
            binding.stop_requested.store(true, Ordering::SeqCst);
            let generation = binding.generation.load(Ordering::SeqCst);
            self.request_execution_generation_stop(
                binding.local_session.as_deref().unwrap_or(&key.0),
                generation,
            );
            drop(operation);
            return done.wait_for(|done| *done).await.is_ok();
        }
        drop(operation);
        binding.deliver_queue_cancellation(self, &key).await.is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::ExecutionOutcome;
    use crate::runtime_work::handler::turns::TurnAdmission;
    use wegent_execution_contracts::ipc::BoxFuture;

    #[derive(Default)]
    struct CountedTurn {
        starts: AtomicU64,
        queued_cancellations: AtomicU64,
        failure: Option<String>,
        creation_failure: Option<String>,
        failed_ack: AtomicBool,
        awaiting_ack: tokio::sync::Notify,
        lose_ack: tokio::sync::Notify,
        delivered: Mutex<Vec<crate::emitter::EventEnvelope>>,
        started: tokio::sync::Notify,
        finish: tokio::sync::Notify,
        request: ExecutionRequest,
        observer: std::sync::OnceLock<TurnObserver>,
    }

    impl PlatformTurn for CountedTurn {
        fn request(&self) -> ExecutionRequest {
            self.request.clone()
        }
        fn task_id(&self) -> &str {
            &self.request.task_id
        }
        fn authorized(&self) -> bool {
            true
        }
        fn backend_origin(&self) -> Option<&str> {
            self.request.backend_url.as_deref()
        }
        fn starting(&self, observer: Option<TurnObserver>) {
            if let Some(observer) = observer {
                assert!(self.observer.set(observer).is_ok());
            }
            self.starts.fetch_add(1, Ordering::Relaxed);
        }

        fn created(&self) -> BoxFuture<'_, Result<(), String>> {
            if let Some(observer) = self.observer.get() {
                let builder = crate::emitter::ResponsesEventBuilder::new(
                    "11",
                    &self.request.subtask_id,
                    "test",
                );
                observer(&builder.response_created(self.request.resolved_shell_type().as_deref()));
            }
            Box::pin(async {
                if let Some(error) = &self.creation_failure {
                    self.finish.notified().await;
                    return Err(error.clone());
                }
                Ok(())
            })
        }
        fn terminal(
            &self,
            outcome: ExecutionOutcome,
        ) -> BoxFuture<'_, Option<crate::emitter::EventEnvelope>> {
            Box::pin(async move {
                let builder = crate::emitter::ResponsesEventBuilder::new(
                    "11",
                    &self.request.subtask_id,
                    "test",
                );
                let event = crate::runner::result_event(&builder, outcome).unwrap();
                if let Some(observer) = self.observer.get() {
                    observer(&event);
                } else {
                    self.queued_cancellations.fetch_add(1, Ordering::Relaxed);
                }
                Some(event)
            })
        }

        fn deliver_terminal(
            &self,
            event: crate::emitter::EventEnvelope,
        ) -> BoxFuture<'_, Result<(), String>> {
            self.delivered.lock().unwrap().push(event);
            Box::pin(async {
                if self.failed_ack.swap(false, Ordering::Relaxed) {
                    self.awaiting_ack.notify_one();
                    self.lose_ack.notified().await;
                    Err("ack lost".into())
                } else {
                    Ok(())
                }
            })
        }
    }

    impl ShellTurn for CountedTurn {
        fn interrupt(&self) {}
        fn start(&self) -> BoxFuture<'_, ExecutionOutcome> {
            Box::pin(async {
                self.started.notify_one();
                self.finish.notified().await;
                if let Some(message) = &self.failure {
                    return ExecutionOutcome::Failed {
                        message: message.clone(),
                    };
                }
                ExecutionOutcome::Completed {
                    content: "ok".into(),
                }
            })
        }
    }

    #[test]
    fn local_capacity_queues_platform_work_and_restored_attempts_attach_once() {
        crate::test_env::run_with_executor_home(verify_platform_queue_recovery("codex", "Codex"));
    }

    #[test]
    fn claude_platform_summary_survives_refresh_and_cold_reload() {
        crate::test_env::run_with_executor_home(async {
            // The failure injection needs SQLite from the first open through cold reload.
            let _schema = crate::test_env::ScalarEnv::set("WEWORK_DESKTOP_DATA_SCHEMA", "3");
            verify_platform_queue_recovery("claude_code", "ClaudeCode").await;
        });
    }

    async fn verify_platform_queue_recovery(runtime: &str, shell: &str) {
        let server = if runtime == "codex" {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let app = axum::Router::new().route("/api/tasks/11/wework-continuation", axum::routing::get(|| async {
                axum::Json(json!({"task_id":11,"team_id":6,"user_id":7,"device_id":"device",
                    "thread_id":"shared-thread","shell_type":"Codex","title":"Task","messages":[
                        {"id":"platform-user-71","role":"user","content":"Earlier","turnId":"72","subtaskId":"71"},
                        {"id":"platform-assistant-72","role":"assistant","content":"Original reply","subtaskId":"72"},
                        {"id":"platform-user-101","role":"user","content":"Summary","turnId":"1","subtaskId":"101"},
                        {"id":"platform-assistant-1","role":"assistant","content":"Stale reply","subtaskId":"1"}
                    ]}))
            }));
            Some((
                origin,
                tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
            ))
        } else {
            None
        };
        let backend = server.as_ref().map_or_else(
            || "https://backend-a.example".to_owned(),
            |(url, _)| url.clone(),
        );
        let task_id =
            super::super::platform_continuation::continuation_id(&backend, 7, "device", "11");
        let local_id = if runtime == "codex" {
            task_id.as_str()
        } else {
            "local"
        };
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: local_id.to_owned(),
            runtime: runtime.into(),
            thread_id: Some("shared-thread".into()),
            runtime_handle: json!({"executionRequest":{"user_id":7},"origin":{"backendUrl":backend},"executionBackend":{"backendUrl":backend,"userId":7,"deviceId":"device"}}),
            ..Default::default()
        });
        {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            scheduler.settings = RuntimeSettings::uniform(2);
            let mut local =
                SpawnTurnRequest::new(local_id.to_owned(), runtime.into(), Default::default());
            local.task_kind = Some(RuntimeTaskKind::Agent);
            assert!(scheduler.enqueue(local).is_some());
        }
        let session = if runtime == "codex" {
            json!({"agent":shell,"threadId":"shared-thread"})
        } else {
            json!({"agent":shell,"sessionId":"shared-thread"})
        };
        let dispatch = wegent_protocol::dispatch::ExecutionRequest {
            task_id: 11,
            subtask_id: 1,
            user_id: 7,
            backend_url: backend.clone(),
            bot: json!([{"shell_type":shell}]),
            // The backend request compiler fills both fields before device dispatch.
            kb_tool_access_mode: Some(wegent_protocol::FULL_KB_TOOL_ACCESS_MODE.into()),
            skip_git_clone: Some(false),
            prompt: json!("Summary with private model context"),
            device_chat_user_message: Some("Summary".into()),
            user_subtask_id: Some(101),
            inherited_sessions: vec![session],
            ..Default::default()
        };
        let request: ExecutionRequest = serde_json::from_value(
            wegent_protocol::dispatch::device_execution_payload(&dispatch, "device"),
        )
        .unwrap();
        assert_eq!(
            handler
                .bound_local_session(&request, Some(&backend))
                .unwrap(),
            None
        );
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: backend.clone(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        handler.store.update_task(local_id, |link| {
            link.execution_backend = Some(super::super::super::response::ExecutionBackend {
                url: backend.clone(),
                owner: 7,
                device: "device".into(),
                task_id: None,
            });
        });
        assert_eq!(
            handler
                .bound_local_session(&request, Some(&backend))
                .unwrap(),
            None
        );
        handler.store.update_task(local_id, |link| {
            link.execution_backend.as_mut().unwrap().task_id = Some("11".into());
        });
        assert_eq!(
            handler
                .bound_local_session(&request, Some("https://backend-b.example"))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let mut wrong_task = request.clone();
        wrong_task.task_id = "12".into();
        assert_eq!(
            handler
                .bound_local_session(&wrong_task, Some(&backend))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let mut foreign = request.clone();
        foreign.extra.insert("user_id".into(), json!(8));
        assert_eq!(
            handler
                .bound_local_session(&foreign, Some(&backend))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let cancelled = Arc::new(CountedTurn {
            request: ExecutionRequest {
                subtask_id: "2".into(),
                ..request.clone()
            },
            ..Default::default()
        });
        handler
            .admit_platform_turn(
                "session".into(),
                "2".into(),
                cancelled.clone(),
                cancelled.clone(),
            )
            .await
            .unwrap();
        use wegent_execution_contracts::ipc::{PlatformStopResult, RuntimeWorkHandler};
        assert!(matches!(
            handler
                .cancel_platform_turn("session".into(), None, false, true, Box::new(|| None))
                .await,
            PlatformStopResult::Queued
        ));
        assert!(matches!(
            handler
                .cancel_platform_turn("unrelated".into(), None, false, true, Box::new(|| None))
                .await,
            PlatformStopResult::Closed
        ));
        assert_eq!(cancelled.queued_cancellations.load(Ordering::Relaxed), 0);
        assert!(handler.remove_queued_turn(local_id).await.unwrap());
        assert_eq!(cancelled.starts.load(Ordering::Relaxed), 0);
        assert_eq!(cancelled.queued_cancellations.load(Ordering::Relaxed), 1);
        let job = Arc::new(CountedTurn {
            failed_ack: AtomicBool::new(true),
            request,
            ..Default::default()
        });
        let result = handler
            .admit_platform_turn("session".into(), "1".into(), job.clone(), job.clone())
            .await
            .unwrap();
        assert_eq!(result.status, TaskStatus::Pending);
        assert_eq!(job.starts.load(Ordering::Relaxed), 0);
        drop(handler);
        let (events, mut subscriber) = broadcast::channel(32);
        let mut restored = RuntimeWorkRpcHandler::new("device", "unused");
        restored.event_tx = Some(events);
        restored.resume_persisted_turns().await;
        assert_eq!(job.starts.load(Ordering::Relaxed), 0);
        let result = restored
            .admit_platform_turn("session".into(), "1".into(), job.clone(), job.clone())
            .await
            .unwrap();
        assert_eq!(result.status, TaskStatus::Running);
        job.started.notified().await;
        let mut starts = Vec::new();
        while let Ok(event) = subscriber.try_recv() {
            if event["event"] == "response.created" {
                starts.push(event["payload"].clone());
            }
        }
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0]["clientUserMessageId"], "platform-user-101");
        let opening = &starts[0]["runtimeGeneratedUserMessage"];
        assert_eq!(opening["message"], "Summary");
        assert_eq!(opening["source"]["source"], "wework_control");
        let link = restored.local_task_link(local_id).unwrap();
        let saved = &link.runtime_handle["messages"][0];
        assert_eq!(opening["id"], saved["id"]);
        assert_eq!(saved["subtaskId"], "101");
        assert_eq!(saved["turnId"], "1");
        assert_eq!(opening["message"], saved["content"]);
        let running = restored
            .read_thread_transcript(json!({"taskId":local_id,"refresh":true}), None)
            .await
            .unwrap();
        assert_eq!(
            running["turns"][0]["items"][0]["id"], opening["id"],
            "{running}"
        );
        assert_eq!(running["turns"][0]["items"][0]["message"]["status"], "done");
        assert_eq!(running["turns"][0]["status"], "running");
        assert_eq!(running["turns"][0]["runtimeStatus"], "running");
        assert_eq!(
            restored
                .admit_platform_turn("session".into(), "1".into(), job.clone(), job.clone())
                .await
                .unwrap()
                .status,
            TaskStatus::Running
        );
        let local = SpawnTurnRequest::new(local_id.to_owned(), runtime.into(), Default::default());
        assert!(restored
            .turn_scheduler
            .lock()
            .unwrap()
            .session_reserved(&local));
        let binding = restored
            .turn_scheduler
            .lock()
            .unwrap()
            .platform_turns
            .get(&("session".into(), "1".into()))
            .cloned()
            .expect("delivery remains attached until the Shell exits");
        let mut finished = binding.done.subscribe();
        job.finish.notify_one();
        tokio::time::timeout(Duration::from_secs(3), job.awaiting_ack.notified())
            .await
            .expect("terminal handed to Socket");
        assert!(
            !restored
                .turn_scheduler
                .lock()
                .unwrap()
                .session_reserved(&local),
            "Socket acknowledgements cannot hold Shell capacity"
        );
        job.lose_ack.notify_one();
        tokio::time::timeout(Duration::from_secs(3), finished.wait_for(|done| *done))
            .await
            .expect("Shell settlement releases the reservation")
            .unwrap();
        assert!(!restored
            .turn_scheduler
            .lock()
            .unwrap()
            .session_reserved(&local));
        let mut terminal = Vec::new();
        while let Ok(event) = subscriber.try_recv() {
            if event["event"] == "response.completed" {
                terminal.push(event["payload"].clone());
            }
        }
        assert_eq!(terminal.len(), 1);
        assert_eq!(terminal[0]["taskId"], local_id);
        assert_eq!(terminal[0]["source"]["task_id"], "11");
        assert_eq!(terminal[0]["source"]["subtask_id"], "1");
        assert_eq!(
            terminal[0]["data"]["response"]["output"][0]["content"][0]["text"],
            "ok"
        );
        // A pane refresh reads the attached session. A fresh Codex process instead
        // obtains the platform history from open_platform_task.
        let reopened = restored
            .read_thread_transcript(json!({"taskId":local_id,"refresh":true}), None)
            .await
            .unwrap();
        let turns = reopened["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1, "{reopened}");
        assert_eq!(turns[0]["status"], "done");
        assert_eq!(turns[0]["runtimeStatus"], "done");
        let items = turns[0]["items"].as_array().unwrap();
        assert_eq!(items[0]["type"], "user_message", "{items:?}");
        assert_eq!(items[0]["id"], opening["id"]);
        assert_eq!(items[0]["message"]["content"], "Summary");
        assert_eq!(items[0]["message"]["source"], opening["source"]);
        assert_eq!(
            items
                .iter()
                .filter(|item| item["type"] == "user_message")
                .count(),
            1
        );
        assert_eq!(items.last().unwrap()["content"], "ok");
        for (id, user_id, error, fail_on_create) in [
            ("3", 157, "Model unavailable", false),
            ("4", 203, "Socket unavailable", true),
        ] {
            let mut request = job.request.clone();
            request.subtask_id = id.into();
            request
                .extra
                .insert("user_subtask_id".into(), json!(user_id));
            let failed = Arc::new(CountedTurn {
                failure: (!fail_on_create).then(|| error.into()),
                creation_failure: fail_on_create.then(|| error.into()),
                request,
                ..Default::default()
            });
            let reject_opening = runtime == "claude_code" && !fail_on_create;
            if reject_opening {
                assert!(!restored.store.uses_legacy_storage());
                rusqlite::Connection::open(restored.task_store_path.as_path())
                    .unwrap()
                    .execute_batch(
                        "CREATE TRIGGER reject_opening BEFORE INSERT ON runtime_work_messages
                        WHEN NEW.task_id = 'local' AND NEW.turn_id = '3'
                        BEGIN SELECT RAISE(ABORT, 'temporary opening write failure'); END;",
                    )
                    .unwrap();
            }
            let admission = restored
                .admit_platform_turn("session".into(), id.into(), failed.clone(), failed.clone())
                .await
                .unwrap();
            assert_eq!(admission.status, TaskStatus::Running);
            let mut settled = restored.turn_scheduler.lock().unwrap().platform_turns
                [&("session".into(), id.into())]
                .done
                .subscribe();
            if reject_opening {
                tokio::time::timeout(Duration::from_secs(3), failed.started.notified())
                    .await
                    .expect("second platform turn starts before reading the older page");
                let db = rusqlite::Connection::open(restored.task_store_path.as_path()).unwrap();
                let written: i64 = db.query_row(
                    "SELECT count(*) FROM runtime_work_messages WHERE task_id='local' AND turn_id=?1",
                    [id], |row| row.get(0),
                ).unwrap();
                assert_eq!(written, 0);
                db.execute_batch("DROP TRIGGER reject_opening").unwrap();
                let earlier = restored
                    .read_thread_transcript(
                        json!({"taskId":local_id,"limit":1,"beforeCursor":"offset:1"}),
                        None,
                    )
                    .await
                    .unwrap();
                assert_eq!(earlier["running"], true, "{earlier}");
                assert_eq!(earlier["hasMoreAfter"], true);
                assert_eq!(earlier["turns"][0]["items"][0]["id"], opening["id"]);
                assert_eq!(earlier["turns"][0]["status"], "done");
                assert_eq!(earlier["turns"][0]["runtimeStatus"], "done");
            }
            failed.finish.notify_one();
            tokio::time::timeout(Duration::from_secs(3), settled.wait_for(|done| *done))
                .await
                .expect("failed platform turn settles")
                .unwrap();
            let history = restored
                .read_thread_transcript(json!({"taskId":local_id,"refresh":true}), None)
                .await
                .unwrap();
            assert_eq!(history["turns"][0]["runtimeStatus"], "done");
            let turn = history["turns"].as_array().unwrap().last().unwrap();
            assert_eq!(turn["id"], id);
            let items = turn["items"].as_array().unwrap();
            assert_eq!(
                items
                    .iter()
                    .filter(|item| item["type"] == "user_message")
                    .count(),
                1
            );
            assert_eq!(items[0]["message"]["content"], "Summary");
            assert_eq!(turn["runtimeStatus"], "failed");
            assert_eq!(turn["error"], error);
        }
        if let Some((url, server)) = server {
            *restored.backend_connection.lock().unwrap() = Some(ConnectionConfig {
                backend_url: url.clone(),
                auth_token: "wg-test".into(),
                authenticated_user_id: Some(7),
                ..Default::default()
            });
            for _ in 0..2 {
                let reopened = restored
                    .open_platform_task(
                        json!({"platformTaskId":11,"expectedApiBaseUrl":url,"expectedUserId":7}),
                    )
                    .await
                    .unwrap();
                assert_eq!(reopened["taskId"], local_id);
                let transcript = restored
                    .read_thread_transcript(json!({"taskId":local_id,"refresh":true}), None)
                    .await
                    .unwrap();
                let turns = transcript["turns"].as_array().unwrap();
                assert_eq!(turns.len(), 4, "{transcript}");
                assert_eq!(turns[0]["items"][0]["message"]["content"], "Earlier");
                assert_eq!(turns[1]["items"][0]["id"], opening["id"]);
                assert_eq!(turns[1]["items"][0]["message"]["source"], opening["source"]);
                assert_eq!(
                    turns[1]["items"].as_array().unwrap().last().unwrap()["content"],
                    "ok"
                );
                assert_eq!(turns[3]["runtimeStatus"], "failed");
            }
            server.abort();
        }
        let replay = RuntimeWorkRpcHandler::new("device", "unused");
        let reloaded = replay.local_task_link(local_id).unwrap();
        let saved = cached_messages(&reloaded);
        if runtime == "codex" {
            assert!(
                saved.is_empty(),
                "Codex history is supplied by the platform"
            );
        } else {
            let users: Vec<_> = saved
                .iter()
                .filter(|row| row["role"] == "user")
                .map(|row| (&row["id"], &row["content"]))
                .collect();
            assert_eq!(
                json!(users),
                json!([
                    ["platform-user-101", "Summary"],
                    ["platform-user-157", "Summary"],
                    ["platform-user-203", "Summary"]
                ])
            );
        }
        let result = replay
            .admit_platform_turn("session".into(), "1".into(), job.clone(), job.clone())
            .await
            .unwrap();
        let receipts = job.delivered.lock().unwrap().clone();
        assert_eq!(receipts.len(), 2);
        assert_eq!(receipts[0], receipts[1]);
        assert_eq!(result.status, TaskStatus::Completed);
        assert_eq!(job.starts.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn archive_blocks_already_dequeued_platform_turn_bound_to_local_session() {
        crate::test_env::run_with_executor_home(async {
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            let mut link = RuntimeTaskLink::new_pending(
                "local-session".into(),
                "/tmp/project".into(),
                "Local session".into(),
            );
            link.runtime = "claude_code".into();
            handler.upsert_local_task(link);

            let request: ExecutionRequest = serde_json::from_value(json!({
                "task_id": "21",
                "subtask_id": "1",
                "device_id": "device",
                "user_id": 7,
                "bot": [{"shell_type": "ClaudeCode"}]
            }))
            .unwrap();
            let job = Arc::new(CountedTurn {
                request: request.clone(),
                ..Default::default()
            });
            let key = ("platform-task".to_owned(), "cmd-1".to_owned());
            let mut turn = submission(&key.0, &key.1, request);
            turn.platform_command = Some(key.1.clone());
            let binding = Arc::new(Delivery {
                job: job.clone(),
                shell: job.clone(),
                generation: AtomicU64::new(0),
                stop_requested: AtomicBool::new(false),
                done: tokio::sync::watch::channel(false).0,
                local_session: Some("local-session".to_owned()),
            });
            let dequeued = {
                let mut scheduler = handler.turn_scheduler.lock().unwrap();
                scheduler.insert_platform_turn(key.clone(), binding);
                scheduler.enqueue_forced(turn)
            };

            let archived = handler
                .archive_task(json!({
                    "taskId": "local-session",
                    "workspacePath": "/tmp/project"
                }))
                .await
                .unwrap();
            assert_eq!(archived["accepted"], true);
            assert!(handler
                .prepare_authorized_launch(dequeued.clone(), None, None, None)
                .is_none());
            assert_eq!(job.starts.load(Ordering::Relaxed), 0);

            let unarchived = handler
                .unarchive_task(json!({
                    "taskId": "local-session",
                    "workspacePath": "/tmp/project"
                }))
                .await
                .unwrap();
            assert_eq!(unarchived["accepted"], true);
            assert!(handler
                .prepare_authorized_launch(dequeued, None, None, None)
                .is_none());
            assert_eq!(job.starts.load(Ordering::Relaxed), 0);
        });
    }

    #[test]
    fn remove_all_queued_turns_delivers_all_platform_cancellations_after_first_failure() {
        crate::test_env::run_with_executor_home(async {
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            let request1: ExecutionRequest = serde_json::from_value(json!({
                "task_id": "31",
                "subtask_id": "1",
                "device_id": "device",
                "user_id": 7,
                "bot": [{"shell_type": "ClaudeCode"}]
            }))
            .unwrap();
            let request2: ExecutionRequest = serde_json::from_value(json!({
                "task_id": "32",
                "subtask_id": "2",
                "device_id": "device",
                "user_id": 7,
                "bot": [{"shell_type": "ClaudeCode"}]
            }))
            .unwrap();
            let failing_job = Arc::new(CountedTurn {
                request: request1.clone(),
                failed_ack: AtomicBool::new(true),
                ..Default::default()
            });
            failing_job.lose_ack.notify_one();
            let succeeding_job = Arc::new(CountedTurn {
                request: request2.clone(),
                ..Default::default()
            });

            let key1 = ("platform-1".to_owned(), "cmd-1".to_owned());
            let key2 = ("platform-2".to_owned(), "cmd-2".to_owned());
            let mut turn1 = submission(&key1.0, &key1.1, request1);
            turn1.platform_command = Some(key1.1.clone());
            let mut turn2 = submission(&key2.0, &key2.1, request2);
            turn2.platform_command = Some(key2.1.clone());
            {
                let mut journal = handler.command_journal.lock().unwrap();
                for turn in [&turn1, &turn2] {
                    let cmd = command_journal::RuntimeCommand::from_turn(
                        turn,
                        command_journal::CommandState::Queued,
                    )
                    .unwrap()
                    .unwrap();
                    journal.insert(cmd.key(), cmd);
                }
            }
            {
                let mut scheduler = handler.turn_scheduler.lock().unwrap();
                scheduler.insert_platform_turn(
                    key1.clone(),
                    Arc::new(Delivery {
                        job: failing_job.clone(),
                        shell: failing_job.clone(),
                        generation: AtomicU64::new(0),
                        stop_requested: AtomicBool::new(false),
                        done: tokio::sync::watch::channel(false).0,
                        local_session: Some("local-session".to_owned()),
                    }),
                );
                scheduler.insert_platform_turn(
                    key2.clone(),
                    Arc::new(Delivery {
                        job: succeeding_job.clone(),
                        shell: succeeding_job.clone(),
                        generation: AtomicU64::new(0),
                        stop_requested: AtomicBool::new(false),
                        done: tokio::sync::watch::channel(false).0,
                        local_session: Some("local-session".to_owned()),
                    }),
                );
                scheduler.enqueue_queued(turn1);
                scheduler.enqueue_queued(turn2);
            }

            let result = handler.remove_all_queued_turns("local-session").await;
            assert!(
                result.is_err(),
                "first cancellation delivery error must still be surfaced"
            );
            assert_eq!(failing_job.queued_cancellations.load(Ordering::Relaxed), 1);
            assert_eq!(
                succeeding_job.queued_cancellations.load(Ordering::Relaxed),
                1,
                "later queued platform cancellations must still be delivered after an earlier error"
            );
            assert_eq!(succeeding_job.delivered.lock().unwrap().len(), 1);
        });
    }

    #[test]
    fn reserve_authorized_turn_rejects_platform_enqueue_while_local_session_is_archiving_or_archived(
    ) {
        crate::test_env::run_with_executor_home(async {
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            let mut link = RuntimeTaskLink::new_pending(
                "local-session".into(),
                "/tmp/project".into(),
                "Local session".into(),
            );
            link.runtime = "claude_code".into();
            handler.upsert_local_task(link);

            let request: ExecutionRequest = serde_json::from_value(json!({
                "task_id": "41",
                "subtask_id": "1",
                "device_id": "device",
                "user_id": 7,
                "bot": [{"shell_type": "ClaudeCode"}]
            }))
            .unwrap();
            let job = Arc::new(CountedTurn {
                request: request.clone(),
                ..Default::default()
            });
            let key = ("platform-task".to_owned(), "cmd-41".to_owned());
            let mut turn = submission(&key.0, &key.1, request);
            turn.platform_command = Some(key.1.clone());
            let binding = Arc::new(Delivery {
                job: job.clone(),
                shell: job.clone(),
                generation: AtomicU64::new(0),
                stop_requested: AtomicBool::new(false),
                done: tokio::sync::watch::channel(false).0,
                local_session: Some("local-session".to_owned()),
            });

            // 1. While archiving fence is active, concurrent platform admission must be rejected.
            {
                let _fence = handler.begin_archive_fence("local-session");
                let _operation = handler.turn_queue_operation.lock().await;
                let err = handler
                    .reserve_authorized_turn(
                        turn.clone(),
                        TurnAdmission::Normal,
                        true,
                        Some((key.clone(), binding.clone())),
                    )
                    .await
                    .err()
                    .expect("expected task_archived error while archiving fence is active");
                assert_eq!(err.code, "task_archived");
            }
            assert!(handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .is_empty());

            // 2. After archive completes, platform admission must remain rejected so unarchive
            // cannot resurrect any concurrently submitted platform turn.
            let archived = handler
                .archive_task(json!({
                    "taskId": "local-session",
                    "workspacePath": "/tmp/project"
                }))
                .await
                .unwrap();
            assert_eq!(archived["accepted"], true);
            {
                let _operation = handler.turn_queue_operation.lock().await;
                let err = handler
                    .reserve_authorized_turn(
                        turn,
                        TurnAdmission::Normal,
                        true,
                        Some((key, binding)),
                    )
                    .await
                    .err()
                    .expect("expected task_archived error after archive completes");
                assert_eq!(err.code, "task_archived");
            }
            assert!(handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .is_empty());
        });
    }

    #[test]
    fn restored_platform_bind_does_not_block_on_unrelated_restored_turn_permit() {
        crate::test_env::run_with_executor_home(async {
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(4);

            // Queue an unrelated restored turn that requires a startup permit.
            let mut other_link = RuntimeTaskLink::new_pending(
                "other-restored".into(),
                "/tmp/project".into(),
                "Other restored".into(),
            );
            other_link.runtime = "claude_code".into();
            handler.upsert_local_task(other_link);
            let mut other_req = ExecutionRequest {
                task_id: "other-restored".into(),
                subtask_id: "sub-other".into(),
                ..Default::default()
            };
            other_req
                .extra
                .insert(RESTORED_TURN_MARKER.to_owned(), json!(true));
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue_queued(SpawnTurnRequest::new(
                    "other-restored".into(),
                    "claude_code".into(),
                    other_req,
                ));

            // Queue a restored platform turn whose command is already in command_journal.
            let request: ExecutionRequest = serde_json::from_value(json!({
                "task_id": "77",
                "subtask_id": "1",
                "device_id": "device",
                "user_id": 7,
                "bot": [{"shell_type": "ClaudeCode"}]
            }))
            .unwrap();
            let key = ("platform-restore".to_owned(), "cmd-77".to_owned());
            let mut platform_turn = submission(&key.0, &key.1, request.clone());
            platform_turn.platform_command = Some(key.1.clone());
            platform_turn
                .request
                .extra
                .insert("runtime_command_id".into(), json!(key.1.clone()));
            let journal_cmd = command_journal::RuntimeCommand::from_turn(
                &platform_turn,
                command_journal::CommandState::Queued,
            )
            .unwrap()
            .unwrap();
            handler
                .command_journal
                .lock()
                .unwrap()
                .insert(journal_cmd.key(), journal_cmd);
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue_queued(platform_turn);

            // Exhaust all restore startup permits so other-restored cannot acquire one yet.
            let available = handler.restore_startup_semaphore.available_permits() as u32;
            let _held_permits = Arc::clone(&handler.restore_startup_semaphore)
                .acquire_many_owned(available)
                .await
                .unwrap();

            let job = Arc::new(CountedTurn {
                request: request.clone(),
                ..Default::default()
            });
            let result = tokio::time::timeout(
                Duration::from_secs(2),
                handler.admit_platform_turn(key.0.clone(), key.1.clone(), job.clone(), job),
            )
            .await
            .expect("restored platform bind must not stall waiting on unrelated restore permits")
            .unwrap();
            assert_eq!(result.status, crate::protocol::TaskStatus::Running);
        });
    }
}
