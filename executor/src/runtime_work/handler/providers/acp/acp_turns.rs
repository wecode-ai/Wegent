// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::acp_providers::app_key;
use super::providers::antigravity::{self, catalog as antigravity_catalog};
use super::*;
use super::{
    acp_sessions::AcpSessionLease,
    claude_turns::ShellRuntimeEventSink,
    providers::acp_pipeline::{acp_stage, update_acp_stage_session},
};
use crate::agents::runtime_capabilities::acp_tools;
use crate::{emitter::ResponsesEventBuilder, runner::EventSink, runtime_work::util::prompt_text};
use std::{
    collections::{btree_map::Entry, BTreeMap},
    path::PathBuf,
};
use tokio::sync::mpsc;
use wegent_protocol::JsonFields;
#[path = "acp_turns/configuration.rs"]
mod configuration;
#[path = "acp_turns/content.rs"]
mod content;
pub(super) use content::content_markdown;
#[path = "acp_turns/inputs.rs"]
mod inputs;
#[path = "acp_turns/launch.rs"]
mod launch;
#[path = "../opencode/protected.rs"]
mod protected;
#[path = "acp_turns/run.rs"]
mod run;
pub(super) use protected::save_model_binding;
pub(super) use protected::{
    CLOUD_MODEL_KEY, OPENCODE as PROTECTED_OPENCODE, SESSION_KEY as PROTECTED_SESSION_KEY,
};

use wegent_acp_harness::{
    AcpSession, Control, Event, Launch, McpServer, PromptStage, SessionStart, StdioMcpServer,
};

pub(super) type ParkedSession = (
    AcpSession,
    Option<crate::task_runtime::mcp_http::ParkedContexts>,
);

pub(super) fn is_protected_opencode_task(task: &RuntimeTaskLink) -> bool {
    task.runtime == "acp"
        && task.runtime_handle["providerInstanceId"] == protected::OPENCODE
        && !task.runtime_handle[CLOUD_MODEL_KEY].is_null()
}

