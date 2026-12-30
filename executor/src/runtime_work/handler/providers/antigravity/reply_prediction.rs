// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use wegent_acp_harness::{AcpError, AcpSession, ApprovalMode, Control, Event, SessionStart};

use super::{antigravity_profile_root, catalog, ANTIGRAVITY_ID};
use crate::agents::{parse_prediction_text, REPLY_PREDICTION_PROMPT};
use crate::runtime_work::handler::{
    acp_providers::app_key,
    acp_sessions::AcpSessionLease,
    acp_turns::{self, ParkedSession},
    log_executor_event, string_field, turns, AppIpcError, RuntimeTaskLink, RuntimeWorkRpcHandler,
};

const PREDICTION_TIMEOUT: Duration = Duration::from_secs(30);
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
    fork_session_id: Option<String>,
}

impl ForkCleanupGuard {
    fn new(gemini_home: Option<PathBuf>, parent_session_id: String) -> Self {
        Self {
            gemini_home,
            parent_session_id,
            fork_session_id: None,
        }
    }

    fn record_fork(&mut self, fork_session_id: String) {
        self.fork_session_id = Some(fork_session_id);
    }

    fn take_pending(&mut self) -> Option<(PathBuf, String, String)> {
        let gemini_home = self.gemini_home.take()?;
        let fork_session_id = self.fork_session_id.take()?;
        Some((gemini_home, self.parent_session_id.clone(), fork_session_id))
    }
}

