// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::command_journal::CommandState;
use super::providers::{
    message_sequence_policy, message_sequence_session, uses_executor_session, MessageSequencePolicy,
};
use super::turn_queue_store::message_sequences as storage;
use super::*;

fn queue_error(error: impl std::fmt::Display) -> AppIpcError {
    AppIpcError::new("runtime_queue_failed", error.to_string())
}

fn invalid_sequence(error: impl std::fmt::Display) -> AppIpcError {
    AppIpcError::new("bad_request", error.to_string())
}

#[derive(Default)]
pub(super) struct SequenceWake {
    running: bool,
    dirty: bool,
    pending: bool,
    has_followups: bool,
}

struct SequenceContext {
    provider_policy: MessageSequencePolicy,
    session: Option<String>,
    goal_status: Option<String>,
    waiting_for_user: bool,
}

fn validate_sequence_modes(
    policy: MessageSequencePolicy,
    steps: &[storage::Step],
) -> Result<(), AppIpcError> {
    if policy.normal_only
        && steps.iter().any(|step| {
            step.mode != storage::Mode::Normal
                || step.model_selection.as_ref().is_some_and(|selection| {
                    let options = super::creation::normalized_model_options(&selection["options"]);
                    options.get("collaborationMode").and_then(Value::as_str) == Some("plan")
                })
        })
    {
        return Err(AppIpcError::new(
            "message_sequence_mode_unsupported",
            "This execution tool supports only normal messages in a sequence",
        ));
    }
    Ok(())
}

fn queued_model_selection(
    payload: &Value,
    policy: MessageSequencePolicy,
) -> Result<Option<Value>, AppIpcError> {
    super::creation::normalized_selection(payload)?
        .map(|selection| {
            let name = string_field(&selection, "modelName").ok_or_else(|| {
                invalid_sequence("A queued model selection requires a model name")
            })?;
            let kind = string_field(&selection, "modelType")
                .filter(|value| matches!(value.as_str(), "public" | "user" | "group" | "runtime"));
            let kind = kind.ok_or_else(|| invalid_sequence("Unsupported queued model type"))?;
            let options = super::creation::normalized_model_options(&selection["options"]);
            let options: serde_json::Map<_, _> = options
                .into_iter()
                .filter(|(key, value)| {
                    (matches!(
                        key.as_str(),
                        "runnerModelProvider"
                            | "codexProviderId"
                            | "weworkCloudModelNamespace"
                            | "weworkCloudModelResourceUserId"
                            | "weworkCloudModelUpstreamApiFormat"
                            | "reasoning"
                            | "summary"
                            | "speed"
                            | "permissionMode"
                            | "collaborationMode"
                    ) || policy.keeps_native_model_option(key))
                        && (value.is_string() || value.is_number())
                })
                .collect();
            let mut selection = json!({"modelName":name,"modelType":kind,"options":options});
            if let Some(mode) = string_field(payload, "runtimePermissionMode") {
                selection["runtimePermissionMode"] = json!(mode);
            }
            Ok(selection)
        })
        .transpose()
}

impl RuntimeWorkRpcHandler {
    fn sequence_context(&self, task: &str) -> Result<SequenceContext, AppIpcError> {
        let context = self.store.read_task(task, |link| {
            let provider_policy = message_sequence_policy(&link.runtime);
            let supported = link.status != "archived"
                && !link.ephemeral
                && link.parent.is_none()
                && provider_policy.supported
                && super::turns::personal_runtime_handle_scope(&link.runtime_handle);
            supported.then(|| SequenceContext {
                provider_policy,
                session: message_sequence_session(link),
                goal_status: link.goal_status.clone(),
                waiting_for_user: link.interaction_status.is_some(),
            })
        });
        if self.store.is_deleted_archived_task_id(task) {
            return Err(AppIpcError::new(
                "not_found",
                "The conversation is unavailable",
            ));
        }
        let context = context.flatten().ok_or_else(|| {
            AppIpcError::new(
                "message_sequence_unavailable",
                "Sequential sending is available in personal persistent conversations",
            )
        })?;
        self.queue_isolation.check(task).map_err(queue_error)?;
        if self.queue_restore_failed {
            return Err(queue_error(super::turn_queue_store::REPAIR));
        }
        Ok(context)
    }

