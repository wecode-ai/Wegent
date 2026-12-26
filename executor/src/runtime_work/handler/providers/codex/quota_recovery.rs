// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Quota waits belong to the durable turn queue, not an occupied native runner.
use super::*;
use crate::agents::CodexQuotaRecovery;
use crate::runtime_work::lifecycle::{queue_native_execution, settle_native_execution};

pub(super) const MARKER: &str = "wegent_quota_recovery";
const RECHECK_MS: i64 = 60_000;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct QuotaWait {
    pub(super) recovery: CodexQuotaRecovery,
    account: Value,
    auth_identity: Option<String>,
    reset_at: Option<i64>,
    next_check_at: i64,
}

pub(super) fn wait(turn: &SpawnTurnRequest) -> Option<QuotaWait> {
    serde_json::from_value(turn.request.extra.get(MARKER)?.clone()).ok()
}

pub(super) fn is_ready(turn: &SpawnTurnRequest, now: i64) -> bool {
    // Malformed records never become an ordinary prompt submission.
    !turn.request.extra.contains_key(MARKER)
        || wait(turn).is_none_or(|wait| wait.next_check_at <= now)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct QuotaRecheckCancellation {
    key: String,
    committed: OnceLock<()>,
}

impl QuotaRecheckCancellation {
    pub(super) fn new(key: String) -> Self {
        Self {
            key,
            committed: OnceLock::new(),
        }
    }
}

pub(in crate::runtime_work::handler) fn wait_projection(turn: &SpawnTurnRequest) -> Option<Value> {
    let wait = wait(turn)?;
    Some(json!({
        "resumeAt": wait.reset_at,
        "nextCheckAt": wait.next_check_at,
    }))
}

pub(super) fn recheck_key(turn: &SpawnTurnRequest) -> Option<String> {
    if turn.request.extra.contains_key("runtime_command_id") {
        return None;
    }
    let recovery = turn.request.extra.get(MARKER)?.get("recovery")?;
    let native_turn = recovery.get("turnId")?.as_str()?;
    Some(
        json!([
            turn.local_task_id,
            turn.request.subtask_id,
            "quota-recheck",
            native_turn
        ])
        .to_string(),
    )
}

pub(super) fn restore_dispatches(state: &mut turns::RuntimeTurnQueueState) {
    for command in state.commands.values_mut() {
        if command.state != command_journal::CommandState::Dispatching
            || !command.turn.request.extra.contains_key(MARKER)
        {
            continue;
        }
        // Dispatch is not proof that the next native turn started. Recheck the
        // exact failed turn before issuing an empty-input continuation.
        command.state = command_journal::CommandState::Queued;
        log_executor_event(
            "quota recovery dispatch restored",
            &[("task_id", command.turn.local_task_id.clone())],
        );
        if !state.queued_turns.iter().any(|turn| {
            turn.local_task_id == command.turn.local_task_id
                && turn.request.subtask_id == command.turn.request.subtask_id
        }) {
            state.queued_turns.push_back(command.turn.clone());
        }
    }
}

fn account_identity(response: &Value) -> Value {
    let account = &response["account"];
    json!({"type": account["type"], "email": account["email"], "id": account["id"]})
}

fn limit_snapshots<'a>(response: &'a Value, model: &Value) -> Vec<&'a Value> {
    let model_id = model
        .get("model_id")
        .or_else(|| model.get("modelId"))
        .and_then(Value::as_str);
    let by_id = response.get("rateLimitsByLimitId");
    let core = by_id
        .and_then(|limits| limits.get("codex"))
        .or_else(|| response.get("rateLimits"))
        .filter(|snapshot| snapshot.is_object());
    let model = model_id
        .filter(|id| *id != "codex")
        .and_then(|id| by_id?.get(id))
        .filter(|snapshot| snapshot.is_object());
    core.into_iter().chain(model).collect()
}

