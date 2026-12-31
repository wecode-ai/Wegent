// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    future::{ready, Ready},
    sync::{Arc, Mutex},
};

use serde_json::{json, Value};
use wegent_execution_contracts::ClaudeJournalObservation;

use crate::{
    agents::request_backend_url,
    config::device::ConnectionConfig,
    emitter::{EventEnvelope, ResponsesEventBuilder},
    runner::{EventSink, ExecutionOutcome},
};

use super::control::connection_events::goal_identity;
use super::*;
#[cfg(test)]
use crate::agents::claude_model_proxy::apply_claude_proxy_environment;
use crate::agents::claude_model_proxy::prepare_claude_model_proxy;
pub(super) use protected_launch::{
    supports_protected_delegation, supports_protected_turn, PROTECTED_CLAUDE_SESSION,
};

#[path = "claude_turns/approvals.rs"]
mod approvals;
#[path = "claude_turns/edit.rs"]
mod edit;
pub(super) use edit::ClaudeEditIntent;
#[path = "claude_turns/hosted_commands.rs"]
mod hosted_commands;
#[path = "claude_turns/protected_launch.rs"]
mod protected_launch;
#[path = "claude_turns/protected_state.rs"]
mod protected_state;
pub(super) use approvals::PendingApproval;

pub(super) const CLOUD_MODEL_TYPES: [&str; 3] = ["public", "user", "group"];
const CLOUD_MODEL_NAMESPACE_OPTION: &str = "weworkCloudModelNamespace";
const CLOUD_MODEL_RESOURCE_USER_ID_OPTION: &str = "weworkCloudModelResourceUserId";
const CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION: &str = "weworkCloudModelUpstreamApiFormat";

#[derive(Debug, Clone, PartialEq, Eq)]
struct BackendSessionCredentials {
    backend_url: String,
    session_token: String,
}

impl TryFrom<&ConnectionConfig> for BackendSessionCredentials {
    type Error = String;

    fn try_from(connection: &ConnectionConfig) -> Result<Self, Self::Error> {
        let backend_url = connection.backend_url.trim();
        if backend_url.is_empty() {
            return Err("Claude Code cloud model backend URL is required".to_owned());
        }
        let session_token = connection.auth_token.trim();
        if session_token.is_empty() {
            return Err("Claude Code cloud model backend token is required".to_owned());
        }
        Ok(Self {
            backend_url: backend_url.to_owned(),
            session_token: session_token.to_owned(),
        })
    }
}

#[derive(Clone)]
pub(super) struct ShellRuntimeEventSink {
    runtime: &'static str,
    handler: RuntimeWorkRpcHandler,
    local_task_id: String,
    execution_id: u64,
    request: ExecutionRequest,
    transcript: Arc<Mutex<TurnTranscript>>,
    requires_task_link: bool,
    permission_revision: Option<uuid::Uuid>,
}

pub(super) struct ClaudeTurnSession {
    session: Value,
    protected: bool,
}

#[derive(Default)]
pub(super) struct TurnTranscript {
    blocks: super::response_blocks::ResponseBlocks,
    native_session: Option<String>,
    acp_handoff_session: Option<(Value, String)>,
    native_journal: Option<ClaudeJournalObservation>,
    native_launch: Option<String>,
    launched_goal: Option<ClaudeGoalClaim>,
    approval_expired: bool,
    interrupted_reply: Option<String>,
    closed: bool,
}

impl TurnTranscript {
    pub(super) fn record(&mut self, event: &EventEnvelope) {
        self.blocks.record(event);
    }

    pub(super) fn blocks(&self) -> Vec<Value> {
        self.blocks.blocks()
    }
}

impl ShellRuntimeEventSink {
    pub(super) fn new(
        handler: RuntimeWorkRpcHandler,
        runtime: &'static str,
        local_task_id: String,
        execution_id: u64,
        request: ExecutionRequest,
    ) -> Self {
        // Pin the Goal at native launch, including turns queued by older executors.
        let mut transcript = TurnTranscript::default();
        if runtime == "claude_code" && is_claude_goal_invocation(&request) {
            transcript.launched_goal = handler.claude_goal_for_turn(&local_task_id, &request);
        }
        Self {
            handler,
            runtime,
            local_task_id,
            execution_id,
            request,
            transcript: Arc::new(Mutex::new(transcript)),
            requires_task_link: false,
            permission_revision: Some(uuid::Uuid::nil()),
        }
    }

    pub(super) fn stage_acp_handoff_session(&self, session: Value, lineage: String) {
        self.transcript
            .lock()
            .expect("shell transcript lock")
            .acp_handoff_session = Some((session, lineage));
    }

    pub(super) fn retain_interrupted_reply(&self, content: String) {
        if !content.is_empty() {
            self.transcript.lock().unwrap().interrupted_reply = Some(content);
        }
    }

    pub(super) fn permission_revision(&self) -> Option<uuid::Uuid> {
        self.permission_revision
    }

    pub(super) fn with_task_permission_revision(mut self, revision: uuid::Uuid) -> Self {
        self.requires_task_link = true;
        self.permission_revision = Some(revision);
        self
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn snapshot_blocks(&self) -> Vec<Value> {
        self.transcript.lock().unwrap().blocks()
    }

    pub(in crate::runtime_work::handler) fn send_terminal_block_event(&self, event: EventEnvelope) {
        let active = self
            .handler
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        if !active
            .get(&self.local_task_id)
            .is_some_and(|control| control.execution_id == self.execution_id)
        {
            return;
        }
        drop(active);
        if let Ok(mut transcript) = self.transcript.lock() {
            if transcript.closed {
                return;
            }
            transcript.record(&event);
        }
        self.emit(event.event_type.as_str(), event.data);
    }

    /// Settle any subagent blocks or nested child tool blocks still left in a
    /// non-terminal state (for example after `stop_requested` drops late stream
    /// updates, a turn future is dropped on lease revocation, or an observer
    /// shutdown times out).
    pub(in crate::runtime_work::handler) fn settle_unsettled_subagent_blocks(
        &self,
        outcome: &ExecutionOutcome,
    ) {
        let active = self
            .handler
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        if !active
            .get(&self.local_task_id)
            .is_some_and(|control| control.execution_id == self.execution_id)
        {
            return;
        }
        drop(active);
        let (subagent_status, agent_status, child_tool_status) = match outcome {
            ExecutionOutcome::Completed { .. } => ("done", "done", "done"),
            ExecutionOutcome::Cancelled { .. } => ("error", "interrupted", "error"),
            _ => ("error", "done", "error"),
        };
        let mut updates_to_emit = Vec::new();
        {
            let Ok(mut transcript) = self.transcript.lock() else {
                return;
            };
            if transcript.closed {
                return;
            }
            for block in transcript.blocks.values_mut() {
                let status = block["status"].as_str().unwrap_or_default();
                let is_terminal = matches!(status, "done" | "completed" | "error" | "failed");
                if is_terminal {
                    continue;
                }
                let Some(block_id) = block["id"].as_str().map(str::to_owned) else {
                    continue;
                };
                if block["type"] == "subagent" {
                    block["status"] = json!(subagent_status);
                    block["agent_status"] = json!(agent_status);
                    updates_to_emit.push(json!({
                        "type": "response.block.updated",
                        "block_id": block_id,
                        "updates": {
                            "status": subagent_status,
                            "agent_status": agent_status,
                        }
                    }));
                } else if block["type"] == "tool"
                    && block
                        .get("parent_tool_use_id")
                        .and_then(Value::as_str)
                        .is_some_and(|parent| !parent.is_empty())
                {
                    let parent = block["parent_tool_use_id"].clone();
                    block["status"] = json!(child_tool_status);
                    updates_to_emit.push(json!({
                        "type": "response.block.updated",
                        "block_id": block_id,
                        "updates": {
                            "status": child_tool_status,
                            "parent_tool_use_id": parent,
                        }
                    }));
                }
            }
        }
        for data in updates_to_emit {
            self.emit("response.block.updated", data);
        }
    }

    fn emit(&self, event_type: &str, data: Value) {
        super::super::events::emit_shell_response_event(
            &self.handler.event_tx,
            &self.handler.device_id,
            self.runtime,
            event_type,
            &self.local_task_id,
            &self.request,
            data,
        );
    }
}

impl EventSink for ShellRuntimeEventSink {
    type SendFuture = Ready<Result<(), String>>;

