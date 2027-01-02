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
use tokio::{sync::mpsc, task::JoinSet};
use wegent_protocol::JsonFields;
#[path = "acp_turns/launch.rs"]
mod launch;
#[path = "../opencode/protected.rs"]
mod protected;
pub(super) use protected::save_model_binding;
pub(super) use protected::{
    CLOUD_MODEL_KEY, OPENCODE as PROTECTED_OPENCODE, SESSION_KEY as PROTECTED_SESSION_KEY,
};

use wegent_acp_harness::{
    AcpSession, Control, Event, Launch, McpServer, PermissionOption, PromptStage, SessionStart,
    StdioMcpServer,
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
                                        handler.antigravity_side_source(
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

    #[allow(clippy::too_many_arguments)]
    async fn run_acp_turn(
        &self,
        id: &str,
        execution_id: u64,
        request: &ExecutionRequest,
        mut launch: Launch,
        start: SessionStart<'_>,
        model: &str,
        mut cancel: oneshot::Receiver<()>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
        lease: &AcpSessionLease<ParkedSession>,
        portable_provider: &(String, String),
        restored_bot_grants: bool,
        protected_broker: Option<&crate::task_runtime::mcp_http::HostedCommandExecution>,
        side_scope: Option<&Value>,
        billing: Option<&app_key::turn::Billing>,
    ) -> ExecutionOutcome {
        let scope_changed = || {
            side_scope.is_some_and(|expected| {
                let Ok(scope) = self.portable_scope.lock() else {
                    return true;
                };
                match scope.as_ref() {
                    Some((_, generation)) => expected.as_str() != Some(generation.as_str()),
                    None => !expected.is_null(),
                }
            })
        };
        let source_changed = || ExecutionOutcome::Failed {
            message: wegent_acp_harness::AcpError::ForkSourceChanged.to_string(),
        };
        if scope_changed() {
            return source_changed();
        }
        let trace_stage = antigravity::turn_observer(id, launch.is_antigravity());
        trace_stage("prepare");
        let managed =
            launch.is_antigravity() && portable_provider.1 == antigravity_catalog::MANAGED_REVISION;
        let catalog_model = launch.is_antigravity()
            && matches!(
                request.model_config["wework_model_kind"].as_str(),
                Some("model-interface" | "cloud")
            );
        if managed != catalog_model {
            return ExecutionOutcome::Failed {
                message: "Start a new conversation to switch between Antigravity and Wework model profiles".into(),
            };
        }
        if let Err(message) = self.validate_project_coordinator_request(request).await {
            return ExecutionOutcome::Failed { message };
        }
        if protected_broker.is_none() && super::automatic_turns::is_automatic_input(request) {
            if let Some(admit) = self.automatic_input_admission(id, request) {
                if let Err(message) = admit() {
                    return if message == CODEX_APP_SERVER_TURN_CANCELLED {
                        cancelled()
                    } else {
                        ExecutionOutcome::Failed { message }
                    };
                }
            }
        }
        let app_key = launch.uses_gemini_proxy();
        let _model_proxy = if managed {
            match antigravity_catalog::bind(&mut launch, id, &request.model_config).await {
                Ok(proxy) => {
                    trace_stage("model_proxy_ready");
                    Some(proxy)
                }
                Err(message) => return ExecutionOutcome::Failed { message },
            }
        } else {
            None
        };
        let model = if managed {
            antigravity_catalog::GATEWAY_MODEL_ID
        } else {
            model
        };
        let issue_mcp = match tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            result = bind_issue_mcp(request, &mut launch) => result,
        } {
            Ok(lease) => lease,
            Err(message) => return ExecutionOutcome::Failed { message },
        };
        if protected_broker.is_some() && issue_mcp.is_some() {
            return ExecutionOutcome::Failed {
                message: "Protected OpenCode requires the dedicated command tool".into(),
            };
        }
        let bot_mcp = if restored_bot_grants {
            match acp_tools::bind_bot(request, &mut launch) {
                Ok(bound) => bound,
                Err(message) => return ExecutionOutcome::Failed { message },
            }
        } else {
            false
        };
        let skills = if restored_bot_grants {
            match tokio::select! {
                biased;
                _ = &mut cancel => return cancelled(),
                result = crate::agents::runtime_capabilities::stage_acp_bot_skills(request) => result,
            } {
                Ok(skills) => skills,
                Err(message) => return ExecutionOutcome::Failed { message },
            }
        } else {
            None
        };
        let scoped_capabilities =
            issue_mcp.is_some() || protected_broker.is_some() || bot_mcp || skills.is_some();
        let personal_full_access = launch.is_antigravity()
            && !scoped_capabilities
            && request.stand_in_task_permissions.is_none()
            && !crate::runtime_work::stand_in_requires_confirmation(request)
            && !restored_bot_grants
            && !crate::workbench_control::restricted_request(request)
            && crate::agents::codex_has_full_access(request);
        let tools = if personal_full_access {
            match acp_tools::bind(request, &mut launch).await {
                Ok(tools) => Some(tools),
                Err(message) => return ExecutionOutcome::Failed { message },
            }
        } else if launch.is_antigravity() && protected_broker.is_none() {
            match acp_tools::bind_scoped_control(request, &mut launch).await {
                Ok(tools) => tools,
                Err(message) => return ExecutionOutcome::Failed { message },
            }
        } else {
            None
        };
        trace_stage("open_session");
        let session_id = match start {
            SessionStart::Resume(id) => Some(id),
            _ => None,
        };
        if let Some(billing) = billing.filter(|billing| billing.switched()) {
            let source = match start {
                SessionStart::Fork { parent, is_current } => {
                    if !launch.cwd.to_str().is_some_and(is_current) {
                        return source_changed();
                    }
                    Some(parent)
                }
                _ => session_id,
            };
            if let Some(source) = source {
                if let Err(message) = billing.share(source, false).await {
                    return ExecutionOutcome::Failed {
                        message: message.into(),
                    };
                }
            }
        }
        let session_system_prompt = acp_session_system_prompt_append(
            &request.system_prompt,
            &request.prompt,
            launch.is_antigravity(),
        );
        if let Some(append) = session_system_prompt.clone() {
            launch.set_system_prompt_append(append);
        }
        let initialize = async {
            let cached = protected_broker.is_none().then(|| lease.take(id)).flatten();
            let mut session = match cached.filter(|(session, _)| {
                !scoped_capabilities
                    && Some(session.session_id()) == session_id
                    && session.can_reuse_for(&launch)
            }) {
                Some((session, _)) => session,
                None => AcpSession::open(&launch, start).await?,
            };
            trace_stage("session_ready");
            if protected_broker.is_none() && explicit_model(model) {
                if launch.model_list_method.is_some() {
                    session.select_pinned_model(model).await?;
                } else {
                    session.select_model(model).await?;
                }
            }
            let approval_mode = acp_approval_mode(personal_full_access, request);
            session.configure_approval_mode(approval_mode).await?;
            trace_stage("model_ready");
            Ok::<_, wegent_acp_harness::AcpError>(session)
        };
        let mut session = match tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            result = initialize => result
        } {
            Ok(session) => session,
            Err(error) => return acp_failure(&error, launch.is_antigravity() && !app_key),
        };
        if !self.is_current_local_task_execution(id, execution_id) {
            return cancelled();
        }
        let can_park = !app_key
            && !billing.is_some_and(app_key::turn::Billing::switched)
            && !scoped_capabilities
            && !session.can_resume();
        let contexts = if can_park {
            tools.as_ref().and_then(|tools| tools.reserve_contexts())
        } else {
            None
        };
        if let Some(broker) = protected_broker {
            let discovery = tokio::select! {
                biased;
                _ = &mut cancel => return cancelled(),
                result = broker.wait_for_tool_discovery() => result,
            };
            if let Err(message) = discovery {
                return ExecutionOutcome::Failed { message };
            }
        }
        let handoff_first_turn =
            request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA) == Some(&Value::Bool(true));
        let session_binding = |session: &AcpSession| {
            json!({
                "sessionId": session.session_id(),
                // A resumed session can reuse both client and command IDs.
                "turnGeneration": uuid::Uuid::new_v4().to_string(),
                "modelId": model,
                "availableCommands": super::providers::native_commands_from_metadata(session.session_metadata()),
            })
        };
        let mut boundary_receipt = None;
        if let Some(billing) = billing.filter(|_| session_id.is_none()) {
            if let Err(message) = billing.share(session.session_id(), true).await {
                return ExecutionOutcome::Failed {
                    message: message.into(),
                };
            }
        }
        if scope_changed() {
            return source_changed();
        }
        // A handoff must leave no resumable session behind if its first prompt fails.
        if handoff_first_turn {
            let Some((segment, _)) = super::providers::handoff_launch(request) else {
                return cancelled();
            };
            if protected_broker.is_some()
                || !self.is_current_local_task_execution(id, execution_id)
                || self.store.read_task(id, |task| {
                    task.active_segment_id.as_deref() == Some(segment)
                        && task.runtime_handle["providerInstanceId"] == portable_provider.0
                        && task.runtime_handle["providerRevision"] == portable_provider.1
                        && acp_stage(task, request).is_ok()
                }) != Some(true)
            {
                return cancelled();
            }
        } else {
            let mut current_stage = false;
            let saved = self
                .with_current_local_task_execution(id, execution_id, || {
                    self.store.update_task_metadata(id, |task| {
                        current_stage = if protected_broker.is_some() {
                            task.runtime_handle[protected::SESSION_KEY] =
                                json!(session.session_id());
                            true
                        } else {
                            let previous = &task.runtime_handle["executorSession"];
                            let pending_boundary = matches!(start, SessionStart::Fork { .. })
                                || (task.ephemeral
                                    && previous["sessionId"] == session.session_id()
                                    && previous["pendingSideBoundary"].is_string());
                            let mut binding = session_binding(&session);
                            boundary_receipt =
                                pending_boundary.then(|| uuid::Uuid::new_v4().to_string());
                            if let Some(receipt) = &boundary_receipt {
                                binding["pendingSideBoundary"] = json!(receipt);
                                binding["pendingSideScope"] = json!(side_scope);
                            }
                            update_acp_stage_session(task, request, binding)
                        };
                    })
                })
                .flatten();
            if !current_stage || saved.is_none() {
                return ExecutionOutcome::Failed {
                    message: "Could not persist the ACP session".to_owned(),
                };
            }
        }

        let request = tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            request = crate::agents::runtime_capabilities::runtime_attachment_prompt(request.clone()) => request,
        };
        let handoff_context =
            crate::runtime_work::api_context::portable_handoff_context(&request.extra);
        let text = compose_acp_prompt_text(
            prompt_text(&request.prompt),
            session_system_prompt.as_deref().unwrap_or(""),
            session.system_prompt_appended(),
            &[
                handoff_context,
                skills.as_ref().map(|skills| skills.context.as_str()),
                (!managed && wegent_model_proxy::away_mode::enabled())
                    .then_some(wegent_model_proxy::away_mode::INSTRUCTIONS),
            ],
            boundary_receipt.is_some(),
        );
        let (control, actions) = mpsc::channel(16);
        let mut output = String::new();
        let mut output_offset = 0;
        let mut tool_calls = BTreeMap::new();
        let mut approvals = JoinSet::new();
        let mut commands_updated = false;
        if let Some(billing) = billing {
            tokio::select! {
                biased;
                _ = &mut cancel => return cancelled(),
                result = billing.check() => if let Err(message) = result {
                    return ExecutionOutcome::Failed { message: message.into() };
                },
            }
        }
        if !matches!(cancel.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            return cancelled();
        }
        let actual_session = session.session_id();
        let lineage = json!([portable_provider.0, portable_provider.1, actual_session]).to_string();
        // Defer binding `native_session_id` and portable lineage on handoff Turn 1 until
        // the prompt completes (or waits for user input), using the `pending_first_turn`
        // continuation path (`session = None`) so failed/cancelled Turn 1 stays recoverable.
        let delivery_session = if handoff_first_turn {
            None
        } else {
            (session_id == Some(actual_session)).then_some(lineage.as_str())
        };
        if super::automatic_turns::is_automatic_input(&request) {
            if protected_broker.is_some() {
                if let Err(error) =
                    self.validate_automatic_role_launch(id, &request, sink.permission_revision())
                {
                    return ExecutionOutcome::Failed {
                        message: error.message,
                    };
                }
            }
            if let Some(admit) = self.automatic_input_admission(id, &request) {
                if let Err(message) = admit() {
                    return if message == CODEX_APP_SERVER_TURN_CANCELLED {
                        cancelled()
                    } else {
                        ExecutionOutcome::Failed { message }
                    };
                }
            }
            if protected_broker.is_none() {
                if let Err(message) = self.admit_claude_event_goal(id, &request).await {
                    if message != crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN {
                        self.event_goal_admission_failed(id, &request);
                    }
                    return ExecutionOutcome::Failed { message };
                }
            }
        }
        if protected_broker.is_none()
            && self
                .store
                .bind_initial_portable_session(id, &request.subtask_id, &lineage)
                .and_then(|()| {
                    self.deliver_portable_shell_input(id, &request.subtask_id, delivery_session)
                })
                .is_err()
        {
            return ExecutionOutcome::Failed {
                message: "Could not record ACP input provenance".to_owned(),
            };
        }
        trace_stage("prompt");
        let prompt_started = std::time::Instant::now();
        let mut permission_count = 0usize;
        let mut sequence_started = false;
        // The provider can stop responding during cancellation. Acknowledge delivery
        // on the first real response, before presenting output or asking for approval.
        let side_session = boundary_receipt
            .as_ref()
            .map(|_| session.session_id().to_owned());
        let mut acknowledge_boundary = || {
            let (Some(expected), Some(receipt)) =
                (side_session.as_deref(), boundary_receipt.as_deref())
            else {
                return;
            };
            if !self.is_current_local_task_execution(id, execution_id) {
                return;
            }
            // A new delivery in the same session gets a fresh receipt. Check it in the
            // store transaction rather than holding the shared execution lock during I/O.
            let mut cleared = false;
            let saved = self.store.update_task_metadata(id, |task| {
                let binding = &mut task.runtime_handle["executorSession"];
                cleared =
                    binding["sessionId"] == expected && binding["pendingSideBoundary"] == receipt;
                if cleared {
                    let binding = binding.as_object_mut().expect("session binding");
                    binding.remove("pendingSideBoundary");
                    binding.remove("pendingSideScope");
                }
            });
            if cleared && saved.is_some() {
                boundary_receipt = None;
            }
        };

        let mut subagent_observer = antigravity::subagent_observer::SubagentObserver::new(
            antigravity::subagent_observer::brain_root_from_launch(&launch),
            actual_session,
        );
        let finish_deadline = || tokio::time::Instant::now() + Duration::from_secs(2);
        let (result, stopped_by_owner, deadline) = {
            if scope_changed() {
                return source_changed();
            }
            let prompt = session.prompt(
                vec![json!({"type": "text", "text": text})],
                actions,
                |event| match event {
                    Event::PromptStage(stage) => trace_stage(match stage {
                        PromptStage::Sent => "prompt_sent",
                        PromptStage::FirstFrame => "prompt_first_frame",
                        PromptStage::FirstAssistantText => "prompt_first_assistant_text",
                    }),
                    Event::Update(update) => {
                        if !sequence_started && acp_update_confirms_prompt_started(&update) {
                            acknowledge_boundary();
                            sequence_started = true;
                            self.record_sequence_shell_started(id, &request, execution_id);
                        }
                        if update["sessionUpdate"] == "available_commands_update"
                            && update["availableCommands"].is_array()
                        {
                            commands_updated = true;
                        }
                        if subagent_observer.handle_acp_update(&update, builder, sink) {
                            return;
                        }
                        project_update(
                            &update,
                            builder,
                            sink,
                            &mut output,
                            &mut output_offset,
                            &mut tool_calls,
                        )
                    }
                    Event::Elicitation { request_id, params } => {
                        acknowledge_boundary();
                        if !sequence_started {
                            sequence_started = true;
                            self.record_sequence_shell_started(id, &request, execution_id);
                        }
                        while approvals.try_join_next().is_some() {}
                        let sink = sink.clone();
                        let control = control.clone();
                        let revocation = lease.revocation();
                        approvals.spawn(async move {
                            let id = format!("acp-{execution_id}-{request_id}");
                            let result = sink.elicit_form(id, params, revocation).await;
                            let _ = control
                                .send(Control::Elicitation { request_id, result })
                                .await;
                        });
                    }
                    Event::Permission {
                        request_id,
                        tool_call,
                        options,
                        approval_metadata,
                    } => {
                        if permission_count == 0 {
                            acknowledge_boundary();
                        }
                        permission_count += 1;
                        if let Some(meta) = approval_metadata.as_ref() {
                            log_executor_event(
                                "ACP permission metadata",
                                &[
                                    ("task_id", id.to_owned()),
                                    ("execution_id", execution_id.to_string()),
                                    (
                                        "decision",
                                        antigravity::diagnostic_id(
                                            meta.decision.as_deref().unwrap_or_default(),
                                        ),
                                    ),
                                    (
                                        "mode",
                                        antigravity::diagnostic_id(
                                            meta.mode.as_deref().unwrap_or_default(),
                                        ),
                                    ),
                                    (
                                        "trigger_type",
                                        antigravity::diagnostic_id(
                                            meta.trigger_type.as_deref().unwrap_or_default(),
                                        ),
                                    ),
                                ],
                            );
                        }
                        if protected_broker.is_some() {
                            let _ = control.try_send(Control::Dismiss { request_id });
                            return;
                        }
                        if !sequence_started {
                            sequence_started = true;
                            self.record_sequence_shell_started(id, &request, execution_id);
                        }
                        while approvals.try_join_next().is_some() {}
                        let sink = sink.clone();
                        let control = control.clone();
                        let revocation = lease.revocation();
                        let approval_id = format!("acp-{execution_id}-{request_id}");
                        let handler = self.clone();
                        let task_id = id.to_owned();
                        let automatic = tools
                            .as_ref()
                            .is_some_and(|tools| tools.approves(&tool_call));
                        approvals.spawn(async move {
                            let allow_once =
                                options.iter().any(|option| option.kind == "allow_once");
                            let allowed = if automatic && allow_once {
                                !*revocation.borrow()
                                    && handler.is_local_task_execution_accepting_notifications(
                                        &task_id,
                                        execution_id,
                                    )
                            } else {
                                sink.decide_acp(
                                    approval_id,
                                    tool_call,
                                    allow_once,
                                    Some(revocation),
                                )
                                .await
                            };
                            let decision = permission_decision(request_id, allowed, options);
                            let _ = control.send(decision).await;
                        });
                    }
                    Event::InputSettled { .. } => {}
                },
            );
            tokio::pin!(prompt);
            tokio::select! {
                biased;
                _ = &mut cancel => {
                    if protected_broker.is_some() {
                        return cancelled();
                    }
                    let _ = control.try_send(Control::Cancel);
                    // Acknowledging cancellation and flushing the transcript share one budget.
                    let deadline = finish_deadline();
                    (tokio::time::timeout_at(deadline, &mut prompt).await, true, deadline)
                }
                result = &mut prompt => (Ok(result), false, finish_deadline()),
            }
        };
        let Ok(result) = result else {
            let outcome = cancelled();
            subagent_observer.finish(&outcome, sink).await;
            return outcome;
        };
        if !can_park && result.is_ok() {
            if let Err(error) = session
                .close_for_resume(deadline, |update| {
                    project_context_usage(update, builder, sink)
                })
                .await
            {
                // A close failure must not cause a completed prompt to be retried.
                log_executor_event(
                    "ACP session close failed",
                    &[
                        ("task_id", id.to_owned()),
                        ("execution_id", execution_id.to_string()),
                        (
                            "error",
                            crate::agents::redact_diagnostic_text(&error.to_string()),
                        ),
                    ],
                );
            }
        }
        let outcome = if stopped_by_owner {
            cancelled()
        } else {
            match &result {
                Ok(outcome) if outcome.stop_reason == "cancelled" => cancelled(),
                Ok(outcome)
                    if matches!(
                        outcome.stop_reason.as_str(),
                        "end_turn" | "max_tokens" | "max_turn_requests"
                    ) =>
                {
                    ExecutionOutcome::Completed {
                        content: std::mem::take(&mut output),
                    }
                }
                Ok(_) => ExecutionOutcome::Failed {
                    message: "ACP agent ended the turn without completing it".into(),
                },
                Err(error) => acp_failure(error, launch.is_antigravity() && !app_key),
            }
        };
        let outcome = if launch.is_antigravity() && !stopped_by_owner {
            let settled = antigravity::TurnDiagnostics {
                task_id: id,
                execution_id,
                model,
                managed,
                resumed: session_id.is_some(),
                tools: tool_calls.len(),
                permissions: permission_count,
                elapsed: prompt_started.elapsed(),
            }
            .settle(
                &session,
                &result,
                outcome,
                permission_count > 0 && sink.approval_expired(),
                &mut output,
            );
            sink.retain_interrupted_reply(output);
            settled
        } else {
            outcome
        };
        subagent_observer.finish(&outcome, sink).await;
        trace_stage(match outcome {
            ExecutionOutcome::Completed { .. } => "prompt_finished",
            ExecutionOutcome::Cancelled { .. } => "prompt_cancelled",
            _ => "prompt_failed",
        });
        if sequence_started
            || permission_count > 0
            || matches!(outcome, ExecutionOutcome::Completed { .. })
        {
            acknowledge_boundary();
            if boundary_receipt.is_some() {
                return ExecutionOutcome::Failed {
                    message: "Could not persist ACP side prompt delivery".into(),
                };
            }
        }
        let session_ready = self.is_current_local_task_execution(id, execution_id)
            && matches!(
                outcome,
                ExecutionOutcome::Completed { .. } | ExecutionOutcome::WaitingForUserInput { .. }
            );
        if handoff_first_turn {
            if session_ready {
                sink.stage_acp_handoff_session(session_binding(&session), lineage);
            }
        } else if protected_broker.is_none() && commands_updated {
            let commands =
                super::providers::native_commands_from_metadata(session.session_metadata());
            self.with_current_local_task_execution(id, execution_id, || {
                self.store.update_task_metadata(id, |task| {
                    let session_state = match acp_stage(task, &request) {
                        Ok(Some(stage)) => &stage["session"],
                        Ok(None) => &task.runtime_handle["executorSession"],
                        Err(_) => return,
                    };
                    if session_state["sessionId"] == session.session_id() {
                        let mut next = session_state.clone();
                        next["availableCommands"] = json!(commands);
                        update_acp_stage_session(task, &request, next);
                    }
                });
            });
        }
        if can_park && result.is_ok() && (!handoff_first_turn || session_ready) {
            lease.park_if(id, (session, contexts), || {
                self.store
                    .read_loaded_task(id, |task| {
                        task.status != "archived" && acp_stage(task, &request).is_ok()
                    })
                    .unwrap_or(false)
            });
        }
        outcome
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