pub(super) fn is_antigravity_acp_task(task: &RuntimeTaskLink) -> bool {
    task.runtime == "acp"
        && matches!(
            task.runtime_handle["providerInstanceId"].as_str(),
            Some(antigravity::ANTIGRAVITY_ID | app_key::ID)
        )
}

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_acp_shell(
        &self,
        turn: &mut SpawnTurnRequest,
        startup: Option<Arc<RestoreStartupGate>>,
        direct_private_owner: bool,
        restored_bot_grants: bool,
    ) -> Result<PreparedShell<'_>, AppIpcError> {
        let (
            instance_id,
            revision,
            workspace_path,
            workspace_roots,
            native_session,
            pending_fork,
            side_scope,
            saved_policy_required,
            protected,
            personal_antigravity,
        ) = self
            .store
            .read_task(&turn.local_task_id, |task| {
                let stage = acp_stage(task, &turn.request)?;
                let (instance, revision, session) = if let Some(stage) = stage {
                    (
                        string_field(stage, "instance"),
                        string_field(stage, "revision"),
                        &stage["session"],
                    )
                } else {
                    (
                        string_field(&task.runtime_handle, "providerInstanceId"),
                        string_field(&task.runtime_handle, "providerRevision"),
                        &task.runtime_handle["executorSession"],
                    )
                };
                let pending = session.get("pendingFork");
                let boundary = session.get("pendingSideBoundary");
                let native_session = string_field(session, "sessionId");
                let side_scope = match (pending, boundary) {
                    (Some(parent), None) if session.get("sessionId").is_none() => {
                        parent.get("scopeGeneration")
                    }
                    (None, Some(receipt)) if receipt.is_string() && native_session.is_some() => {
                        session.get("pendingSideScope")
                    }
                    _ => None,
                };
                if (pending.is_some()
                    || boundary.is_some()
                    || session.get("pendingSideScope").is_some())
                    && (!task.ephemeral || stage.is_some() || side_scope.is_none())
                {
                    return Err(AppIpcError::new(
                        "invalid_provider_binding",
                        "Invalid ACP side session binding",
                    ));
                }
                let native_session =
                    native_session.filter(|_| !turn.request.new_session || side_scope.is_some());
                let personal_antigravity = cfg!(target_os = "macos")
                    && stage.is_none()
                    && matches!(
                        instance.as_deref(),
                        Some(antigravity::ANTIGRAVITY_ID | app_key::ID)
                    )
                    && super::turns::personal_runtime_scope(&turn.request, &task.runtime_handle);
                Ok::<_, AppIpcError>((
                    instance,
                    revision,
                    task.workspace_path.clone(),
                    task.runtime_workspace_roots.clone(),
                    native_session,
                    pending.cloned(),
                    side_scope.cloned(),
                    super::super::stand_in_task_permissions::task_permission_state(task).1
                        || !task.runtime_handle[CLOUD_MODEL_KEY].is_null()
                        || !task.runtime_handle[protected::SESSION_KEY].is_null(),
                    stage
                        .is_none()
                        .then(|| protected_turn(task, &turn.request))
                        .flatten(),
                    personal_antigravity,
                ))
            })
            .ok_or_else(|| {
                AppIpcError::new("task_not_found", "ACP conversation is unavailable")
            })??;
        let instance_id = instance_id.ok_or_else(|| {
            AppIpcError::new("invalid_provider_binding", "ACP provider is missing")
        })?;
        let revision = revision.ok_or_else(|| {
            AppIpcError::new(
                "invalid_provider_binding",
                "ACP provider revision is missing",
            )
        })?;
        if side_scope.is_some() && (protected.is_some() || saved_policy_required) {
            return Err(AppIpcError::new(
                "invalid_provider_binding",
                "Invalid ACP side session binding",
            ));
        }
        let owner = turn.reservation_owner();
        let request = &turn.request;
        if protected.is_none() {
            if instance_id == protected::OPENCODE
                && saved_policy_required
                && super::automatic_turns::is_automatic_input(request)
                && super::turns::StandInPermissionSource::from_queued_request(request)
                    == super::turns::StandInPermissionSource::SavedTask
                && request
                    .extra
                    .get("standInDelegation")
                    .is_some_and(|delegation| delegation["roleDelegation"].is_object())
                && !request
                    .extra
                    .contains_key(super::super::stand_in_task_permissions::TASK_PERMISSION_REVISION)
            {
                return Err(AppIpcError::new(
                    "protected_role_permission_refresh_required",
                    "This OpenCode turn was queued without a permission version. Retry the role task to use the current permissions.",
                ));
            }
            validate_acp_execution_policy(request, direct_private_owner, saved_policy_required)?;
        }
        let id = std::mem::take(&mut turn.local_task_id);
        let request = std::mem::take(&mut turn.request);
        let command = request
            .extra
            .get_str("runtime_command_id")
            .map(str::to_owned);
        Ok(PreparedShell::new(
            id.clone(),
            id.clone(),
            command,
            owner,
            None,
            move |execution_id, cancel, completion| {
                let handler = self.clone();
                async move {
                    let mut cancel = cancel;
                    if startup.as_ref().is_some_and(|gate| !gate.try_activate()) {
                        if request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                            == Some(&Value::Bool(true))
                        {
                            if let (Some(seg_id), Some(tok)) = (
                                request
                                    .extra
                                    .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
                                    .and_then(Value::as_str),
                                request.extra.get_str("handoffLaunchToken"),
                            ) {
                                handler.fail_handoff_launch(&id, seg_id, tok);
                            }
                        }
                        return;
                    }
                    let model = protected
                        .as_ref()
                        .and_then(|turn| string_field(&turn.cloud_reference, "name"))
                        .or_else(|| string_field(&request.model_config, "model_id"))
                        .unwrap_or_default();
                    let builder =
                        ResponsesEventBuilder::new(&request.task_id, &request.subtask_id, &model);
                    let sink = ShellRuntimeEventSink::new(
                        handler.clone(),
                        "acp",
                        id.clone(),
                        execution_id,
                        request.clone(),
                    );
                    let sink = match &protected {
                        Some(turn) => sink.with_task_permission_revision(turn.revision),
                        None => sink,
                    };
                    let _ = sink.send(builder.response_created(Some("Acp"))).await;
                    // Acquire before resolving the configuration. Removing or replacing
                    // the instance can then invalidate the lease while this turn runs.
                    let owner_lease = handler.live_acp_sessions.acquire(&instance_id, &revision);
                    let portable_provider = (instance_id.clone(), revision.clone());
                    let managed = instance_id == super::acp_providers::ANTIGRAVITY_ID
                        && revision == antigravity_catalog::MANAGED_REVISION;
                    let resolve_launch = tokio::task::spawn_blocking({
                        let handler = handler.clone();
                        move || {
                            let resolved = handler.resolve_turn_launch(
                                (&instance_id, &revision),
                                explicit_model(&model).then_some(model.as_str()),
                                PathBuf::from(workspace_path),
                                protected,
                                managed,
                                personal_antigravity
                                    && !saved_policy_required
                                    && !restored_bot_grants,
                            )?;
                            Ok::<_, AppIpcError>((resolved, model))
                        }
                    });
                    let (outcome, sign_in) = tokio::select! {
                        biased;
                        _ = &mut cancel => (cancelled(), None),
                        result = resolve_launch => match result {
                            Ok(Ok((launch::Resolved { target, app_generation, sign_in, active_lease, billing }, model))) => {
                                let lease = active_lease.as_ref().unwrap_or(&owner_lease);
                                let outcome = with_current_acp_binding(&owner_lease, active_lease.as_ref(), async {
                                    let mut launch = match target {
                                        launch::Target::Configured(launch) => launch,
                                        launch::Target::Protected(protected) => {
                                            drop(lease.take(&id));
                                            let bound = tokio::select! {
                                                biased;
                                                _ = &mut cancel => return cancelled(),
                                                result = handler.bind_protected_opencode(
                                                    &id, execution_id, &portable_provider.1, &protected, &sink, &request,
                                                ) => match result {
                                                    Ok(bound) => bound,
                                                    Err(message) => return ExecutionOutcome::Failed { message },
                                                },
                                            };
                                            return handler.run_acp_turn(
                                                &id, execution_id, &request, bound.launch, bound.native_session.as_deref().map_or(SessionStart::New, SessionStart::Resume),
                                                &model, cancel, &builder, &sink, lease, &portable_provider, false, Some(&bound.broker), None, None,
                                            ).await;
                                        }
                                    };
                                    if !saved_policy_required && !restored_bot_grants {
                                        if let Err(error) = launch.set_workspace_roots(&workspace_roots) {
                                            return acp_failure(&error, false);
                                        }
                                    }
                                    let _app_proxy = if let Some(generation) = app_generation.as_deref() {
                                        match tokio::select! {
                                            biased;
                                            _ = &mut cancel => return cancelled(),
                                            result = app_key::bind(&mut launch, Some(generation)) => result,
                                        } {
                                            Ok(route) => Some(route),
                                            Err(error) => return ExecutionOutcome::Failed { message: error.message },
                                        }
                                    } else { None };
                                    let validate_source = |cwd: &str| pending_fork.as_ref().is_some_and(|address| {
                                        handler.acp_side_source(
                                            address, &id, &request, &portable_provider.0, &portable_provider.1,
                                        ).is_ok_and(|(source, generation)| {
                                            address["parentSessionId"] == source.thread_id
                                                && address.get("scopeGeneration") == Some(&json!(generation))
                                                && source.workspace_path == cwd
                                        })
                                    });
                                    let start = match (pending_fork.as_ref(), native_session.as_deref()) {
                                        (Some(address), _) => {
                                            let Some(parent) = address["parentSessionId"].as_str() else {
                                                return ExecutionOutcome::Failed { message: "Invalid ACP side session binding".into() };
                                            };
                                            SessionStart::Fork { parent, is_current: &validate_source }
                                        }
                                        (_, Some(session)) => SessionStart::Resume(session),
                                        _ => SessionStart::New,
                                    };
                                    handler.run_acp_turn(
                                        &id, execution_id, &request, launch, start,
                                        &model, cancel, &builder, &sink, lease, &portable_provider, restored_bot_grants, None, side_scope.as_ref(), billing.as_ref(),
                                    ).await
                                }).await;
                                (outcome, sign_in)
                            },
                            Ok(Err(error)) => (ExecutionOutcome::Failed { message: error.message }, None),
                            Err(_) => (
                                ExecutionOutcome::Failed {
                                    message: "Could not read ACP provider configuration".into(),
                                },
                                None,
                            ),
                        },
                        _ = owner_lease.revoked() => (provider_revoked(), None),
                    };
                    if !managed
                        && matches!(
                            &outcome,
                            ExecutionOutcome::Failed { message }
                                if message == super::providers::antigravity::SIGN_IN_REQUIRED_MESSAGE
                        )
                    {
                        if let Some((expected_revision, expected_generation)) = sign_in {
                            let handler = handler.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                handler.mark_antigravity_sign_in_required(
                                    &expected_revision,
                                    &expected_generation,
                                );
                            })
                            .await;
                        }
                    }
                    let outcome = match outcome {
                        ExecutionOutcome::Failed { message }
                            if message == crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN =>
                        {
                            match handler
                                .defer_automatic_input(&id, &request, execution_id)
                                .await
                            {
                                Ok(true) => {
                                    completion.transfer();
                                    return;
                                }
                                Ok(false) => ExecutionOutcome::Failed { message },
                                Err(error) => ExecutionOutcome::Failed {
                                    message: error.message,
                                },
                            }
                        }
                        outcome => outcome,
                    };
                    if matches!(outcome, ExecutionOutcome::Failed { .. }) {
                        handler.event_goal_admission_failed(&id, &request);
                    }
                    sink.settle_unsettled_subagent_blocks(&outcome);
                    let blocks = sink.finish_transcript();
                    handler
                        .finish_shell_outcome(&sink, &builder, outcome, blocks, &completion, None)
                        .await;
                    if let Some(gate) = startup.as_ref() {
                        gate.finish();
                    }
                }
            },
        ))
    }

    pub(super) fn discard_provider_sessions(&self, task: &RuntimeTaskLink) {
        let root = &task.runtime_handle;
        let stage = &root["personalPipeline"]["acp"];
        for (instance, revision) in [
            (
                root["providerInstanceId"].as_str(),
                root["providerRevision"].as_str(),
            ),
            (stage["instance"].as_str(), stage["revision"].as_str()),
        ] {
            if let (Some(instance), Some(revision)) = (instance, revision) {
                self.live_acp_sessions
                    .discard_task(instance, revision, &task.local_task_id);
            }
        }
    }
}

