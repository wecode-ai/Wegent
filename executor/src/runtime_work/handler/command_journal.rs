//! Command identity and recovery facts share the encrypted Runtime queue commit.
use super::*;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CommandState {
    Queued,
    Dispatching,
    Started,
    Failed,
    Settled,
    AwaitingUser,
    Cancelled,
    RecoveryRequired,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(super) enum TerminalDelivery {
    Pending(Box<crate::emitter::EventEnvelope>),
    Acknowledged,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RuntimeCommand {
    pub(super) id: String,
    pub(super) fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) pending_terminal: Option<TerminalDelivery>,
    pub(super) state: CommandState,
    pub(super) accepted_at: i64,
    pub(super) turn: SpawnTurnRequest,
    #[serde(default)]
    pub(super) native: Option<(u64, String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) guidance_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) owner_resolution: Option<Value>,
    #[serde(default)]
    pub(super) resource_event_keys: Vec<String>,
}

pub(super) type CommandJournal = std::collections::BTreeMap<String, RuntimeCommand>;

#[path = "interrupted_command_recovery.rs"]
mod interrupted_recovery;
#[cfg(test)]
use interrupted_recovery::interrupted_native_binding;
pub(super) use interrupted_recovery::{
    bind_recovery_command, restore_interrupted_turns, CONTINUATION_BINDING, INTERRUPTED_TURN,
};

fn command_id(turn: &SpawnTurnRequest) -> Result<Option<String>, AppIpcError> {
    let Some(value) = turn.request.extra.get("runtime_command_id") else {
        return Ok(None);
    };
    value
        .as_str()
        .map(|id| Some(id.to_owned()))
        .ok_or_else(|| AppIpcError::new("bad_request", "commandId must be a string"))
}

pub(super) fn key(task: &str, command: &str) -> String {
    json!([task, command]).to_string()
}

pub(super) fn command_fingerprint(task: &str, runtime: &str, input: &Value) -> String {
    // Authorization secrets, refresh times and execution generations are not identity.
    let identity = json!({"taskId":task, "runtime":runtime, "input":input});
    format!("{:x}", Sha256::digest(identity.to_string().as_bytes()))
}

/// An early platform cancellation precedes the request and has no payload fingerprint to match.
pub(super) fn replayed_command<'a>(
    journal: &'a CommandJournal,
    incoming: &RuntimeCommand,
) -> Result<Option<&'a RuntimeCommand>, AppIpcError> {
    let Some(existing) = journal.get(&incoming.key()) else {
        return Ok(None);
    };
    let early_cancel = existing.state == CommandState::Cancelled
        && existing.turn.platform_command.is_some()
        && existing
            .turn
            .request
            .extra
            .get("runtime_command_input")
            .is_some_and(|input| input[1].as_str() == Some(""));
    if !early_cancel {
        existing.validate_replay(incoming)?;
    }
    Ok(Some(existing))
}

impl RuntimeCommand {
    pub(super) fn require_confirmed_delivery(&self) -> Result<(), AppIpcError> {
        if self.is_owner_abandoned() {
            return Err(AppIpcError::new(
                "command_abandoned",
                "The owner abandoned this unconfirmed command. Its outcome remains unknown and the original command cannot be replayed.",
            ));
        }
        if self.state == CommandState::RecoveryRequired {
            return Err(AppIpcError::new(
                "command_recovery_required",
                "The command was accepted before the Runtime stopped, but native execution cannot be confirmed. Review the original task before retrying; it will not be resent automatically.",
            ));
        }
        Ok(())
    }

