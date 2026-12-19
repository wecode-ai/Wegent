// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::{message_params, CodexRunState, CODEX_APP_SERVER_TURN_CANCELLED};

const RETRY_DELAYS: [u64; 4] = [10, 30, 120, 300];

fn overload_retry_delay(attempt: usize, configured_base: Option<&str>) -> Duration {
    let base_ms = configured_base
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| (1..=10_000).contains(value))
        .unwrap_or(10_000);
    Duration::from_millis(base_ms * (RETRY_DELAYS[attempt] / RETRY_DELAYS[0]))
}

#[derive(Default)]
pub(super) struct TurnRecovery {
    pub(super) recover_usage_limits: bool,
    retries: usize,
    pending_error: Option<Value>,
    stopped_goal: Option<(String, Value)>,
    goal_invalidated: bool,
    source: Option<super::local_notifications::LocalNotificationSource>,
    recovery_exit: Option<Value>,
}

pub(super) enum RecoveryAction {
    Forward,
    AwaitCompletion,
    Retry {
        delay: Duration,
        notification: Value,
        goal: Option<Value>,
    },
    WaitForQuota(super::CodexQuotaRecovery),
}

impl TurnRecovery {
    pub(super) fn new(
        runtime: Option<super::CodexNotificationHub>,
        observer: Option<super::CodexNotificationSender>,
    ) -> Self {
        Self {
            recover_usage_limits: false,
            retries: 0,
            pending_error: None,
            stopped_goal: None,
            goal_invalidated: false,
            source: Some(super::local_notifications::LocalNotificationSource::new(
                runtime, observer,
            )),
            recovery_exit: None,
        }
    }