async fn bind_issue_mcp(
    request: &ExecutionRequest,
    launch: &mut Launch,
) -> Result<Option<crate::task_runtime::mcp_http::IssueMcpExecution>, String> {
    use crate::task_runtime::{mcp, mcp_http};

    let Some(context) = mcp::issue_execution_mcp_context(request)? else {
        return Ok(None);
    };
    mcp_http::ensure_space_mcp_http_endpoint().await?;
    let (execution, config) = mcp_http::register_issue_execution(context)?;
    let command = std::env::current_exe()
        .map_err(|_| "The Wework Issue MCP bridge executable is unavailable".to_owned())?;
    launch.add_mcp_server(McpServer {
        name: mcp::SPACE_MCP_SERVER_NAME,
        url: config.url,
        headers: config.headers,
        stdio: StdioMcpServer {
            command,
            args: vec![
                "space-mcp-server".into(),
                mcp_http::ISSUE_MCP_STDIO_MODE.into(),
            ],
            env: execution.stdio_environment(),
        },
    });
    Ok(Some(execution))
}

fn explicit_model(model: &str) -> bool {
    !model.is_empty() && model != "acp-default"
}

fn cancelled() -> ExecutionOutcome {
    ExecutionOutcome::Cancelled {
        message: "cancelled".into(),
    }
}

