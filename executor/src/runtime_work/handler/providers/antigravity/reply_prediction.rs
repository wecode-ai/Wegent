// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use wegent_acp_harness::{AcpError, AcpSession, ApprovalMode, Control, Event, SessionStart};

use super::{antigravity_profile_root, catalog, ANTIGRAVITY_ID};
use crate::agents::{build_prediction_prompt, parse_prediction_text};
use crate::runtime_work::handler::{
    acp_providers::app_key,
    acp_sessions::AcpSessionLease,
    acp_turns::{self, ParkedSession},
    log_executor_event, string_field, turns, AppIpcError, RuntimeTaskLink, RuntimeWorkRpcHandler,
};

const PREDICTION_TIMEOUT: Duration = Duration::from_secs(30);
const FORK_CANCEL_GRACE: Duration = Duration::from_secs(2);
const CANCEL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_PREDICTION_OUTPUT_BYTES: usize = 64 * 1024;

pub(in crate::runtime_work::handler) struct AntigravityPredictionSource {
    pub(in crate::runtime_work::handler) local_task_id: String,
    pub(in crate::runtime_work::handler) instance_id: String,
    pub(in crate::runtime_work::handler) revision: String,
    pub(in crate::runtime_work::handler) workspace_path: PathBuf,
    pub(in crate::runtime_work::handler) parent_session_id: String,
    pub(in crate::runtime_work::handler) model_id: String,
    pub(in crate::runtime_work::handler) expected_turn_id: Option<String>,
    pub(in crate::runtime_work::handler) follow_billing: bool,
}

pub(in crate::runtime_work::handler) fn extract_source(
    source: &RuntimeTaskLink,
    payload: &Value,
) -> Option<AntigravityPredictionSource> {
    if source.runtime != "acp"
        || source.status != "done"
        || source.running
        || source.interaction_status.is_some()
        || source.runtime_handle["origin"]["type"] == "personal_issue_agent_run"
        || !source.runtime_handle["personalPipeline"].is_null()
        || !source.runtime_handle[acp_turns::CLOUD_MODEL_KEY].is_null()
        || !source.runtime_handle[acp_turns::PROTECTED_SESSION_KEY].is_null()
        || crate::runtime_work::stand_in_task_permissions::task_permission_state(source).1
    {
        return None;
    }
    let instance_id = string_field(&source.runtime_handle, "providerInstanceId")?;
    if !matches!(instance_id.as_str(), ANTIGRAVITY_ID | app_key::ID) {
        return None;
    }
    let revision = string_field(&source.runtime_handle, "providerRevision")?;
    if revision == catalog::MANAGED_REVISION {
        return None;
    }
    let session = &source.runtime_handle["executorSession"];
    if session.get("pendingFork").is_some() || session.get("pendingSideBoundary").is_some() {
        return None;
    }
    let parent_session_id = string_field(session, "sessionId")
        .filter(|id| !id.is_empty() && id.trim() == id.as_str())?;
    let current_turn_id = source.runtime_handle["lastTurnId"]
        .as_str()
        .or_else(|| source.runtime_handle["executionRequest"]["subtask_id"].as_str())
        .map(str::to_owned);
    if let Some(requested_turn_id) = string_field(payload, "latestTurnId") {
        if current_turn_id.as_deref() != Some(requested_turn_id.as_str()) {
            return None;
        }
    }
    let workspace_path = PathBuf::from(&source.workspace_path);
    if source.workspace_path.trim().is_empty() || !workspace_path.is_absolute() {
        return None;
    }
    let model_id = string_field(session, "modelId")
        .or_else(|| {
            string_field(
                &source.runtime_handle["executionRequest"]["model_config"],
                "model_id",
            )
        })
        .unwrap_or_default();
    let follow_billing =
        cfg!(target_os = "macos") && turns::personal_runtime_handle_scope(&source.runtime_handle);
    Some(AntigravityPredictionSource {
        local_task_id: source.local_task_id.clone(),
        instance_id,
        revision,
        workspace_path,
        parent_session_id,
        model_id,
        expected_turn_id: current_turn_id,
        follow_billing,
    })
}