    fn native_session_observed(&self, id: &str) {
        if uuid::Uuid::parse_str(id).is_ok() {
            if let Ok(mut transcript) = self.transcript.lock() {
                transcript.native_session = Some(id.to_owned());
            }
        }
    }

    fn claude_session_started(&self, id: &str) {
        if uuid::Uuid::parse_str(id).is_ok() {
            if let Ok(mut transcript) = self.transcript.lock() {
                if !transcript.closed {
                    transcript.native_launch = Some(id.to_owned());
                }
            }
        }
    }

    fn claude_process_started(&self) {
        self.handler.claude_usage.reset_launch(self.execution_id);
    }

    fn claude_rate_limits_observed(&self, info: &Value) {
        self.handler.claude_usage.observe(self.execution_id, info);
    }

    fn claude_journal_observed(&self, observation: ClaudeJournalObservation) {
        if let Ok(mut transcript) = self.transcript.lock() {
            if !transcript.closed {
                transcript.native_journal = Some(observation);
            }
        }
    }

    fn send(&self, event: EventEnvelope) -> Self::SendFuture {
        let active = self
            .handler
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned");
        if !active.get(&self.local_task_id).is_some_and(|control| {
            control.execution_id == self.execution_id
                && (!control.stop_requested
                    || event.event_type == "thread/tokenUsage/updated"
                    || (event.event_type == "response.incomplete"
                        && event.data["response"]["status"] == "cancelled"))
        }) {
            return ready(Ok(()));
        }
        if let Ok(mut transcript) = self.transcript.lock() {
            transcript.record(&event);
        }
        self.emit(event.event_type.as_str(), event.data);
        ready(Ok(()))
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_claude_goal(
        &self,
        local_task_id: &str,
        request: &mut ExecutionRequest,
        payload: &Value,
    ) {
        request.extra.remove("claude_goal_invocation");
        let Some(goal) = initial_thread_goal_from_payload(payload) else {
            return;
        };
        let Some(objective) = string_field(&goal, "objective")
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
        else {
            return;
        };
        let stored_goal = claude_goal_value(local_task_id, &goal, Some(objective.clone()));
        let goal_identity =
            crate::runtime_work::handler::control::connection_events::goal_identity(&stored_goal);
        self.store.update_task(local_task_id, |link| {
            // Only admission can give the replacement a running recovery record.
            link.goal_execution_status = None;
            set_claude_goal_in_handle(&mut link.runtime_handle, Some(stored_goal));
            link.goal_status =
                Some(string_field(&goal, "status").unwrap_or_else(|| "active".to_owned()));
            link.updated_at = now_ms();
        });
        request
            .extra
            .insert("claude_goal_invocation".to_owned(), Value::Bool(true));
        request
            .extra
            .insert("claude_goal_identity".to_owned(), goal_identity);
        let prompt = if objective
            .get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("/goal"))
            && objective[5..]
                .chars()
                .next()
                .is_none_or(char::is_whitespace)
        {
            objective
        } else {
            format!("/goal {objective}")
        };
        request.prompt = Value::String(prompt);
    }

    pub(super) fn get_claude_goal(&self, link: &RuntimeTaskLink) -> Option<Value> {
        link.runtime_handle.get("goal").cloned()
    }

    pub(super) fn set_claude_goal(
        &self,
        link: &RuntimeTaskLink,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let current = self.get_claude_goal(link);
        // A lifecycle mutation must retain the same objective's accounting and budget.
        let mut update = if payload.get("objective").is_none() {
            current.clone().unwrap_or_else(|| json!({}))
        } else {
            json!({})
        };
        if let (Some(update), Some(payload)) = (update.as_object_mut(), payload.as_object()) {
            update.extend(payload.clone());
        }
        let payload = &update;
        let objective = string_field(payload, "objective").or_else(|| {
            current
                .as_ref()
                .and_then(|goal| string_field(goal, "objective"))
        });
        let goal = claude_goal_value(&link.local_task_id, payload, objective);
        let replaced = current
            .as_ref()
            .is_some_and(|old| goal_identity(old) != goal_identity(&goal));
        self.store
            .update_task_without_snapshot(&link.local_task_id, |stored| {
                if replaced {
                    stored.goal_execution_status = None;
                }
                set_claude_goal_in_handle(&mut stored.runtime_handle, Some(goal.clone()));
                stored.goal_status = string_field(&goal, "status");
                stored.updated_at = now_ms();
            })
            .ok_or_else(|| {
                AppIpcError::new("goal_save_failed", "Could not persist the Claude goal")
            })?;
        if replaced {
            self.retire_claude_goal_turn(&link.local_task_id, None);
        }
        Ok(goal)
    }

    pub(super) fn clear_claude_goal(&self, link: &RuntimeTaskLink) -> bool {
        let mut cleared = false;
        self.store
            .update_task_without_snapshot(&link.local_task_id, |stored| {
                cleared = stored.runtime_handle.get("goal").is_some();
                set_claude_goal_in_handle(&mut stored.runtime_handle, None);
                stored.goal_status = None;
                stored.updated_at = now_ms();
            });
        cleared
    }

    pub(super) fn record_shell_user_message(
        &self,
        local_task_id: &str,
        workspace_path: &str,
        request: &ExecutionRequest,
        payload: &Value,
        side_input: Option<String>,
    ) -> bool {
        let mut user_message = cached_user_message(local_task_id, request, payload);
        if let Some(message) = user_message.as_mut() {
            message["turnId"] = json!(request.subtask_id);
            if let Some(original) = side_input {
                message["sideInputTurnId"] = Value::String(original);
            }
        }
        let presentation = user_message_presentation(payload);
        // The scheduler only updates lastTurnId at launch. Bind reviews to the input
        // in the same transaction that makes the prompt visible, even while queued.
        let mut input_id = None;
        self.store
            .record_shell_message(
                local_task_id,
                &request.subtask_id,
                user_message,
                presentation,
                |link| {
                    if let Some(supervisor) = link.supervisor.as_mut() {
                        let id = input_id.get_or_insert_with(|| uuid::Uuid::new_v4().to_string());
                        supervisor.input_id = Some(id.clone());
                        supervisor.supersede_pending();
                    }
                    link.workspace_path = workspace_path.to_owned();
                    link.ephemeral = link.ephemeral || request.ephemeral;
                    link.updated_at = now_ms();
                    set_runtime_handle_model_selection(&mut link.runtime_handle, payload);
                },
            )
            .is_some()
    }

