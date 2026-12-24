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
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const SUPERVISOR_MODES: &[&str] = &["suggest", "auto"];
const SUPERVISOR_VISIBLE_MESSAGES: usize = 6;
const SUPERVISOR_LATEST_CONTENT_CHARS: usize = 12_000;
const SUPERVISOR_CONTEXT_CONTENT_CHARS: usize = 2_400;
const SUPERVISOR_PROMPT_VERSION: &str = "6";
const SUPERVISOR_REPEAT_CORRECTION_WINDOW_MS: i64 = 5 * 60 * 1_000;
const SUPERVISOR_DEFAULT_INTERVAL_SECONDS: u64 = 30;
const SUPERVISOR_INTERVAL_SECONDS: &[u64] = &[10, 30, 60, 300];
const SUPERVISOR_SCHEDULER_INTERVAL: Duration = Duration::from_secs(5);
const SUPERVISOR_EVALUATION_TIMEOUT: Duration = Duration::from_secs(SUPERVISOR_FAST_TIMEOUT_SECS);

impl RuntimeWorkRpcHandler {
    fn supervisor_task(&self, payload: &Value) -> Result<RuntimeTaskLink, AppIpcError> {
        let id = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(&id, runtime_session_id_from_payload(payload).as_deref())?;
        self.store
            .get_task_summary(&id)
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
        model: Option<Value>,
    ) -> Result<(), AppIpcError> {
        let mut configs = self.supervisor_model_configs.lock().map_err(|_| {
            AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
        })?;
        let mut committed = false;
        self.store
            .update_task_metadata(&link.local_task_id, |task| {
                committed = false;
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
                    new.suggestions.clone_from(&previous.suggestions);
                    new.consecutive_auto_corrections = previous.consecutive_auto_corrections;
                }
                task.supervisor = state;
                task.supervisor_config_revision = revision;
                task.updated_at = now_ms();
                committed = true;
            })
            .ok_or_else(|| {
                AppIpcError::new(
                    "task_write_failed",
                    "Could not save supervisor configuration",
                )
            })?;
        if !committed {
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
        let existing = link.supervisor.clone();
        let mut supervisor = configured_supervisor(&payload, existing)?;
        let model = self.prepare_supervisor_model(&supervisor, &payload).await?;
        if supervisor.baseline_commit_oid.is_none() && !link.workspace_path.trim().is_empty() {
            let workspace = PathBuf::from(&link.workspace_path);
            supervisor.baseline_commit_oid =
                tokio::task::spawn_blocking(move || resolve_head_commit_oid(&workspace))
                    .await
                    .ok()
                    .flatten();
        }
        let trigger_mode = supervisor.trigger_mode.clone();
        let _send = gate.lock().await;
        self.publish_supervisor(&link, Some(supervisor), model)?;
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
                .get_task_summary(&link.local_task_id)
                .unwrap_or(link),
        ))
    }

    async fn supervisor_runtime_config(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Option<Value>, AppIpcError> {
        let Some(selection) = link
            .supervisor
            .as_ref()
            .and_then(|s| s.model_selection.as_ref())
            .filter(|selection| supervisor_model_type(selection).as_deref() == Some("runtime"))
        else {
            return Ok(None);
        };
        let id = &link.local_task_id;
        let gate = self.task_send_gate_for_canonical_id(id);
        let _settings = gate.supervisor_settings.lock().await;
        let current = || {
            self.store
                .read_loaded_task(id, |task| matching_supervisor_ref(task, link))
                == Some(true)
        };
        if !current() {
            return Err(AppIpcError::new("conflict", "Supervisor changed"));
        }
        let configs = || {
            self.supervisor_model_configs.lock().map_err(|_| {
                AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
            })
        };
        if let Some(cfg) = configs()?.get(id).cloned() {
            return Ok(Some(cfg));
        }
        // Credentials remain device-local. Rebuild from the saved identity after restart.
        let cfg = self.resolve_supervisor_selection(selection, None).await?;
        if !current() {
            return Err(AppIpcError::new("conflict", "Supervisor changed"));
        }
        configs()?.insert(id.clone(), cfg.clone());
        Ok(Some(cfg))
    }

    pub(super) async fn run_task_supervisor_now(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.supervisor_task(&payload)?;
        let Some(supervisor) = link.supervisor.as_ref() else {
            return Err(AppIpcError::new("bad_request", "supervisor is disabled"));
        };
        if !supervisor_session_ready(&link) {
            return Err(AppIpcError::new(
                "bad_request",
                "runtime task session is not ready",
            ));
        }
        let override_review_mode = string_field(&payload, "reviewMode")
            .or_else(|| string_field(&payload, "review_mode"))
            .map(|mode| validate_review_mode(&mode).map_err(|e| AppIpcError::new("bad_request", e)))
            .transpose()?;
        let override_targets = payload
            .get("reviewTargets")
            .or_else(|| payload.get("review_targets"))
            .filter(|v| !v.is_null())
            .map(|v| {
                ReviewTargets::from_value(Some(v))
                    .map(|t| t.to_value())
                    .map_err(|e| AppIpcError::new("bad_request", e))
            })
            .transpose()?
            .flatten();
        let effective_mode = override_review_mode
            .as_deref()
            .unwrap_or(supervisor.review_mode.as_str());
        if !supervisor.data_egress_acknowledged
            && (effective_mode == REVIEW_MODE_DEEP || override_targets.is_some())
        {
            return Err(AppIpcError::new(
                "bad_request",
                "Save supervisor settings before sharing workspace content",
            ));
        }
        if effective_mode == REVIEW_MODE_DEEP {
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
        }
        let run_override = SupervisorRunOverride {
            review_mode: override_review_mode,
            review_targets: override_targets,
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
        // Fast-path short-circuit: 99.9% of manual user messages have no active supervisor
        // or already have `consecutive_auto_corrections == 0` and no circuit-breaker notice.
        let needs_reset = self.store.read_loaded_task(local_task_id, |task| {
            task.supervisor
                .as_ref()
                .is_some_and(|s| s.consecutive_auto_corrections > 0 || s.resume_auto_on_user_send)
        }) == Some(true);
        if !needs_reset {
            return;
        }
        let mut changed = false;
        let _ = self.store.update_task_metadata(local_task_id, |task| {
            changed = false;
            if let Some(supervisor) = task.supervisor.as_mut() {
                if supervisor.consecutive_auto_corrections > 0 {
                    supervisor.consecutive_auto_corrections = 0;
                    changed = true;
                }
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
                    changed = true;
                }
                if changed {
                    task.updated_at = now_ms();
                }
            }
        });
        if changed {
            self.emit_supervisor_updated(local_task_id);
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
        self.publish_supervisor(&link, None, None)?;
        Ok(json!({
            "success": true,
            "accepted": true,
            "taskId": link.local_task_id,
            "runtime": link.runtime,
            "supervisor": null,
        }))
    }

    pub(super) fn cancel_in_flight_supervisor(&self, local_task_id: &str) {
        if let Ok(mut cancels) = self.supervisor_cancels.lock() {
            if let Some((_, sender)) = cancels.remove(local_task_id) {
                let _ = sender.send(true);
            }
        }
        let is_checking = self.store.read_loaded_task(local_task_id, |task| {
            task.supervisor
                .as_ref()
                .is_some_and(|s| s.status == "checking")
        }) == Some(true);
        if !is_checking {
            return;
        }
        let mut cleared_checking = false;
        let _ = self.store.update_task_metadata(local_task_id, |task| {
            cleared_checking = false;
            if let Some(supervisor) = task.supervisor.as_mut() {
                if supervisor.status == "checking" {
                    supervisor.status = "active".to_owned();
                    task.updated_at = now_ms();
                    cleared_checking = true;
                }
            }
        });
        if cleared_checking {
            self.emit_supervisor_updated(local_task_id);
        }
    }

    pub(super) async fn resolve_task_supervisor(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.supervisor_task(&payload)?;
        let suggestion_id = string_field(&payload, "suggestionId")
            .or_else(|| string_field(&payload, "suggestion_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "suggestionId is required"))?;
        let status = string_field(&payload, "status").unwrap_or_else(|| "dismissed".to_owned());
        if !["accepted", "dismissed"].contains(&status.as_str()) {
            return Err(AppIpcError::new(
                "bad_request",
                "suggestion status must be accepted or dismissed",
            ));
        }
        let send_on_accept = payload
            .get("send")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if status == "accepted" && send_on_accept {
            // Atomic backend adoption under `task_send_gate`: verify staleness and idempotency
            // BEFORE sending, then invoke the already-locked inner send path (no re-entrant lock).
            // Project only the lightweight task summary + the single matching suggestion (with
            // `accepted_receipt`) under `store.index` lock to avoid cloning full message arrays.
            let gate = self.task_send_gate(&link.local_task_id);
            let _guard = gate.lock().await;
            let (current, suggestion, current_turn_id) = self
                .store
                .read_task(&link.local_task_id, |task| {
                    let matching = task
                        .supervisor
                        .as_ref()
                        .and_then(|sup| sup.suggestions.iter().find(|s| s.id == suggestion_id))
                        .cloned();
                    let last_turn_id = task.runtime_handle["lastTurnId"]
                        .as_str()
                        .map(str::to_owned);
                    (task.list_summary(), matching, last_turn_id)
                })
                .ok_or_else(|| AppIpcError::new("not_found", "runtime task was not found"))?;
            let suggestion = suggestion.ok_or_else(|| {
                AppIpcError::new("not_found", "supervisor suggestion was not found")
            })?;
            // Idempotent replay: return persisted receipt without resending.
            if suggestion.status == "accepted" {
                if let Some(receipt) = suggestion.accepted_receipt.clone() {
                    let mut resp = supervisor_response(&current);
                    resp["sendReceipt"] = receipt;
                    resp["replayed"] = json!(true);
                    return Ok(resp);
                }
            }
            if suggestion.status != "pending" {
                return Err(AppIpcError::new(
                    "invalid_state",
                    format!(
                        "Supervisor suggestion is already '{}' and cannot be accepted",
                        suggestion.status
                    ),
                ));
            }
            // Compare Option<String> directly so pre-handoff (None) suggestions fail closed
            // once a handoff advances `active_segment_id` to `Some("seg-1")`.
            let stale_segment = suggestion.segment_id != current.active_segment_id;
            let stale_revision =
                suggestion.config_revision.unwrap_or(0) != current.supervisor_config_revision;
            let stale_turn = suggestion.target_turn_id != current_turn_id;
            if stale_segment || stale_revision || stale_turn {
                return Err(AppIpcError::new(
                    "stale_suggestion",
                    "This supervisor suggestion belongs to an earlier segment or turn and is no longer valid",
                ));
            }
            let client_msg_id = string_field(&payload, "clientUserMessageId")
                .or_else(|| string_field(&payload, "client_user_message_id"))
                .unwrap_or_else(|| format!("supervisor-accept-{suggestion_id}"));
            let mut send_receipt = if is_codex_runtime(&current.runtime)
                && self.is_active_local_task(&current.local_task_id)
            {
                self.send_guidance(json!({
                    "taskId": current.local_task_id,
                    "message": suggestion.message,
                    "clientGuidanceId": client_msg_id,
                }))
                .await?
            } else {
                json!({ "accepted": false, "fallback": true })
            };
            if send_receipt.get("accepted").and_then(Value::as_bool) != Some(true) {
                let base_request = self
                    .store
                    .read_task(&current.local_task_id, runtime_event_request_from_link)
                    .unwrap_or_else(|| runtime_event_request_from_link(&current));
                let request = supervisor_correction_request(
                    base_request,
                    &current.local_task_id,
                    &current,
                    &suggestion.message,
                    format!("supervisor-accept-{}", now_ms()),
                );
                // Already holding `task_send_gate`: call inner send path directly to avoid self-deadlock.
                send_receipt = self
                    .send_message_with_activity_checks(
                        json!({
                            "taskId": current.local_task_id,
                            "message": suggestion.message,
                            "source": {
                                "source": "supervisor",
                                "channel_type": "task_supervisor",
                                "channel_label": "助理监督",
                            },
                            "clientUserMessageId": client_msg_id,
                            "queueIfBusy": true,
                            "executionRequest": request,
                        }),
                        super::tasks::MessageSendContext::default(),
                    )
                    .await?;
            }
            if send_receipt.get("accepted").and_then(Value::as_bool) != Some(true) {
                let reason = send_receipt
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Could not dispatch accepted supervisor suggestion");
                return Err(AppIpcError::new("send_not_accepted", reason));
            }
            let _ = self
                .store
                .update_task_metadata(&link.local_task_id, |task| {
                    let Some(supervisor) = task.supervisor.as_mut() else {
                        return;
                    };
                    if let Some(entry) = supervisor
                        .suggestions
                        .iter_mut()
                        .find(|item| item.id == suggestion_id)
                    {
                        entry.status = "accepted".to_owned();
                        entry.resolved_at = Some(now_ms());
                        entry.accepted_client_message_id = Some(client_msg_id.clone());
                        entry.accepted_receipt = Some(send_receipt.clone());
                    }
                    task.updated_at = now_ms();
                });
            self.emit_supervisor_updated(&link.local_task_id);
            let mut resp = supervisor_response(
                &self
                    .store
                    .get_task_summary(&link.local_task_id)
                    .unwrap_or(current),
            );
            resp["sendReceipt"] = send_receipt;
            return Ok(resp);
        }
        let _ = self
            .store
            .update_task_metadata(&link.local_task_id, |task| {
                let Some(supervisor) = task.supervisor.as_mut() else {
                    return;
                };
                if let Some(suggestion) = supervisor
                    .suggestions
                    .iter_mut()
                    .find(|suggestion| suggestion.id == suggestion_id)
                {
                    suggestion.status = status.clone();
                    suggestion.resolved_at = Some(now_ms());
                }
                task.updated_at = now_ms();
            });
        self.emit_supervisor_updated(&link.local_task_id);
        Ok(supervisor_response(
            &self
                .store
                .get_task_summary(&link.local_task_id)
                .unwrap_or(link),
        ))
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
            let still_owner = if let Ok(mut cancels) = handler.supervisor_cancels.lock() {
                if cancels.get(&local_task_id).map(|(id, _)| *id) == Some(eval_id) {
                    cancels.remove(&local_task_id);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            // Never leave `supervisor.status == "checking"` wedged if this evaluation exited
            // via cancellation, supersession, or dropped turn while no newer eval took over.
            if still_owner
                && handler.store.read_loaded_task(&local_task_id, |task| {
                    task.supervisor
                        .as_ref()
                        .is_some_and(|s| s.status == "checking")
                }) == Some(true)
            {
                let mut reset_checking = false;
                let _ = handler.store.update_task_metadata(&local_task_id, |task| {
                    reset_checking = false;
                    if let Some(supervisor) = task.supervisor.as_mut() {
                        if supervisor.status == "checking" {
                            supervisor.status = "active".to_owned();
                            task.updated_at = now_ms();
                            reset_checking = true;
                        }
                    }
                });
                if reset_checking {
                    handler.emit_supervisor_updated(&local_task_id);
                }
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
        let handler = self.clone();
        handle.spawn(async move {
            let mut interval = tokio::time::interval_at(
                tokio::time::Instant::now() + SUPERVISOR_SCHEDULER_INTERVAL,
                SUPERVISOR_SCHEDULER_INTERVAL,
            );
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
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
        // Project only the lightweight task summary + bounded tail (<= 12 messages) under
        // `store.index.lock()` so evaluating a long conversation never clones full history.
        let (link, in_memory_tail) = self
            .store
            .read_task(local_task_id, |task| {
                let tail = task.runtime_handle["messages"]
                    .as_array()
                    .map(|msgs| {
                        msgs[msgs.len().saturating_sub(SUPERVISOR_VISIBLE_MESSAGES * 2)..].to_vec()
                    })
                    .unwrap_or_default();
                (task.list_summary(), tail)
            })
            .ok_or_else(|| "runtime task was not found".to_owned())?;
        *evaluated_link_out = Some(link.clone());
        let supervisor = link
            .supervisor
            .clone()
            .ok_or_else(|| "supervisor is disabled".to_owned())?;
        if !force
            && !supervisor_needs_scheduled_check(
                &link,
                self.is_busy_local_task(local_task_id),
                now_ms(),
            )
        {
            return Ok(());
        }
        let effective_review_mode = run_override
            .review_mode
            .as_deref()
            .unwrap_or(supervisor.review_mode.as_str())
            .to_owned();
        if !supervisor.data_egress_acknowledged
            && (effective_review_mode == REVIEW_MODE_DEEP || run_override.review_targets.is_some())
        {
            return Err("Save supervisor settings before sharing workspace content".to_owned());
        }
        let effective_review_targets_value = supervisor
            .data_egress_acknowledged
            .then_some(
                run_override
                    .review_targets
                    .clone()
                    .or_else(|| supervisor.review_targets.clone()),
            )
            .flatten();
        let effective_targets = ReviewTargets::from_value(effective_review_targets_value.as_ref())?;
        // Snapshot the runtime model config upfront (Clause #2) so a mid-flight model switch
        // can NEVER silently receive materials collected for the previous model.
        let snapshotted_runtime_model_config = self
            .supervisor_runtime_config(&link)
            .await
            .map_err(|err| err.message)?;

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

        let admission = if !force {
            let Ok(slot) = self.supervisor_preparation.clone().try_acquire_owned() else {
                return Ok(());
            };
            Some(Arc::new(slot))
        } else {
            None
        };
        let completion_id = link.supervisor_completion_id();
        let snapshot_at = now_ms();
        let messages = self
            .supervisor_messages(&link, in_memory_tail, completion_id.as_deref())
            .await?;
        let Some(visible_ai_progress) = visible_ai_progress(messages)? else {
            if completion_id.is_some() {
                return Err("completed turn has no visible output for supervision".to_owned());
            }
            if self.record_supervisor_evaluation(&link, snapshot_at, empty_content_hash(), None) {
                self.emit_supervisor_updated(local_task_id);
            }
            return Ok(());
        };
        let content_hash = content_hash(&visible_ai_progress);
        if should_skip_unchanged_content(
            &supervisor,
            &content_hash,
            completion_id.as_deref(),
            force,
        ) {
            if self.record_supervisor_evaluation(&link, snapshot_at, content_hash, None) {
                self.emit_supervisor_updated(local_task_id);
            }
            return Ok(());
        }

        let bounded_diff = if supervisor.data_egress_acknowledged
            && effective_review_mode == REVIEW_MODE_FAST
            && !link.workspace_path.trim().is_empty()
        {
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
                res = &mut diff_task => res
                    .ok()
                    .filter(|snap| !snap.diff.is_empty() || !snap.changed_files.is_empty()),
            }
        } else {
            None
        };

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
            effective_review_targets_value.as_ref(),
        );
        // Admit the prepared request before publishing its checking state.
        let cli_permit = if needs_cli_permit {
            if force {
                let permit = tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => return Ok(()),
                    res = tokio::time::timeout(
                        Duration::from_secs(30),
                        Arc::clone(&self.supervisor_cli_semaphore).acquire_owned(),
                    ) => res
                        .map_err(|_| "Supervisor evaluation queue is busy; try again shortly".to_owned())?
                        .map_err(|_| "supervisor CLI concurrency gate closed".to_owned())?,
                };
                Some(permit)
            } else {
                match Arc::clone(&self.supervisor_cli_semaphore).try_acquire_owned() {
                    Ok(permit) => Some(permit),
                    Err(_) => return Ok(()),
                }
            }
        } else {
            None
        };
        drop(admission);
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
            .await?;
        drop(cli_permit);
        if *cancel_rx.borrow()
            || !self
                .supervisor_snapshot_matches_live(&link, snapshotted_runtime_model_config.as_ref())
        {
            return Ok(());
        }
        let evaluation = parse_supervisor_evaluation(&content, completion_id.is_some())?;
        let correction = evaluation
            .correction
            .as_deref()
            .map(str::trim)
            .filter(|correction| !correction.is_empty());
        if !self.record_supervisor_evaluation(
            &link,
            snapshot_at,
            content_hash,
            Some(correction.is_none()),
        ) {
            return Ok(());
        }
        let Some(correction) = correction else {
            self.emit_supervisor_updated(local_task_id);
            return Ok(());
        };
        if recently_sent_same_correction(&supervisor, correction, now_ms()) {
            // In `on_turn_complete` + `auto` mode, surfacing a repeat-suppressed correction as a
            // pending `suggest` card unblocks `supervisorCompletionPending` instead of wedging it.
            if supervisor.mode == "auto"
                && supervisor.trigger_mode == TRIGGER_MODE_ON_TURN_COMPLETE
                && completion_id.is_some()
            {
                self.downgrade_supervisor_to_suggest(&link, evaluation, source_turn_id, None);
                return Ok(());
            }
            self.emit_supervisor_updated(local_task_id);
            return Ok(());
        }
        match supervisor.mode.as_str() {
            "auto" => {
                // Guard auto-mode correction dispatch under `task_send_gate` so a concurrent
                // handoff cannot slip in between snapshot verification and turn spawn.
                let gate = self.task_send_gate(local_task_id);
                let _guard = gate.lock().await;
                if *cancel_rx.borrow()
                    || !self.supervisor_snapshot_matches_live(
                        &link,
                        snapshotted_runtime_model_config.as_ref(),
                    )
                {
                    return Ok(());
                }
                // Auto-correction circuit breaker: cap consecutive automatic corrections per
                // user turn and downgrade to `suggest` mode when exhausted.
                let breaker_tripped = self
                    .store
                    .read_task(local_task_id, |task| {
                        task.supervisor.as_ref().and_then(|cur| {
                            let limit = cur
                                .max_auto_corrections_per_user_turn
                                .clamp(MIN_AUTO_CORRECTIONS, MAX_AUTO_CORRECTIONS);
                            (cur.consecutive_auto_corrections >= limit).then_some(limit)
                        })
                    })
                    .flatten();
                if let Some(limit) = breaker_tripped {
                    self.downgrade_supervisor_circuit_breaker(
                        &link,
                        evaluation,
                        source_turn_id,
                        limit,
                    );
                    return Ok(());
                }
                self.send_supervisor_correction(local_task_id, &link, correction)
                    .await?;
                self.record_supervisor_suggestion(&link, evaluation, "accepted", source_turn_id);
            }
            "suggest" => {
                self.record_supervisor_suggestion(&link, evaluation, "pending", source_turn_id)
            }
            mode => return Err(format!("unsupported supervisor mode: {mode}")),
        }
        Ok(())
    }

    fn supervisor_snapshot_matches_live(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshotted_runtime_config: Option<&Value>,
    ) -> bool {
        let task_matches = self
            .store
            .read_task(&evaluated.local_task_id, |current| {
                matching_supervisor_ref(current, evaluated)
            })
            .unwrap_or(false);
        if !task_matches {
            return false;
        }
        let Ok(configs) = self.supervisor_model_configs.lock() else {
            return false;
        };
        configs.get(&evaluated.local_task_id) == snapshotted_runtime_config
    }

    fn downgrade_supervisor_circuit_breaker(
        &self,
        evaluated: &RuntimeTaskLink,
        evaluation: SupervisorEvaluation,
        source_turn_id: Option<String>,
        limit: u32,
    ) {
        self.downgrade_supervisor_to_suggest(
            evaluated,
            evaluation,
            source_turn_id,
            Some(circuit_breaker_notice(limit)),
        );
    }

    fn downgrade_supervisor_to_suggest(
        &self,
        evaluated: &RuntimeTaskLink,
        evaluation: SupervisorEvaluation,
        source_turn_id: Option<String>,
        notice: Option<String>,
    ) {
        let mut updated = false;
        let target_turn_id = evaluated.runtime_handle["lastTurnId"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| source_turn_id.clone());
        let _ = self
            .store
            .update_task_metadata(&evaluated.local_task_id, |task| {
                updated = false;
                let Some(supervisor) = matching_supervisor(task, evaluated) else {
                    return;
                };
                supervisor.resume_auto_on_user_send = supervisor.mode == "auto";
                supervisor.mode = "suggest".to_owned();
                supervisor.last_error = notice.clone();
                supervisor.suggestions.push(RuntimeSupervisorSuggestion {
                    id: format!("supervisor-suggestion-{}", now_ms()),
                    message: evaluation.correction.clone().unwrap_or_default(),
                    rationale: evaluation.rationale.clone(),
                    status: "pending".to_owned(),
                    created_at: now_ms(),
                    resolved_at: None,
                    source_turn_id: source_turn_id.clone(),
                    segment_id: evaluated.active_segment_id.clone(),
                    target_turn_id: target_turn_id.clone(),
                    config_revision: Some(evaluated.supervisor_config_revision),
                    accepted_client_message_id: None,
                    accepted_receipt: None,
                });
                if supervisor.suggestions.len() > 50 {
                    supervisor.suggestions.remove(0);
                }
                task.updated_at = now_ms();
                updated = true;
            });
        if updated {
            self.emit_supervisor_updated(&evaluated.local_task_id);
        }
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
                store
                    .read_visible_messages_tail(&task_id, SUPERVISOR_VISIBLE_MESSAGES * 2)
                    .unwrap_or_default()
            })
            .await
            .unwrap_or_default()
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
        let _ = self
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
        recorded
    }

    async fn prepare_supervisor_model(
        &self,
        supervisor: &RuntimeSupervisorState,
        payload: &Value,
    ) -> Result<Option<Value>, AppIpcError> {
        let selection = supervisor
            .model_selection
            .as_ref()
            .ok_or_else(|| AppIpcError::new("bad_request", "supervisor model is required"))?;
        let config = if supervisor_model_type(selection).as_deref() == Some("runtime") {
            let cfg = payload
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
            let handler = self.clone();
            Some(
                tokio::task::spawn_blocking(move || {
                    handler.validate_supervisor_runtime_config(&cfg)?;
                    Ok::<_, AppIpcError>(cfg)
                })
                .await
                .map_err(|_| {
                    AppIpcError::new("internal_error", "Supervisor model validation failed")
                })??,
            )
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
        Ok(config)
    }

    pub(super) async fn configure_supervisor_model_async(
        &self,
        id: &str,
        supervisor: &RuntimeSupervisorState,
        payload: &Value,
    ) -> Result<(), AppIpcError> {
        let model = self.prepare_supervisor_model(supervisor, payload).await?;
        let mut configs = self.supervisor_model_configs.lock().map_err(|_| {
            AppIpcError::new("internal_error", "Supervisor configuration is unavailable")
        })?;
        if let Some(cfg) = model {
            configs.insert(id.to_owned(), cfg);
        } else {
            configs.remove(id);
        }
        Ok(())
    }

    pub(super) fn validate_supervisor_runtime_config(
        &self,
        config: &Value,
    ) -> Result<(), AppIpcError> {
        if is_generic_acp_supervisor_config(config) {
            return Err(AppIpcError::new(
                "unsupported_model_protocol",
                "Generic ACP providers are not supported as background supervisors because read-only isolation cannot be guaranteed",
            ));
        }
        if supervisor_uses_claude_code(config) {
            // Fail closed at configure time if neither a configured API model interface
            // nor `~/.claude/settings.json` provides a resolvable upstream for isolated routing.
            let has_upstream = resolve_claude_supervisor_upstream(config)
                .map_err(|msg| AppIpcError::new("unsupported_model_protocol", msg))?
                .is_some();
            if !has_upstream {
                return Err(AppIpcError::new(
                    "unsupported_model_protocol",
                    "Claude Code supervisor requires a configured API model endpoint or Claude Code API credentials for isolated routing",
                ));
            }
            return Ok(());
        }
        if self.text_generation_upstream(config, None)?.is_some() || supervisor_uses_codex(config) {
            return Ok(());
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
        let (_readonly_guard, readonly_mcp) = if is_deep {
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
            let (guard, mcp_cfg) =
                crate::task_runtime::mcp_http::register_review_readonly_session(session)?;
            let bearer = guard.bearer_token();
            (Some(guard), Some((mcp_cfg.url, bearer)))
        } else {
            (None, None)
        };

        if uses_claude {
            return tokio::select! {
                biased;
                _ = cancel_rx.changed() => Ok(String::new()),
                res = run_isolated_claude_supervisor(
                    &link.local_task_id,
                    &link.workspace_path,
                    &model_config,
                    instructions,
                    prompt,
                    readonly_mcp,
                    timeout_secs,
                ) => res,
            };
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
        let mut marker = json!({ "mode": effective_review_mode });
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

    fn record_supervisor_suggestion(
        &self,
        evaluated: &RuntimeTaskLink,
        evaluation: SupervisorEvaluation,
        status: &str,
        source_turn_id: Option<String>,
    ) {
        let mut recorded = false;
        let target_turn_id = evaluated.runtime_handle["lastTurnId"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| source_turn_id.clone());
        let _ = self
            .store
            .update_task_metadata(&evaluated.local_task_id, |task| {
                recorded = false;
                // When recording an auto-accepted correction right after `send_supervisor_correction`,
                // the follow-up turn just transitioned `task` from `done` to `active` (clearing live
                // `supervisor_completion_id()`), so match on immutable segment/revision/config identity.
                let supervisor = if status == "accepted" {
                    matching_supervisor_identity(task, evaluated)
                } else {
                    matching_supervisor(task, evaluated)
                };
                let Some(supervisor) = supervisor else {
                    return;
                };
                if status == "accepted"
                    && evaluated
                        .supervisor
                        .as_ref()
                        .is_some_and(|s| s.mode == "auto")
                {
                    supervisor.consecutive_auto_corrections =
                        supervisor.consecutive_auto_corrections.saturating_add(1);
                }
                supervisor.suggestions.push(RuntimeSupervisorSuggestion {
                    id: format!("supervisor-suggestion-{}", now_ms()),
                    message: evaluation.correction.clone().unwrap_or_default(),
                    rationale: evaluation.rationale.clone(),
                    status: status.to_owned(),
                    created_at: now_ms(),
                    resolved_at: (status != "pending").then(now_ms),
                    source_turn_id: source_turn_id.clone(),
                    segment_id: evaluated.active_segment_id.clone(),
                    target_turn_id: target_turn_id.clone(),
                    config_revision: Some(evaluated.supervisor_config_revision),
                    accepted_client_message_id: None,
                    accepted_receipt: None,
                });
                if supervisor.suggestions.len() > 50 {
                    supervisor.suggestions.remove(0);
                }
                task.updated_at = now_ms();
                recorded = true;
            });
        if recorded {
            self.emit_supervisor_updated(&evaluated.local_task_id);
        }
    }

    async fn send_supervisor_correction(
        &self,
        local_task_id: &str,
        link: &RuntimeTaskLink,
        message: &str,
    ) -> Result<(), String> {
        let client_user_message_id = format!("supervisor-correction-{}", now_ms());
        let source = json!({
            "source": "supervisor",
            "channel_type": "task_supervisor",
            "channel_label": "助理监督",
        });
        let created_at = now_ms();
        let base_request = self
            .store
            .read_task(local_task_id, runtime_event_request_from_link)
            .unwrap_or_else(|| runtime_event_request_from_link(link));
        if !is_codex_runtime(&link.runtime) {
            let request = supervisor_correction_request(
                base_request,
                local_task_id,
                link,
                message,
                format!("supervisor-correction-{}", now_ms()),
            );
            // Caller already holds `task_send_gate(local_task_id)`: invoke the inner
            // send path directly to prevent a non-reentrant mutex self-deadlock (P0-2).
            let response = self
                .send_message_with_activity_checks(
                    json!({
                        "taskId": local_task_id,
                        "message": message,
                        "source": source,
                        "clientUserMessageId": client_user_message_id,
                        "queueIfBusy": true,
                        "executionRequest": request,
                    }),
                    super::tasks::MessageSendContext::default(),
                )
                .await
                .map_err(|error| error.message)?;
            if response["accepted"] == true {
                return Ok(());
            }
            return Err(string_field(&response, "error")
                .unwrap_or_else(|| "supervisor correction was rejected".to_owned()));
        }
        if self.is_active_local_task(local_task_id) {
            let response = self
                .send_guidance(json!({
                    "taskId": local_task_id,
                    "message": message,
                    "clientGuidanceId": client_user_message_id,
                }))
                .await
                .map_err(|error| error.message)?;
            if response.get("accepted").and_then(Value::as_bool) == Some(true) {
                return Ok(());
            }
            if string_field(&response, "code").as_deref() != Some("no_active_turn") {
                return Err(string_field(&response, "error")
                    .unwrap_or_else(|| "supervisor guidance was rejected".to_owned()));
            }
        }
        let thread_id = runtime_session_id_from_link(link)
            .ok_or_else(|| "runtime task session is not ready".to_owned())?;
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
        .map_err(|error| error.message)?;
        Ok(())
    }

    fn record_supervisor_error_guarded(&self, evaluated: &RuntimeTaskLink, error: String) {
        let mut recorded = false;
        let _ = self
            .store
            .update_task_metadata(&evaluated.local_task_id, |task| {
                recorded = false;
                let Some(supervisor) = matching_supervisor(task, evaluated) else {
                    return;
                };
                supervisor.status = "error".to_owned();
                supervisor.last_error = Some(error.clone());
                supervisor.last_evaluated_at = Some(now_ms());
                supervisor.last_content_hash = None;
                recorded = true;
            });
        if recorded {
            self.emit_supervisor_updated(&evaluated.local_task_id);
        }
    }

    fn emit_supervisor_updated(&self, local_task_id: &str) {
        let Some(link) = self.store.get_task_summary(local_task_id) else {
            return;
        };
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

fn matching_supervisor_identity<'a>(
    task: &'a mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
) -> Option<&'a mut RuntimeSupervisorState> {
    let original = evaluated.supervisor.as_ref()?;
    if task.thread_id != evaluated.thread_id
        || task.runtime != evaluated.runtime
        || task.active_segment_id != evaluated.active_segment_id
        || task.supervisor_config_revision != evaluated.supervisor_config_revision
    {
        return None;
    }
    task.supervisor.as_mut().filter(|current| {
        current.mode == original.mode
            && current.instructions == original.instructions
            && current.model_selection == original.model_selection
            && current.interval_seconds == original.interval_seconds
            && current.review_mode == original.review_mode
            && current.trigger_mode == original.trigger_mode
            && current.review_targets == original.review_targets
            && current.data_egress_acknowledged == original.data_egress_acknowledged
    })
}

fn same_supervisor_turn(task: &RuntimeTaskLink, evaluated: &RuntimeTaskLink) -> bool {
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
        && task.runtime_handle.pointer("/executionRequest/subtask_id")
            == evaluated
                .runtime_handle
                .pointer("/executionRequest/subtask_id")
        && turn(task) == turn(evaluated)
}

fn matching_supervisor<'a>(
    task: &'a mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
) -> Option<&'a mut RuntimeSupervisorState> {
    if !same_supervisor_turn(task, evaluated)
        || evaluated
            .supervisor_completion_id()
            .is_some_and(|completion_id| task.supervisor_completion_id() != Some(completion_id))
    {
        return None;
    }
    matching_supervisor_identity(task, evaluated)
}

fn matching_supervisor_ref(task: &RuntimeTaskLink, evaluated: &RuntimeTaskLink) -> bool {
    let Some(original) = evaluated.supervisor.as_ref() else {
        return false;
    };
    if task.thread_id != evaluated.thread_id
        || task.runtime != evaluated.runtime
        || task.active_segment_id != evaluated.active_segment_id
        || task.supervisor_config_revision != evaluated.supervisor_config_revision
        || !same_supervisor_turn(task, evaluated)
        || evaluated
            .supervisor_completion_id()
            .is_some_and(|completion_id| task.supervisor_completion_id() != Some(completion_id))
    {
        return false;
    }
    task.supervisor.as_ref().is_some_and(|current| {
        current.mode == original.mode
            && current.instructions == original.instructions
            && current.model_selection == original.model_selection
            && current.interval_seconds == original.interval_seconds
            && current.review_mode == original.review_mode
            && current.trigger_mode == original.trigger_mode
            && current.review_targets == original.review_targets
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
    supervisor.last_evaluated_at = Some(snapshot_at);
    supervisor.last_content_hash = Some(content_hash);
    supervisor.last_error = None;
    supervisor.status = "active".to_owned();
    if let Some((completion_id, approved)) = evaluated.supervisor_completion_id().zip(approval) {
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
    request.task_id = local_task_id.to_owned();
    request.subtask_id = subtask_id;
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

pub(super) fn configured_supervisor(
    payload: &Value,
    existing: Option<RuntimeSupervisorState>,
) -> Result<RuntimeSupervisorState, AppIpcError> {
    let mode = string_field(payload, "mode").unwrap_or_else(|| "auto".to_owned());
    if !SUPERVISOR_MODES.contains(&mode.as_str()) {
        return Err(AppIpcError::new(
            "bad_request",
            "supervisor mode must be suggest or auto",
        ));
    }
    let instructions = string_field(payload, "instructions").unwrap_or_default();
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
    let review_mode = match string_field(payload, "reviewMode")
        .or_else(|| string_field(payload, "review_mode"))
    {
        Some(raw) => validate_review_mode(&raw).map_err(|e| AppIpcError::new("bad_request", e))?,
        None => existing
            .as_ref()
            .map(|s| s.review_mode.clone())
            .unwrap_or_else(|| REVIEW_MODE_FAST.to_owned()),
    };
    let explicit_trigger_mode =
        string_field(payload, "triggerMode").or_else(|| string_field(payload, "trigger_mode"));
    let trigger_mode = match explicit_trigger_mode.as_deref() {
        Some(raw) => validate_trigger_mode(raw).map_err(|e| AppIpcError::new("bad_request", e))?,
        None => existing
            .as_ref()
            .map(|s| s.trigger_mode.clone())
            .unwrap_or_else(|| TRIGGER_MODE_INTERVAL.to_owned()),
    };
    let interval_seconds = payload
        .get("intervalSeconds")
        .or_else(|| payload.get("interval_seconds"))
        .and_then(Value::as_u64)
        .unwrap_or(
            if explicit_trigger_mode.as_deref() == Some(TRIGGER_MODE_INTERVAL) {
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
    if explicit_trigger_mode.as_deref() == Some(TRIGGER_MODE_INTERVAL) && interval_seconds < 60 {
        return Err(AppIpcError::new(
            "bad_request",
            "Interval trigger requires an interval of at least 60 seconds",
        ));
    }
    let review_targets = match payload
        .get("reviewTargets")
        .or_else(|| payload.get("review_targets"))
    {
        Some(raw) => ReviewTargets::from_value(Some(raw))
            .map_err(|e| AppIpcError::new("bad_request", e))?
            .to_value(),
        None => existing.as_ref().and_then(|s| s.review_targets.clone()),
    };
    let max_auto_corrections_per_user_turn = payload
        .get("maxAutoCorrectionsPerUserTurn")
        .or_else(|| payload.get("max_auto_corrections_per_user_turn"))
        .and_then(Value::as_u64)
        .map(|v| {
            let v = u32::try_from(v).unwrap_or(u32::MAX);
            if !(MIN_AUTO_CORRECTIONS..=MAX_AUTO_CORRECTIONS).contains(&v) {
                return Err(AppIpcError::new(
                    "bad_request",
                    format!(
                        "maxAutoCorrectionsPerUserTurn must be between {MIN_AUTO_CORRECTIONS} and {MAX_AUTO_CORRECTIONS}"
                    ),
                ));
            }
            Ok(v)
        })
        .transpose()?
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|s| s.max_auto_corrections_per_user_turn)
                .unwrap_or(DEFAULT_MAX_AUTO_CORRECTIONS)
        });
    let data_egress_acknowledged = payload
        .get("dataEgressAcknowledged")
        .or_else(|| payload.get("data_egress_acknowledged"))
        .and_then(Value::as_bool)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|s| s.data_egress_acknowledged)
                .unwrap_or(false)
        });
    let baseline_commit_oid = existing
        .as_ref()
        .and_then(|s| s.baseline_commit_oid.clone());
    Ok(RuntimeSupervisorState {
        mode,
        status: "active".to_owned(),
        instructions,
        model_selection: Some(model_selection),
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
        let attempts = if sup.status == "error" && sup.last_error.is_some() {
            3
        } else {
            let id = link.supervisor_completion_id()?;
            match sup.reviewed_completion(&id) {
                None => return Some(0),
                Some(true) => return None,
                Some(false) => 2,
            }
        };
        return (last.saturating_sub(completed) < backoff.saturating_mul(attempts))
            .then(|| last.saturating_add(backoff));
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
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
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
                let (events, _) = broadcast::channel(1);
                let binary = home.path().join("missing-codex");
                let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                    "supervisor-http",
                    binary.to_str().unwrap(),
                    events,
                    None,
                    None,
                );
                let mut link = completed_supervised_task();
                let supervisor = link.supervisor.as_mut().unwrap();
                supervisor.model_selection = Some(json!({
                    "modelType": "runtime", "modelName": "local-model:review"
                }));
                handler
                    .configure_supervisor_model_async(
                        &link.local_task_id,
                        supervisor,
                        &json!({"modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }}),
                    )
                    .await
                    .unwrap();
                let snap = handler
                    .supervisor_model_configs
                    .lock()
                    .unwrap()
                    .get(&link.local_task_id)
                    .cloned();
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
                server.abort();
                assert_eq!(result.unwrap(), output);
                let request = received.try_recv().unwrap();
                assert_eq!(request["model"], "review");
                assert_eq!(request["tools"], json!([]));
                assert_eq!(request["input"][0]["content"], "Visible task progress");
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
            auth_token: Some("task-token".to_owned()),
            runtime_auth_token: Some("runtime-token".to_owned()),
            skill_identity_token: Some("skill-token".to_owned()),
            extra: serde_json::Map::from_iter([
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

    #[tokio::test]
    async fn supervisor_revision_is_monotonic_across_clear_and_rejects_stale_errors_and_suggestions(
    ) {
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
        handler
            .set_task_supervisor(json!({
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
            }))
            .await
            .unwrap();
        let after_set = handler.store.get_task("task-sup-rev").unwrap();
        assert_eq!(after_set.supervisor_config_revision, 3);

        // Record a suggestion bound to seg-0 and revision 3.
        handler.record_supervisor_suggestion(
            &after_set,
            SupervisorEvaluation {
                correction: Some("Fix missing guard".to_owned()),
                rationale: "Verify null case".to_owned(),
            },
            "pending",
            Some("first".to_owned()),
        );
        let suggestion_id = handler
            .store
            .get_task("task-sup-rev")
            .unwrap()
            .supervisor
            .unwrap()
            .suggestions[0]
            .id
            .clone();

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
    }

    #[tokio::test]
    async fn non_codex_supervisor_correction_under_task_send_gate_does_not_deadlock() {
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
            handler.send_supervisor_correction("task-sup-noncodex-lock", &task, "Check edge cases"),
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
