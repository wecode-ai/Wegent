// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{
    response::{
        RuntimeSupervisorCompletionReview, RuntimeSupervisorState, RuntimeSupervisorSuggestion,
    },
    supervisor_review::{
        diff_collector::{collect_bounded_diff_with_abort, resolve_head_commit_oid},
        runner::{
            circuit_breaker_notice, is_generic_acp_supervisor_config, prompt_for_supervisor,
            resolve_claude_supervisor_upstream, run_isolated_claude_supervisor,
            selection_is_claude_code, supervisor_instructions_for_mode,
            supervisor_uses_claude_code, validate_review_mode, validate_trigger_mode,
            SupervisorRunOverride,
        },
        ReviewReadOnlySession, ReviewTargets, DEFAULT_MAX_AUTO_CORRECTIONS, FAST_DIFF_BUDGET_BYTES,
        MAX_AUTO_CORRECTIONS, MIN_AUTO_CORRECTIONS, REVIEW_MODE_DEEP, REVIEW_MODE_FAST,
        SUPERVISOR_DEEP_TIMEOUT_SECS, SUPERVISOR_FAST_TIMEOUT_SECS, SUPERVISOR_REVIEW_EXTRA_KEY,
        TRIGGER_MODE_INTERVAL, TRIGGER_MODE_MANUAL, TRIGGER_MODE_ON_TURN_COMPLETE,
    },
    task_create_contract::SupervisorMode,
};
#[cfg(test)]
mod interval_tests;
mod resolution;

use serde::Deserialize;
use sha2::{Digest, Sha256};

const SUPERVISOR_VISIBLE_MESSAGES: usize = 6;
const SUPERVISOR_LATEST_CONTENT_CHARS: usize = 12_000;
const SUPERVISOR_CONTEXT_CONTENT_CHARS: usize = 2_400;
const SUPERVISOR_PROMPT_VERSION: &str = "6";
const APPROVAL_REQUIRED: &str = "supervisor_approval_required";
const SAVE_SUPERVISOR_AGAIN: &str =
    "Select the model and save supervisor settings again to approve the destination.";
const SUPERVISOR_REPEAT_CORRECTION_WINDOW_MS: i64 = 5 * 60 * 1_000;
const SUPERVISOR_DEFAULT_INTERVAL_SECONDS: u64 = 30;
const SUPERVISOR_INTERVAL_SECONDS: &[u64] = &[10, 30, 60, 300];
const SUPERVISOR_SCHEDULER_INTERVAL: Duration = Duration::from_secs(5);
const SUPERVISOR_EVALUATION_TIMEOUT: Duration = Duration::from_secs(SUPERVISOR_FAST_TIMEOUT_SECS);

pub(super) struct CompletionWake {
    task_id: String,
    session: (u64, Option<String>),
}

impl CompletionWake {
    pub(super) fn for_task(link: &RuntimeTaskLink) -> Option<Self> {
        if link.supervisor.as_ref()?.trigger_mode != TRIGGER_MODE_ON_TURN_COMPLETE
            || !supervisor_needs_scheduled_check(link, link.running, now_ms())
        {
            return None;
        }
        Some(Self {
            task_id: link.local_task_id.clone(),
            session: (
                link.supervisor_config_revision,
                link.active_segment_id.clone(),
            ),
        })
    }
}

// Configs contain device-local routes and credentials. The durable selection and
// revision, not the task ID alone, determine which route is safe to use.
pub(super) struct CachedSupervisorModel {
    revision: u64,
    selection: Value,
    config: Value,
    profile: Option<Arc<Value>>,
}

impl CachedSupervisorModel {
    fn matches_profile(&self, current: Option<&Arc<Value>>) -> bool {
        match (&self.profile, current) {
            (Some(saved), Some(live)) => {
                Arc::ptr_eq(saved, live) || saved["modelConfig"] == live["modelConfig"]
            }
            (None, None) => true,
            _ => false,
        }
    }

    fn matches(&self, task: &RuntimeTaskLink) -> bool {
        self.revision == task.supervisor_config_revision
            && task
                .supervisor
                .as_ref()
                .and_then(|state| state.model_selection.as_ref())
                == Some(&self.selection)
    }
}

fn model_interface_route(config: &Value) -> Result<Option<String>, AppIpcError> {
    if config["wework_model_kind"] != "model-interface" {
        return Ok(None);
    }
    let invalid = || AppIpcError::new("bad_request", "Invalid supervisor model API destination");
    let upstream = local_model_proxy::upstream_from_model_config(config)
        .map_err(|_| invalid())?
        .ok_or_else(invalid)?;
    let mut url = url::Url::parse(&upstream.resolved_request_url()).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(invalid());
    }
    url.set_fragment(None);
    // Keep the actual address and secret material out of the task. Credential
    // renewal for the same destination must not require new workspace consent.
    let mut digest = Sha256::new();
    for part in [
        url.as_str(),
        &upstream.api_format,
        upstream.model_id.as_deref().unwrap_or(""),
    ] {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    Ok(Some(format!("{:x}", digest.finalize())))
}

impl RuntimeWorkRpcHandler {
    fn supervisor_task(&self, payload: &Value) -> Result<RuntimeTaskLink, AppIpcError> {
        let id = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(&id, runtime_session_id_from_payload(payload).as_deref())?;
        self.store
            .task_overview(&id)
            .or_else(|| self.local_task_by_thread_id(&id))
            .filter(|task| task.status != "archived")
            .ok_or_else(|| AppIpcError::new("not_found", "runtime task was not found"))
    }

    // Hold only the per-task settings mutex during async validation. The send gate
    // serializes the final publication with handoffs and accepted suggestions.
    fn publish_supervisor(
        &self,
        link: &RuntimeTaskLink,
        next: Option<RuntimeSupervisorState>,
        model: Option<Arc<CachedSupervisorModel>>,
        expected_target: Option<&Value>,
    ) -> Result<(), AppIpcError> {
        let mut configs = self.supervisor_model_configs.lock().map_err(|_| {
            AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
        })?;
        let mut committed = Ok(false);
        self.store
            .update_task_metadata(&link.local_task_id, |task| {
                committed = Ok(false);
                if let Some(expected) = expected_target {
                    if let Err(error) = self.validate_supervisor_target(task, expected, false) {
                        committed = Err(error);
                        return;
                    }
                }
                if task.status == "archived"
                    || task.supervisor_config_revision != link.supervisor_config_revision
                    || task.active_segment_id != link.active_segment_id
                    || task.workspace_path != link.workspace_path
                {
                    return;
                }
                let Some(revision) = task.supervisor_config_revision.checked_add(1) else {
                    return;
                };
                let mut state = next.clone();
                if let (Some(previous), Some(new)) = (&task.supervisor, &mut state) {
                    // Workspace preparation can finish while the model is being validated.
                    if previous.data_egress_acknowledged
                        && new.data_egress_acknowledged
                        && previous.baseline_commit_oid.as_deref()
                            != link
                                .supervisor
                                .as_ref()
                                .and_then(|s| s.baseline_commit_oid.as_deref())
                    {
                        new.baseline_commit_oid
                            .clone_from(&previous.baseline_commit_oid);
                    }
                    new.suggestions.clone_from(&previous.suggestions);
                    new.supersede_pending();
                    new.input_id.clone_from(&previous.input_id);
                    new.consecutive_auto_corrections = previous.consecutive_auto_corrections;
                }
                task.supervisor = state;
                task.supervisor_config_revision = revision;
                task.updated_at = now_ms();
                committed = Ok(true);
            })
            .ok_or_else(|| {
                AppIpcError::new(
                    "task_write_failed",
                    "Could not save supervisor configuration",
                )
            })?;
        if !committed? {
            return Err(AppIpcError::new(
                "conflict",
                "Task changed during supervisor configuration",
            ));
        }
        if let Some(model) = model {
            configs.insert(link.local_task_id.clone(), model);
        } else {
            configs.remove(&link.local_task_id);
        }
        drop(configs);
        self.cancel_in_flight_supervisor(&link.local_task_id);
        self.emit_supervisor_updated(&link.local_task_id);
        Ok(())
    }