    fn bind_owned_claude_session(
        &self,
        task_id: &str,
        request: &mut ExecutionRequest,
    ) -> Result<(), String> {
        request.bound_claude_session_id = None;
        request.bound_claude_journal_project = None;
        if request.new_session || request.stand_in_task_permissions.is_some() {
            return Ok(());
        }
        let selected = self.store.read_task(task_id, |link| {
            let session = &link.runtime_handle["executorSession"];
            if !is_claude_runtime(&link.runtime)
                || link.has_platform_history()
                || session["runtimeTaskId"] != task_id
            {
                return Ok(None);
            }
            if super::personal_pipeline::is_pipeline_turn(request) {
                return if super::personal_pipeline::current_pipeline_stage(link, request) {
                    Ok(None)
                } else {
                    Err("The execution request does not belong to the current team stage")
                };
            }
            if request.task_id != task_id
                || wegent_native_home::instance_home::request_home(request).is_some()
            {
                return Err("The execution request does not match the saved Claude conversation");
            }
            crate::agent_session::claude_session_for_bound_bot(request, session)
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                .map(|id| Some((id, string_field(session, "journalProject"))))
                .ok_or("The execution tool does not match the saved Claude conversation")
        });
        if let Some((id, project)) = selected.transpose()?.flatten() {
            request.bound_claude_session_id = Some(id);
            request.bound_claude_journal_project = project;
        }
        Ok(())
    }

