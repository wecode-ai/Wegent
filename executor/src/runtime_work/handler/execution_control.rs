// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::stand_in_outcome::Outcome;
use super::stand_in_task_results::{stage_stand_in_completion_outbox, StandInCompletion};
use super::*;

const ACTIVE_TURN_STOP_POLL_INTERVAL: Duration = Duration::from_millis(10);

#[cfg(test)]
#[path = "preparation_cancellation_tests.rs"]
mod preparation_cancellation_tests;

enum ActiveTurnStopState {
    Missing,
    Pending,
    Stopped,
}

pub(super) struct CodexTaskCompletion<'a> {
    pub(super) status: &'a str,
    pub(super) aborted_handoff_first_turn: bool,
    pub(super) recovered: bool,
    pub(super) parent_turn: Option<&'a str>,
}

pub(super) struct LocalExecutionReconciliationGuard {
    execution_id: Option<u64>,
    codex_turn_id: Option<String>,
    native_revision: Option<String>,
    native_turn_id: Option<String>,
    thread_id: Option<String>,
}

fn request_execution_stop(control: &mut ActiveLocalExecution) {
    if control.stop_requested {
        return;
    }
    let (spent_cancel, spent_cancel_rx) = oneshot::channel();
    drop(spent_cancel_rx);
    let cancel = std::mem::replace(&mut control.cancel, spent_cancel);
    control.stop_requested = true;
    let _ = cancel.send(());
}

pub(super) fn settle_local_execution_link(
    link: &mut RuntimeTaskLink,
    thread_id: Option<String>,
    status: &str,
) {
    if apply_terminal_execution_state(link, thread_id, status) {
        clear_runtime_handle_messages(link);
    }
}

pub(super) fn apply_terminal_execution_state(
    link: &mut RuntimeTaskLink,
    thread_id: Option<String>,
    status: &str,
) -> bool {
    if thread_id.is_some() {
        link.thread_id = thread_id;
    }
    link.updated_at = now_ms();
    link.completed_at = Some(link.updated_at);
    link.status = status.to_owned();
    link.interaction_status = None;
    crate::runtime_work::lifecycle::settle_native_execution(
        link,
        match status {
            "done" => "succeeded",
            "failed" => "failed",
            _ => "cancelled",
        },
    );
    apply_local_execution_state(link, false, None);
    link.thread_id.is_some() && !link.has_platform_history()
}

pub(super) fn apply_shell_terminal_state(link: &mut RuntimeTaskLink, status: &str) {
    link.updated_at = now_ms();
    link.completed_at = Some(link.updated_at);
    link.status = status.to_owned();
    if status != "done"
        || link.interaction_status.as_deref() != Some(INTERACTION_AWAITING_USER_REPLY)
    {
        link.interaction_status = None;
    }
    crate::runtime_work::lifecycle::settle_native_execution(
        link,
        match status {
            "done" => "succeeded",
            "failed" => "failed",
            _ => "cancelled",
        },
    );
    apply_local_execution_state(link, false, None);
}