    pub(super) async fn get_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.supervisor_task(&payload)?;
        Ok(supervisor_response(&link))
    }

    pub(super) async fn set_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate(
            &runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?,
        );
        let _settings = gate.supervisor_settings.lock().await;
        let link = self.supervisor_task(&payload)?;
        let expected = payload.get("expectedSupervisorTarget");
        if let Some(target) = expected {
            self.validate_supervisor_target(&link, target, false)?;
        }
        let existing = link.supervisor.clone();
        let mut supervisor = configured_supervisor(&payload, existing)?;
        let revision = link
            .supervisor_config_revision
            .checked_add(1)
            .ok_or_else(|| AppIpcError::new("conflict", "Supervisor revision exhausted"))?;
        let model = self
            .prepare_supervisor_model(&mut supervisor, &payload, revision)
            .await?;
        let unbound = !supervisor_session_ready(&link);
        if !unbound {
            prepare_supervisor_baseline(&mut supervisor, &link.workspace_path).await?;
        }
        let trigger_mode = supervisor.trigger_mode.clone();
        let _send = gate.lock().await;
        // An unbound task can still be changing branches in the background.
        let _workspace;
        if unbound {
            _workspace = gate.supervisor_workspace.lock().await;
            prepare_supervisor_baseline(&mut supervisor, &link.workspace_path).await?;
        }
        self.publish_supervisor(&link, Some(supervisor), model, expected)?;
        let should_schedule_now = match trigger_mode.as_str() {
            TRIGGER_MODE_MANUAL => false,
            TRIGGER_MODE_ON_TURN_COMPLETE => {
                !self.is_busy_local_task(&link.local_task_id)
                    && link.status == "done"
                    && link.completed_at.is_some()
            }
            _ => true,
        };
        if should_schedule_now {
            self.schedule_supervisor_evaluation_with_override(
                link.local_task_id.clone(),
                None,
                false,
                true,
                SupervisorRunOverride::default(),
            );
        }
        Ok(supervisor_response(
            &self
                .store
                .task_overview(&link.local_task_id)
                .unwrap_or(link),
        ))
    }

    async fn supervisor_runtime_config(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Option<Value>, AppIpcError> {
        let Some(supervisor) = link.supervisor.as_ref() else {
            return Ok(None);
        };
        let Some(selection) = supervisor
            .model_selection
            .as_ref()
            .filter(|selection| supervisor_model_type(selection).as_deref() == Some("runtime"))
        else {
            return Ok(None);
        };
        let id = &link.local_task_id;
        let gate = self.task_send_gate_for_canonical_id(id);
        let _settings = gate.supervisor_settings.lock().await;
        let current = || self.supervisor_task_matches_live(link);
        if !current() {
            return Err(AppIpcError::new("conflict", "Supervisor changed"));
        }
        let configs = || {
            self.supervisor_model_configs.lock().map_err(|_| {
                AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
            })
        };
        let profile = self.supervisor_profile(selection)?;
        if let Some(entry) = configs()?
            .get(id)
            .filter(|entry| entry.matches(link) && entry.matches_profile(profile.as_ref()))
        {
            return Ok(Some(entry.config.clone()));
        }
        // Pin one catalog entry across resolution and dispatch. A display name
        // alone cannot prove that the user approved the current destination.
        let cfg = self
            .resolve_supervisor_selection(selection, None, profile.as_deref())
            .await?;
        let expected = supervisor.model_interface_route.as_ref();
        // A legacy configuration has no approved destination to recover by retrying.
        // Keep ordinary outages and temporary changes to an approved profile retryable.
        if (cfg["wework_model_kind"] == "model-interface" && expected.is_none())
            || (supervisor_uses_codex(&cfg)
                && !supervisor_uses_claude_code(&cfg)
                && supervisor.codex_native_route.is_none())
        {
            return Err(AppIpcError::new(APPROVAL_REQUIRED, SAVE_SUPERVISOR_AGAIN));
        }
        if model_interface_route(&cfg)?.as_ref() != expected {
            return Err(AppIpcError::new("conflict", "Supervisor model API changed or is unverified. Select the model and save supervisor settings again."));
        }
        if !self.store.task_index_is_readable() {
            return Err(AppIpcError::new("conflict", "Supervisor changed"));
        }
        // A deletion may have retired this configuration during resolution.
        let mut cache = configs()?;
        if self
            .store
            .read_loaded_task(id, |task| matching_supervisor_ref(task, link))
            != Some(true)
        {
            return Err(AppIpcError::new("conflict", "Supervisor changed"));
        }
        cache.insert(
            id.clone(),
            Arc::new(CachedSupervisorModel {
                revision: link.supervisor_config_revision,
                selection: selection.clone(),
                config: cfg.clone(),
                profile,
            }),
        );
        Ok(Some(cfg))
    }

    pub(super) async fn run_task_supervisor_now(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.supervisor_task(&payload)?;
        let expected = payload.get("expectedSupervisorTarget");
        if let Some(target) = expected {
            self.validate_supervisor_target(&link, target, true)?;
        }
        let Some(supervisor) = link.supervisor.as_ref() else {
            return Err(AppIpcError::new("bad_request", "supervisor is disabled"));
        };
        if supervisor.status == "disabled" {
            return Err(AppIpcError::new(APPROVAL_REQUIRED, SAVE_SUPERVISOR_AGAIN));
        }
        if !supervisor_session_ready(&link) {
            return Err(AppIpcError::new(
                "bad_request",
                "runtime task session is not ready",
            ));
        }
        let override_review_mode = requested_review_mode(&payload)?;
        let override_targets = payload
            .get("reviewTargets")
            .or_else(|| payload.get("review_targets"))
            .filter(|v| !v.is_null());
        let effective_mode = override_review_mode
            .as_deref()
            .unwrap_or(supervisor.review_mode.as_str());
        let targets = checked_review_targets(
            effective_mode,
            override_targets.or(supervisor.review_targets.as_ref()),
            supervisor.data_egress_acknowledged,
        )
        .map_err(|e| AppIpcError::new("bad_request", e))?;
        crate::agents::CodexAppServerClient::validate_supervisor_mode(
            supervisor.codex_native_route.as_deref(),
            effective_mode,
        )
        .map_err(|msg| AppIpcError::new("unsupported_review_mode", msg))?;
        if effective_mode == REVIEW_MODE_DEEP {
            // A cold model lookup can do I/O before the evaluation is scheduled.
            let _slot = Self::wait_for_supervisor_slot(&self.supervisor_preparation)
                .await
                .map_err(|error| AppIpcError::new("busy", error))?;
            let runtime_cfg = self.supervisor_runtime_config(&link).await?;
            if !supervisor_supports_deep_mode(
                supervisor.model_selection.as_ref(),
                runtime_cfg.as_ref(),
            ) {
                return Err(AppIpcError::new(
                    "unsupported_review_mode",
                    "Deep read-only inspection requires a Codex or Claude Code supervisor model",
                ));
            }
            if let Some(target) = expected {
                self.store
                    .read_task(&link.local_task_id, |live| {
                        self.validate_supervisor_target(live, target, true)
                    })
                    .ok_or_else(|| {
                        AppIpcError::new("not_found", "Supervisor target no longer exists")
                    })??;
            }
        }
        let run_override = SupervisorRunOverride {
            review_mode: override_review_mode,
            expected_target: expected.cloned(),
            expected_session: Some((
                link.supervisor_config_revision,
                link.active_segment_id.clone(),
            )),
            // An explicit opt-out must not inherit a saved opt-in.
            review_targets: override_targets.map(|_| json!(targets)),
        };
        if !self.schedule_supervisor_evaluation_with_override(
            link.local_task_id.clone(),
            None,
            true,
            false,
            run_override,
        ) {
            return Ok(json!({
                "success": false,
                "accepted": false,
                "taskId": link.local_task_id,
                "runtime": link.runtime,
                "supervisor": link.supervisor,
                "error": "supervisor evaluation is already running",
            }));
        }
        Ok(supervisor_response(&link))
    }

    pub(super) fn reset_supervisor_auto_corrections(&self, local_task_id: &str) {
        self.record_accepted_input(local_task_id, None, true, None);
    }

    pub(super) fn record_accepted_input(
        &self,
        local_task_id: &str,
        guided_thread: Option<&str>,
        owner_input: bool,
        presentation: Option<Value>,
    ) {
        let has_presentation = presentation.is_some();
        let should_write = |task: &RuntimeTaskLink| {
            task.status != "archived"
                && match guided_thread {
                    Some(thread) => {
                        is_codex_runtime(&task.runtime)
                            && task.thread_id.as_deref() == Some(thread)
                            && (has_presentation || (owner_input && task.supervisor.is_some()))
                    }
                    None => task.supervisor.as_ref().is_some_and(|state| {
                        state.consecutive_auto_corrections > 0 || state.resume_auto_on_user_send
                    }),
                }
        };
        if !has_presentation
            && self.store.read_loaded_task(local_task_id, should_write) != Some(true)
        {
            return;
        }
        // Codex keeps both request and turn IDs across a steer. Acknowledge each accepted input
        // even when the breaker is already clear. Keep the same ID across storage retries.
        let mut input_id = None;
        let mut reset = false;
        let result = self.store.record_shell_message_if(
            local_task_id,
            "",
            None,
            presentation,
            should_write,
            |task| {
                let supervisor = task.supervisor.as_mut().filter(|_| owner_input);
                reset = supervisor.is_some();
                let Some(supervisor) = supervisor else { return };
                if guided_thread.is_some() {
                    let id = input_id.get_or_insert_with(|| uuid::Uuid::new_v4().to_string());
                    supervisor.input_id = Some(id.clone());
                    supervisor.supersede_pending();
                }
                supervisor.consecutive_auto_corrections = 0;
                if supervisor.resume_auto_on_user_send {
                    supervisor.resume_auto_on_user_send = false;
                    supervisor.mode = "auto".to_owned();
                    if supervisor
                        .last_error
                        .as_deref()
                        .is_some_and(|e| e.starts_with("Automatic correction limit"))
                    {
                        supervisor.last_error = None;
                    }
                }
                task.updated_at = now_ms();
            },
        );
        match result {
            Ok(Some(())) if reset => self.emit_supervisor_updated(local_task_id),
            Ok(_) => {}
            Err(error) => {
                // The input was already delivered. Do not resend it or run the previous review.
                if owner_input {
                    self.cancel_in_flight_supervisor(local_task_id);
                }
                log_executor_event(
                    "runtime accepted input update failed",
                    &[
                        ("task_id", local_task_id.to_owned()),
                        ("error", error.to_string()),
                    ],
                );
            }
        }
    }

    pub(super) async fn clear_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate(
            &runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?,
        );
        let _settings = gate.supervisor_settings.lock().await;
        let link = self.supervisor_task(&payload)?;
        let _send = gate.lock().await;
        self.publish_supervisor(&link, None, None, None)?;
        Ok(json!({
            "success": true,
            "accepted": true,
            "taskId": link.local_task_id,
            "runtime": link.runtime,
            "supervisor": null,
        }))
    }

    pub(super) fn cancel_in_flight_supervisor(&self, local_task_id: &str) {
        let cancelled = self
            .supervisor_cancels
            .lock()
            .expect("supervisor registry poisoned")
            .remove(local_task_id);
        if let Some((_, sender)) = cancelled {
            sender.send_replace(true);
        }
        self.finish_supervisor_check(local_task_id, None);
    }

    pub(super) fn forget_deleted_supervisor(&self, local_task_id: &str) {
        self.cancel_in_flight_supervisor(local_task_id);
        self.supervisor_model_configs
            .lock()
            .expect("supervisor configuration poisoned")
            .remove(local_task_id);
    }

    fn finish_supervisor_check(&self, local_task_id: &str, owner: Option<u64>) {
        let checking = |task: &RuntimeTaskLink| {
            task.status != "archived"
                && task
                    .supervisor
                    .as_ref()
                    .is_some_and(|s| s.status == "checking")
        };
        if self.store.read_loaded_task(local_task_id, checking) != Some(true) {
            return;
        }
        // Recheck ownership inside the metadata write. A cancelled evaluation
        // must not reset a replacement that has already entered the model.
        let result = self.store.update_task_metadata_when(
            local_task_id,
            |task| {
                checking(task)
                    && self
                        .supervisor_cancels
                        .lock()
                        .expect("supervisor registry poisoned")
                        .get(local_task_id)
                        .map(|(id, _)| *id)
                        == owner
            },
            |task| {
                task.supervisor
                    .as_mut()
                    .expect("checked supervisor")
                    .finish_check();
                task.updated_at = now_ms();
            },
        );
        match result {
            Ok(Some(())) => self.emit_supervisor_updated(local_task_id),
            Ok(None) => {}
            Err(error) => log_executor_event(
                "runtime supervisor status reset failed",
                &[("error", error.to_string())],
            ),
        }
    }

    pub(super) fn schedule_supervisor_evaluation(
        &self,
        local_task_id: String,
        source_turn_id: Option<String>,
        force: bool,
    ) -> bool {
        self.schedule_supervisor_evaluation_with_override(
            local_task_id,
            source_turn_id,
            force,
            false,
            SupervisorRunOverride::default(),
        )
    }

    fn schedule_supervisor_evaluation_with_override(
        &self,
        local_task_id: String,
        source_turn_id: Option<String>,
        force: bool,
        supersede: bool,
        run_override: SupervisorRunOverride,
    ) -> bool {
        // Fast-path reject already in-flight evaluations BEFORE hitting `store.read_task`.
        if !supersede
            && self
                .supervisor_cancels
                .lock()
                .is_ok_and(|cancels| cancels.contains_key(&local_task_id))
        {
            return false;
        }
        let enabled = self
            .store
            .read_task(&local_task_id, |link| {
                supervisor_session_ready(link)
                    && link
                        .supervisor
                        .as_ref()
                        .is_some_and(|supervisor| supervisor.status != "disabled")
            })
            .unwrap_or(false);
        if !enabled {
            return false;
        }
        let eval_id = self
            .supervisor_eval_seq
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let Ok(mut cancels) = self.supervisor_cancels.lock() else {
                return false;
            };
            if !supersede && cancels.contains_key(&local_task_id) {
                return false;
            }
            if let Some((_, prev)) = cancels.insert(local_task_id.clone(), (eval_id, cancel_tx)) {
                let _ = prev.send(true);
            }
        }
        let handler = self.clone();
        tokio::spawn(async move {
            let mut evaluated_link: Option<RuntimeTaskLink> = None;
            if let Err(error) = handler
                .evaluate_task_supervisor(
                    &local_task_id,
                    source_turn_id,
                    force,
                    run_override,
                    cancel_rx,
                    &mut evaluated_link,
                )
                .await
            {
                if let Some(ref snapshot) = evaluated_link {
                    handler.record_supervisor_error_guarded(snapshot, error);
                }
            }
            handler.finish_supervisor_check(&local_task_id, Some(eval_id));
            let mut cancels = handler
                .supervisor_cancels
                .lock()
                .expect("supervisor registry poisoned");
            if cancels.get(&local_task_id).map(|(id, _)| *id) == Some(eval_id) {
                cancels.remove(&local_task_id);
            }
        });
        true
    }

    // Never take a scheduler lock while holding the store index lock.
    pub(super) fn scan_due_supervised_task_ids(&self, now: i64) -> Vec<String> {
        self.store
            .due_supervised_task_ids(now)
            .into_iter()
            .filter(|id| {
                if self
                    .supervisor_cancels
                    .lock()
                    .expect("supervisor registry poisoned")
                    .contains_key(id)
                {
                    return false;
                }
                let active = self.is_busy_local_task(id);
                self.store.read_loaded_task(id, |link| {
                    supervisor_needs_scheduled_check(link, active, now)
                }) == Some(true)
            })
            .collect()
    }

    pub(super) fn start_supervisor_scheduler(&self) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (tx, mut completions) = mpsc::channel(64);
        if self.supervisor_completions.set(tx).is_err() {
            return;
        }
        let handler = self.clone();
        handle.spawn(async move {
            let mut interval = tokio::time::interval_at(
                tokio::time::Instant::now() + SUPERVISOR_SCHEDULER_INTERVAL,
                SUPERVISOR_SCHEDULER_INTERVAL,
            );
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = interval.tick() => {}
                    Some(wake) = completions.recv() => {
                        handler.schedule_supervisor_evaluation_with_override(
                            wake.task_id, None, false, false,
                            SupervisorRunOverride {
                                expected_session: Some(wake.session),
                                ..Default::default()
                            },
                        );
                        continue;
                    }
                }
                let scanner = handler.clone();
                let due_ids = tokio::task::spawn_blocking(move || {
                    scanner.scan_due_supervised_task_ids(now_ms())
                })
                .await
                .unwrap_or_default();
                for task_id in due_ids {
                    handler.schedule_supervisor_evaluation(task_id, None, false);
                }
            }
        });
    }

    async fn wait_for_supervisor_slot(
        gate: &Arc<tokio::sync::Semaphore>,
    ) -> Result<tokio::sync::OwnedSemaphorePermit, String> {
        tokio::time::timeout(Duration::from_secs(30), Arc::clone(gate).acquire_owned())
            .await
            .map_err(|_| "Supervisor evaluation queue is busy; try again shortly".to_owned())?
            .map_err(|_| "supervisor concurrency gate closed".to_owned())
    }

    async fn acquire_supervisor_slot(
        gate: &Arc<tokio::sync::Semaphore>,
        force: bool,
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>, String> {
        if *cancel.borrow() {
            return Ok(None);
        }
        if !force {
            return match Arc::clone(gate).try_acquire_owned() {
                Ok(slot) => Ok(Some(slot)),
                Err(tokio::sync::TryAcquireError::NoPermits) => Ok(None),
                Err(tokio::sync::TryAcquireError::Closed) => {
                    Err("supervisor concurrency gate closed".to_owned())
                }
            };
        }
        tokio::select! {
            biased;
            _ = cancel.changed() => Ok(None),
            res = Self::wait_for_supervisor_slot(gate) => res.map(Some),
        }
    }

    async fn evaluate_task_supervisor(
        &self,
        local_task_id: &str,
        source_turn_id: Option<String>,
        force: bool,
        run_override: SupervisorRunOverride,
        mut cancel_rx: watch::Receiver<bool>,
        evaluated_link_out: &mut Option<RuntimeTaskLink>,
    ) -> Result<(), String> {
        if *cancel_rx.borrow() {
            return Ok(());
        }
        // A scan can see the new configuration before the setter registers
        // its first check. Wait for publication without occupying a global
        // slot. Manual checks already carry their expected session and may
        // wait for capacity, so never hold a settings lock on that path.
        let gate = (!force).then(|| self.task_send_gate_for_canonical_id(local_task_id));
        let publication = if let Some(gate) = &gate {
            Some(tokio::select! {
                biased;
                _ = cancel_rx.changed() => return Ok(()),
                guard = gate.supervisor_settings.lock() => guard,
            })
        } else {
            None
        };
        // Bound model resolution, history reads and blocking Git work together.
        let admission = match Self::acquire_supervisor_slot(
            &self.supervisor_preparation,
            force,
            &mut cancel_rx,
        )
        .await
        {
            Ok(Some(slot)) => Arc::new(slot),
            Ok(None) => return Ok(()),
            Err(error) => {
                *evaluated_link_out = self.store.task_overview(local_task_id);
                return Err(error);
            }
        };
        // Project only the lightweight task summary + bounded tail (<= 12 messages) under
        // `store.index.lock()` so evaluating a long conversation never clones full history.
        let (link, in_memory_tail) = self
            .store
            .read_indexed_task(local_task_id, |task, index| {
                let tail = task.runtime_handle["messages"]
                    .as_array()
                    .map(|msgs| {
                        msgs[msgs.len().saturating_sub(SUPERVISOR_VISIBLE_MESSAGES * 2)..].to_vec()
                    })
                    .unwrap_or_default();
                (task.indexed_overview(index), tail)
            })
            .ok_or_else(|| "runtime task was not found".to_owned())?;
        drop(publication);
        drop(gate);
        if link.status == "archived"
            || run_override
                .expected_session
                .as_ref()
                .is_some_and(|(revision, segment)| {
                    link.supervisor_config_revision != *revision
                        || link.active_segment_id != *segment
                })
        {
            return Ok(());
        }
        if let Some(target) = &run_override.expected_target {
            self.validate_supervisor_target(&link, target, true)
                .map_err(|error| error.message)?;
        }
        *evaluated_link_out = Some(link.clone());
        let supervisor = link
            .supervisor
            .clone()
            .ok_or_else(|| "supervisor is disabled".to_owned())?;
        let active = !force && self.is_busy_local_task(local_task_id);
        if !force && !supervisor_needs_scheduled_check(&link, active, now_ms()) {
            return Ok(());
        }
        // Bind an automatic send to the account generation that started the review.
        let review_account = (supervisor.mode == "auto")
            .then(|| self.verified_portable_scope())
            .flatten();
        let effective_review_mode = run_override
            .review_mode
            .as_deref()
            .unwrap_or(supervisor.review_mode.as_str())
            .to_owned();
        let effective_review_targets_value = run_override
            .review_targets
            .as_ref()
            .or(supervisor.review_targets.as_ref());
        let effective_targets = checked_review_targets(
            &effective_review_mode,
            effective_review_targets_value,
            supervisor.data_egress_acknowledged,
        )?;
        // Snapshot the runtime model config upfront (Clause #2) so a mid-flight model switch
        // can NEVER silently receive materials collected for the previous model.
        let snapshotted_runtime_model_config = match self.supervisor_runtime_config(&link).await {
            Ok(config) => config,
            Err(error) if error.code == APPROVAL_REQUIRED => {
                self.record_supervisor_failure(&link, error.message, true);
                return Ok(());
            }
            Err(error) => return Err(error.message),
        };

        if *cancel_rx.borrow() {
            return Ok(());
        }
        // Fast-skip scheduled CLI-backed evaluations before fetching transcript or diff when
        // the global CLI concurrency pool is already saturated, avoiding 5s RPC/SQLite fan-out.
        let needs_cli_permit = supervisor
            .model_selection
            .as_ref()
            .and_then(supervisor_model_type)
            .as_deref()
            == Some("runtime")
            && snapshotted_runtime_model_config
                .as_ref()
                .is_some_and(|cfg| supervisor_uses_codex(cfg) || supervisor_uses_claude_code(cfg));
        if !force && needs_cli_permit && self.supervisor_cli_semaphore.available_permits() == 0 {
            return Ok(());
        }

        let completion_id = supervisor_review_id(&link);
        let snapshot_at = now_ms();
        let messages = self
            .supervisor_messages(&link, in_memory_tail, completion_id.as_deref())
            .await?;
        let explicit_targets = effective_targets != ReviewTargets::default();
        let Some(visible_ai_progress) = visible_ai_progress(messages)? else {
            if explicit_targets {
                return Err(
                    "No visible output to supervise for the requested workspace review".to_owned(),
                );
            }
            if completion_id.is_some() {
                return Err("completed turn has no visible output for supervision".to_owned());
            }
            if self.record_supervisor_evaluation(&link, snapshot_at, empty_content_hash(), None) {
                self.emit_supervisor_updated(local_task_id);
            }
            return Ok(());
        };
        let mut content_hash = content_hash(&visible_ai_progress);
        let unchanged = |hash: &str| {
            should_skip_unchanged_content(&supervisor, hash, completion_id.as_deref(), force)
        };
        let record_unchanged = |hash| {
            if self.record_supervisor_evaluation(&link, snapshot_at, hash, None) {
                self.emit_supervisor_updated(local_task_id);
            }
        };
        // An explicit range must be read even if a Deep model never calls read_diff.
        let collect_diff = supervisor.data_egress_acknowledged
            && (effective_review_mode == REVIEW_MODE_FAST
                || effective_targets.commit_range.is_some());
        let interval_workspace = collect_diff
            && !explicit_targets
            && supervisor.trigger_mode == TRIGGER_MODE_INTERVAL
            && !link.workspace_path.trim().is_empty();
        let refresh_interval_diff = interval_workspace && active && link.running;
        if !explicit_targets && !refresh_interval_diff {
            // Idle checks can still compare the progress prefix without reopening the workspace.
            if let Some(last) = supervisor.last_content_hash.as_deref().filter(|last| {
                last.split(':').next() == Some(content_hash.as_str()) && unchanged(last)
            }) {
                record_unchanged(last.to_owned());
                return Ok(());
            }
        }
        if *cancel_rx.borrow()
            || (refresh_interval_diff
                && self.store.read_loaded_task(local_task_id, |task| {
                    task.running
                        && task.workspace_path == link.workspace_path
                        && matching_supervisor_ref(task, &link)
                }) != Some(true))
        {
            return Ok(());
        }

        let bounded_diff = if collect_diff {
            let ws = PathBuf::from(&link.workspace_path);
            let baseline = supervisor.baseline_commit_oid.clone();
            let targets_clone = effective_targets.clone();
            let abort_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let abort_for_blocking = Arc::clone(&abort_flag);
            let diff_admission = admission.clone();
            let mut diff_task = tokio::task::spawn_blocking(move || {
                // A cancelled evaluation can return before the blocking Git worker exits.
                let _admission = diff_admission;
                collect_bounded_diff_with_abort(
                    &ws,
                    baseline.as_deref(),
                    &targets_clone,
                    FAST_DIFF_BUDGET_BYTES,
                    Some(abort_for_blocking),
                )
            });
            tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    abort_flag.store(true, std::sync::atomic::Ordering::Release);
                    return Ok(());
                }
                res = &mut diff_task => Some(res.map_err(|err| format!("Git review worker failed: {err}"))??)
                    .filter(|snap| effective_targets.commit_range.is_some() || !snap.diff.is_empty() || !snap.changed_files.is_empty()),
            }
        } else {
            None
        };

        if explicit_targets || (interval_workspace && bounded_diff.is_some()) {
            // A reference or working tree can change while the assistant text stays the same.
            let mut hash = Sha256::new();
            hash.update(content_hash.as_bytes());
            hash.update(serde_json::to_vec(&bounded_diff).map_err(|error| error.to_string())?);
            let combined = hash.finalize();
            content_hash = if explicit_targets {
                format!("{combined:x}")
            } else {
                format!("{content_hash}:{combined:x}")
            };
        }
        if unchanged(&content_hash) {
            record_unchanged(content_hash);
            return Ok(());
        }
        let mut visible_progress = json!({
            "task": {
                "title": link.title,
                "status": link.status,
                "running": link.running,
            },
            "latestAiContent": visible_ai_progress.latest,
            "recentAiContext": visible_ai_progress.context,
            "lastSupervisorIntervention": supervisor.suggestions.iter().rev().find(|suggestion| {
                suggestion.status == "accepted"
            }).map(|suggestion| json!({
                "message": suggestion.message,
                "createdAt": suggestion.created_at,
            })),
        });
        if let Some(diff_snap) = bounded_diff {
            visible_progress["boundedWorkspaceDiff"] = json!(diff_snap);
        }
        let visible_progress =
            serde_json::to_string(&visible_progress).map_err(|error| error.to_string())?;
        // Clause #2 pre-egress verification: confirm task segment, runtime, live model config,
        // and supervisor config revision still match BEFORE sending materials to any model.
        if *cancel_rx.borrow()
            || !self
                .supervisor_snapshot_matches_live(&link, snapshotted_runtime_model_config.as_ref())
        {
            return Ok(());
        }
        let prompt = prompt_for_supervisor(
            &supervisor.mode,
            &effective_review_mode,
            &supervisor.instructions,
            &visible_progress,
            effective_review_targets_value,
        );
        // CLI queueing must not consume the preparation slots needed by HTTP reviews.
        drop(admission);
        let cli_permit = if needs_cli_permit {
            let Some(slot) = Self::acquire_supervisor_slot(
                &self.supervisor_cli_semaphore,
                force,
                &mut cancel_rx,
            )
            .await?
            else {
                return Ok(());
            };
            Some(slot)
        } else {
            None
        };
        if *cancel_rx.borrow()
            || !self
                .supervisor_snapshot_matches_live(&link, snapshotted_runtime_model_config.as_ref())
        {
            return Ok(());
        }
        let mut reviewing = false;
        self.store
            .update_task_metadata(local_task_id, |task| {
                reviewing = false;
                // Model resolution or CLI admission can outlive the control request.
                if let Some(target) = &run_override.expected_target {
                    if let Err(error) = self.validate_supervisor_target(task, target, true) {
                        log_executor_event(
                            "runtime supervisor control expired before model dispatch",
                            &[("code", error.code)],
                        );
                        return;
                    }
                }
                let Some(current) = matching_supervisor(task, &link) else {
                    return;
                };
                current.status = "checking".to_owned();
                current.last_error = None;
                task.updated_at = now_ms();
                reviewing = true;
            })
            .ok_or_else(|| "Unable to save supervisor check state".to_owned())?;
        if !reviewing {
            return Ok(());
        }
        self.emit_supervisor_updated(local_task_id);

        let content = self
            .evaluate_supervisor_with_model(
                &link,
                &supervisor,
                snapshotted_runtime_model_config.as_ref(),
                &effective_review_mode,
                effective_targets,
                prompt,
                &mut cancel_rx,
            )
            .await;
        drop(cli_permit);
        if *cancel_rx.borrow()
            || !self
                .supervisor_snapshot_matches_live(&link, snapshotted_runtime_model_config.as_ref())
        {
            log_executor_event(
                "runtime supervisor discarded model result",
                &[
                    ("cancelled", cancel_rx.borrow().to_string()),
                    ("revision", link.supervisor_config_revision.to_string()),
                ],
            );
            return Ok(());
        }
        let evaluation = parse_supervisor_evaluation(&content?, completion_id.is_some())?;
        let correction = evaluation
            .correction
            .as_deref()
            .map(str::trim)
            .filter(|correction| !correction.is_empty());
        let repeated = correction
            .is_some_and(|message| recently_sent_same_correction(&supervisor, message, now_ms()));
        // Only an automatic final review needs a pending card for a suppressed repeat.
        let show_repeat = supervisor.mode == "auto" && completion_id.is_some();
        let Some(message) = correction.filter(|_| !repeated || show_repeat) else {
            if self.record_supervisor_evaluation(
                &link,
                snapshot_at,
                content_hash,
                Some(correction.is_none()),
            ) {
                self.emit_supervisor_updated(local_task_id);
            } else {
                log_executor_event(
                    "runtime supervisor could not record evaluation",
                    &[("revision", link.supervisor_config_revision.to_string())],
                );
            }
            return Ok(());
        };
        if !matches!(supervisor.mode.as_str(), "auto" | "suggest") {
            return Err(format!("unsupported supervisor mode: {}", supervisor.mode));
        }
        // Only automatic dispatch must serialize with user sends and handoffs.
        let gate =
            (supervisor.mode == "auto" && !repeated).then(|| self.task_send_gate(local_task_id));
        let mut scoped_send = None;
        let mut defer_to_owner = repeated;
        let _guard = if let Some(gate) = &gate {
            let guard = gate.lock().await;
            if *cancel_rx.borrow()
                || !self.supervisor_snapshot_matches_live(
                    &link,
                    snapshotted_runtime_model_config.as_ref(),
                )
            {
                return Ok(());
            }
            if let Some(enrollment) = self
                .store
                .sync_enrollment(local_task_id)
                .map_err(|_| "Could not verify synchronization enrollment".to_owned())?
            {
                scoped_send = review_account
                    .filter(|proof| {
                        proof.0 == enrollment
                            && self.verified_portable_scope().as_ref() == Some(proof)
                    })
                    .map(super::tasks::MessageSendContext::for_portable_supervisor);
                // Unverified native input would disable future synchronization.
                defer_to_owner = scoped_send.is_none();
            }
            Some(guard)
        } else {
            None
        };
        let slot = match self.prepare_correction(
            &link,
            snapshot_at,
            content_hash,
            &evaluation,
            source_turn_id.as_deref(),
            defer_to_owner,
        )? {
            None => return Ok(()),
            Some(resolution::CorrectionSlot::Pending) => {
                self.emit_supervisor_updated(local_task_id);
                return Ok(());
            }
            Some(resolution::CorrectionSlot::Reserved(slot)) => slot,
        };
        let scoped = scoped_send.is_some();
        if let Err(error) = self
            .send_supervisor_correction(local_task_id, &link, message, scoped_send)
            .await
        {
            if error.code == "send_not_accepted"
                || resolution::rejected_before_delivery(&error.code, &link.runtime, scoped)
            {
                self.release_rejected_correction(&link, snapshot_at, slot)?;
            }
            return Err(error.message);
        }
        self.record_delivered_correction(&link, &evaluation, source_turn_id.as_deref());
        Ok(())
    }

    fn supervisor_task_matches_live(&self, evaluated: &RuntimeTaskLink) -> bool {
        self.store.task_index_is_readable()
            && self
                .store
                .read_loaded_task(&evaluated.local_task_id, |current| {
                    matching_supervisor_ref(current, evaluated)
                })
                == Some(true)
    }

    fn supervisor_snapshot_matches_live(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshotted_runtime_config: Option<&Value>,
    ) -> bool {
        if !self.supervisor_task_matches_live(evaluated) {
            return false;
        }
        let Some(snapshot) = snapshotted_runtime_config else {
            return evaluated
                .supervisor
                .as_ref()
                .and_then(|state| state.model_selection.as_ref())
                .and_then(supervisor_model_type)
                .is_some_and(|kind| matches!(kind.as_str(), "public" | "user" | "group"));
        };
        let entry = match self.supervisor_model_configs.lock() {
            Ok(configs) => configs.get(&evaluated.local_task_id).cloned(),
            Err(_) => return false,
        };
        entry.is_some_and(|entry| {
            entry.matches(evaluated)
                && &entry.config == snapshot
                && self
                    .supervisor_profile(&entry.selection)
                    .is_ok_and(|live| entry.matches_profile(live.as_ref()))
        })
    }

    async fn supervisor_messages(
        &self,
        link: &RuntimeTaskLink,
        in_memory_tail: Vec<Value>,
        completion_id: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        if is_codex_runtime(&link.runtime) {
            let thread_id = runtime_session_id_from_link(link)
                .ok_or_else(|| "runtime task session is not ready".to_owned())?;
            let thread = self
                .read_codex_turn_page(
                    &thread_id,
                    SUPERVISOR_VISIBLE_MESSAGES,
                    CodexTranscriptDirection::Descending,
                )
                .await?;
            let messages = transcript_messages(&thread, &self.device_id);
            validate_supervisor_completion_transcript(completion_id, &thread, &messages)?;
            return Ok(messages);
        }
        // For post-handoff active-only segments where `runtime_handle["messages"]` was
        // cleared, fall back to the single-statement O(log N) SQLite tail off the async thread.
        let recent_owned: Vec<Value> = if !in_memory_tail.is_empty() {
            in_memory_tail
        } else {
            let store = self.store.clone();
            let task_id = link.local_task_id.clone();
            tokio::task::spawn_blocking(move || {
                store.read_visible_messages_tail(&task_id, SUPERVISOR_VISIBLE_MESSAGES * 2)
            })
            .await
            .map_err(|_| "History read was interrupted".to_owned())?
            .map_err(|_| "Unable to read conversation history".to_owned())?
        };
        if let Some(turn_id) = completion_id.and_then(|id| id.strip_prefix("turn:")) {
            if !recent_owned
                .iter()
                .rev()
                .find(|message| message["role"] == "assistant")
                .is_some_and(|message| message["turnId"] == turn_id && message["status"] == "done")
            {
                return Err("completed turn is not ready for supervision".to_owned());
            }
        }
        Ok(recent_owned)
    }

    fn record_supervisor_evaluation(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshot_at: i64,
        content_hash: String,
        approval: Option<bool>,
    ) -> bool {
        let mut recorded = false;
        let committed = self
            .store
            .update_task_metadata(&evaluated.local_task_id, |task| {
                recorded = false;
                recorded = apply_supervisor_evaluation(
                    task,
                    evaluated,
                    snapshot_at,
                    content_hash.clone(),
                    approval,
                );
            });
        committed.is_some() && recorded
    }

    pub(super) async fn prepare_supervisor_model(
        &self,
        supervisor: &mut RuntimeSupervisorState,
        payload: &Value,
        revision: u64,
    ) -> Result<Option<Arc<CachedSupervisorModel>>, AppIpcError> {
        let selection = supervisor
            .model_selection
            .as_ref()
            .ok_or_else(|| AppIpcError::new("bad_request", "supervisor model is required"))?;
        let config = if supervisor_model_type(selection).as_deref() == Some("runtime") {
            let mut cfg = payload
                .get("modelConfig")
                .or_else(|| payload.get("model_config"))
                .filter(|value| value.is_object())
                .cloned()
                .ok_or_else(|| {
                    AppIpcError::new(
                        "bad_request",
                        "runtime supervisor model configuration is missing",
                    )
                })?;
            if selection_is_claude_code(selection) != supervisor_uses_claude_code(&cfg) {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Supervisor runtime does not match the selected model",
                ));
            }
            if supervisor_uses_claude_code(&cfg) {
                if let Some(provider) = selection.pointer("/options/runnerModelProvider") {
                    if provider.as_str().is_none_or(|id| id.trim().is_empty())
                        || cfg.get("model_provider").is_some_and(|id| id != provider)
                    {
                        return Err(AppIpcError::new(
                            "bad_request",
                            "Invalid Claude Code provider",
                        ));
                    }
                    cfg["model_provider"] = provider.clone();
                }
            }
            let handler = self.clone();
            let (cfg, endpoint, codex_route) = tokio::task::spawn_blocking(move || {
                let endpoint = handler.validate_supervisor_runtime_config(&cfg)?;
                let codex_route = if supervisor_uses_codex(&cfg)
                    && !supervisor_uses_claude_code(&cfg)
                {
                    Some(
                        crate::agents::CodexAppServerClient::supervisor_route(&cfg)
                            .map_err(|msg| AppIpcError::new("unsupported_model_protocol", msg))?,
                    )
                } else {
                    None
                };
                Ok::<_, AppIpcError>((cfg, endpoint, codex_route))
            })
            .await
            .map_err(|_| {
                AppIpcError::new("internal_error", "Supervisor model validation failed")
            })??;
            crate::agents::CodexAppServerClient::validate_supervisor_mode(
                codex_route.as_deref(),
                &supervisor.review_mode,
            )
            .map_err(|msg| AppIpcError::new("unsupported_model_protocol", msg))?;
            supervisor.claude_native_endpoint = endpoint;
            supervisor.model_interface_route = model_interface_route(&cfg)?;
            supervisor.codex_native_route = codex_route;
            Some(cfg)
        } else {
            None
        };
        if supervisor.review_mode == REVIEW_MODE_DEEP
            && !supervisor_supports_deep_mode(Some(selection), config.as_ref())
        {
            return Err(AppIpcError::new(
                "unsupported_review_mode",
                "Deep read-only inspection requires a Codex or Claude Code supervisor model",
            ));
        }
        Ok(config.map(|config| {
            Arc::new(CachedSupervisorModel {
                revision,
                selection: selection.clone(),
                config,
                profile: None,
            })
        }))
    }

    pub(super) fn install_initial_supervisor_model(
        &self,
        id: &str,
        model: &Arc<CachedSupervisorModel>,
    ) -> Result<(), AppIpcError> {
        let mut configs = self.supervisor_model_configs.lock().map_err(|_| {
            AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
        })?;
        // Publication follows the successful task write. A concurrent settings edit wins.
        if self.store.read_loaded_task(id, |task| model.matches(task)) == Some(true) {
            configs.insert(id.to_owned(), model.clone());
        }
        Ok(())
    }

    pub(super) fn validate_supervisor_runtime_config(
        &self,
        config: &Value,
    ) -> Result<Option<String>, AppIpcError> {
        if is_generic_acp_supervisor_config(config) {
            return Err(AppIpcError::new(
                "unsupported_model_protocol",
                "Generic ACP providers are not supported as background supervisors because read-only isolation cannot be guaranteed",
            ));
        }
        if supervisor_uses_claude_code(config) {
            return resolve_claude_supervisor_upstream(config)
                .map(|route| route.native_endpoint)
                .map_err(|msg| AppIpcError::new("unsupported_model_protocol", msg));
        }
        if self.text_generation_upstream(config, None)?.is_some() || supervisor_uses_codex(config) {
            return Ok(None);
        }
        Err(AppIpcError::new(
            "unsupported_model_protocol",
            "The selected execution tool does not provide an API for supervisor evaluations",
        ))
    }

    #[allow(clippy::too_many_arguments)]
    async fn evaluate_supervisor_with_model(
        &self,
        link: &RuntimeTaskLink,
        supervisor: &RuntimeSupervisorState,
        snapshotted_runtime_config: Option<&Value>,
        effective_review_mode: &str,
        effective_targets: ReviewTargets,
        prompt: String,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Result<String, String> {
        let selection = supervisor
            .model_selection
            .as_ref()
            .ok_or_else(|| "supervisor model is missing".to_owned())?;
        if supervisor_model_type(selection).as_deref() == Some("runtime") {
            return self
                .evaluate_supervisor_with_runtime_model(
                    link,
                    supervisor,
                    snapshotted_runtime_config,
                    effective_review_mode,
                    effective_targets,
                    prompt,
                    cancel_rx,
                )
                .await;
        }
        if effective_review_mode == REVIEW_MODE_DEEP {
            return Err(
                "Deep read-only inspection requires a Codex or Claude Code supervisor model"
                    .to_owned(),
            );
        }
        tokio::select! {
            biased;
            _ = cancel_rx.changed() => Ok(String::new()),
            res = self.evaluate_supervisor_with_cloud_model(selection, prompt) => res,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn evaluate_supervisor_with_runtime_model(
        &self,
        link: &RuntimeTaskLink,
        supervisor: &RuntimeSupervisorState,
        snapshotted_runtime_config: Option<&Value>,
        effective_review_mode: &str,
        effective_targets: ReviewTargets,
        prompt: String,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Result<String, String> {
        let model_config = snapshotted_runtime_config
            .cloned()
            .ok_or_else(|| "runtime supervisor model configuration is missing".to_owned())?;
        if is_generic_acp_supervisor_config(&model_config) {
            return Err(
                "Generic ACP providers are not supported as background supervisors".to_owned(),
            );
        }
        let is_deep = effective_review_mode == REVIEW_MODE_DEEP;
        let uses_claude = supervisor_uses_claude_code(&model_config);
        let uses_codex = supervisor_uses_codex(&model_config);
        let instructions =
            supervisor_instructions_for_mode(effective_review_mode, &supervisor_output_schema());

        // Plain HTTP API models in fast mode run directly without acquiring a CLI subprocess slot.
        if !is_deep && !uses_claude && !uses_codex {
            if let Some(upstream) = self
                .text_generation_upstream(&model_config, None)
                .map_err(|error| error.message)?
            {
                if *cancel_rx.borrow()
                    || !self.supervisor_snapshot_matches_live(link, snapshotted_runtime_config)
                {
                    return Ok(String::new());
                }
                let prompt_val = Value::String(prompt);
                return tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => Ok(String::new()),
                    res = local_model_proxy::generate_text(
                        &upstream,
                        &prompt_val,
                        &instructions,
                        None,
                        SUPERVISOR_EVALUATION_TIMEOUT,
                        |_| {},
                    ) => res.map_err(|error| error.to_string()),
                };
            }
        }
        if !uses_codex && !uses_claude {
            return Err(if is_deep {
                "Deep read-only inspection requires a Codex or Claude Code supervisor model"
                    .to_owned()
            } else {
                "The selected execution tool does not provide an API for supervisor evaluations"
                    .to_owned()
            });
        }

        // Clause #2: re-verify live snapshot right before launching the CLI subprocess.
        if *cancel_rx.borrow()
            || !self.supervisor_snapshot_matches_live(link, snapshotted_runtime_config)
        {
            return Ok(String::new());
        }

        let timeout_secs = if is_deep {
            SUPERVISOR_DEEP_TIMEOUT_SECS
        } else {
            SUPERVISOR_FAST_TIMEOUT_SECS
        };

        // For Deep mode, register a per-evaluation host read-only MCP endpoint backed by
        // Clause #2 live re-verification on every tool call (dropped & revoked on exit).
        let (readonly_guard, readonly_mcp) = if is_deep {
            crate::task_runtime::mcp_http::ensure_space_mcp_http_endpoint().await?;
            let verify_handler = self.clone();
            let verify_link = link.clone();
            let verify_cfg = snapshotted_runtime_config.cloned();
            let verify_cancel = cancel_rx.clone();
            let ws_root = PathBuf::from(&link.workspace_path);
            let extra_roots: Vec<PathBuf> = link
                .runtime_workspace_roots
                .iter()
                .map(PathBuf::from)
                .collect();
            let baseline = supervisor.baseline_commit_oid.clone();
            let session = tokio::task::spawn_blocking(move || {
                Arc::new(ReviewReadOnlySession::new(
                    ws_root,
                    extra_roots,
                    baseline,
                    effective_targets,
                    Arc::new(move || {
                        if *verify_cancel.borrow()
                            || !verify_handler
                                .supervisor_snapshot_matches_live(&verify_link, verify_cfg.as_ref())
                        {
                            return Err(
                                "Supervisor evaluation was superseded by a configuration, model, or segment change"
                                    .to_owned(),
                            );
                        }
                        Ok(())
                    }),
                ))
            })
            .await
            .map_err(|_| "Could not initialize read-only supervisor session".to_owned())?;
            if session.is_aborted() {
                return Err("Workspace root is unavailable".to_owned());
            }
            let (guard, mcp_cfg) =
                crate::task_runtime::mcp_http::register_review_readonly_session(session)?;
            let bearer = guard.bearer_token();
            (Some(guard), Some((mcp_cfg.url, bearer)))
        } else {
            (None, None)
        };

        let verify_result = || {
            if let Some(guard) = &readonly_guard {
                guard.verify_result()?;
            }
            Ok::<_, String>(())
        };
        if uses_claude {
            let result = tokio::select! {
                biased;
                _ = cancel_rx.changed() => Ok(String::new()),
                res = run_isolated_claude_supervisor(
                    link,
                    &model_config,
                    instructions,
                    prompt,
                    readonly_mcp,
                    timeout_secs,
                ) => res,
            };
            verify_result()?;
            return result;
        }

        let mut request = ExecutionRequest {
            task_id: format!("supervisor-{}", link.local_task_id),
            subtask_id: format!("supervisor-evaluation-{}", now_ms()),
            model_config,
            system_prompt: instructions,
            prompt: Value::String(prompt),
            project_workspace_path: Some(link.workspace_path.clone()),
            runtime_workspace_roots: link.runtime_workspace_roots.clone(),
            runtime_project_key: link.runtime_project_key.clone(),
            ephemeral: true,
            new_session: true,
            ..ExecutionRequest::default()
        };
        request.extra.insert(
            "runtime_permission_profile".to_owned(),
            Value::String(":read-only".to_owned()),
        );
        // Note: Do NOT set `enable_tools: false` here because Codex `effective_instructions::text`
        // discards `request.system_prompt` when `enable_tools == false`. Tool & MCP isolation is
        // enforced directly by `agents::codex::supervisor_review::configure`.
        let mut marker = json!({
            "mode": effective_review_mode,
            "codexRoute": supervisor.codex_native_route,
        });
        if let Some((url, bearer)) = readonly_mcp {
            marker["mcpUrl"] = Value::String(url);
            marker["mcpBearer"] = Value::String(bearer);
        }
        request
            .extra
            .insert(SUPERVISOR_REVIEW_EXTRA_KEY.to_owned(), marker);
        self.apply_backend_connection(&mut request);
        let turn = tokio::select! {
            biased;
            _ = cancel_rx.changed() => return Ok(String::new()),
            res = tokio::time::timeout(
                Duration::from_secs(timeout_secs),
                self.codex_app_server
                    .run_turn_with_cancel(request, CodexAppServerTurnOptions::default()),
            ) => res
                .map_err(|_| "runtime supervisor model request timed out".to_owned())?
                .map_err(|error| format!("runtime supervisor model request failed: {error}"))?,
        };
        verify_result()?;
        match turn.outcome {
            ExecutionOutcome::Completed { content } => Ok(content),
            ExecutionOutcome::Failed { message } => Err(format!(
                "runtime supervisor model request failed: {message}"
            )),
            outcome => Err(format!(
                "runtime supervisor model request did not complete: {outcome:?}"
            )),
        }
    }

    async fn evaluate_supervisor_with_cloud_model(
        &self,
        selection: &Value,
        prompt: String,
    ) -> Result<String, String> {
        let model_ref = supervisor_model_reference(selection)?;
        self.complete_cloud_text(
            model_ref,
            &supervisor_model_instructions(),
            &Value::String(prompt),
            "wework-supervisor",
            SUPERVISOR_EVALUATION_TIMEOUT,
        )
        .await
        .map_err(|error| error.message)
    }

    fn record_delivered_correction(
        &self,
        evaluated: &RuntimeTaskLink,
        evaluation: &SupervisorEvaluation,
        source_turn_id: Option<&str>,
    ) {
        // The follow-up may have started. Its turn has changed but its route must match.
        let committed = self.store.update_task_metadata_when(
            &evaluated.local_task_id,
            |task| same_supervisor_config(task, evaluated),
            |task| {
                let supervisor = task.supervisor.as_mut().expect("checked supervisor");
                if supervisor
                    .completion_failures
                    .as_ref()
                    .is_some_and(|failure| {
                        Some(&failure.id) == evaluated.finished_turn_id().as_ref()
                    })
                {
                    supervisor.completion_failures = None;
                }
                append_supervisor_suggestion(task, evaluated, evaluation, source_turn_id, true);
            },
        );
        // Delivery already committed its slot even if the optional history write failed.
        if let Err(error) = &committed {
            log_executor_event(
                "runtime supervisor history write failed",
                &[("error", error.to_string())],
            );
        }
        if !matches!(committed, Ok(None)) {
            self.emit_supervisor_updated(&evaluated.local_task_id);
        }
    }

    async fn send_supervisor_correction(
        &self,
        local_task_id: &str,
        link: &RuntimeTaskLink,
        message: &str,
        scoped_send: Option<super::tasks::MessageSendContext>,
    ) -> Result<(), AppIpcError> {
        let client_user_message_id = format!("supervisor-correction-{}", uuid::Uuid::new_v4());
        let source = supervisor_message_source();
        let created_at = now_ms();
        let base_request = self
            .store
            .read_task(local_task_id, runtime_event_request_from_link)
            .unwrap_or_else(|| runtime_event_request_from_link(link));
        if !is_codex_runtime(&link.runtime) || scoped_send.is_some() {
            let response = self
                .send_supervisor_followup(
                    base_request,
                    link,
                    message,
                    &client_user_message_id,
                    scoped_send,
                )
                .await?;
            if response["accepted"] == true {
                return Ok(());
            }
            return Err(AppIpcError::new(
                "send_not_accepted",
                string_field(&response, "error")
                    .unwrap_or_else(|| "supervisor correction was rejected".to_owned()),
            ));
        }
        if self.is_active_local_task(local_task_id) {
            let expected = link.runtime_handle["lastTurnId"]
                .as_str()
                .ok_or_else(|| AppIpcError::new("bad_request", "Missing supervisor target turn"))?;
            let response = self
                .deliver_guidance(
                    json!({
                        "taskId": local_task_id,
                        "message": message,
                        "clientGuidanceId": client_user_message_id,
                        "source": source,
                    }),
                    None,
                    false,
                    false,
                    None,
                    Some(expected),
                )
                .await?;
            if response.get("accepted").and_then(Value::as_bool) == Some(true) {
                return Ok(());
            }
            if string_field(&response, "code").as_deref() != Some("no_active_turn") {
                let code =
                    string_field(&response, "code").unwrap_or_else(|| "guidance_failed".to_owned());
                return Err(AppIpcError::new(
                    code,
                    string_field(&response, "error")
                        .unwrap_or_else(|| "supervisor guidance was rejected".to_owned()),
                ));
            }
        }
        let thread_id = runtime_session_id_from_link(link)
            .ok_or_else(|| AppIpcError::new("bad_request", "runtime task session is not ready"))?;
        let mut request = supervisor_correction_request(
            base_request,
            local_task_id,
            link,
            message,
            format!("supervisor-correction-{}", now_ms()),
        );
        request.extra.insert(
            "client_user_message_id".to_owned(),
            Value::String(client_user_message_id.clone()),
        );
        if !link.project_plugin_ids.is_empty() {
            request.extra.insert(
                "project_plugin_ids".to_owned(),
                json!(link.project_plugin_ids),
            );
        }
        request.extra.insert(
            "runtime_message_source".to_owned(),
            Value::String("supervisor".to_owned()),
        );
        request.extra.insert(
            "runtime_generated_user_message".to_owned(),
            json!({
                "id": client_user_message_id,
                "message": message,
                "createdAt": created_at,
                "source": source.clone(),
            }),
        );
        self.mark_task_running_for_send(
            local_task_id,
            &thread_id,
            &link.workspace_path,
            &request,
            &json!({
                "clientUserMessageId": client_user_message_id,
                "message": message,
                "source": source.clone(),
            }),
        );
        let ephemeral = runtime_task_uses_ephemeral_codex_thread(link);
        self.spawn_turn(SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: local_task_id.to_owned(),
            runtime: "codex".to_owned(),
            request,
            send_payload: None,
            direct_thread_id: ephemeral.then(|| thread_id.clone()),
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: (!ephemeral).then_some(thread_id),
            initial_thread_goal: None,
        })
        .await
    }

    fn record_supervisor_error_guarded(&self, evaluated: &RuntimeTaskLink, error: String) {
        self.record_supervisor_failure(evaluated, error, false);
    }

    fn record_supervisor_failure(
        &self,
        evaluated: &RuntimeTaskLink,
        error: String,
        needs_approval: bool,
    ) {
        let mut recorded = false;
        let committed = self
            .store
            .update_task_metadata(&evaluated.local_task_id, |task| {
                recorded = false;
                let Some(supervisor) = matching_supervisor(task, evaluated) else {
                    return;
                };
                if supervisor.trigger_mode == TRIGGER_MODE_ON_TURN_COMPLETE {
                    if let Some(id) = evaluated.finished_turn_id() {
                        let count = supervisor.failure_count(&id).saturating_add(1);
                        supervisor.completion_failures =
                            Some(crate::runtime_work::response::CompletionFailures { id, count });
                    }
                }
                supervisor.status = if needs_approval { "disabled" } else { "error" }.to_owned();
                supervisor.last_error = Some(error.clone());
                supervisor.last_evaluated_at = Some(now_ms());
                supervisor.last_content_hash = None;
                recorded = true;
            });
        if committed.is_some() && recorded {
            self.emit_supervisor_updated(&evaluated.local_task_id);
        }
    }

    fn emit_supervisor_updated(&self, local_task_id: &str) {
        if let Some(link) = self.store.task_overview(local_task_id) {
            self.emit_supervisor_snapshot(local_task_id, link);
        }
    }

    fn emit_supervisor_snapshot(&self, local_task_id: &str, link: RuntimeTaskLink) {
        let mut request = runtime_event_request_from_link(&link);
        request.subtask_id = format!("supervisor-state-{}", now_ms());
        request.device_id = Some(self.device_id.clone());
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.supervisor.updated",
            local_task_id,
            &request,
            json!({"supervisor": link.supervisor.clone(), "task": self.local_task_json_with_permissions(link)}),
        );
    }
}