    pub(super) fn prepare_claude_shell(
        &self,
        turn: &mut SpawnTurnRequest,
        restore_startup: Option<Arc<RestoreStartupGate>>,
        requires_task_link: bool,
        permission_revision: Option<uuid::Uuid>,
        delivered_policy: Option<Value>,
    ) -> Result<PreparedShell<'_>, AppIpcError> {
        let local_task_id = &turn.local_task_id;
        let request = &mut turn.request;
        let protected = request.stand_in_task_permissions.is_some();
        approvals::validate_workspace_access(request)?;
        let delivered_policy = apply_claude_stand_in_policy_update(request)
            .then_some(delivered_policy)
            .flatten();
        // Claude does not deliver Codex additionalContext fragments as turn input.
        if let Some(snapshot) = request.extra.get_mut("standInDeliveryContext") {
            snapshot["ghostVersion"] = Value::Null;
        }
        request.agent_home_runtime_task_id = Some(local_task_id.clone());
        let backend_connection = if protected && super::automatic_turns::is_automatic_input(request)
        {
            self.validate_saved_task_grant_account(local_task_id, request)
        } else if protected && request.extra.contains_key("standInSchedule") {
            self.validate_saved_task_grant_account(local_task_id, request)
                .and_then(|connection| {
                    connection.map(Some).ok_or_else(|| {
                        AppIpcError::new(
                            "permission_denied",
                            "The protected model requires its original backend account",
                        )
                    })
                })
        } else {
            self.backend_connection_snapshot()
        }?;
        let invalid_model = |message| AppIpcError::new("invalid_model_configuration", message);
        let backend_credentials = backend_connection
            .as_ref()
            .map(BackendSessionCredentials::try_from)
            .transpose()
            .map_err(invalid_model)?;
        if protected {
            prepare_protected_claude_model_route(request, backend_credentials.as_ref())
        } else {
            prepare_claude_cloud_model_route(request, backend_credentials.as_ref())
        }
        .map_err(invalid_model)?;
        let model_proxy = prepare_claude_model_proxy(request).map_err(invalid_model)?;
        let quota_owner = (!protected
            && model_proxy.is_none()
            && wegent_native_home::instance_home::request_home(request).is_none())
        .then(|| {
            backend_connection
                .as_ref()
                .map(runtime_owner::connection_owner_key)
        });
        let mut request = std::mem::take(request);
        let local_task_id = std::mem::take(&mut turn.local_task_id);
        let edit = turn.claude_edit.take();
        let session = local_task_id.clone();
        let command = request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        Ok(PreparedShell::new(
            session.clone(),
            session,
            command,
            ReservationOwner::from_request(&request),
            None,
            move |execution_id, mut cancel_rx, guard| {
                if let Some(restore_startup) = restore_startup.as_ref() {
                    self.schedule_restore_startup_timeout(
                        local_task_id.clone(),
                        execution_id,
                        Arc::clone(restore_startup),
                    );
                }
                let handler = self.clone();
                async move {
                    let completion = guard;
                    if !protected {
                        handler.recall_stand_in_context(&mut request).await;
                        approvals::configure_tool_review(&mut request);
                    }
                    let model = string_field(&request.model_config, "model_id").unwrap_or_default();
                    let builder =
                        ResponsesEventBuilder::new(&request.task_id, &request.subtask_id, model);
                    let mut sink = ShellRuntimeEventSink::new(
                        handler.clone(),
                        "claude_code",
                        local_task_id.clone(),
                        execution_id,
                        request.clone(),
                    );
                    sink.requires_task_link = requires_task_link;
                    sink.permission_revision = permission_revision;
                    let mark_early_handoff_failed = || {
                        if request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                            == Some(&Value::Bool(true))
                        {
                            if let (Some(seg_id), Some(tok)) = (
                                request
                                    .extra
                                    .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
                                    .and_then(Value::as_str),
                                request
                                    .extra
                                    .get("handoffLaunchToken")
                                    .and_then(Value::as_str),
                            ) {
                                handler.fail_handoff_launch(&local_task_id, seg_id, tok);
                            }
                        }
                    };
                    if let Some(restore_startup) = restore_startup.as_ref() {
                        if !restore_startup.try_activate() {
                            mark_early_handoff_failed();
                            return;
                        }
                        log_executor_event(
                            "runtime restored turn reached active state",
                            &[("local_task_id", local_task_id.clone())],
                        );
                    }
                    if !handler.is_current_local_task_execution(&local_task_id, execution_id) {
                        mark_early_handoff_failed();
                        return;
                    }
                    let mut authorization = if protected {
                        handler
                            .automatic_input_admission(&local_task_id, &request)
                            .map(|admit| admit())
                            .transpose()
                            .map(|_| ())
                    } else if request
                        .extra
                        .get("origin")
                        .is_some_and(|origin| origin["type"] == "project_assessment")
                    {
                        Err(
                            "Read-only project assessments require the Codex text-only runtime"
                                .into(),
                        )
                    } else {
                        match handler.validate_project_coordinator_request(&request).await {
                            Err(error) => Err(error),
                            Ok(()) => {
                                match handler
                                    .automatic_input_admission(&local_task_id, &request)
                                    .map(|admit| admit())
                                    .transpose()
                                {
                                    Err(error) => Err(error),
                                    Ok(_) => {
                                        handler
                                            .admit_claude_event_goal(&local_task_id, &request)
                                            .await
                                    }
                                }
                            }
                        }
                    };
                    if matches!(authorization.as_ref(),Err(error) if error==crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN)
                    {
                        match handler
                            .defer_automatic_input(&local_task_id, &request, execution_id)
                            .await
                        {
                            Ok(true) => {
                                completion.transfer();
                                return;
                            }
                            Ok(false) => {}
                            Err(error) => authorization = Err(error.message),
                        }
                    }
                    let _ = sink
                        .send(builder.response_created(Some("ClaudeCode")))
                        .await;
                    let mut lifecycle = if authorization.is_ok() && !protected {
                        handler.begin_lifecycle_hooks(&request, &local_task_id, "ClaudeCode")
                    } else {
                        None
                    };
                    if let Some(hooks) = lifecycle.as_mut() {
                        hooks.started(&local_task_id, &request.subtask_id);
                    }
                    if authorization.is_ok()
                        && !matches!(
                            cancel_rx.try_recv(),
                            Err(oneshot::error::TryRecvError::Empty)
                        )
                    {
                        authorization = Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned());
                    }
                    authorization = authorization.and_then(|()| {
                        handler.bind_owned_claude_session(&local_task_id, &mut request)
                    });
                    if authorization.is_ok()
                        && !protected
                        && request.task_id == local_task_id
                        && !request.extra.contains_key("interactive_form_answer")
                        && !super::personal_pipeline::is_pipeline_turn(&request)
                        && wegent_native_home::instance_home::request_home(&request).is_none()
                        && (request.new_session || request.bound_claude_session_id.is_some())
                    {
                        request.claude_input_id = Some(uuid::Uuid::new_v4().to_string());
                    }

                    if let Some(intent) = &edit {
                        authorization = authorization.and_then(|()| {
                            handler.prepare_claude_edit_request(
                                &local_task_id,
                                &mut request,
                                intent,
                            )
                        });
                    }
                    let native_session = (!protected)
                        .then(|| crate::agent_session::resumed_session_id(&request))
                        .flatten();
                    if edit.is_none()
                        && !protected
                        && authorization.is_ok()
                        && handler
                            .deliver_portable_shell_input(
                                &local_task_id,
                                &request.subtask_id,
                                native_session.as_deref(),
                            )
                            .is_err()
                    {
                        authorization = Err("Could not record Claude input provenance".to_owned());
                    }
                    let authorized = authorization.is_ok();
                    let mut protected_session = None;
                    let outcome = match authorization {
                        Err(message) if message == CODEX_APP_SERVER_TURN_CANCELLED => {
                            ExecutionOutcome::Cancelled {
                                message: "cancelled".to_owned(),
                            }
                        }
                        Err(message) => ExecutionOutcome::Failed { message },
                        Ok(()) if protected => match model_proxy.as_ref() {
                            Some(proxy) => match sink
                                .run_protected_claude(proxy, builder.clone(), cancel_rx)
                                .await
                            {
                                Ok(result) => {
                                    protected_session = result.native_session;
                                    result.outcome
                                }
                                Err(message) if message == CODEX_APP_SERVER_TURN_CANCELLED => {
                                    ExecutionOutcome::Cancelled {
                                        message: "cancelled".into(),
                                    }
                                }
                                Err(message)
                                    if message
                                        == crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN =>
                                {
                                    if handler
                                        .defer_automatic_input(
                                            &local_task_id,
                                            &request,
                                            execution_id,
                                        )
                                        .await
                                        .is_ok_and(|deferred| deferred)
                                    {
                                        completion.transfer();
                                        return;
                                    }
                                    ExecutionOutcome::Failed { message }
                                }
                                Err(message) => ExecutionOutcome::Failed { message },
                            },
                            None => ExecutionOutcome::Failed {
                                message: "Protected Claude Code requires an authorized model proxy"
                                    .into(),
                            },
                        },
                        Ok(()) => {
                            if let Some(owner) = quota_owner {
                                handler.claude_usage.begin(execution_id, owner);
                            }
                            let shell = crate::runner::EngineTurn {
                                engine: handler.claude_process_engine.clone(),
                                request: request.clone(),
                                sink: sink.clone(),
                                builder: builder.clone(),
                            };
                            let run =
                                crate::runner::run_bound_shell(&shell, cancel_rx, "cancelled");
                            wegent_claude_harness::permission::with_tool_approval(
                                Arc::new(sink.clone()),
                                run,
                            )
                            .await
                        }
                    };
                    drop(model_proxy);
                    if let Some(edit) = edit {
                        let committed = handler
                            .finish_claude_edit(
                                &sink,
                                &builder,
                                edit,
                                &request,
                                outcome,
                                &completion,
                            )
                            .await;
                        if let Some(hooks) = lifecycle.as_mut() {
                            hooks.finish(if committed { "done" } else { "failed" });
                        }
                        if let Some(restore_startup) = restore_startup.as_ref() {
                            restore_startup.finish();
                        }
                        return;
                    }
                    if matches!(
                        outcome,
                        ExecutionOutcome::Completed { .. }
                            | ExecutionOutcome::WaitingForUserInput { .. }
                    ) {
                        if let Some(policy) = delivered_policy.as_ref() {
                            handler.record_stand_in_delivered_policy(&local_task_id, policy);
                        }
                    }
                    if matches!(outcome, ExecutionOutcome::Failed { .. }) {
                        handler.event_goal_admission_failed(&local_task_id, &request);
                    }

                    let observed = sink
                        .transcript
                        .lock()
                        .ok()
                        .and_then(|state| state.native_session.clone());
                    let is_current =
                        handler.is_current_local_task_execution(&local_task_id, execution_id);
                    let session_ready = is_current
                        && matches!(
                            &outcome,
                            ExecutionOutcome::Completed { .. }
                                | ExecutionOutcome::WaitingForUserInput { .. }
                        );
                    let handoff_first_turn =
                        request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                            == Some(&Value::Bool(true));
                    let handoff_segment_id = request
                        .extra
                        .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
                        .and_then(Value::as_str);
                    let session = if protected {
                        protected_session
                            .as_ref()
                            .map(|id| json!({"agent":"ClaudeCode","sessionId":id}))
                    } else if !authorized {
                        // A rejected input must not change the session or its portable lineage.
                        None
                    } else if let Some(bound) = request.bound_claude_session_id.as_deref() {
                        // A failed attempt cannot replace the saved binding with a stale marker.
                        session_ready
                            .then(|| crate::agent_session::observed_claude_session(&request, bound))
                    } else if handoff_first_turn && !session_ready {
                        // Never bind native_session_id or persist executorSession for a failed
                        // or cancelled handoff Turn 1 so recovery banner + explicit retry work.
                        None
                    } else {
                        observed
                            .as_deref()
                            .map(|id| crate::agent_session::observed_claude_session(&request, id))
                            .or_else(|| crate::agent_session::saved_executor_session(&request))
                    };
                    if let Some(hooks) = lifecycle.as_mut() {
                        if let Some(session_id) = session
                            .as_ref()
                            .and_then(|session| string_field(session, "sessionId"))
                        {
                            hooks.started(&session_id, &request.subtask_id);
                        }
                    }
                    let actual_session = session
                        .as_ref()
                        .and_then(|session| session["sessionId"].as_str());
                    if is_current && !handoff_first_turn {
                        if let Some(actual) = actual_session.filter(|_| !protected) {
                            let _ = handler.store.bind_initial_portable_session(
                                &local_task_id,
                                &request.subtask_id,
                                actual,
                            );
                        }
                    }
                    let authorized_handoff_first = handoff_first_turn
                        && handoff_segment_id.is_some_and(|segment_id| {
                            handler
                                .store
                                .is_authorized_handoff_first_turn(
                                    &local_task_id,
                                    segment_id,
                                    &request.subtask_id,
                                )
                                .unwrap_or(false)
                        });
                    if !protected
                        && !authorized_handoff_first
                        && matches!(outcome, ExecutionOutcome::Completed { .. })
                        && native_session.as_deref() != actual_session
                    {
                        let _ = handler.store.deliver_portable_continuation(
                            &local_task_id,
                            &request.subtask_id,
                            None,
                            None,
                        );
                    }
                    let claude_session = session.map(|mut session| {
                        if !protected
                            && request.task_id == local_task_id
                            && (request.bound_claude_session_id.is_some()
                                || (request.new_session && observed.is_some()))
                            && session_ready
                            && !super::personal_pipeline::is_pipeline_turn(&request)
                            && wegent_native_home::instance_home::request_home(&request).is_none()
                        {
                            session["runtimeTaskId"] = json!(local_task_id);
                            let journal = sink
                                .transcript
                                .lock()
                                .ok()
                                .and_then(|mut transcript| transcript.native_journal.take())
                                .filter(|journal| session["sessionId"] == journal.session_id);
                            if let Some(journal) = journal {
                                session["journalProject"] = json!(journal.project);
                                if let Some(input) = journal.input {
                                    session["lastUserInput"] = json!({
                                        "turnId":request.subtask_id,
                                        "userId":input.user_id,
                                        "parentId":input.parent_id,
                                        "userOffset":input.user_offset,
                                        "journalEnd":input.journal_end,
                                    });
                                }
                            } else if let Some(project) =
                                request.bound_claude_journal_project.as_deref()
                            {
                                session["journalProject"] = json!(project);
                            }
                        }
                        ClaudeTurnSession { session, protected }
                    });
                    let blocks = sink.finish_transcript();
                    let hook_status = super::hooks::lifecycle_status(&outcome);
                    let settled = handler
                        .finish_shell_outcome(
                            &sink,
                            &builder,
                            outcome,
                            blocks,
                            &completion,
                            claude_session,
                        )
                        .await;
                    if let Some(hooks) = lifecycle.as_mut() {
                        hooks.finish(if settled { hook_status } else { "failed" });
                    }
                    if let Some(restore_startup) = restore_startup.as_ref() {
                        restore_startup.finish();
                    }
                }
            },
        ))
    }

    pub(super) async fn finish_shell_outcome(
        &self,
        sink: &ShellRuntimeEventSink,
        builder: &ResponsesEventBuilder,
        outcome: ExecutionOutcome,
        blocks: Vec<Value>,
        completion: &ScheduledTurnGuard,
        claude_session: Option<ClaudeTurnSession>,
    ) -> bool {
        let id = &sink.local_task_id;
        let request = &sink.request;
        let Some(settlement) = TurnSettlement::from_outcome(Ok(&outcome)) else {
            return false;
        };
        let timestamp = now_ms();
        let mut message = settlement.assistant_message(id, request, blocks, timestamp);
        if sink.runtime == "acp" {
            // ACP emits this entire reply under one item ID, including stream deltas.
            message["assistantItemId"] = json!(builder.output_item_id());
        }
        use super::super::store::{HandoffWrite, PortableTurnStatus};
        let terminal_status = match &outcome {
            ExecutionOutcome::Completed { .. } => Some(PortableTurnStatus::Completed),
            ExecutionOutcome::Failed { .. } => Some(PortableTurnStatus::Failed),
            ExecutionOutcome::Cancelled { .. } => Some(PortableTurnStatus::Cancelled),
            _ => None,
        };
        let (native_launch, acp_handoff, launched_goal) = {
            let mut transcript = sink.transcript.lock().expect("shell transcript lock");
            if let Some(content) = transcript.interrupted_reply.take() {
                message["content"] = Value::String(content);
            }
            (
                transcript.native_launch.take(),
                transcript.acp_handoff_session.take(),
                transcript.launched_goal.take(),
            )
        };
        let launch = super::providers::handoff_launch(request);
        let first_handoff_turn =
            request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA) == Some(&Value::Bool(true));
        let handoff = if first_handoff_turn
            && matches!(
                &outcome,
                ExecutionOutcome::Completed { .. } | ExecutionOutcome::WaitingForUserInput { .. }
            ) {
            let session = match sink.runtime {
                "acp" => acp_handoff.as_ref().map(|(session, _)| session),
                "claude_code" => claude_session
                    .as_ref()
                    .filter(|s| !s.protected)
                    .map(|s| &s.session),
                _ => None,
            }
            .and_then(|s| s["sessionId"].as_str())
            .filter(|s| !s.trim().is_empty());
            let Some(((segment, token), session)) = launch.zip(session) else {
                if let Some((segment, token)) = launch {
                    self.fail_handoff_launch(id, segment, token);
                }
                self.finish_local_shell_task(id, sink.execution_id, "failed", Default::default());
                return false;
            };
            Some(crate::runtime_work::store::HandoffSessionCommit {
                segment,
                token,
                session,
                runtime: sink.runtime,
                portable_session: acp_handoff
                    .as_ref()
                    .map_or(session, |(_, lineage)| lineage.as_str()),
            })
        } else {
            None
        };
        let failed_goal = launched_goal.as_ref().filter(|_| {
            matches!(outcome, ExecutionOutcome::Failed { .. })
                && !super::personal_pipeline::is_pipeline_turn(request)
        });
        let complete_goal = matches!(sink.runtime, "claude_code" | "acp")
            && matches!(outcome, ExecutionOutcome::Completed { .. })
            && !super::personal_pipeline::is_pipeline_turn(request);
        // A retry replaces the first turn and token without changing the segment.
        // Fence the failure in the same transaction as its reply and Goal state.
        let failed_handoff = first_handoff_turn && failed_goal.is_some();
        let handoff_write = if failed_handoff {
            launch.map(|(segment, token)| HandoffWrite::Launch { segment, token })
        } else {
            handoff.map(HandoffWrite::Bind)
        };
        let mut completed_goal = None;
        let recorded = self.with_current_local_task_execution(id, sink.execution_id, || {
            let recorded = self.store.record_shell_outcome_if(
                id,
                &request.subtask_id,
                message,
                timestamp,
                terminal_status,
                handoff_write,
                |link| {
                    super::personal_pipeline::current_pipeline_stage(link, request)
                        && (!failed_handoff
                            || launch.is_some_and(|(segment, _)| {
                                link.active_segment_id.as_deref() == Some(segment)
                            }))
                },
                |link| {
                    super::lifecycle::clear_preparation_failure(link);
                    if let Some(launched) = native_launch.as_deref() {
                        let previous = &mut link.runtime_handle["executorSession"];
                        if previous["runtimeTaskId"] == id.as_str()
                            && previous["sessionId"] == launched
                        {
                            if let Some(snapshot) = previous.as_object_mut() {
                                snapshot.remove("lastUserInput");
                            }
                        }
                    }
                    if let Some((session, _)) = acp_handoff.as_ref().filter(|_| handoff.is_some()) {
                        super::providers::acp_pipeline::update_acp_stage_session(
                            link,
                            request,
                            session.clone(),
                        );
                    }
                    if let Some(binding) = &claude_session {
                        if binding.protected {
                            link.runtime_handle[protected_launch::PROTECTED_CLAUDE_SESSION] =
                                binding.session["sessionId"].clone();
                        }
                        super::personal_pipeline::update_claude_stage_session(
                            link,
                            request,
                            binding.session.clone(),
                        );
                    }
                    if complete_goal || failed_goal.is_some() {
                        if sink.runtime == "claude_code" {
                            let current = launched_goal.as_ref().filter(|claim| {
                                self.active_goal_turns
                                    .lock()
                                    .expect("active Goal turn map poisoned")
                                    .get(id)
                                    .is_some_and(|turn| claim.owns(turn))
                            });
                            completed_goal =
                                settle_claude_goal(link, current, timestamp, failed_goal.is_some());
                        } else if sink.runtime == "acp" && is_claude_goal_invocation(request) {
                            completed_goal =
                                complete_acp_goal(link, claude_goal_identity(request), timestamp);
                        }
                    }
                },
            );
            if let (Some(claim), Ok(Some(()))) = (failed_goal, &recorded) {
                self.mark_failed_claude_goal(id, claim);
            }
            recorded
        });
        // A superseded execution or launch cannot fail the current segment.
        if failed_handoff && matches!(recorded, None | Some(Ok(None))) {
            self.finish_local_task_execution(id, sink.execution_id);
            return false;
        }
        if let Some((segment, token)) = launch {
            if handoff.is_some() && matches!(&recorded, Some(Ok(Some(())))) {
                self.emit_handoff_segment_updated(id, segment);
            } else {
                self.fail_handoff_launch(id, segment, token);
            }
        }
        let recorded = match recorded {
            None => return false,
            Some(Ok(recorded)) => recorded,
            Some(Err(error)) => {
                log_executor_event(
                    "native conversation outcome could not be saved",
                    &[("task_id", id.clone()), ("error", error.to_string())],
                );
                let message =
                    "The reply could not be saved. Review the conversation before retrying.";
                let failure = wegent_protocol::chat_errors::error_info(None, Some(message));
                let _ = sink
                    .send(builder.envelope(
                        "response.failed",
                        json!({
                            "error":{"message":message,"code":failure["code"]},
                            "error_info":failure,
                        }),
                    ))
                    .await;
                self.finish_local_shell_task(id, sink.execution_id, "failed", Default::default());
                return false;
            }
        };
        if recorded.is_none()
            && (sink.requires_task_link || sink.runtime == "acp" || claude_session.is_some())
        {
            self.finish_local_task_execution(id, sink.execution_id);
            return false;
        }
        if recorded.is_some()
            && matches!(&outcome, ExecutionOutcome::Completed {content} if !content.trim().is_empty())
        {
            self.record_conversation_output(request, id, json!(request.subtask_id));
        }
        completion.settle(command_journal::CommandState::from_execution(&outcome));
        if self.settle_personal_pipeline(id, request, &outcome) {
            if let ExecutionOutcome::WaitingForUserInput { stop_reason } = &outcome {
                let _ = sink
                    .send(builder.response_waiting_for_user_input(stop_reason))
                    .await;
            }
            self.finish_local_task_execution(id, sink.execution_id);
            return true;
        }
        if let Some(goal) = completed_goal.filter(|_| recorded.is_some()) {
            if sink.runtime == "claude_code" {
                self.retire_claude_goal_turn(id, launched_goal.as_ref());
            } else if sink.runtime == "acp" {
                self.retire_active_goal_turn(id, false);
            }
            super::super::events::emit_shell_response_event(
                &self.event_tx,
                &self.device_id,
                sink.runtime,
                "runtime.goal.updated",
                id,
                request,
                json!({"thread_id": id, "turn_id": request.subtask_id, "goal": goal}),
            );
        }
        let business =
            crate::runtime_work::handler::stand_in_outcome::Outcome::from_execution(&outcome);
        let cancelled = matches!(outcome, ExecutionOutcome::Cancelled { .. });
        if let Some(event) = crate::runner::result_event(builder, outcome) {
            let _ = sink.send(event).await;
        }
        let settled = if cancelled {
            self.settle_cancelled_local_task_execution(id, sink.execution_id)
        } else {
            self.finish_local_shell_task(id, sink.execution_id, settlement.status, business)
        };
        if settled {
            settlement.deliver(self, id, request);
        }
        settled
    }

    #[cfg(test)]
    fn emit_claude_runtime_event(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        event_type: &str,
        data: Value,
    ) {
        super::super::events::emit_shell_response_event(
            &self.event_tx,
            &self.device_id,
            "claude_code",
            event_type,
            local_task_id,
            request,
            data,
        );
    }

    fn claude_goal_for_turn(
        &self,
        id: &str,
        request: &ExecutionRequest,
    ) -> Option<ClaudeGoalClaim> {
        // A resumed turn carries no prompt. Only its original journal entry owns the command.
        let goal = self.store.read_task(id, |link| {
            link.has_goal_recovery()
                .then(|| goal_identity(&link.runtime_handle["goal"]))
        })??;
        let goals = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map poisoned");
        let turn = goals.get(id)?;
        let objective = turn.request.prompt.as_str()?.strip_prefix("/goal ")?;
        let input = turns::initial_turn_presentation(&turn.request)?;
        if !is_claude_runtime(&turn.runtime)
            || !is_claude_goal_invocation(&turn.request)
            || turn.request.subtask_id != request.subtask_id
            || goal["objective"] != objective
            || turn.request.extra.get(GOAL_NEEDS_ATTENTION_MARKER) == Some(&Value::Bool(true))
        {
            return None;
        }
        let resumed = request.extra.get(RESUME_GOAL_ONLY_MARKER) == Some(&Value::Bool(true));
        // The session context generates an ID at launch if admission had none.
        if !resumed
            && (request.prompt != turn.request.prompt
                || (input.1.is_some() && turns::initial_turn_presentation(request)? != input))
        {
            return None;
        }
        Some(ClaudeGoalClaim {
            identity: goal,
            input,
        })
    }

    fn mark_failed_claude_goal(&self, id: &str, claim: &ClaudeGoalClaim) {
        // Storage can retry the metadata updater or reject it. Only mark the
        // matching recovery input once the failed reply has committed.
        let marked = self.store.read_loaded_task(id, |link| {
            if link.goal_execution_status.as_deref() != Some("needsAttention")
                || goal_identity(&link.runtime_handle["goal"]) != claim.identity
            {
                return false;
            }
            let mut goals = self
                .active_goal_turns
                .lock()
                .expect("active Goal turn map poisoned");
            let Some(turn) = goals.get_mut(id).filter(|turn| claim.owns(turn)) else {
                return false;
            };
            turn.request
                .extra
                .insert(GOAL_NEEDS_ATTENTION_MARKER.into(), json!(true));
            true
        });
        if marked == Some(true) {
            self.persist_active_goal_thread(id);
        }
    }

    fn retire_claude_goal_turn(&self, id: &str, claim: Option<&ClaudeGoalClaim>) {
        // Another input may already own recovery by the time the reply commits.
        let mut goals = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map poisoned");
        if goals.get(id).is_some_and(|turn| {
            is_claude_runtime(&turn.runtime) && claim.is_none_or(|owner| owner.owns(turn))
        }) {
            let removed = goals.remove(id);
            drop(goals);
            drop(removed);
            self.persist_active_goal_thread(id);
        }
    }
}

