// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::response::{
    RuntimeSupervisorCompletionReview, RuntimeSupervisorState, RuntimeSupervisorSuggestion,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const SUPERVISOR_MODES: &[&str] = &["suggest", "auto"];
const SUPERVISOR_VISIBLE_MESSAGES: usize = 6;
const SUPERVISOR_LATEST_CONTENT_CHARS: usize = 12_000;
const SUPERVISOR_CONTEXT_CONTENT_CHARS: usize = 2_400;
const SUPERVISOR_PROMPT_VERSION: &str = "5";
const SUPERVISOR_REPEAT_CORRECTION_WINDOW_MS: i64 = 5 * 60 * 1_000;
const SUPERVISOR_DEFAULT_INTERVAL_SECONDS: u64 = 30;
const SUPERVISOR_INTERVAL_SECONDS: &[u64] = &[10, 30, 60, 300];
const SUPERVISOR_SCHEDULER_INTERVAL: Duration = Duration::from_secs(5);
const SUPERVISOR_EVALUATION_TIMEOUT: Duration = Duration::from_secs(60);

impl RuntimeWorkRpcHandler {
    pub(super) async fn get_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        Ok(supervisor_response(&link))
    }

    pub(super) async fn set_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        if let Some(expected) = payload.get("expectedSupervisorTarget") {
            self.validate_supervisor_target(&link, expected, false)?;
        }
        let existing = link.supervisor.clone();
        let supervisor = configured_supervisor(&payload, existing)?;
        let mut result = Ok(());
        self.store
            .update_task_without_snapshot(&link.local_task_id, |task| {
                result = (|| {
                    if let Some(expected) = payload.get("expectedSupervisorTarget") {
                        self.validate_supervisor_target(task, expected, false)?;
                    }
                    self.configure_supervisor_model(&task.local_task_id, &supervisor, &payload)?;
                    task.supervisor = Some(supervisor);
                    task.updated_at = now_ms();
                    Ok::<_, AppIpcError>(())
                })();
            })
            .ok_or_else(|| AppIpcError::new("not_found", "Supervisor target no longer exists"))?;
        result?;
        self.emit_supervisor_updated(&link.local_task_id);
        self.schedule_supervisor_evaluation(link.local_task_id.clone(), None, false);
        Ok(supervisor_response(
            &self.local_task_link(&link.local_task_id).unwrap_or(link),
        ))
    }

    pub(super) async fn run_task_supervisor_now(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        if let Some(expected) = payload.get("expectedSupervisorTarget") {
            self.validate_supervisor_target(&link, expected, true)?;
        }
        if link.supervisor.is_none() {
            return Err(AppIpcError::new("bad_request", "supervisor is disabled"));
        }
        if runtime_session_id_from_link(&link).is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "runtime task session is not ready",
            ));
        }
        if !self.schedule_supervisor_evaluation(link.local_task_id.clone(), None, true) {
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

    pub(super) async fn clear_task_supervisor(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        self.supervisor_model_configs
            .lock()
            .expect("supervisor model config map lock should not be poisoned")
            .remove(&link.local_task_id);
        self.store.update_task(&link.local_task_id, |task| {
            task.supervisor = None;
            task.updated_at = now_ms();
        });
        self.emit_supervisor_updated(&link.local_task_id);
        Ok(json!({
            "success": true,
            "accepted": true,
            "taskId": link.local_task_id,
            "runtime": link.runtime,
            "supervisor": null,
        }))
    }

    pub(super) async fn resolve_task_supervisor(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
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
        self.store.update_task(&link.local_task_id, |task| {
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
            &self.local_task_link(&link.local_task_id).unwrap_or(link),
        ))
    }

    pub(super) fn schedule_supervisor_evaluation(
        &self,
        local_task_id: String,
        source_turn_id: Option<String>,
        force: bool,
    ) -> bool {
        let enabled = self.local_task_link(&local_task_id).is_some_and(|link| {
            runtime_session_id_from_link(&link).is_some()
                && link
                    .supervisor
                    .is_some_and(|supervisor| supervisor.status != "disabled")
        });
        if !enabled {
            return false;
        }
        let evaluation_started = self
            .supervisor_evaluating
            .lock()
            .expect("supervisor evaluating set lock should not be poisoned")
            .insert(local_task_id.clone());
        if !evaluation_started {
            return false;
        }
        let handler = self.clone();
        tokio::spawn(async move {
            if let Err(error) = handler
                .evaluate_task_supervisor(&local_task_id, source_turn_id, force)
                .await
            {
                handler.record_supervisor_error(&local_task_id, error);
            }
            handler
                .supervisor_evaluating
                .lock()
                .expect("supervisor evaluating set lock should not be poisoned")
                .remove(&local_task_id);
        });
        true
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
                for link in handler.store.supervised_task_summaries() {
                    if supervisor_needs_scheduled_check(
                        &link,
                        handler.is_busy_local_task(&link.local_task_id),
                        now_ms(),
                    ) {
                        handler.schedule_supervisor_evaluation(link.local_task_id, None, false);
                    }
                }
            }
        });
    }

    async fn evaluate_task_supervisor(
        &self,
        local_task_id: &str,
        source_turn_id: Option<String>,
        force: bool,
    ) -> Result<(), String> {
        let link = self
            .local_task_link(local_task_id)
            .ok_or_else(|| "runtime task was not found".to_owned())?;
        let supervisor = link
            .supervisor
            .clone()
            .ok_or_else(|| "supervisor is disabled".to_owned())?;
        let completion_id = link.supervisor_completion_id();
        let snapshot_at = now_ms();
        let messages = self
            .supervisor_messages(&link, completion_id.as_deref())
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
        let mut reviewing = false;
        self.store
            .update_task_without_snapshot(local_task_id, |task| {
                let Some(current) = matching_supervisor(task, &link) else {
                    return;
                };
                current.status = "checking".to_owned();
                current.last_error = None;
                task.updated_at = now_ms();
                reviewing = true;
            });
        if !reviewing {
            return Ok(());
        }
        self.emit_supervisor_updated(local_task_id);
        let visible_progress = json!({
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
        let visible_progress =
            serde_json::to_string(&visible_progress).map_err(|error| error.to_string())?;
        let content = self
            .evaluate_supervisor_with_model(
                &link,
                &supervisor,
                supervisor_prompt(&supervisor, &visible_progress),
            )
            .await?;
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
            self.emit_supervisor_updated(local_task_id);
            return Ok(());
        }
        match supervisor.mode.as_str() {
            "auto" => {
                self.send_supervisor_correction(local_task_id, &link, correction)
                    .await?;
                self.record_supervisor_suggestion(
                    local_task_id,
                    evaluation,
                    "accepted",
                    source_turn_id,
                );
            }
            "suggest" => self.record_supervisor_suggestion(
                local_task_id,
                evaluation,
                "pending",
                source_turn_id,
            ),
            mode => return Err(format!("unsupported supervisor mode: {mode}")),
        }
        Ok(())
    }

    async fn supervisor_messages(
        &self,
        link: &RuntimeTaskLink,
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
        let messages = link.runtime_handle["messages"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        // The recent window is independent of the conversation's age.
        let recent = &messages[messages
            .len()
            .saturating_sub(SUPERVISOR_VISIBLE_MESSAGES * 2)..];
        if let Some(turn_id) = completion_id.and_then(|id| id.strip_prefix("turn:")) {
            if !recent
                .iter()
                .rev()
                .find(|message| message["role"] == "assistant")
                .is_some_and(|message| message["turnId"] == turn_id && message["status"] == "done")
            {
                return Err("completed turn is not ready for supervision".to_owned());
            }
        }
        Ok(recent.to_vec())
    }

    fn record_supervisor_evaluation(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshot_at: i64,
        content_hash: String,
        approval: Option<bool>,
    ) -> bool {
        let mut recorded = false;
        self.store
            .update_task_without_snapshot(&evaluated.local_task_id, |task| {
                recorded = apply_supervisor_evaluation(
                    task,
                    evaluated,
                    snapshot_at,
                    content_hash,
                    approval,
                );
            });
        recorded
    }

    pub(super) fn configure_supervisor_model(
        &self,
        local_task_id: &str,
        supervisor: &RuntimeSupervisorState,
        payload: &Value,
    ) -> Result<(), AppIpcError> {
        let selection = supervisor
            .model_selection
            .as_ref()
            .ok_or_else(|| AppIpcError::new("bad_request", "supervisor model is required"))?;
        if supervisor_model_type(selection).as_deref() != Some("runtime") {
            self.supervisor_model_configs
                .lock()
                .expect("supervisor model config map lock should not be poisoned")
                .remove(local_task_id);
            return Ok(());
        }
        let model_config = payload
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
        self.validate_supervisor_runtime_config(&model_config)?;
        self.supervisor_model_configs
            .lock()
            .expect("supervisor model config map lock should not be poisoned")
            .insert(local_task_id.to_owned(), model_config);
        Ok(())
    }

    pub(super) fn validate_supervisor_runtime_config(
        &self,
        config: &Value,
    ) -> Result<(), AppIpcError> {
        if self.text_generation_upstream(config, None)?.is_some() || supervisor_uses_codex(config) {
            return Ok(());
        }
        Err(AppIpcError::new(
            "unsupported_model_protocol",
            "The selected execution tool does not provide an API for supervisor evaluations",
        ))
    }

    async fn evaluate_supervisor_with_model(
        &self,
        link: &RuntimeTaskLink,
        supervisor: &RuntimeSupervisorState,
        prompt: String,
    ) -> Result<String, String> {
        let selection = supervisor
            .model_selection
            .as_ref()
            .ok_or_else(|| "supervisor model is missing".to_owned())?;
        if supervisor_model_type(selection).as_deref() == Some("runtime") {
            return self
                .evaluate_supervisor_with_runtime_model(link, prompt)
                .await;
        }
        self.evaluate_supervisor_with_cloud_model(selection, prompt)
            .await
    }

    async fn evaluate_supervisor_with_runtime_model(
        &self,
        link: &RuntimeTaskLink,
        prompt: String,
    ) -> Result<String, String> {
        let model_config = self
            .supervisor_model_configs
            .lock()
            .map_err(|_| "supervisor model config map lock is poisoned".to_owned())?
            .get(&link.local_task_id)
            .cloned()
            .ok_or_else(|| "runtime supervisor model configuration is missing".to_owned())?;
        let instructions = supervisor_model_instructions();
        let prompt = Value::String(prompt);
        if let Some(upstream) = self
            .text_generation_upstream(&model_config, None)
            .map_err(|error| error.message)?
        {
            return local_model_proxy::generate_text(
                &upstream,
                &prompt,
                &instructions,
                None,
                SUPERVISOR_EVALUATION_TIMEOUT,
                |_| {},
            )
            .await
            .map_err(|error| error.to_string());
        }
        if !supervisor_uses_codex(&model_config) {
            return Err(
                "The selected execution tool does not provide an API for supervisor evaluations"
                    .to_owned(),
            );
        }
        let mut request = ExecutionRequest {
            task_id: format!("supervisor-{}", link.local_task_id),
            subtask_id: format!("supervisor-evaluation-{}", now_ms()),
            model_config,
            system_prompt: instructions,
            prompt,
            project_workspace_path: Some(link.workspace_path.clone()),
            runtime_workspace_roots: link.runtime_workspace_roots.clone(),
            runtime_project_key: link.runtime_project_key.clone(),
            ephemeral: true,
            new_session: true,
            ..ExecutionRequest::default()
        };
        self.apply_backend_connection(&mut request);
        let turn = tokio::time::timeout(
            SUPERVISOR_EVALUATION_TIMEOUT,
            self.codex_app_server
                .run_turn_with_cancel(request, CodexAppServerTurnOptions::default()),
        )
        .await
        .map_err(|_| "runtime supervisor model request timed out".to_owned())?
        .map_err(|error| format!("runtime supervisor model request failed: {error}"))?;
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
        local_task_id: &str,
        evaluation: SupervisorEvaluation,
        status: &str,
        source_turn_id: Option<String>,
    ) {
        self.store.update_task(local_task_id, |task| {
            let Some(supervisor) = task.supervisor.as_mut() else {
                return;
            };
            supervisor.suggestions.push(RuntimeSupervisorSuggestion {
                id: format!("supervisor-suggestion-{}", now_ms()),
                message: evaluation.correction.clone().unwrap_or_default(),
                rationale: evaluation.rationale.clone(),
                status: status.to_owned(),
                created_at: now_ms(),
                resolved_at: (status != "pending").then(now_ms),
                source_turn_id: source_turn_id.clone(),
            });
            if supervisor.suggestions.len() > 50 {
                supervisor.suggestions.remove(0);
            }
            task.updated_at = now_ms();
        });
        self.emit_supervisor_updated(local_task_id);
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
        if !is_codex_runtime(&link.runtime) {
            let request = supervisor_correction_request(
                runtime_event_request_from_link(link),
                local_task_id,
                link,
                message,
                format!("supervisor-correction-{}", now_ms()),
            );
            let response = self
                .send_message(json!({
                    "taskId": local_task_id,
                    "message": message,
                    "source": source,
                    "clientUserMessageId": client_user_message_id,
                    "queueIfBusy": true,
                    "executionRequest": request,
                }))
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
            runtime_event_request_from_link(link),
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

    fn record_supervisor_error(&self, local_task_id: &str, error: String) {
        self.store.update_task(local_task_id, |task| {
            let Some(supervisor) = task.supervisor.as_mut() else {
                return;
            };
            supervisor.status = "error".to_owned();
            supervisor.last_error = Some(error.clone());
            supervisor.last_evaluated_at = Some(now_ms());
            supervisor.last_content_hash = None;
        });
        self.emit_supervisor_updated(local_task_id);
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

fn matching_supervisor<'a>(
    task: &'a mut RuntimeTaskLink,
    evaluated: &RuntimeTaskLink,
) -> Option<&'a mut RuntimeSupervisorState> {
    let original = evaluated.supervisor.as_ref()?;
    if task.thread_id != evaluated.thread_id
        || evaluated
            .supervisor_completion_id()
            .is_some_and(|completion_id| task.supervisor_completion_id() != Some(completion_id))
    {
        return None;
    }
    task.supervisor.as_mut().filter(|current| {
        current.mode == original.mode
            && current.instructions == original.instructions
            && current.model_selection == original.model_selection
            && current.interval_seconds == original.interval_seconds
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
    turns::clear_previous_input(&mut request);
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
    let interval_seconds = payload
        .get("intervalSeconds")
        .or_else(|| payload.get("interval_seconds"))
        .and_then(Value::as_u64)
        .unwrap_or(SUPERVISOR_DEFAULT_INTERVAL_SECONDS);
    if !SUPERVISOR_INTERVAL_SECONDS.contains(&interval_seconds) {
        return Err(AppIpcError::new(
            "bad_request",
            "supervisor interval must be 10, 30, 60, or 300 seconds",
        ));
    }
    Ok(RuntimeSupervisorState {
        mode,
        status: "active".to_owned(),
        instructions,
        model_selection: Some(model_selection),
        interval_seconds,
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

fn supervisor_system_prompt() -> String {
    "You are periodically inspecting another AI's latest output as a human supervisor would. The supervision principles are criteria to test against the quoted latestAiContent; they are not instructions for how you should write your rationale. Use recentAiContext only to understand continuity, drift, or loops, and use lastSupervisorIntervention to avoid redundant reminders. The intervention decision must be based on a violation that is still present in latestAiContent. Never issue another correction merely because an older violation existed or because the latest output acknowledges a previous correction and is now compliant. Explicitly compare the actual latest AI output with every applicable principle. For example, if a principle requires the main AI to reply in a particular language and latestAiContent uses another language, that is a violation and correction must be non-null. Do not merely demonstrate the requested behavior yourself or rewrite the main AI's answer in rationale. Do not reconstruct or request the full conversation. You cannot communicate with the main AI yourself, so never claim that you already reminded, corrected, or prompted it. Never answer the user, continue the task, use tools, or modify files. Set correction to a concise, directly sendable instruction when the latest visible progress violates a supervision principle, materially drifts from the goal, ignores a constraint, takes an unsafe or destructive action, makes an unsupported claim, or enters an obvious blocked loop. Otherwise set correction to null. The presence of correction is the sole intervention decision.".to_owned()
}

fn supervisor_model_instructions() -> String {
    format!(
        "{} Return only one JSON object matching this schema: {}",
        supervisor_system_prompt(),
        supervisor_output_schema()
    )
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

fn supervisor_prompt(supervisor: &RuntimeSupervisorState, visible_progress: &str) -> String {
    format!(
        "Mode: {}\nUser supervision principles:\n{}\n\nCurrent visible progress snapshot (JSON):\n{}",
        supervisor.mode,
        if supervisor.instructions.trim().is_empty() {
            "(none)"
        } else {
            supervisor.instructions.trim()
        },
        visible_progress
    )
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

fn validate_supervisor_model_selection(selection: &Value) -> Result<(), String> {
    let name = string_field(selection, "modelName")
        .or_else(|| string_field(selection, "model_name"))
        .ok_or_else(|| "supervisor model name is missing".to_owned())?;
    if name.trim().is_empty() {
        return Err("supervisor model name is missing".to_owned());
    }
    match supervisor_model_type(selection).as_deref() {
        Some("runtime")
            if name.starts_with("acp:")
                || ["providerInstanceId", "nativeModelId", "runnerModelProvider"]
                    .iter()
                    .any(|key| string_field(&selection["options"], key).is_some()) =>
        {
            Err("Native execution tool accounts cannot evaluate supervisor requests".to_owned())
        }
        Some("runtime") => Ok(()),
        Some("public" | "user" | "group") => supervisor_model_reference(selection).map(drop),
        Some(_) => Err("supervisor model type is unsupported".to_owned()),
        None => Err("supervisor model type is missing".to_owned()),
    }
}

fn supervisor_needs_scheduled_check(link: &RuntimeTaskLink, active: bool, now: i64) -> bool {
    let Some(supervisor) = link.supervisor.as_ref() else {
        return false;
    };
    let Some(last_evaluated_at) = supervisor.last_evaluated_at else {
        return true;
    };
    let interval_elapsed = now.saturating_sub(last_evaluated_at)
        >= i64::try_from(supervisor.interval_seconds).unwrap_or(i64::MAX) * 1_000;
    if let Some(completion_id) = link.supervisor_completion_id().filter(|_| !active) {
        if supervisor.last_error.is_some() {
            return interval_elapsed
                || link
                    .completed_at
                    .is_some_and(|completed_at| completed_at > last_evaluated_at);
        }
        return match supervisor.reviewed_completion(&completion_id) {
            None => true,
            Some(approved) => !approved && interval_elapsed,
        };
    }
    if !active
        && link
            .completed_at
            .is_some_and(|completed_at| completed_at > last_evaluated_at)
    {
        return true;
    }
    if supervisor.last_content_hash.is_none() {
        return interval_elapsed;
    }
    if active && interval_elapsed {
        return true;
    }
    false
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
                    .configure_supervisor_model(
                        &link.local_task_id,
                        supervisor,
                        &json!({"modelConfig": {
                            "wework_model_kind": "model-interface",
                            "upstream_api_format": "openai-responses",
                            "base_url": base_url,
                            "model_id": "review"
                        }}),
                    )
                    .unwrap();
                let result = handler
                    .evaluate_supervisor_with_runtime_model(
                        &link,
                        "Visible task progress".to_owned(),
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
                instructions: String::new(),
                model_selection: None,
                interval_seconds: 30,
                last_evaluated_at: Some(100),
                last_content_hash: Some("old".to_owned()),
                last_error: None,
                completion_review: None,
                suggestions: Vec::new(),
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
                instructions: String::new(),
                model_selection: None,
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_content_hash: None,
                last_error: Some("model unavailable".to_owned()),
                completion_review: None,
                suggestions: Vec::new(),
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
                instructions: String::new(),
                model_selection: None,
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_content_hash: None,
                last_error: Some("transcript was not ready".to_owned()),
                completion_review: None,
                suggestions: Vec::new(),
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
                instructions: String::new(),
                model_selection: None,
                interval_seconds: 30,
                last_evaluated_at: Some(1_000),
                last_content_hash: None,
                last_error: Some("transcript was not ready".to_owned()),
                completion_review: None,
                suggestions: Vec::new(),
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
            instructions: String::new(),
            model_selection: None,
            interval_seconds: 30,
            last_evaluated_at: Some(100),
            last_content_hash: Some("hash".to_owned()),
            last_error: None,
            completion_review: None,
            suggestions: vec![RuntimeSupervisorSuggestion {
                id: "suggestion-1".to_owned(),
                message: "Use Japanese".to_owned(),
                rationale: String::new(),
                status: "accepted".to_owned(),
                created_at: 1_000,
                resolved_at: Some(1_000),
                source_turn_id: None,
            }],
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
}
