// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

// Build the selected future outside the dispatcher: debug builds otherwise reserve
// stack temporaries for every branch even though only one route executes.
#[inline(never)]
pub(super) fn boxed_rpc<'a, T, F, Fut>(operation: F) -> Pin<Box<dyn Future<Output = T> + Send + 'a>>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = T> + Send + 'a,
{
    Box::pin(operation())
}

struct AbortDispatch(tokio::task::AbortHandle);

impl Drop for AbortDispatch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

// Poll native admission on its own stack, outside the coordinator or MCP
// request. Dropping the caller must also cancel the pending admission.
pub(super) async fn isolated_admission<T: Send + 'static, Fut>(
    admission: impl FnOnce() -> Fut + Send,
) -> Result<T, AppIpcError>
where
    Fut: Future<Output = Result<T, AppIpcError>> + Send + 'static,
{
    let dispatch = tokio::spawn(boxed_rpc(admission));
    let _abort_on_drop = AbortDispatch(dispatch.abort_handle());
    dispatch.await.map_err(|error| {
        AppIpcError::new(
            "dispatch_rejected",
            format!("Assistant turn admission: {error}"),
        )
    })?
}

impl RuntimeWorkRpcHandler {
    // Separate poll functions keep unrelated RPC branches off each worker's stack.
    pub(super) fn dispatch_method<'a>(
        &'a self,
        method: &'a str,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        match method {
            "runtime.coordination.contexts"
            | "runtime.coordination.snapshot"
            | "runtime.coordination.commit"
            | "runtime.coordination.wake"
            | "runtime.coordination.status" => {
                boxed_rpc(move || async move { self.coordination_rpc(method, payload).await })
            }
            "runtime.stand_in.assignment_tasks" => {
                boxed_rpc(move || async move { self.stand_in_assignment_tasks(payload) })
            }
            "runtime.stand_in.telemetry.configure"
            | "runtime.stand_in.telemetry.list"
            | "runtime.stand_in.telemetry.ack" => {
                boxed_rpc(move || async move { self.stand_in_telemetry_rpc(method, payload).await })
            }
            "runtime.stand_in.list" => {
                boxed_rpc(move || async move { self.list_stand_in_settings(payload).await })
            }
            "runtime.stand_in.device_identity" => boxed_rpc(move || async move {
                Ok(json!({"deviceId":self.device_id,"backendDeviceId":self.cloud_device_id()?}))
            }),
            "runtime.stand_in.personal.get" => {
                boxed_rpc(
                    move || async move { self.personal_stand_in_settings(payload, false).await },
                )
            }
            "runtime.stand_in.binding" => {
                boxed_rpc(move || async move { self.stand_in_binding(payload) })
            }
            "runtime.stand_in.personal.lifecycle" => {
                boxed_rpc(move || async move { self.personal_stand_in_lifecycle(payload).await })
            }
            "runtime.stand_in.onboarding.get" | "runtime.stand_in.onboarding.complete" => {
                boxed_rpc(
                    move || async move { self.stand_in_onboarding_rpc(method, payload).await },
                )
            }
            "runtime.stand_in.share.definition" => {
                boxed_rpc(move || async move { self.stand_in_share_definition(payload).await })
            }
            "runtime.stand_in.share.list"
            | "runtime.stand_in.share.search_users"
            | "runtime.stand_in.share.publish"
            | "runtime.stand_in.share.direct"
            | "runtime.stand_in.share.revoke" => {
                boxed_rpc(move || async move { self.share_stand_in_cloud(method, payload).await })
            }
            "runtime.stand_in.share.copy" => {
                boxed_rpc(move || async move { self.copy_stand_in_share(payload).await })
            }
            "runtime.stand_in.personal.save" => {
                boxed_rpc(
                    move || async move { self.personal_stand_in_settings(payload, true).await },
                )
            }
            "runtime.stand_in.conversation" => {
                boxed_rpc(move || async move { self.stand_in_conversation(payload).await })
            }
            "runtime.stand_in.assistant_message" => {
                boxed_rpc(move || async move { self.stand_in_assistant_message(payload).await })
            }
            "runtime.project_coordinator.conversation" => {
                boxed_rpc(
                    move || async move { self.project_coordinator_conversation(payload).await },
                )
            }
            "runtime.project_coordinator.adopt_personal_team" => {
                boxed_rpc(move || async move { self.adopt_local_personal_team(payload).await })
            }
            "runtime.issue_coordination.get"
            | "runtime.issue_coordination.submit"
            | "runtime.issue_coordination.decide" => {
                boxed_rpc(
                    move || async move { self.local_issue_coordination(method, payload).await },
                )
            }
            "runtime.project_coordinator.binding.get"
            | "runtime.project_coordinator.binding.save" => boxed_rpc(move || async move {
                self.project_coordination_binding(method, payload).await
            }),
            "runtime.project_coordinator.command.get"
            | "runtime.project_coordinator.command.dispatch" => boxed_rpc(move || async move {
                self.project_coordination_command(method, payload).await
            }),
            "runtime.project_coordinator.processing.get"
            | "runtime.project_coordinator.processing.check" => boxed_rpc(move || async move {
                self.project_coordination_processing(method, payload).await
            }),
            "runtime.stand_in.processing.status" => {
                boxed_rpc(move || async move { self.stand_in_processing_status(payload) })
            }
            "runtime.stand_in.processing.check" => {
                boxed_rpc(move || async move { self.check_stand_in_processing(payload).await })
            }
            "runtime.stand_in.memory.list" => {
                boxed_rpc(move || async move { self.stand_in_memory(payload, "list") })
            }
            "runtime.stand_in.memory.rework_report" => boxed_rpc(move || async move {
                let user = super::runtime_owner::runtime_user(&payload)?;
                let role = super::stand_in_tasks::required(&payload, "roleId")?;
                self.role_rework_report(user, role, None).await
            }),
            "runtime.stand_in.memory.save" => {
                boxed_rpc(move || async move { self.stand_in_memory(payload, "save") })
            }
            "runtime.stand_in.memory.delete" => {
                boxed_rpc(move || async move { self.stand_in_memory(payload, "delete") })
            }
            "runtime.stand_in.memory.rules.list" => {
                boxed_rpc(move || async move { self.stand_in_memory(payload, "list_rules") })
            }
            "runtime.stand_in.memory.rules.delete" => {
                boxed_rpc(move || async move { self.stand_in_memory(payload, "delete_rule") })
            }
            "runtime.stand_in.proposal.get" => {
                boxed_rpc(move || async move { self.stand_in_proposal(payload, false).await })
            }
            "runtime.stand_in.learning.run" => {
                boxed_rpc(move || async move { self.run_stand_in_learning(payload).await })
            }
            "runtime.stand_in.proposal.resolve" => {
                boxed_rpc(move || async move { self.stand_in_proposal(payload, true).await })
            }
            "runtime.connections.host" => {
                boxed_rpc(move || async move { self.configure_connection_host(payload) })
            }
            "runtime.connections.catalog" => {
                boxed_rpc(
                    move || async move { self.connection_call("catalog", None, payload).await },
                )
            }
            "runtime.connections.readiness" => boxed_rpc(move || async move {
                let mut payload = payload;
                let provider = string_field(&payload, "providerId")
                    .ok_or_else(|| AppIpcError::bad_request("providerId is required"))?;
                payload["readiness"] = json!(true);
                self.connection_call("check", Some(&provider), payload)
                    .await
            }),
            "runtime.connections.observations.sync" => {
                boxed_rpc(
                    move || async move { self.sync_cloud_connection_subscription(payload).await },
                )
            }
            "runtime.connections.subscriptions.cancel" => boxed_rpc(move || async move {
                self.cancel_connection_subscription_from_ui(payload).await
            }),
            "runtime.connections.observations.refresh" => {
                boxed_rpc(move || async move { self.refresh_connection_observation(payload).await })
            }
            "runtime.connections.observers.start" => boxed_rpc(move || async move {
                self.connection_observer_operation("start", payload).await
            }),
            "runtime.connections.observers.renew" => boxed_rpc(move || async move {
                self.connection_observer_operation("renew", payload).await
            }),
            "runtime.connections.observers.refresh" => boxed_rpc(move || async move {
                self.connection_observer_operation("refresh", payload).await
            }),
            "runtime.connections.observers.stop" => boxed_rpc(move || async move {
                self.connection_observer_operation("stop", payload).await
            }),
            "runtime.connections.git.read" => {
                boxed_rpc(move || async move { self.read_connected_git(payload).await })
            }
            "runtime.connections.observations.collect" => boxed_rpc(move || async move {
                self.collect_cloud_connection_observation(payload).await
            }),
            "runtime.connections.git.webhooks" => {
                boxed_rpc(move || async move { self.git_connection_webhook(payload).await })
            }
            "runtime.connections.git.authTarget" => boxed_rpc(move || async move {
                super::super::local_connector_auth::gitlab_cli::target(&payload)
            }),
            "runtime.connections.dependencies.inventory" => boxed_rpc(move || async move {
                if payload["localOnly"] == true {
                    return super::super::connection_dependencies::local_inventory(
                        &payload["sources"],
                    )
                    .await;
                }
                if let Some(references) = payload.get("references") {
                    return super::super::connection_dependencies::scoped_inventory(
                        &self.codex_app_server,
                        references,
                        self.managed_connection_scope(),
                        self.handle_codex_app_server_rpc(
                            json!({"method":"plugin/installed","params":{"cwds":[]}}),
                        ),
                    )
                    .await;
                }
                self.handle_codex_app_server_rpc(
                    json!({"method":"plugin/installed","params":{"cwds":[]}}),
                )
                .await
            }),
            "runtime.connections.resources" => boxed_rpc(move || async move {
                {
                    self.connection_call(
                        "listResources",
                        payload["providerId"].as_str(),
                        payload.clone(),
                    )
                    .await
                }
            }),
            "runtime.project_programs.manage" => {
                boxed_rpc(move || async move { self.project_program_command(payload).await })
            }
            "runtime.connections.email.accounts" => boxed_rpc(move || async move {
                let mut payload = payload;
                if !matches!(payload["action"].as_str(), Some("list" | "save" | "remove")) {
                    return Err(AppIpcError::bad_request("Unsupported email account action"));
                }
                let Some(object) = payload.as_object_mut() else {
                    return Err(AppIpcError::bad_request(
                        "Email account payload must be an object",
                    ));
                };
                object.remove("expectedOwnerId");
                let owner = if self.cloud_connection_observations.load(Ordering::Acquire) {
                    Some(self.resolve_or_initialize_runtime_owner().await?)
                } else {
                    self.resolve_or_initialize_runtime_owner().await.ok()
                };
                if let Some(owner) = owner {
                    if object
                        .get("userId")
                        .is_some_and(|id| id.as_i64() != Some(owner))
                    {
                        return Err(AppIpcError::permission_denied(
                            "Email account request belongs to another account",
                        ));
                    }
                    object.insert("expectedOwnerId".into(), json!(owner));
                }
                self.connection_call(
                    "manageEmailAccounts",
                    Some(crate::task_runtime::personal_stand_in::EMAIL_PROVIDER),
                    payload,
                )
                .await
            }),
            "runtime.connections.dependencies.install" => {
                boxed_rpc(
                    move || async move { self.install_connection_dependencies(payload).await },
                )
            }
            "runtime.connections.mcp" => boxed_rpc(move || async move {
                {
                    let provider = string_field(&payload, "providerId")
                        .ok_or_else(|| AppIpcError::bad_request("providerId is required"))?;
                    let declaration = super::super::connection_host::declared_dependency(
                        &provider,
                        &payload["source"],
                        payload["dependencyAlias"].as_str(),
                    )?;
                    super::super::connection_reader::read(
                        &self.codex_app_server,
                        "runtime.connections.mcp",
                        payload,
                        declaration,
                        true,
                        || self.managed_connection_scope(),
                    )
                    .await
                }
            }),
            "runtime.connections.managedPackages" => {
                boxed_rpc(move || async move { self.managed_connection_packages(payload).await })
            }
            "runtime.connections.cliAction" => boxed_rpc(move || async move {
                super::super::connection_action_lease::handle_cli_action(
                    payload,
                    self.managed_connection_scope(),
                    super::super::connection_host::declared_action_tool,
                )
                .await
            }),
            "runtime.connections.cli" => boxed_rpc(move || async move {
                {
                    let provider = string_field(&payload, "providerId")
                        .ok_or_else(|| AppIpcError::bad_request("providerId is required"))?;
                    let declaration = super::super::connection_host::declared_dependency(
                        &provider,
                        &payload["source"],
                        payload["dependencyAlias"].as_str(),
                    )?;
                    super::super::connection_cli::request(
                        payload,
                        declaration["cliReadTools"].clone(),
                        self.managed_connection_scope(),
                    )
                    .await
                }
            }),
            "runtime.stand_in.work.list" => {
                boxed_rpc(move || async move { self.list_connection_stand_in_work(payload) })
            }
            "runtime.stand_in.role_task.branches" => {
                boxed_rpc(move || async move { self.stand_in_role_branches(&payload) })
            }
            "runtime.stand_in.role_task.cancel" => {
                boxed_rpc(move || async move { self.request_role_cancellation(payload).await })
            }
            "runtime.stand_in.role_task.retry" => {
                boxed_rpc(move || async move { self.request_role_retry(payload).await })
            }
            "runtime.stand_in.work.messages" => {
                boxed_rpc(move || async move { self.connection_stand_in_messages(payload) })
            }
            "runtime.stand_in.work.run" => {
                boxed_rpc(move || async move { self.run_connection_stand_in_work(payload).await })
            }
            "runtime.stand_in.work.adjust" => {
                boxed_rpc(move || async move { self.adjust_connection_stand_in_work(payload) })
            }
            "runtime.stand_in.work.organize" => {
                boxed_rpc(move || async move { self.organize_connection_stand_in_work(payload) })
            }
            "runtime.stand_in.source.retry" => {
                boxed_rpc(move || async move { self.retry_connection_source(payload) })
            }
            "runtime.stand_in.get" => {
                boxed_rpc(move || async move { self.stand_in_settings(payload, false).await })
            }
            "runtime.stand_in.save" => {
                boxed_rpc(move || async move { self.stand_in_settings(payload, true).await })
            }
            "runtime.stand_in.run" => {
                boxed_rpc(move || async move { self.run_stand_in(payload).await })
            }
            "runtime.stand_in.assignment" => boxed_rpc(move || async move {
                {
                    self.handle_stand_in_assignment(payload).await?;
                    Ok(json!({"success":true}))
                }
            }),
            "runtime.mcp_apps.request" => {
                boxed_rpc(move || async move { self.mcp_app_request(payload).await })
            }
            "runtime.tasks.list" => {
                boxed_rpc(move || async move { self.list_tasks(&payload).await })
            }
            "runtime.tasks.get" => {
                boxed_rpc(move || async move { self.get_task_with_active_provider(&payload).await })
            }
            "runtime.tasks.acp_config" => {
                boxed_rpc(move || async move { self.acp_config_rpc(payload) })
            }
            "runtime.tasks.permissions.set" => {
                boxed_rpc(move || async move { self.set_stand_in_task_permissions(payload).await })
            }
            "runtime.tasks.inspect_live_diagnostics" => {
                boxed_rpc(move || async move { self.inspect_live_conversation(&payload).await })
            }
            "runtime.diagnostics.tail_logs" => {
                boxed_rpc(move || async move { self.tail_diagnostics_logs(&payload).await })
            }
            "runtime.tasks.running_count" => {
                boxed_rpc(move || async move { Ok(self.running_task_count()) })
            }
            "runtime.tasks.search" => {
                boxed_rpc(move || async move { self.search_tasks(payload).await })
            }
            "runtime.tasks.transcript" => {
                boxed_rpc(move || async move { self.transcript(payload).await })
            }
            "runtime.tasks.transcript.search" => {
                boxed_rpc(move || async move { self.search_transcript(payload).await })
            }
            "runtime.tasks.transcript.sync_status" => {
                boxed_rpc(move || async move { self.transcript_sync_status(payload) })
            }
            "runtime.tasks.transcript.enrollment" => {
                boxed_rpc(move || async move { self.transcript_enrollment(payload) })
            }
            "runtime.tasks.transcript.portable_turn" => {
                boxed_rpc(move || async move { self.portable_transcript_turn(payload) })
            }
            "runtime.tasks.transcript.export" => {
                boxed_rpc(move || async move { self.export_transcript_segment(payload).await })
            }
            "runtime.tasks.transcript.restore" => {
                boxed_rpc(move || async move { self.restore_transcript_segments(payload).await })
            }
            "runtime.tasks.transcript.acknowledge" => {
                boxed_rpc(move || async move { self.acknowledge_transcript_turn(payload) })
            }
            "runtime.tasks.open_platform_task" => {
                boxed_rpc(move || async move { self.open_platform_task(payload).await })
            }
            "runtime.tasks.create" => {
                boxed_rpc(move || async move { self.create_task(payload).await })
            }
            "runtime.tasks.create_from_intent" => boxed_rpc(move || async move {
                let payload = self.compile_creation_intent(payload).await?;
                self.create_task(payload).await
            }),
            "runtime.collaboration.dispatch" => {
                boxed_rpc(move || async move { self.create_collaboration_dispatch(payload).await })
            }
            "runtime.text.generate" => {
                boxed_rpc(move || async move { self.generate_text(payload).await })
            }
            "runtime.text.predict_reply" => {
                boxed_rpc(move || async move { self.predict_reply(payload).await })
            }
            "runtime.reply_prediction.learning.get" => {
                boxed_rpc(move || async move { self.get_reply_prediction_learning().await })
            }
            "runtime.reply_prediction.learning.save" => {
                boxed_rpc(move || async move { self.save_reply_prediction_learning(payload).await })
            }
            "runtime.reply_prediction.learning.run" => {
                boxed_rpc(move || async move { self.run_reply_prediction_learning(payload).await })
            }
            "runtime.reply_prediction.learning.undo" => {
                boxed_rpc(move || async move { self.undo_reply_prediction_learning().await })
            }
            "runtime.reply_prediction.learning.clear" => {
                boxed_rpc(
                    move || async move { self.clear_reply_prediction_learning(payload).await },
                )
            }
            "runtime.text.cancel" => {
                boxed_rpc(move || async move { self.cancel_text_generation(payload) })
            }
            "runtime.tasks.fork_at_turn" => {
                boxed_rpc(move || async move { self.fork_task_at_turn(payload).await })
            }
            "runtime.tasks.commands.get" => {
                boxed_rpc(move || async move { self.review_command_receipt(payload).await })
            }
            "runtime.tasks.commands.resolve" => {
                boxed_rpc(move || async move { self.resolve_command_owner(payload).await })
            }
            "runtime.tasks.send" => {
                boxed_rpc(move || async move { self.send_message_from_owner(payload, true).await })
            }
            "runtime.tasks.interrupt_and_send" => {
                boxed_rpc(move || async move { self.interrupt_and_send(payload).await })
            }
            "runtime.tasks.guidance" => boxed_rpc(move || async move {
                self.send_guidance_with_context(payload, None, true).await
            }),
            "runtime.tasks.compact" => {
                boxed_rpc(move || async move { self.compact_task(payload).await })
            }
            "runtime.tasks.background_terminals.clean" => {
                boxed_rpc(move || async move { self.clean_background_terminals(payload).await })
            }
            "runtime.tasks.prepare_fork_transfer" => {
                boxed_rpc(move || async move { self.prepare_fork_transfer(payload).await })
            }
            "runtime.tasks.import_fork" => {
                boxed_rpc(move || async move { self.import_fork(payload).await })
            }
            "runtime.tasks.archive" => {
                boxed_rpc(move || async move { self.archive_task(payload).await })
            }
            "runtime.tasks.rename" => {
                boxed_rpc(move || async move { self.rename_task(payload).await })
            }
            "runtime.tasks.cancel" => {
                boxed_rpc(move || async move { self.cancel_task(payload).await })
            }
            "runtime.tasks.force_start" => {
                boxed_rpc(move || async move { self.force_start_task(payload).await })
            }
            "runtime.tasks.queue.reorder" => {
                boxed_rpc(move || async move { self.reorder_queued_task(payload).await })
            }
            "runtime.automations.list" => {
                boxed_rpc(move || async move { self.list_automations().await })
            }
            "runtime.automations.get" => {
                boxed_rpc(move || async move { self.get_automation(payload).await })
            }
            "runtime.automations.create" => {
                boxed_rpc(move || async move { self.create_automation(payload).await })
            }
            "runtime.automations.update" => {
                boxed_rpc(move || async move { self.update_automation(payload).await })
            }
            "runtime.automations.delete" => {
                boxed_rpc(move || async move { self.delete_automation(payload).await })
            }
            "runtime.automations.toggle" => {
                boxed_rpc(move || async move { self.toggle_automation(payload).await })
            }
            "runtime.automations.run_now" => {
                boxed_rpc(move || async move { self.run_automation_now(payload).await })
            }
            "runtime.automation_runs.list" => {
                boxed_rpc(move || async move { self.list_automation_runs(payload).await })
            }
            "runtime.automation_runs.missed" => {
                boxed_rpc(move || async move { self.list_missed_schedules(payload).await })
            }
            "runtime.tasks.sequence.get"
            | "runtime.tasks.sequence.append"
            | "runtime.tasks.sequence.change" => {
                boxed_rpc(
                    move || async move { self.control_message_sequence(method, payload).await },
                )
            }
            "runtime.tasks.goal.get" => {
                boxed_rpc(move || async move { self.get_task_goal(payload).await })
            }
            "runtime.tasks.goal.set" => {
                boxed_rpc(move || async move { self.set_task_goal(payload).await })
            }
            "runtime.tasks.goal.clear" => {
                boxed_rpc(move || async move { self.clear_task_goal(payload).await })
            }
            "runtime.tasks.supervisor.get" => {
                boxed_rpc(move || async move { self.get_task_supervisor(payload).await })
            }
            "runtime.tasks.supervisor.set" => {
                boxed_rpc(move || async move { self.set_task_supervisor(payload).await })
            }
            "runtime.tasks.supervisor.clear" => {
                boxed_rpc(move || async move { self.clear_task_supervisor(payload).await })
            }
            "runtime.tasks.supervisor.run_now" | "runtime.tasks.supervisor.review_now" => {
                boxed_rpc(move || async move { self.run_task_supervisor_now(payload).await })
            }
            "runtime.tasks.supervisor.resolve" => {
                boxed_rpc(move || async move { self.resolve_task_supervisor(payload).await })
            }
            "runtime.tasks.handoff.segments" => {
                boxed_rpc(move || async move { self.list_handoff_segments(payload).await })
            }
            "runtime.tasks.handoff.retry" => {
                boxed_rpc(move || async move { self.retry_handoff_segment(payload).await })
            }
            "runtime.keybindings.get" => {
                boxed_rpc(move || async move { self.get_keybindings().await })
            }
            "runtime.keybindings.update" => {
                boxed_rpc(move || async move { self.update_keybindings(payload).await })
            }
            "runtime.settings.get" => {
                boxed_rpc(move || async move { self.get_runtime_settings().await })
            }
            "runtime.settings.update" => {
                boxed_rpc(move || async move { self.update_runtime_settings(payload).await })
            }
            "runtime.capacity.get" => {
                boxed_rpc(move || async move { self.get_runtime_capacity().await })
            }
            "runtime.hooks.list" | "runtime.hooks.reload" => {
                boxed_rpc(move || async move { Ok(json!({"plugins": self.hook_service.list()})) })
            }
            "runtime.hooks.create" => {
                boxed_rpc(move || async move { self.create_hook(payload).await })
            }
            "runtime.hooks.install" => {
                boxed_rpc(move || async move { self.install_hook(payload).await })
            }
            "runtime.hooks.update" => {
                boxed_rpc(move || async move { self.update_hook(payload).await })
            }
            "runtime.hooks.set_enabled" => {
                boxed_rpc(move || async move { self.set_hook_enabled(payload).await })
            }
            "runtime.hooks.delete" => {
                boxed_rpc(move || async move { self.delete_hook(payload).await })
            }
            "runtime.hooks.reveal" => {
                boxed_rpc(move || async move { self.reveal_hook(payload).await })
            }
            "runtime.hooks.test" => boxed_rpc(move || async move { self.test_hook(payload).await }),
            "runtime.runner.catalog" => boxed_rpc(move || async move {
                if let Some(projects) = payload.get("codeProjects") {
                    return self.control_list_projects(projects, true);
                }
                if let Some(lookup) = payload.get("acpLookup") {
                    let page = self.acp_runner_model_lookup(lookup.clone()).await?;
                    return Ok(json!({
                        "acpLookup":true, "paged":lookup["paged"] == true,
                        "models":page.models, "next_cursor":page.next_cursor
                    }));
                }
                if payload["runtimesOnly"] == true {
                    return self.runner_catalog_available_runtimes().await;
                }
                if payload["inventoryOnly"] == true {
                    if payload["installationsOnly"] == true {
                        return self.runner_installations().await;
                    }
                    if payload["billingOnly"] == true {
                        return super::acp_providers::app_key::billing_snapshot().await;
                    }
                    return self.runner_catalog_inventory().await;
                }
                if payload["backendReport"] == true {
                    return self
                        .runner_catalog()
                        .await
                        .map(super::runner_catalog::backend_capability_report);
                }
                if payload["includeCodex"] == false {
                    self.runner_catalog_snapshot(false).await
                } else {
                    self.runner_catalog().await
                }
            }),
            "runtime.models.sync_creation_profiles" => {
                boxed_rpc(move || async move { self.sync_creation_model_profiles(payload) })
            }
            "runtime.runner.acp_provider.auth.start"
            | "runtime.runner.acp_provider.auth.verify_account"
            | "runtime.runner.acp_provider.auth.status"
            | "runtime.runner.acp_provider.auth.complete"
            | "runtime.runner.acp_provider.auth.cancel"
            | "runtime.runner.acp_provider.usage" => {
                boxed_rpc(move || async move { self.provider_account_rpc(method, payload).await })
            }
            "runtime.runner.acp_provider.list" => {
                boxed_rpc(move || async move { self.list_acp_providers(payload).await })
            }
            "runtime.runner.acp_provider.sessions" => {
                boxed_rpc(move || async move { self.acp_native_sessions(payload).await })
            }
            "runtime.runner.acp_provider.account" => {
                boxed_rpc(move || async move { self.acp_account(payload).await })
            }
            "runtime.runner.acp_provider.save" => {
                boxed_rpc(move || async move { self.write_acp_provider(payload).await })
            }
            "runtime.runner.acp_provider.remove" => {
                boxed_rpc(move || async move { self.remove_acp_provider(payload) })
            }
            "runtime.runner.local_models.replace" => {
                boxed_rpc(move || async move { self.replace_local_runner_models(payload) })
            }
            "runtime.python.has_demand" => boxed_rpc(move || async move {
                crate::python_runtime::prewarm::has_demand()
                    .await
                    .map(|demanded| json!({"demanded": demanded}))
                    .map_err(|message| AppIpcError::new("python_demand_unavailable", message))
            }),
            "runtime.codex.models.list" => {
                boxed_rpc(move || async move { self.list_codex_models(payload).await })
            }
            "runtime.codex.ensure_started" => {
                boxed_rpc(move || async move { self.ensure_codex_started().await })
            }
            "runtime.codex.auth.read" => {
                boxed_rpc(move || async move { self.read_codex_account().await })
            }
            "runtime.codex.accounts.list" => {
                boxed_rpc(move || async move { self.list_codex_accounts().await })
            }
            "runtime.codex.accounts.switch" => {
                boxed_rpc(move || async move { self.switch_codex_account(payload).await })
            }
            "runtime.codex.auth.login.start" => {
                boxed_rpc(move || async move { self.start_codex_login(payload).await })
            }
            "runtime.codex.auth.login.cancel" => {
                boxed_rpc(move || async move { self.cancel_codex_login(payload).await })
            }
            "runtime.codex.catalog.custom.write" => {
                boxed_rpc(move || async move { self.write_custom_codex_catalog(payload).await })
            }
            "runtime.codex.catalog.overrides.read" => {
                boxed_rpc(move || async move { self.read_codex_model_overrides(payload).await })
            }
            "runtime.codex.catalog.overrides.write" => {
                boxed_rpc(move || async move { self.write_codex_model_override(payload).await })
            }
            "runtime.codex.catalog.overrides.delete" => {
                boxed_rpc(move || async move { self.delete_codex_model_override(payload).await })
            }
            "runtime.codex.instructions.read" => {
                boxed_rpc(move || async move { self.read_codex_instructions().await })
            }
            "runtime.codex.instructions.write" => {
                boxed_rpc(move || async move { self.write_codex_instructions(payload).await })
            }
            "runtime.codex.personality.read" => {
                boxed_rpc(move || async move { self.read_codex_personality().await })
            }
            "runtime.codex.personality.write" => {
                boxed_rpc(move || async move { self.write_codex_personality(payload).await })
            }
            "runtime.codex.plugin.install_local_first" => {
                boxed_rpc(move || async move { self.install_local_plugin(payload).await })
            }
            "runtime.codex.marketplace.check_updates" => {
                boxed_rpc(move || async move { self.check_git_marketplace_versions(payload).await })
            }
            "runtime.codex.marketplace.list_configured" => {
                boxed_rpc(move || async move { self.list_configured_marketplaces().await })
            }
            "runtime.codex.plugin.sync_bundled" => {
                boxed_rpc(move || async move { self.sync_bundled_plugin(payload).await })
            }
            "runtime.codex.plugin.uninstall_local" => {
                boxed_rpc(move || async move { self.uninstall_local_plugin(payload).await })
            }
            "runtime.codex.plugin.reconcile_bundled_marketplace" => boxed_rpc(move || async move {
                self.reconcile_bundled_plugin_marketplace(payload).await
            }),
            "runtime.codex.rate_limits.read" => {
                boxed_rpc(move || async move { self.read_codex_rate_limits().await })
            }
            "runtime.codex.runtime_config.update" => {
                boxed_rpc(move || async move { self.update_codex_runtime_config(payload).await })
            }
            "runtime.codex.app_server.restart" => {
                boxed_rpc(move || async move { self.restart_codex_app_server(payload).await })
            }
            "runtime.codex.app_server.request" => {
                boxed_rpc(move || async move { self.handle_codex_app_server_rpc(payload).await })
            }
            "runtime.codex.stream_debug.get" => {
                boxed_rpc(move || async move { self.get_codex_stream_debug().await })
            }
            "runtime.codex.stream_debug.set" => {
                boxed_rpc(move || async move { self.set_codex_stream_debug(payload).await })
            }
            "runtime.harness_proxy.register" => {
                boxed_rpc(move || async move { self.register_harness_proxy(payload).await })
            }
            "runtime.harness_proxy.unregister" => {
                boxed_rpc(move || async move { self.unregister_harness_proxy(payload).await })
            }
            "runtime.decision_proxy.register" => {
                boxed_rpc(move || async move { self.register_decision_proxy(payload).await })
            }
            "runtime.decision_proxy.unregister" => {
                boxed_rpc(move || async move { self.unregister_decision_proxy(payload).await })
            }
            "runtime.harness_context.register" => {
                boxed_rpc(move || async move { self.register_harness_context(payload).await })
            }
            "runtime.harness_context.unregister" => {
                boxed_rpc(move || async move { self.unregister_harness_context(payload).await })
            }
            "runtime.connectors.configure" => {
                boxed_rpc(move || async move { self.connectors.configure(payload).await })
            }
            "runtime.connectors.clear" => {
                boxed_rpc(move || async move { self.connectors.clear(payload).await })
            }
            "runtime.connectors.status" => {
                boxed_rpc(move || async move { self.connectors.status().await })
            }
            "runtime.connectors.tools" => {
                boxed_rpc(move || async move { self.connectors.tools().await })
            }
            "runtime.connectors.call" => {
                boxed_rpc(move || async move { self.connectors.call(payload).await })
            }
            "runtime.connectors.apps.sync" => {
                boxed_rpc(move || async move { self.connectors.sync_apps(payload).await })
            }
            "runtime.local_connector_auth.health" => boxed_rpc(move || async move {
                super::super::local_connector_auth::health(payload).await
            }),
            "runtime.local_connector_auth.start" => boxed_rpc(move || async move {
                super::super::local_connector_auth::start(payload).await
            }),
            "runtime.local_connector_auth.poll" => {
                boxed_rpc(
                    move || async move { super::super::local_connector_auth::poll(payload).await },
                )
            }
            "runtime.local_connector_auth.cancel" => boxed_rpc(move || async move {
                super::super::local_connector_auth::cancel(payload).await
            }),
            "runtime.local_connector_auth.logout" => boxed_rpc(move || async move {
                super::super::local_connector_auth::logout(payload).await
            }),
            "runtime.archived_conversations.list" => {
                boxed_rpc(move || async move { self.list_archived_conversations(payload).await })
            }
            "runtime.archived_conversations.unarchive" => {
                boxed_rpc(move || async move { self.unarchive_task(payload).await })
            }
            "runtime.archived_conversations.delete" => {
                boxed_rpc(move || async move { self.delete_archived_task(payload).await })
            }
            "runtime.archived_conversations.delete_bulk" => {
                boxed_rpc(move || async move { self.delete_archived_tasks_bulk(payload).await })
            }
            "runtime.archived_conversations.cleanup_preview" => boxed_rpc(move || async move {
                self.preview_archived_conversation_cleanup(payload).await
            }),
            "runtime.archived_conversations.cleanup" => {
                boxed_rpc(move || async move { self.cleanup_archived_conversations(payload).await })
            }
            "runtime.archived_conversations.archive_project" => {
                boxed_rpc(move || async move { self.archive_project_conversations(payload).await })
            }
            "runtime.archived_conversations.archive_all" => {
                boxed_rpc(move || async move { self.archive_all_conversations().await })
            }
            "runtime.worktrees.capabilities" => {
                boxed_rpc(move || async move { self.get_worktree_capabilities().await })
            }
            "runtime.worktrees.preflight" => {
                boxed_rpc(move || async move { self.preflight_worktree(payload).await })
            }
            "runtime.worktrees.settings.get" => {
                boxed_rpc(move || async move { self.get_worktree_settings().await })
            }
            "runtime.worktrees.settings.update" => {
                boxed_rpc(move || async move { self.update_worktree_settings(payload).await })
            }
            "runtime.worktrees.prepare" => {
                boxed_rpc(move || async move { self.prepare_worktree(payload).await })
            }
            "runtime.worktrees.list" => {
                boxed_rpc(move || async move { self.list_worktrees().await })
            }
            "runtime.worktrees.delete" => {
                boxed_rpc(move || async move { self.delete_worktree(payload).await })
            }
            "runtime.worktrees.apply_issue_cleanup" => {
                boxed_rpc(move || async move { self.apply_issue_worktree_cleanup(payload).await })
            }
            "runtime.worktrees.restore" => {
                boxed_rpc(move || async move { self.restore_worktree(payload).await })
            }
            "runtime.worktrees.prune" => {
                boxed_rpc(move || async move { self.prune_worktrees().await })
            }
            "runtime.workspaces.open" => {
                boxed_rpc(move || async move { self.open_workspace(payload).await })
            }
            "runtime.projects.browse_directories" => {
                boxed_rpc(move || async move { self.browse_project_directories(payload).await })
            }
            "runtime.projects.upsert_local" => {
                boxed_rpc(move || async move { self.upsert_local_project(payload).await })
            }
            "runtime.workspaces.rename" => {
                boxed_rpc(move || async move { self.rename_workspace(payload).await })
            }
            "runtime.workspaces.remove" => {
                boxed_rpc(move || async move { self.remove_workspace(payload).await })
            }
            "runtime.composer.catalog.read" => {
                boxed_rpc(move || async move { self.read_composer_catalog(payload).await })
            }
            "runtime.composer.plugin_image.read" => {
                boxed_rpc(move || async move { self.read_composer_plugin_image(payload).await })
            }
            "runtime.workspace.search" => {
                boxed_rpc(move || async move { self.search_workspace(payload).await })
            }
            "runtime.workspace.read" => {
                boxed_rpc(move || async move { self.read_workspace(payload).await })
            }
            "runtime.sidebar.projects.reorder" => {
                boxed_rpc(move || async move { self.reorder_sidebar_projects(payload).await })
            }
            "runtime.sidebar.projects.pin" => {
                boxed_rpc(move || async move { self.pin_sidebar_project(payload).await })
            }
            "runtime.sidebar.projects.appearance" => {
                boxed_rpc(move || async move { self.set_sidebar_project_appearance(payload).await })
            }
            "runtime.sidebar.projects.sync_remote" => {
                boxed_rpc(move || async move { self.sync_sidebar_remote_projects(payload).await })
            }
            "runtime.sidebar.projects.activate" => {
                boxed_rpc(move || async move { self.activate_sidebar_project(payload).await })
            }
            "runtime.sidebar.tasks.reorder" => {
                boxed_rpc(move || async move { self.reorder_sidebar_project_task(payload).await })
            }
            "runtime.sidebar.tasks.pin" => {
                boxed_rpc(move || async move { self.pin_sidebar_task(payload).await })
            }
            unsupported => boxed_rpc(move || async move {
                Err(AppIpcError::new(
                    "unsupported_method",
                    format!("Unsupported runtime RPC method: {unsupported}"),
                ))
            }),
        }
    }
}