fn permission_decision(request_id: u64, allowed: bool, options: Vec<PermissionOption>) -> Control {
    let kind = if allowed { "allow_once" } else { "reject_once" };
    match options.into_iter().find(|option| option.kind == kind) {
        Some(option) => Control::Approve {
            request_id,
            option_id: option.option_id,
        },
        None => Control::Dismiss { request_id },
    }
}

fn acp_update_confirms_prompt_started(update: &Value) -> bool {
    let value = match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk" | "agent_thought_chunk") => &update["content"]["text"],
        Some("tool_call") => &update["toolCallId"],
        _ => return false,
    };
    value.as_str().is_some_and(|value| !value.is_empty())
}

#[derive(Default)]
struct AcpToolCallState {
    input: Value,
    output: Option<String>,
}

fn project_context_usage(
    update: &Value,
    builder: &ResponsesEventBuilder,
    sink: &ShellRuntimeEventSink,
) {
    // ACP reports the occupied part of the current context window.
    if let (Some(used), Some(size)) = (update["used"].as_u64(), update["size"].as_u64()) {
        if size > 0 {
            drop(sink.send(builder.envelope(
                "thread/tokenUsage/updated",
                json!({"tokenUsage": {"totalTokens": used, "modelContextWindow": size}}),
            )));
        }
    }
}