struct ForkCleanupGuard {
    gemini_home: Option<PathBuf>,
    parent_session_id: String,
    fork_session_ids: Arc<Mutex<BTreeSet<String>>>,
}

impl ForkCleanupGuard {
    fn new(gemini_home: Option<PathBuf>, parent_session_id: String) -> Self {
        Self {
            gemini_home,
            parent_session_id,
            fork_session_ids: Arc::new(Mutex::new(BTreeSet::new())),
        }
    }

    fn observer(&self) -> impl FnMut(&str) {
        let recorded = Arc::clone(&self.fork_session_ids);
        let parent = self.parent_session_id.clone();
        move |session_id: &str| {
            let trimmed = session_id.trim();
            if !trimmed.is_empty() && trimmed != parent {
                if let Ok(mut ids) = recorded.lock() {
                    ids.insert(trimmed.to_owned());
                }
            }
        }
    }

    fn record_fork(&self, fork_session_id: String) {
        let trimmed = fork_session_id.trim();
        if !trimmed.is_empty() && trimmed != self.parent_session_id {
            if let Ok(mut ids) = self.fork_session_ids.lock() {
                ids.insert(trimmed.to_owned());
            }
        }
    }

    fn take_pending(&mut self) -> Option<(PathBuf, String, Vec<String>)> {
        let gemini_home = self.gemini_home.take()?;
        let ids: Vec<String> = self
            .fork_session_ids
            .lock()
            .ok()
            .map(|mut set| std::mem::take(&mut *set).into_iter().collect())
            .unwrap_or_default();
        if ids.is_empty() {
            return None;
        }
        Some((gemini_home, self.parent_session_id.clone(), ids))
    }
}

impl Drop for ForkCleanupGuard {
    fn drop(&mut self) {
        if let Some((gemini_home, parent_session_id, fork_session_ids)) = self.take_pending() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    for fork_session_id in fork_session_ids {
                        cleanup_fork_artifacts(&gemini_home, &parent_session_id, &fork_session_id);
                    }
                });
            } else {
                for fork_session_id in fork_session_ids {
                    cleanup_fork_artifacts(&gemini_home, &parent_session_id, &fork_session_id);
                }
            }
        }
    }
}

fn is_real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

