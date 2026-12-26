// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl ActiveLocalExecution {
    pub(in crate::runtime_work::handler) fn pending_generated_codex_input(
        &self,
        request: &ExecutionRequest,
    ) -> Option<(String, &Value)> {
        if self.stop_requested
            || self
                .generated_user_start
                .as_ref()
                .is_some_and(|start| start.is_completed())
        {
            return None;
        }
        let message = self
            .request
            .as_ref()?
            .extra
            .get("runtime_generated_user_message")?;
        let client_id = initial_turn_presentation(request)?.1?;
        (message["id"] == client_id).then_some((client_id, message))
    }
}

impl RuntimeWorkRpcHandler {
    fn emit_codex_response_created(&self, task_id: &str, request: &ExecutionRequest) {
        self.emit_task_response(
            "response.created",
            task_id,
            request,
            json!({"response":{"status":"in_progress","turnId":request.subtask_id}}),
        );
    }

    // The native stream and the turn/start receipt are independent. The first
    // accepted start publishes the input. The other waits for publication
    // before it can deliver any output, without locking unrelated executions.
    pub(in crate::runtime_work::handler) fn publish_generated_codex_start(
        &self,
        task_id: &str,
        execution_id: u64,
        turn_id: &str,
        request: &ExecutionRequest,
    ) {
        let (published, message) = {
            let mut executions = self
                .active_local_executions
                .lock()
                .expect("active execution lock");
            let Some(execution) = executions
                .get_mut(task_id)
                .filter(|execution| execution.execution_id == execution_id)
            else {
                return;
            };
            let Some((_, message)) = execution.pending_generated_codex_input(request) else {
                return;
            };
            let message = message.clone();
            let published = execution
                .generated_user_start
                .get_or_insert_with(|| Arc::new(std::sync::Once::new()));
            (Arc::clone(published), message)
        };
        published.call_once(|| {
            let mut opening = request.clone();
            opening.subtask_id = turn_id.to_owned();
            opening
                .extra
                .insert("runtime_generated_user_message".into(), message);
            self.emit_codex_response_created(task_id, &opening);
        });
    }

    pub(in crate::runtime_work::handler) fn prepare_codex_session(
        &self,
        mut turn: SpawnTurnRequest,
        restore_startup: Option<Arc<RestoreStartupGate>>,
        execution_context: Result<Option<Value>, String>,
        portable_input: Option<String>,
    ) -> Option<PreparedShell<'_>> {
        let delivered_policy = execution_context.as_ref().ok().and_then(Clone::clone);
        let witness = crate::task_runtime::mcp::begin_stand_in_turn_witness(&mut turn.request);
        let recovery_turn = turn.clone();
        let side_parent_conversation_id = self.take_side_parent(&mut turn);
        let recovery_account = codex_accounts::quota_account_identity(&turn.request);
        let owner_input = turn.send_payload.as_ref().is_some_and(|payload| {
            payload[crate::runtime_work::handler::control::connection_events::OWNER_INPUT] == true
        });
        let SpawnTurnRequest {
            claude_edit: _,
            scoped_followup,
            platform_command: _,
            task_kind: _,
            local_task_id,
            runtime: _,
            mut request,
            send_payload: _,
            direct_thread_id,
            fork_thread_id,
            fork_thread_path,
            resume_thread_id,
            initial_thread_goal,
        } = turn;
        let mut fields = task_fields(&request.task_id, &request.subtask_id);
        fields.push(("local_task_id", local_task_id.clone()));
        fields.push(("direct", direct_thread_id.is_some().to_string()));
        fields.push(("fork", fork_thread_id.is_some().to_string()));
        fields.push(("resume", resume_thread_id.is_some().to_string()));
        if let Some(thread_id) = &direct_thread_id {
            fields.push(("direct_thread_id", thread_id.clone()));
        }
        if let Some(thread_id) = &fork_thread_id {
            fields.push(("fork_thread_id", thread_id.clone()));
        }
        if let Some(path) = &fork_thread_path {
            fields.push(("fork_thread_path", path.clone()));
        }
        if let Some(thread_id) = &resume_thread_id {
            fields.push(("thread_id", thread_id.clone()));
        }
        if let Some(cwd) = request.cwd() {
            fields.push(("cwd", cwd.to_owned()));
        }
        log_executor_event("runtime work turn spawning", &fields);

