//! Durable Automation runs enter the same DSH Router without waking a semantic model.
use super::stand_in::settings_error;
use super::*;
use crate::runtime_work::automations::{Automation, AutomationRun, ConversationMode};

#[derive(Clone, Copy)]
pub(super) enum ArrangementScope<'a> {
    All,
    Only(Option<&'a str>),
}

const SCOPED_SNAPSHOT_PREFIX: &str = "scoped:";

pub(super) fn active(run: &AutomationRun) -> bool {
    matches!(
        run.status,
        AutomationRunStatus::Pending | AutomationRunStatus::Running
    )
}

pub(super) fn memory_review(automation: &Automation) -> bool {
    automation.task_request["standInOwner"]["roleId"] == "@primary"
        && automation.task_request["standInCalendar"]["template"]
            == crate::runtime_work::automations::MEMORY_REVIEW_TEMPLATE
}

#[cfg(test)]
#[path = "stand_in_arrangements_tests.rs"]
pub(super) mod tests;

const ARRANGEMENT_RUN_COMMAND_PREFIX: &str = "arrangement-run:";

fn command_id(run: &AutomationRun) -> String {
    format!("{ARRANGEMENT_RUN_COMMAND_PREFIX}{}", run.id)
}

pub(super) fn arrangement_run_command(request: &ExecutionRequest) -> Option<&str> {
    arrangement_run_id(request.extra.get("runtime_command_id")?)
}

pub(super) fn arrangement_run_id(command: &Value) -> Option<&str> {
    command
        .as_str()?
        .strip_prefix(ARRANGEMENT_RUN_COMMAND_PREFIX)
}

fn arrangement_error(message: impl Into<String>) -> AppIpcError {
    AppIpcError::new("arrangement_changed", message)
}

// Only the isolated admission task can advance this run's phase. A queue write
// can outlive its caller, so a missing receipt after that point is inconclusive.
tokio::task_local! {
    static ARRANGEMENT_WRITE: (String, std::cell::Cell<bool>);
}

pub(super) fn note_command_write(key: &str) {
    let _ = ARRANGEMENT_WRITE.try_with(|(expected, started)| {
        if key == expected {
            started.set(true);
        }
    });
}

enum DispatchFailure {
    Rejected(AppIpcError),
    Unconfirmed(AppIpcError),
}

impl DispatchFailure {
    fn into_error(self) -> AppIpcError {
        match self {
            Self::Rejected(error) | Self::Unconfirmed(error) => error,
        }
    }
}