/// Both windows constrain the same model; all exhausted windows must reset.
fn quota_deadline(response: &Value, model: &Value) -> (bool, Option<i64>) {
    let snapshots = limit_snapshots(response, model);
    if snapshots.is_empty() {
        return (true, None);
    }
    let mut blocked = false;
    let mut reset_at = None;
    for snapshot in snapshots {
        let mut available = false;
        for name in ["primary", "secondary"] {
            let window = &snapshot[name];
            let Some(used) = window["usedPercent"]
                .as_f64()
                .filter(|used| used.is_finite())
            else {
                continue;
            };
            available = true;
            if used < 100.0 {
                continue;
            }
            blocked = true;
            let Some(reset) = window["resetsAt"]
                .as_i64()
                .and_then(|v| v.checked_mul(1000))
            else {
                return (true, None);
            };
            reset_at = Some(reset_at.map_or(reset, |previous: i64| previous.max(reset)));
        }
        if !available {
            return (true, None);
        }
    }
    (blocked, reset_at)
}

fn set_wait(turn: &mut SpawnTurnRequest, wait: &QuotaWait) {
    turn.request.extra.insert(MARKER.into(), json!(wait));
}

pub(super) fn validate_model(original: &Value, resolved: &Value) -> Result<(), AppIpcError> {
    let mut original = original.clone();
    let mut resolved = resolved.clone();
    redact_execution_profile_secrets(&mut original);
    redact_execution_profile_secrets(&mut resolved);
    if original != resolved {
        return Err(AppIpcError::new(
            "quota_model_changed",
            "The original model configuration changed; select a model to continue",
        ));
    }
    Ok(())
}

impl RuntimeWorkRpcHandler {
    pub(super) fn cancel_quota_wait_for_goal_change(&self, task: &str, goal: Option<&Value>) {
        let target = self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .queued_turns
            .iter()
            .filter(|turn| turn.local_task_id == task)
            .filter_map(wait)
            .find(|wait| {
                !crate::agents::same_goal_configuration(wait.recovery.goal.as_ref(), goal)
            });
        let Some(target) = target else { return };
        let handler = self.clone();
        let task = task.to_owned();
        tokio::spawn(async move {
            let _operation = handler.turn_queue_operation.lock().await;
            let (previous, queued, dropped_turns) = {
                let mut scheduler = handler
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned");
                let previous = scheduler.clone();
                let mut dropped_turns = Vec::new();
                scheduler.retain_queued_for_task(&task, |turn| {
                    let keep = !wait(turn)
                        .is_some_and(|wait| wait.recovery.turn_id == target.recovery.turn_id);
                    if !keep {
                        dropped_turns.push(turn.clone());
                    }
                    keep
                });
                (
                    previous,
                    scheduler.queued_turns.snapshot_with_seq(),
                    dropped_turns,
                )
            };
            if let Err(error) = handler
                .persist_turn_queue(queued, Some(&previous), &[])
                .await
            {
                *handler
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned") = previous;
                log_executor_event(
                    "quota Goal cancellation persistence failed",
                    &[("task_id", task), ("code", error.code)],
                );
            } else {
                for dropped in dropped_turns {
                    handler.fail_removed_handoff_turn(&dropped);
                }
            }
        });
    }

    pub(super) fn ensure_quota_waker(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self.quota_waker_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let handler = self.clone();
        runtime.spawn(async move {
            let mut owner_verification: Option<futures_util::future::BoxFuture<'_, ()>> = None;
            let mut last_recovery_attempt = i64::MIN;
            loop {
                // Register before inspecting the queue so no queue update is lost.
                let notified = handler.quota_wake.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let (deadline, verify_owner) = {
                    let scheduler = handler
                        .turn_scheduler
                        .lock()
                        .expect("turn scheduler poisoned");
                    let readiness = std::cell::OnceCell::new();
                    let mut deadline: Option<i64> = None;
                    let mut verify_owner = false;
                    for turn in scheduler.queued_turns.iter() {
                        if let Some(next) = wait(turn)
                            .map(|wait| wait.next_check_at)
                            .filter(|next| *next > last_recovery_attempt)
                        {
                            deadline = Some(deadline.map_or(next, |current| current.min(next)));
                        }
                        let restored_remote_delegation =
                            scheduler.is_restored_remote_delegation(turn);
                        if !verify_owner
                            && (restored_remote_delegation
                                || super::turns::StandInPermissionSource::has_account_scope(
                                    &turn.request,
                                ))
                        {
                            verify_owner = readiness
                                .get_or_init(|| scheduler.owner_verification_readiness())
                                .as_ref()
                                .is_some_and(|state| {
                                    restored_remote_delegation || state.waits_for(&turn.request)
                                });
                        }
                    }
                    (deadline, verify_owner)
                };
                if verify_owner && !handler.startup_recovery_deferred.load(Ordering::Acquire) {
                    if owner_verification.is_none() {
                        owner_verification = Some(Box::pin(async {
                            if handler.verified_grant_connection().await.is_err() {
                                sleep(Duration::from_secs(5)).await;
                            }
                        }));
                    }
                } else {
                    owner_verification = None;
                }
                tokio::select! {
                    _ = &mut notified => {},
                    _ = async {
                        let Some(deadline) = deadline else {
                            return std::future::pending::<()>().await;
                        };
                        let delay = deadline.saturating_sub(now_ms()).clamp(0, RECHECK_MS);
                        sleep(Duration::from_millis(delay as u64)).await;
                    } => {},
                    _ = async {
                        let Some(probe) = owner_verification.as_mut() else {
                            return std::future::pending::<()>().await;
                        };
                        probe.await;
                    } => { owner_verification = None; },
                }
                // Record this before draining so a deadline that expires during
                // the drain still triggers another wake.
                last_recovery_attempt = now_ms();
                if !handler.startup_recovery_deferred.load(Ordering::Acquire) {
                    handler.resume_persisted_turns().await;
                }
            }
        });
    }