        let (request_user_input_tx, request_user_input_rx): (
            mpsc::Sender<Value>,
            CodexRequestUserInputReceiver,
        ) = mpsc::channel(1);
        let preparing = if request.extra.contains_key(quota_recovery::MARKER) {
            let mut preparing = self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned");
            if preparing
                .get(&local_task_id)
                .is_none_or(|preparation| preparation.cancellation_requested)
            {
                preparing.remove(&local_task_id);
                drop(preparing);
                self.store.update_task(&local_task_id, |link| {
                    crate::runtime_work::lifecycle::settle_native_execution(link, "cancelled");
                });
                let handler = self.clone();
                tokio::spawn(async move { handler.finish_quota_command(&recovery_turn).await });
                return None;
            }
            Some(preparing)
        } else {
            None
        };
        let session = local_task_id.clone();
        let command = request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        Some(PreparedShell::new(
            session.clone(),
            session,
            command,
            ReservationOwner::from_request(&request),
            None,
            move |execution_id, cancel_rx, guard| {
                if let Some(mut preparing) = preparing {
                    preparing.remove(&local_task_id);
                }
                self.active_local_executions
                    .lock()
                    .expect("active local execution map lock should not be poisoned")
                    .get_mut(&local_task_id)
                    .expect("the newly admitted execution must exist")
                    .request = Some(request.clone());
                if let Some(restore_startup) = restore_startup.as_ref() {
                    self.schedule_restore_startup_timeout(
                        local_task_id.clone(),
                        execution_id,
                        Arc::clone(restore_startup),
                    );
                }
                if let Ok(mut requests) = self.active_request_user_inputs.lock() {
                    requests.insert(
                        local_task_id.clone(),
                        ActiveRequestUserInput {
                            execution_id,
                            sender: request_user_input_tx,
                        },
                    );
                }
                let handler = self.clone();
                let turn_local_task_id = local_task_id.clone();
                async move {
                    let completion = guard;
                    let _witness = witness;
                    if let Err(error) = handler
                        .refresh_shared_conversation_request(&mut request)
                        .await
                    {
                        handler.event_goal_admission_failed(&turn_local_task_id, &request);
                        if error.code == "cloud_unavailable"
                            && handler.codex_app_server.executor_shutdown_requested()
                        {
                            completion.settle(command_journal::CommandState::RecoveryRequired);
                            return;
                        }
                        handler.update_current_execution_task(
                            &turn_local_task_id,
                            execution_id,
                            |link| {
                                apply_local_task_failure(link, &error);
                            },
                        );
                        if request
                            .extra
                            .get(crate::runtime_work::handler::handoff::HANDOFF_FIRST_TURN_EXTRA)
                            == Some(&Value::Bool(true))
                        {
                            if let (Some(segment_id), Some(tok)) = (
                                request
                                    .extra
                                    .get(
                                        crate::runtime_work::handler::handoff::HANDOFF_SEGMENT_ID_EXTRA,
                                    )
                                    .and_then(Value::as_str),
                                request
                                    .extra
                                    .get("handoffLaunchToken")
                                    .and_then(Value::as_str),
                            ) {
                                handler.finish_handoff_segment_fenced(
                                    &turn_local_task_id,
                                    segment_id,
                                    crate::runtime_work::store::HandoffExecutionState::Failed,
                                    None,
                                    tok,
                                );
                            }
                        }
                        completion.settle(command_journal::CommandState::Failed);
                        return;
                    }
                    let (notification_tx, mut notification_rx) =
                        mpsc::unbounded_channel::<CodexNotification>();
                    let mapper_handler = handler.clone();
                    let mapper_local_task_id = turn_local_task_id.clone();
                    let mapper_execution_id = execution_id;
                    let hook_request = Arc::new(Mutex::new(Arc::new(request.clone())));
                    let mapper_hook_request = Arc::clone(&hook_request);
                    let hook_turn = Arc::new(Mutex::new(None::<ActiveCodexTurn>));
                    let mapper_hook_turn = Arc::clone(&hook_turn);
                    let lifecycle =
                        Arc::new(Mutex::new(None::<crate::hooks::lifecycle::LifecycleHooks>));
                    let mapper_lifecycle = Arc::clone(&lifecycle);
                    let mapper_handle = tokio::spawn(async move {
                        while let Some(message) = notification_rx.recv().await {
                            let mapper_request =
                                Arc::clone(&mapper_hook_request.lock().expect("hook request lock"));
                            let active_turn = mapper_hook_turn
                                .lock()
                                .expect("hook turn context lock should not be poisoned")
                                .clone();
                            if let Some(turn) = active_turn.as_ref() {
                                if let Some(hooks) =
                                    mapper_lifecycle.lock().expect("lifecycle lock").as_mut()
                                {
                                    hooks.observe_codex(&turn.thread_id, &message);
                                }
                            }
                            mapper_handler
                                .observe_execution_codex_notification(
                                    &mapper_local_task_id,
                                    mapper_execution_id,
                                    &mapper_request,
                                    active_turn,
                                    message,
                                )
                                .await;
                        }
                    });
                    let handoff_thread_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
                    let route_handoff_thread_id = Arc::clone(&handoff_thread_id);
                    let route_handler = handler.clone();
                    let route_local_task_id = turn_local_task_id.clone();
                    let route_request = request.clone();
                    let is_new_thread = resume_thread_id.is_none() && direct_thread_id.is_none();
                    let route_hook_request = Arc::clone(&hook_request);
                    let thread_started: CodexThreadStartedCallback = Box::new(
                        move |thread_id, model, provider| {
                            let native_model = model.clone();
                            let native_provider = provider.clone();
                            let resolved = Arc::new(
                                crate::runtime_work::handler::hooks::resolved_codex_hook_request(
                                    &route_request,
                                    model,
                                    provider,
                                ),
                            );
                            let (hook_model, hook_provider) =
                                crate::runtime_work::handler::hooks::hook_model_identity(&resolved);
                            log_executor_event(
                                "runtime lifecycle hook model resolved",
                                &[
                                    ("local_task_id", route_local_task_id.clone()),
                                    ("thread_id", thread_id.clone()),
                                    (
                                        "model_kind",
                                        route_request.model_config["wework_model_kind"]
                                            .as_str()
                                            .unwrap_or("unspecified")
                                            .to_owned(),
                                    ),
                                    (
                                        "request_model",
                                        crate::runtime_work::handler::string_field(
                                            &route_request.model_config,
                                            "model_id",
                                        )
                                        .unwrap_or_default(),
                                    ),
                                    ("native_model", native_model.unwrap_or_default()),
                                    ("native_provider", native_provider.unwrap_or_default()),
                                    ("hook_model", hook_model.unwrap_or_default()),
                                    ("hook_provider", hook_provider.unwrap_or_default()),
                                    (
                                        "compat_proxy",
                                        (route_request.model_config
                                            ["codex_responses_compat_proxy"]
                                            == true)
                                            .to_string(),
                                    ),
                                ],
                            );
                            *route_hook_request.lock().expect("hook request lock") =
                                Arc::clone(&resolved);
                            if !route_handler.register_thread_event_route(
                                &thread_id,
                                route_local_task_id.clone(),
                                route_request.clone(),
                                true,
                            ) && route_request.extra.get("origin").is_some_and(
                                crate::runtime_work::conversation_sessions::is_identity_origin,
                            ) {
                                return Err(
                                    "Could not bind the assistant conversation to its native thread".into()
                                );
                            }
                            route_handler
                                .record_active_goal_thread(&route_local_task_id, &thread_id);
                            if route_request.extra.get(
                                crate::runtime_work::handler::handoff::HANDOFF_FIRST_TURN_EXTRA,
                            ) == Some(&Value::Bool(true))
                            {
                                // Record thread_id in memory only; defer binding segment &
                                // portable lineage until Turn 1 reaches Completed/WaitingForUserInput
                                // so failed/cancelled Turn 1 remains recoverable with handoff context.
                                if let Ok(mut slot) = route_handoff_thread_id.lock() {
                                    *slot = Some(thread_id.clone());
                                }
                            }
                            route_handler.register_codex_thread_workspace_root(
                                &thread_id,
                                &resolved,
                                is_new_thread,
                            );
                            Ok(())
                        },
                    );
                    let active_turn_handler = handler.clone();
                    let active_turn_local_task_id = turn_local_task_id.clone();
                    let active_turn_execution_id = execution_id;
                    let pending_turn_presentation =
                        Arc::new(Mutex::new(initial_turn_presentation(&request)));
                    let active_hook_request = Arc::clone(&hook_request);
                    let active_turn_request = request.clone();
                    let callback_hook_turn = Arc::clone(&hook_turn);
                    let callback_lifecycle = Arc::clone(&lifecycle);
                    let callback_turn_presentation = Arc::clone(&pending_turn_presentation);
                    let active_turn_restore_startup = restore_startup.clone();
                    let active_turn_delivered_policy = delivered_policy.clone();
                    let active_turn_started: CodexActiveTurnCallback =
                        Box::new(move |thread_id, turn_id| {
                            if let Some(restore_startup) = active_turn_restore_startup.as_ref() {
                                if !restore_startup.try_activate() {
                                    return;
                                }
                                log_executor_event(
                                    "runtime restored turn reached active state",
                                    &[("local_task_id", active_turn_local_task_id.clone())],
                                );
                            }
                            if !active_turn_handler.is_current_local_task_execution(
                                &active_turn_local_task_id,
                                active_turn_execution_id,
                            ) {
                                return;
                            }
                            if let Some(policy) = active_turn_delivered_policy.as_ref() {
                                active_turn_handler.record_stand_in_delivered_policy(
                                    &active_turn_local_task_id,
                                    policy,
                                );
                            }
                            crate::task_runtime::mcp::observe_stand_in_turn_boundary(
                                &active_turn_request,
                                Some(&turn_id),
                            );
                            active_turn_handler
                                .start_queue_run(&active_turn_local_task_id, &active_turn_request);
                            *callback_hook_turn
                                .lock()
                                .expect("hook turn context lock should not be poisoned") =
                                Some(ActiveCodexTurn {
                                    execution_id: active_turn_execution_id,
                                    thread_id: thread_id.clone(),
                                    turn_id: turn_id.clone(),
                                });
                            {
                                let mut lifecycle =
                                    callback_lifecycle.lock().expect("lifecycle lock");
                                if lifecycle.is_none() {
                                    let hook_request = Arc::clone(
                                        &active_hook_request.lock().expect("hook request lock"),
                                    );
                                    *lifecycle = active_turn_handler.begin_lifecycle_hooks(
                                        &hook_request,
                                        &active_turn_local_task_id,
                                        "Codex",
                                    );
                                }
                                if let Some(hooks) = lifecycle.as_mut() {
                                    hooks.started(&thread_id, &turn_id);
                                }
                            }
                            active_turn_handler.record_active_codex_turn(
                                &active_turn_local_task_id,
                                active_turn_execution_id,
                                thread_id.clone(),
                                turn_id.clone(),
                            );
                            active_turn_handler.event_goal_turn_started(
                                &active_turn_local_task_id,
                                &active_turn_request,
                            );
                            active_turn_handler.bind_native_turn_start(
                                &active_turn_local_task_id,
                                &active_turn_request,
                                active_turn_execution_id,
                                &thread_id,
                                &turn_id,
                            );
                            let presentation = callback_turn_presentation
                                .lock()
                                .expect("turn presentation lock should not be poisoned")
                                .clone();
                            if owner_input && presentation.is_some() {
                                active_turn_handler.resume_goal_after_owner_input(
                                    &active_turn_local_task_id,
                                    &thread_id,
                                );
                            }
                            active_turn_handler.bind_command_turn(
                                &active_turn_local_task_id,
                                &active_turn_request,
                                active_turn_execution_id,
                                &thread_id,
                                &turn_id,
                            );
                            active_turn_handler.record_runtime_turn_id(
                                &active_turn_local_task_id,
                                presentation
                                    .as_ref()
                                    .map(|(subtask_id, _)| subtask_id.as_str())
                                    .unwrap_or(&turn_id),
                                &turn_id,
                                presentation.as_ref().and_then(|(_, id)| id.as_deref()),
                            );
                            let mut event_request = active_turn_request.clone();
                            event_request.subtask_id = turn_id.clone();
                            if presentation.is_none() {
                                event_request.extra.remove("client_user_message_id");
                                event_request.extra.remove("clientUserMessageId");
                                event_request.extra.remove("runtime_generated_user_message");
                            }
                            active_turn_handler.update_thread_event_route_request(
                                &thread_id,
                                &active_turn_local_task_id,
                                event_request.clone(),
                            );
                            if event_request
                                .extra
                                .contains_key("runtime_generated_user_message")
                            {
                                active_turn_handler.publish_generated_codex_start(
                                    &active_turn_local_task_id,
                                    active_turn_execution_id,
                                    &turn_id,
                                    &event_request,
                                );
                            } else {
                                active_turn_handler.emit_codex_response_created(
                                    &active_turn_local_task_id,
                                    &event_request,
                                );
                            }
                        });
                    let finished_turn_handler = handler.clone();
                    let finished_turn_local_task_id = turn_local_task_id.clone();
                    let finished_turn_presentation = Arc::clone(&pending_turn_presentation);
                    let finished_turn_request = request.clone();
                    let active_turn_finished: CodexActiveTurnFinishedCallback =
                        Box::new(move || {
                            crate::task_runtime::mcp::observe_stand_in_turn_boundary(
                                &finished_turn_request,
                                None,
                            );
                            *finished_turn_presentation
                                .lock()
                                .expect("turn presentation lock should not be poisoned") = None;
                            finished_turn_handler.clear_active_codex_turn(
                                &finished_turn_local_task_id,
                                execution_id,
                            );
                        });
                    let recovery_handler = handler.clone();
                    let recovery_local_task_id = turn_local_task_id.clone();
                    let overload_turn_recovering: CodexActiveTurnCallback =
                        Box::new(move |_, turn_id| {
                            recovery_handler
                                .record_overload_recovery_turn(&recovery_local_task_id, &turn_id);
                        });
                    let mut result = async {
                        let _ = execution_context?;
                        handler.try_ensure_notification_router().await?;
                        let mut request = request.clone();
                        handler.recall_stand_in_context(&mut request).await;
                        handler
                            .validate_project_coordinator_request(&request)
                            .await?;
                        crate::agents::runtime_capabilities::prepare_codex_runtime(&request)
                            .await?;
                        let event_goal = handler
                            .event_goal_admission(&turn_local_task_id, &request)
                            .await?;
                        let input_delivery = handler
                            .prepare_codex_turn_input_delivery(
                                &turn_local_task_id,
                                &mut request,
                                direct_thread_id.as_deref().or(resume_thread_id.as_deref()),
                                portable_input,
                            )
                            .await?;
                        let resume_goal_only =
                            request.extra.get(RESUME_GOAL_ONLY_MARKER) == Some(&Value::Bool(true));
                        let gateway_credentials = handler
                            .model_gateway_credentials(
                                &turn_local_task_id,
                                &mut request,
                                resume_goal_only,
                            )
                            .await?;
                        crate::agents::CodexTurnConnection::Routed(&handler.codex_app_server)
                            .run(
                                request.clone(),
                                CodexAppServerTurnOptions {
                                    gateway_credentials,
                                    scoped_input_admission: scoped_followup
                                        .map(|scope| scope.native_admission(handler.clone())),
                                    input_admission: handler
                                        .automatic_input_admission(&turn_local_task_id, &request),
                                    input_delivery,
                                    event_goal,
                                    recover_usage_limits: true,
                                    quota_resume: quota_recovery::wait(&recovery_turn)
                                        .map(|wait| wait.recovery),
                                    interrupted_turn: request
                                        .extra
                                        .get(command_journal::INTERRUPTED_TURN)
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned),
                                    defer_interactive_forms: false,
                                    direct_thread_id,
                                    fork_thread_id,
                                    fork_thread_path,
                                    side_parent_conversation_id,
                                    resume_thread_id,
                                    resume_goal_only,
                                    initial_thread_goal,
                                    notifications: Some(notification_tx),
                                    cancellation: Some(cancel_rx),
                                    request_user_input_answers: Some(request_user_input_rx),
                                    thread_started: Some(thread_started),
                                    active_turn_started: Some(active_turn_started),
                                    active_turn_finished: Some(active_turn_finished),
                                    overload_turn_recovering: Some(overload_turn_recovering),
                                },
                            )
                            .await
                    }
                    .await;
                    handler.log_turn_cleanup_stage(
                        &turn_local_task_id,
                        execution_id,
                        "result_received",
                    );
                    let mapper_result = mapper_handle.await;
                    handler.log_turn_cleanup_stage(
                        &turn_local_task_id,
                        execution_id,
                        if mapper_result.is_ok() {
                            "observer_drained"
                        } else {
                            "observer_failed"
                        },
                    );
                    if matches!(result.as_ref(),Err(error) if error==crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN)
                    {
                        if let Some(startup) = restore_startup.as_ref() {
                            startup.finish();
                        }
                        match handler
                            .defer_automatic_input(&turn_local_task_id, &request, execution_id)
                            .await
                        {
                            Ok(true) => {
                                completion.transfer();
                                return;
                            }
                            Ok(false) => {}
                            Err(error) => result = Err(error.message),
                        }
                    }
                    if result.is_err() {
                        handler.event_goal_admission_failed(&turn_local_task_id, &request);
                    }
                    let runtime_was_stopped = interrupted_by_runtime_stop(&result);
                    completion.settle(match result.as_ref() {
                        Ok(turn) => command_journal::CommandState::from_execution(&turn.outcome),
                        Err(_) if runtime_was_stopped => {
                            command_journal::CommandState::RecoveryRequired
                        }
                        Err(error) if error == CODEX_APP_SERVER_TURN_CANCELLED => {
                            command_journal::CommandState::Cancelled
                        }
                        Err(_)
                            if request
                                .extra
                                .contains_key(command_journal::INTERRUPTED_TURN)
                                && hook_turn
                                    .lock()
                                    .expect("hook turn context poisoned")
                                    .is_none() =>
                        {
                            command_journal::CommandState::RecoveryRequired
                        }
                        Err(_) => command_journal::CommandState::Failed,
                    });
                    let goal_execution_needs_attention = match result.as_ref() {
                        Err(_) if runtime_was_stopped => false,
                        Err(_) => true,
                        Ok(turn) => matches!(
                            turn.outcome,
                            ExecutionOutcome::Failed { .. }
                                | ExecutionOutcome::WaitingForUserInput { .. }
                        ),
                    };
                    if let Some(restore_startup) = restore_startup.as_ref() {
                        restore_startup.finish();
                    }

                    if let Some(hooks) = lifecycle.lock().expect("lifecycle lock").as_mut() {
                        let status = match &result {
                            Ok(turn) => {
                                crate::runtime_work::handler::hooks::lifecycle_status(&turn.outcome)
                            }
                            Err(error) if error == CODEX_APP_SERVER_TURN_CANCELLED => "interrupted",
                            Err(_) if runtime_was_stopped => "interrupted",
                            Err(_) => "failed",
                        };
                        hooks.finish(status);
                    }
                    if let Some(recovery) = result
                        .as_mut()
                        .ok()
                        .and_then(|turn| turn.quota_recovery.take())
                    {
                        let deferred = match recovery_account {
                            Ok(account) => {
                                handler
                                    .defer_quota_turn(
                                        recovery_turn,
                                        execution_id,
                                        recovery,
                                        account,
                                    )
                                    .await
                            }
                            Err(error) => {
                                Err(AppIpcError::new("quota_recovery_unavailable", error))
                            }
                        };
                        match deferred {
                            Ok(true) => {
                                completion.detach_command();
                                handler.persist_and_clear_active_codex_transcript(
                                    &turn_local_task_id,
                                    "completed",
                                    hook_turn
                                        .lock()
                                        .expect("hook turn context poisoned")
                                        .as_ref()
                                        .map(|turn| turn.turn_id.as_str()),
                                );
                                handler.clear_active_codex_turn(&turn_local_task_id, execution_id);
                                handler.clear_active_request_user_input(
                                    &turn_local_task_id,
                                    execution_id,
                                );
                                handler.mark_thread_event_routes_idle_for_local_task(
                                    &turn_local_task_id,
                                );
                                return;
                            }
                            Ok(false) => {
                                result =
                                    Err("Quota recovery cancelled by newer task activity"
                                        .to_owned())
                            }
                            Err(error) => result = Err(error.message),
                        }
                        completion.settle(command_journal::CommandState::Failed);
                    }
                    // Run fenced handoff settlement BEFORE the stale-execution early return
                    // so forced stop/timeout cannot wedge the segment in `running` until restart;
                    // `launch_token` fencing guarantees a superseded attempt cannot overwrite a retry.
                    if request
                        .extra
                        .get(crate::runtime_work::handler::handoff::HANDOFF_FIRST_TURN_EXTRA)
                        == Some(&Value::Bool(true))
                    {
                        if let (Some(segment_id), Some(tok)) = (
                            request
                                .extra
                                .get(
                                    crate::runtime_work::handler::handoff::HANDOFF_SEGMENT_ID_EXTRA,
                                )
                                .and_then(Value::as_str),
                            request
                                .extra
                                .get("handoffLaunchToken")
                                .and_then(Value::as_str),
                        ) {
                            let is_current = handler
                                .is_current_local_task_execution(&turn_local_task_id, execution_id);
                            let session_ready = is_current
                                && matches!(
                                    result.as_ref(),
                                    Ok(turn)
                                        if matches!(
                                            turn.outcome,
                                            ExecutionOutcome::Completed { .. }
                                                | ExecutionOutcome::WaitingForUserInput { .. }
                                        )
                                );
                            let bound_thread = if session_ready {
                                handoff_thread_id
                                    .lock()
                                    .ok()
                                    .and_then(|slot| slot.clone())
                                    .or_else(|| {
                                        result
                                            .as_ref()
                                            .ok()
                                            .map(|turn| turn.thread_id.clone())
                                            .filter(|tid| !tid.trim().is_empty())
                                    })
                            } else {
                                None
                            };
                            if let Some(thread_id) = bound_thread.as_deref() {
                                if handler
                                    .store
                                    .bind_handoff_segment_native_session_fenced(
                                        &turn_local_task_id,
                                        segment_id,
                                        thread_id,
                                        tok,
                                    )
                                    .unwrap_or(false)
                                {
                                    if let Ok(Some(account_scope)) =
                                        handler.store.sync_enrollment(&turn_local_task_id)
                                    {
                                        let _ = handler.store.bind_handoff_lineage_session(
                                            &turn_local_task_id,
                                            segment_id,
                                            &account_scope,
                                            &request.subtask_id,
                                            thread_id,
                                        );
                                    }
                                }
                            }
                            let state = if session_ready && bound_thread.is_some() {
                                crate::runtime_work::store::HandoffExecutionState::Completed
                            } else {
                                crate::runtime_work::store::HandoffExecutionState::Failed
                            };
                            let settled = handler.finish_handoff_segment_fenced(
                                &turn_local_task_id,
                                segment_id,
                                state,
                                bound_thread.as_deref(),
                                tok,
                            );
                            if (!session_ready || bound_thread.is_none()) && settled {
                                // Clear any pre-bound aborted `thread_id` even when
                                // `force_settle_local_task_execution` already evicted the
                                // active execution entry; launch-token fencing guarantees
                                // no newer retry or handoff took over this segment.
                                let _ = handler.store.update_task_metadata(
                                    &turn_local_task_id,
                                    |task| {
                                        if task.active_segment_id.as_deref() == Some(segment_id) {
                                            task.thread_id = None;
                                        }
                                    },
                                );
                            }
                        }
                    }
                    if !handler.is_current_local_task_execution(&turn_local_task_id, execution_id) {
                        log_executor_event(
                            "runtime work stale execution result ignored",
                            &[
                                ("local_task_id", turn_local_task_id.clone()),
                                ("execution_id", execution_id.to_string()),
                            ],
                        );
                        handler.clear_active_codex_turn(&turn_local_task_id, execution_id);
                        handler.clear_active_request_user_input(&turn_local_task_id, execution_id);
                        return;
                    }

                    if matches!(result.as_ref(), Err(error) if error == CODEX_APP_SERVER_TURN_CANCELLED)
                    {
                        let active_turn = hook_turn
                            .lock()
                            .expect("hook turn context lock should not be poisoned")
                            .clone();
                        let event_request = handler.request_for_codex_event(
                            &turn_local_task_id,
                            &request,
                            active_turn.as_ref().map(|turn| turn.turn_id.as_str()),
                        );
                        handler.persist_and_clear_active_codex_transcript(
                            &turn_local_task_id,
                            "cancelled",
                            active_turn.as_ref().map(|turn| turn.turn_id.as_str()),
                        );
                        if handler.settle_cancelled_local_task_execution(
                            &turn_local_task_id,
                            execution_id,
                        ) {
                            if let Some(turn) = active_turn.as_ref() {
                                handler.observe_conversation_rollout(
                                    &turn_local_task_id,
                                    &turn.thread_id,
                                    &event_request,
                                );
                            }
                            handler.finish_automation_run(
                                &turn_local_task_id,
                                &event_request,
                                AutomationRunStatus::Cancelled,
                                Some("cancelled".to_owned()),
                            );
                            handler.finish_queue_run(
                                &turn_local_task_id,
                                &event_request,
                                AutomationRunStatus::Cancelled,
                                Some("cancelled".to_owned()),
                                None,
                            );
                            handler.emit_task_response(
                                "response.incomplete",
                                &turn_local_task_id,
                                &event_request,
                                json!({
                                    "type": "cancelled",
                                    "error": {"message": "cancelled"},
                                }),
                            );
                        }
                        handler.clear_active_codex_turn(&turn_local_task_id, execution_id);
                        handler.mark_thread_event_routes_idle_for_local_task(&turn_local_task_id);
                        handler.clear_active_request_user_input(&turn_local_task_id, execution_id);
                        handler.clear_active_goal_turn(&turn_local_task_id);
                        return;
                    }

                    let transcript_status = match result.as_ref() {
                        Ok(turn) => match turn.outcome {
                            ExecutionOutcome::Completed { .. }
                            | ExecutionOutcome::WaitingForUserInput { .. } => "completed",
                            ExecutionOutcome::Cancelled { .. } => "cancelled",
                            ExecutionOutcome::Failed { .. } => "failed",
                            ExecutionOutcome::Running => "inProgress",
                        },
                        Err(_) if runtime_was_stopped => "inProgress",
                        Err(_) => "failed",
                    };
                    let active_turn = hook_turn
                        .lock()
                        .expect("hook turn context lock should not be poisoned")
                        .clone();
                    handler.persist_and_clear_active_codex_transcript(
                        &turn_local_task_id,
                        transcript_status,
                        active_turn.as_ref().map(|turn| turn.turn_id.as_str()),
                    );
                    let intermediate = result.as_ref().ok().is_some_and(|turn| {
                        handler.settle_personal_pipeline(
                            &turn_local_task_id,
                            &request,
                            &turn.outcome,
                        )
                    });
                    if intermediate {
                        handler.finish_local_task_execution(&turn_local_task_id, execution_id);
                        handler.clear_active_codex_turn(&turn_local_task_id, execution_id);
                        handler.clear_active_request_user_input(&turn_local_task_id, execution_id);
                        return;
                    }
                    handler.handle_turn_result(
                        &turn_local_task_id,
                        execution_id,
                        &request,
                        active_turn.as_ref(),
                        result,
                    );
                    handler.log_turn_cleanup_stage(
                        &turn_local_task_id,
                        execution_id,
                        "local_result_settled",
                    );
                    handler.clear_active_codex_turn(&turn_local_task_id, execution_id);
                    handler.clear_active_request_user_input(&turn_local_task_id, execution_id);
                    if runtime_was_stopped {
                        return;
                    }
                    handler.settle_native_request_journal(
                        &turn_local_task_id,
                        active_turn.as_ref().map(|turn| turn.turn_id.as_str()),
                        goal_execution_needs_attention,
                    );
                }
            },
        ))
    }
}