pub(super) fn displaced_goal(
    store: &RuntimeWorkStore,
    owners: &HashMap<String, SpawnTurnRequest>,
    turn: &SpawnTurnRequest,
) -> bool {
    if !is_claude_goal_invocation(&turn.request)
        || !is_claude_runtime(&turn.runtime)
        || turn
            .request
            .extra
            .get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
            == Some(&Value::Bool(true))
        || !owners.get(&turn.local_task_id).is_some_and(|owner| {
            is_claude_runtime(&owner.runtime)
                && !is_claude_goal_invocation(&owner.request)
                && !owner
                    .request
                    .extra
                    .contains_key(GOAL_NEEDS_ATTENTION_MARKER)
        })
    {
        return false;
    }
    let Some(objective) = turn
        .request
        .prompt
        .as_str()
        .and_then(|p| p.strip_prefix("/goal "))
    else {
        return false;
    };
    store.read_loaded_task(&turn.local_task_id, |link| {
        is_claude_runtime(&link.runtime)
            && link.goal_status.as_deref() == Some("active")
            && link.runtime_handle["goal"]["objective"] == objective
    }) == Some(true)
}

struct ClaudeGoalClaim {
    identity: Value,
    input: (String, Option<String>),
}

impl ClaudeGoalClaim {
    fn owns(&self, turn: &SpawnTurnRequest) -> bool {
        is_claude_runtime(&turn.runtime)
            && is_claude_goal_invocation(&turn.request)
            && claude_goal_identity(&turn.request).is_none_or(|identity| identity == &self.identity)
            && turns::initial_turn_presentation(&turn.request).as_ref() == Some(&self.input)
    }
}