fn provider_revoked() -> ExecutionOutcome {
    ExecutionOutcome::Failed {
        message: "The execution tool configuration changed. Start a new conversation.".into(),
    }
}

async fn with_current_acp_binding(
    lease: &AcpSessionLease<ParkedSession>,
    active: Option<&AcpSessionLease<ParkedSession>>,
    turn: impl std::future::Future<Output = ExecutionOutcome>,
) -> ExecutionOutcome {
    tokio::select! {
        biased;
        _ = lease.revoked() => provider_revoked(),
        _ = async { if let Some(lease) = active { lease.revoked().await } }, if active.is_some() => provider_revoked(),
        outcome = turn => outcome,
    }
}

fn protected_turn(
    task: &RuntimeTaskLink,
    request: &ExecutionRequest,
) -> Option<protected::ProtectedTurn> {
    use super::super::stand_in_task_permissions::task_permission_revision;

    let handle = &task.runtime_handle;
    let revision = task_permission_revision(task)?;
    if handle["providerInstanceId"] != protected::OPENCODE
        || request.extra.get("enable_tools") == Some(&Value::Bool(false))
        || request.extra.contains_key("resource_event_keys")
        || !super::claude_turns::supports_protected_delegation(request, Some(revision))
        || (super::automatic_turns::is_automatic_input(request)
            && !super::stand_in_role_delegation::automatic_role_binding_matches(task, request))
    {
        return None;
    }
    Some(protected::ProtectedTurn {
        revision,
        cloud_reference: crate::task_runtime::runner_routing::cloud_model_reference(
            &handle[CLOUD_MODEL_KEY],
        )?,
        owner: handle["origin"]["userId"].as_i64()?,
    })
}