fn supervisor_message_source() -> Value {
    json!({"source":"supervisor","channel_type":"task_supervisor","channel_label":"助理监督"})
}

fn trim_suggestions(supervisor: &mut RuntimeSupervisorState) {
    if supervisor.suggestions.len() > 50 {
        // Never drop an outstanding delivery reservation to make room for another suggestion.
        if let Some(index) = supervisor
            .suggestions
            .iter()
            .position(|item| item.status != "pending" || item.accepted_client_message_id.is_none())
        {
            supervisor.suggestions.remove(index);
        }
    }
}

fn append_supervisor_suggestion(
    task: &mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
    evaluation: &SupervisorEvaluation,
    source_turn_id: Option<&str>,
    delivered: bool,
) {
    let supervisor = task.supervisor.as_mut().expect("checked supervisor");
    let now = now_ms();
    supervisor.suggestions.push(RuntimeSupervisorSuggestion {
        id: format!("supervisor-suggestion-{}", uuid::Uuid::new_v4()),
        message: evaluation.correction.clone().expect("checked correction"),
        rationale: evaluation.rationale.clone(),
        status: if delivered { "accepted" } else { "pending" }.to_owned(),
        created_at: now,
        resolved_at: delivered.then_some(now),
        source_turn_id: source_turn_id.map(str::to_owned),
        segment_id: evaluated.active_segment_id.clone(),
        target_turn_id: evaluated.runtime_handle["lastTurnId"]
            .as_str()
            .or(source_turn_id)
            .map(str::to_owned),
        target_request_id: resolution::request_id(evaluated).map(str::to_owned),
        config_revision: Some(evaluated.supervisor_config_revision),
        accepted_client_message_id: None,
        accepted_receipt: None,
    });
    trim_suggestions(supervisor);
    task.updated_at = now;
}