fn complete_acp_goal(
    link: &mut RuntimeTaskLink,
    expected_identity: Option<&Value>,
    timestamp: i64,
) -> Option<Value> {
    let expected_identity = expected_identity?;
    let current_goal = link.runtime_handle.get("goal")?;
    if goal_identity(current_goal) != *expected_identity {
        return None;
    }
    let goal = link
        .runtime_handle
        .get_mut("goal")
        .and_then(Value::as_object_mut)?;
    if goal.get("status").and_then(Value::as_str) != Some("active") {
        return None;
    }
    goal.insert("status".to_owned(), Value::String("complete".to_owned()));
    goal.insert("updatedAt".to_owned(), Value::Number(timestamp.into()));
    link.goal_status = Some("complete".to_owned());
    link.goal_execution_status = None;
    link.updated_at = timestamp;
    Some(Value::Object(goal.clone()))
}

fn settle_claude_goal(
    link: &mut RuntimeTaskLink,
    launched_goal: Option<&ClaudeGoalClaim>,
    timestamp: i64,
    failed: bool,
) -> Option<Value> {
    let goal = link.runtime_handle.get_mut("goal")?;
    // An older executor could leave a finished Goal marked as running.
    if !failed && link.goal_status.as_deref() == Some("complete") && goal["status"] == "complete" {
        link.goal_execution_status = None;
        return None;
    }
    if link.goal_execution_status.is_none()
        || link.goal_status.as_deref() != Some("active")
        || goal["status"] != "active"
        || launched_goal?.identity != goal_identity(goal)
    {
        return None;
    }
    if failed {
        if matches!(
            link.goal_execution_status.as_deref(),
            Some("running" | "recovering")
        ) {
            link.goal_execution_status = Some("needsAttention".into());
        }
        return None;
    }
    goal["status"] = json!("complete");
    goal["updatedAt"] = json!(timestamp);
    link.goal_status = Some("complete".into());
    link.goal_execution_status = None;
    Some(goal.clone())
}