impl Drop for ForkCleanupGuard {
    fn drop(&mut self) {
        if let Some((gemini_home, parent_session_id, fork_session_id)) = self.take_pending() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    cleanup_fork_artifacts(&gemini_home, &parent_session_id, &fork_session_id);
                });
            } else {
                cleanup_fork_artifacts(&gemini_home, &parent_session_id, &fork_session_id);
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
        let _app_proxy = if let Some(generation) = resolved.app_generation.as_deref() {
            match tokio::select! {
                biased;
                _ = &mut cancellation => return Ok(json!({"suggestion": null})),
                _ = lease_revoked(&owner_lease, active_lease.as_ref()) => {
                    return Ok(json!({"suggestion": null}));
                }
                result = app_key::bind(&mut launch, Some(generation)) => result,
            } {
                Ok(route) => Some(route),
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
        let mut cleanup = ForkCleanupGuard::new(gemini_home, source.parent_session_id.clone());
        let outcome = self
            .run_antigravity_prediction_session(
                &source,
                &launch,
                billing.as_ref(),
                &owner_lease,
                active_lease.as_ref(),
                &mut cancellation,
                &mut cleanup,
            )
            .await;
        // Session has been dropped (process group terminated) before deleting fork artifacts.
        if let Some((home, parent, fork)) = cleanup.take_pending() {
            let _ = tokio::task::spawn_blocking(move || {
                cleanup_fork_artifacts(&home, &parent, &fork);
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
        owner_lease: &AcpSessionLease<ParkedSession>,
        active_lease: Option<&AcpSessionLease<ParkedSession>>,
        cancellation: &mut oneshot::Receiver<()>,
        cleanup: &mut ForkCleanupGuard,
    ) -> PredictionTurnOutcome {
        let is_current = |_cwd: &str| self.prediction_source_is_current(source);
        let open = AcpSession::open(
            launch,
            SessionStart::Fork {
                parent: &source.parent_session_id,
                is_current: &is_current,
            },
        );
        let mut session = match tokio::select! {
            biased;
            _ = &mut *cancellation => return PredictionTurnOutcome::Aborted,
            _ = lease_revoked(owner_lease, active_lease) => return PredictionTurnOutcome::Aborted,
            result = open => result,
        } {
            Ok(session) => session,
            Err(AcpError::ForkSourceChanged | AcpError::ForkUnavailable) => {
                return PredictionTurnOutcome::Aborted;
            }
            Err(error) => {
                return PredictionTurnOutcome::Failed(crate::agents::redact_diagnostic_text(
                    &error.to_string(),
                ));
            }
        };
        cleanup.record_fork(session.session_id().to_owned());

        let configure = async {
            if !source.model_id.is_empty() && source.model_id != "acp-default" {
                session.select_model(&source.model_id).await?;
            }
            session.configure_approval_mode(ApprovalMode::Default).await
        };
        if let Err(error) = tokio::select! {
            biased;
            _ = &mut *cancellation => {
                session.close();
                return PredictionTurnOutcome::Aborted;
            }
            _ = lease_revoked(owner_lease, active_lease) => {
                session.close();
                return PredictionTurnOutcome::Aborted;
            }
            result = configure => result,
        } {
            session.close();
            return PredictionTurnOutcome::Failed(crate::agents::redact_diagnostic_text(
                &error.to_string(),
            ));
        }

        if let Some(billing) = billing {
            let check = tokio::select! {
                biased;
                _ = &mut *cancellation => {
                    session.close();
                    return PredictionTurnOutcome::Aborted;
                }
                _ = lease_revoked(owner_lease, active_lease) => {
                    session.close();
                    return PredictionTurnOutcome::Aborted;
                }
                result = billing.check() => result,
            };
            if let Err(message) = check {
                session.close();
                return PredictionTurnOutcome::Failed(message.into());
            }
        }
        if !self.prediction_source_is_current(source) {
            session.close();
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
            let prompt = session.prompt(
                vec![json!({"type": "text", "text": REPLY_PREDICTION_PROMPT})],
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
                result = tokio::time::timeout(PREDICTION_TIMEOUT, &mut prompt) => match result {
                    Err(_) => {
                        let _ = control.try_send(Control::Cancel);
                        let _ = tokio::time::timeout(CANCEL_WAIT_TIMEOUT, &mut prompt).await;
                        PromptPollResult::TimedOut
                    }
                    Ok(result) => PromptPollResult::Completed(result),
                }
            }
        };
        session.close();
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
mod tests {
    use super::*;
    use crate::runtime_work::handler::acp_providers::{AcpProvider, Discovery};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use wegent_execution_contracts::ipc::RuntimeWorkHandler;

    fn write_fake_agy(directory: &Path, mode: &str, fork_id: &str, log_path: &Path) -> PathBuf {
        let script_path = directory.join("fake-agy");
        let script = r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '__LOG__'
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{},"close":{},"fork":{}}}}}\n' "$id"
      ;;
    *'"method":"session/fork"'*)
      mkdir -p "$GEMINI_HOME/antigravity-acp/conversations" "$GEMINI_HOME/antigravity-acp/brain/__FORK__/scratch"
      printf 'db' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db"
      printf 'wal' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db-wal"
      printf 'shm' > "$GEMINI_HOME/antigravity-acp/conversations/__FORK__.db-shm"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"__FORK__","models":{"currentModelId":"gemini-4-neon","availableModels":[{"modelId":"gemini-4-neon","name":"Neon"}]},"modes":{"currentModeId":"accept-edits","availableModes":[{"id":"default"},{"id":"accept-edits"}]}}}\n' "$id"
      ;;
    *'"method":"session/set_model"'*|*'"method":"session/set_mode"'*|*'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      if [ '__MODE__' = 'fenced' ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"```json\n{\"suggestion\":\"继续排查\"}\n```"}}}}'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      elif [ '__MODE__' = 'tool_call' ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","name":"read_file"}}}\n'
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"__FORK__","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"{\"suggestion\":\"should-not-accept\"}"}}}}\n'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      elif [ '__MODE__' = 'permission' ]; then
        printf '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"__FORK__","toolCall":{"toolCallId":"tc-2","name":"run_command"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}\n'
        while IFS= read -r next; do
          printf '%s\n' "$next" >> '__LOG__'
          case "$next" in
            *'"method":"session/cancel"'*)
              printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$id"
              break
              ;;
          esac
        done
      elif [ '__MODE__' = 'hang' ]; then
        while IFS= read -r next; do
          printf '%s\n' "$next" >> '__LOG__'
          case "$next" in
            *'"method":"session/cancel"'*)
              printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$id"
              break
              ;;
          esac
        done
      fi
      ;;
  esac