    pub(super) fn from_turn(
        turn: &SpawnTurnRequest,
        state: CommandState,
    ) -> Result<Option<Self>, AppIpcError> {
        let Some(id) = command_id(turn)? else {
            return Ok(None);
        };
        if id.trim() != id || id.is_empty() || id.len() > 256 {
            return Err(AppIpcError::new(
                "bad_request",
                "commandId must contain 1-256 bytes without surrounding whitespace",
            ));
        }
        if turn.platform_command.is_none()
            && !turn
                .request
                .extra
                .get("user_id")
                .and_then(Value::as_i64)
                .is_some_and(|user| user >= 0)
        {
            return Err(AppIpcError::new(
                "bad_request",
                "A command requires its execution user identity",
            ));
        }
        let Some(input) = turn.request.extra.get("runtime_command_input") else {
            return Err(AppIpcError::new(
                "bad_request",
                "Command input identity is missing",
            ));
        };
        let fingerprint = command_fingerprint(&turn.local_task_id, &turn.runtime, input);
        let resource_event_keys = match turn.request.extra.get("resource_event_keys") {
            None => Vec::new(),
            Some(value) => {
                let keys = value
                    .as_array()
                    .filter(|keys| keys.len() <= 1000)
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Invalid resource event identities")
                    })?;
                keys.iter()
                    .map(|key| {
                        key.as_str()
                            .filter(|key| {
                                key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit())
                            })
                            .map(str::to_owned)
                            .ok_or_else(|| {
                                AppIpcError::new("bad_request", "Invalid resource event identity")
                            })
                    })
                    .collect::<Result<Vec<_>, _>>()?
            }
        };
        Ok(Some(Self {
            id,
            fingerprint,
            pending_terminal: None,
            state,
            accepted_at: now_ms(),
            turn: turn.clone(),
            native: None,
            guidance_turn_id: None,
            owner_resolution: None,
            resource_event_keys,
        }))
    }

    pub(super) fn key(&self) -> String {
        key(&self.turn.local_task_id, &self.id)
    }

    pub(super) fn validate_replay(&self, incoming: &Self) -> Result<(), AppIpcError> {
        if self
            .turn
            .request
            .extra
            .get("user_id")
            .is_some_and(|actor| Some(actor) != incoming.turn.request.extra.get("user_id"))
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "Execution replay belongs to a different owner",
            ));
        }
        if self.fingerprint == incoming.fingerprint {
            return Ok(());
        }
        Err(AppIpcError::new(
            "command_conflict",
            "commandId was already accepted with different input or execution identity",
        ))
    }

    pub(super) fn settle_guidance(mut self, turn_id: Option<String>) -> Self {
        self.guidance_turn_id = turn_id;
        self.state = CommandState::Settled;
        self.retire_request();
        self
    }

    pub(super) fn legacy_owner_replay_key(
        &self,
        device: &str,
    ) -> Option<submitted_model::LegacyOwnerReplayKey> {
        submitted_model::legacy_owner_replay_key(
            self,
            |key| self.turn.request.extra.get(key),
            device,
        )
    }

    // A filtered worktree turn can disappear before the first queue write.
    pub(super) fn is_unlaunched_ci(&self) -> bool {
        self.state == CommandState::Queued
            && self.native.is_none()
            && super::control::connection_events::ci::is_ci_input(&self.turn.request)
            && !self.turn.request.extra.contains_key(quota_recovery::MARKER)
            && !self.turn.request.extra.contains_key(INTERRUPTED_TURN)
    }

    // Release only unconsumed CI events, retaining the command's own identity.
    pub(super) fn release_unlaunched_ci_events(&mut self) {
        if self.is_unlaunched_ci() {
            self.resource_event_keys.clear();
        }
    }

    fn retire_request(&mut self) {
        let binding = self.turn.request.extra.get(submitted_model::BINDING_KEY);
        let legacy = binding
            .and_then(|binding| binding["deviceId"].as_str())
            .is_some_and(|device| self.legacy_owner_replay_key(device).is_some());
        let distinguishes_gateway_id = submitted_model::legacy_gateway_command(&self.id)
            && binding.is_some_and(|binding| binding["generatedCommandId"].is_boolean());
        let mut extra = std::mem::take(&mut self.turn.request.extra);
        extra.retain(|key, _| {
            key == "user_id"
                || (legacy && key == "client_user_message_id")
                || ((legacy || distinguishes_gateway_id) && key == submitted_model::BINDING_KEY)
        });
        if legacy {
            extra.insert(
                "origin".into(),
                json!({"type":"stand_in_identity","userId":extra["user_id"]}),
            );
        }
        self.turn.request = ExecutionRequest {
            subtask_id: self.turn.request.subtask_id.clone(),
            extra,
            ..Default::default()
        };
        self.turn.send_payload = None;
        self.turn.claude_edit = None;
        self.turn.fork_thread_path = None;
        self.turn.initial_thread_goal = None;
    }

    pub(super) fn finish(&mut self, generation: Option<u64>, state: CommandState) -> bool {
        if self
            .native
            .as_ref()
            .is_some_and(|(recorded, _, _)| *recorded != 0 && Some(*recorded) != generation)
        {
            return false;
        }
        if !matches!(
            self.state,
            CommandState::Dispatching | CommandState::Started
        ) {
            return false;
        }
        self.state = state;
        if self.request_retired() {
            self.retire_request();
        }
        true
    }

    pub(super) fn request_retired(&self) -> bool {
        matches!(
            self.state,
            CommandState::Settled
                | CommandState::AwaitingUser
                | CommandState::Failed
                | CommandState::Cancelled
        )
    }

    pub(super) fn is_owner_abandoned(&self) -> bool {
        self.state == CommandState::RecoveryRequired && self.owner_resolution.is_some()
    }

    pub(super) fn receipt(&self) -> Value {
        let mut receipt = json!({"success":true,"accepted":true,"taskId":self.turn.local_task_id,"commandId":self.id,
            "state":self.state,"acceptedAt":self.accepted_at,"runtime":self.turn.runtime,"native":self.native,
            "commandFingerprint":self.fingerprint,
            "requiresUserReview":!self.is_owner_abandoned() && matches!(self.state, CommandState::RecoveryRequired | CommandState::AwaitingUser)});
        if let Some(turn_id) = &self.guidance_turn_id {
            receipt["guided"] = json!(true);
            receipt["turnId"] = json!(turn_id);
        }
        if self.is_owner_abandoned() {
            receipt["state"] = json!("abandoned");
        }
        if self.state == CommandState::RecoveryRequired {
            receipt["nativeOutcome"] = json!("unknown");
        }
        if let Some(resolution) = &self.owner_resolution {
            receipt["ownerResolution"] = resolution.clone();
        }
        receipt
    }
}