pub(super) fn validate_acp_execution_policy(
    request: &ExecutionRequest,
    direct_private_owner: bool,
    saved_policy_required: bool,
) -> Result<(), AppIpcError> {
    use crate::protocol::StandInPermissionMode::FullAccess;

    let extra = &request.extra;
    let private_primary_origin = request.stand_in_private_conversation
        && extra.get("origin").is_some_and(|origin| {
            super::super::util::private_stand_in_chat(origin)
                && origin["standInId"].is_null()
                && origin["sourceProvider"].is_null()
        })
        && extra.get("source").is_none_or(Value::is_null);
    let private_primary = direct_private_owner && private_primary_origin;
    let connection_event_wakeup = extra.get("standInAutomatic") != Some(&Value::Bool(true))
        && extra
            .get_array("resource_event_keys")
            .is_some_and(|keys| !keys.is_empty());
    let private_primary_event = connection_event_wakeup && private_primary_origin;
    let requires_restrictions = saved_policy_required
        || extra
            .get("runtime_permission_profile")
            .or_else(|| extra.get("runtimePermissionProfile"))
            .is_some_and(|profile| profile != CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE)
        || request
            .stand_in_task_permissions
            .is_some_and(|permissions| permissions.permission_mode != FullAccess)
        || extra.get("enable_tools") == Some(&Value::Bool(false))
        || extra.contains_key("standInSchedule")
        || crate::runtime_work::external_work_kind(request).is_some()
        || (super::automatic_turns::is_automatic_input(request) && !connection_event_wakeup)
        || (!(private_primary || private_primary_event)
            && crate::runtime_work::stand_in_requires_confirmation(request));
    if requires_restrictions {
        return Err(unsupported_acp_policy());
    }
    Ok(())
}

pub(super) fn is_manual_read_only(permissions: crate::protocol::StandInTaskPermissions) -> bool {
    use crate::protocol::{StandInCommandApproval, StandInPermissionMode};
    permissions.permission_mode == StandInPermissionMode::ReadOnly
        && matches!(
            permissions.command_approval,
            None | Some(StandInCommandApproval::Manual)
        )
}

pub(super) fn unsupported_acp_policy() -> AppIpcError {
    AppIpcError::new(
        "unsupported_execution_policy",
        "This ACP agent cannot enforce the selected workspace restrictions",
    )
}

fn is_plan_collaboration_mode(request: &ExecutionRequest) -> bool {
    request
        .extra
        .get_str("collaborationMode")
        .is_some_and(|mode| mode == "plan")
}

