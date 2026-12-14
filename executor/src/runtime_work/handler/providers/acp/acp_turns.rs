// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::providers::antigravity::catalog as antigravity_catalog;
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
#[path = "../opencode/protected.rs"]
mod protected;
pub(super) use protected::save_model_binding;
pub(super) use protected::{
    CLOUD_MODEL_KEY, OPENCODE as PROTECTED_OPENCODE, SESSION_KEY as PROTECTED_SESSION_KEY,
};

use wegent_acp_harness::{
    AcpSession, Control, Event, Launch, McpServer, PermissionOption, PromptStage, StdioMcpServer,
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

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_acp_shell(
        &self,
        turn: SpawnTurnRequest,
        startup: Option<Arc<RestoreStartupGate>>,
        direct_private_owner: bool,
        restored_bot_grants: bool,
    ) -> Result<PreparedShell<'_>, AppIpcError> {
        let (
            instance_id,
            revision,
            workspace_path,
            native_session,
            saved_policy_required,
            protected,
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
                Ok::<_, AppIpcError>((
                    instance,
                    revision,
                    task.workspace_path.clone(),
                    string_field(session, "sessionId"),
                    super::super::stand_in_task_permissions::task_permission_state(task).1
                        || !task.runtime_handle[CLOUD_MODEL_KEY].is_null()
                        || !task.runtime_handle[protected::SESSION_KEY].is_null(),
                    stage
                        .is_none()
                        .then(|| protected_turn(task, &turn.request))
                        .flatten(),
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
        let owner = turn.reservation_owner();
        let id = turn.local_task_id;
        let request = turn.request;
        if protected.is_none() {
            if instance_id == protected::OPENCODE
                && saved_policy_required
                && super::automatic_turns::is_automatic_input(&request)
                && super::turns::StandInPermissionSource::from_queued_request(&request)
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
            validate_acp_execution_policy(&request, direct_private_owner, saved_policy_required)?;
        }
        let command = request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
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
                    let lease = handler.live_acp_sessions.acquire(&instance_id, &revision);
                    let portable_provider = (instance_id.clone(), revision.clone());
                    let managed = instance_id == super::acp_providers::ANTIGRAVITY_ID
                        && revision == antigravity_catalog::MANAGED_REVISION;
                    let resolve_launch = tokio::task::spawn_blocking({
                        let handler = handler.clone();
                        move || {
                            let resolved = if managed {
                                handler
                                    .managed_antigravity_provider()
                                    .map(|provider| (provider, None))
                            } else {
                                handler
                                    .resolve_acp_provider_with_generation(&instance_id)
                                    .map(|(provider, generation)| (provider, Some(generation)))
                            };
                            if resolved
                                .as_ref()
                                .is_err_and(|error| error.code == "provider_unavailable")
                            {
                                handler
                                    .live_acp_sessions
                                    .invalidate(&instance_id, &revision);
                            }
                            let (provider, generation) = resolved?;
                            if !managed && revision != provider.revision() {
                                handler
                                    .live_acp_sessions
                                    .invalidate(&instance_id, &revision);
                                return Err(AppIpcError::new(
                                    "provider_binding_changed",
                                    "The execution tool configuration changed. Start a new conversation.",
                                ));
                            }
                            Ok((provider.launch(PathBuf::from(workspace_path)), generation))
                        }
                    });
                    let (outcome, resolved_generation) = tokio::select! {
                        biased;
                        _ = &mut cancel => (cancelled(), None),
                        result = resolve_launch => match result {
                            Ok(Ok((launch, resolved_generation))) => (
                                with_current_acp_binding(&lease, async {
                                    if let Some(protected) = protected.as_ref() {
                                        drop(lease.take(&id));
                                        let bound = tokio::select! {
                                            biased;
                                            _ = &mut cancel => return cancelled(),
                                            result = handler.bind_protected_opencode(
                                                &id, execution_id, &portable_provider.1, protected, &sink, &request,
                                            ) => match result {
                                                Ok(bound) => bound,
                                                Err(message) => return ExecutionOutcome::Failed { message },
                                            },
                                        };
                                        return handler.run_acp_turn(
                                            &id, execution_id, &request, bound.launch, bound.native_session.as_deref(),
                                            &model, cancel, &builder, &sink, &lease, &portable_provider, false, Some(&bound.broker),
                                        ).await;
                                    }
                                    handler.run_acp_turn(
                                        &id, execution_id, &request, launch, native_session.as_deref(),
                                        &model, cancel, &builder, &sink, &lease, &portable_provider, restored_bot_grants, None,
                                    ).await
                                }).await,
                                resolved_generation,
                            ),
                            Ok(Err(error)) => (ExecutionOutcome::Failed { message: error.message }, None),
                            Err(_) => (
                                ExecutionOutcome::Failed {
                                    message: "Could not read ACP provider configuration".into(),
                                },
                                None,
                            ),
                        },
                        _ = lease.revoked() => (provider_revoked(), None),
                    };
                    if !managed
                        && portable_provider.0 == super::acp_providers::ANTIGRAVITY_ID
                        && matches!(
                            &outcome,
                            ExecutionOutcome::Failed { message }
                                if message == super::providers::antigravity::SIGN_IN_REQUIRED_MESSAGE
                        )
                    {
                        if let Some(expected_generation) = resolved_generation {
                            let handler = handler.clone();
                            let expected_revision = portable_provider.1.clone();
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
        session_id: Option<&str>,
        model: &str,
        mut cancel: oneshot::Receiver<()>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
        lease: &AcpSessionLease<ParkedSession>,
        portable_provider: &(String, String),
        restored_bot_grants: bool,
        protected_broker: Option<&crate::task_runtime::mcp_http::HostedCommandExecution>,
    ) -> ExecutionOutcome {
        let trace_stage = super::providers::antigravity::turn_observer(id, launch.is_antigravity());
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
        let _managed_proxy = if managed {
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
        } else {
            None
        };
        trace_stage("open_session");
        let initialize = async {
            let cached = protected_broker.is_none().then(|| lease.take(id)).flatten();
            let mut session = match cached.filter(|(session, _)| {
                !scoped_capabilities
                    && Some(session.session_id()) == session_id
                    && session.can_reuse_for(&launch)
            }) {
                Some((session, _)) => session,
                None => AcpSession::launch(&launch, session_id).await?,
            };
            trace_stage("session_ready");
            if protected_broker.is_none() && !model.is_empty() && model != "acp-default" {
                session.select_model(model).await?;
            }
            session
                .configure_antigravity_edits(personal_full_access)
                .await?;
            trace_stage("model_ready");
            Ok::<_, wegent_acp_harness::AcpError>(session)
        };
        let mut session = match tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            result = initialize => result
        } {
            Ok(session) => session,
            Err(error) => return acp_failure(&error, launch.is_antigravity()),
        };
        if !self.is_current_local_task_execution(id, execution_id) {
            return cancelled();
        }
        let can_park = !scoped_capabilities && !session.can_resume();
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
        let initial_commands =
            super::providers::native_commands_from_metadata(session.session_metadata());
        let mut current_stage = false;
        let saved = self
            .with_current_local_task_execution(id, execution_id, || {
                self.store.update_task_metadata(id, |task| {
                    current_stage = if protected_broker.is_some() {
                        task.runtime_handle[protected::SESSION_KEY] = json!(session.session_id());
                        true
                    } else {
                        update_acp_stage_session(
                            task,
                            request,
                            json!({
                                "sessionId": session.session_id(),
                                "modelId": model,
                                "availableCommands": initial_commands,
                            }),
                        )
                    };
                })
            })
            .flatten();
        if !current_stage || saved.is_none() {
            return ExecutionOutcome::Failed {
                message: "Could not persist the ACP session".to_owned(),
            };
        }

        let request = tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            request = crate::agents::runtime_capabilities::runtime_attachment_prompt(request.clone()) => request,
        };
        let text = prompt_text(&request.prompt);
        let text = match &skills {
            Some(skills) => format!("{}\n\n{text}", skills.context),
            None => text,
        };
        let text = if request.system_prompt.is_empty() {
            text
        } else {
            format!("{}\n\n{text}", request.system_prompt)
        };
        let (control, actions) = mpsc::channel(16);
        let mut output = String::new();
        let mut output_offset = 0;
        let mut tool_calls = BTreeMap::new();
        let mut approvals = JoinSet::new();
        let mut commands_updated = false;
        if !matches!(cancel.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            return cancelled();
        }
        let actual_session = session.session_id();
        let lineage = json!([portable_provider.0, portable_provider.1, actual_session]).to_string();
        if protected_broker.is_none()
            && self
                .store
                .bind_initial_portable_session(id, &request.subtask_id, &lineage)
                .and_then(|()| {
                    self.deliver_portable_shell_input(
                        id,
                        &request.subtask_id,
                        (session_id == Some(actual_session)).then_some(lineage.as_str()),
                    )
                })
                .is_err()
        {
            return ExecutionOutcome::Failed {
                message: "Could not record ACP input provenance".to_owned(),
            };
        }
        if protected_broker.is_some() && super::automatic_turns::is_automatic_input(&request) {
            if let Err(error) =
                self.validate_automatic_role_launch(id, &request, sink.permission_revision())
            {
                return ExecutionOutcome::Failed {
                    message: error.message,
                };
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
        }
        trace_stage("prompt");
        let mut sequence_started = false;

        let (result, stopped_by_owner) = {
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
                            sequence_started = true;
                            self.record_sequence_shell_started(id, &request, execution_id);
                        }
                        if update["sessionUpdate"] == "available_commands_update"
                            && update["availableCommands"].is_array()
                        {
                            commands_updated = true;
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
                    Event::Permission {
                        request_id,
                        tool_call,
                        options,
                    } => {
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
                    Event::PermissionSettled { .. } => {}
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
                    let stopped = tokio::time::timeout(Duration::from_secs(2), &mut prompt).await;
                    match stopped {
                        Ok(result) => (result, true),
                        Err(_) => return cancelled(),
                    }
                }
                result = &mut prompt => (result, false),
            }
        };
        trace_stage(if result.is_ok() {
            "prompt_finished"
        } else {
            "prompt_failed"
        });
        if protected_broker.is_none() && commands_updated {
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
        if can_park && result.is_ok() {
            lease.park_if(id, (session, contexts), || {
                self.store
                    .read_loaded_task(id, |task| {
                        task.status != "archived" && acp_stage(task, &request).is_ok()
                    })
                    .unwrap_or(false)
            });
        }
        if stopped_by_owner {
            return cancelled();
        }
        match result {
            Ok(outcome) if outcome.stop_reason == "cancelled" => cancelled(),
            Ok(outcome)
                if matches!(
                    outcome.stop_reason.as_str(),
                    "end_turn" | "max_tokens" | "max_turn_requests"
                ) =>
            {
                ExecutionOutcome::Completed { content: output }
            }
            Ok(_) => ExecutionOutcome::Failed {
                message: "ACP agent ended the turn without completing it".into(),
            },
            Err(error) => acp_failure(&error, launch.is_antigravity()),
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
    turn: impl std::future::Future<Output = ExecutionOutcome>,
) -> ExecutionOutcome {
    tokio::select! {
        biased;
        _ = lease.revoked() => provider_revoked(),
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

fn validate_acp_execution_policy(
    request: &ExecutionRequest,
    direct_private_owner: bool,
    saved_policy_required: bool,
) -> Result<(), AppIpcError> {
    use crate::protocol::StandInPermissionMode::FullAccess;

    let extra = &request.extra;
    let private_primary = direct_private_owner
        && request.stand_in_private_conversation
        && extra.get("origin").is_some_and(|origin| {
            super::super::util::private_stand_in_chat(origin)
                && origin["standInId"].is_null()
                && origin["sourceProvider"].is_null()
        })
        && extra.get("source").is_none_or(Value::is_null);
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
        || super::automatic_turns::is_automatic_input(request)
        || (!private_primary && crate::runtime_work::stand_in_requires_confirmation(request));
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

fn acp_failure(error: &wegent_acp_harness::AcpError, antigravity: bool) -> ExecutionOutcome {
    if let Some(outcome) = super::providers::antigravity::authentication_failure(error, antigravity)
    {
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

fn project_update(
    update: &Value,
    builder: &ResponsesEventBuilder,
    sink: &ShellRuntimeEventSink,
    output: &mut String,
    output_offset: &mut usize,
    tool_calls: &mut BTreeMap<String, Value>,
) {
    match update["sessionUpdate"].as_str() {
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
            let raw_input = update.get("rawInput").filter(|value| !value.is_null());
            let (created, input) = match tool_calls.entry(id.to_owned()) {
                Entry::Vacant(tool) => {
                    (true, tool.insert(raw_input.cloned().unwrap_or(Value::Null)))
                }
                Entry::Occupied(mut tool) => {
                    if let Some(raw_input) = raw_input {
                        tool.insert(raw_input.clone());
                    }
                    (false, tool.into_mut())
                }
            };
            if created {
                let title = update["title"]
                    .as_str()
                    .or_else(|| update["kind"].as_str())
                    .unwrap_or("Tool");
                drop(sink.send(builder.response_tool_block_created(id, title, input, None)));
            }
            if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                let result = update["rawOutput"]
                    .as_str()
                    .or_else(|| update["content"][0]["content"]["text"].as_str());
                drop(sink.send(builder.response_tool_block_updated(
                    id,
                    input,
                    result,
                    update["status"] == "failed",
                    None,
                )));
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;
    use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};

    #[cfg(unix)]
    #[tokio::test]
    async fn replacing_an_acp_binding_terminates_a_turn_waiting_for_approval() {
        let root = tempfile::tempdir().unwrap();
        let (events, mut receiver) = broadcast::channel(32);
        let mut handler = {
            let _lock = crate::test_env::lock();
            let _home = crate::test_env::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "device", "unused", events, None, None,
            )
        };
        handler.store = RuntimeWorkStore::new(root.path().join("tasks.json"));
        handler.turn_queue_path = Arc::new(root.path().join("queue.sqlite"));
        let batch = serde_json::from_value(json!({
            "id":"batch",
            "steps":[
                {"id":"first","mode":"normal","content":"approval fixture"},
                {"id":"second","mode":"normal","content":"Later"}
            ]
        }))
        .unwrap();
        handler
            .persist_initial_message_sequence("task", batch)
            .await
            .unwrap();
        handler
            .store
            .upsert_task(RuntimeTaskLink::new_pending_with_runtime(
                "task".into(),
                root.path().display().to_string(),
                "ACP".into(),
                "acp",
            ));
        let (cancel, cancel_rx) = oneshot::channel();
        let (_stopped, stop) = oneshot::channel();
        let generation = handler.start_local_task_execution("task".into(), cancel, stop);
        let request = ExecutionRequest {
            task_id: "task".into(),
            subtask_id: "turn".into(),
            prompt: json!("approval fixture"),
            extra: serde_json::from_value(json!({
                "user_id":0,
                "runtime_command_id":"batch",
                "runtime_command_input":{"message":"approval fixture"}
            }))
            .unwrap(),
            ..Default::default()
        };
        let command_turn = serde_json::from_value(json!({
            "localTaskId":"task","runtime":"acp","request":request
        }))
        .unwrap();
        let command = super::super::command_journal::RuntimeCommand::from_turn(
            &command_turn,
            super::super::command_journal::CommandState::Dispatching,
        )
        .unwrap()
        .unwrap();
        handler
            .command_journal
            .lock()
            .unwrap()
            .insert(command.key(), command);
        let builder = ResponsesEventBuilder::new("task", "turn", "model");
        let sink = ShellRuntimeEventSink::new(
            handler.clone(),
            "acp",
            "task".into(),
            generation,
            request.clone(),
        );
        let marker = root.path().join("approved");
        let metadata_received = root.path().join("metadata-received");
        let request_approval = root.path().join("request-approval");
        let script = r#"
            IFS= read -r init || exit 1
            echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            IFS= read -r new || exit 2
            echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"fixture"}}'
            IFS= read -r prompt || exit 3
            echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}'
            echo '{"jsonrpc":"2.0","id":"barrier","method":"fs/read_text_file","params":{"sessionId":"fixture","path":"unused"}}'
            IFS= read -r barrier || exit 5
            case "$barrier" in *'"code":-32601'*) ;; *) exit 6 ;; esac
            : > "$ACP_TEST_METADATA_RECEIVED"
            while [ ! -e "$ACP_TEST_REQUEST_APPROVAL" ]; do sleep 0.01; done
            echo '{"jsonrpc":"2.0","id":"action","method":"session/request_permission","params":{"sessionId":"fixture","toolCall":{"toolCallId":"tool","title":"Create fixture"},"options":[{"kind":"allow_once","optionId":"once","name":"Allow once"}]}}'
            IFS= read -r reply || exit 4
            case "$reply" in *'"optionId":"once"'*) : > "$ACP_TEST_APPROVED";; esac
            echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
        "#;
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            root.path().into(),
        );
        launch
            .env
            .insert("ACP_TEST_APPROVED".into(), marker.display().to_string());
        launch.env.insert(
            "ACP_TEST_METADATA_RECEIVED".into(),
            metadata_received.display().to_string(),
        );
        launch.env.insert(
            "ACP_TEST_REQUEST_APPROVAL".into(),
            request_approval.display().to_string(),
        );
        let binding = ("provider".to_owned(), "revision".to_owned());
        let lease = handler.live_acp_sessions.acquire(&binding.0, &binding.1);
        let turn = with_current_acp_binding(
            &lease,
            handler.run_acp_turn(
                "task", generation, &request, launch, None, "", cancel_rx, &builder, &sink, &lease,
                &binding, false, None,
            ),
        );
        tokio::pin!(turn);
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut tick = tokio::time::interval(Duration::from_millis(10));
            loop {
                tokio::select! {
                    outcome = &mut turn => panic!("ACP finished before processing metadata: {outcome:?}"),
                    _ = tick.tick() => {
                        if metadata_received.exists() {
                            break;
                        }
                    }
                }
            }
        }).await.expect("ACP must process metadata before requesting approval");
        let snapshot = handler.sequence_snapshot("task").await.unwrap();
        assert_eq!(snapshot["headAttempt"], "batch");
        assert_eq!(snapshot["headDelivered"], false);
        std::fs::write(request_approval, []).unwrap();

        let approval = tokio::time::timeout(Duration::from_secs(5), async {
            let mut approval = None;
            let mut delivered = false;
            loop {
                tokio::select! {
                    outcome = &mut turn => panic!("ACP finished before approval: {outcome:?}"),
                    event = receiver.recv() => {
                        let event = event.unwrap();
                        let data = &event["payload"]["data"];
                        let item = &data["block"]["render_payload"];
                        if item["interactionStatus"] == "pending" {
                            approval = Some(item.clone());
                        }
                        delivered |= event["event"] == "runtime.sequence.updated" && data["deliveredAttempt"] == "batch";
                        if delivered {
                            if let Some(approval) = approval.take() {
                                break approval;
                            }
                        }
                    }
                }
            }
        })
        .await;
        let snapshot = handler.sequence_snapshot("task").await.unwrap();
        let approval = approval.unwrap_or_else(|error| {
            let commands = handler.command_journal.lock().unwrap();
            let command = &commands[&super::super::command_journal::key("task", "batch")];
            panic!(
                "ACP did not acknowledge delivery before revocation: {error}; state={:?}; delivered={}; queue_restore_failed={}",
                command.state, snapshot["headDelivered"], handler.queue_restore_failed,
            );
        });
        assert_eq!(snapshot["headDelivered"], true);
        assert_eq!(
            snapshot["steps"]
                .as_array()
                .unwrap()
                .iter()
                .map(|step| step["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["first", "second"]
        );
        assert!(!marker.exists());

        handler.live_acp_sessions.invalidate(&binding.0, &binding.1);
        let response = json!({
            "requestId":approval["requestId"],
            "interactionScope":approval["interactionScope"],
            "answers":{"__mcp_approval":{"answers":["Allow"]}}
        });
        // The turn has not yet polled its revocation future.
        assert_eq!(
            handler
                .respond_to_shell_approval("task", &response, true, None)
                .unwrap()["accepted"],
            false,
        );
        let outcome = tokio::time::timeout(Duration::from_secs(2), turn)
            .await
            .expect("The old provider turn must stop on revocation");
        assert!(matches!(outcome, ExecutionOutcome::Failed { message }
            if message.contains("configuration changed")));
        assert!(sink
            .finish_transcript()
            .iter()
            .any(|block| { block["render_payload"]["interactionStatus"] == "cancelled" }));
        let late = handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap();
        assert_eq!(late["accepted"], false);
        assert!(!marker.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn protected_opencode_admits_an_owner_grant_with_an_explicit_cloud_model() {
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/private/workspace".into(),
            "OpenCode".into(),
            "acp",
        );
        let origin = json!({
            "type":"stand_in_task", "initiatedBy":"stand_in", "deviceId":"device",
            "userId":7, "sourceTaskId":"parent",
        });
        let permissions = StandInTaskPermissions::default();
        let revision = uuid::Uuid::new_v4();
        link.runtime_handle = json!({
            "origin": origin,
            "providerInstanceId": protected::OPENCODE,
            "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent"}},
            CLOUD_MODEL_KEY:{"name":"shared-model","type":"public","namespace":"default","resource_user_id":0}
        });
        crate::runtime_work::stand_in_task_permissions::save_task_permissions(
            &mut link,
            permissions,
            revision,
        );
        let mut request = ExecutionRequest {
            stand_in_task_permissions: Some(permissions),
            extra: serde_json::Map::from_iter([("origin".into(), origin)]),
            ..Default::default()
        };
        let accepted = protected_turn(&link, &request).expect("owner-scoped manual request");
        assert_eq!(accepted.revision, revision);
        assert_eq!(accepted.owner, 7);
        assert_eq!(accepted.cloud_reference["name"], "shared-model");
        request.extra.insert("standInAutomatic".into(), json!(true));
        assert!(protected_turn(&link, &request).is_none());
        let role = json!({"roles":["@primary","specialist"],"root":"root"});
        link.runtime_handle["origin"]["roleDelegation"] = role.clone();
        link.runtime_handle["executionRequest"]["standInDelegation"]["roleDelegation"] =
            role.clone();
        request.extra.get_mut("origin").unwrap()["roleDelegation"] = role.clone();
        request.extra.insert(
            "standInDelegation".into(),
            json!({
                "userId":7, "sourceTaskId":"parent", "roleDelegation":role
            }),
        );
        assert!(protected_turn(&link, &request).is_none());
        let account = json!({"controlUserId":7,"controlBackendUrl":"https://original.example"});
        link.runtime_handle["standInTaskPermissionsAccount"] = account.clone();
        request.extra.extend([
            ("useSavedStandInTaskPermissions".into(), json!(true)),
            ("savedRoleGrantAccount".into(), account),
            (
                "taskPermissionRevision".into(),
                json!(uuid::Uuid::nil().to_string()),
            ),
        ]);
        assert!(protected_turn(&link, &request).is_none());
        request
            .extra
            .insert("taskPermissionRevision".into(), json!(revision.to_string()));
        assert!(protected_turn(&link, &request).is_some());
        request.extra.get_mut("standInDelegation").unwrap()["sourceMessageId"] = json!("external");
        assert!(protected_turn(&link, &request).is_none());
        request.extra.get_mut("standInDelegation").unwrap()["sourceMessageId"] = Value::Null;
        request.extra.get_mut("standInDelegation").unwrap()["sourceTaskId"] = json!("other");
        assert!(protected_turn(&link, &request).is_none());
        request.extra.remove("standInAutomatic");
        link.runtime_handle["providerInstanceId"] = json!("other-acp");
        assert!(protected_turn(&link, &request).is_none());
    }

    #[tokio::test]
    async fn a_restored_legacy_protected_opencode_turn_requires_explicit_retry() {
        let (handler, _root) =
            super::super::tests::isolated_runtime_work_handler("opencode-legacy-role");
        let origin = json!({
            "type":"stand_in_task","initiatedBy":"stand_in","deviceId":handler.device_id,
            "userId":7,"sourceTaskId":"parent","standInId":"writer",
            "roleDelegation":{"root":"root","ancestors":["parent"]},
        });
        let delegation =
            json!({"userId":7,"sourceTaskId":"parent","roleDelegation":origin["roleDelegation"]});
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/tmp".into(),
            "Role".into(),
            "acp",
        );
        link.runtime_handle = json!({
            "origin":origin, "providerInstanceId":protected::OPENCODE, "providerRevision":"revision",
            "executionRequest":{"user_id":7,"standInDelegation":delegation},
            CLOUD_MODEL_KEY:{"name":"model","type":"public","namespace":"default","resource_user_id":0},
        });
        crate::runtime_work::stand_in_task_permissions::save_task_permissions(
            &mut link,
            StandInTaskPermissions::default(),
            uuid::Uuid::new_v4(),
        );
        handler.store.upsert_task(link);
        let mut request = ExecutionRequest::default();
        request.extra.extend([
            ("origin".into(), origin),
            ("standInDelegation".into(), delegation),
            ("user_id".into(), json!(7)),
            ("standInAutomatic".into(), json!(true)),
            ("useSavedStandInTaskPermissions".into(), json!(true)),
            ("runtime_command_id".into(), json!("task:create")),
            ("runtime_command_input".into(), json!({"message":"Draft"})),
        ]);
        let turn = SpawnTurnRequest::new("task".into(), "acp".into(), request);
        handler
            .persist_turn_queue(std::collections::VecDeque::from([turn]), None, &[])
            .await
            .unwrap();
        let restored =
            super::super::turns::read_runtime_turn_state(handler.turn_queue_path.as_ref())
                .unwrap()
                .commands
                .remove(&super::super::command_journal::key("task", "task:create"))
                .expect("the queued role command must survive persistence")
                .turn;
        let error = handler
            .prepare_acp_shell(restored, None, false, false)
            .err()
            .expect("a restored turn cannot inherit a new revision");
        assert_eq!(error.code, "protected_role_permission_refresh_required");
    }

    #[test]
    fn acp_private_primary_acceptance_requires_trusted_owner_and_keeps_restrictions() {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({
                "type": "stand_in_identity",
                "initiatedBy": "stand_in_identity",
                "askBeforeAct": true,
                "userId": 7,
            }),
        );
        assert!(validate_acp_execution_policy(&request, true, false).is_err());
        request.stand_in_private_conversation = true;
        assert!(validate_acp_execution_policy(&request, false, false).is_err());
        assert!(validate_acp_execution_policy(&request, true, false).is_ok());
        assert!(validate_acp_execution_policy(&request, true, true).is_err());

        for (key, value) in [
            ("source", json!({"source": "im"})),
            ("standInSchedule", json!({"continuation": true})),
            ("standInAutomatic", json!(true)),
            ("standInDelegation", json!({"askBeforeAct": false})),
            ("runtime_permission_profile", json!(":workspace")),
            ("runtimePermissionProfile", json!(":read-only")),
            ("enable_tools", json!(false)),
        ] {
            let mut restricted = request.clone();
            restricted.extra.insert(key.into(), value);
            assert!(
                validate_acp_execution_policy(&restricted, true, false).is_err(),
                "{key}"
            );
        }
        for (key, value) in [
            ("standInId", json!("specialist")),
            ("conversationScope", json!("team:fixture")),
            ("sourceProvider", json!("@wegent/dsh-connection-git/gitlab")),
        ] {
            let mut source = request.clone();
            source.extra.get_mut("origin").unwrap()[key] = value;
            assert!(
                validate_acp_execution_policy(&source, true, false).is_err(),
                "{key}"
            );
        }
        request.stand_in_task_permissions = Some(StandInTaskPermissions {
            permission_mode: StandInPermissionMode::ReadOnly,
            ..Default::default()
        });
        assert!(validate_acp_execution_policy(&request, true, false).is_err());
    }
}