fn complete_local_execution_link(
    link: &mut RuntimeTaskLink,
    thread_id: Option<String>,
    status: &str,
) -> bool {
    if thread_id.is_some() {
        link.thread_id = thread_id;
    }
    if let Some(state) = crate::runtime_work::lifecycle::native_execution_state(link) {
        if status == "done" || state.request_turn_id.is_some() {
            crate::runtime_work::lifecycle::project_native_execution(link, &state);
            return false;
        }
    }
    if status != "running" {
        crate::runtime_work::lifecycle::settle_native_execution(
            link,
            match status {
                "done" => "succeeded",
                "failed" => "failed",
                _ => "cancelled",
            },
        );
    }
    link.updated_at = now_ms();
    if status != "running" {
        link.completed_at = Some(link.updated_at);
        link.status = status.to_owned();
        if status != "done"
            || link.interaction_status.as_deref() != Some(INTERACTION_AWAITING_USER_REPLY)
        {
            link.interaction_status = None;
        }
    }
    apply_local_execution_state(link, status == "running", None);
    link.thread_id.is_some() && !link.has_platform_history()
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn stop_preparing_turn_before_send_gate(
        &self,
        task_id: &str,
        role_attempt: Option<u64>,
        client_user_message_id: Option<&str>,
    ) -> Result<bool, AppIpcError> {
        let (owner, recheck) = {
            let mut preparing = self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned");
            let Some(preparation) = preparing.get_mut(task_id) else {
                return Ok(false);
            };
            if client_user_message_id.is_some()
                && preparation.client_user_message_id.as_deref() != client_user_message_id
            {
                return Ok(false);
            }
            self.check_role_stop_attempt(task_id, role_attempt)?;
            let mut active = self
                .active_local_executions
                .lock()
                .expect("active local execution map poisoned");
            preparation.cancellation_requested = true;
            if let Some(control) = active.get_mut(task_id).filter(|control| {
                client_user_message_id.is_none_or(|id| {
                    control.request.as_ref().and_then(|request| {
                        request
                            .extra
                            .get("client_user_message_id")
                            .and_then(Value::as_str)
                    }) == Some(id)
                })
            }) {
                request_execution_stop(control);
            }
            (
                preparation.owner_request.clone(),
                preparation.quota_recheck.clone(),
            )
        };
        if let Some(recheck) = recheck {
            self.cancel_reserved_quota_recheck(&recheck).await?;
        }
        if let Some(owner) = owner {
            self.cancel_stand_in_owner_request(task_id, &owner)?;
        }
        Ok(true)
    }

    /// Allocate the generation and cancellation channel before calling the Shell binding.
    /// The same guard commits the journal and wakes the queue for every delivery protocol.
    pub(super) fn register_shell_turn(
        &self,
        shell: PreparedShell<'_>,
    ) -> impl FnOnce() + Send + '_ {
        let PreparedShell {
            provider_turn_id,
            session,
            journal_session,
            command: command_id,
            reservation_owner,
            platform: platform_task,
            run: prepare,
        } = shell;
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (stopped_tx, stopped_rx) = oneshot::channel();
        let platform_task = platform_task.map(|task| (journal_session.clone(), task));
        let observed_at = super::robot_queue_rpc::next_runtime_status_observation();
        let (generation, link) = self.register_execution(
            session.to_owned(),
            cancel_tx,
            stopped_rx,
            platform_task,
            provider_turn_id,
        );
        let guard = Arc::new(ScheduledTurnGuard::new(
            self.clone(),
            journal_session,
            generation,
            command_id,
            reservation_owner,
        ));
        let auth = crate::plugin_account_auth::broker::chat::bind(&session);
        let run = prepare(generation, cancel_rx, guard.clone());
        move || {
            // SQLite projection runs after admission releases its locks. Its
            // observation was reserved while this generation was registered.
            if let Some(link) = link {
                self.project_runtime_link_status_at(&link, observed_at);
            }
            tokio::spawn(async move {
                let _stopped = StoppedTurnGuard::new(stopped_tx);
                run.await;
                drop(auth);
                drop(guard);
            });
        }
    }

    pub(super) fn start_local_task_execution(
        &self,
        local_task_id: String,
        cancel: oneshot::Sender<()>,
        stopped: oneshot::Receiver<()>,
    ) -> u64 {
        let (generation, link) =
            self.register_execution(local_task_id, cancel, stopped, None, None);
        if let Some(link) = link {
            self.project_runtime_link_status_now(&link);
        }
        generation
    }

    fn register_execution(
        &self,
        local_task_id: String,
        cancel: oneshot::Sender<()>,
        stopped: oneshot::Receiver<()>,
        platform_task: Option<(
            String,
            Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>,
        )>,
        provider_turn_id: Option<String>,
    ) -> (u64, Option<RuntimeTaskLink>) {
        let execution_id = self.next_execution_id.fetch_add(1, Ordering::Relaxed);
        let control = ActiveLocalExecution {
            provider_turn_id: provider_turn_id.clone(),
            delegation: None,
            platform_task,
            execution_id,
            request: None,
            generated_user_start: None,
            stop_requested: false,
            stop_acknowledged: false,
            cancel,
            stopped,
            claude_approvals: HashMap::new(),
            codex_turn: None,
            native_turn_settled: false,
            settled: watch::channel(()).0,
            running_commands: Arc::default(),
        };
        let previous = {
            let mut active = self
                .active_local_executions
                .lock()
                .expect("active local execution map lock should not be poisoned");
            active
                .insert(local_task_id.clone(), control)
                .map(|mut previous| {
                    previous.codex_turn.take();
                    previous
                })
        };
        if let Some(previous) = previous {
            let _ = previous.cancel.send(());
        }
        let mut projection = None;
        let updated = self.store.update_task_metadata(&local_task_id, |link| {
            if link.runtime != "codex" {
                super::lifecycle::clear_preparation_failure(link);
            }
            if let Some(id) = provider_turn_id.as_deref().filter(|id| !id.is_empty()) {
                link.runtime_handle["lastTurnId"] = json!(id);
            }
            crate::runtime_work::lifecycle::begin_native_request(link);
            apply_local_execution_state(link, true, None);
            // The ordering timestamp can be ahead of the wall clock on rapid
            // follow-ups. Time the run with the same clock used at completion.
            let started_at = now_ms();
            let activity_at =
                started_at.max(link.updated_at.max(link.recency_at).saturating_add(1));
            link.updated_at = activity_at;
            link.recency_at = activity_at;
            crate::runtime_work::stand_in_report::start(link, started_at);
            link.completed_at = None;
            // Status projection needs the execution metadata, never prior prompts.
            projection = Some(link.navigation_snapshot());
        });
        (execution_id, updated.and(projection))
    }

    pub(super) fn finish_local_task_execution(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) -> bool {
        {
            let mut active = self
                .active_local_executions
                .lock()
                .expect("active local execution map lock should not be poisoned");
            let Some(control) = active.get(local_task_id) else {
                return false;
            };
            if control.execution_id != execution_id {
                return false;
            }
            active.remove(local_task_id);
        }
        true
    }

    pub(super) fn is_current_local_task_execution(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) -> bool {
        self.current_execution_guard(local_task_id, execution_id)
            .is_some()
    }

    fn current_execution_guard(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) -> Option<std::sync::MutexGuard<'_, HashMap<String, ActiveLocalExecution>>> {
        let active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        (active.get(local_task_id)?.execution_id == execution_id).then_some(active)
    }

    pub(super) fn with_current_local_task_execution<T>(
        &self,
        local_task_id: &str,
        execution_id: u64,
        operation: impl FnOnce() -> T,
    ) -> Option<T> {
        let _active = self.current_execution_guard(local_task_id, execution_id)?;
        Some(operation())
    }

    pub(super) fn update_current_execution_task(
        &self,
        local_task_id: &str,
        execution_id: u64,
        update: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        // Match settlement's lock order. Release the execution claim before persistence
        // and telemetry, while the index still serializes task updates.
        let active = self.current_execution_guard(local_task_id, execution_id)?;
        self.store.update_task(local_task_id, |link| {
            update(link);
            drop(active);
        })
    }

    pub(super) fn is_local_task_execution_accepting_notifications(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) -> bool {
        self.active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(local_task_id)
            .is_some_and(|control| control.execution_id == execution_id && !control.stop_requested)
    }

    pub(super) fn request_active_turn_stop(&self, local_task_id: &str) -> bool {
        self.request_turn_stop(local_task_id, None)
    }

    pub(super) fn request_execution_generation_stop(
        &self,
        local_task_id: &str,
        generation: u64,
    ) -> bool {
        self.request_turn_stop(local_task_id, Some(generation))
    }

    fn request_turn_stop(&self, local_task_id: &str, generation: Option<u64>) -> bool {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(control) = active.get_mut(local_task_id) else {
            return false;
        };
        if generation.is_some_and(|id| id != control.execution_id) {
            return false;
        }
        request_execution_stop(control);
        true
    }

    pub(super) fn force_settle_local_task_execution(
        &self,
        local_task_id: &str,
        thread_id: Option<String>,
        status: &str,
        reason: &str,
    ) -> bool {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(control) = active.get_mut(local_task_id) else {
            return false;
        };
        request_execution_stop(control);
        if !self.finish_claimed_local_task(
            local_task_id,
            active,
            status,
            Outcome::Unknown,
            |link| apply_terminal_execution_state(link, thread_id.clone(), status),
        ) {
            return false;
        }
        log_settled_local_execution(local_task_id, status, reason);
        true
    }

    pub(super) fn settle_cancelled_idle_task(
        &self,
        local_task_id: &str,
        thread_id: Option<String>,
    ) -> bool {
        let settled = self
            .store
            .settle_task(
                local_task_id,
                |link| {
                    let clear_messages =
                        apply_terminal_execution_state(link, thread_id.clone(), "cancelled");
                    (
                        clear_messages,
                        stage_stand_in_completion_outbox(link, "cancelled"),
                    )
                },
                || (),
            )
            .is_some();
        if settled {
            self.project_persisted_task_status_now(local_task_id);
            self.schedule_worktree_prune();
            log_settled_local_execution(local_task_id, "cancelled", "cancel_before_executor_start");
        }
        settled
    }

    pub(super) fn local_execution_reconciliation_guard(
        &self,
        task_id: &str,
    ) -> Option<LocalExecutionReconciliationGuard> {
        let active = self.active_local_executions.lock().ok()?;
        let control = active.get(task_id);
        self.store
            .read_task(task_id, |link| LocalExecutionReconciliationGuard {
                execution_id: control.map(|control| control.execution_id),
                codex_turn_id: control
                    .and_then(|control| control.codex_turn.as_ref())
                    .map(|turn| turn.turn.turn_id.clone()),
                native_revision: crate::runtime_work::lifecycle::native_execution_state(link)
                    .map(|state| state.revision),
                native_turn_id: crate::runtime_work::lifecycle::native_execution_state(link)
                    .and_then(|state| state.turn_id.or(state.latest_turn_id)),
                thread_id: link.thread_id.clone(),
            })
    }

    pub(super) fn reconcile_terminal_local_execution(
        &self,
        task_id: &str,
        thread_id: &str,
        status: &str,
        reason: &str,
        expected: &LocalExecutionReconciliationGuard,
        confirmed_turn_id: &str,
    ) -> bool {
        if expected
            .native_turn_id
            .as_deref()
            .is_some_and(|id| id != confirmed_turn_id)
            || expected
                .codex_turn_id
                .as_deref()
                .is_some_and(|id| id != confirmed_turn_id)
        {
            return false;
        }
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let control = active.get(task_id);
        if control.map(|control| control.execution_id) != expected.execution_id
            || control
                .and_then(|control| control.codex_turn.as_ref())
                .map(|turn| &turn.turn.turn_id)
                != expected.codex_turn_id.as_ref()
        {
            return false;
        }
        let settled_status = std::cell::Cell::new(None);
        let updated = self.store.settle_task(
            task_id,
            |link| {
                use crate::runtime_work::lifecycle::{
                    native_execution_state, project_native_execution, NativeExecutionPhase,
                };
                let native = native_execution_state(link);
                let revision = native.as_ref().map(|state| state.revision.clone());
                if expected.thread_id.as_deref() != Some(thread_id)
                    || link.thread_id != expected.thread_id
                    || revision != expected.native_revision
                {
                    settled_status.set(None);
                    return (false, None);
                }
                let clear_messages = if let Some(state) = native.filter(|state| {
                    state.phase == NativeExecutionPhase::Idle
                        && (state.execution_outcome.is_some() || state.outcome.is_some())
                }) {
                    // Provider turn metadata cannot rewrite an authoritative execution outcome.
                    project_native_execution(link, &state);
                    false
                } else {
                    apply_terminal_execution_state(link, None, status)
                };
                let status = link.status.clone();
                let receipt = stage_stand_in_completion_outbox(link, &status);
                settled_status.set(Some(status));
                (clear_messages, receipt)
            },
            || {
                let status = settled_status.take();
                if status.is_some() {
                    if let Some(mut control) = active.remove(task_id) {
                        request_execution_stop(&mut control);
                    }
                }
                settled_status.set(status);
                drop(active);
            },
        );
        let Some(status) = updated.and_then(|()| settled_status.into_inner()) else {
            return false;
        };
        self.project_persisted_task_status_now(task_id);
        self.schedule_worktree_prune();
        log_settled_local_execution(task_id, &status, reason);
        true
    }

    pub(super) fn settle_cancelled_local_task_execution(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) -> bool {
        // A provider can report terminal cancellation during input admission
        // without a stop request. Only the generation owning the task may settle it.
        self.finish_local_task_with_update(
            local_task_id,
            execution_id,
            "cancelled",
            Outcome::Unknown,
            |link| {
                let thread = link.thread_id.clone();
                let native_turn = crate::runtime_work::lifecycle::native_execution_state(link)
                    .and_then(|state| state.turn_id);
                if let (Some(thread), Some(turn)) = (thread, native_turn) {
                    super::stand_in_subagents::record_native_child_parent_outcome(
                        link, &thread, &turn, false,
                    );
                }
                link.updated_at = now_ms();
                link.completed_at = Some(link.updated_at);
                link.status = "cancelled".to_owned();
                // Async Codex questions are answered by a subsequent message, even after stop.
                if link.runtime != "codex"
                    || link.interaction_status.as_deref() != Some(INTERACTION_AWAITING_USER_REPLY)
                {
                    link.interaction_status = None;
                }
                crate::runtime_work::lifecycle::settle_native_execution(link, "cancelled");
                apply_local_execution_state(link, false, None);
                false
            },
        )
    }

    pub(super) fn record_active_codex_turn(
        &self,
        local_task_id: &str,
        execution_id: u64,
        thread_id: String,
        turn_id: String,
    ) {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(execution) = active.get_mut(local_task_id) else {
            return;
        };
        if execution.execution_id != execution_id {
            return;
        }
        let turn = ActiveCodexTurn {
            execution_id,
            thread_id,
            turn_id,
        };
        if let Some(current) = execution.codex_turn.as_mut() {
            current.turn = turn;
        } else {
            execution.codex_turn = Some(CountedCodexTurn::new(
                turn,
                self.active_codex_turn_count.clone(),
            ));
        }
    }

    pub(super) fn current_codex_turn_count(&self) -> usize {
        let _active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        self.active_codex_turn_count.load(Ordering::Relaxed)
    }

    pub(super) fn active_codex_turn(&self, local_task_id: &str) -> Option<ActiveCodexTurn> {
        self.active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(local_task_id)
            .and_then(|execution| execution.codex_turn.as_ref())
            .map(|turn| turn.turn.clone())
    }

    pub(super) async fn wait_for_guidance_turn(
        &self,
        local_task_id: &str,
    ) -> Option<(String, String)> {
        use crate::runtime_work::lifecycle::{native_execution_state, NativeExecutionPhase};

        // Native Goal continuations outlive the local request's execution control.
        for attempt in 0..=ACTIVE_CODEX_TURN_WAIT_ATTEMPTS {
            let (phase, thread_id, turn_id) = self.store.read_task(local_task_id, |link| {
                if link.runtime != "codex" {
                    return None;
                }
                let state = native_execution_state(link)?;
                Some((state.phase, link.thread_id.clone(), state.turn_id))
            })??;
            if phase == NativeExecutionPhase::Running {
                return Some((thread_id?, turn_id?));
            }
            if !matches!(
                phase,
                NativeExecutionPhase::Starting | NativeExecutionPhase::Continuing
            ) || attempt == ACTIVE_CODEX_TURN_WAIT_ATTEMPTS
            {
                return None;
            }
            tokio::time::sleep(std::time::Duration::from_millis(ACTIVE_CODEX_TURN_WAIT_MS)).await;
        }
        None
    }

    pub(super) async fn wait_for_running_side_source_turn(&self, thread_id: &str) {
        let Some(source) = self.local_task_by_thread_id(thread_id) else {
            return;
        };
        if !self.is_active_local_task(&source.local_task_id)
            || self.active_codex_turn(&source.local_task_id).is_some()
        {
            return;
        }

        log_executor_event(
            "runtime side source turn awaiting",
            &[
                ("local_task_id", source.local_task_id.clone()),
                ("thread_id", thread_id.to_owned()),
            ],
        );
        while self.is_active_local_task(&source.local_task_id) {
            if self.active_codex_turn(&source.local_task_id).is_some() {
                log_executor_event(
                    "runtime side source turn ready",
                    &[
                        ("local_task_id", source.local_task_id),
                        ("thread_id", thread_id.to_owned()),
                    ],
                );
                return;
            }
            tokio::time::sleep(Duration::from_millis(ACTIVE_CODEX_TURN_WAIT_MS)).await;
        }
        log_executor_event(
            "runtime side source turn settled before start",
            &[
                ("local_task_id", source.local_task_id),
                ("thread_id", thread_id.to_owned()),
            ],
        );
    }

    pub(super) fn clear_active_codex_turn(&self, local_task_id: &str, execution_id: u64) {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(execution) = active.get_mut(local_task_id) else {
            return;
        };
        if execution
            .codex_turn
            .as_ref()
            .is_some_and(|turn| turn.turn.execution_id == execution_id)
        {
            execution.codex_turn = None;
        }
    }

    pub(super) async fn abort_active_turn_with_timeout(
        &self,
        local_task_id: &str,
        stop_timeout: Duration,
    ) -> bool {
        let Some(execution_id) = self.active_local_execution_id(local_task_id) else {
            return true;
        };
        self.abort_local_task_execution_with_timeout(local_task_id, execution_id, stop_timeout)
            .await
    }

    pub(super) async fn abort_local_task_execution_with_timeout(
        &self,
        local_task_id: &str,
        execution_id: u64,
        stop_timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + stop_timeout;
        loop {
            match self.poll_active_turn_stop(local_task_id, execution_id) {
                ActiveTurnStopState::Missing | ActiveTurnStopState::Stopped => return true,
                ActiveTurnStopState::Pending => {}
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            tokio::time::sleep(
                ACTIVE_TURN_STOP_POLL_INTERVAL.min(deadline.saturating_duration_since(now)),
            )
            .await;
        }
    }

    fn poll_active_turn_stop(&self, local_task_id: &str, execution_id: u64) -> ActiveTurnStopState {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(control) = active.get_mut(local_task_id) else {
            return ActiveTurnStopState::Missing;
        };
        if control.execution_id != execution_id {
            return ActiveTurnStopState::Stopped;
        }
        request_execution_stop(control);
        if !control.stop_acknowledged {
            control.stop_acknowledged = match control.stopped.try_recv() {
                Ok(()) => true,
                Err(oneshot::error::TryRecvError::Closed | oneshot::error::TryRecvError::Empty) => {
                    false
                }
            };
        }
        if control.stop_acknowledged {
            active.remove(local_task_id);
            ActiveTurnStopState::Stopped
        } else {
            ActiveTurnStopState::Pending
        }
    }

    pub(super) fn active_local_execution_id(&self, local_task_id: &str) -> Option<u64> {
        self.active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(local_task_id)
            .map(|control| control.execution_id)
    }

    pub(super) fn is_active_local_task(&self, local_task_id: &str) -> bool {
        self.active_local_execution_id(local_task_id).is_some()
    }

    pub(super) fn mark_active_local_execution_native_turn_settled(
        &self,
        local_task_id: &str,
        execution_id: u64,
    ) {
        let mut active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        if let Some(control) = active.get_mut(local_task_id) {
            if control.execution_id == execution_id {
                control.native_turn_settled = true;
            }
        }
    }

    pub(super) fn active_local_execution_settlement(
        &self,
        local_task_id: &str,
    ) -> ActiveLocalExecutionSettlement {
        let active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        let Some(control) = active.get(local_task_id) else {
            return ActiveLocalExecutionSettlement::Inactive;
        };
        if control.native_turn_settled {
            ActiveLocalExecutionSettlement::Settling(control.settled.subscribe())
        } else {
            ActiveLocalExecutionSettlement::Running
        }
    }

    pub(super) fn clear_active_request_user_input(&self, local_task_id: &str, execution_id: u64) {
        let mut active = self
            .active_request_user_inputs
            .lock()
            .expect("request user input map lock should not be poisoned");
        if active
            .get(local_task_id)
            .is_some_and(|request| request.execution_id == execution_id)
        {
            active.remove(local_task_id);
        }
    }

    pub(super) fn finish_local_shell_task(
        &self,
        task: &str,
        execution_id: u64,
        status: &str,
        outcome: Outcome,
    ) -> bool {
        let active = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        if !active
            .get(task)
            .is_some_and(|control| control.execution_id == execution_id)
        {
            return false;
        }
        self.finish_claimed_local_task(task, active, status, outcome, |link| {
            apply_shell_terminal_state(link, status);
            false
        })
    }

    pub(super) fn finish_local_task(
        &self,
        local_task_id: &str,
        execution_id: u64,
        thread_id: Option<String>,
        status: &str,
    ) -> bool {
        self.finish_local_task_with_update(
            local_task_id,
            execution_id,
            status,
            Outcome::Unknown,
            |link| complete_local_execution_link(link, thread_id.clone(), status),
        )
    }

    pub(super) fn finish_codex_local_task(
        &self,
        local_task_id: &str,
        execution_id: u64,
        result: &crate::agents::CodexAppServerTurn,
        completion: CodexTaskCompletion<'_>,
    ) -> bool {
        let CodexTaskCompletion {
            status,
            aborted_handoff_first_turn,
            recovered,
            parent_turn,
        } = completion;
        let thread_id = (!aborted_handoff_first_turn).then(|| result.thread_id.clone());
        let outcome = Outcome::from_execution(&result.outcome);
        let mut cleared_thread_id: Option<String> = None;
        let finished = self.finish_local_task_with_update(
            local_task_id,
            execution_id,
            status,
            outcome,
            |link| {
                if let Some(turn) = parent_turn.filter(|turn| {
                    thread_id.is_some()
                        && crate::runtime_work::lifecycle::native_execution_state(link).is_none_or(
                            |state| {
                                state.outcome.is_none()
                                    && state.latest_turn_id.as_deref().is_none_or(|id| id == *turn)
                            },
                        )
                }) {
                    super::stand_in_subagents::record_native_child_parent_outcome(
                        link,
                        &result.thread_id,
                        turn,
                        matches!(&result.outcome, ExecutionOutcome::Completed { .. }),
                    );
                }
                if thread_id.is_none() {
                    if let Some(previous) = link.thread_id.take() {
                        if !previous.trim().is_empty() {
                            cleared_thread_id = Some(previous);
                        }
                    }
                }
                // A failed first handoff has detached its thread. Its native terminal
                // event can no longer settle a running request through that route.
                if recovered || aborted_handoff_first_turn {
                    apply_terminal_execution_state(link, thread_id.clone(), status)
                } else {
                    complete_local_execution_link(link, thread_id.clone(), status)
                }
            },
        );
        if finished && aborted_handoff_first_turn {
            if let Some(cleared_thread) = cleared_thread_id.as_deref() {
                self.schedule_sidebar_task_key_reconcile(
                    local_task_id,
                    &[Some(cleared_thread), Some(result.thread_id.as_str())],
                );
            }
        }
        finished
    }

    fn finish_local_task_with_update(
        &self,
        local_task_id: &str,
        execution_id: u64,
        status: &str,
        outcome: Outcome,
        update: impl FnMut(&mut RuntimeTaskLink) -> bool,
    ) -> bool {
        let Some(active) = self.current_execution_guard(local_task_id, execution_id) else {
            return false;
        };
        self.finish_claimed_local_task(local_task_id, active, status, outcome, update)
    }

    fn finish_claimed_local_task(
        &self,
        local_task_id: &str,
        mut active: std::sync::MutexGuard<'_, HashMap<String, ActiveLocalExecution>>,
        status: &str,
        outcome: Outcome,
        mut update: impl FnMut(&mut RuntimeTaskLink) -> bool,
    ) -> bool {
        let mut completion = StandInCompletion::default();
        let delegation = active
            .get_mut(local_task_id)
            .and_then(|turn| turn.delegation.take());
        let mut wake = None;
        if self
            .store
            .settle_task(
                local_task_id,
                |link| {
                    let clear_messages = update(link);
                    wake = super::supervisor::CompletionWake::for_task(link);
                    (clear_messages, {
                        completion = StandInCompletion::record(
                            link,
                            status,
                            true,
                            outcome.with_receipt(link, delegation.as_deref()),
                        );
                        completion.role_receipt()
                    })
                },
                || {
                    active.remove(local_task_id);
                    drop(active);
                },
            )
            .is_none()
        {
            return false;
        }
        self.project_persisted_task_status_now(local_task_id);
        if completion.requires_notification() {
            self.notify_stand_in_completion(local_task_id, completion);
        }
        if let (Some(wake), Some(tx)) = (wake, self.supervisor_completions.get()) {
            // A full queue only delays review: the durable deadline remains due for the next scan.
            let _ = tx.try_send(wake);
        }
        if status != "running" {
            self.schedule_worktree_prune();
        }
        true
    }
}

fn log_settled_local_execution(local_task_id: &str, status: &str, reason: &str) {
    log_executor_event(
        "runtime work local execution force settled",
        &[
            ("local_task_id", local_task_id.to_owned()),
            ("status", status.to_owned()),
            ("reason", reason.to_owned()),
        ],
    );
}

#[cfg(test)]
#[path = "execution_completion_tests.rs"]
mod completion_tests;