fn project_update(
    update: &Value,
    builder: &ResponsesEventBuilder,
    sink: &ShellRuntimeEventSink,
    output: &mut String,
    output_offset: &mut usize,
    tool_calls: &mut BTreeMap<String, AcpToolCallState>,
) {
    match update["sessionUpdate"].as_str() {
        Some("usage_update") => project_context_usage(update, builder, sink),
        Some("agent_message_chunk") => {
            if let Some(text) = update["content"]["text"].as_str() {
                output.push_str(text);
                drop(sink.send(builder.response_text_delta(text, *output_offset)));
                // The renderer applies offsets to JavaScript strings.
                *output_offset += text.encode_utf16().count();
            }
        }
        Some("agent_thought_chunk") => {
            if let Some(text) = update["content"]["text"].as_str() {
                drop(sink.send(builder.response_reasoning_delta(text)));
            }
        }
        Some("tool_call" | "tool_call_update") => {
            let Some(id) = update["toolCallId"].as_str() else {
                return;
            };
            let raw_input = acp_tool_input(update);
            let extracted_output = acp_tool_output(update);
            let (created, state) = match tool_calls.entry(id.to_owned()) {
                Entry::Vacant(tool) => (
                    true,
                    tool.insert(AcpToolCallState {
                        input: raw_input.cloned().unwrap_or(Value::Null),
                        output: extracted_output,
                    }),
                ),
                Entry::Occupied(tool) => {
                    let state = tool.into_mut();
                    if let Some(raw_input) = raw_input {
                        state.input = raw_input.clone();
                    }
                    if let Some(extracted_output) = extracted_output {
                        state.output = Some(extracted_output);
                    }
                    (false, state)
                }
            };
            if created {
                let tool_name = acp_tool_name(update);
                drop(sink.send(builder.response_tool_block_created(
                    id,
                    tool_name,
                    &state.input,
                    None,
                )));
            }
            if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                drop(sink.send(builder.response_tool_block_updated(
                    id,
                    &state.input,
                    state.output.as_deref(),
                    update["status"] == "failed",
                    None,
                )));
            }
        }
        _ => {}
    }
}