fn is_recovery_only(turn: &SpawnTurnRequest) -> bool {
    let extra = &turn.request.extra;
    extra
        .get("runtime_command_input")
        .and_then(|input| input.get("recoveryId"))
        .is_some_and(|id| Some(id) == extra.get("runtime_command_id"))
}

pub(super) fn project_queue(
    journal: &mut CommandJournal,
    queued: &VecDeque<SpawnTurnRequest>,
    starting: &[SpawnTurnRequest],
) -> Result<(), AppIpcError> {
    let mut present = HashSet::new();
    for (turn, state) in queued
        .iter()
        .map(|turn| (turn, CommandState::Queued))
        .chain(
            starting
                .iter()
                .map(|turn| (turn, CommandState::Dispatching)),
        )
    {
        // Waiting turns already live in the durable queue. Only dispatch
        // needs a separate internal recovery record.
        let internal = is_recovery_only(turn);
        if internal && state == CommandState::Queued {
            continue;
        }
        let Some(mut command) = RuntimeCommand::from_turn(turn, state.clone())? else {
            continue;
        };
        if internal {
            // A second restart can interrupt dispatch before the next native binding.
            if let (Some(thread), Some(previous)) = (
                &turn.resume_thread_id,
                turn.request
                    .extra
                    .get(INTERRUPTED_TURN)
                    .and_then(Value::as_str),
            ) {
                command.native = Some((0, thread.clone(), previous.to_owned()));
            }
        }
        let id = command.key();
        present.insert(id.clone());
        if let Some(existing) = journal.get_mut(&id) {
            // A Goal recovery request intentionally has an empty prompt. Its
            // immutable command input remains the identity of the accepted request.
            existing.validate_replay(&command)?;
            if matches!(
                existing.state,
                CommandState::Settled
                    | CommandState::AwaitingUser
                    | CommandState::Cancelled
                    | CommandState::Failed
                    | CommandState::RecoveryRequired
            ) {
                return Err(AppIpcError::new(
                    "command_not_dispatchable",
                    "An ended or unconfirmed command cannot re-enter the execution queue",
                ));
            }
            existing.state = state;
            existing.turn = command.turn;
        } else {
            journal.insert(id, command);
        }
    }
    for (id, command) in journal.iter_mut() {
        if present.contains(id) {
            continue;
        }
        if command.state == CommandState::Queued {
            command.release_unlaunched_ci_events();
            command.state = CommandState::Cancelled;
            command.retire_request();
        }
    }
    Ok(())
}