done
"#
        .replace("__LOG__", &log_path.to_string_lossy())
        .replace("__FORK__", fork_id)
        .replace("__MODE__", mode);
        fs::write(&script_path, script).unwrap();
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();
        script_path
    }

    fn setup_antigravity_task(
        handler: &RuntimeWorkRpcHandler,
        executable: &Path,
        workspace: &Path,
        parent_session_id: &str,
    ) -> AcpProvider {
        let mut provider = AcpProvider::antigravity();
        provider.executable = executable.to_string_lossy().into_owned();
        handler
            .persist_acp_provider(&provider, &Discovery::available_for_test(), None)
            .unwrap();
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "agy-task".into(),
            workspace.to_string_lossy().into_owned(),
            "Antigravity".into(),
            "acp",
        );
        task.status = "done".into();
        task.running = false;
        task.runtime_handle = json!({
            "providerInstanceId": ANTIGRAVITY_ID,
            "providerRevision": provider.revision(),
            "lastTurnId": "turn-1",
            "executorSession": {
                "sessionId": parent_session_id,
                "modelId": "gemini-4-neon",
            },
        });
        handler.upsert_local_task(task);
        let parent_dir = antigravity_profile_root()
            .join("default")
            .join("antigravity-acp");
        fs::create_dir_all(parent_dir.join("conversations")).unwrap();
        fs::create_dir_all(parent_dir.join("brain").join(parent_session_id)).unwrap();
        fs::write(
            parent_dir
                .join("conversations")
                .join(format!("{parent_session_id}.db")),
            "parent-db",
        )
        .unwrap();
        provider
    }

    #[test]
    fn antigravity_prediction_forks_parses_fenced_json_and_cleans_up_fork_artifacts() {
        crate::test_env::run_with_executor_home(async {
            let temp = tempfile::tempdir().unwrap();
            let workspace = temp.path().join("workspace");
            fs::create_dir_all(&workspace).unwrap();
            let log = temp.path().join("calls.jsonl");
            let parent_id = "11111111-1111-4111-8111-111111111111";
            let fork_id = "22222222-2222-4222-8222-222222222222";
            let fake_agy = write_fake_agy(temp.path(), "fenced", fork_id, &log);
            let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
            setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

            let result = handler
                .handle_runtime_rpc(json!({
                    "method": "runtime.text.predict_reply",
                    "payload": {
                        "taskId": "agy-task",
                        "requestId": "reply-prediction-1",
                        "latestTurnId": "turn-1",
                    }
                }))
                .await
                .unwrap();
            assert_eq!(result, json!({"suggestion": "继续排查"}));

            let calls: Vec<Value> = fs::read_to_string(&log)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let fork = calls
                .iter()
                .find(|c| c["method"] == "session/fork")
                .unwrap();
            assert_eq!(fork["params"]["sessionId"], parent_id);
            assert_eq!(fork["params"]["mcpServers"], json!([]));
            assert!(calls.iter().any(|c| {
                c["method"] == "session/set_mode" && c["params"]["modeId"] == "default"
            }));

            let app_data = antigravity_profile_root()
                .join("default")
                .join("antigravity-acp");
            for suffix in [".db", ".db-wal", ".db-shm"] {
                assert!(
                    !app_data
                        .join("conversations")
                        .join(format!("{fork_id}{suffix}"))
                        .exists(),
                    "fork artifact {suffix} must be removed"
                );
            }
            assert!(!app_data.join("brain").join(fork_id).exists());
            assert!(app_data
                .join("conversations")
                .join(format!("{parent_id}.db"))
                .exists());
            assert!(app_data.join("brain").join(parent_id).exists());
            assert!(handler.active_text_generations.lock().unwrap().is_empty());
            assert!(handler.active_task_predictions.lock().unwrap().is_empty());
        });
    }

    #[test]
    fn antigravity_prediction_aborts_fail_closed_on_tool_call_or_permission() {
        for mode in ["tool_call", "permission"] {
            crate::test_env::run_with_executor_home(async move {
                let temp = tempfile::tempdir().unwrap();
                let workspace = temp.path().join("workspace");
                fs::create_dir_all(&workspace).unwrap();
                let log = temp.path().join("calls.jsonl");
                let parent_id = "11111111-1111-4111-8111-111111111111";
                let fork_id = "33333333-3333-4333-8333-333333333333";
                let fake_agy = write_fake_agy(temp.path(), mode, fork_id, &log);
                let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
                setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

                let result = handler
                    .handle_runtime_rpc(json!({
                        "method": "runtime.text.predict_reply",
                        "payload": {
                            "taskId": "agy-task",
                            "requestId": format!("reply-prediction-{mode}"),
                            "latestTurnId": "turn-1",
                        }
                    }))
                    .await
                    .unwrap();
                assert_eq!(result, json!({"suggestion": null}), "mode={mode}");

                let app_data = antigravity_profile_root()
                    .join("default")
                    .join("antigravity-acp");
                assert!(!app_data
                    .join("conversations")
                    .join(format!("{fork_id}.db"))
                    .exists());
                assert!(app_data
                    .join("conversations")
                    .join(format!("{parent_id}.db"))
                    .exists());
            });
        }
    }

    #[test]
    fn antigravity_prediction_cancels_when_parent_starts_new_turn_and_skips_ineligible_tasks() {
        crate::test_env::run_with_executor_home(async {
            let temp = tempfile::tempdir().unwrap();
            let workspace = temp.path().join("workspace");
            fs::create_dir_all(&workspace).unwrap();
            let log = temp.path().join("calls.jsonl");
            let parent_id = "11111111-1111-4111-8111-111111111111";
            let fork_id = "44444444-4444-4444-8444-444444444444";
            let fake_agy = write_fake_agy(temp.path(), "hang", fork_id, &log);
            let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
            setup_antigravity_task(&handler, &fake_agy, &workspace, parent_id);

            // Ineligible: managed catalog revision, opencode, failed status, mismatched turn.
            for (task_id, instance, revision, status, turn_id) in [
                (
                    "managed-task",
                    ANTIGRAVITY_ID,
                    catalog::MANAGED_REVISION,
                    "done",
                    "turn-1",
                ),
                ("opencode-task", "acp-opencode", "rev", "done", "turn-1"),
                ("failed-task", ANTIGRAVITY_ID, "rev", "failed", "turn-1"),
                ("stale-turn-task", ANTIGRAVITY_ID, "rev", "done", "turn-0"),
            ] {
                let mut task = RuntimeTaskLink::new_pending_with_runtime(
                    task_id.into(),
                    workspace.to_string_lossy().into_owned(),
                    "Skip".into(),
                    "acp",
                );
                task.status = status.into();
                task.running = false;
                task.runtime_handle = json!({
                    "providerInstanceId": instance,
                    "providerRevision": revision,
                    "lastTurnId": turn_id,
                    "executorSession": {"sessionId": parent_id},
                });
                handler.upsert_local_task(task);
                let res = handler
                    .handle_runtime_rpc(json!({
                        "method": "runtime.text.predict_reply",
                        "payload": {
                            "taskId": task_id,
                            "requestId": format!("req-{task_id}"),
                            "latestTurnId": "turn-1",
                        }
                    }))
                    .await
                    .unwrap();
                assert_eq!(res, json!({"suggestion": null}), "{task_id}");
            }

            // In-flight prediction is cancelled immediately when a new turn starts on the parent.
            let prediction = tokio::spawn({
                let handler = handler.clone();
                async move {
                    handler
                        .handle_runtime_rpc(json!({
                            "method": "runtime.text.predict_reply",
                            "payload": {
                                "taskId": "agy-task",
                                "requestId": "req-inflight",
                                "latestTurnId": "turn-1",
                            }
                        }))
                        .await
                }
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if log.exists()
                        && fs::read_to_string(&log)
                            .unwrap_or_default()
                            .contains("\"method\":\"session/prompt\"")
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("prediction did not reach session/prompt");

            let (cancel, _cancelled) = oneshot::channel();
            let (_stop, stopped) = oneshot::channel();
            let exec_id = handler.start_local_task_execution("agy-task".into(), cancel, stopped);
            let cancelled_result = tokio::time::timeout(Duration::from_secs(5), prediction)
                .await
                .expect("prediction did not cancel after parent turn started")
                .unwrap()
                .unwrap();
            assert_eq!(cancelled_result, json!({"suggestion": null}));
            assert!(handler.finish_local_task_execution("agy-task", exec_id));
            let app_data = antigravity_profile_root()
                .join("default")
                .join("antigravity-acp");
            assert!(!app_data
                .join("conversations")
                .join(format!("{fork_id}.db"))
                .exists());
            assert!(handler.active_text_generations.lock().unwrap().is_empty());
            assert!(handler.active_task_predictions.lock().unwrap().is_empty());
        });
    }
}