fn same_supervisor_turn(task: &RuntimeTaskLink, evaluated: &RuntimeTaskLink) -> bool {
    fn input_id(link: &RuntimeTaskLink) -> Option<&str> {
        link.supervisor.as_ref()?.input_id.as_deref()
    }
    let turn = |link: &RuntimeTaskLink| {
        link.execution_state.as_ref().map(|state| {
            (
                state.epoch.clone(),
                state.request_turn_id.clone(),
                state.latest_turn_id.clone(),
                state.started_at,
            )
        })
    };
    task.status == evaluated.status
        && (task.running == evaluated.running
            || (evaluated.running && task.status == "done" && task.completed_at.is_some()))
        && task.completed_at == evaluated.completed_at
        && task.runtime_handle["lastTurnId"] == evaluated.runtime_handle["lastTurnId"]
        && input_id(task) == input_id(evaluated)
        && resolution::request_id(task) == resolution::request_id(evaluated)
        && turn(task) == turn(evaluated)
}

fn matching_supervisor<'a>(
    task: &'a mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
) -> Option<&'a mut RuntimeSupervisorState> {
    if !matching_supervisor_ref(task, evaluated) {
        return None;
    }
    task.supervisor.as_mut()
}

fn matching_supervisor_ref(task: &RuntimeTaskLink, evaluated: &RuntimeTaskLink) -> bool {
    same_supervisor_turn(task, evaluated)
        && evaluated
            .supervisor_completion_id()
            .is_none_or(|completion_id| task.supervisor_completion_id() == Some(completion_id))
        && same_supervisor_config(task, evaluated)
}