    pub(super) fn observe(&mut self, message: &Value, state: &CodexRunState) -> RecoveryAction {
        let params = message_params(message);
        if state.is_subagent_message(params)
            || params
                .get("turn")
                .is_some_and(|turn| state.is_subagent_message(turn))
        {
            return RecoveryAction::Forward;
        }
        match message.get("method").and_then(Value::as_str) {
            Some("turn/started") => self.recovery_exit = None,
            Some("thread/goal/updated") => {
                self.goal_invalidated |= self.stopped_goal.is_some();
                // Only a turn-owned stop can belong to this error. User mutations
                // have no turn ID and must invalidate any pending restoration.
                self.stopped_goal = params.get("goal").and_then(|goal| {
                    matches!(
                        goal.get("status").and_then(Value::as_str),
                        Some("blocked" | "usageLimited")
                    )
                    .then(|| {
                        params
                            .get("turnId")
                            .and_then(Value::as_str)
                            .map(|turn_id| (turn_id.to_owned(), goal.clone()))
                    })
                    .flatten()
                });
            }
            Some("thread/goal/cleared") => {
                self.goal_invalidated |= self.stopped_goal.is_some();
                self.stopped_goal = None;
            }
            _ => {}
        }
        match message.get("method").and_then(Value::as_str) {
            Some("error") if self.can_recover(params) => {
                // A native error precedes turn/completed. Do not start another turn
                // until Codex has settled the failed turn and saved its tool history.
                self.pending_error = Some(message.clone());
                RecoveryAction::AwaitCompletion
            }
            Some("turn/completed") => {
                let turn = params.get("turn").unwrap_or(params);
                if self
                    .pending_error
                    .as_ref()
                    .and_then(|error| error.pointer("/params/turnId"))
                    .is_some_and(|id| !id.is_null() && turn.get("id") != Some(id))
                {
                    return RecoveryAction::Forward;
                }
                if self.goal_invalidated {
                    self.pending_error = None;
                    self.goal_invalidated = false;
                    self.stopped_goal = None;
                    return RecoveryAction::Forward;
                }
                if turn.get("status").and_then(Value::as_str) != Some("failed") {
                    self.pending_error = None;
                    self.retries = 0;
                    return RecoveryAction::Forward;
                }
                let error = self.pending_error.take().or_else(|| {
                    self.can_recover(turn).then(|| {
                        json!({"method": "error", "params": {
                            "threadId": params.get("threadId"),
                            "turnId": turn.get("id"),
                            "error": turn.get("error"),
                        }})
                    })
                });
                let Some(mut notification) = error else {
                    return RecoveryAction::Forward;
                };
                if notification
                    .pointer("/params/error/codexErrorInfo")
                    .and_then(Value::as_str)
                    == Some("usageLimitExceeded")
                {
                    return RecoveryAction::WaitForQuota(super::CodexQuotaRecovery {
                        thread_id: params["threadId"].as_str().unwrap_or_default().to_owned(),
                        turn_id: turn["id"].as_str().unwrap_or_default().to_owned(),
                        goal: self.stopped_goal.take().and_then(|(id, goal)| {
                            (turn["id"].as_str() == Some(id.as_str())).then_some(goal)
                        }),
                    });
                }
                let configured_base = std::env::var("WEWORK_E2E_OVERLOAD_RETRY_BASE_MS").ok();
                let delay = overload_retry_delay(self.retries, configured_base.as_deref());
                self.retries += 1;
                notification["params"]["willRetry"] = json!(true);
                notification["params"]["retryAt"] =
                    json!(super::current_epoch_millis().saturating_add(delay.as_millis() as i64));
                notification["params"]["retryAttempt"] = json!(self.retries);
                notification["params"]["retryMaxAttempts"] = json!(RETRY_DELAYS.len());
                self.recovery_exit = Some(
                    json!({"method": "runtime/overloadRecoverySettled", "params": {
                        "threadId": notification["params"]["threadId"],
                        "turnId": notification["params"]["turnId"],
                    }}),
                );
                notification["params"]["error"]["additionalDetails"] = json!(format!(
                    "Retrying overloaded model in {}s ({}/{}).",
                    delay.as_secs(),
                    self.retries,
                    RETRY_DELAYS.len()
                ));
                super::log_executor_event(
                    "codex overloaded turn recovery",
                    &[
                        (
                            "thread_id",
                            params
                                .get("threadId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_owned(),
                        ),
                        ("retry", self.retries.to_string()),
                        ("max_retries", RETRY_DELAYS.len().to_string()),
                        ("delay_ms", delay.as_millis().to_string()),
                    ],
                );
                RecoveryAction::Retry {
                    delay,
                    notification,
                    goal: self.stopped_goal.take().and_then(|(turn_id, goal)| {
                        (turn.get("id").and_then(Value::as_str) == Some(turn_id.as_str()))
                            .then_some(goal)
                    }),
                }
            }
            _ => RecoveryAction::Forward,
        }
    }

    fn can_recover(&self, params: &Value) -> bool {
        if params
            .get("willRetry")
            .or_else(|| params.get("will_retry"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return false;
        }
        match params
            .pointer("/error/codexErrorInfo")
            .and_then(Value::as_str)
        {
            Some("serverOverloaded") => self.retries < RETRY_DELAYS.len(),
            Some("usageLimitExceeded") => self.recover_usage_limits,
            _ => false,
        }
    }
}

impl Drop for TurnRecovery {
    fn drop(&mut self) {
        if let (Some(source), Some(message)) = (&self.source, self.recovery_exit.take()) {
            let _ = source.sender.send(message.into());
        }
    }
}

pub(crate) fn same_goal_configuration(expected: Option<&Value>, current: Option<&Value>) -> bool {
    fn configuration(goal: &Value) -> Value {
        let mut goal = goal.clone();
        if let Some(fields) = goal.as_object_mut() {
            // Accounting advances independently of user edits. Preserve every
            // other field, including budgets and the goal's creation identity.
            for field in ["tokensUsed", "timeUsedSeconds", "updatedAt"] {
                fields.remove(field);
            }
        }
        goal
    }
    expected.map(configuration) == current.map(configuration)
}

pub(super) fn goal_resume_params(
    expected: &Value,
    response: &Value,
) -> Result<Option<Value>, String> {
    // Re-read after backoff: never resurrect a deleted, paused, replaced, or
    // otherwise edited goal. Preserve its objective, budget, and accounting.
    if !same_goal_configuration(Some(expected), response.get("goal")) {
        return Ok(None);
    }
    Ok(Some(json!({
        "threadId": expected.get("threadId").ok_or("Stopped goal has no thread ID")?,
        "status": "active",
        "origin": "automatic",
    })))
}

pub(super) async fn resume_goal(
    client: &super::CodexAppServerClient,
    thread_id: &str,
    expected: &Value,
    admission: Option<&super::CodexScopedInputAdmission>,
) -> Result<(Value, bool), String> {
    // Codex has no conditional Goal update. Share the lifecycle gate with user
    // mutations so a pause or clear cannot land between this read and write.
    let gate = client.thread_lifecycle_gate(thread_id).await;
    let _guard = gate.lock().await;
    let current = client
        .request("thread/goal/get", json!({"threadId": thread_id}))
        .await?;
    match goal_resume_params(expected, &current)? {
        Some(params) => client
            .request_with_input_admission("thread/goal/set", params, admission)
            .await
            .map(|response| (response, true)),
        None => Ok((current, false)),
    }
}

pub(super) async fn sync_goal_snapshot(
    state: &mut CodexRunState,
    runtime: Option<&super::CodexNotificationHub>,
    notifications: Option<&super::CodexNotificationSender>,
    thread_id: &str,
    response: &Value,
) {
    super::sync_goal_status_from_response(state, response);
    // A changed Goal ends recovery before queued notifications can be drained.
    // Publish the authoritative snapshot so the task and composer settle together.
    let goal = response.get("goal").cloned().unwrap_or(Value::Null);
    let method = if goal.is_null() {
        "thread/goal/cleared"
    } else {
        "thread/goal/updated"
    };
    super::local_notifications::publish(
        runtime,
        notifications,
        json!({"method": method, "params": {
            "threadId": thread_id, "turnId": null, "goal": goal,
        }}),
    )
    .await;
}

#[cfg(test)]
#[path = "turn_recovery_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "quota_recovery_tests.rs"]
mod quota_tests;

pub(super) async fn verify_interrupted_turn(
    client: &super::CodexAppServerClient,
    thread_id: &str,
    previous_turn: &str,
) -> Result<Option<super::CodexAppServerTurn>, String> {
    let cursor = crate::runtime_work::codex_timeline::turn_cursor(previous_turn);
    let page = crate::runtime_work::codex_timeline::load_timeline_page(
        client,
        json!({}),
        thread_id,
        Some(&cursor),
        1,
        true,
        false,
    )
    .await
    .map_err(|err| format!("Interrupted turn history is unavailable: {err}"))?;
    recovered_interrupted_turn(thread_id, previous_turn, &page.thread)
}

fn recovered_interrupted_turn(
    thread_id: &str,
    previous_turn: &str,
    thread: &Value,
) -> Result<Option<super::CodexAppServerTurn>, String> {
    let latest = thread["turns"]
        .as_array()
        .and_then(|turns| turns.last())
        .filter(|turn| turn["id"] == previous_turn)
        .filter(|_| {
            thread["timelineLatestTurnId"]
                .as_str()
                .is_none_or(|latest| latest == previous_turn)
        })
        .ok_or("Interrupted turn is no longer the latest turn of this conversation")?;
    if latest["timelineCompleted"] == true {
        return Ok(Some(super::completed_native_codex_turn(thread_id, latest)));
    }
    let children = crate::runtime_work::unsettled_children_of_interrupted_turn(latest);
    if !children.is_empty() {
        // A fresh parent turn cannot own children left running by the interrupted
        // turn. Keep that original turn interrupted, including its child history.
        super::log_executor_event(
            "codex interrupted parent retained with unsettled children",
            &[
                ("thread_id", thread_id.to_owned()),
                ("turn_id", previous_turn.to_owned()),
                ("child_count", children.len().to_string()),
            ],
        );
        return Ok(Some(super::completed_native_codex_turn(thread_id, latest)));
    }
    // The native turn list normalizes orphaned turns to interrupted. Only a
    // persisted timeline completion distinguishes a settled interruption.
    match latest["status"].as_str() {
        Some("inProgress" | "interrupted") => Ok(None),
        _ => Err("Interrupted turn has no verifiable native outcome".to_owned()),
    }
}

pub(super) fn continuation_params(mut params: Value) -> Value {
    // Empty native input resumes the saved history without replaying the task,
    // attachments, user-message identity, or already merged additional context.
    let object = params
        .as_object_mut()
        .expect("turn/start parameters must be an object");
    object.insert("input".to_owned(), json!([]));
    object.remove("clientUserMessageId");
    object.remove("additionalContext");
    params
}

pub(super) async fn wait_for_retry(
    delay: Duration,
    cancellation: &mut Option<oneshot::Receiver<()>>,
) -> Result<(), String> {
    if let Some(cancel_rx) = cancellation.as_mut() {
        tokio::select! {
            biased;
            _ = cancel_rx => Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned()),
            _ = tokio::time::sleep(delay) => Ok(()),
        }
    } else {
        tokio::time::sleep(delay).await;
        Ok(())
    }
}