    pub(super) fn prepare_initial_message_sequence(
        &self,
        payload: &mut Value,
    ) -> Result<Option<storage::Batch>, AppIpcError> {
        let Some(raw) = payload
            .as_object_mut()
            .and_then(|fields| fields.remove("initialMessageSequence"))
        else {
            return Ok(None);
        };
        let task =
            runtime_task_id(payload).ok_or_else(|| invalid_sequence("taskId is required"))?;
        let request = execution_request(payload)
            .ok_or_else(|| invalid_sequence("executionRequest is required"))?;
        if payload["ephemeral"] == true
            || request.ephemeral
            || !super::turns::personal_runtime_handle_scope(payload)
            || !super::turns::personal_runtime_scope(&request, &payload["runtimeHandle"])
        {
            return Err(invalid_sequence(
                "A message group requires a personal persistent conversation",
            ));
        }
        if self.queue_restore_failed {
            return Err(queue_error(super::turn_queue_store::REPAIR));
        }
        self.queue_isolation.check(&task).map_err(queue_error)?;
        let batch: storage::Batch = serde_json::from_value(raw).map_err(invalid_sequence)?;
        batch.validate()?;
        validate_sequence_modes(
            message_sequence_policy(payload["runtime"].as_str().unwrap_or_default()),
            &batch.steps,
        )?;
        let first = &batch.steps[0];
        if payload["clientUserMessageId"].as_str() != Some(&first.id)
            || payload["message"].as_str().map(str::trim) != Some(first.content.trim())
        {
            return Err(invalid_sequence(
                "The first message must match the creation request",
            ));
        }
        payload["commandId"] = json!(batch.id);
        payload["collaborationMode"] = json!(if first.mode == storage::Mode::Plan {
            "plan"
        } else {
            "default"
        });
        if first.mode == storage::Mode::Goal {
            payload["initialGoal"] = json!({"objective":first.content,"status":"active"});
        } else if let Some(fields) = payload.as_object_mut() {
            fields.remove("initialGoal");
        }
        Ok(Some(batch))
    }