fn same_supervisor_config(task: &RuntimeTaskLink, evaluated: &RuntimeTaskLink) -> bool {
    let Some(original) = evaluated.supervisor.as_ref() else {
        return false;
    };
    if task.status == "archived"
        || task.thread_id != evaluated.thread_id
        || task.workspace_path != evaluated.workspace_path
        || task.runtime != evaluated.runtime
        || task.active_segment_id != evaluated.active_segment_id
        || task.supervisor_config_revision != evaluated.supervisor_config_revision
    {
        return false;
    }
    task.supervisor.as_ref().is_some_and(|current| {
        current.mode == original.mode
            && current.instructions == original.instructions
            && current.model_selection == original.model_selection
            && current.claude_native_endpoint == original.claude_native_endpoint
            && current.model_interface_route == original.model_interface_route
            && current.codex_native_route == original.codex_native_route
            && current.interval_seconds == original.interval_seconds
            && current.review_mode == original.review_mode
            && current.trigger_mode == original.trigger_mode
            && current.review_targets == original.review_targets
            && current.baseline_commit_oid == original.baseline_commit_oid
            && current.data_egress_acknowledged == original.data_egress_acknowledged
    })
}

fn validate_supervisor_completion_transcript(
    completion_id: Option<&str>,
    thread: &Value,
    messages: &[Value],
) -> Result<(), String> {
    if let Some(turn_id) = completion_id.and_then(|id| id.strip_prefix("turn:")) {
        let completed_turn_visible = thread["turns"].as_array().is_some_and(|turns| {
            turns
                .iter()
                .any(|turn| turn["id"] == turn_id && turn["status"] == "completed")
        });
        let latest_reply_matches = messages
            .iter()
            .rev()
            .find(|message| message["role"] == "assistant")
            .is_some_and(|message| message["turnId"] == turn_id);
        if !completed_turn_visible || !latest_reply_matches {
            return Err("completed turn is not ready for supervision".to_owned());
        }
    }
    Ok(())
}

// Suggest-only checks still need a current reply, but never gate notifications.
fn supervisor_review_id(link: &RuntimeTaskLink) -> Option<String> {
    let sup = link.supervisor.as_ref()?;
    if sup.mode == "suggest"
        && sup.trigger_mode == TRIGGER_MODE_ON_TURN_COMPLETE
        && sup.status != "disabled"
        && !link.running
        && link.status == "done"
    {
        return link.finished_turn_id();
    }
    link.supervisor_completion_id()
}

fn apply_supervisor_evaluation(
    task: &mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
    snapshot_at: i64,
    content_hash: String,
    approval: Option<bool>,
) -> bool {
    let Some(supervisor) = matching_supervisor(task, evaluated) else {
        return false;
    };
    // A proposed correction still needs to be dispatched. Only a completed
    // evaluation or accepted delivery clears prior failures for this turn.
    if approval != Some(false) || supervisor.mode != "auto" {
        supervisor.completion_failures = None;
    }
    supervisor.last_evaluated_at = Some(snapshot_at);
    supervisor.last_content_hash = Some(content_hash);
    supervisor.last_error = None;
    supervisor.status = "active".to_owned();
    if let Some((completion_id, approved)) = supervisor_review_id(evaluated).zip(approval) {
        supervisor.completion_review = Some(RuntimeSupervisorCompletionReview::Reviewed {
            completion_id,
            approved,
        });
    }
    true
}

fn supervisor_correction_request(
    mut request: ExecutionRequest,
    local_task_id: &str,
    link: &RuntimeTaskLink,
    message: &str,
    subtask_id: String,
) -> ExecutionRequest {
    turns::clear_previous_input(&mut request);
    request.task_id = local_task_id.to_owned();
    request.subtask_id = subtask_id;
    // The previous caller's journal identity cannot be reused by an automatic send.
    for field in [
        "runtime_command_id",
        "runtime_command_input",
        "client_user_message_id",
    ] {
        request.extra.remove(field);
    }
    request.prompt = Value::String(message.to_owned());
    request.history.clear();
    request.new_session = false;
    request.message_id = None;
    request.backend_url = None;
    request.auth_token = None;
    request.runtime_auth_token = None;
    request.skill_identity_token = None;
    request.system_prompt = link.project_instructions.clone();
    request.project_workspace_path = Some(link.workspace_path.clone());
    request.runtime_workspace_roots = link.runtime_workspace_roots.clone();
    request.runtime_project_key = link.runtime_project_key.clone();
    request.ephemeral = link.ephemeral;
    request
}

fn checked_review_targets(
    mode: &str,
    raw: Option<&Value>,
    acknowledged: bool,
) -> Result<ReviewTargets, String> {
    let targets = ReviewTargets::from_value(raw)?;
    if !acknowledged && (mode == REVIEW_MODE_DEEP || targets != ReviewTargets::default()) {
        return Err("Save supervisor settings before sharing workspace content".to_owned());
    }
    Ok(targets)
}

pub(super) async fn prepare_supervisor_baseline(
    supervisor: &mut RuntimeSupervisorState,
    workspace: &str,
) -> Result<(), AppIpcError> {
    if supervisor.data_egress_acknowledged
        && supervisor.baseline_commit_oid.is_none()
        && !workspace.trim().is_empty()
    {
        supervisor.baseline_commit_oid = workspace_baseline(workspace).await?;
    }
    Ok(())
}

pub(super) async fn workspace_baseline(workspace: &str) -> Result<Option<String>, AppIpcError> {
    let workspace = PathBuf::from(workspace);
    tokio::task::spawn_blocking(move || resolve_head_commit_oid(&workspace))
        .await
        .map_err(|_| AppIpcError::new("internal_error", "Supervisor baseline lookup failed"))
}

// Only an absent setting can inherit a saved value or a legacy default.
fn supervisor_option<'a, T: Deserialize<'a>>(
    payload: &'a Value,
    name: &str,
    alias: &str,
) -> Result<Option<T>, AppIpcError> {
    let invalid = || AppIpcError::new("bad_request", format!("Invalid supervisor {name}"));
    match (payload.get(name), payload.get(alias)) {
        (Some(a), Some(b)) if a != b => Err(invalid()),
        (Some(value), _) | (None, Some(value)) => {
            T::deserialize(value).map(Some).map_err(|_| invalid())
        }
        (None, None) => Ok(None),
    }
}

fn requested_review_mode(payload: &Value) -> Result<Option<String>, AppIpcError> {
    supervisor_option::<&str>(payload, "reviewMode", "review_mode")?
        .map(|raw| validate_review_mode(raw.trim()).map_err(|e| AppIpcError::new("bad_request", e)))
        .transpose()
}

pub(super) fn configured_supervisor(
    payload: &Value,
    existing: Option<RuntimeSupervisorState>,
) -> Result<RuntimeSupervisorState, AppIpcError> {
    let mode = match payload.get("mode") {
        None => SupervisorMode::Auto,
        Some(value) => SupervisorMode::deserialize(value).map_err(|_| {
            AppIpcError::new("bad_request", "supervisor mode must be suggest or auto")
        })?,
    };
    let instructions = match payload.get("instructions") {
        Some(Value::String(value)) => value.trim().to_owned(),
        None => String::new(),
        Some(_) => {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid supervisor instructions",
            ))
        }
    };
    let model_selection = payload
        .get("modelSelection")
        .or_else(|| payload.get("model_selection"))
        .cloned()
        .or_else(|| {
            existing
                .as_ref()
                .and_then(|supervisor| supervisor.model_selection.clone())
        });
    let Some(model_selection) = model_selection else {
        return Err(AppIpcError::new(
            "bad_request",
            "supervisor model is required",
        ));
    };
    validate_supervisor_model_selection(&model_selection)
        .map_err(|error| AppIpcError::new("bad_request", error))?;
    // Direct control configures periodic conversation checks. An older desktop
    // can change the reviewer without knowing about scheduling or workspace access.
    let previous_settings = existing
        .as_ref()
        .filter(|_| payload.get("expectedSupervisorTarget").is_none());
    // A new runtime config may route the same display name to a different endpoint.
    let inherited_review = previous_settings.filter(|previous| {
        previous.model_selection.as_ref() == Some(&model_selection)
            && payload.get("modelConfig").is_none()
            && payload.get("model_config").is_none()
    });
    let review_mode = requested_review_mode(payload)?.unwrap_or_else(|| {
        inherited_review
            .map(|s| s.review_mode.clone())
            .unwrap_or_else(|| REVIEW_MODE_FAST.to_owned())
    });
    let explicit_trigger_mode =
        supervisor_option::<&str>(payload, "triggerMode", "trigger_mode")?.map(str::trim);
    let trigger_mode = match explicit_trigger_mode {
        Some(raw) => validate_trigger_mode(raw).map_err(|e| AppIpcError::new("bad_request", e))?,
        None => previous_settings
            .map(|s| s.trigger_mode.clone())
            .unwrap_or_else(|| TRIGGER_MODE_INTERVAL.to_owned()),
    };
    let interval_seconds =
        supervisor_option::<u64>(payload, "intervalSeconds", "interval_seconds")?.unwrap_or(
            if explicit_trigger_mode == Some(TRIGGER_MODE_INTERVAL) {
                60
            } else {
                SUPERVISOR_DEFAULT_INTERVAL_SECONDS
            },
        );
    if !SUPERVISOR_INTERVAL_SECONDS.contains(&interval_seconds) {
        return Err(AppIpcError::new(
            "bad_request",
            "supervisor interval must be 10, 30, 60, or 300 seconds",
        ));
    }
    if trigger_mode == TRIGGER_MODE_INTERVAL && review_mode == REVIEW_MODE_DEEP {
        return Err(AppIpcError::new(
            "bad_request",
            "Interval trigger only supports fast mode; use on_turn_complete or manual for deep read-only checks",
        ));
    }
    if explicit_trigger_mode == Some(TRIGGER_MODE_INTERVAL) && interval_seconds < 60 {
        return Err(AppIpcError::new(
            "bad_request",
            "Interval trigger requires an interval of at least 60 seconds",
        ));
    }
    let raw_targets = payload
        .get("reviewTargets")
        .or_else(|| payload.get("review_targets"))
        .or_else(|| inherited_review.and_then(|s| s.review_targets.as_ref()));
    let max_auto_corrections_per_user_turn = supervisor_option::<u32>(
        payload,
        "maxAutoCorrectionsPerUserTurn",
        "max_auto_corrections_per_user_turn",
    )?
    .unwrap_or_else(|| {
        existing.as_ref().map_or(DEFAULT_MAX_AUTO_CORRECTIONS, |s| {
            s.max_auto_corrections_per_user_turn
        })
    });
    if !(MIN_AUTO_CORRECTIONS..=MAX_AUTO_CORRECTIONS).contains(&max_auto_corrections_per_user_turn)
    {
        return Err(AppIpcError::new(
            "bad_request",
            format!("maxAutoCorrectionsPerUserTurn must be between {MIN_AUTO_CORRECTIONS} and {MAX_AUTO_CORRECTIONS}"),
        ));
    }
    let data_egress_acknowledged = supervisor_option::<bool>(
        payload,
        "dataEgressAcknowledged",
        "data_egress_acknowledged",
    )?
    .unwrap_or_else(|| inherited_review.is_some_and(|s| s.data_egress_acknowledged));
    let review_targets =
        checked_review_targets(&review_mode, raw_targets, data_egress_acknowledged)
            .map_err(|e| AppIpcError::new("bad_request", e))?
            .to_value();
    let baseline_commit_oid = existing
        .as_ref()
        .filter(|state| data_egress_acknowledged && state.data_egress_acknowledged)
        .and_then(|s| s.baseline_commit_oid.clone());
    Ok(RuntimeSupervisorState {
        mode: match mode {
            SupervisorMode::Suggest => "suggest",
            SupervisorMode::Auto => "auto",
        }
        .to_owned(),
        status: "active".to_owned(),
        instructions,
        model_selection: Some(model_selection),
        claude_native_endpoint: None,
        model_interface_route: None,
        codex_native_route: None,
        interval_seconds,
        review_mode,
        trigger_mode,
        review_targets,
        baseline_commit_oid,
        max_auto_corrections_per_user_turn,
        consecutive_auto_corrections: existing
            .as_ref()
            .map_or(0, |s| s.consecutive_auto_corrections),
        resume_auto_on_user_send: false,
        data_egress_acknowledged,
        last_evaluated_at: None,
        last_content_hash: None,
        last_error: None,
        completion_review: None,
        completion_failures: None,
        input_id: None,
        suggestions: existing
            .map(|supervisor| supervisor.suggestions)
            .unwrap_or_default(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SupervisorEvaluation {
    #[serde(default)]
    correction: Option<String>,
    #[serde(default)]
    rationale: String,
}

fn parse_supervisor_evaluation(
    content: &str,
    final_review: bool,
) -> Result<SupervisorEvaluation, String> {
    let trimmed = content.trim();
    let json_text = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .strip_suffix("```")
        .unwrap_or(trimmed)
        .trim();
    let value: Value = serde_json::from_str(json_text)
        .map_err(|error| format!("invalid supervisor evaluation: {error}"))?;
    if final_review
        && !value.get("correction").is_some_and(|decision| {
            decision.is_null()
                || decision
                    .as_str()
                    .is_some_and(|text| !text.trim().is_empty())
        })
    {
        return Err(
            "invalid supervisor evaluation: final review requires a correction decision".to_owned(),
        );
    }
    serde_json::from_value(value).map_err(|error| format!("invalid supervisor evaluation: {error}"))
}

fn supervisor_model_instructions() -> String {
    supervisor_instructions_for_mode(REVIEW_MODE_FAST, &supervisor_output_schema())
}

fn supervisor_output_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "correction": {
                "anyOf": [
                    {"type": "string", "minLength": 1},
                    {"type": "null"}
                ]
            },
            "rationale": {"type": "string"}
        },
        "required": ["correction", "rationale"],
        "additionalProperties": false
    })
}

fn supervisor_response(link: &RuntimeTaskLink) -> Value {
    json!({
        "success": true,
        "accepted": true,
        "taskId": link.local_task_id,
        "runtime": link.runtime,
        "supervisor": link.supervisor,
    })
}

fn supervisor_model_reference(selection: &Value) -> Result<Value, String> {
    let name = string_field(selection, "modelName")
        .ok_or_else(|| "supervisor model name is missing".to_owned())?;
    let model_type = string_field(selection, "modelType")
        .ok_or_else(|| "supervisor model type is missing".to_owned())?;
    if !["public", "user", "group"].contains(&model_type.as_str()) {
        return Err("supervisor requires a public, user, or group cloud model".to_owned());
    }
    let options = selection
        .get("options")
        .and_then(Value::as_object)
        .ok_or_else(|| "supervisor cloud model options are missing".to_owned())?;
    let namespace = options
        .get("weworkCloudModelNamespace")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "supervisor cloud model namespace is missing".to_owned())?;
    let resource_user_id = options
        .get("weworkCloudModelResourceUserId")
        .and_then(Value::as_str)
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| "supervisor cloud model resource user id is missing".to_owned())?;
    Ok(json!({
        "name": name,
        "type": model_type,
        "namespace": namespace,
        "resource_user_id": resource_user_id,
    }))
}

fn supervisor_model_type(selection: &Value) -> Option<String> {
    string_field(selection, "modelType").or_else(|| string_field(selection, "model_type"))
}

fn supervisor_uses_codex(config: &Value) -> bool {
    matches!(
        config["wework_model_kind"].as_str(),
        Some("codex-official" | "codex-provider")
    ) || (config["model_provider"].is_string()
        && config.pointer("/runtime_config/codex/use_user_config") == Some(&Value::Bool(true)))
}

fn supervisor_supports_deep_mode(
    selection: Option<&Value>,
    runtime_config: Option<&Value>,
) -> bool {
    let Some(selection) = selection else {
        return false;
    };
    if supervisor_model_type(selection).as_deref() != Some("runtime") {
        return false;
    }
    let Some(config) = runtime_config else {
        return false;
    };
    if is_generic_acp_supervisor_config(config) {
        return false;
    }
    supervisor_uses_codex(config) || supervisor_uses_claude_code(config)
}

fn validate_supervisor_model_selection(selection: &Value) -> Result<(), String> {
    let name = string_field(selection, "modelName")
        .or_else(|| string_field(selection, "model_name"))
        .ok_or_else(|| "supervisor model name is missing".to_owned())?;
    if name.trim().is_empty() {
        return Err("supervisor model name is missing".to_owned());
    }
    match supervisor_model_type(selection).as_deref() {
        Some("runtime") => {
            let provider_instance = string_field(&selection["options"], "providerInstanceId");
            if name.starts_with("acp:")
                || provider_instance
                    .as_deref()
                    .is_some_and(|id| id != "claude_code")
                || string_field(&selection["options"], "runnerModelRuntime").as_deref()
                    == Some("acp")
            {
                return Err(
                    "Generic ACP providers are not supported as background supervisors".to_owned(),
                );
            }
            if selection_is_claude_code(selection) {
                return Ok(());
            }
            if ["nativeModelId", "runnerModelProvider"]
                .iter()
                .any(|key| string_field(&selection["options"], key).is_some())
            {
                return Err(
                    "Native execution tool accounts cannot evaluate supervisor requests".to_owned(),
                );
            }
            Ok(())
        }
        Some("public" | "user" | "group") => supervisor_model_reference(selection).map(drop),
        Some(_) => Err("supervisor model type is unsupported".to_owned()),
        None => Err("supervisor model type is missing".to_owned()),
    }
}