fn is_acp_web_search_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("web_search")
        || name.eq_ignore_ascii_case("search_web")
        || name.eq_ignore_ascii_case("websearch")
}

fn acp_tool_name(update: &Value) -> &str {
    if update["name"].as_str().is_some_and(is_acp_web_search_name)
        || update["title"].as_str().is_some_and(is_acp_web_search_name)
    {
        return "web_search";
    }
    update["title"]
        .as_str()
        .or_else(|| update["name"].as_str())
        .or_else(|| update["kind"].as_str())
        .unwrap_or("Tool")
}

fn acp_tool_input(update: &Value) -> Option<&Value> {
    update
        .get("rawInput")
        .filter(|value| !value.is_null())
        .or_else(|| update.get("args").filter(|value| !value.is_null()))
}

fn acp_tool_output(update: &Value) -> Option<String> {
    if let Some(raw_output) = update.get("rawOutput").filter(|value| !value.is_null()) {
        if let Some(text) = raw_output.as_str() {
            if !text.is_empty() {
                return Some(text.to_owned());
            }
        } else if !is_empty_json_container(raw_output) {
            if let Ok(serialized) = serde_json::to_string_pretty(raw_output) {
                return Some(serialized);
            }
        }
    }
    acp_content_text(update.get("content")?)
}

fn is_empty_json_container(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    }
}

fn acp_content_text(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return (!text.is_empty()).then(|| text.to_owned());
    }
    if let Some(text) = content_item_text(content) {
        return Some(text.to_owned());
    }
    let items = content.as_array()?;
    let mut parts = Vec::new();
    for item in items {
        if let Some(text) = content_item_text(item) {
            parts.push(text);
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn content_item_text(item: &Value) -> Option<&str> {
    item["content"]["text"]
        .as_str()
        .or_else(|| item["text"].as_str())
        .filter(|text| !text.is_empty())
}

#[cfg(test)]
#[path = "acp_turns/policy_tests.rs"]
mod policy_tests;