    pub(super) async fn persist_initial_message_sequence(
        &self,
        task: &str,
        batch: storage::Batch,
    ) -> Result<Option<i64>, AppIpcError> {
        let path = self.turn_queue_path.clone();
        let new_task = task.to_owned();
        let existing_task = self.store.read_task(task, |_| ()).is_some();
        let result = tokio::task::spawn_blocking(move || {
            storage::append_sequence(
                &path,
                &new_task,
                &batch,
                None,
                storage::Admission::Creation {
                    command: &batch.id,
                    task_exists: existing_task,
                },
            )
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        match result {
            storage::AppendResult::Stored { revision } => {
                self.register_message_sequence(task, true, false);
                Ok(Some(revision))
            }
            storage::AppendResult::Duplicate { .. } => {
                self.register_message_sequence(task, true, false);
                Ok(None)
            }
            _ => Err(AppIpcError::new(
                "message_sequence_conflict",
                "A message or batch ID is already in use",
            )),
        }
    }

    pub(super) async fn rollback_initial_message_sequence(
        &self,
        task: &str,
        attempt: &str,
        revision: i64,
    ) -> Result<(), AppIpcError> {
        let path = self.turn_queue_path.clone();
        let id = task.to_owned();
        let attempt = attempt.to_owned();
        let removed = tokio::task::spawn_blocking(move || {
            storage::rollback_initial_sequence(&path, &id, &attempt, revision)
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        if removed {
            self.message_sequence_tasks
                .lock()
                .expect("message sequence index poisoned")
                .remove(task);
        }
        Ok(())
    }

    pub(super) async fn control_message_sequence(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let id = runtime_task_id(&payload).ok_or_else(|| invalid_sequence("taskId is required"))?;
        let task = self.canonical_local_task_id(&id);
        if method == "runtime.tasks.sequence.get" {
            self.sequence_context(&task)?;
            return self.sequence_snapshot(&task).await;
        }
        let gate = self.task_send_gate(&task);
        let _guard = gate.lock().await;
        let context = self.sequence_context(&task)?;
        let path = self.turn_queue_path.clone();
        let task_for_storage = task.clone();
        let snapshot = match method {
            "runtime.tasks.sequence.append" => {
                let batch: storage::Batch =
                    serde_json::from_value(payload["batch"].clone()).map_err(invalid_sequence)?;
                batch.validate()?;
                validate_sequence_modes(context.provider_policy, &batch.steps)?;
                let session = context.session;
                let result = tokio::task::spawn_blocking(move || {
                    storage::append_sequence(
                        &path,
                        &task_for_storage,
                        &batch,
                        session.as_deref(),
                        storage::Admission::Group,
                    )
                })
                .await
                .map_err(queue_error)?
                .map_err(queue_error)?;
                match result {
                    storage::AppendResult::Stored { revision }
                    | storage::AppendResult::Duplicate { revision } => {
                        json!({"accepted":true,"revision":revision,"taskId":task})
                    }
                    storage::AppendResult::SessionChanged => {
                        return Err(AppIpcError::new(
                            "message_sequence_session_changed",
                            "The message queue belongs to the previous session",
                        ));
                    }
                    storage::AppendResult::ConflictingBatch
                    | storage::AppendResult::ConflictingStep
                    | storage::AppendResult::NoPending => {
                        return Err(AppIpcError::new(
                            "message_sequence_conflict",
                            "A message or batch ID is already in use",
                        ));
                    }
                }
            }
            "runtime.tasks.sequence.change" => {
                let expected = payload["revision"]
                    .as_i64()
                    .ok_or_else(|| invalid_sequence("revision is required"))?;
                let change: storage::Mutation =
                    serde_json::from_value(payload["change"].clone()).map_err(invalid_sequence)?;
                if let storage::Mutation::Edit { step } = &change {
                    validate_sequence_modes(
                        context.provider_policy,
                        std::slice::from_ref(step.as_ref()),
                    )?;
                }
                let result = tokio::task::spawn_blocking(move || {
                    storage::change_sequence(&path, &task_for_storage, expected, change)
                })
                .await
                .map_err(queue_error)?
                .map_err(queue_error)?;
                match result {
                    storage::MutationResult::Updated(revision) => {
                        json!({"accepted":true,"revision":revision,"taskId":task})
                    }
                    storage::MutationResult::Stale(revision) => {
                        return Ok(
                            json!({"accepted":false,"code":"message_sequence_stale","revision":revision,"taskId":task}),
                        );
                    }
                    storage::MutationResult::NotEditable => {
                        return Err(AppIpcError::new(
                            "message_sequence_not_editable",
                            "The selected message or operation is unavailable",
                        ));
                    }
                }
            }
            _ => return Err(invalid_sequence("Unknown message sequence operation")),
        };
        self.publish_message_sequence_change(&task);
        self.register_message_sequence(&task, true, false);
        self.wake_message_sequence(&task);
        Ok(snapshot)
    }

    pub(super) async fn sequence_snapshot(&self, task: &str) -> Result<Value, AppIpcError> {
        let path = self.turn_queue_path.clone();
        let id = task.to_owned();
        let snapshot = tokio::task::spawn_blocking(move || storage::read_sequence(&path, &id))
            .await
            .map_err(queue_error)?
            .map_err(queue_error)?;
        let head_delivered = snapshot.attempt.as_ref().is_some_and(|attempt| {
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .get(&command_journal::key(task, attempt))
                .is_some_and(|command| {
                    matches!(
                        command.state,
                        CommandState::Started | CommandState::AwaitingUser | CommandState::Settled
                    )
                })
        });
        Ok(json!({
            "taskId":task,
            "revision":snapshot.revision,
            "steps":snapshot.steps,
            "started":snapshot.attempt.is_some(),
            "headAttempt":snapshot.attempt,
            "headDelivered":head_delivered,
            "stopReason":snapshot.stop_reason,
        }))
    }

    pub(super) async fn delete_archived_message_sequence(
        &self,
        task: &str,
    ) -> Result<(), AppIpcError> {
        let path = self.turn_queue_path.clone();
        let id = task.to_owned();
        tokio::task::spawn_blocking(move || storage::delete_sequence(&path, &id))
            .await
            .map_err(queue_error)?
            .map_err(queue_error)?;
        self.message_sequence_tasks
            .lock()
            .expect("message sequence index poisoned")
            .remove(task);
        Ok(())
    }

    fn has_message_sequence(&self, task: &str) -> bool {
        self.message_sequence_tasks
            .lock()
            .expect("message sequence index poisoned")
            .contains_key(task)
    }

    fn message_sequence_absent(&self, task: &str) -> bool {
        self.message_sequence_restored
            .load(std::sync::atomic::Ordering::Acquire)
            && !self.has_message_sequence(task)
    }

    pub(super) async fn append_followup_to_message_sequence(
        &self,
        raw_task: &str,
        payload: &Value,
    ) -> Result<Option<Value>, AppIpcError> {
        let task = self.canonical_local_task_id(raw_task);
        if payload["startNewSession"] == true
            || payload["start_new_session"] == true
            || payload["newSession"] == true
            || !payload["action"].is_null()
            || !payload["resourceEventKeys"].is_null()
            || !payload["conversationContext"].is_null()
            || request_user_input_response(payload).is_some()
        {
            return Ok(None);
        }
        if self.message_sequence_absent(&task) {
            return Ok(None);
        }
        if let Some(receipt) = self.consume_cancelled_pending_send(&task, payload) {
            return Ok(Some(receipt));
        }
        let Ok(context) = self.sequence_context(&task) else {
            return Ok(None);
        };
        let Some(id) = string_field(payload, "clientUserMessageId") else {
            return Ok(None);
        };
        let command = string_field(payload, "commandId");
        if command.as_ref().is_some_and(|id| {
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .contains_key(&command_journal::key(&task, id))
        }) {
            return self.existing_payload_command(payload, false).await;
        }
        let content = string_field(payload, "message").unwrap_or_default();
        let attachments = payload["attachments"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let attachment_ids = payload["attachmentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_i64)
            .collect();
        let mode = if initial_thread_goal_from_payload(payload).is_some() {
            storage::Mode::Goal
        } else if payload["collaborationMode"] == "plan"
            || payload["modelOptions"]["collaborationMode"] == "plan"
            || context.provider_policy.requests_plan(payload)
        {
            storage::Mode::Plan
        } else {
            storage::Mode::Normal
        };
        let batch = storage::Batch {
            id: command.unwrap_or_else(|| id.clone()),
            steps: vec![storage::Step {
                id,
                content,
                mode,
                attachments,
                attachment_ids,
                additional_context: payload
                    .get("additionalContext")
                    .or_else(|| payload.get("additional_context"))
                    .cloned(),
                model_selection: queued_model_selection(payload, context.provider_policy)?,
            }],
        };
        batch.validate()?;
        validate_sequence_modes(context.provider_policy, &batch.steps)?;
        let path = self.turn_queue_path.clone();
        let id = task.clone();
        let check_owner = !self
            .message_sequence_restored
            .load(std::sync::atomic::Ordering::Acquire);
        let result = tokio::task::spawn_blocking(move || {
            if let Some(receipt) =
                storage::read_followup(&path, &id, &batch, !context.waiting_for_user, check_owner)?
            {
                return Ok(receipt);
            }
            storage::append_sequence(
                &path,
                &id,
                &batch,
                context.session.as_deref(),
                storage::Admission::FollowUp,
            )
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        let revision = match result {
            storage::AppendResult::NoPending => return Ok(None),
            storage::AppendResult::Stored { revision } => {
                self.register_message_sequence(&task, true, true);
                self.publish_message_sequence_change(&task);
                self.wake_message_sequence(&task);
                revision
            }
            storage::AppendResult::Duplicate { revision } => revision,
            _ => {
                return Err(AppIpcError::new(
                    "message_sequence_conflict",
                    "The follow-up could not be added to this session's queue",
                ))
            }
        };
        Ok(Some(
            json!({"accepted":true,"taskId":task,"status":"queued","sequenceQueued":true,"sequenceRevision":revision}),
        ))
    }

    pub(super) async fn pause_message_sequence_for_cleared_goal(
        &self,
        task: &str,
    ) -> Result<(), AppIpcError> {
        if self.message_sequence_absent(task) {
            return Ok(());
        }
        let path = self.turn_queue_path.clone();
        let id = task.to_owned();
        let changed = tokio::task::spawn_blocking(move || {
            storage::pause_sequence(&path, &id, "goal_removed")
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        if changed {
            self.publish_message_sequence_change(task);
        }
        Ok(())
    }

    fn publish_message_sequence_change(&self, task: &str) {
        self.emit_message_sequence_event(task, json!({}));
    }

    fn emit_message_sequence_event(&self, task: &str, payload: Value) {
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.sequence.updated",
            task,
            &ExecutionRequest::default(),
            payload,
        );
    }

    pub(super) fn has_pending_message_sequence(&self, task: &str) -> bool {
        self.message_sequence_tasks
            .lock()
            .expect("message sequence index poisoned")
            .get(task)
            .is_some_and(|entry| entry.pending)
    }

    pub(super) fn publish_sequence_turn_started(&self, task: &str, attempt: &str) {
        if self.has_pending_message_sequence(task) {
            self.emit_message_sequence_event(task, json!({"deliveredAttempt":attempt}));
        }
    }

    fn register_message_sequence(&self, task: &str, pending: bool, has_followups: bool) {
        let mut tasks = self
            .message_sequence_tasks
            .lock()
            .expect("message sequence index poisoned");
        let entry = tasks.entry(task.to_owned()).or_default();
        entry.pending |= pending;
        entry.has_followups |= has_followups;
    }

    pub(super) fn spawn_message_sequence_restore(&self) {
        if self
            .message_sequence_restore_started
            .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let handler = self.clone();
        tokio::spawn(async move {
            if let Err(error) = handler.restore_message_sequences().await {
                log_sequence_failure("", &error);
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                handler
                    .message_sequence_restore_started
                    .store(false, std::sync::atomic::Ordering::Relaxed);
            }
        });
    }

    async fn restore_message_sequences(&self) -> Result<(), AppIpcError> {
        let path = self.turn_queue_path.clone();
        let recovery = tokio::task::spawn_blocking(move || storage::recoverable_tasks(&path))
            .await
            .map_err(queue_error)?
            .map_err(queue_error)?;
        for (task, pending, has_followups) in &recovery.tasks {
            self.register_message_sequence(task, *pending, *has_followups);
        }
        self.message_sequence_restored
            .store(recovery.complete, std::sync::atomic::Ordering::Release);
        for (task, _, _) in &recovery.tasks {
            self.wake_message_sequence(task);
        }
        Ok(())
    }

    pub(super) fn wake_message_sequence(&self, task: &str) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        {
            let mut tasks = self
                .message_sequence_tasks
                .lock()
                .expect("message sequence index poisoned");
            let Some(wake) = tasks.get_mut(task) else {
                return;
            };
            if !wake.pending {
                return;
            }
            if wake.running {
                wake.dirty = true;
                return;
            }
            wake.running = true;
        }
        let handler = self.clone();
        let task = task.to_owned();
        runtime.spawn(async move {
            let goal_gate = handler.task_send_gate(&format!("goal-status:{task}"));
            let gate = handler.task_send_gate(&task);
            loop {
                let _goal_guard = goal_gate.lock().await;
                let _guard = gate.lock().await;
                if let Err(error) = handler.advance_message_sequence(&task).await {
                    log_sequence_failure(&task, &error);
                }
                let mut tasks = handler
                    .message_sequence_tasks
                    .lock()
                    .expect("message sequence index poisoned");
                let Some(wake) = tasks.get_mut(&task) else {
                    return;
                };
                if !std::mem::take(&mut wake.dirty) {
                    wake.running = false;
                    return;
                }
            }
        });
    }

    async fn advance_message_sequence(&self, task: &str) -> Result<(), AppIpcError> {
        loop {
            let context = self.sequence_context(task)?;
            if self.is_busy_for_message_sequence(task) || context.waiting_for_user {
                return Ok(());
            }
            let path = self.turn_queue_path.clone();
            let id = task.to_owned();
            let head = tokio::task::spawn_blocking(move || storage::read_head(&path, &id))
                .await
                .map_err(queue_error)?
                .map_err(queue_error)?;
            let Some(head) = head else {
                let mut tasks = self
                    .message_sequence_tasks
                    .lock()
                    .expect("message sequence index poisoned");
                if let Some(entry) = tasks.get_mut(task) {
                    if entry.has_followups {
                        entry.pending = false;
                    } else {
                        tasks.remove(task);
                    }
                }
                return Ok(());
            };
            let current_session = context.session;
            if head
                .stop_reason
                .as_deref()
                .is_some_and(|reason| !matches!(reason, "recovery_required" | "dispatch_rejected"))
                || head
                    .session
                    .as_ref()
                    .is_some_and(|expected| Some(expected) != current_session.as_ref())
            {
                return Ok(());
            }
            if let Some(attempt) = head.attempt {
                if self
                    .settle_sequence_attempt(
                        task,
                        context.goal_status.as_deref(),
                        head.step.mode,
                        attempt,
                        current_session,
                    )
                    .await?
                {
                    continue;
                }
                return Ok(());
            }
            if context
                .goal_status
                .as_deref()
                .is_some_and(|status| status != "complete")
                || current_session.is_none()
            {
                return Ok(());
            }
            let Some(link) = self.local_task_link(task) else {
                return Ok(());
            };
            return self.start_sequence_head(&link, head.step.id).await;
        }
    }

    async fn settle_sequence_attempt(
        &self,
        task: &str,
        goal_status: Option<&str>,
        mode: storage::Mode,
        attempt: String,
        task_session: Option<String>,
    ) -> Result<bool, AppIpcError> {
        let key = command_journal::key(task, &attempt);
        let read_command = || {
            let journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            let Some(command) = journal.get(&key) else {
                return (None, None, None);
            };
            let interrupted_shell = (command.state == CommandState::RecoveryRequired
                && !command.is_owner_abandoned()
                && uses_executor_session(&command.turn.runtime))
            .then(|| command.turn.clone());
            (
                Some(command.state.clone()),
                command
                    .native
                    .as_ref()
                    .map(|(_, session, _)| session.clone()),
                interrupted_shell,
            )
        };
        let commit = self.turn_queue_operation.lock().await;
        let (mut state, mut native_session, interrupted_shell) = read_command();
        drop(commit);
        // The task store can commit the exact terminal receipt before the
        // command journal records settlement. Reconcile that existing attempt
        // without resending input or holding the queue operation lock.
        if let Some(turn) = interrupted_shell {
            if self.reconcile_shell_command(&turn).await? {
                let commit = self.turn_queue_operation.lock().await;
                (state, native_session, _) = read_command();
                drop(commit);
            }
        }
        match classify_sequence_settlement(mode, state, goal_status) {
            SequenceSettlement::Wait => Ok(false),
            SequenceSettlement::Complete => match native_session.or(task_session) {
                Some(session) => {
                    self.finish_sequence_head(task, attempt, None, Some(session))
                        .await
                }
                None => Ok(false),
            },
            SequenceSettlement::Stop(reason) => {
                self.finish_sequence_head(task, attempt, Some(reason), None)
                    .await?;
                Ok(false)
            }
        }
    }

    async fn finish_sequence_head(
        &self,
        task: &str,
        attempt: String,
        reason: Option<&'static str>,
        session: Option<String>,
    ) -> Result<bool, AppIpcError> {
        let path = self.turn_queue_path.clone();
        let storage_task = task.to_owned();
        let finished = tokio::task::spawn_blocking(move || {
            storage::finish_head(&path, &storage_task, &attempt, reason, session.as_deref())
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        if finished {
            self.publish_message_sequence_change(task);
        }
        Ok(finished)
    }

    async fn start_sequence_head(
        &self,
        link: &RuntimeTaskLink,
        step_id: String,
    ) -> Result<(), AppIpcError> {
        let path = self.turn_queue_path.clone();
        let task = link.local_task_id.clone();
        let storage_task = task.clone();
        let Some(session) = message_sequence_session(link) else {
            return Ok(());
        };
        let head = tokio::task::spawn_blocking(move || {
            storage::claim_head(&path, &storage_task, &step_id, &session)
        })
        .await
        .map_err(queue_error)?
        .map_err(queue_error)?;
        let Some(storage::Head {
            step,
            attempt: Some(attempt),
            ..
        }) = head
        else {
            return Ok(());
        };
        self.publish_message_sequence_change(&task);
        let result = self.send_sequence_step(link, &attempt, step).await;
        if result
            .as_ref()
            .is_ok_and(|receipt| receipt["accepted"] == true)
        {
            return Ok(());
        }
        self.settle_sequence_admission_error(&task, attempt).await?;
        result.map(|_| ())
    }

    pub(super) async fn settle_sequence_admission_error(
        &self,
        task: &str,
        attempt: String,
    ) -> Result<(), AppIpcError> {
        let has_receipt = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .contains_key(&command_journal::key(task, &attempt));
        if has_receipt {
            // A transport or post-admission error must not make the original
            // command eligible for a second attempt with a new command ID.
            self.wake_message_sequence(task);
        } else {
            self.finish_sequence_head(task, attempt, Some("dispatch_rejected"), None)
                .await?;
        }
        Ok(())
    }

    async fn send_sequence_step(
        &self,
        link: &RuntimeTaskLink,
        attempt: &str,
        step: storage::Step,
    ) -> Result<Value, AppIpcError> {
        let task = &link.local_task_id;
        validate_sequence_modes(
            message_sequence_policy(&link.runtime),
            std::slice::from_ref(&step),
        )?;
        if step.mode == storage::Mode::Goal
            && is_codex_runtime(&link.runtime)
            && link.goal_status.as_deref() == Some("complete")
        {
            let result = self.clear_completed_sequence_goal(task).await?;
            if result["accepted"] != true {
                return Err(AppIpcError::new(
                    "goal_changed",
                    "The previous Goal could not be cleared",
                ));
            }
        }
        let mut request = runtime_event_request_from_link(link);
        request.subtask_id = attempt.to_owned();
        request.prompt = json!(step.content);
        let inherited_selection = link
            .runtime_handle
            .get("modelSelection")
            .or_else(|| link.runtime_handle.get("model_selection"));
        let selection = step.model_selection.as_ref().or(inherited_selection);
        if let Some(override_selection) = &step.model_selection {
            super::providers::validate_sequence_provider(link, override_selection)?;
            if inherited_selection.is_none()
                || super::tasks::runtime_model_selection_changed(
                    link,
                    &json!({"modelSelection": override_selection}),
                )
            {
                request.model_config = self
                    .creation_model_config(&link.runtime, override_selection, &Value::Null)
                    .await?;
            }
            let mut options = json!({
                "modelSelection": override_selection,
                "modelOptions": override_selection["options"],
            });
            if let Some(mode) = override_selection.get("runtimePermissionMode") {
                options["runtimePermissionMode"] = mode.clone();
            }
            super::creation::apply_creation_options(&mut request, &options)?;
        }
        let mut payload = json!({
            "taskId":task,
            "runtime":link.runtime,
            "threadId":message_sequence_session(link),
            "workspacePath":link.workspace_path,
            "commandId":attempt,
            "clientUserMessageId":step.id,
            "message":step.content,
            "attachments":step.attachments,
            "attachmentIds":step.attachment_ids,
            "additionalContext":step.additional_context,
            "modelSelection":selection,
            "collaborationMode":if step.mode == storage::Mode::Plan { "plan" } else { "default" },
            "executionRequest":request,
        });
        if step.mode == storage::Mode::Goal {
            payload["initialGoal"] = json!({"objective":step.content,"status":"active"});
        }
        self.refresh_persisted_model_credentials(&mut payload)
            .await?;
        self.send_sequence_step_under_gate(payload).await
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SequenceSettlement {
    Wait,
    Complete,
    Stop(&'static str),
}

fn classify_sequence_settlement(
    mode: storage::Mode,
    state: Option<CommandState>,
    goal_status: Option<&str>,
) -> SequenceSettlement {
    use SequenceSettlement::{Complete, Stop, Wait};

    match state {
        Some(CommandState::Settled) if mode == storage::Mode::Goal => match goal_status {
            Some("complete") => Complete,
            Some(_) => Wait,
            None => Stop("goal_removed"),
        },
        Some(CommandState::Settled) => Complete,
        Some(CommandState::Cancelled) => Stop("cancelled"),
        Some(CommandState::Failed) => Stop("execution_failed"),
        Some(CommandState::RecoveryRequired) | None => Stop("recovery_required"),
        Some(_) => Wait,
    }
}

fn log_sequence_failure(task: &str, error: &AppIpcError) {
    log_executor_event(
        "runtime message sequence operation failed",
        &[("task_id", task.to_owned()), ("code", error.code.clone())],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_sequence_validates_modes_and_keeps_the_original_native_session() {
        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.path().to_str().unwrap());
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let handler = RuntimeWorkRpcHandler::new("device", "codex");
                let task = "acp-sequence";
                for mode in ["plan", "goal"] {
                    let mut creation = json!({
                        "taskId": task, "runtime": "acp",
                        "executionRequest": ExecutionRequest::default(),
                        "message": "First", "clientUserMessageId": "first",
                        "initialMessageSequence": {
                            "id": "initial",
                            "steps": [{"id":"first","mode":mode,"content":"First"}]
                        }
                    });
                    let error = handler
                        .prepare_initial_message_sequence(&mut creation)
                        .unwrap_err();
                    assert_eq!(error.code, "message_sequence_mode_unsupported");
                    assert!(creation["commandId"].is_null());
                }
                let mut creation = json!({
                    "taskId": task, "runtime": "acp",
                    "executionRequest": ExecutionRequest::default(),
                    "message": "First", "clientUserMessageId": "first",
                    "initialMessageSequence": {
                        "id": "initial",
                        "steps": [{"id":"first","mode":"normal","content":"First"}]
                    }
                });
                assert!(handler
                    .prepare_initial_message_sequence(&mut creation)
                    .unwrap()
                    .is_some());
                assert_eq!(creation["commandId"], "initial");

                let mut link = RuntimeTaskLink::new_pending(
                    task.into(),
                    home.path().display().to_string(),
                    "ACP".into(),
                );
                link.runtime = "acp".into();
                link.thread_id = Some("unrelated-thread".into());
                link.runtime_handle["executorSession"] = json!({"sessionId":"provider-session"});
                link.interaction_status = Some("awaiting_user_reply".into());
                handler.store.upsert_task(link);
                assert_eq!(
                    handler.sequence_context(task).unwrap().session.as_deref(),
                    Some("provider-session"),
                );
                let append = "runtime.tasks.sequence.append";
                let payload = json!({
                    "taskId": task,
                    "batch": {
                        "id": "batch",
                        "steps": [{"id":"one","mode":"plan","content":"One"}]
                    }
                });
                assert_eq!(
                    handler.control_message_sequence(append, payload.clone())
                        .await.unwrap_err().code,
                    "message_sequence_mode_unsupported",
                );
                assert_eq!(handler.sequence_snapshot(task).await.unwrap()["steps"], json!([]));
                let mut payload = payload;
                payload["batch"]["steps"][0]["mode"] = json!("normal");
                assert_eq!(
                    handler.control_message_sequence(append, payload).await.unwrap()["accepted"],
                    true,
                );
                let before = handler.sequence_snapshot(task).await.unwrap();
                let rejected = handler.append_followup_to_message_sequence(task, &json!({
                    "taskId": task, "clientUserMessageId": "two",
                    "message": "Two", "modelOptions": {"collaborationMode":"plan"}
                })).await.unwrap_err();
                assert_eq!(rejected.code, "message_sequence_mode_unsupported");
                let rejected = handler.control_message_sequence("runtime.tasks.sequence.change", json!({
                    "taskId": task, "revision": before["revision"],
                    "change": {"action":"edit","step":{"id":"one","mode":"goal","content":"One"}}
                })).await.unwrap_err();
                assert_eq!(rejected.code, "message_sequence_mode_unsupported");
                assert_eq!(handler.sequence_snapshot(task).await.unwrap(), before);

                handler.store.update_task(task, |link| {
                    link.interaction_status = None;
                    link.runtime_handle["executorSession"]["sessionId"] = json!("replacement");
                });
                handler.advance_message_sequence(task).await.unwrap();
                assert_eq!(handler.sequence_snapshot(task).await.unwrap(), before);
                assert!(handler.command_journal.lock().unwrap().is_empty());
            });
    }

    #[tokio::test]
    async fn interrupted_acp_sequence_uses_only_the_current_steps_terminal_receipt() {
        use crate::runtime_work::store::PortableTurnStatus;

        let (mut handler, root) =
            super::super::tests::isolated_runtime_work_handler("acp-sequence-recovery");
        handler.store = RuntimeWorkStore::open_device(
            root.join("index.json"),
            &root.join("tasks.sqlite"),
            true,
        );
        let task = "acp-sequence";
        let batch = serde_json::from_value(json!({
            "id":"batch",
            "steps":[
                {"id":"first","mode":"normal","content":"First"},
                {"id":"second","mode":"normal","content":"Second"}
            ]
        }))
        .unwrap();
        handler
            .persist_initial_message_sequence(task, batch)
            .await
            .unwrap();
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task.into(),
            "".into(),
            "ACP sequence".into(),
            "acp",
        );
        link.runtime_handle = json!({
            "executorSession":{"sessionId":"saved"},
            "executionRequest":{"runtime_command_id":"batch"}
        });
        handler.store.try_upsert_task(link).unwrap();
        let request = ExecutionRequest {
            subtask_id: "batch".into(),
            extra: serde_json::from_value(json!({
                "user_id":0,
                "runtime_command_id":"batch",
                "runtime_command_input":{"message":"First"}
            }))
            .unwrap(),
            ..Default::default()
        };
        let turn = serde_json::from_value(json!({
            "localTaskId":task, "runtime":"acp", "request":request
        }))
        .unwrap();
        let command =
            command_journal::RuntimeCommand::from_turn(&turn, CommandState::RecoveryRequired)
                .unwrap()
                .unwrap();
        let key = command.key();
        handler
            .command_journal
            .lock()
            .unwrap()
            .insert(key.clone(), command);
        let record = |turn| {
            handler.store.record_shell_outcome(
                task,
                turn,
                json!({"id":format!("{task}:assistant:{turn}"),"role":"assistant","turnId":turn,"content":"Done"}),
                1,
                Some(PortableTurnStatus::Completed),
            ).unwrap();
        };
        record("other-turn");

        handler.advance_message_sequence(task).await.unwrap();
        let snapshot = handler.sequence_snapshot(task).await.unwrap();
        assert_eq!(snapshot["stopReason"], "recovery_required");
        assert_eq!(snapshot["steps"][0]["id"], "first");

        record("batch");
        // Match the production wake worker's serialization. Reconciliation can
        // independently wake that worker while the direct assertion runs.
        let gate = handler.task_send_gate(task);
        let _guard = gate.lock().await;
        // Settle the exact head without attempting to launch the following message.
        assert!(handler
            .settle_sequence_attempt(
                task,
                None,
                storage::Mode::Normal,
                "batch".into(),
                Some("saved".into())
            )
            .await
            .unwrap());
        let snapshot = handler.sequence_snapshot(task).await.unwrap();
        assert_eq!(snapshot["stopReason"], Value::Null);
        assert_eq!(snapshot["steps"].as_array().unwrap().len(), 1);
        assert_eq!(snapshot["steps"][0]["id"], "second");
        let journal = handler.command_journal.lock().unwrap();
        assert_eq!(journal.len(), 1);
        assert_eq!(journal[&key].state, CommandState::Settled);
    }

    #[test]
    fn blocked_sequence_advances_when_goal_completion_arrives_without_a_turn_event() {
        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.path().to_str().unwrap());
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let task = "subscription-goal";
                let mut handler = RuntimeWorkRpcHandler::new("device", "codex");
                let mut link = RuntimeTaskLink::new_pending(
                    task.into(),
                    home.path().display().to_string(),
                    "Goal".into(),
                );
                link.runtime = "codex".into();
                link.thread_id = Some("native-thread".into());
                link.goal_status = Some("blocked".into());
                let batch = serde_json::from_value(json!({
                    "id":"batch",
                    "steps":[{"id":"step","mode":"goal","content":"Wait for the event"}]
                }))
                .unwrap();
                handler
                    .persist_initial_message_sequence(task, batch)
                    .await
                    .unwrap();
                handler.store.upsert_task(link);
                let mut request = ExecutionRequest::default();
                request
                    .extra
                    .insert("runtime_command_id".into(), json!("batch"));
                request.extra.insert("user_id".into(), json!(0));
                request.extra.insert(
                    "runtime_command_input".into(),
                    json!({"message":"Wait for the event"}),
                );
                let turn = serde_json::from_value(json!({
                    "localTaskId":task, "runtime":"codex", "request":request
                }))
                .unwrap();
                let command =
                    command_journal::RuntimeCommand::from_turn(&turn, CommandState::Settled)
                        .unwrap()
                        .unwrap();
                handler
                    .command_journal
                    .lock()
                    .unwrap()
                    .insert(command.key(), command);

                handler.advance_message_sequence(task).await.unwrap();
                assert_eq!(
                    handler.sequence_snapshot(task).await.unwrap()["steps"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1
                );
                let (events, mut receiver) = tokio::sync::broadcast::channel(8);
                handler.event_tx = Some(events);
                handler.sync_runtime_task_goal_status(task, Some("complete".into()), None);

                tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    while let Ok(event) = receiver.recv().await {
                        if event["event"] == "runtime.sequence.updated"
                            || handler.sequence_snapshot(task).await.unwrap()["steps"] == json!([])
                        {
                            return;
                        }
                    }
                })
                .await
                .expect("Goal completion must wake the sequence without another native turn");
                assert_eq!(
                    handler.sequence_snapshot(task).await.unwrap()["steps"],
                    json!([])
                );
            });
    }

    #[test]
    fn goal_requires_its_own_completion_and_the_commands_success() {
        for status in [
            "active",
            "paused",
            "blocked",
            "budgetLimited",
            "usageLimited",
        ] {
            assert_eq!(
                classify_sequence_settlement(
                    storage::Mode::Goal,
                    Some(CommandState::Settled),
                    Some(status)
                ),
                SequenceSettlement::Wait,
            );
        }
        assert_eq!(
            classify_sequence_settlement(
                storage::Mode::Goal,
                Some(CommandState::Started),
                Some("complete")
            ),
            SequenceSettlement::Wait,
        );
        assert_eq!(
            classify_sequence_settlement(
                storage::Mode::Goal,
                Some(CommandState::Settled),
                Some("complete")
            ),
            SequenceSettlement::Complete,
        );
    }
}