fn claude_goal_value(local_task_id: &str, input: &Value, objective: Option<String>) -> Value {
    let timestamp = now_ms();
    let existing_created_at = timestamp_ms_field(input, "createdAt")
        .or_else(|| timestamp_ms_field(input, "created_at"))
        .unwrap_or(timestamp);
    json!({
        "threadId": local_task_id,
        "objective": objective.unwrap_or_default(),
        "status": string_field(input, "status").unwrap_or_else(|| "active".to_owned()),
        "tokenBudget": input.get("tokenBudget")
            .or_else(|| input.get("token_budget"))
            .cloned()
            .unwrap_or(Value::Null),
        "tokensUsed": input.get("tokensUsed")
            .or_else(|| input.get("tokens_used"))
            .cloned()
            .unwrap_or_else(|| json!(0)),
        "timeUsedSeconds": input.get("timeUsedSeconds")
            .or_else(|| input.get("time_used_seconds"))
            .cloned()
            .unwrap_or_else(|| json!(0)),
        "createdAt": existing_created_at,
        "updatedAt": timestamp,
    })
}

fn set_claude_goal_in_handle(runtime_handle: &mut Value, goal: Option<Value>) {
    if !runtime_handle.is_object() {
        *runtime_handle = json!({});
    }
    let object = runtime_handle
        .as_object_mut()
        .expect("runtime handle was normalized to an object");
    match goal {
        Some(goal) => {
            object.insert("goal".to_owned(), goal);
        }
        None => {
            object.remove("goal");
        }
    }
}