impl From<AppIpcError> for DispatchFailure {
    fn from(error: AppIpcError) -> Self {
        Self::Rejected(error)
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn arrangement_contexts(
        &self,
        store: &LocalTaskStore,
    ) -> Result<Vec<Value>, AppIpcError> {
        // Recover work already pending when discovery began. Settlement during
        // this pass already starts its own worker.
        let mut users: HashSet<_> = self
            .automation_store
            .pending_memory_evaluation_users()
            .map_err(arrangement_error)?
            .into_iter()
            .collect();
        let mut runs = self.automation_store.list_matching_runs(active);
        if let Err(error) =
            self.automation_store
                .coalesce_calendar_runs(&mut runs, chrono::Utc::now(), |run| {
                    self.has_arrangement_receipt(run)
                })
        {
            log_executor_event("Calendar backlog cleanup deferred", &[("error", error)]);
        }
        for run in runs.iter().filter(|run| active(run)) {
            if let Some(automation) = self.automation_store.get(&run.automation_id) {
                if memory_review(&automation)
                    && run.status == AutomationRunStatus::Pending
                    && !self.memory_review_run_has_work(store, run)?
                {
                    continue;
                }
                if automation.task_request["standInCalendar"].is_object()
                    && !memory_review(&automation)
                    && run.status == AutomationRunStatus::Pending
                    && run.trigger != "manual"
                {
                    self.admit_calendar_run(store, &automation, run)?;
                    continue;
                }
            }
            let user = run
                .coordination
                .as_ref()
                .map(|binding| binding.user_id)
                .or_else(|| {
                    self.automation_store
                        .get(&run.automation_id)
                        .and_then(|automation| {
                            automation.task_request["standInOwner"]["userId"].as_i64()
                        })
                });
            if let Some(user) = user.filter(|user| *user >= 0) {
                users.insert(user);
            }
        }
        let mut contexts = Vec::new();
        users.extend(
            store
                .unfinished_arrangement_users()
                .map_err(settings_error)?,
        );
        for user in users {
            let settings = store
                .personal_stand_in(user, &self.device_id)
                .map_err(settings_error)?;
            contexts.push(Self::arrangement_context(user, &settings));
        }
        Ok(contexts)
    }

    pub(super) fn arrangement_context(user: i64, settings: &Value) -> Value {
        json!({"id":format!("arrangements:{user}"),"revision":LocalTaskStore::arrangement_configuration_version(settings),"enabled":true,"needsProcessing":true})
    }

    pub(super) async fn arrangement_rpc(
        &self,
        store: &LocalTaskStore,
        user: i64,
        settings: &Value,
        method: &str,
        payload: &Value,
        scope: ArrangementScope<'_>,
    ) -> Result<Value, AppIpcError> {
        match method {
            "runtime.coordination.snapshot" => {
                self.arrangement_snapshot(store, user, settings, payload, scope)
                    .await
            }
            "runtime.coordination.commit" => {
                self.arrangement_commit(store, user, settings, payload, scope)
                    .await
            }
            _ => Err(AppIpcError::new(
                "method_not_found",
                "Unsupported arrangement operation",
            )),
        }
    }

    async fn arrangement_snapshot(
        &self,
        store: &LocalTaskStore,
        user: i64,
        settings: &Value,
        payload: &Value,
        scope: ArrangementScope<'_>,
    ) -> Result<Value, AppIpcError> {
        let revision = LocalTaskStore::arrangement_configuration_version(settings);
        if payload["revision"] != revision {
            return Err(arrangement_error("Arrangement settings changed"));
        }
        self.resume_pending_stand_in_evaluations(user)
            .map_err(arrangement_error)?;
        self.execute_arrangement_actions(store, user, settings, scope)
            .await?;
        let mut facts = Vec::new();
        let runs = match scope {
            ArrangementScope::All => self.automation_store.list_matching_runs(active),
            ArrangementScope::Only(run) => run
                .and_then(|id| self.automation_store.get_run(id))
                .filter(active)
                .into_iter()
                .collect(),
        };
        for run in runs {
            let owner = run
                .coordination
                .as_ref()
                .map(|binding| binding.user_id)
                .or_else(|| {
                    self.automation_store
                        .get(&run.automation_id)
                        .and_then(|a| a.task_request["standInOwner"]["userId"].as_i64())
                });
            if owner != Some(user) {
                continue;
            }
            if run.trigger != "manual"
                && self
                    .automation_store
                    .get(&run.automation_id)
                    .is_some_and(|a| {
                        a.task_request["standInCalendar"].is_object() && !memory_review(&a)
                    })
            {
                if run.status == AutomationRunStatus::Running {
                    self.reconcile_arrangement(&run).await?;
                }
                continue;
            }
            let Some(binding) = &run.coordination else {
                self.settle_arrangement(&run, AutomationRunStatus::NeedsAttention, None, Some("This older arrangement has no durable command receipt; review its original work before retrying".into()))?;
                continue;
            };
            if self.reconcile_arrangement(&run).await? {
                continue;
            }
            match self.current_arrangement(&run) {
                Ok(ref arrangement) if memory_review(arrangement)
                    && run.status == AutomationRunStatus::Pending
                    && !self.memory_review_run_has_work(store, &run)? => {}
                Ok(_) => facts.push(json!({"id":run.id,"userId":user,"roleId":binding.role_id,"automationId":run.automation_id,"automationVersion":binding.automation_version,"taskId":binding.task_id,"scheduledFor":run.scheduled_for})),
                Err(error) => self.settle_arrangement(&run, AutomationRunStatus::NeedsAttention, None, Some(error.message))?,
            }
        }
        facts.truncate(100);
        if facts.is_empty() {
            return Ok(json!({"skip":true}));
        }
        let nonce = uuid::Uuid::new_v4();
        let id = match scope {
            ArrangementScope::All => nonce.to_string(),
            ArrangementScope::Only(_) => format!("{SCOPED_SNAPSHOT_PREFIX}{nonce}"),
        };
        let now = chrono::Utc::now().to_rfc3339();
        let events: Vec<Value> = facts.iter().map(|run| json!({"id":run["id"],"kind":"schedule_due","arrangement":true,"sourceKey":run["automationId"],"receivedAt":run["scheduledFor"],"notBefore":run["scheduledFor"],"processingMode":"immediate"})).collect();
        let snapshot = json!({"id":id,"deviceId":self.device_id,"configurationVersion":revision,"runs":facts,"context":{"id":format!("arrangements:{user}"),"revision":revision,"enabled":true},"now":now,"events":events});
        store
            .save_arrangement_snapshot(user, &snapshot)
            .map_err(settings_error)?;
        Ok(json!({"id":id,"context":snapshot["context"],"now":now,"events":events}))
    }

    async fn arrangement_commit(
        &self,
        store: &LocalTaskStore,
        user: i64,
        settings: &Value,
        payload: &Value,
        scope: ArrangementScope<'_>,
    ) -> Result<Value, AppIpcError> {
        let id = payload["snapshotId"]
            .as_str()
            .ok_or_else(|| arrangement_error("Missing arrangement snapshot"))?;
        // The store also requires an exact match with the persisted snapshot.
        if matches!(scope, ArrangementScope::Only(_)) && !id.starts_with(SCOPED_SNAPSHOT_PREFIX) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Expected a scoped arrangement snapshot",
            ));
        }
        let digest = LocalTaskStore::coordination_event_version(payload);
        let actions = payload["actions"]
            .as_array()
            .ok_or_else(|| arrangement_error("Missing arrangement actions"))?;
        let receipt = store
            .commit_arrangement_route(user, &self.device_id, id, &digest, actions)
            .map_err(settings_error)?;
        self.execute_arrangement_actions(store, user, settings, scope)
            .await?;
        Ok(receipt)
    }

    pub(super) fn current_arrangement(
        &self,
        run: &AutomationRun,
    ) -> Result<Automation, AppIpcError> {
        let automation = self.arrangement_definition(run)?;
        if !self.allow_arrangement_dispatch(&automation, run)? {
            return Err(arrangement_error(
                "Scheduled occurrence is no longer eligible",
            ));
        }
        Ok(automation)
    }

    pub(super) fn allow_arrangement_dispatch(
        &self,
        automation: &Automation,
        run: &AutomationRun,
    ) -> Result<bool, AppIpcError> {
        self.automation_store
            .allow_calendar_dispatch(automation, run, chrono::Utc::now(), |candidate| {
                self.has_arrangement_receipt(candidate)
            })
            .map_err(|error| AppIpcError::new("calendar_store_error", error))
    }

    fn has_arrangement_receipt(&self, run: &AutomationRun) -> bool {
        run.coordination.as_ref().is_some_and(|binding| {
            let key = super::command_journal::key(&binding.task_id, &command_id(run));
            self.command_journal
                .lock()
                .expect("command journal poisoned")
                .contains_key(&key)
        })
    }

    pub(super) fn arrangement_definition(
        &self,
        run: &AutomationRun,
    ) -> Result<Automation, AppIpcError> {
        let binding = run
            .coordination
            .as_ref()
            .ok_or_else(|| arrangement_error("Missing durable arrangement identity"))?;
        let automation = self
            .automation_store
            .get(&run.automation_id)
            .ok_or_else(|| arrangement_error("The arrangement was cancelled"))?;
        if !automation.owns_arrangement(binding)
            || (!automation.enabled
                && run.trigger != "manual"
                && !matches!(
                    automation.schedule,
                    crate::runtime_work::automations::AutomationSchedule::OneTime { .. }
                ))
        {
            return Err(arrangement_error(
                "The arrangement changed or was paused before execution",
            ));
        }
        Ok(automation)
    }

    pub(super) fn settle_arrangement(
        &self,
        run: &AutomationRun,
        status: AutomationRunStatus,
        task: Option<String>,
        error: Option<String>,
    ) -> Result<(), AppIpcError> {
        self.record_arrangement_status(run, status, task, error, false)
    }

    fn record_arrangement_status(
        &self,
        run: &AutomationRun,
        status: AutomationRunStatus,
        task: Option<String>,
        error: Option<String>,
        settled_command: bool,
    ) -> Result<(), AppIpcError> {
        let enqueue_evaluation = (status == AutomationRunStatus::Succeeded
            || (status == AutomationRunStatus::NeedsAttention && settled_command))
            && self
                .automation_store
                .get(&run.automation_id)
                .is_some_and(|entry| memory_review(&entry));
        self.automation_store
            .settle_coordinated_run_with_evaluation(
                &run.id,
                status,
                task,
                error,
                enqueue_evaluation,
            )
            .map_err(arrangement_error)?;
        self.emit_automation_runs_changed(&run.automation_id, &run.id);
        if let Some(binding) = run.coordination.as_ref().filter(|_| enqueue_evaluation) {
            self.start_stand_in_ghost_evaluation(binding.user_id, &run.id);
        }
        Ok(())
    }

    fn admit_calendar_run(
        &self,
        store: &LocalTaskStore,
        automation: &Automation,
        run: &AutomationRun,
    ) -> Result<(), AppIpcError> {
        let Some(binding) = &run.coordination else {
            return self.queue_calendar_run(store, automation, run);
        };
        let calendar = self
            .automation_store
            .for_assistant_calendar(binding.user_id);
        if !calendar
            .calendar_intake_ready(run)
            .map_err(arrangement_error)?
        {
            return Ok(());
        }
        match self.queue_calendar_run(store, automation, run) {
            Ok(()) => calendar.acknowledge_calendar_intake(run),
            Err(error) => {
                log_executor_event("Calendar intake deferred", &[("code", error.code)]);
                calendar.defer_calendar_intake(run)
            }
        }
        .map_err(arrangement_error)
    }

    // The personal worker only receives arrangement snapshots for memory reviews.
    // Settle scheduled intake on the host without exposing additional actions.
    pub(super) fn enqueue_personal_calendar(
        &self,
        owner: i64,
        store: &LocalTaskStore,
    ) -> Result<(), AppIpcError> {
        let calendar = self.automation_store.for_assistant_calendar(owner);
        let Some(run) = calendar.next_calendar_intake().map_err(arrangement_error)? else {
            return Ok(());
        };
        if let Some(entry) = calendar.get(&run.automation_id) {
            return self.admit_calendar_run(store, &entry, &run);
        }
        calendar
            .acknowledge_calendar_intake(&run)
            .map_err(arrangement_error)
    }

    pub(super) async fn reconcile_personal_calendar(&self, owner: i64) -> Result<(), AppIpcError> {
        let calendar = self.automation_store.for_assistant_calendar(owner);
        let Some(run) = calendar
            .next_running_calendar()
            .map_err(arrangement_error)?
        else {
            return Ok(());
        };
        // Native recovery can read turn history. Never hold the intake gate across it.
        let receipt = match self.arrangement_receipt(&run).await {
            Ok(receipt)
                if matches!(
                    receipt["state"].as_str(),
                    Some("settled" | "failed" | "cancelled")
                ) =>
            {
                receipt
            }
            Ok(_) => return Ok(()),
            Err(error) => {
                log_executor_event(
                    "Calendar receipt reconciliation deferred",
                    &[("run_id", run.id), ("code", error.code)],
                );
                return Ok(());
            }
        };
        let gate = self.task_send_gate(&format!("stand-in-processing:{owner}"));
        let Ok(_guard) = gate.try_lock() else {
            return Ok(());
        };
        self.verify_local_stand_in_owner(owner)?;
        let Some(current) = self.automation_store.get_run(&run.id) else {
            return Ok(());
        };
        if current.status == AutomationRunStatus::Running
            && current.updated_at == run.updated_at
            && receipt["commandId"] == command_id(&current)
            && current.coordination.as_ref().is_some_and(|binding| {
                binding.user_id == owner && receipt["taskId"] == binding.task_id
            })
        {
            self.apply_arrangement_receipt(&current, Ok(receipt))?;
        }
        Ok(())
    }

    /// Query the original accepted command before re-reading mutable configuration.
    async fn arrangement_receipt(&self, run: &AutomationRun) -> Result<Value, AppIpcError> {
        let binding = run
            .coordination
            .as_ref()
            .ok_or_else(|| arrangement_error("Missing arrangement binding"))?;
        self.command_receipt(
            json!({"taskId":binding.task_id,"commandId":command_id(run),"userId":binding.user_id}),
        )
        .await
    }

    async fn reconcile_arrangement(&self, run: &AutomationRun) -> Result<bool, AppIpcError> {
        self.apply_arrangement_receipt(run, self.arrangement_receipt(run).await)
    }

    fn apply_arrangement_receipt(
        &self,
        run: &AutomationRun,
        receipt: Result<Value, AppIpcError>,
    ) -> Result<bool, AppIpcError> {
        let binding = run
            .coordination
            .as_ref()
            .ok_or_else(|| arrangement_error("Missing arrangement binding"))?;
        let receipt = match receipt {
            Ok(receipt) => receipt,
            Err(error)
                if error.code == "not_found" && run.status == AutomationRunStatus::Pending =>
            {
                return Ok(false)
            }
            Err(error) if error.code == "not_found" => {
                self.settle_arrangement(
                    run,
                    AutomationRunStatus::NeedsAttention,
                    Some(binding.task_id.clone()),
                    Some(
                        "Execution cannot be confirmed; inspect the original work before retrying"
                            .into(),
                    ),
                )?;
                return Ok(true);
            }
            Err(error) => return Err(error),
        };
        let (status, error) = match receipt["state"].as_str() {
            Some("awaiting_user") => (
                AutomationRunStatus::NeedsAttention,
                Some("The original work is waiting for your answer or approval".into()),
            ),
            Some("settled") => self.completed_arrangement_status(run, binding.user_id),
            Some("failed") => (
                AutomationRunStatus::Failed,
                Some("The scheduled command failed; inspect the original work".into()),
            ),
            Some("cancelled") => (
                AutomationRunStatus::Cancelled,
                Some("The scheduled command was cancelled".into()),
            ),
            Some("queued" | "dispatching" | "started") => (AutomationRunStatus::Running, None),
            _ => (
                AutomationRunStatus::NeedsAttention,
                Some("Execution is uncertain; inspect the original work before retrying".into()),
            ),
        };
        if run.status != status {
            self.record_arrangement_status(
                run,
                status,
                Some(binding.task_id.clone()),
                error,
                receipt["state"] == "settled",
            )?;
        }
        Ok(true)
    }

    fn completed_arrangement_status(
        &self,
        run: &AutomationRun,
        user: i64,
    ) -> (AutomationRunStatus, Option<String>) {
        if !self
            .automation_store
            .get(&run.automation_id)
            .is_some_and(|entry| memory_review(&entry))
        {
            return (AutomationRunStatus::Succeeded, None);
        }
        let unfinished = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(settings_error)
            .and_then(|store| {
                self.unfinished_training_connections(
                    &store,
                    user,
                    run.scheduled_for.timestamp_millis(),
                )
            });
        let error = match unfinished {
            Ok(0) => return (AutomationRunStatus::Succeeded, None),
            Ok(count) => format!("Memory review did not finish reading {count} connected sources"),
            Err(error) => format!("Could not verify memory review coverage ({})", error.code),
        };
        (AutomationRunStatus::NeedsAttention, Some(error))
    }

    async fn execute_arrangement_actions(
        &self,
        store: &LocalTaskStore,
        user: i64,
        settings: &Value,
        scope: ArrangementScope<'_>,
    ) -> Result<(), AppIpcError> {
        let actions = match scope {
            ArrangementScope::All => store
                .pending_stand_in_actions(user)
                .map_err(settings_error)?,
            ArrangementScope::Only(None) => return Ok(()),
            ArrangementScope::Only(Some(run)) => store
                .pending_arrangement_action(
                    user,
                    run,
                    &LocalTaskStore::arrangement_configuration_version(settings),
                )
                .map_err(settings_error)?
                .into_iter()
                .collect(),
        };
        for mut action in actions
            .into_iter()
            .filter(|row| row["kind"] == "run_arrangement")
        {
            let Some(run) = action["arguments"]["runId"]
                .as_str()
                .and_then(|id| self.automation_store.get_run(id))
                .filter(|run| {
                    run.coordination
                        .as_ref()
                        .is_some_and(|binding| binding.user_id == user)
                })
            else {
                action["status"] = json!("cancelled");
                action["error"] = json!({"code":"arrangement_missing","message":"The original arrangement run is no longer available"});
                store
                    .save_stand_in_action(user, &action)
                    .map_err(settings_error)?;
                continue;
            };
            if !active(&run) {
                action["status"] = json!("succeeded");
            } else {
                let gate =
                    self.task_send_gate(&format!("automation-operation:{}", run.automation_id));
                let _guard = gate.lock().await;
                if self.reconcile_arrangement(&run).await? {
                    action["status"] = json!("succeeded");
                } else if action["arguments"]["configurationVersion"]
                    != LocalTaskStore::arrangement_configuration_version(settings)
                {
                    action["status"] = json!("cancelled");
                } else {
                    match self.dispatch_arrangement(&run, settings).await {
                        Ok(()) => action["status"] = json!("succeeded"),
                        Err(error) => {
                            action["status"] = json!("failed");
                            action["error"] = json!({"code":error.code,"message":error.message});
                        }
                    }
                }
            }
            store
                .save_stand_in_action(user, &action)
                .map_err(settings_error)?;
        }
        Ok(())
    }

    // Older dispatches could fail before updating the run, leaving a claimed
    // calendar event pending forever. Never replay work to establish its state.
    pub(super) fn recover_pending_calendar_claim(
        &self,
        run: &AutomationRun,
        user: i64,
    ) -> Result<bool, AppIpcError> {
        let Some(binding) = run.coordination.as_ref().filter(|b| b.user_id == user) else {
            return Ok(false);
        };
        let gate = self.task_send_gate_for_canonical_id(&format!(
            "automation-operation:{}",
            run.automation_id
        ));
        let Ok(_guard) = gate.try_lock_owned() else {
            return Ok(false);
        };
        if !self
            .automation_store
            .get_run(&run.id)
            .is_some_and(|r| r.status == AutomationRunStatus::Pending)
        {
            return Ok(false);
        }
        let key = super::command_journal::key(&binding.task_id, &command_id(run));
        let receipt = {
            let journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            match journal.get(&key) {
                Some(command)
                    if command
                        .turn
                        .request
                        .extra
                        .get("user_id")
                        .and_then(Value::as_i64)
                        == Some(user)
                        && (command.request_retired() || command.is_owner_abandoned()) =>
                {
                    Some(command.receipt())
                }
                Some(_) => return Ok(false),
                None => None,
            }
        };
        if let Some(receipt) = receipt {
            self.apply_arrangement_receipt(run, Ok(receipt))?;
        } else if let Some(reason) = self.calendar_start_rejection(run, &binding.task_id) {
            self.settle_arrangement(
                run,
                AutomationRunStatus::NeedsAttention,
                None,
                Some(reason.into()),
            )?;
        } else {
            return Ok(false);
        }
        log_executor_event(
            "Recovered pending calendar claim",
            &[("run_id", run.id.clone())],
        );
        Ok(self
            .automation_store
            .get_run(&run.id)
            .is_some_and(|r| self.calendar_claim_released(&r, user)))
    }

    fn calendar_start_rejection(&self, run: &AutomationRun, task: &str) -> Option<&'static str> {
        if !matches!(run.conversation_mode, Some(ConversationMode::Independent)) {
            return None;
        }
        // Archiving changes the task status but retains its startup diagnostic.
        // Only definite pre-admission errors prove that no queue write was attempted.
        let reason = self.store.read_loaded_retained_task(task, |link| {
            let handle = &link.runtime_handle;
            let schedule = &handle["executionRequest"]["standInSchedule"];
            if link.running
                || !matches!(link.status.as_str(), "failed" | "archived")
                || runtime_session_id_from_link(link).is_some()
                || !Self::matches_schedule_binding(run, schedule, task)
            {
                return None;
            }
            match handle["startupFailure"]["code"].as_str()? {
                "runtime_schedule_capacity" => Some(
                    "Scheduled work could not start because execution capacity was unavailable",
                ),
                "RUNNER_MODEL_UNAVAILABLE" => Some(
                    "Scheduled work could not start because the selected model was unavailable",
                ),
                _ => None,
            }
        })??;
        (!self.is_busy_for_message_sequence(task)).then_some(reason)
    }

    pub(super) fn calendar_claim_released(&self, run: &AutomationRun, user: i64) -> bool {
        if active(run) {
            return false;
        }
        // A rejected admission has no task. Once admission was attempted, require
        // a final receipt or an explicit owner disposition before releasing the claim.
        if run.status != AutomationRunStatus::NeedsAttention || run.task_id.is_none() {
            return true;
        }
        let Some(binding) = run.coordination.as_ref().filter(|b| b.user_id == user) else {
            return false;
        };
        let key = super::command_journal::key(&binding.task_id, &command_id(run));
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&key)
            .is_some_and(|command| {
                command
                    .turn
                    .request
                    .extra
                    .get("user_id")
                    .and_then(Value::as_i64)
                    == Some(user)
                    && (command.request_retired() || command.is_owner_abandoned())
            })
    }

    pub(super) async fn dispatch_arrangement(
        &self,
        run: &AutomationRun,
        settings: &Value,
    ) -> Result<(), AppIpcError> {
        let result = self.try_dispatch_arrangement(run, settings).await;
        self.finish_arrangement_dispatch(run, result, self.arrangement_receipt(run).await)
    }

    fn finish_arrangement_dispatch(
        &self,
        run: &AutomationRun,
        result: Result<(), DispatchFailure>,
        receipt: Result<Value, AppIpcError>,
    ) -> Result<(), AppIpcError> {
        // A native acceptance may precede an IPC failure.
        let confirmed = self.apply_arrangement_receipt(run, receipt);
        if !matches!(confirmed, Ok(false)) {
            return result
                .map_err(DispatchFailure::into_error)
                .and(confirmed.map(|_| ()));
        }
        let uncertain = !matches!(result, Err(DispatchFailure::Rejected(_)));
        let task = run
            .coordination
            .as_ref()
            .filter(|_| uncertain)
            .map(|b| b.task_id.clone());
        let error = result
            .err()
            .map(DispatchFailure::into_error)
            .unwrap_or_else(|| arrangement_error("The scheduled command has no durable receipt"));
        self.settle_arrangement(
            run,
            AutomationRunStatus::NeedsAttention,
            task,
            Some(error.message.clone()),
        )?;
        Err(error)
    }

    async fn try_dispatch_arrangement(
        &self,
        run: &AutomationRun,
        settings: &Value,
    ) -> Result<(), DispatchFailure> {
        let automation = self.current_arrangement(run)?;
        let binding = run
            .coordination
            .as_ref()
            .ok_or_else(|| arrangement_error("Missing arrangement binding"))?;
        let mut payload = match automation.conversation_mode {
            ConversationMode::Independent => automation.task_payload.clone(),
            ConversationMode::ContinueThread => automation
                .continuation_payload
                .clone()
                .unwrap_or_else(|| automation.task_payload.clone()),
        };
        payload["taskId"] = json!(binding.task_id);
        payload["message"] = json!(automation.prompt);
        payload["commandId"] = json!(command_id(run));
        payload["clientUserMessageId"] = json!(command_id(run));
        let (mut payload, ask_before_act) =
            self.prepare_stand_in_schedule(&automation, payload).await?;
        super::automation_rpc::add_automation_context(
            &mut payload,
            &automation.id,
            &run.id,
            run.scheduled_for,
        );
        payload["executionRequest"]["standInSchedule"] = json!({"id":automation.id,"version":automation.version,"runId":run.id,"scheduledFor":run.scheduled_for,"userId":binding.user_id,"roleId":binding.role_id,"settingsVersion":settings["version"],"manual":run.trigger=="manual","claimedOneTime":matches!(automation.schedule, crate::runtime_work::automations::AutomationSchedule::OneTime { .. }),"continuation":matches!(automation.conversation_mode,ConversationMode::ContinueThread),"askBeforeAct":ask_before_act});
        let response = self.admit_arrangement(automation, payload).await?;
        if response["accepted"] == false || response["success"] == false {
            return Err(arrangement_error("The scheduled command was rejected").into());
        }
        Ok(())
    }

    async fn admit_arrangement(
        &self,
        automation: Automation,
        mut payload: Value,
    ) -> Result<Value, DispatchFailure> {
        // Account and model validation cannot have submitted a command.
        let independent = matches!(automation.conversation_mode, ConversationMode::Independent);
        let grant = if independent && payload["runtime"].as_str().is_some_and(is_claude_runtime) {
            use super::stand_in_task_permissions::InitialStandInPermissions;
            use crate::protocol::{StandInCommandApproval, StandInTaskPermissions};
            let account = self
                .verified_schedule_account(&automation)
                .await?
                .ok_or_else(|| {
                    arrangement_error("Create a new arrangement using this signed-in account")
                })?;
            let connection = self
                .verified_grant_connection()
                .await?
                .filter(|connection| {
                    super::turns::ControlAccountScope::from_connection(connection).as_ref()
                        == Some(&account)
                })
                .ok_or_else(|| arrangement_error("The arrangement model account changed"))?;
            super::providers::bind_scheduled_model(&mut payload, &connection)
                .map_err(arrangement_error)?;
            Some(InitialStandInPermissions {
                permissions: StandInTaskPermissions {
                    command_approval: Some(StandInCommandApproval::Manual),
                    ..Default::default()
                },
                account: Some(account),
                source: None,
            })
        } else {
            None
        };
        let key = super::command_journal::key(
            payload["taskId"]
                .as_str()
                .ok_or_else(|| arrangement_error("Missing task ID"))?,
            payload["commandId"]
                .as_str()
                .ok_or_else(|| arrangement_error("Missing command ID"))?,
        );
        let handler = self.clone();
        super::dispatch::isolated_admission(move || {
            ARRANGEMENT_WRITE.scope((key, std::cell::Cell::new(false)), async move {
                let result = if independent {
                    handler
                        .create_task_with_initial_permissions(
                            payload,
                            super::tasks::TaskStartInput::Other,
                            grant,
                            None,
                        )
                        .await
                } else {
                    handler.send_message_from_event(payload).await
                };
                Ok(result.map_err(|error| {
                    if ARRANGEMENT_WRITE.with(|(_, started)| started.get()) {
                        DispatchFailure::Unconfirmed(error)
                    } else {
                        DispatchFailure::Rejected(error)
                    }
                }))
            })
        })
        .await
        .map_err(DispatchFailure::Unconfirmed)?
    }
}