fn acp_approval_mode(
    personal_full_access: bool,
    request: &ExecutionRequest,
) -> wegent_acp_harness::ApprovalMode {
    if is_plan_collaboration_mode(request) {
        return wegent_acp_harness::ApprovalMode::Plan;
    }
    if !personal_full_access {
        return wegent_acp_harness::ApprovalMode::Default;
    }
    match crate::agents::codex_full_access_command_approval(request) {
        Some("ai") => wegent_acp_harness::ApprovalMode::AutoReview,
        _ => wegent_acp_harness::ApprovalMode::WorkspaceEdits,
    }
}

const ANTIGRAVITY_WEWORK_SWARM_PROMPT: &str = "\
You are running inside Wework, which does not have the Antigravity CLI swarm board UI.\n\
- Do not spawn `narrator` or `monitor` helper workers.\n\
- Do not include CLI-only swarm board commands, shortcuts (such as `Run /swarm board` or `alt+s`), or `sidecar://` links in your reply.";

fn has_swarm_slash_prefix(text: &str) -> bool {
    let trimmed = text.trim_start();
    let Some(prefix) = trimmed.get(..6) else {
        return false;
    };
    prefix.eq_ignore_ascii_case("/swarm")
        && trimmed[6..].chars().next().is_none_or(char::is_whitespace)
}

fn is_swarm_slash_prompt(prompt: &Value) -> bool {
    match prompt {
        Value::String(text) => has_swarm_slash_prefix(text),
        Value::Array(items) => {
            let mut chars = items
                .iter()
                .filter_map(|item| {
                    item.get("text")
                        .or_else(|| item.get("content"))
                        .and_then(Value::as_str)
                })
                .flat_map(str::chars)
                .skip_while(|ch| ch.is_whitespace());
            for expected in "/swarm".chars() {
                if !chars
                    .next()
                    .is_some_and(|ch| ch.eq_ignore_ascii_case(&expected))
                {
                    return false;
                }
            }
            chars.next().is_none_or(char::is_whitespace)
        }
        _ => false,
    }
}

fn acp_session_system_prompt_append(
    system_prompt: &str,
    prompt: &Value,
    antigravity: bool,
) -> Option<String> {
    let mut parts = Vec::new();
    let trimmed = system_prompt.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed);
    }
    if antigravity && is_swarm_slash_prompt(prompt) {
        parts.push(ANTIGRAVITY_WEWORK_SWARM_PROMPT);
    }
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

fn compose_acp_prompt_text(
    user_text: String,
    system_prompt: &str,
    system_prompt_appended: bool,
    turn_context: &[Option<&str>],
    side_boundary: bool,
) -> String {
    let mut context_parts = Vec::new();
    if side_boundary {
        context_parts.push(crate::agents::SIDE_BOUNDARY_PROMPT);
    }
    if !system_prompt_appended && !system_prompt.is_empty() {
        context_parts.push(system_prompt);
    }
    context_parts.extend(
        turn_context
            .iter()
            .copied()
            .flatten()
            .filter(|s| !s.is_empty()),
    );
    if context_parts.is_empty() {
        return user_text;
    }
    let context = context_parts.join("\n\n");
    let trimmed_user = user_text.trim_start();
    if trimmed_user.starts_with('/') {
        format!("{trimmed_user}\n\n{context}")
    } else {
        format!("{context}\n\n{user_text}")
    }
}

fn acp_failure(error: &wegent_acp_harness::AcpError, antigravity: bool) -> ExecutionOutcome {
    if let Some(outcome) = antigravity::authentication_failure(error, antigravity) {
        return outcome;
    }
    ExecutionOutcome::Failed {
        message: crate::agents::redact_diagnostic_text(&error.to_string()),
    }
}

#[path = "acp_turns/projection.rs"]
mod projection;
use projection::{
    acp_update_confirms_prompt_started, project_context_usage, project_update, Projection,
};

#[cfg(test)]
#[path = "acp_turns/policy_tests.rs"]
mod policy_tests;
