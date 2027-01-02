// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_acp_turn(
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
        if protected_broker.is_none() && super::super::automatic_turns::is_automatic_input(request)
        {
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
        let personal_full_access = !scoped_capabilities
            && request.stand_in_task_permissions.is_none()
            && !crate::runtime_work::stand_in_requires_confirmation(request)
            && !restored_bot_grants
            && !crate::workbench_control::restricted_request(request)
            && crate::agents::codex_has_full_access(request);
        let interactive_owner =
            personal_full_access && !super::super::automatic_turns::is_automatic_input(request);
        if interactive_owner {
            launch.enable_host_tools();
        }
        let tools = if personal_full_access && launch.is_antigravity() {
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
        if protected_broker.is_none() && !super::super::automatic_turns::is_automatic_input(request)
        {
            let sink = sink.clone();
            let revocation = lease.revocation();
            launch.set_input_handler(move |event| {
                let sink = sink.clone();
                let revocation = revocation.clone();
                async move {
                    let id = format!("acp-{execution_id}-{}", uuid::Uuid::new_v4());
                    match event {
                        Event::Elicitation { request_id, params } => Control::Elicitation {
                            request_id,
                            result: sink.elicit(id, params, revocation).await,
                        },
                        Event::Permission {
                            request_id,
                            tool_call,
                            options,
                            ..
                        } => {
                            let allow_once = options.iter().any(|o| o.kind == "allow_once");
                            let allowed = sink
                                .decide_acp(id, tool_call, allow_once, Some(revocation))
                                .await;
                            inputs::permission_decision(request_id, allowed, options)
                        }
                        _ => Control::Cancel,
                    }
                }
            });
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
            session.bind_inputs(&launch);
            trace_stage("session_ready");
            if protected_broker.is_none() && explicit_model(model) {
                if launch.model_list_method.is_some() {
                    session.select_pinned_model(model).await?;
                } else {
                    session.select_model(model).await?;
                }
            }
            if let Some(changes) = session_id
                .filter(|_| {
                    protected_broker.is_none() && request.stand_in_task_permissions.is_none()
                })
                .and_then(|native| self.pending_acp_config(id, native))
            {
                if let Some(values) = changes.as_object().filter(|items| !items.is_empty()) {
                    if let Err(error) = session.apply_configuration(values).await {
                        return Ok((session, Some(error)));
                    }
                }
            }
            let approval_mode =
                acp_approval_mode(personal_full_access && launch.is_antigravity(), request);
            session.configure_approval_mode(approval_mode).await?;
            trace_stage("model_ready");
            Ok::<_, wegent_acp_harness::AcpError>((session, None))
        };
        let (mut session, config_error) = match tokio::select! {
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
        if let Some(error) = config_error {
            if matches!(
                error,
                wegent_acp_harness::AcpError::InvalidResponse(_)
                    | wegent_acp_harness::AcpError::Rpc { .. }
            ) {
                self.recover_acp_config(id, execution_id, &session);
                if can_park {
                    lease.park_if(id, (session, contexts), || {
                        self.is_current_local_task_execution(id, execution_id)
                    });
                }
            }
            return acp_failure(&error, launch.is_antigravity() && !app_key);
        }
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
        let handoff_first_turn = request
            .extra
            .get(super::super::handoff::HANDOFF_FIRST_TURN_EXTRA)
            == Some(&Value::Bool(true));
        let session_binding = |session: &AcpSession| {
            json!({
                "sessionId": session.session_id(),
                // A resumed session can reuse both client and command IDs.
                "turnGeneration": uuid::Uuid::new_v4().to_string(),
                "modelId": model,
                "config": session.configuration(),
                "canFork": session.agent_capabilities()["sessionCapabilities"]["fork"].is_object(),
                "sessionInfo": session.session_metadata()["sessionInfo"],
                "availableCommands": super::super::providers::native_commands_from_metadata(session.session_metadata()),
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
            let Some((segment, _)) = super::super::providers::handoff_launch(request) else {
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

        let (mut request, attachments) = tokio::select! {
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
        let blocks = tokio::select! {
            biased;
            _ = &mut cancel => return cancelled(),
            result = content::prompt_blocks(
                id, text, &mut request.prompt, attachments, &session.agent_capabilities()["promptCapabilities"], interactive_owner,
            ) => match result {
                Ok(blocks) => blocks,
                Err(message) => return ExecutionOutcome::Failed { message },
            },
        };
        let (control, actions) = mpsc::channel(33);
        let mut output = String::new();
        let mut output_offset = 0;
        let mut projection = Projection::default();
        let mut inputs = inputs::Inputs::default();
        let interaction = || inputs::Interaction {
            handler: self,
            task_id: id,
            execution_id,
            sink,
            control: &control,
            revocation: lease.revocation(),
        };
        let mut metadata_updated = false;
        let mut config_updated = false;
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
        if super::super::automatic_turns::is_automatic_input(&request) {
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
            let prompt = session.prompt(blocks, actions, |event| match event {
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
                    config_updated |= matches!(
                        update["sessionUpdate"].as_str(),
                        Some("current_mode_update" | "config_option_update")
                    );
                    if matches!(
                        update["sessionUpdate"].as_str(),
                        Some("available_commands_update" | "session_info_update")
                    ) {
                        metadata_updated = true;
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
                        &mut projection,
                    )
                }
                Event::ElicitationComplete { elicitation_id } => {
                    inputs.complete(&elicitation_id, &control)
                }
                Event::Elicitation { request_id, params } => {
                    acknowledge_boundary();
                    if !sequence_started {
                        sequence_started = true;
                        self.record_sequence_shell_started(id, &request, execution_id);
                    }
                    inputs.elicit(request_id, params, interaction());
                }
                Event::Permission {
                    request_id,
                    tool_call,
                    options,
                    approval_metadata,
                    host_request,
                } => {
                    if permission_count == 0 {
                        acknowledge_boundary();
                    }
                    permission_count += 1;
                    if let Some(meta) = approval_metadata.as_ref() {
                        inputs::log_permission(id, execution_id, meta);
                    }
                    if protected_broker.is_some() {
                        let _ = control.try_send(Control::Dismiss { request_id });
                        return;
                    }
                    if !sequence_started {
                        sequence_started = true;
                        self.record_sequence_shell_started(id, &request, execution_id);
                    }
                    let automatic = !host_request
                        && tools
                            .as_ref()
                            .is_some_and(|tools| tools.approves(&tool_call));
                    inputs.approve(request_id, tool_call, options, automatic, interaction());
                }
                Event::InputSettled { request_id } => inputs.settle(request_id),
            });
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
                tools: projection.tool_count(),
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
        } else if protected_broker.is_none() && (metadata_updated || config_updated) {
            let config = config_updated.then(|| session.configuration());
            let commands =
                super::super::providers::native_commands_from_metadata(session.session_metadata());
            self.with_current_local_task_execution(id, execution_id, || {
                self.store.update_task_metadata(id, |task| {
                    let session_state = match acp_stage(task, &request) {
                        Ok(Some(stage)) => &stage["session"],
                        Ok(None) => &task.runtime_handle["executorSession"],
                        Err(_) => return,
                    };
                    if session_state["sessionId"] == session.session_id() {
                        let mut next = session_state.clone();
                        if metadata_updated {
                            next["availableCommands"] = json!(commands);
                            next["sessionInfo"] = session.session_metadata()["sessionInfo"].clone();
                        }
                        if let Some(options) = &config {
                            next["config"] = options.clone();
                        }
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