pub(super) fn is_claude_goal_invocation(request: &ExecutionRequest) -> bool {
    request
        .extra
        .get("claude_goal_invocation")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn claude_goal_identity(request: &ExecutionRequest) -> Option<&Value> {
    request.extra.get("claude_goal_identity")
}

fn is_claude_slash_command_prompt(request: &ExecutionRequest) -> bool {
    if is_claude_goal_invocation(request) {
        return true;
    }
    match &request.prompt {
        Value::String(text) => text.trim_start().starts_with('/'),
        Value::Array(blocks) => blocks
            .first()
            .and_then(|block| block.get("text"))
            .and_then(Value::as_str)
            .is_some_and(|text| text.trim_start().starts_with('/')),
        _ => false,
    }
}

/// Forward resumed stand-in policy updates into `system_prompt` and, for regular
/// prompts, prepend them to `request.prompt` so resumed Claude CLI sessions cannot
/// miss updated rules. Returns `false` when a leading slash command (such as
/// `/goal`) prevents prompt-level injection, allowing callers to defer marking
/// the policy update as prompt-delivered until the next regular turn.
fn apply_claude_stand_in_policy_update(request: &mut ExecutionRequest) -> bool {
    let Some(policy_update) = request
        .extra
        .get("additionalContext")
        .and_then(|context| context.get("wework.stand-in.policy-update"))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
    else {
        return true;
    };
    if request.system_prompt.trim().is_empty() {
        request.system_prompt = policy_update.clone();
    } else {
        request.system_prompt = format!("{}\n\n{policy_update}", request.system_prompt);
    }
    if is_claude_slash_command_prompt(request) {
        return false;
    }
    let turn_prefix = format!("[System policy update]\n{policy_update}");
    match &mut request.prompt {
        Value::String(text) => {
            *text = if text.trim().is_empty() {
                turn_prefix
            } else {
                format!("{turn_prefix}\n\n{text}")
            };
        }
        Value::Array(blocks) => {
            blocks.insert(0, json!({"type": "text", "text": turn_prefix}));
        }
        _ => {}
    }
    true
}

fn prepare_claude_cloud_model_route(
    request: &mut ExecutionRequest,
    backend_credentials: Option<&BackendSessionCredentials>,
) -> Result<(), String> {
    let Some(selection) = request
        .extra
        .get("modelSelection")
        .or_else(|| request.extra.get("model_selection"))
        .filter(|value| value.is_object())
    else {
        return Ok(());
    };
    let model_type = string_field(selection, "modelType")
        .or_else(|| string_field(selection, "model_type"))
        .unwrap_or_default();
    if !CLOUD_MODEL_TYPES.contains(&model_type.as_str()) {
        return Ok(());
    }

    let model_name = string_field(selection, "modelName")
        .or_else(|| string_field(selection, "model_name"))
        .or_else(|| string_field(selection, "model"))
        .ok_or_else(|| "Claude Code cloud model name is required".to_owned())?;
    let options = selection
        .get("options")
        .and_then(Value::as_object)
        .ok_or_else(|| "Claude Code cloud model options are required".to_owned())?;
    let namespace = options
        .get(CLOUD_MODEL_NAMESPACE_OPTION)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "Claude Code cloud model namespace is required".to_owned())?;
    let resource_user_id = options
        .get(CLOUD_MODEL_RESOURCE_USER_ID_OPTION)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Claude Code cloud model resource user ID is required".to_owned())?;
    let resource_user_id = resource_user_id
        .parse::<i64>()
        .ok()
        .filter(|value| *value >= 0)
        .map(|value| value.to_string())
        .ok_or_else(|| {
            "Claude Code cloud model resource user ID must be a non-negative integer".to_owned()
        })?;
    let interface = options
        .get("weworkCloudModelInterfaces")
        .and_then(Value::as_str)
        .is_some_and(|interfaces| {
            interfaces
                .split(',')
                .any(|protocol| protocol == "anthropic-messages")
        })
        .then_some("anthropic-messages");
    let upstream_api_format = interface
        .or_else(|| {
            options
                .get(CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("openai-responses")
        .to_owned();
    let backend_url = backend_credentials
        .map(|credentials| credentials.backend_url.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| request_backend_url(request))
        .ok_or_else(|| "Claude Code cloud model backend URL is required".to_owned())?;
    let auth_token = backend_credentials
        .map(|credentials| credentials.session_token.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "Claude Code cloud model backend token is required".to_owned())?;

    let model_config = request
        .model_config
        .as_object_mut()
        .ok_or_else(|| "Claude Code model configuration must be an object".to_owned())?;
    for (key, value) in [
        ("model", Value::String("openai".to_owned())),
        ("model_id", Value::String(model_name)),
        ("wework_model_kind", json!("cloud")),
        ("api_format", Value::String("responses".to_owned())),
        ("protocol", Value::String("openai-responses".to_owned())),
        ("upstream_api_format", Value::String(upstream_api_format)),
        (
            "base_url",
            Value::String(cloud_model_gateway_base_url(&backend_url)?),
        ),
        ("api_key", Value::String(auth_token)),
    ] {
        model_config.insert(key.to_owned(), value);
    }
    if let Some(interface) = interface {
        model_config.insert("wework_model_interface".to_owned(), json!(interface));
    } else {
        model_config.remove("wework_model_interface");
    }
    let default_headers = model_config
        .entry("default_headers".to_owned())
        .or_insert_with(|| Value::Object(Default::default()));
    if !default_headers.is_object() {
        *default_headers = Value::Object(Default::default());
    }
    let default_headers = default_headers
        .as_object_mut()
        .expect("Claude model default headers should be an object");
    default_headers.remove("X-Wegent-Model-Interface");
    for (key, value) in [
        ("X-Wegent-Model-Type", model_type),
        ("X-Wegent-Model-Namespace", namespace),
        ("X-Wegent-Model-User-Id", resource_user_id),
        (
            "X-Wegent-Upstream-Header-wecode-executor",
            "claudecode".to_owned(),
        ),
        (
            "X-Wegent-Upstream-Header-wecode-source",
            "wegent-agent".to_owned(),
        ),
    ] {
        default_headers.insert(key.to_owned(), Value::String(value));
    }
    // Forward the session (task) id through the gateway to the upstream provider.
    let task_id = request.task_id.trim();
    if !task_id.is_empty() {
        default_headers.insert(
            "X-Wegent-Upstream-Header-wecode-session-id".to_owned(),
            Value::String(task_id.to_owned()),
        );
    }
    Ok(())
}

pub(super) fn bind_scheduled_cloud_selection(
    payload: &mut Value,
    gateway: &str,
    token: &str,
) -> Result<(), String> {
    let config = &payload["executionRequest"]["model_config"];
    if config["base_url"] != gateway || config["api_key"] != token {
        return Err("The arrangement model was resolved under another account".into());
    }
    let headers = &config["default_headers"];
    let mut selection = payload["modelSelection"].clone();
    selection["modelName"] = config["model_id"].clone();
    selection["modelType"] = headers["X-Wegent-Model-Type"].clone();
    let options = selection["options"]
        .as_object_mut()
        .ok_or("Missing scheduled cloud model options")?;
    for (key, value) in [
        (
            CLOUD_MODEL_NAMESPACE_OPTION,
            &headers["X-Wegent-Model-Namespace"],
        ),
        (
            CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
            &headers["X-Wegent-Model-User-Id"],
        ),
        (
            CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION,
            &config["upstream_api_format"],
        ),
    ] {
        let value = value
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .ok_or("Incomplete scheduled cloud model metadata")?;
        options.insert(key.into(), json!(value));
    }
    payload["modelSelection"] = selection;
    Ok(())
}

fn prepare_protected_claude_model_route(
    request: &mut ExecutionRequest,
    backend_credentials: Option<&BackendSessionCredentials>,
) -> Result<(), String> {
    let credentials =
        backend_credentials.ok_or("Protected Claude Code requires an authorized cloud model")?;
    // Only the Backend-selected model may receive the Backend session token.
    // Raw request routing fields never participate in this protected route.
    request.model_config = json!({});
    prepare_claude_cloud_model_route(request, Some(credentials))?;
    if request.model_config["model_id"].as_str().is_none() {
        return Err("Protected Claude Code requires an authorized cloud model".into());
    }
    Ok(())
}

pub(super) fn cloud_model_gateway_base_url(backend_url: &str) -> Result<String, String> {
    crate::agents::runtime_capabilities::api_url(
        backend_url,
        "/api/runtime-work/llm-responses-proxy",
    )
}

#[cfg(test)]
#[path = "claude_turns/tests.rs"]
mod tests;