fn supervisor_session_ready(link: &RuntimeTaskLink) -> bool {
    if link.status == "archived" {
        return false;
    }
    match link.runtime.as_str() {
        "claude_code" | "acp" => {
            providers::stored_session_id(link).is_some_and(|id| !id.trim().is_empty())
        }
        _ => runtime_session_id_from_link(link).is_some(),
    }
}

fn supervisor_needs_scheduled_check(link: &RuntimeTaskLink, active: bool, now: i64) -> bool {
    next_supervisor_check(link, active).is_some_and(|deadline| deadline <= now)
}

pub(in crate::runtime_work) fn supervisor_deadline(link: &RuntimeTaskLink) -> Option<i64> {
    next_supervisor_check(link, link.running)
}

fn next_supervisor_check(link: &RuntimeTaskLink, active: bool) -> Option<i64> {
    let sup = link.supervisor.as_ref()?;
    if link.status == "archived"
        || sup.status == "disabled"
        || sup.trigger_mode == TRIGGER_MODE_MANUAL
    {
        return None;
    }
    let interval = i64::try_from(sup.interval_seconds)
        .unwrap_or(i64::MAX)
        .saturating_mul(1000);
    if sup.trigger_mode == TRIGGER_MODE_ON_TURN_COMPLETE {
        if active || link.running || link.status != "done" {
            return None;
        }
        if !supervisor_session_ready(link) {
            return None;
        }
        let completed = link.completed_at?;
        let Some(last) = sup.last_evaluated_at else {
            return Some(0);
        };
        if completed > last {
            return Some(0);
        }
        let backoff = interval.max(60_000);
        if sup.status == "error" && sup.last_error.is_some() {
            let id = link.finished_turn_id()?;
            if sup.completion_failures.as_ref().is_some_and(|f| f.id != id) {
                return Some(0);
            }
            return (!sup.retries_exhausted(&id)).then(|| last.saturating_add(backoff));
        }
        // Older suggest-only snapshots (including breaker notices) recorded
        // a completed evaluation by timestamp without a per-turn decision.
        if sup.mode == "suggest" && sup.status == "active" && sup.completion_review.is_none() {
            return None;
        }
        let id = supervisor_review_id(link)?;
        match sup.reviewed_completion(&id) {
            Some(false) if sup.mode == "suggest" => return None,
            None => return Some(0),
            Some(true) => return None,
            Some(false) => {
                return (!sup.retries_exhausted(&id)).then(|| last.saturating_add(backoff))
            }
        }
    }
    if sup.review_mode == REVIEW_MODE_DEEP {
        return None;
    }
    let Some(last) = sup.last_evaluated_at else {
        return Some(0);
    };
    let deadline = last.saturating_add(interval);
    if !active {
        if let Some(id) = link
            .supervisor_completion_id()
            .filter(|_| sup.last_error.is_none())
        {
            return match sup.reviewed_completion(&id) {
                None => Some(0),
                Some(true) => None,
                Some(false) => Some(deadline),
            };
        }
        if link.completed_at.is_some_and(|t| t > last) {
            return Some(0);
        }
    }
    (active || sup.last_content_hash.is_none()).then_some(deadline)
}

fn should_skip_unchanged_content(
    supervisor: &RuntimeSupervisorState,
    content_hash: &str,
    completion_id: Option<&str>,
    force: bool,
) -> bool {
    let needs_completion_review =
        completion_id.is_some_and(|id| supervisor.reviewed_completion(id) != Some(true));
    !force
        && !needs_completion_review
        && supervisor.last_content_hash.as_deref() == Some(content_hash)
}

struct VisibleAiProgress {
    latest: String,
    context: Vec<String>,
}

fn visible_ai_progress(messages: Vec<Value>) -> Result<Option<VisibleAiProgress>, String> {
    let mut assistant_messages = messages
        .into_iter()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("assistant"))
        .rev()
        .take(SUPERVISOR_VISIBLE_MESSAGES)
        .collect::<Vec<_>>();
    let Some(latest_assistant_message) = assistant_messages.first() else {
        return Ok(None);
    };
    let latest =
        serde_json::to_string(&latest_assistant_message).map_err(|error| error.to_string())?;
    let context = assistant_messages
        .drain(1..)
        .rev()
        .map(|message| {
            serde_json::to_string(&message)
                .map(|content| truncate_visible_tail(&content, SUPERVISOR_CONTEXT_CONTENT_CHARS))
                .map_err(|error| error.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some(VisibleAiProgress {
        latest: truncate_visible_tail(&latest, SUPERVISOR_LATEST_CONTENT_CHARS),
        context,
    }))
}

fn content_hash(content: &VisibleAiProgress) -> String {
    let content = json!({
        "latest": content.latest,
        "context": content.context,
    });
    format!(
        "{:x}",
        Sha256::digest(format!("{SUPERVISOR_PROMPT_VERSION}:{content}").as_bytes())
    )
}

fn empty_content_hash() -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("{SUPERVISOR_PROMPT_VERSION}:empty").as_bytes())
    )
}

fn recently_sent_same_correction(
    supervisor: &RuntimeSupervisorState,
    correction: &str,
    now: i64,
) -> bool {
    supervisor.suggestions.iter().rev().any(|suggestion| {
        suggestion.status == "accepted"
            && suggestion.message.trim() == correction
            && now.saturating_sub(suggestion.created_at) <= SUPERVISOR_REPEAT_CORRECTION_WINDOW_MS
    })
}