impl RuntimeWorkRpcHandler {
    /// Recover only exact native command evidence; unresolved execution is never restarted.
    pub(super) fn recover_settled_command_session(
        &self,
        task: &str,
        user: i64,
    ) -> Result<Option<String>, AppIpcError> {
        let journal = self
            .command_journal
            .lock()
            .map_err(|_| AppIpcError::new("internal_error", "Command journal is unavailable"))?;
        let commands = journal
            .values()
            .filter(|command| command.turn.local_task_id == task)
            .collect::<Vec<_>>();
        for command in &commands {
            if command
                .turn
                .request
                .extra
                .get("user_id")
                .and_then(Value::as_i64)
                != Some(user)
            {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Command owner does not match the conversation",
                ));
            }
            if !command.is_owner_abandoned()
                && !matches!(
                    command.state,
                    CommandState::Failed | CommandState::Settled | CommandState::Cancelled
                )
            {
                return Err(AppIpcError::new(
                    "command_recovery_required",
                    "Resolve the original command before starting a native session",
                ));
            }
        }
        Ok(commands
            .into_iter()
            .filter_map(|command| {
                command
                    .native
                    .as_ref()
                    .map(|native| (command.accepted_at, native.1.clone()))
            })
            .max_by_key(|(at, _)| *at)
            .map(|(_, thread)| thread))
    }

    pub(super) async fn persist_changed_command_locked(
        &self,
        previous: RuntimeCommand,
    ) -> Result<(), AppIpcError> {
        let key = previous.key();
        // Internal recovery records have no receipt consumer after settlement.
        if is_recovery_only(&previous.turn) {
            let mut commands = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            if commands
                .get(&key)
                .is_some_and(RuntimeCommand::request_retired)
            {
                commands.remove(&key);
            }
        }
        if let Err(error) = self.write_commands_locked(&[&key]).await {
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .insert(previous.key(), previous);
            return Err(error);
        }
        Ok(())
    }

    pub(super) async fn persist_guidance_command(
        &self,
        key: &str,
        next: Option<RuntimeCommand>,
    ) -> Result<(), AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        let update = |next: Option<RuntimeCommand>| {
            let mut journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            match next {
                Some(command) => journal.insert(key.to_owned(), command),
                None => journal.remove(key),
            }
        };
        let removing = next.is_none();
        let previous = update(next);
        if let Err(error) = self.write_commands_locked(&[key]).await {
            update(previous);
            return Err(error);
        }
        if let Some(previous) = previous.filter(|_| removing) {
            if let Some(identity) = previous.legacy_owner_replay_key(&self.device_id) {
                let mut aliases = self
                    .legacy_owner_replays
                    .lock()
                    .expect("legacy owner replay index poisoned");
                if let std::collections::btree_map::Entry::Occupied(mut entry) =
                    aliases.entry(identity)
                {
                    entry.get_mut().remove(&(previous.fingerprint, previous.id));
                    if entry.get().is_empty() {
                        entry.remove();
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) async fn existing_payload_command(
        &self,
        payload: &Value,
        from_event: bool,
    ) -> Result<Option<Value>, AppIpcError> {
        if payload.get("commandId").is_none() {
            return Ok(None);
        }
        let mut request = execution_request(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        apply_runtime_payload_metadata(&mut request, payload);
        let task = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required with commandId"))?;
        let runtime = string_field(payload, "runtime")
            .or_else(|| {
                payload
                    .get("handoffTarget")
                    .or_else(|| payload.get("handoff_target"))
                    .and_then(|target| string_field(target, "runtime"))
            })
            .unwrap_or_else(|| "codex".to_owned());
        let turn = SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: task,
            runtime,
            request,
            send_payload: Some(payload.clone()),
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: None,
            initial_thread_goal: None,
        };
        if !from_event && self.backend_connection_snapshot()?.is_some() {
            self.verify_runtime_user(&json!({"userId":turn.request.extra.get("user_id")}))
                .await?;
        }
        if matches!(self.existing_command(&turn),Err(ref error) if error.code == "command_recovery_required")
        {
            if let Some(id) = command_id(&turn)? {
                self.reconcile_native_command(&turn.local_task_id, &id)
                    .await?;
            }
        }
        self.existing_command(&turn)
    }

    pub(super) fn existing_command(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<Option<Value>, AppIpcError> {
        let Some(incoming) = RuntimeCommand::from_turn(turn, CommandState::Queued)? else {
            return Ok(None);
        };
        let commands = self
            .command_journal
            .lock()
            .expect("command journal lock should not be poisoned");
        let existing = if let Some(existing) = replayed_command(&commands, &incoming)? {
            existing
        } else {
            if incoming.resource_event_keys.is_empty() {
                return Ok(None);
            }
            self.validate_resource_event_keys(&turn.local_task_id, &incoming.resource_event_keys)?;
            let same_owner = |command: &&RuntimeCommand| {
                command.turn.local_task_id == turn.local_task_id
                    && command.turn.request.extra.get("user_id")
                        == turn.request.extra.get("user_id")
            };
            let owned: Vec<_> = commands.values().filter(same_owner).collect();
            if !incoming.resource_event_keys.iter().all(|key| {
                owned
                    .iter()
                    .any(|command| command.resource_event_keys.contains(key))
            }) {
                return Ok(None);
            }
            let relevant: Vec<_> = owned
                .into_iter()
                .filter(|command| {
                    incoming
                        .resource_event_keys
                        .iter()
                        .any(|key| command.resource_event_keys.contains(key))
                })
                .collect();
            for command in &relevant {
                command.require_confirmed_delivery()?;
            }
            let mut receipt = relevant[0].receipt();
            receipt["resourceEventCommands"] = json!(relevant
                .iter()
                .map(|command| command.receipt())
                .collect::<Vec<_>>());
            receipt["requiresUserReview"] = json!(relevant
                .iter()
                .any(|command| command.receipt()["requiresUserReview"] == true));
            return Ok(Some(receipt));
        };
        existing.require_confirmed_delivery()?;
        Ok(Some(existing.receipt()))
    }

    pub(super) async fn command_receipt(&self, payload: Value) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        if self.backend_connection_snapshot()?.is_some() {
            self.verify_runtime_user(&payload).await?;
        }
        let task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let id = string_field(&payload, "commandId")
            .ok_or_else(|| AppIpcError::new("bad_request", "commandId is required"))?;
        let owned = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&key(&task, &id))
            .is_some_and(|command| {
                command
                    .turn
                    .request
                    .extra
                    .get("user_id")
                    .and_then(Value::as_i64)
                    == Some(user)
            });
        if !owned {
            return Err(AppIpcError::new(
                "not_found",
                "Command receipt was not found for this user and task",
            ));
        }
        self.reconcile_native_command(&task, &id).await?;
        let commands = self
            .command_journal
            .lock()
            .expect("command journal lock should not be poisoned");
        let command = commands
            .get(&key(&task, &id))
            .filter(|command| {
                command
                    .turn
                    .request
                    .extra
                    .get("user_id")
                    .and_then(Value::as_i64)
                    == Some(user)
            })
            .cloned();
        drop(commands);
        match command {
            Some(command) => {
                let mut receipt = command.receipt();
                let link = self.local_task_link(&task);
                receipt["taskTitle"] = link
                    .as_ref()
                    .map(|link| json!(link.title))
                    .unwrap_or(Value::Null);
                receipt["ownerReview"] = json!({
                    "commandOwnerMatches":command.turn.request.extra.get("user_id") == Some(&json!(user)),
                    "commandDeviceMatches":command.turn.request.device_id.as_deref() == Some(self.device_id.as_str()),
                    "taskOwnerMatches":link.as_ref().is_some_and(|link| link.runtime_handle["executionRequest"]["user_id"] == user),
                    "taskDeviceMatches":link.as_ref().is_some_and(|link| link.runtime_handle["executionRequest"]["device_id"] == self.device_id),
                });
                Ok(receipt)
            }
            None => Err(AppIpcError::new(
                "not_found",
                "Command receipt was not found for this user and task",
            )),
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn bind_command_turn(
        &self,
        task: &str,
        request: &ExecutionRequest,
        generation: u64,
        thread: &str,
        turn: &str,
    ) {
        self.record_command_started(
            task,
            request,
            generation,
            Some((generation, thread.to_owned(), turn.to_owned())),
        );
    }

    pub(super) fn record_sequence_shell_started(
        &self,
        task: &str,
        request: &ExecutionRequest,
        generation: u64,
    ) {
        if self.has_pending_message_sequence(task) {
            self.record_command_started(task, request, generation, None);
        }
    }

    fn record_command_started(
        &self,
        task: &str,
        request: &ExecutionRequest,
        generation: u64,
        native: Option<(u64, String, String)>,
    ) {
        let Some(id) = request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
        else {
            return;
        };
        let task = task.to_owned();
        let id = id.to_owned();
        let handler = self.clone();
        tokio::spawn(async move {
            let _operation = handler.turn_queue_operation.lock().await;
            if !handler.is_current_local_task_execution(&task, generation) {
                return;
            }
            let key = key(&task, &id);
            let mut command = {
                let commands = handler
                    .command_journal
                    .lock()
                    .expect("command journal poisoned");
                let Some(command) = commands.get(&key) else {
                    return;
                };
                let may_start = command.state == CommandState::Dispatching
                    || (native.is_some() && command.state == CommandState::RecoveryRequired);
                if command.is_owner_abandoned() || !may_start {
                    return;
                }
                command.clone()
            };
            command.state = CommandState::Started;
            command.native = native;
            if let Err(error) = handler
                .commit_queue_changes(super::turn_queue_store::Changes {
                    commands: vec![(key.clone(), Some(command.clone()))],
                    ..Default::default()
                })
                .await
            {
                log_executor_event(
                    "runtime command binding persistence failed",
                    &[("task_id", task), ("code", error.code)],
                );
                return;
            }
            handler
                .command_journal
                .lock()
                .expect("command journal poisoned")
                .insert(key, command);
            handler.publish_sequence_turn_started(&task, &id);
        });
    }

    pub(super) async fn finish_command_execution(
        &self,
        task: &str,
        generation: u64,
        id: Option<&str>,
        outcome: Option<CommandState>,
        reservation_owner: Option<ReservationOwner>,
    ) {
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        self.finish_command_execution_locked(
            task,
            generation,
            id,
            outcome,
            reservation_owner,
            operation,
        )
        .await;
    }

    pub(super) async fn finish_command_execution_locked(
        &self,
        task: &str,
        generation: u64,
        id: Option<&str>,
        outcome: Option<CommandState>,
        reservation_owner: Option<ReservationOwner>,
        operation: tokio::sync::OwnedMutexGuard<()>,
    ) {
        {
            if self
                .active_local_executions
                .lock()
                .expect("active execution map poisoned")
                .get(task)
                .is_some_and(|execution| execution.execution_id != generation)
            {
                return;
            }
            if let Some(id) = id {
                let id = key(task, id);
                let changed = {
                    let mut commands = self
                        .command_journal
                        .lock()
                        .expect("command journal poisoned");
                    match commands.get_mut(&id) {
                        Some(command) if command.turn.reservation_owner() != reservation_owner => {
                            None
                        }
                        Some(command)
                            if command.native.as_ref().is_some_and(|(recorded, _, _)| {
                                *recorded != 0 && *recorded != generation
                            }) =>
                        {
                            return;
                        }
                        Some(command)
                            if matches!(
                                command.state,
                                CommandState::Dispatching | CommandState::Started
                            ) =>
                        {
                            let previous = command.clone();
                            command.finish(
                                Some(generation),
                                outcome.unwrap_or(CommandState::RecoveryRequired),
                            );
                            Some(previous)
                        }
                        _ => None,
                    }
                };
                if let Some(previous) = changed {
                    if let Err(error) = self.persist_changed_command_locked(previous).await {
                        log_executor_event(
                            "runtime command result persistence failed",
                            &[("task_id", task.to_owned()), ("code", error.code)],
                        );
                    }
                }
            }
        }
        // Native completion may already have admitted the next queued turn.
        // Its admission receipt, rather than its lifecycle phase, owns the new reservation.
        self.finish_owned_scheduled_turn_locked(task, reservation_owner, operation)
            .await;
        self.wake_message_sequence(task);
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn reconcile_command_recovery(&self) {
        let mut unconfirmed_event_admissions =
            std::collections::BTreeMap::<String, Vec<String>>::new();
        {
            let mut commands = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            for command in commands.values_mut() {
                if command.state != CommandState::RecoveryRequired || command.is_owner_abandoned() {
                    continue;
                }
                let link = self.local_task_link(&command.turn.local_task_id);
                let native = command
                    .native
                    .as_ref()
                    .map(|(_, thread, turn)| (thread.clone(), turn.clone()))
                    .or_else(|| {
                        link.as_ref()
                            .filter(|link| {
                                link.runtime_handle["executionRequest"]["runtime_command_id"]
                                    == command.id
                            })
                            .and_then(|link| {
                                let turn = link
                                    .runtime_handle
                                    .get("turnIdsBySubtask")?
                                    .get(&command.turn.request.subtask_id)?
                                    .as_str()?;
                                Some((link.thread_id.clone()?, turn.to_owned()))
                            })
                    });
                let is_codex = is_codex_runtime(&command.turn.runtime);
                if let Some((thread, turn)) = native.filter(|_| is_codex) {
                    // Binding proves acceptance, not the terminal outcome. Verify the
                    // exact native turn asynchronously when its receipt is requested.
                    command.native = Some((0, thread, turn));
                } else {
                    if command
                        .turn
                        .request
                        .extra
                        .get("resource_event_keys")
                        .and_then(Value::as_array)
                        .is_some_and(|keys| !keys.is_empty())
                    {
                        if let Some(operation) = command
                            .turn
                            .request
                            .extra
                            .get("client_user_message_id")
                            .or_else(|| command.turn.request.extra.get("clientUserMessageId"))
                            .and_then(Value::as_str)
                        {
                            unconfirmed_event_admissions
                                .entry(command.turn.local_task_id.clone())
                                .or_default()
                                .push(operation.to_owned());
                        }
                    }
                    if is_codex
                        && link.as_ref().is_some_and(|link| {
                            link.runtime_handle["origin"]["type"] == "issue_dispatch"
                                && super::super::conversation_sessions::is_identity_conversation(
                                    link,
                                )
                                && link.thread_id.is_none()
                                && link.interaction_status.is_none()
                                && link.status == "active"
                                && link.runtime_handle["executionRequest"]["runtime_command_id"]
                                    == command.id
                                && !self.is_busy_local_task(&command.turn.local_task_id)
                        })
                    {
                        if let Err(error) = command.require_confirmed_delivery() {
                            self.retain_failed_runtime_task(&command.turn.local_task_id, &error);
                        }
                    }
                }
            }
        }
        for (task_id, operations) in unconfirmed_event_admissions {
            let operation_refs = operations.iter().map(String::as_str).collect::<Vec<_>>();
            if let Err(error) = self.fail_event_goal_admissions(&task_id, &operation_refs) {
                self.connection_event_recovery_deferred
                    .store(true, Ordering::Release);
                log_executor_event(
                    "connection event startup admission reconciliation deferred",
                    &[("task_id", task_id), ("error_code", error.code)],
                );
            }
        }
    }
}

impl RuntimeWorkRpcHandler {
    async fn reconcile_native_command(&self, task: &str, id: &str) -> Result<(), AppIpcError> {
        let command = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&key(task, id))
            .cloned();
        let Some(command) = command.filter(|command| {
            command.state == CommandState::RecoveryRequired && !command.is_owner_abandoned()
        }) else {
            return Ok(());
        };
        if !is_codex_runtime(&command.turn.runtime) {
            self.reconcile_shell_command(&command.turn).await?;
            return Ok(());
        }
        let Some((_, thread, turn)) = command.native.as_ref() else {
            if self.local_task_link(task).is_some_and(|link| {
                link.runtime_handle["executionRequest"]["runtime_command_id"] == command.id
            }) {
                self.retain_failed_runtime_task(task,&AppIpcError::new("command_recovery_required","A command was accepted before the Runtime stopped. Its execution is unconfirmed; review this work before retrying. It has not been resent."));
            }
            return Ok(());
        };
        let cursor = crate::runtime_work::codex_timeline::turn_cursor(turn);
        let page = crate::runtime_work::codex_timeline::load_timeline_page(
            &self.codex_app_server,
            json!({}),
            thread,
            Some(&cursor),
            1,
            false,
            false,
        );
        #[cfg(test)]
        let page = match self.transcript_test_workers.clone() {
            Some(workers) => {
                crate::runtime_work::transcript_work::with_test_workers(workers, page).await
            }
            None => page.await,
        };
        #[cfg(not(test))]
        let page = page.await;
        let page = page.map_err(|error| {
            AppIpcError::new(
                "command_recovery_unavailable",
                format!("Native command history could not be verified: {error}"),
            )
        })?;
        let native = page.thread["turns"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|native| native["id"] == *turn);
        let outcome = match native {
            Some(native) if native["timelineCompleted"] == true => {
                match native["status"].as_str() {
                    Some("completed") => CommandState::Settled,
                    Some("interrupted" | "cancelled") => CommandState::Cancelled,
                    Some("failed") => CommandState::Failed,
                    _ => CommandState::RecoveryRequired,
                }
            }
            _ if self
                .active_codex_turn(task)
                .is_some_and(|active| active.thread_id == *thread && active.turn_id == *turn) =>
            {
                CommandState::Started
            }
            _ => CommandState::RecoveryRequired,
        };
        if outcome == CommandState::RecoveryRequired {
            return Ok(());
        }
        let _operation = self.turn_queue_operation.lock().await;
        self.persist_reconciled_command(&command, outcome).await
    }

    pub(super) fn reconcile_shell_command<'a>(
        &'a self,
        turn: &'a SpawnTurnRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, AppIpcError>> + Send + 'a>>
    {
        // Recovered pipeline progress can schedule the next handoff through this same path.
        Box::pin(async move {
            if !(turn.runtime == "acp" || is_claude_runtime(&turn.runtime)) {
                return Ok(false);
            }
            let Some(incoming) = RuntimeCommand::from_turn(turn, CommandState::Queued)? else {
                return Ok(false);
            };
            let _operation = self.turn_queue_operation.lock().await;
            let Some(command) = self
                .command_journal
                .lock()
                .expect("command journal poisoned")
                .get(&incoming.key())
                .cloned()
            else {
                return Ok(false);
            };
            command.validate_replay(&incoming)?;
            if command.is_owner_abandoned()
                || !matches!(
                    command.state,
                    CommandState::RecoveryRequired
                        | CommandState::Settled
                        | CommandState::Failed
                        | CommandState::Cancelled
                )
            {
                return Ok(false);
            }
            let task = &turn.local_task_id;
            let request = &turn.request;
            if let Some(edit) = &command.turn.claude_edit {
                let replacement = self
                    .store
                    .shell_turn_replacement(task, &edit.source_turn)
                    .map_err(|error| {
                        AppIpcError::new("runtime_storage_unavailable", error.to_string())
                    })?;
                if replacement.as_deref() != Some(request.subtask_id.as_str()) {
                    return Ok(false);
                }
            }
            let Some(outcome) = self
                .store
                .portable_turn(task, &request.subtask_id)
                .ok()
                .flatten()
                .as_ref()
                .and_then(shell_terminal_outcome)
            else {
                return Ok(false);
            };
            if let Some(settlement) =
                super::turn_settlement::TurnSettlement::from_outcome(Ok(&outcome))
            {
                self.reconcile_shell_task(task, request, &outcome, settlement)?;
            }
            self.persist_reconciled_command(&command, CommandState::from_execution(&outcome))
                .await?;
            Ok(true)
        })
    }

    fn reconcile_shell_task(
        &self,
        task: &str,
        request: &ExecutionRequest,
        outcome: &ExecutionOutcome,
        settlement: super::turn_settlement::TurnSettlement,
    ) -> Result<(), AppIpcError> {
        use super::personal_pipeline::{current_pipeline_stage, is_pipeline_turn};
        if self.is_active_local_task(task) {
            return Ok(());
        }
        let pipeline = is_pipeline_turn(request);
        let owns_stage = pipeline
            && self
                .store
                .read_task(task, |link| current_pipeline_stage(link, request))
                == Some(true);
        if owns_stage && self.settle_personal_pipeline(task, request, outcome) {
            return Ok(());
        }

        let command_id = request.extra.get("runtime_command_id");
        let mut settled = false;
        let updated = self.store.settle_task(
            task,
            |link| {
                let saved = &link.runtime_handle["executionRequest"];
                // The task may already have advanced to another command or been closed by the owner.
                settled = !matches!(
                    link.status.as_str(),
                    "done" | "failed" | "archived" | "cancelled"
                ) && (if pipeline {
                    super::personal_pipeline::finished_pipeline_stage(link, request)
                } else {
                    command_id.is_some() && saved.get("runtime_command_id") == command_id
                });
                if !settled {
                    return (false, None);
                }
                super::execution_control::apply_shell_terminal_state(link, settlement.status);
                (
                    false,
                    super::stand_in_task_results::stage_stand_in_completion_outbox(
                        link,
                        settlement.status,
                    ),
                )
            },
            || (),
        );
        if settled {
            if updated.is_none() {
                return Err(AppIpcError::new(
                    "command_recovery_unavailable",
                    "Could not save the recovered task result",
                ));
            }
            self.project_persisted_task_status_now(task);
            settlement.deliver(self, task, request);
        }
        Ok(())
    }

    async fn persist_reconciled_command(
        &self,
        command: &RuntimeCommand,
        outcome: CommandState,
    ) -> Result<(), AppIpcError> {
        let previous = {
            let mut commands = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            let Some(current) = commands.get_mut(&command.key()) else {
                return Ok(());
            };
            if current.state != CommandState::RecoveryRequired
                || current.is_owner_abandoned()
                || current.fingerprint != command.fingerprint
            {
                return Ok(());
            }
            let previous = current.clone();
            current.state = outcome;
            if current.state != CommandState::Started {
                current.retire_request();
            }
            previous
        };
        self.persist_changed_command_locked(previous).await
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn finish_prepared_command(
        &self,
        turn: &SpawnTurnRequest,
        state: CommandState,
    ) {
        if turn.request.extra.contains_key(quota_recovery::MARKER) {
            self.finish_quota_command(turn).await;
            return;
        }
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        self.take_issue_grant_preparation(turn);
        let owner = turn.reservation_owner();
        let still_owns_reservation = self
            .with_reservation_owner(&turn.local_task_id, owner, || ())
            .is_some();
        if (still_owns_reservation || owner.is_none())
            && self
                .active_local_executions
                .lock()
                .expect("active execution map poisoned")
                .contains_key(&turn.local_task_id)
        {
            return;
        }
        let cancelled_resume = state == CommandState::Cancelled
            && owner.is_some()
            && still_owns_reservation
            && turn.request.extra.get(stand_in_subagents::RESUME_MARKER)
                == Some(&Value::Bool(true));
        let settlement =
            cancelled_resume.then(|| self.settle_unlaunched_resume(&turn.local_task_id));
        if let Ok(Some(id)) = command_id(turn) {
            let previous = {
                let mut commands = self
                    .command_journal
                    .lock()
                    .expect("command journal poisoned");
                if let Some(command) = commands.get_mut(&key(&turn.local_task_id, &id)) {
                    if command.turn.reservation_owner() == owner {
                        // Restored bindings use generation zero until this attempt launches.
                        // finish() preserves any binding already owned by a running generation.
                        let previous = command.clone();
                        command.finish(None, state).then_some(previous)
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(previous) = previous {
                if let Err(error) = self.persist_changed_command_locked(previous).await {
                    log_executor_event(
                        "prepared command result persistence failed",
                        &[("code", error.code)],
                    );
                }
            }
        }
        self.finish_owned_scheduled_turn_locked(&turn.local_task_id, owner, operation)
            .await;
        match settlement {
            Some(Ok(projection)) => {
                if let Some(projection) = projection {
                    self.project_cancelled_resume(&turn.local_task_id, projection)
                        .await;
                }
                emit_runtime_work_changed(&self.event_tx, &self.device_id, &turn.local_task_id);
            }
            Some(Err(())) => log_executor_event(
                "cancelled subagent resume settlement persistence failed",
                &[("task_id", turn.local_task_id.clone())],
            ),
            None => {}
        }
        self.wake_message_sequence(&turn.local_task_id);
    }
}

impl CommandState {
    pub(super) fn from_execution(outcome: &ExecutionOutcome) -> Self {
        match outcome {
            ExecutionOutcome::Completed { .. } => Self::Settled,
            ExecutionOutcome::WaitingForUserInput { .. } => Self::AwaitingUser,
            ExecutionOutcome::Cancelled { .. } => Self::Cancelled,
            ExecutionOutcome::Failed { .. } => Self::Failed,
            ExecutionOutcome::Running => Self::RecoveryRequired,
        }
    }
}

fn shell_terminal_outcome(receipt: &Value) -> Option<ExecutionOutcome> {
    let text = receipt["text"].as_str()?;
    match receipt["status"].as_str()? {
        "completed" => Some(ExecutionOutcome::Completed {
            content: text.to_owned(),
        }),
        "failed" => Some(ExecutionOutcome::Failed {
            message: "The native execution failed".into(),
        }),
        "cancelled" => Some(ExecutionOutcome::Cancelled {
            message: "The native execution was cancelled".into(),
        }),
        _ => None,
    }
}

#[cfg(test)]
#[path = "command_journal_tests.rs"]
mod tests;

#[path = "command_owner_resolution.rs"]
mod owner_resolution;