    pub(super) fn project_quota_waits<'a>(
        &self,
        turns: impl IntoIterator<Item = &'a SpawnTurnRequest>,
    ) {
        let waits: HashMap<_, _> = turns
            .into_iter()
            .enumerate()
            .filter_map(|(position, turn)| {
                let wait = wait(turn)?;
                Some((
                    turn.local_task_id.clone(),
                    (
                        position,
                        json!({
                            "resumeAt": wait.reset_at, "nextCheckAt": wait.next_check_at,
                        }),
                    ),
                ))
            })
            .collect();
        let changed_ids = self.store.list_filtered_task_values(
            true,
            |link| {
                let next = waits.get(&link.local_task_id);
                link.runtime_handle.get("quotaWait") != next.map(|(_, wait)| wait)
                    || (next.is_some()
                        && !crate::runtime_work::lifecycle::native_execution_state(link)
                            .is_some_and(|state| {
                                state.phase
                                    == crate::runtime_work::lifecycle::NativeExecutionPhase::Queued
                            }))
            },
            |link| link.local_task_id.clone(),
        );
        for task_id in changed_ids {
            let next = waits.get(&task_id);
            self.store.update_task_without_snapshot(&task_id, |link| {
                if let Some((position, next)) = next {
                    // Publish the durable wait and its lifecycle in one store update.
                    if crate::runtime_work::lifecycle::native_execution_state(link)
                        .is_some_and(|state| !state.awaits_admission())
                    {
                        settle_native_execution(link, "failed");
                    }
                    queue_native_execution(link, *position, false);
                    link.runtime_handle["quotaWait"] = next.clone();
                } else if let Some(handle) = link.runtime_handle.as_object_mut() {
                    handle.remove("quotaWait");
                }
            });
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &task_id);
        }
    }

    pub(super) async fn defer_quota_turn(
        &self,
        mut turn: SpawnTurnRequest,
        execution_id: u64,
        recovery: CodexQuotaRecovery,
        auth_identity: Option<String>,
    ) -> Result<bool, AppIpcError> {
        let client = self
            .codex_app_server
            .for_request(&turn.request)
            .map_err(quota_error)?;
        if codex_accounts::quota_account_identity(&turn.request).map_err(quota_error)?
            != auth_identity
        {
            return Ok(false);
        }
        let account = client
            .request("account/read", json!({"refreshToken": false}))
            .await
            .ok();
        let limits = client.request("account/rateLimits/read", Value::Null).await;
        let (_, reset_at) = quota_deadline(
            limits.as_ref().unwrap_or(&Value::Null),
            &turn.request.model_config,
        );
        let now = now_ms();
        let wait = QuotaWait {
            recovery: recovery.clone(),
            account: account
                .as_ref()
                .map(account_identity)
                .unwrap_or(Value::Null),
            auth_identity,
            reset_at,
            next_check_at: reset_at
                .filter(|at| *at > now)
                .unwrap_or(now.saturating_add(RECHECK_MS)),
        };
        let _operation = self.turn_queue_operation.lock().await;
        if !self.is_local_task_execution_accepting_notifications(&turn.local_task_id, execution_id)
            || self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .queued_turns
                .iter()
                .any(|queued| queued.local_task_id == turn.local_task_id)
        {
            return Ok(false);
        }
        turn.prepare_native_continuation(recovery.thread_id.clone());
        turn.queue_direct_owner();
        set_wait(&mut turn, &wait);
        let task = turn.local_task_id.clone();
        self.park_quota_turn_locked(turn, Some(execution_id))
            .await?;
        self.record_overload_recovery_turn(&task, &recovery.turn_id);
        Ok(true)
    }

    async fn park_quota_turn_locked(
        &self,
        turn: SpawnTurnRequest,
        execution: Option<u64>,
    ) -> Result<(), AppIpcError> {
        let task = turn.local_task_id.clone();
        let next_check_at = wait(&turn).map(|quota| quota.next_check_at);
        let previous = {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if scheduler.reservation_owner(&task) != turn.reservation_owner() {
                return Err(AppIpcError::new(
                    "stale_reservation",
                    "Quota reservation was superseded",
                ));
            }
            let previous = scheduler.clone();
            scheduler.release_session(&task);
            scheduler.enqueue_queued(turn);
            previous
        };
        // The quota record replaces the active Goal journal atomically in the same file.
        let previous_goal = self
            .active_goal_turns
            .lock()
            .expect("active Goal map poisoned")
            .remove(&task);
        let queued = self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .queued_turns
            .snapshot_with_seq();
        if let Err(error) = self.persist_turn_queue(queued, Some(&previous), &[]).await {
            *self.turn_scheduler.lock().expect("turn scheduler poisoned") = previous;
            if let Some(goal) = previous_goal {
                self.active_goal_turns
                    .lock()
                    .expect("active Goal map poisoned")
                    .insert(task, goal);
            }
            return Err(error);
        }
        if let Some(execution) = execution {
            self.finish_local_task_execution(&task, execution);
        }
        if let Some(next_check_at) = next_check_at {
            log_executor_event(
                "quota recovery wait persisted",
                &[
                    ("task_id", task.clone()),
                    ("next_check_at", next_check_at.to_string()),
                ],
            );
        }
        emit_runtime_work_changed(&self.event_tx, &self.device_id, &task);
        Ok(())
    }

    pub(super) async fn start_quota_turn(&self, turn: SpawnTurnRequest) -> bool {
        self.start_quota_turn_with_mode(turn, false).await
    }

    pub(super) async fn start_quota_turn_with_mode(
        &self,
        mut turn: SpawnTurnRequest,
        await_launch: bool,
    ) -> bool {
        let gate = self.task_send_gate(&turn.local_task_id);
        let send = gate.lock().await;
        if !self
            .local_task_link(&turn.local_task_id)
            .is_some_and(|link| {
                link.status != "archived" && link.thread_id == turn.resume_thread_id
            })
        {
            self.finish_quota_command(&turn).await;
            return false;
        }
        let (cancel, mut cancelled) = oneshot::channel();
        let (stopped, stopped_rx) = oneshot::channel();
        let _stopped = StoppedTurnGuard::new(stopped);
        let execution = {
            let preparing = self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned");
            if preparing
                .get(&turn.local_task_id)
                .is_none_or(|preparation| preparation.cancellation_requested)
            {
                None
            } else {
                Some(self.start_local_task_execution(
                    turn.local_task_id.clone(),
                    cancel,
                    stopped_rx,
                ))
            }
        };
        let Some(execution) = execution else {
            self.finish_quota_command(&turn).await;
            return false;
        };
        let Some(mut wait) = wait(&turn) else {
            self.finish_local_task_execution(&turn.local_task_id, execution);
            self.end_quota_turn(&turn, "Invalid saved quota recovery record")
                .await;
            return false;
        };
        // Cancellation must acquire the send gate while native account reads are pending.
        drop(send);
        let checked = tokio::select! {
            biased;
            _ = &mut cancelled => {
                self.finish_cancelled_quota_check(&turn, execution).await;
                return false;
            }
            checked = self.check_quota_turn(&turn, &wait) => checked,
        };
        let send = tokio::select! {
            biased;
            _ = cancelled => {
                self.finish_cancelled_quota_check(&turn, execution).await;
                return false;
            }
            send = gate.lock() => send,
        };
        if !self.is_local_task_execution_accepting_notifications(&turn.local_task_id, execution) {
            self.finish_cancelled_quota_check(&turn, execution).await;
            return false;
        }
        match checked {
            Ok(Some(reset_at)) => {
                wait.reset_at = reset_at;
                wait.next_check_at = reset_at
                    .filter(|at| *at > now_ms())
                    .unwrap_or(now_ms().saturating_add(RECHECK_MS));
                set_wait(&mut turn, &wait);
            }
            Ok(None) => {
                if let Err(error) = self.clear_quota_recheck(&turn).await {
                    self.finish_local_task_execution(&turn.local_task_id, execution);
                    self.end_quota_turn(&turn, &error.message).await;
                    return false;
                }
                // The queue reservation is still owned while the native runner starts.
                self.finish_local_task_execution(&turn.local_task_id, execution);
                return if await_launch {
                    // Release the per-task send gate before awaiting issue authorization or
                    // archival cancellation, both of which acquire the same gate.
                    drop(send);
                    self.launch_turn_with_restore_permit(turn, None).await
                } else {
                    self.start_turn(turn)
                };
            }
            Err(error) if error.code == "quota_recovery_cancelled" => {
                log_executor_event(
                    "quota recovery eligibility changed",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("reason", error.message.clone()),
                    ],
                );
                self.finish_local_task_execution(&turn.local_task_id, execution);
                self.end_quota_turn(&turn, &error.message).await;
                return false;
            }
            Err(error) => {
                log_executor_event(
                    "quota recovery check deferred",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("code", error.code),
                    ],
                );
                wait.next_check_at = now_ms().saturating_add(RECHECK_MS);
                set_wait(&mut turn, &wait);
            }
        }
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        let task = turn.local_task_id.clone();
        if !self.is_local_task_execution_accepting_notifications(&task, execution) {
            drop(operation);
            self.finish_cancelled_quota_check(&turn, execution).await;
            return false;
        }
        if let Err(error) = self.park_quota_turn_locked(turn.clone(), None).await {
            drop(operation);
            self.finish_local_task_execution(&turn.local_task_id, execution);
            self.end_quota_turn(&turn, &error.message).await;
            return false;
        }
        let cancelled = !self.is_local_task_execution_accepting_notifications(&task, execution);
        self.finish_local_task_execution(&task, execution);
        self.preparing_turns
            .lock()
            .expect("preparation map poisoned")
            .remove(&task);
        if cancelled {
            drop(operation);
            if let Err(error) = self.remove_queued_turn(&task).await {
                log_executor_event(
                    "Quota cancellation persistence failed",
                    &[("task_id", task.clone()), ("code", error.code)],
                );
            }
            self.finish_quota_command(&turn).await;
            return false;
        }
        self.finish_owned_scheduled_turn_locked(&task, turn.reservation_owner(), operation)
            .await;
        false
    }

    async fn check_quota_turn(
        &self,
        turn: &SpawnTurnRequest,
        wait: &QuotaWait,
    ) -> Result<Option<Option<i64>>, AppIpcError> {
        if codex_accounts::quota_account_identity(&turn.request).map_err(quota_error)?
            != wait.auth_identity
        {
            return Err(AppIpcError::new(
                "quota_recovery_cancelled",
                "Quota recovery cancelled because the account changed",
            ));
        }
        let client = self
            .codex_app_server
            .for_request(&turn.request)
            .map_err(quota_error)?;
        let account = client
            .request("account/read", json!({"refreshToken": false}))
            .await
            .map_err(quota_error)?;
        if !wait.account.is_null() && account_identity(&account) != wait.account {
            return Err(AppIpcError::new(
                "quota_recovery_cancelled",
                "Quota recovery cancelled because the account changed",
            ));
        }
        let page = super::super::codex_transcript_page::request_codex_turn_page(&client,
            json!({"threadId": wait.recovery.thread_id, "limit": 1, "sortDirection": "desc", "itemsView": "notLoaded"}),
        ).await.map_err(quota_error)?;
        let latest = page["data"].as_array().and_then(|turns| turns.first());
        let metadata = read_codex_thread_metadata(&client, &wait.recovery.thread_id)
            .await
            .map_err(quota_error)?;
        if latest.and_then(|turn| turn["id"].as_str()) != Some(&wait.recovery.turn_id)
            || latest.and_then(|turn| turn["status"].as_str()) != Some("failed")
            || metadata
                .pointer("/thread/status/type")
                .and_then(Value::as_str)
                == Some("active")
        {
            return Err(AppIpcError::new(
                "quota_recovery_cancelled",
                "Quota recovery cancelled because the conversation changed",
            ));
        }
        let current = client
            .request(
                "thread/goal/get",
                json!({"threadId": wait.recovery.thread_id}),
            )
            .await
            .map_err(quota_error)?;
        if !crate::agents::same_goal_configuration(
            wait.recovery.goal.as_ref(),
            current.get("goal").filter(|goal| !goal.is_null()),
        ) {
            return Err(AppIpcError::new(
                "quota_recovery_cancelled",
                "Quota recovery cancelled because the goal changed",
            ));
        }
        let limits = client
            .request("account/rateLimits/read", Value::Null)
            .await
            .map_err(quota_error)?;
        let (mut blocked, mut reset_at) = quota_deadline(&limits, &turn.request.model_config);
        if blocked && reset_at.is_some_and(|at| at <= now_ms()) {
            // A response sampled before reset can arrive after its deadline.
            let fresh_limits = client
                .request("account/rateLimits/read", Value::Null)
                .await
                .map_err(quota_error)?;
            (blocked, reset_at) = quota_deadline(&fresh_limits, &turn.request.model_config);
        }
        let reset_at = reset_at.filter(|at| *at > now_ms());
        log_executor_event(
            "quota recovery limit rechecked",
            &[
                ("task_id", turn.local_task_id.clone()),
                ("blocked", blocked.to_string()),
                ("reset_pending", reset_at.is_some().to_string()),
            ],
        );
        if blocked {
            return Ok(Some(reset_at));
        }
        Ok(None)
    }

    async fn end_quota_turn(&self, turn: &SpawnTurnRequest, message: &str) {
        let owns_start =
            self.local_task_link(&turn.local_task_id)
                .is_some_and(|link| {
                    link.status != "archived"
                        && link.thread_id == turn.resume_thread_id
                        && crate::runtime_work::lifecycle::native_execution_state(&link)
                            .is_some_and(|state| {
                                state.phase
                                == crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
                                && state.process_generation.is_none()
                            })
                });
        if owns_start {
            let _ =
                self.with_reservation_owner(&turn.local_task_id, turn.reservation_owner(), || {
                    self.retain_failed_runtime_task(
                        &turn.local_task_id,
                        &AppIpcError::new("quota_recovery_cancelled", message),
                    );
                });
        }
        self.fail_removed_handoff_turn(turn);
        self.finish_quota_command(turn).await;
    }

    async fn finish_cancelled_quota_check(&self, turn: &SpawnTurnRequest, execution: u64) {
        // Interrupts may own the send gate while waiting for stop acknowledgement.
        // Keep the execution visible until a command-free reservation is retired.
        if let Some(key) = recheck_key(turn) {
            if !self.is_current_local_task_execution(&turn.local_task_id, execution) {
                self.fail_removed_handoff_turn(turn);
                return;
            }
            let recheck = self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .get(&turn.local_task_id)
                .and_then(|preparation| preparation.quota_recheck.clone())
                .filter(|recheck| recheck.key == key);
            let standalone;
            let recheck = match recheck.as_deref() {
                Some(recheck) => recheck,
                None => {
                    standalone = QuotaRecheckCancellation::new(key);
                    &standalone
                }
            };
            if let Err(error) = self.cancel_reserved_quota_recheck(recheck).await {
                log_executor_event(
                    "quota recovery dispatch cleanup failed",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("code", error.code),
                    ],
                );
                self.fail_removed_handoff_turn(turn);
                return;
            }
            let still_current = {
                let mut preparing = self
                    .preparing_turns
                    .lock()
                    .expect("preparation map poisoned");
                let active = self
                    .active_local_executions
                    .lock()
                    .expect("active execution map poisoned");
                if !active
                    .get(&turn.local_task_id)
                    .is_some_and(|control| control.execution_id == execution)
                {
                    false
                } else {
                    preparing.remove(&turn.local_task_id);
                    true
                }
            };
            if !still_current {
                self.fail_removed_handoff_turn(turn);
                return;
            }
            self.finish_local_task(&turn.local_task_id, execution, None, "cancelled");
            self.fail_removed_handoff_turn(turn);
            return;
        }
        if self.finish_local_task(&turn.local_task_id, execution, None, "cancelled") {
            self.fail_removed_handoff_turn(turn);
            self.finish_quota_command(turn).await;
        } else {
            self.fail_removed_handoff_turn(turn);
        }
    }

    pub(super) async fn finish_quota_command(&self, turn: &SpawnTurnRequest) {
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        let owner = turn.reservation_owner();
        let owns_reservation = self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .reservation_owner(&turn.local_task_id)
            == owner;
        // This operation already owns the queue lock. An older dispatch must
        // not remove a newer reservation's durable quota recheck record.
        if let Some(key) = owns_reservation.then(|| recheck_key(turn)).flatten() {
            if let Err(error) = self.delete_quota_recheck(key).await {
                log_executor_event(
                    "quota recovery dispatch cleanup failed",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("code", error.code),
                    ],
                );
            }
        }
        let prepared = owns_reservation
            && self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .remove(&turn.local_task_id)
                .is_some();
        if prepared && !self.is_active_local_task(&turn.local_task_id) {
            self.store.update_task(&turn.local_task_id, |link| {
                if link.status != "archived"
                    && link.thread_id == turn.resume_thread_id
                    && crate::runtime_work::lifecycle::native_execution_state(link).is_some_and(
                        |state| {
                            state.phase
                                == crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
                                && state.process_generation.is_none()
                        },
                    )
                {
                    settle_native_execution(link, "cancelled");
                }
            });
        }
        let id = turn
            .request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str);
        let generation = id
            .and_then(|id| {
                self.command_journal
                    .lock()
                    .expect("command journal poisoned")
                    .get(&command_journal::key(&turn.local_task_id, id))
                    .filter(|command| command.turn.reservation_owner() == owner)
                    .and_then(|command| {
                        command
                            .native
                            .as_ref()
                            .map(|(generation, _, _)| *generation)
                    })
            })
            .unwrap_or(0);
        self.finish_command_execution_locked(
            &turn.local_task_id,
            generation,
            id,
            Some(command_journal::CommandState::Cancelled),
            owner,
            operation,
        )
        .await;
    }

    async fn clear_quota_recheck(&self, turn: &SpawnTurnRequest) -> Result<(), AppIpcError> {
        let Some(key) = recheck_key(turn) else {
            return Ok(());
        };
        self.remove_quota_recheck(key).await
    }

    async fn remove_quota_recheck(&self, key: String) -> Result<(), AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        self.delete_quota_recheck(key).await
    }

    pub(super) async fn cancel_reserved_quota_recheck(
        &self,
        recheck: &QuotaRecheckCancellation,
    ) -> Result<(), AppIpcError> {
        if recheck.committed.get().is_some() {
            return Ok(());
        }
        let started = std::time::Instant::now();
        let _operation = self.turn_queue_operation.lock().await;
        let acquired = std::time::Instant::now();
        // The worker and the stop RPC may race. Share a successful durable
        // cancellation, while a failed write remains retryable by either one.
        if recheck.committed.get().is_some() {
            return Ok(());
        }
        let parked_again = {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            scheduler
                .queued_turns
                .iter()
                .position(|turn| recheck_key(turn).as_ref() == Some(&recheck.key))
                .map(|position| {
                    let previous = scheduler.clone();
                    scheduler.queued_turns.remove(position);
                    (previous, scheduler.queued_turns.snapshot_with_seq())
                })
        };
        if let Some((previous, queued)) = parked_again {
            if let Err(error) = self.persist_turn_queue(queued, Some(&previous), &[]).await {
                *self.turn_scheduler.lock().expect("turn scheduler poisoned") = previous;
                return Err(error);
            }
        } else {
            self.delete_quota_recheck(recheck.key.clone()).await?;
        }
        let _ = recheck.committed.set(());
        log_executor_event(
            "quota recheck cancellation committed",
            &[
                (
                    "queue_wait_ms",
                    (acquired - started).as_millis().to_string(),
                ),
                ("persist_ms", acquired.elapsed().as_millis().to_string()),
            ],
        );
        Ok(())
    }

    async fn delete_quota_recheck(&self, key: String) -> Result<(), AppIpcError> {
        self.commit_queue_changes(turn_queue_store::Changes {
            removed: vec![key],
            ..Default::default()
        })
        .await
    }
}

fn quota_error(error: String) -> AppIpcError {
    AppIpcError::new("quota_recovery_unavailable", error)
}

#[cfg(test)]
#[path = "quota_recovery_tests.rs"]
mod tests;