fn remove_with_retry(remove: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    const MAX_ATTEMPTS: usize = 6;
    for attempt in 0..MAX_ATTEMPTS {
        match remove() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) if attempt + 1 < MAX_ATTEMPTS => {
                std::thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
                let _ = error;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn cleanup_fork_artifacts(gemini_home: &Path, parent_session_id: &str, fork_session_id: &str) {
    if fork_session_id == parent_session_id {
        return;
    }
    let Ok(parsed) = uuid::Uuid::parse_str(fork_session_id) else {
        return;
    };
    if parsed.to_string() != fork_session_id {
        return;
    }
    let Ok(profile_root) = antigravity_profile_root().canonicalize() else {
        return;
    };
    let Ok(canonical_home) = gemini_home.canonicalize() else {
        return;
    };
    if !canonical_home.starts_with(&profile_root) {
        return;
    }
    let app_data = canonical_home.join("antigravity-acp");
    if !is_real_dir(&app_data) {
        return;
    }
    let conversations = app_data.join("conversations");
    if is_real_dir(&conversations) {
        for suffix in [".db", ".db-wal", ".db-shm"] {
            let candidate = conversations.join(format!("{fork_session_id}{suffix}"));
            if std::fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_file()) {
                if let Err(error) = remove_with_retry(|| std::fs::remove_file(&candidate)) {
                    log_executor_event(
                        "reply prediction fork cleanup failed",
                        &[
                            ("artifact", format!("conversation{suffix}")),
                            ("error_kind", format!("{:?}", error.kind())),
                        ],
                    );
                }
            }
        }
    }
    let brain_root = app_data.join("brain");
    if is_real_dir(&brain_root) {
        let brain = brain_root.join(fork_session_id);
        if is_real_dir(&brain) {
            if let Err(error) = remove_with_retry(|| std::fs::remove_dir_all(&brain)) {
                log_executor_event(
                    "reply prediction fork cleanup failed",
                    &[
                        ("artifact", "brain".to_owned()),
                        ("error_kind", format!("{:?}", error.kind())),
                    ],
                );
            }
        }
    }
}

enum PredictionTurnOutcome {
    Completed(String),
    Aborted,
    Failed(String),
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn predict_antigravity_reply(
        &self,
        source: AntigravityPredictionSource,
        style_guidance: Option<&str>,
        mut cancellation: oneshot::Receiver<()>,
    ) -> Result<Value, AppIpcError> {
        let started = Instant::now();
        let owner_lease = self
            .live_acp_sessions
            .acquire(&source.instance_id, &source.revision);
        let gate = self.task_send_gate_for_canonical_id(&source.local_task_id);
        let _task_prediction_guard = tokio::select! {
            biased;
            _ = &mut cancellation => return Ok(json!({"suggestion": null})),
            _ = owner_lease.revoked() => return Ok(json!({"suggestion": null})),
            guard = gate.prediction.lock() => guard,
        };
        let _global_permit = tokio::select! {
            biased;
            _ = &mut cancellation => return Ok(json!({"suggestion": null})),
            _ = owner_lease.revoked() => return Ok(json!({"suggestion": null})),
            permit = self.antigravity_prediction_permits.acquire() => match permit {
                Ok(permit) => permit,
                Err(_) => return Ok(json!({"suggestion": null})),
            },
        };
        if !self.prediction_source_is_current(&source) {
            return Ok(json!({"suggestion": null}));
        }
        let resolve_launch = tokio::task::spawn_blocking({
            let handler = self.clone();
            let instance = source.instance_id.clone();
            let revision = source.revision.clone();
            let workspace = source.workspace_path.clone();
            let follow_billing = source.follow_billing;
            move || {
                handler.resolve_turn_launch(&instance, &revision, workspace, false, follow_billing)
            }
        });
        let resolved = tokio::select! {
            biased;
            _ = &mut cancellation => return Ok(json!({"suggestion": null})),
            _ = owner_lease.revoked() => return Ok(json!({"suggestion": null})),
            result = resolve_launch => match result {
                Ok(Ok(resolved)) => resolved,
                Ok(Err(error)) => return Err(error),
                Err(_) => {
                    return Err(AppIpcError::new(
                        "model_transport_failed",
                        "Could not read ACP provider configuration",
                    ));
                }
            }
        };
        let mut launch = resolved.launch;
        let gemini_home = launch.env.get("GEMINI_HOME").map(PathBuf::from);
        let active_lease = resolved.active_lease;
        let billing = resolved.billing;
        let _app_proxy = if resolved.app_generation.is_some() {
            match tokio::select! {
                biased;
                _ = &mut cancellation => return Ok(json!({"suggestion": null})),
                _ = lease_revoked(&owner_lease, active_lease.as_ref()) => {
                    return Ok(json!({"suggestion": null}));
                }
                result = app_key::bind_for_prediction(&mut launch) => result,
            } {
                Ok(Some(route)) => Some(route),
                Ok(None) => return Ok(json!({"suggestion": null})),
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        if let Some(billing) = billing.as_ref().filter(|billing| billing.switched()) {
            if !self.prediction_source_is_current(&source) {
                return Ok(json!({"suggestion": null}));
            }
            tokio::select! {
                biased;
                _ = &mut cancellation => return Ok(json!({"suggestion": null})),
                _ = lease_revoked(&owner_lease, active_lease.as_ref()) => {
                    return Ok(json!({"suggestion": null}));
                }
                result = billing.share(&source.parent_session_id, false) => {
                    result.map_err(|message| AppIpcError::new("model_request_failed", message))?;
                }
            }
        }
        let deadline = tokio::time::Instant::now() + PREDICTION_TIMEOUT;
        let mut cleanup = ForkCleanupGuard::new(gemini_home, source.parent_session_id.clone());
        let outcome = self
            .run_antigravity_prediction_session(
                &source,
                &launch,
                billing.as_ref(),
                style_guidance,
                &owner_lease,
                active_lease.as_ref(),
                &mut cancellation,
                &cleanup,
                deadline,
            )
            .await;
        // Session process group has terminated and been reaped before deleting fork artifacts.
        if let Some((home, parent, forks)) = cleanup.take_pending() {
            let _ = tokio::task::spawn_blocking(move || {
                for fork in forks {
                    cleanup_fork_artifacts(&home, &parent, &fork);
                }
            })
            .await;
        }
        let cancelled = !matches!(
            cancellation.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        let result = if cancelled {
            Ok(json!({"suggestion": null}))
        } else {
            match outcome {
                PredictionTurnOutcome::Completed(content) => parse_prediction_text(&content, true)
                    .map_err(|error| AppIpcError::new("model_request_failed", error)),
                PredictionTurnOutcome::Aborted => Ok(json!({"suggestion": null})),
                PredictionTurnOutcome::Failed(message) => {
                    Err(AppIpcError::new("model_request_failed", message))
                }
            }
        };
        log_executor_event(
            "reply prediction finished",
            &[
                ("runtime", "acp".to_owned()),
                ("duration_ms", started.elapsed().as_millis().to_string()),
                (
                    "status",
                    if result.is_ok() {
                        "completed"
                    } else {
                        "failed"
                    }
                    .to_owned(),
                ),
            ],
        );
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_antigravity_prediction_session(
        &self,
        source: &AntigravityPredictionSource,
        launch: &wegent_acp_harness::Launch,
        billing: Option<&app_key::turn::Billing>,
        style_guidance: Option<&str>,
        owner_lease: &AcpSessionLease<ParkedSession>,
        active_lease: Option<&AcpSessionLease<ParkedSession>>,
        cancellation: &mut oneshot::Receiver<()>,
        cleanup: &ForkCleanupGuard,
        deadline: tokio::time::Instant,
    ) -> PredictionTurnOutcome {
        if !matches!(
            cancellation.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ) || *owner_lease.revocation().borrow()
            || active_lease.is_some_and(|lease| *lease.revocation().borrow())
            || !self.prediction_source_is_current(source)
        {
            return PredictionTurnOutcome::Aborted;
        }
        enum OpenStage {
            Opened(Box<Result<AcpSession, AcpError>>),
            Aborted,
            TimedOut,
        }
        let open_stage = {
            let open_cancelled = AtomicBool::new(false);
            let is_current = |_cwd: &str| {
                !open_cancelled.load(Ordering::Acquire) && self.prediction_source_is_current(source)
            };
            let open = AcpSession::open_with_session_observer(
                launch,
                SessionStart::Fork {
                    parent: &source.parent_session_id,
                    is_current: &is_current,
                },
                cleanup.observer(),
            );
            tokio::pin!(open);
            tokio::select! {
                biased;
                _ = &mut *cancellation => {
                    open_cancelled.store(true, Ordering::Release);
                    // Allow a brief window for an in-flight session/fork reply to report its
                    // fork session ID so its disk artifacts can be closed and deleted cleanly.
                    if let Ok(Ok(mut session)) = tokio::time::timeout(FORK_CANCEL_GRACE, &mut open).await {
                        cleanup.record_fork(session.session_id().to_owned());
                        session.close_and_wait().await;
                    }
                    OpenStage::Aborted
                }
                _ = lease_revoked(owner_lease, active_lease) => {
                    open_cancelled.store(true, Ordering::Release);
                    if let Ok(Ok(mut session)) = tokio::time::timeout(FORK_CANCEL_GRACE, &mut open).await {
                        cleanup.record_fork(session.session_id().to_owned());
                        session.close_and_wait().await;
                    }
                    OpenStage::Aborted
                }
                result = tokio::time::timeout_at(deadline, &mut open) => match result {
                    Ok(result) => OpenStage::Opened(Box::new(result)),
                    Err(_) => OpenStage::TimedOut,
                }
            }
        };
        let mut session = match open_stage {
            OpenStage::Opened(result) => match *result {
                Ok(session) => session,
                Err(AcpError::ForkSourceChanged | AcpError::ForkUnavailable) => {
                    return PredictionTurnOutcome::Aborted;
                }
                Err(error) => {
                    return PredictionTurnOutcome::Failed(crate::agents::redact_diagnostic_text(
                        &error.to_string(),
                    ));
                }
            },
            OpenStage::Aborted => {
                return PredictionTurnOutcome::Aborted;
            }
            OpenStage::TimedOut => {
                return PredictionTurnOutcome::Failed("Prediction timed out".into());
            }
        };
        cleanup.record_fork(session.session_id().to_owned());

        let configure = async {
            if !source.model_id.is_empty() && source.model_id != "acp-default" {
                session.select_model(&source.model_id).await?;
            }
            session.configure_approval_mode(ApprovalMode::Default).await
        };
        enum SetupStage<T> {
            Ready(T),
            Aborted,
            TimedOut,
        }
        let configured = tokio::select! {
            biased;
            _ = &mut *cancellation => SetupStage::Aborted,
            _ = lease_revoked(owner_lease, active_lease) => SetupStage::Aborted,
            result = tokio::time::timeout_at(deadline, configure) => match result {
                Ok(result) => SetupStage::Ready(result),
                Err(_) => SetupStage::TimedOut,
            }
        };
        match configured {
            SetupStage::Ready(Ok(())) => {}
            SetupStage::Aborted => {
                session.close_and_wait().await;
                return PredictionTurnOutcome::Aborted;
            }
            SetupStage::TimedOut => {
                session.close_and_wait().await;
                return PredictionTurnOutcome::Failed("Prediction timed out".into());
            }
            SetupStage::Ready(Err(error)) => {
                session.close_and_wait().await;
                return PredictionTurnOutcome::Failed(crate::agents::redact_diagnostic_text(
                    &error.to_string(),
                ));
            }
        }

        if let Some(billing) = billing {
            let checked = tokio::select! {
                biased;
                _ = &mut *cancellation => SetupStage::Aborted,
                _ = lease_revoked(owner_lease, active_lease) => SetupStage::Aborted,
                result = tokio::time::timeout_at(deadline, billing.check()) => match result {
                    Ok(result) => SetupStage::Ready(result),
                    Err(_) => SetupStage::TimedOut,
                }
            };
            match checked {
                SetupStage::Ready(Ok(())) => {}
                SetupStage::Aborted => {
                    session.close_and_wait().await;
                    return PredictionTurnOutcome::Aborted;
                }
                SetupStage::TimedOut => {
                    session.close_and_wait().await;
                    return PredictionTurnOutcome::Failed("Prediction timed out".into());
                }
                SetupStage::Ready(Err(message)) => {
                    session.close_and_wait().await;
                    return PredictionTurnOutcome::Failed(message.into());
                }
            }
        }
        if !matches!(
            cancellation.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ) || *owner_lease.revocation().borrow()
            || active_lease.is_some_and(|lease| *lease.revocation().borrow())
            || !self.prediction_source_is_current(source)
        {
            session.close_and_wait().await;
            return PredictionTurnOutcome::Aborted;
        }

        let (control, actions) = mpsc::channel(8);
        let mut output = String::new();
        let mut tool_attempted = false;
        let mut output_overflow = false;
        enum PromptPollResult {
            Completed(Result<wegent_acp_harness::PromptOutcome, AcpError>),
            TimedOut,
            Aborted,
        }
        let poll_result = {
            let prompt_text = build_prediction_prompt(style_guidance);
            let prompt = session.prompt(
                vec![json!({"type": "text", "text": prompt_text})],
                actions,
                |event| match event {
                    Event::Permission { request_id, .. } => {
                        let _ = control.try_send(Control::Dismiss { request_id });
                        if !tool_attempted {
                            tool_attempted = true;
                            let _ = control.try_send(Control::Cancel);
                        }
                    }
                    Event::Update(update) => match update["sessionUpdate"].as_str() {
                        Some("agent_message_chunk") => {
                            if !output_overflow && !tool_attempted {
                                if let Some(text) = update["content"]["text"].as_str() {
                                    if output.len().saturating_add(text.len())
                                        > MAX_PREDICTION_OUTPUT_BYTES
                                    {
                                        output_overflow = true;
                                        let _ = control.try_send(Control::Cancel);
                                    } else {
                                        output.push_str(text);
                                    }
                                }
                            }
                        }
                        Some("tool_call") if !tool_attempted => {
                            tool_attempted = true;
                            let _ = control.try_send(Control::Cancel);
                        }
                        _ => {}
                    },
                    Event::PromptStage(_) | Event::PermissionSettled { .. } => {}
                },
            );
            tokio::pin!(prompt);
            tokio::select! {
                biased;
                _ = &mut *cancellation => {
                    let _ = control.try_send(Control::Cancel);
                    let _ = tokio::time::timeout(CANCEL_WAIT_TIMEOUT, &mut prompt).await;
                    PromptPollResult::Aborted
                }
                _ = lease_revoked(owner_lease, active_lease) => {
                    let _ = control.try_send(Control::Cancel);
                    let _ = tokio::time::timeout(CANCEL_WAIT_TIMEOUT, &mut prompt).await;
                    PromptPollResult::Aborted
                }
                result = tokio::time::timeout_at(deadline, &mut prompt) => match result {
                    Err(_) => {
                        let _ = control.try_send(Control::Cancel);
                        let _ = tokio::time::timeout(CANCEL_WAIT_TIMEOUT, &mut prompt).await;
                        PromptPollResult::TimedOut
                    }
                    Ok(result) => PromptPollResult::Completed(result),
                }
            }
        };
        session.close_and_wait().await;
        match poll_result {
            PromptPollResult::Aborted => PredictionTurnOutcome::Aborted,
            PromptPollResult::TimedOut => {
                PredictionTurnOutcome::Failed("Prediction timed out".into())
            }
            PromptPollResult::Completed(_) if tool_attempted => PredictionTurnOutcome::Aborted,
            PromptPollResult::Completed(_) if output_overflow => {
                PredictionTurnOutcome::Failed("Prediction response is too large".into())
            }
            PromptPollResult::Completed(Ok(outcome)) if outcome.stop_reason == "cancelled" => {
                PredictionTurnOutcome::Aborted
            }
            PromptPollResult::Completed(Ok(outcome)) if outcome.stop_reason == "end_turn" => {
                PredictionTurnOutcome::Completed(output)
            }
            PromptPollResult::Completed(Ok(_)) => {
                PredictionTurnOutcome::Failed("Prediction did not complete".into())
            }
            PromptPollResult::Completed(Err(error)) => PredictionTurnOutcome::Failed(
                crate::agents::redact_diagnostic_text(&error.to_string()),
            ),
        }
    }

    fn prediction_source_is_current(&self, source: &AntigravityPredictionSource) -> bool {
        if self.is_active_local_task(&source.local_task_id) {
            return false;
        }
        self.store
            .read_loaded_task(&source.local_task_id, |task| {
                if task.runtime != "acp"
                    || task.status != "done"
                    || task.running
                    || task.interaction_status.is_some()
                    || task.runtime_handle["providerInstanceId"] != source.instance_id
                    || task.runtime_handle["providerRevision"] != source.revision
                    || task.runtime_handle["executorSession"]["sessionId"]
                        != source.parent_session_id
                {
                    return false;
                }
                if let Some(expected) = source.expected_turn_id.as_deref() {
                    let current = task.runtime_handle["lastTurnId"]
                        .as_str()
                        .or_else(|| task.runtime_handle["executionRequest"]["subtask_id"].as_str());
                    if current != Some(expected) {
                        return false;
                    }
                }
                true
            })
            .unwrap_or(false)
    }
}

async fn lease_revoked(
    owner: &AcpSessionLease<ParkedSession>,
    active: Option<&AcpSessionLease<ParkedSession>>,
) {
    tokio::select! {
        biased;
        _ = owner.revoked() => {}
        _ = async {
            if let Some(lease) = active {
                lease.revoked().await;
            }
        }, if active.is_some() => {}
    }
}

#[cfg(all(test, unix))]
#[path = "reply_prediction_tests.rs"]
mod tests;