fn truncate_visible_tail(value: &str, max_chars: usize) -> String {
    let char_count = value.chars().count();
    if char_count <= max_chars {
        return value.to_owned();
    }
    value.chars().skip(char_count - max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::response::local_task_json;

    #[test]
    fn configured_http_supervisor_reviews_without_codex_or_tools() {
        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let _homes = [
            "WEGENT_EXECUTOR_HOME",
            "WEGENT_CAPABILITIES_HOME",
            "WEGENT_WORKBENCH_HOME",
            "WEGENT_CODEX_HOME",
            "CODEX_HOME",
        ]
        .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
        crate::test_env::runtime()
            .block_on(async {
                use axum::{routing::post, Json, Router};

                let (requests, mut received) = mpsc::unbounded_channel();
                let output = json!({"correction": null, "rationale": "On track"}).to_string();
                let reply = format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type":"response.output_text.delta", "delta":output}),
                    json!({"type":"response.completed", "response":{"status":"completed"}})
                );
                let app = Router::new().route(
                    "/v1/responses",
                    post(move |Json(body): Json<Value>| async move {
                        requests.send(body).unwrap();
                        ([("content-type", "text/event-stream")], reply)
                    }),
                );
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
                let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let binary = home.path().join("missing-codex");
                let open = || {
                    let mut handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                        "supervisor-http", binary.to_str().unwrap(), broadcast::channel(8).0,
                        None, None,
                    );
                    handler.store = RuntimeWorkStore::open_device(
                        home.path().join("index.json"), &home.path().join("tasks.sqlite"), true,
                    );
                    handler
                };
                let handler = open();
                let scope = "a".repeat(64);
                let mut link = completed_supervised_task();
                link.runtime = "claude_code".into();
                link.workspace_path = home.path().to_string_lossy().into_owned();
                link.runtime_handle["executorSession"] = json!({"sessionId":"thread"});
                link.runtime_handle["messages"] = json!([{
                    "role":"assistant", "id":"message", "content":"Visible task progress",
                    "turnId":"first", "status":"done"
                }]);
                let settings = |profile: &str, model: &str| json!({
                    "taskId":"task","mode":"suggest","triggerMode":"manual","reviewMode":"fast",
                    "modelSelection":{"modelType":"runtime","modelName":format!("local-model:{profile}")},
                    "modelConfig":{
                        "wework_model_kind":"model-interface", "upstream_api_format":"openai-responses",
                        "base_url":base_url, "model_id":model
                    }
                });
                // The legacy scheduler saved the selection without a destination.
                // A restart must release the completion notification until consent is renewed.
                let review = settings("review","review");
                link.supervisor.as_mut().unwrap().model_selection = Some(review["modelSelection"].clone());
                handler.store.try_create_scoped_task(link, &scope, "first").unwrap();
                let legacy = open();
                legacy.dispatch_method("runtime.models.sync_creation_profiles",json!({"profiles":[{
                    "runtime":"text", "modelName":"local-model:review","label":"review",
                    "modelConfig":review["modelConfig"]
                }]})).await.unwrap();
                assert_eq!(legacy.scan_due_supervised_task_ids(now_ms()), ["task"]);
                assert!(legacy.schedule_supervisor_evaluation("task".into(), None, false));
                interval_tests::wait_for_finish(&legacy).await;
                let paused = open();
                let task = paused.store.get_task("task").unwrap();
                assert_eq!(task.supervisor.as_ref().unwrap().status, "disabled");
                assert_eq!(local_task_json(task)["supervisorCompletionPending"], false);
                assert!(paused.scan_due_supervised_task_ids(i64::MAX).is_empty());
                let error = paused.dispatch_method("runtime.tasks.supervisor.run_now",json!({"taskId":"task"})).await.unwrap_err();
                assert_eq!(error.code, APPROVAL_REQUIRED);
                assert!(received.is_empty());
                handler.dispatch_method("runtime.tasks.supervisor.set", review).await.unwrap();
                let link = handler.store.task_overview("task").unwrap();
                let snap = handler.supervisor_runtime_config(&link).await.unwrap();
                let (_cancel_tx, mut cancel_rx) = watch::channel(false);
                let result = handler
                    .evaluate_supervisor_with_runtime_model(
                        &link,
                        link.supervisor.as_ref().unwrap(),
                        snap.as_ref(),
                        REVIEW_MODE_FAST,
                        ReviewTargets::default(),
                        "Visible task progress".to_owned(),
                        &mut cancel_rx,
                    )
                    .await;
                assert_eq!(result.unwrap(), output);
                let request = received.try_recv().unwrap();
                assert_eq!(request["model"], "review");
                assert_eq!(request["tools"], json!([]));
                assert_eq!(request["input"][0]["content"], "Visible task progress");
                // A different command for this scoped ID fails during durable admission.
                // Its route must never replace the one that owns the conversation.
                let error = handler.create_scoped_personal_task(json!({
                    "accountScope":scope, "createParams":{
                        "taskId":"task", "commandId":"another-create", "runtime":"claude_code",
                        "workspacePath": home.path(), "message":"Start",
                        "executionRequest": {"task_id":"task","subtask_id":"second","user_id":7,"prompt":"Start","new_session":true},
                        "initialSupervisor": settings("review","rejected")
                    }
                })).await.unwrap_err();
                assert_eq!(error.code, "runtime_task_save_failed", "{error:?}");
                assert!(error.message.contains("Task already exists"), "{error:?}");

                let peer = open();
                for (step, (profile, model)) in [("review","review"),("other","other"),("other","updated"),("review","review"),("other","other")].into_iter().enumerate() {
                    if step > 0 {
                        let change = settings(profile, model);
                        handler.sync_creation_model_profiles(json!({"profiles":[{
                            "runtime":"text","modelName":change["modelSelection"]["modelName"],
                            "label":profile,"modelConfig":change["modelConfig"]
                        }]})).unwrap();
                        peer.dispatch_method("runtime.tasks.supervisor.set", change).await.unwrap();
                        assert!(!handler.supervisor_snapshot_matches_live(&link, snap.as_ref()));
                    }
                    handler.dispatch_method("runtime.tasks.supervisor.run_now", json!({"taskId":"task"})).await.unwrap();
                    interval_tests::wait_for_check(&handler).await;
                    let request = received.try_recv().unwrap();
                    assert_eq!(request["model"], model);
                    assert!(request["input"][0]["content"].as_str().unwrap().contains("Visible task progress"));
                    assert!(received.is_empty());
                }
                // A catalog update alone must not grant a replacement route the saved consent.
                let original = settings("other", "other");
                let mut approved = original.clone();
                approved["dataEgressAcknowledged"] = json!(true);
                handler.dispatch_method("runtime.tasks.supervisor.set", approved).await.unwrap();
                let mut moved = original["modelConfig"].clone();
                moved["request_url"] = json!(format!("{base_url}/responses?route=other"));
                let catalog = |config: &Value| json!({"profiles":[{
                    "runtime":"text","modelName":"local-model:other","label":"other","modelConfig":config
                }]});
                let reopened = open();
                for executor in [&handler, &reopened] {
                    for profiles in [catalog(&moved), json!({"profiles":[]}), catalog(&settings("other","changed")["modelConfig"])] {
                        executor.dispatch_method("runtime.models.sync_creation_profiles",profiles).await.unwrap();
                        executor.dispatch_method("runtime.tasks.supervisor.run_now",json!({"taskId":"task"})).await.unwrap();
                        interval_tests::wait_for_finish(executor).await;
                        assert!(received.is_empty(),"A changed or disabled profile received a review");
                        let state = executor.store.task_overview("task").unwrap().supervisor.unwrap();
                        assert_eq!(state.status,"error","{:?}",state.last_error);
                        assert!(state.last_error.is_some());
                    }
                    executor.dispatch_method("runtime.models.sync_creation_profiles",catalog(&original["modelConfig"])).await.unwrap();
                    executor.dispatch_method("runtime.tasks.supervisor.run_now",json!({"taskId":"task"})).await.unwrap();
                    interval_tests::wait_for_check(executor).await;
                    assert_eq!(received.try_recv().unwrap()["model"],"other");
                }
                server.abort();
                // Reconfiguration authorizes the new service. While it is responding,
                // removal must retire that result, and an unchanged sync must not.
                let (endpoint, mut pending, service) = interval_tests::blocked_reviews().await;
                let mut authorized = original;
                authorized["modelConfig"]["base_url"] = json!(endpoint);
                let current = catalog(&authorized["modelConfig"]);
                handler.dispatch_method("runtime.tasks.supervisor.set",authorized).await.unwrap();
                for (revoked, reply) in [(true, Some("Check the totals")), (true, None), (false, Some("Check the totals")), (false, None)] {
                    handler.dispatch_method("runtime.models.sync_creation_profiles",current.clone()).await.unwrap();
                    handler.dispatch_method("runtime.tasks.supervisor.run_now",json!({"taskId":"task"})).await.unwrap();
                    let (request, release) = tokio::time::timeout(Duration::from_secs(5),pending.recv()).await
                        .expect("reconfigured supervisor did not contact the new service").unwrap();
                    assert_eq!(request["model"],"other");
                    let update = if revoked { json!({"profiles":[]}) } else { current.clone() };
                    handler.dispatch_method("runtime.models.sync_creation_profiles",update).await.unwrap();
                    release.send(reply).unwrap();
                    interval_tests::wait_for_finish(&handler).await;
                    let state = handler.store.task_overview("task").unwrap().supervisor.unwrap();
                    let failed = !revoked && reply.is_none();
                    assert_eq!(state.status,if failed { "error" } else { "active" },"{:?}",state.last_error);
                    assert_eq!(state.last_error.is_some(), failed);
                    assert_eq!(state.suggestions.len(),usize::from(!revoked));
                }
                service.abort();
                assert!(!binary.exists());
            });
    }

    #[test]
    fn correction_request_preserves_the_original_execution_route_and_capabilities() {
        let source = ExecutionRequest {
            task_id: "task-old".to_owned(),
            subtask_id: "turn-old".to_owned(),
            bot: json!([{"id": 7, "shell_type": "CodeX"}]),
            model_config: json!({
                "model_id": "gpt-5.6-luna",
                "codex_model_provider": "wework-e2e",
                "api_key": "model-secret",
                "runtime_config": {
                    "codex": {
                        "use_user_config": true,
                        "use_proxy": true,
                        "proxy_url": "http://127.0.0.1:7890"
                    }
                }
            }),
            prompt: Value::String("original prompt".to_owned()),
            history: vec![json!({"role": "user", "content": "old history"})],
            mcp_servers: vec![json!({"name": "project-mcp"})],
            message_id: Some(42),
            direct_owner_id: Some(7),
            auth_token: Some("task-token".to_owned()),
            runtime_auth_token: Some("runtime-token".to_owned()),
            skill_identity_token: Some("skill-token".to_owned()),
            extra: serde_json::Map::from_iter([
                ("user_id".into(), json!(7)),
                ("client_user_message_id".into(), json!("original-message")),
                ("runtime_command_id".into(), json!("original-command")),
                (
                    "runtime_command_input".into(),
                    json!({"recoveryId":"original-command"}),
                ),
                ("skill_names".to_owned(), json!(["project-skill"])),
                (
                    "runtime_permission_profile".to_owned(),
                    Value::String("danger-full-access".to_owned()),
                ),
            ]),
            ..ExecutionRequest::default()
        };
        let mut runtime_handle = json!({});
        store_runtime_execution_request(&mut runtime_handle, &source);
        assert_eq!(
            runtime_handle["executionRequest"]["runtime_command_id"],
            "original-command"
        );
        let link = RuntimeTaskLink {
            local_task_id: "task-current".to_owned(),
            workspace_path: "/workspace/project".to_owned(),
            ephemeral: false,
            runtime_project_key: Some("local:/workspace/project".to_owned()),
            runtime_workspace_roots: vec![
                "/workspace/project".to_owned(),
                "/workspace/shared".to_owned(),
            ],
            project_instructions: "Current project instructions".to_owned(),
            runtime_handle,
            ..RuntimeTaskLink::default()
        };

        let request = supervisor_correction_request(
            runtime_event_request_from_link(&link),
            &link.local_task_id,
            &link,
            "SUPERVISOR_CORRECTION",
            "supervisor-correction-1".to_owned(),
        );

        assert_eq!(request.task_id, "task-current");
        assert_eq!(request.subtask_id, "supervisor-correction-1");
        assert_eq!(request.prompt, "SUPERVISOR_CORRECTION");
        assert_eq!(request.extra["user_id"], 7);
        assert_eq!(request.direct_owner_id, None);
        assert!(!request.extra.contains_key("runtime_command_id"));
        assert!(!request.extra.contains_key("runtime_command_input"));
        assert!(!request.extra.contains_key("client_user_message_id"));
        assert!(request.history.is_empty());
        assert_eq!(request.message_id, None);
        assert!(!request.new_session);
        assert_eq!(request.model_config["model_id"], "gpt-5.6-luna");
        assert_eq!(request.model_config["codex_model_provider"], "wework-e2e");
        assert!(request.model_config.get("api_key").is_none());
        assert_eq!(request.bot, source.bot);
        assert_eq!(request.mcp_servers, source.mcp_servers);
        assert_eq!(request.auth_token, None);
        assert_eq!(request.runtime_auth_token, None);
        assert_eq!(request.skill_identity_token, None);
        assert_eq!(request.extra["skill_names"], json!(["project-skill"]));
        assert_eq!(
            request.extra["runtime_permission_profile"],
            "danger-full-access"
        );
        assert_eq!(
            request.runtime_workspace_roots,
            vec!["/workspace/project", "/workspace/shared"]
        );
    }

    #[test]
    fn rejects_runtime_model_for_supervisor_evaluation() {
        let error = supervisor_model_reference(&json!({
            "modelName": "gpt-5.6-sol",
            "modelType": "runtime",
            "options": {}
        }))
        .expect_err("runtime model should not use the Codex process for supervision");

        assert!(error.contains("cloud model"));
    }

    #[test]
    fn completed_content_is_checked_even_when_the_turn_finishes_between_ticks() {
        let link = RuntimeTaskLink {
            completed_at: Some(200),
            supervisor: Some(RuntimeSupervisorState {
                mode: "auto".to_owned(),
                status: "active".to_owned(),
                interval_seconds: 30,
                last_evaluated_at: Some(100),
                last_content_hash: Some("old".to_owned()),
                ..RuntimeSupervisorState::default()
            }),
            ..RuntimeTaskLink::default()
        };

        assert!(supervisor_needs_scheduled_check(&link, false, 200));
    }

    #[test]
    fn failed_supervisor_evaluation_retries_only_after_its_interval() {
        let link = RuntimeTaskLink {
            supervisor: Some(RuntimeSupervisorState {
                mode: "auto".to_owned(),
                status: "error".to_owned(),
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_error: Some("model unavailable".to_owned()),
                ..RuntimeSupervisorState::default()
            }),
            ..RuntimeTaskLink::default()
        };

        assert!(!supervisor_needs_scheduled_check(&link, true, 30_999));
        assert!(supervisor_needs_scheduled_check(&link, true, 31_000));
    }

    #[test]
    fn failed_supervisor_evaluation_retries_when_the_active_turn_later_completes() {
        let link = RuntimeTaskLink {
            completed_at: Some(2_000),
            supervisor: Some(RuntimeSupervisorState {
                mode: "auto".to_owned(),
                status: "error".to_owned(),
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_error: Some("transcript was not ready".to_owned()),
                ..RuntimeSupervisorState::default()
            }),
            ..RuntimeTaskLink::default()
        };

        assert!(supervisor_needs_scheduled_check(&link, false, 2_001));
    }

    #[test]
    fn completed_timestamp_does_not_overlap_an_execution_that_is_still_active() {
        let link = RuntimeTaskLink {
            completed_at: Some(2_000),
            supervisor: Some(RuntimeSupervisorState {
                mode: "auto".to_owned(),
                status: "error".to_owned(),
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_error: Some("transcript was not ready".to_owned()),
                ..RuntimeSupervisorState::default()
            }),
            ..RuntimeTaskLink::default()
        };

        assert!(!supervisor_needs_scheduled_check(&link, true, 2_001));
    }

    #[test]
    fn repeated_auto_correction_is_suppressed_for_a_short_window() {
        let supervisor = RuntimeSupervisorState {
            mode: "auto".to_owned(),
            status: "active".to_owned(),
            interval_seconds: 30,
            last_evaluated_at: Some(100),
            last_content_hash: Some("hash".to_owned()),
            suggestions: vec![RuntimeSupervisorSuggestion {
                id: "suggestion-1".to_owned(),
                message: "Use Japanese".to_owned(),
                rationale: String::new(),
                status: "accepted".to_owned(),
                created_at: 1_000,
                resolved_at: Some(1_000),
                source_turn_id: None,
                segment_id: None,
                target_turn_id: None,
                target_request_id: None,
                config_revision: None,
                accepted_client_message_id: None,
                accepted_receipt: None,
            }],
            ..RuntimeSupervisorState::default()
        };

        assert!(recently_sent_same_correction(
            &supervisor,
            "Use Japanese",
            2_000
        ));
    }

    fn completed_supervised_task() -> RuntimeTaskLink {
        let supervisor = serde_json::from_value(json!({
            "mode": "auto",
            "status": "active",
            "instructions": "",
            "lastEvaluatedAt": 100,
            "lastContentHash": "unchanged",
            "suggestions": [],
            "completionReview": null,
        }))
        .unwrap();
        RuntimeTaskLink {
            local_task_id: "task".to_owned(),
            thread_id: Some("thread".to_owned()),
            status: "done".to_owned(),
            completed_at: Some(200),
            runtime_handle: json!({"lastTurnId": "first"}),
            supervisor: Some(supervisor),
            ..RuntimeTaskLink::default()
        }
    }

    #[test]
    fn supervisor_suggest_requires_current_reply_without_blocking_notifications() {
        let mut task = completed_supervised_task();
        let sup = task.supervisor.as_mut().unwrap();
        sup.mode = "suggest".into();
        sup.trigger_mode = TRIGGER_MODE_ON_TURN_COMPLETE.into();
        let id = supervisor_review_id(&task);
        assert_eq!(id.as_deref(), Some("turn:first"));
        assert!(validate_supervisor_completion_transcript(
            id.as_deref(),
            &json!({"turns":[{"id":"first","status":"completed"}]}),
            &[json!({"role":"assistant","turnId":"previous"})]
        )
        .is_err());
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            false
        );
        let first = task.clone();
        assert!(apply_supervisor_evaluation(
            &mut task,
            &first,
            300,
            "unchanged".into(),
            Some(false)
        ));
        assert_eq!(supervisor_deadline(&task), None);
        task.runtime_handle["lastTurnId"] = json!("second");
        assert_eq!(supervisor_deadline(&task), Some(0));
        assert!(!should_skip_unchanged_content(
            task.supervisor.as_ref().unwrap(),
            "unchanged",
            supervisor_review_id(&task).as_deref(),
            false
        ));
    }

    #[test]
    fn supervisor_counts_failures_per_turn_across_restarts() {
        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("index.json");
            let (event_tx, _) = broadcast::channel(16);
            let mut handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "example",
                "/bin/false",
                event_tx,
                None,
                None,
            );
            let db = root.path().join("tasks.sqlite");
            handler.store = RuntimeWorkStore::open_device(path.clone(), &db, true);
            let mut task = completed_supervised_task();
            task.workspace_path = root.path().to_string_lossy().into_owned();
            let supervisor = task.supervisor.as_mut().unwrap();
            supervisor.trigger_mode = TRIGGER_MODE_ON_TURN_COMPLETE.into();
            supervisor.interval_seconds = 60;
            handler.store.upsert_task(task);
            let connection = rusqlite::Connection::open(&db).unwrap();
            connection.execute_batch("CREATE TRIGGER reject_review BEFORE UPDATE ON runtime_work_tasks BEGIN SELECT RAISE(ABORT, 'reject review'); END;").unwrap();
            let original = handler.store.get_task_summary("task").unwrap();
            assert!(!handler.record_supervisor_evaluation(
                &original,
                now_ms(),
                "unsaved".into(),
                Some(false)
            ));
            assert_eq!(
                handler
                    .store
                    .get_task_summary("task")
                    .unwrap()
                    .supervisor
                    .unwrap()
                    .last_evaluated_at,
                Some(100)
            );
            connection
                .execute_batch("DROP TRIGGER reject_review")
                .unwrap();
            for count in 1..=3 {
                let evaluated = handler.store.get_task_summary("task").unwrap();
                if count > 1 {
                    let snapshot = now_ms();
                    assert!(handler.record_supervisor_evaluation(
                        &evaluated,
                        snapshot,
                        "correction".into(),
                        Some(false)
                    ));
                    handler.store = RuntimeWorkStore::open_device(path.clone(), &db, false);
                    let interrupted = handler.store.get_task_summary("task").unwrap();
                    assert_eq!(supervisor_deadline(&interrupted), Some(snapshot + 60_000));
                    assert_eq!(
                        interrupted.supervisor.unwrap().failure_count("turn:first"),
                        count - 1
                    );
                }
                handler.record_supervisor_error_guarded(&evaluated, "Unavailable".to_owned());
                handler.store = RuntimeWorkStore::open_device(path.clone(), &db, false);
                let reloaded = handler.store.get_task_summary("task").unwrap();
                let sup = reloaded.supervisor.as_ref().unwrap();
                assert_eq!(sup.failure_count("turn:first"), count);
                assert_eq!(
                    supervisor_deadline(&reloaded),
                    (count < 3).then(|| sup.last_evaluated_at.unwrap() + 60_000)
                );
                assert_eq!(
                    local_task_json(reloaded)["supervisorCompletionPending"],
                    count < 3
                );
            }
            let old = handler.store.get_task_summary("task").unwrap();
            handler.store.update_task("task", |task| {
                task.runtime_handle["lastTurnId"] = json!("second")
            });
            handler.record_supervisor_error_guarded(&old, "Late failure".into());
            let next = handler.store.get_task_summary("task").unwrap();
            assert_eq!(
                next.supervisor
                    .as_ref()
                    .unwrap()
                    .failure_count("turn:second"),
                0
            );
            assert_eq!(supervisor_deadline(&next), Some(0));
            assert_eq!(local_task_json(next)["supervisorCompletionPending"], true);
        });
    }

    #[test]
    fn only_an_affirmative_review_of_the_current_completion_releases_the_notification() {
        let mut task = completed_supervised_task();
        let first = task.clone();
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            true
        );
        assert!(supervisor_needs_scheduled_check(&task, false, 200));

        assert!(apply_supervisor_evaluation(
            &mut task,
            &first,
            300,
            "unchanged".to_owned(),
            Some(false),
        ));
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            true
        );
        assert!(!supervisor_needs_scheduled_check(&task, false, 301));

        task.runtime_handle["lastTurnId"] = json!("second");
        task.completed_at = Some(400);
        assert!(!apply_supervisor_evaluation(
            &mut task,
            &first,
            410,
            "unchanged".to_owned(),
            Some(true),
        ));
        assert!(supervisor_needs_scheduled_check(&task, false, 410));
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            true
        );
        let second = task.clone();
        assert!(apply_supervisor_evaluation(
            &mut task,
            &second,
            420,
            "unchanged".to_owned(),
            Some(true),
        ));
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            false
        );
        assert!(!supervisor_needs_scheduled_check(&task, false, 421));
        assert_eq!(supervisor_deadline(&task), None);
        task.running = true;
        task.status = "active".into();
        task.completed_at = None;
        assert!(supervisor_deadline(&task).is_some());
    }

    #[test]
    fn active_turn_review_and_supervisor_errors_leave_final_completion_pending() {
        let mut task = completed_supervised_task();
        let mut active = task.clone();
        active.running = true;
        assert!(apply_supervisor_evaluation(
            &mut task,
            &active,
            300,
            "unchanged".to_owned(),
            Some(true),
        ));
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            true
        );
        assert!(supervisor_needs_scheduled_check(&task, false, 301));

        let supervisor = task.supervisor.as_mut().unwrap();
        supervisor.last_error = Some("model unavailable".to_owned());
        supervisor.last_content_hash = None;
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            true
        );
        assert!(!supervisor_needs_scheduled_check(&task, false, 30_299));
        assert!(supervisor_needs_scheduled_check(&task, false, 30_300));
    }

    #[test]
    fn suggested_supervision_and_non_successful_execution_do_not_gate_notifications() {
        let mut task = completed_supervised_task();
        for status in ["failed", "cancelled", "running"] {
            task.status = status.to_owned();
            assert_eq!(
                local_task_json(task.clone())["supervisorCompletionPending"],
                false
            );
        }
        task.status = "done".to_owned();
        task.supervisor.as_mut().unwrap().mode = "suggest".to_owned();
        assert_eq!(local_task_json(task)["supervisorCompletionPending"], false);
    }

    #[test]
    fn final_review_requires_the_completed_turn_and_an_explicit_decision() {
        let thread = json!({"turns": [{"id": "first", "status": "completed"}]});
        let messages = [json!({"role": "assistant", "turnId": "first"})];
        assert!(
            validate_supervisor_completion_transcript(Some("turn:first"), &thread, &messages)
                .is_ok()
        );
        assert!(
            validate_supervisor_completion_transcript(Some("turn:first"), &thread, &[]).is_err()
        );
        assert!(
            validate_supervisor_completion_transcript(Some("turn:second"), &thread, &messages)
                .is_err()
        );
        assert!(parse_supervisor_evaluation(r#"{"rationale":"Looks good"}"#, true).is_err());
        assert!(parse_supervisor_evaluation(r#"{"rationale":"Looks good"}"#, false).is_ok());
        assert!(parse_supervisor_evaluation(r#"{"correction":" "}"#, true).is_err());
        assert!(parse_supervisor_evaluation(r#"{"correction":null}"#, true)
            .unwrap()
            .correction
            .is_none());
    }

    #[test]
    fn restoring_a_preexisting_checked_completion_does_not_reopen_supervision() {
        let mut task = completed_supervised_task();
        let mut supervisor = serde_json::to_value(task.supervisor.take().unwrap()).unwrap();
        supervisor
            .as_object_mut()
            .unwrap()
            .remove("completionReview");
        supervisor["lastEvaluatedAt"] = json!(200);
        task.supervisor = Some(serde_json::from_value(supervisor).unwrap());
        task.restore_legacy_supervisor_review();
        assert!(!supervisor_needs_scheduled_check(&task, false, 200));
        assert_eq!(
            local_task_json(task.clone())["supervisorCompletionPending"],
            false
        );

        task.runtime_handle["lastTurnId"] = json!("second");
        assert!(supervisor_needs_scheduled_check(&task, false, 200));
        assert_eq!(local_task_json(task)["supervisorCompletionPending"], true);
    }

    #[test]
    fn unapproved_completion_retries_after_reload_and_publishes_later_approval() {
        let directory = tempfile::tempdir().unwrap();
        let index_path = directory.path().join("index.json");
        let (events, mut receiver) = broadcast::channel(16);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "/bin/false", events);
        handler.store = RuntimeWorkStore::new(index_path.clone());
        handler.store.upsert_task(completed_supervised_task());
        let task = handler.store.get_task("task").unwrap();
        let before: u64 = task.snapshot_revision.as_deref().unwrap().parse().unwrap();

        // A suppressed correction records an unapproved review without starting another turn.
        assert!(handler.record_supervisor_evaluation(
            &task,
            300,
            "reviewed".to_owned(),
            Some(false)
        ));
        let awaiting_review = RuntimeWorkStore::new(index_path.clone())
            .get_task("task")
            .unwrap();
        assert_eq!(
            local_task_json(awaiting_review.clone())["supervisorCompletionPending"],
            true
        );
        assert!(!supervisor_needs_scheduled_check(
            &awaiting_review,
            false,
            30_299
        ));
        assert!(supervisor_needs_scheduled_check(
            &awaiting_review,
            false,
            30_300
        ));
        assert!(!should_skip_unchanged_content(
            awaiting_review.supervisor.as_ref().unwrap(),
            "reviewed",
            awaiting_review.supervisor_completion_id().as_deref(),
            false
        ));

        assert!(handler.record_supervisor_evaluation(
            &awaiting_review,
            30_300,
            "reviewed".to_owned(),
            Some(true)
        ));
        handler.emit_supervisor_updated("task");

        let event = receiver.try_recv().unwrap();
        assert_eq!(event["event"], "runtime.supervisor.updated");
        let snapshot = &event["payload"]["data"]["task"];
        assert_eq!(snapshot["supervisorCompletionPending"], false);
        let after: u64 = snapshot["snapshotRevision"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(after > before);

        let restored = RuntimeWorkStore::new(index_path).get_task("task").unwrap();
        assert_eq!(restored.status, "done");
        assert!(!supervisor_needs_scheduled_check(&restored, false, 60_300));
        assert_eq!(
            restored.snapshot_revision.as_deref(),
            snapshot["snapshotRevision"].as_str()
        );
        assert_eq!(
            local_task_json(restored)["supervisorCompletionPending"],
            false
        );
    }

    #[test]
    fn supervisor_revision_is_monotonic_across_clear_and_rejects_stale_errors_and_suggestions() {
        crate::test_env::run_with_executor_home(verify_supervisor_revision());
    }

    async fn verify_supervisor_revision() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let index_path = root.path().join("index.json");
        let (event_tx, _) = broadcast::channel(16);
        let mut handler =
            RuntimeWorkRpcHandler::with_event_sender("device-test", "/bin/false", event_tx);
        handler.store = RuntimeWorkStore::new(index_path);
        let mut task = completed_supervised_task();
        task.local_task_id = "task-sup-rev".to_owned();
        task.workspace_path = workspace.to_string_lossy().to_string();
        // Start with active_segment_id = None (normal pre-handoff task, P1-2 regression).
        task.active_segment_id = None;
        task.supervisor_config_revision = 1;
        handler.store.upsert_task(task);

        // Clear supervisor must increment monotonic task-level revision (1 -> 2), never reset to 0.
        handler
            .clear_task_supervisor(json!({"taskId": "task-sup-rev"}))
            .await
            .unwrap();
        let after_clear = handler.store.get_task("task-sup-rev").unwrap();
        assert!(after_clear.supervisor.is_none());
        assert_eq!(after_clear.supervisor_config_revision, 2);

        // Re-enabling supervisor bumps revision again (2 -> 3) and snapshots stale baseline.
        let mut settings = json!({
            "taskId": "task-sup-rev",
            "mode": "suggest",
            "instructions": "check edge cases",
            "modelSelection": {
                "modelName": "review-model",
                "modelType": "public",
                "options": {
                    "weworkCloudModelNamespace": "default",
                    "weworkCloudModelResourceUserId": "1"
                }
            },
            "modelConfig": {
                "model_id": "review-model",
                "base_url": "https://review.example/v1",
                "api_key": "test-key",
                "api_format": "chat_completions"
            }
        });
        handler.set_task_supervisor(settings.clone()).await.unwrap();
        let after_set = handler.store.get_task("task-sup-rev").unwrap();
        assert_eq!(after_set.supervisor_config_revision, 3);

        // Record a suggestion bound to seg-0 and revision 3.
        handler
            .prepare_correction(
                &after_set,
                now_ms(),
                "review".to_owned(),
                &SupervisorEvaluation {
                    correction: Some("Fix missing guard".to_owned()),
                    rationale: "Verify null case".to_owned(),
                },
                Some("first"),
                false,
            )
            .unwrap();
        let suggestion_id = handler
            .store
            .get_task("task-sup-rev")
            .unwrap()
            .supervisor
            .unwrap()
            .suggestions[0]
            .id
            .clone();

        // Admission of a new request retains lastTurnId until native startup completes.
        let mut starting = handler.store.get_task("task-sup-rev").unwrap();
        starting.local_task_id = "task-next-request".into();
        starting.runtime = "codex".into();
        crate::runtime_work::lifecycle::begin_native_request(&mut starting);
        assert_eq!(starting.runtime_handle["lastTurnId"], "first");
        handler.store.upsert_task(starting);
        let stale_accept = json!({"taskId":"task-next-request","suggestionId":suggestion_id,"status":"accepted","send":true});
        assert_eq!(
            handler
                .resolve_task_supervisor(stale_accept)
                .await
                .unwrap_err()
                .code,
            "stale_suggestion"
        );

        // Simulate handoff advancing active_segment_id to seg-1.
        handler.store.update_task("task-sup-rev", |t| {
            t.active_segment_id = Some("seg-1".to_owned());
        });

        // Stale supervisor error from seg-0 must be silently dropped, not written to seg-1.
        handler.record_supervisor_error_guarded(&after_set, "stale provider error".to_owned());
        let after_stale_err = handler.store.get_task("task-sup-rev").unwrap();
        assert!(after_stale_err.supervisor.unwrap().last_error.is_none());

        // Attempting atomic accept+send on the seg-0 suggestion after handoff to seg-1
        // must fail closed with `stale_suggestion` BEFORE sending any message.
        let err = handler
            .resolve_task_supervisor(json!({
                "taskId": "task-sup-rev",
                "suggestionId": suggestion_id,
                "status": "accepted",
                "send": true
            }))
            .await
            .unwrap_err();
        assert_eq!(err.code, "stale_suggestion");

        // Idempotent replay of an already-accepted suggestion with persisted `accepted_receipt`
        // must return `replayed: true` with the original `sendReceipt` even though
        // `get_task_summary` strips `accepted_receipt` from public task-list summaries.
        let accepted_receipt = json!({"accepted": true, "turnId": "turn-orig-1"});
        handler.store.update_task("task-sup-rev", |t| {
            let sup = t.supervisor.as_mut().unwrap();
            sup.suggestions[0].status = "accepted".to_owned();
            sup.suggestions[0].accepted_receipt = Some(accepted_receipt.clone());
            sup.suggestions[0].accepted_client_message_id =
                Some(format!("supervisor-accept-{suggestion_id}"));
        });
        // Confirm public summary still strips `accepted_receipt`.
        assert!(handler
            .store
            .get_task_summary("task-sup-rev")
            .unwrap()
            .supervisor
            .unwrap()
            .suggestions[0]
            .accepted_receipt
            .is_none());
        let replay = handler
            .resolve_task_supervisor(json!({
                "taskId": "task-sup-rev",
                "suggestionId": suggestion_id,
                "status": "accepted",
                "send": true
            }))
            .await
            .unwrap();
        assert_eq!(replay["replayed"], json!(true));
        assert_eq!(replay["sendReceipt"], accepted_receipt);
        let dismiss =
            json!({"taskId":"task-sup-rev","suggestionId":suggestion_id,"status":"dismissed"});
        assert_eq!(
            handler
                .resolve_task_supervisor(dismiss.clone())
                .await
                .unwrap_err()
                .code,
            "invalid_state"
        );
        let accept = json!({"taskId":"task-sup-rev","suggestionId":suggestion_id,"status":"accepted","send":true});
        assert_eq!(
            handler
                .resolve_task_supervisor(accept.clone())
                .await
                .unwrap()["sendReceipt"],
            accepted_receipt
        );
        // A separate suggestion was interrupted after reservation, before receipt persistence.
        let interrupted = "interrupted-suggestion";
        let client = format!("supervisor-accept-{interrupted}");
        handler.store.update_task("task-sup-rev", |t| {
            let suggestions = &mut t.supervisor.as_mut().unwrap().suggestions;
            suggestions.push(RuntimeSupervisorSuggestion {
                id: interrupted.into(),
                status: "pending".into(),
                accepted_client_message_id: Some(client.clone()),
                accepted_receipt: None,
                resolved_at: None,
                ..suggestions[0].clone()
            });
        });
        let live = handler.store.get_task("task-sup-rev").unwrap();
        handler
            .prepare_correction(
                &live,
                now_ms(),
                "review".to_owned(),
                &SupervisorEvaluation {
                    correction: Some("Review current changes".into()),
                    rationale: "Review".into(),
                },
                Some("first"),
                false,
            )
            .unwrap();
        settings["triggerMode"] = json!("manual");
        settings["instructions"] = json!("Review the new scope");
        let updated = handler
            .handle_app_runtime_rpc(
                json!({"method":"runtime.tasks.supervisor.set","payload":settings}),
                LocalEndpointRole::Owner,
            )
            .await
            .unwrap();
        let suggestions = &updated["supervisor"]["suggestions"];
        assert_eq!(suggestions[0]["status"], "accepted");
        assert_eq!(suggestions[1]["status"], "pending");
        assert_eq!(suggestions[2]["status"], "superseded");
        assert_eq!(
            handler
                .store
                .get_task_summary("task-sup-rev")
                .unwrap()
                .supervisor
                .unwrap()
                .suggestions[2]
                .status,
            "superseded"
        );
        let dismiss =
            json!({"taskId":"task-sup-rev","suggestionId":interrupted,"status":"dismissed"});
        let accept = json!({"taskId":"task-sup-rev","suggestionId":interrupted,"status":"accepted","send":true});
        assert_eq!(
            handler
                .resolve_task_supervisor(dismiss)
                .await
                .unwrap_err()
                .code,
            "invalid_state"
        );
        assert_eq!(
            handler
                .resolve_task_supervisor(accept.clone())
                .await
                .unwrap_err()
                .code,
            "command_recovery_required"
        );
        for presentation in [
            json!({"clientUserMessageId":client,"turnId":"first","content":"correction"}),
            json!({"clientUserMessageId":client,"turnId":"another","runtimeGuidance":true}),
        ] {
            handler
                .store
                .update_task_without_snapshot_presentations("task-sup-rev", |t| {
                    append_runtime_handle_user_message_presentation(
                        &mut t.runtime_handle,
                        presentation.clone(),
                    );
                });
            assert_eq!(
                handler
                    .resolve_task_supervisor(accept.clone())
                    .await
                    .unwrap_err()
                    .code,
                "command_recovery_required"
            );
        }
        handler.store.update_task_without_snapshot_presentations("task-sup-rev", |t| {
            append_runtime_handle_user_message_presentation(
                &mut t.runtime_handle,
                json!({"clientUserMessageId":client,"content":"correction","turnId":"first","runtimeGuidance":true,"guidance":true}),
            );
        });
        let recovered = handler
            .resolve_task_supervisor(accept.clone())
            .await
            .unwrap();
        assert_eq!(recovered["replayed"], true);
        assert_eq!(recovered["sendReceipt"]["accepted"], true);
        assert_eq!(
            handler.resolve_task_supervisor(accept).await.unwrap()["sendReceipt"],
            recovered["sendReceipt"]
        );
    }

    #[test]
    fn queued_shell_input_invalidates_the_previous_supervisor_suggestion() {
        crate::test_env::run_with_executor_home(async {
            for runtime in ["claude_code", "acp"] {
                let root = tempfile::tempdir().unwrap();
                let mut handler = super::super::tests::isolated_runtime_work_handler_for_device(
                    root.path(),
                    "device",
                );
                let path = root.path().join("tasks.sqlite");
                handler.store =
                    RuntimeWorkStore::open_device(root.path().join("index.json"), &path, true);
                handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
                let mut task = completed_supervised_task();
                task.runtime = runtime.into();
                task.workspace_path = root.path().to_string_lossy().into_owned();
                task.supervisor.as_mut().unwrap().mode = "suggest".into();
                task.runtime_handle["executorSession"] = json!({"sessionId":"thread"});
                store_runtime_execution_request(
                    &mut task.runtime_handle,
                    &ExecutionRequest {
                        task_id: "task".into(),
                        subtask_id: "first".into(),
                        ..Default::default()
                    },
                );
                handler.store.upsert_task(task.clone());
                handler
                    .prepare_correction(
                        &task,
                        now_ms(),
                        "review".to_owned(),
                        &SupervisorEvaluation {
                            correction: Some("Review the original request".into()),
                            rationale: "Review".into(),
                        },
                        Some("first"),
                        false,
                    )
                    .unwrap();
                let saved = handler.store.get_task("task").unwrap().supervisor.unwrap();
                let rpc = |method: &str, payload: Value| {
                    handler.handle_app_runtime_rpc(
                        json!({"method":method,"payload":payload}),
                        LocalEndpointRole::Owner,
                    )
                };
                let accept = json!({"taskId":"task","suggestionId":saved.suggestions[0].id,
                    "status":"accept_and_send"});
                let db = rusqlite::Connection::open(path).unwrap();
                db.execute_batch(
                    "CREATE TRIGGER reject_prompt BEFORE INSERT ON runtime_work_messages
                     BEGIN SELECT RAISE(ABORT, 'prompt rejected'); END;",
                )
                .unwrap();
                // A rejected prompt never reaches the scheduler. A second attempt must
                // reach the same write, not a receipt recovery for an unsent message.
                for _ in 0..2 {
                    let error = rpc("runtime.tasks.supervisor.resolve", accept.clone())
                        .await
                        .unwrap_err();
                    assert_eq!(error.code, "transcript_write_failed");
                    assert!(handler
                        .turn_scheduler
                        .lock()
                        .unwrap()
                        .queued_turns
                        .is_empty());
                }
                db.execute_batch("DROP TRIGGER reject_prompt").unwrap();
                let receipt = rpc("runtime.tasks.send", json!({
                    "taskId":"task","runtime":runtime,"message":"New instructions",
                    "clientUserMessageId":"next",
                    "executionRequest":{"task_id":"task","subtask_id":"next","prompt":"New instructions"}
                })).await.unwrap();
                assert_eq!(receipt["runtime"], runtime);
                assert_eq!(receipt["status"], "queued");
                // A review that started before the prompt was saved cannot publish late.
                handler
                    .prepare_correction(
                        &task,
                        now_ms(),
                        "review".to_owned(),
                        &SupervisorEvaluation {
                            correction: Some("Late correction".into()),
                            rationale: "Review".into(),
                        },
                        Some("first"),
                        false,
                    )
                    .unwrap();
                let snapshot = rpc("runtime.tasks.supervisor.get", json!({"taskId":"task"}))
                    .await
                    .unwrap();
                let suggestions = snapshot["supervisor"]["suggestions"].as_array().unwrap();
                assert_eq!(suggestions.len(), 1);
                assert_eq!(suggestions[0]["status"], "superseded");
                let rejected = rpc("runtime.tasks.supervisor.resolve", accept)
                    .await
                    .unwrap_err();
                assert_eq!(rejected.code, "stale_suggestion");
                let scheduler = handler.turn_scheduler.lock().unwrap();
                assert_eq!(scheduler.queued_turns.len(), 1);
                assert_eq!(scheduler.queued_turns[0].request.prompt, "New instructions");
            }
        });
    }

    #[test]
    fn non_codex_supervisor_correction_under_task_send_gate_does_not_deadlock() {
        crate::test_env::run_with_executor_home(verify_non_codex_correction_under_send_gate());
    }

    async fn verify_non_codex_correction_under_send_gate() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let index_path = dir.path().join("index.json");
        let (event_tx, _) = broadcast::channel(16);
        let mut handler =
            RuntimeWorkRpcHandler::with_event_sender("device-test", "/bin/false", event_tx);
        handler.store = RuntimeWorkStore::new(index_path);
        let task = RuntimeTaskLink {
            local_task_id: "task-sup-noncodex-lock".to_owned(),
            runtime: "claude_code".to_owned(),
            workspace_path: workspace.to_string_lossy().to_string(),
            status: "done".to_owned(),
            runtime_handle: json!({
                "runtime": "claude_code",
                "executorSession": {"sessionId": "claude-sess-1"}
            }),
            ..RuntimeTaskLink::default()
        };
        handler.store.upsert_task(task.clone());

        // Hold the exact non-reentrant per-task send gate that evaluate_task_supervisor
        // holds when calling send_supervisor_correction (P0-2 regression).
        let gate = handler.task_send_gate("task-sup-noncodex-lock");
        let _guard = gate.lock().await;
        let completed = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            handler.send_supervisor_correction(
                "task-sup-noncodex-lock",
                &task,
                "Check edge cases",
                None,
            ),
        )
        .await;
        assert!(
            completed.is_ok(),
            "send_supervisor_correction on non-Codex runtime must not deadlock on task_send_gate"
        );
    }
}

#[cfg(test)]
#[path = "supervisor_pr2_tests.rs"]
mod pr2_tests;
