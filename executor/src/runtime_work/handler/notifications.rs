// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::conversation_sessions::PENDING_ISSUE_START;
use crate::runtime_work::store::segment_retention::ClosedHistoryChange;

fn notification_route_request(mut request: ExecutionRequest) -> ExecutionRequest {
    // The active execution owns the opening message. Leave it out of the
    // request cloned by the notification router on every subsequent delta.
    request.extra.remove("runtime_generated_user_message");
    request
}

impl RuntimeWorkRpcHandler {
    pub(super) fn register_scoped_child_route(&self, parent_turn: &ActiveCodexTurn, child: &str) {
        if parent_turn.thread_id == child {
            return;
        }
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        if routing.routes.contains_key(child) {
            return;
        }
        let Some(parent) = routing.routes.get(&parent_turn.thread_id) else {
            return;
        };
        let local_task_id = parent.local_task_id.clone();
        let mut request = parent.request.clone();
        request.subtask_id = parent_turn.turn_id.clone();
        let event_mapper = parent.event_mapper.clone();
        let active = parent.active;
        let generation = next_thread_event_route_generation(&mut routing);
        routing.routes.insert(
            child.to_owned(),
            RuntimeThreadEventRoute {
                chat_delivery: None,
                goal_model_route: None,
                goal_route_revision: 0,
                local_task_id,
                request,
                event_mapper,
                active,
                nested: true,
                generation,
                stand_in_final_turn: None,
                stand_in_child_events: BTreeMap::new(),
            },
        );
        let replay = begin_pending_codex_notification_replays(&mut routing, &[child.to_owned()]);
        drop(routing);
        self.replay_codex_notifications(replay);
    }

    pub(super) async fn ensure_notification_router(&self) {
        if !self.codex_app_server.binary_available().await {
            return;
        }
        if let Err(error) = self.try_ensure_notification_router().await {
            log_executor_event(
                "runtime work notification router subscribe failed",
                &[("error", error)],
            );
        }
    }

    pub(super) async fn try_ensure_notification_router(&self) -> Result<(), String> {
        if self
            .notification_router
            .lock()
            .expect("notification router lock should not be poisoned")
            .as_ref()
            .is_some_and(|task| !task.is_finished())
        {
            return Ok(());
        }

        if !self.codex_app_server.binary_available().await {
            return Err("Codex is not installed on this device".to_owned());
        }
        let notification_rx = self
            .codex_app_server
            .subscribe_runtime_notifications()
            .await?;

        let mut router = self
            .notification_router
            .lock()
            .expect("notification router lock should not be poisoned");
        if router.as_ref().is_some_and(|task| !task.is_finished()) {
            return Ok(());
        }

        let handler = self.clone();
        *router = Some(tokio::spawn(async move {
            handler.run_notification_router(notification_rx).await;
        }));
        Ok(())
    }

    pub(super) async fn run_notification_router(
        &self,
        mut notification_rx: mpsc::Receiver<CodexNotification>,
    ) {
        loop {
            let message = match notification_rx.recv().await {
                Some(message) => message,
                None => {
                    log_executor_event("runtime work notification router closed", &[]);
                    return;
                }
            };

            if message.get("method").and_then(Value::as_str) == Some("codex/app-server/exited") {
                let generation = message.process_generation();
                // A later thread binding must not replay work from a stopped process.
                self.thread_event_routing
                    .lock()
                    .expect("thread event routing lock should not be poisoned")
                    .pending_notifications
                    .retain(|pending| pending.message.process_generation() != generation);
                log_executor_event("runtime work notification router app-server exited", &[]);
                self.publish_codex_account_event("runtime.codex.app_server.exited", &message);
                if !self.codex_app_server.executor_shutdown_requested() {
                    self.settle_native_transport_exit(generation);
                }
                continue;
            }

            self.route_codex_notification(message);
        }
    }

    pub(super) fn route_codex_notification(&self, message: impl Into<CodexNotification>) {
        self.route_codex_notification_inner(message.into(), None);
    }

    fn route_codex_notification_inner(
        &self,
        message: CodexNotification,
        replaying_route: Option<(&str, u64)>,
    ) {
        if message.get("method").and_then(Value::as_str) == Some("account/login/completed") {
            self.publish_codex_account_event("runtime.codex.auth.login.completed", &message);
            return;
        }
        let thread_id =
            codex_notification_thread_id(&message).or_else(|| self.unscoped_route_thread_id());
        let Some(thread_id) = thread_id else {
            debug_unrouted_codex_notification(&message, "missing_thread_id");
            return;
        };
        let notification_turn_id = codex_notification_turn_id(&message);

        if !self.thread_event_route_exists(&thread_id) {
            self.register_thread_event_route_from_store(&thread_id);
        }
        if !self.thread_event_route_exists(&thread_id)
            && codex_started_thread_id(&message).as_deref() == Some(thread_id.as_str())
        {
            self.promote_pending_thread_event_route(&thread_id);
        }

        let child_thread_ids = codex_spawned_child_thread_ids(&message);
        self.store.refresh_index_from_disk_if_changed();
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        let route_generation = routing.routes.get(&thread_id).map(|route| route.generation);
        let replay_generation = replaying_route
            .filter(|(replaying_thread_id, _)| *replaying_thread_id == thread_id)
            .map(|(_, generation)| generation);
        if replay_generation.is_some() && replay_generation != route_generation {
            debug_unrouted_codex_notification(&message, "replay_route_replaced");
            return;
        }
        let route_replaying = routing
            .replaying_route_generations
            .get(&thread_id)
            .is_some_and(|generation| Some(*generation) != replay_generation);
        let Some(route) = routing
            .routes
            .get_mut(&thread_id)
            .filter(|_| !route_replaying)
        else {
            debug_unrouted_codex_notification(
                &message,
                if route_replaying {
                    "route_replaying"
                } else {
                    "route_pending"
                },
            );
            let dropped = if routing.pending_notifications.len() >= MAX_PENDING_CODEX_NOTIFICATIONS
            {
                routing.pending_notifications.pop_front()
            } else {
                None
            };
            routing
                .pending_notifications
                .push_back(PendingCodexNotification { thread_id, message });
            drop(routing);
            if let Some(dropped) = dropped {
                let notification = codex_notification(&dropped.message);
                log_executor_event(
                    "runtime work pending codex notification dropped",
                    &[
                        ("thread_id", dropped.thread_id),
                        ("method", notification.method),
                    ],
                );
            }
            return;
        };
        let local_task_id = route.local_task_id.clone();
        let route_request = route.request.clone();
        let event_mapper = route.event_mapper.clone();
        let route_active = route.active;
        let route_nested = route.nested;
        let stand_in = route_request
            .extra
            .get("origin")
            .is_some_and(crate::runtime_work::is_stand_in_origin);
        let stand_in_completion = (!route_nested && stand_in)
            .then(|| super::stand_in_subagents::observe(route, &message))
            .flatten();
        let nested_command_approval =
            route_nested && message["method"] == "item/commandExecution/requestApproval";
        let (closed_session, parent_allows_command_approval) = self
            .store
            .read_loaded_task(&local_task_id, |link| {
                let closed_session = !route_nested
                    && link
                        .thread_id
                        .as_deref()
                        .is_some_and(|active| active != thread_id)
                    && super::super::conversation_sessions::is_identity_conversation(link);
                let nested_identity = route_nested
                    && super::super::conversation_sessions::is_identity_conversation(link);
                if closed_session || (!nested_identity && !nested_command_approval) {
                    return (closed_session, false);
                }
                let parent_route = link
                    .thread_id
                    .as_ref()
                    .and_then(|id| routing.routes.get(id));
                let same_parent = parent_route.filter(|parent| {
                    !parent.nested
                        && parent.local_task_id == local_task_id
                        && Arc::ptr_eq(&parent.event_mapper, &event_mapper)
                });
                let parent_allows_command_approval = nested_command_approval
                    && same_parent.is_some_and(|parent| {
                        crate::agents::codex_auto_approve_commands(&parent.request)
                    });
                (
                    nested_identity && link.thread_id.is_some() && same_parent.is_none(),
                    parent_allows_command_approval,
                )
            })
            .unwrap_or_default();
        if closed_session {
            return;
        }
        if route_nested && codex_stream_debug_enabled() {
            let notification = codex_notification(&message);
            log_executor_event(
                "runtime work routes nested notification",
                &[
                    ("thread_id", thread_id.clone()),
                    ("method", notification.method),
                    (
                        "item_type",
                        item_type(&notification_item(notification.params)),
                    ),
                    (
                        "item_id",
                        notification_item(notification.params)
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("<none>")
                            .to_owned(),
                    ),
                ],
            );
        }
        for child_thread_id in &child_thread_ids {
            if !routing.routes.contains_key(child_thread_id) {
                let generation = next_thread_event_route_generation(&mut routing);
                let request = if route_nested {
                    route_request.clone()
                } else {
                    self.map_loaded_codex_event_request(
                        &local_task_id,
                        route_request.clone(),
                        notification_turn_id.as_deref(),
                    )
                };
                routing.routes.insert(
                    child_thread_id.clone(),
                    RuntimeThreadEventRoute {
                        chat_delivery: None,
                        goal_model_route: None,
                        goal_route_revision: 0,
                        local_task_id: local_task_id.clone(),
                        request,
                        event_mapper: event_mapper.clone(),
                        active: route_active,
                        nested: true,
                        generation,
                        stand_in_final_turn: None,
                        stand_in_child_events: BTreeMap::new(),
                    },
                );
            }
        }
        use super::stand_in_subagents::ChildEvent;
        let stand_in_result = if let Some(completion) = stand_in_completion {
            routing
                .routes
                .get_mut(&completion.child_thread)
                .filter(|child| {
                    child.nested
                        && child.local_task_id == local_task_id
                        && Arc::ptr_eq(&child.event_mapper, &event_mapper)
                })
                .and_then(|child| {
                    let key = (message.process_generation(), completion.child_turn.clone());
                    ChildEvent::pair(child, key, ChildEvent::ParentCompletion(completion))
                })
        } else if route_nested && stand_in {
            ChildEvent::from_child_completion(&message).and_then(|(key, evidence)| {
                let child = routing.routes.get_mut(&thread_id)?;
                ChildEvent::pair(child, key, ChildEvent::Evidence(evidence))
            })
        } else {
            None
        };
        let pending_replays =
            begin_pending_codex_notification_replays(&mut routing, &child_thread_ids);
        let notification = codex_notification(&message);
        let command_notification = notification.method.starts_with("item/commandExecution/")
            || item_type(&notification_item(notification.params)) == "commandexecution";
        if let Some(started_thread_id) = codex_started_thread_id(&message) {
            self.register_codex_thread_workspace_root(&started_thread_id, &route_request, false);
        }
        drop(routing);

        {
            // Claim, persist, and publish under one lock shared with the execution receiver.
            let _delivery = self
                .codex_notification_delivery
                .lock()
                .unwrap_or_else(|poisoned| {
                    log_executor_event("Codex notification delivery recovered after panic", &[]);
                    poisoned.into_inner()
                });
            if message.claim_runtime_delivery() {
                if stand_in && !route_nested && !child_thread_ids.is_empty() {
                    let item = notification_item(notification.params);
                    let terminal = notification.method == "item/completed"
                        && matches!(
                            item["kind"].as_str(),
                            Some("interrupted" | "cancelled" | "closed")
                        );
                    if item["kind"] != "completed" {
                        self.observe_pending_native_children(
                            &local_task_id,
                            &thread_id,
                            &child_thread_ids,
                            terminal,
                        );
                    }
                }
                let mut message = message;
                let active_execution = self
                    .active_local_executions
                    .lock()
                    .expect("active local execution map lock should not be poisoned")
                    .get(&local_task_id)
                    .map(|execution| (execution.execution_id, execution.stop_requested));
                let method = codex_notification(&message).method;
                if active_execution.is_some_and(|(_, stopped)| stopped)
                    && !command_notification
                    && method.starts_with("item/")
                    && method != super::super::mcp_elicitation::SETTLED_METHOD
                    && method != super::super::codex_user_input::APPROVAL_SETTLED_METHOD
                {
                    return;
                }
                if route_nested
                    && crate::runtime_work::stand_in_requires_confirmation(&route_request)
                {
                    crate::agents::restrict_stand_in_approval(&mut message);
                }
                let root_turn =
                    !route_nested && is_root_codex_turn_event(codex_notification(&message).params);
                if codex_notification_requires_user_input(&message)
                    || method == "mcpServer/elicitation/request"
                {
                    let turn = notification_turn_id.as_deref().filter(|_| root_turn);
                    if let Err(error) =
                        self.invalidate_portable_codex_provenance(&local_task_id, turn)
                    {
                        log_executor_event(
                            "could not preserve native input provenance",
                            &[("error", error.code)],
                        );
                        return;
                    }
                }
                if method == "item/commandExecution/requestApproval"
                    && (parent_allows_command_approval
                        || (root_turn
                            && notification_turn_id.as_deref().is_some_and(|turn_id| {
                                self.store.read_loaded_task(&local_task_id, |link| {
                                    link.thread_id.as_deref() == Some(thread_id.as_str())
                                        && crate::runtime_work::lifecycle::native_execution_state(
                                            link,
                                        )
                                        .is_some_and(
                                            |state| {
                                                state.turn_id.as_deref() == Some(turn_id)
                                                    && state.process_generation
                                                        == Some(message.process_generation())
                                            },
                                        )
                                }) == Some(true)
                            })))
                {
                    let executions = Arc::clone(&self.active_local_executions);
                    let task_id = local_task_id.clone();
                    if self.codex_app_server.answer_routed_command_approval(
                        &route_request,
                        &message,
                        move || {
                            active_execution.is_some_and(|(id, stopped)| {
                                stopped
                                    || executions
                                        .lock()
                                        .expect("active local execution map lock should not be poisoned")
                                        .get(&task_id)
                                        .is_none_or(|current| {
                                            current.execution_id != id || current.stop_requested
                                        })
                            })
                        },
                    ) {
                        return;
                    }
                }
                if root_turn {
                    if !crate::agents::prepare_codex_runtime_notification(
                        &route_request,
                        &mut message,
                    ) {
                        return;
                    }
                    let native = codex_notification(&message);
                    self.apply_native_lifecycle(&local_task_id, &route_request, &message);
                    if native.method == "runtime/overloadRecoverySettled" {
                        return;
                    }
                    if native.method == "turn/started" {
                        if let Some(turn_id) = codex_notification_turn_id(&message) {
                            let accepted = self
                                .store
                                .read_loaded_task(
                                    &local_task_id,
                                    crate::runtime_work::lifecycle::native_execution_state,
                                )
                                .flatten()
                                .filter(|state| {
                                    state.native_sequence == message.sequence()
                                        && state.turn_id.as_deref() == Some(turn_id.as_str())
                                });
                            if let Some(state) = accepted {
                                if let Some((execution_id, false)) = active_execution.filter(|_| {
                                    state.request_turn_id.as_deref() == Some(turn_id.as_str())
                                }) {
                                    self.publish_generated_codex_start(
                                        &local_task_id,
                                        execution_id,
                                        &turn_id,
                                        &route_request,
                                    );
                                }
                                self.begin_active_codex_transcript(
                                    &local_task_id,
                                    &thread_id,
                                    &turn_id,
                                );
                            }
                        }
                    }
                    self.bind_native_mcp_approval(&local_task_id, &mut message);
                    if let Some(turn_id) = codex_notification_turn_id(&message) {
                        self.record_active_codex_transcript_item(
                            &local_task_id,
                            &turn_id,
                            &message,
                        );
                    }
                    if !self.normalize_pending_mcp_elicitation(&local_task_id, &mut message) {
                        return;
                    }
                    self.persist_async_question_interaction(&local_task_id, &message);
                    let native = codex_notification(&message);
                    if native.method == "item/completed" {
                        let item = &native.params["item"];
                        if item["type"] == "agentMessage"
                            && item["text"]
                                .as_str()
                                .is_some_and(|text| !text.trim().is_empty())
                        {
                            if let Some(id) = item["id"].as_str() {
                                self.record_conversation_output(
                                    &route_request,
                                    &local_task_id,
                                    json!([thread_id, native.params["turnId"], id]),
                                );
                            }
                        }
                    }
                    self.persist_public_issue_reply_for_request(
                        &local_task_id,
                        &message,
                        Some(&route_request),
                    );
                    if codex_notification_requires_user_input(&message)
                        || message["method"] == "mcpServer/elicitation/request"
                        || message["method"] == super::super::mcp_elicitation::SETTLED_METHOD
                        || message["method"]
                            == super::super::codex_user_input::APPROVAL_SETTLED_METHOD
                    {
                        self.refresh_pending_user_input_status(&local_task_id);
                    }
                }
                if !route_nested {
                    self.record_background_terminal_notification(&local_task_id, &message);
                    if message["method"] == "item/completed" {
                        let item = &message["params"]["item"];
                        let client_id = item["clientId"]
                            .as_str()
                            .or_else(|| item["client_id"].as_str());
                        let display = client_id.and_then(|client_id| {
                            self.store
                                .read_loaded_task(&local_task_id, |link| {
                                    link.runtime_handle["userMessagePresentations"]
                                        .as_array()?
                                        .iter()
                                        .find(|entry| {
                                            entry["clientUserMessageId"] == client_id
                                                && (entry["guidance"] == true
                                                    || entry["source"]["source"]
                                                        == "connection_event")
                                        })
                                        .cloned()
                                })
                                .flatten()
                        });
                        if let Some(display) = display {
                            if display["guidance"] == true && display["source"]["source"] == "im" {
                                if let Some(turn_id) = notification_turn_id.as_ref() {
                                    self.store.update_task_without_snapshot(
                                        &local_task_id,
                                        |link| {
                                            retain_stand_in_guidance_source(
                                                link,
                                                &json!(turn_id),
                                                &display,
                                            );
                                        },
                                    );
                                }
                            }
                            message["params"]["weworkGuidanceDisplay"] = display;
                        }
                    }
                }
                // The opening item can arrive before the new turn replaces
                // the thread route. The admitted send already owns its input.
                if route_nested || !self.is_opening_user_item(&local_task_id, &message) {
                    let event_request = if route_nested {
                        route_request
                    } else {
                        self.map_loaded_codex_event_request(
                            &local_task_id,
                            route_request,
                            notification_turn_id.as_deref(),
                        )
                    };
                    event_mapper
                        .lock()
                        .expect("thread event mapper lock should not be poisoned")
                        .map(
                            &self.event_tx,
                            &self.device_id,
                            &local_task_id,
                            &event_request,
                            message.into_value(),
                        );
                }
            }
        }
        if let Some((completion, evidence)) = stand_in_result {
            self.schedule_stand_in_subagent_completion(&local_task_id, completion, evidence);
        }
        self.replay_codex_notifications(pending_replays);
    }

    fn is_opening_user_item(&self, task_id: &str, message: &CodexNotification) -> bool {
        if message["method"] != "item/completed" {
            return false;
        }
        let params = &message["params"];
        let item = &params["item"];
        if !is_root_codex_turn_event(params) || item_type(item) != "usermessage" {
            return false;
        }
        let Some(id) = string_field(item, "clientId").or_else(|| string_field(item, "client_id"))
        else {
            return false;
        };
        self.active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(task_id)
            .and_then(|execution| execution.request.as_ref())
            .and_then(|request| {
                request
                    .extra
                    .get("client_user_message_id")
                    .or_else(|| request.extra.get("clientUserMessageId"))
            })
            .and_then(Value::as_str)
            .is_some_and(|client_id| client_id.trim() == id)
    }

    fn publish_codex_account_event(&self, event: &str, message: &CodexNotification) {
        let Some(event_tx) = &self.event_tx else {
            return;
        };
        let mut payload = message["params"].as_object().cloned().unwrap_or_default();
        payload.insert("deviceId".into(), json!(self.device_id));
        payload.insert(
            "processGeneration".into(),
            json!(message.process_generation()),
        );
        let _ = event_tx.send(json!({"type":"event", "event":event, "payload":payload}));
    }

    pub(super) fn register_thread_event_route(
        &self,
        thread_id: &str,
        local_task_id: String,
        request: ExecutionRequest,
        active: bool,
    ) -> bool {
        if !self.bind_local_task_thread(&local_task_id, thread_id, Some(&request)) {
            return false;
        }
        let request = notification_route_request(request);
        let pending_id = pending_thread_event_route_id(&local_task_id);
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        let existing = routing
            .routes
            .remove(thread_id)
            .or_else(|| routing.routes.remove(&pending_id));
        let mut route = existing.unwrap_or_else(|| {
            let generation = next_thread_event_route_generation(&mut routing);
            RuntimeThreadEventRoute::new(local_task_id.clone(), request.clone(), active, generation)
        });
        let mut retired_goal_route = None;
        if route.local_task_id != local_task_id {
            retired_goal_route = route.goal_model_route.take();
            route.generation = next_thread_event_route_generation(&mut routing);
            route.event_mapper = Arc::new(Mutex::new(CodexNotificationEventMapper::default()));
            routing.replaying_route_generations.remove(thread_id);
            routing
                .pending_notifications
                .retain(|notification| notification.thread_id != thread_id);
        }
        let preserve_active_turn_request = route.active
            && !active
            && !is_context_compaction_request(&route.request)
            && is_context_compaction_request(&request);
        route
            .event_mapper
            .lock()
            .expect("thread event mapper lock should not be poisoned")
            .observe_root_thread_id(thread_id);
        if active || route.local_task_id != local_task_id {
            route.chat_delivery =
                crate::plugin_account_auth::broker::chat::delivery(&local_task_id);
        }
        route.local_task_id = local_task_id;
        if !preserve_active_turn_request {
            route.request = request;
        }
        route.active = route.active || active;
        route.nested = false;
        routing.routes.insert(thread_id.to_owned(), route);
        let pending_replay =
            begin_pending_codex_notification_replays(&mut routing, &[thread_id.to_owned()]);
        drop(routing);
        drop(retired_goal_route);
        self.replay_codex_notifications(pending_replay);
        true
    }

    pub(super) fn update_thread_event_route_request(
        &self,
        thread_id: &str,
        local_task_id: &str,
        request: ExecutionRequest,
    ) {
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        if let Some(route) = routing
            .routes
            .get_mut(thread_id)
            .filter(|route| route.local_task_id == local_task_id)
        {
            route.request = notification_route_request(request);
        }
    }

    pub(super) fn repair_legacy_task_activity_time(&self, local_task_id: &str, thread: &Value) {
        if self.is_active_local_task(local_task_id) {
            return;
        }
        let Some(thread_updated_at) = timestamp_ms_field(thread, "updatedAt") else {
            return;
        };
        self.store
            .update_task_without_snapshot(local_task_id, |link| {
                if !link.running
                    && link.completed_at.is_none()
                    && link.updated_at > thread_updated_at
                {
                    link.updated_at = thread_updated_at;
                    link.completed_at = Some(thread_updated_at);
                }
            });
    }

    #[cfg(test)]
    pub(super) fn register_pending_thread_event_route(
        &self,
        local_task_id: String,
        request: ExecutionRequest,
    ) {
        let request = notification_route_request(request);
        let pending_id = pending_thread_event_route_id(&local_task_id);
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        if let Some(route) = routing.routes.get_mut(&pending_id) {
            route.request = request;
            route.active = true;
            return;
        }
        let generation = next_thread_event_route_generation(&mut routing);
        routing.routes.insert(
            pending_id,
            RuntimeThreadEventRoute::new(local_task_id, request, true, generation),
        );
    }

    #[cfg(test)]
    pub(super) fn record_local_task_thread(&self, local_task_id: &str, thread_id: &str) -> bool {
        self.bind_local_task_thread(local_task_id, thread_id, None)
    }

    fn bind_local_task_thread(
        &self,
        local_task_id: &str,
        thread_id: &str,
        request: Option<&ExecutionRequest>,
    ) -> bool {
        if thread_id.trim().is_empty() {
            return false;
        }
        let mut accepted = true;
        let durable_switch = self
            .store
            .read_task(local_task_id, |link| {
                super::super::conversation_sessions::is_identity_conversation(link)
                    && (link.thread_id.as_deref() != Some(thread_id)
                        || link.runtime_handle[PENDING_ISSUE_START].is_string()
                        || (request.is_some()
                            && !link.runtime_handle
                                [super::super::conversation_sessions::SEGMENT_NATIVE_HOME]
                                .is_string()))
            })
            .unwrap_or(false);
        let home = request.filter(|_| durable_switch).map(|request| {
            crate::agents::instance_home::request_home(request)
                .unwrap_or_else(crate::agents::wework_codex_home)
        });
        let previous_size = durable_switch
            .then(|| {
                let previous = self
                    .store
                    .read_loaded_task(local_task_id, |link| link.thread_id.clone())
                    .flatten()?;
                let bytes = self.store.active_segment_bytes(local_task_id, &previous)?;
                Some((previous, bytes))
            })
            .flatten();
        let update = |link: &mut RuntimeTaskLink| {
            let changed = link.thread_id.as_deref() != Some(thread_id);
            if changed && super::stand_in_subagents::has_pending_native_children(link) {
                accepted = false;
                return;
            }
            let measured_bytes = previous_size
                .as_ref()
                .filter(|(prev, _)| link.thread_id.as_deref() == Some(prev.as_str()))
                .map(|(_, bytes)| *bytes);
            accepted = super::super::conversation_sessions::bind_thread(
                link,
                thread_id,
                now_ms(),
                measured_bytes,
            );
            if !accepted {
                return;
            }
            if let Some(handle) = link.runtime_handle.as_object_mut() {
                handle.remove(PENDING_ISSUE_START);
                if let Some(home) = home.as_deref() {
                    handle.insert(
                        super::super::conversation_sessions::SEGMENT_NATIVE_HOME.into(),
                        json!(home),
                    );
                }
            }
            if changed {
                clear_completed_transcript_messages(&mut link.runtime_handle);
                clear_transcript_snapshot_messages(&mut link.runtime_handle);
            }
            clear_runtime_handle_messages(link);
            if changed {
                link.updated_at = now_ms();
            }
        };
        if durable_switch {
            match self.store.try_update_task_segments(
                local_task_id,
                ClosedHistoryChange::Bind,
                |_| true,
                update,
            ) {
                Ok(Some(_)) => {}
                Ok(None) => return false,
                Err(error) => {
                    log_executor_event(
                        "conversation session binding failed",
                        &[
                            ("local_task_id", local_task_id.into()),
                            ("error", error.to_string()),
                        ],
                    );
                    return false;
                }
            }
        } else if self
            .store
            .update_task_thread(local_task_id, update)
            .is_none()
        {
            return false;
        }
        accepted
    }

    pub(super) fn register_thread_event_route_for_link(
        &self,
        link: &RuntimeTaskLink,
        active: bool,
    ) {
        let Some(thread_id) = runtime_session_id_from_link(link) else {
            return;
        };
        self.register_thread_event_route(
            &thread_id,
            link.local_task_id.clone(),
            runtime_event_request_from_link(link),
            active,
        );
    }

    pub(super) fn register_thread_event_route_from_store(&self, thread_id: &str) {
        if let Some(link) = self.local_task_by_thread_id(thread_id) {
            self.register_thread_event_route_for_link(&link, false);
        }
    }

    pub(super) fn thread_event_route_exists(&self, thread_id: &str) -> bool {
        self.thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned")
            .routes
            .contains_key(thread_id)
    }

    pub(super) fn promote_pending_thread_event_route(&self, thread_id: &str) -> bool {
        if thread_id.trim().is_empty() {
            return false;
        }

        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        if routing.routes.contains_key(thread_id) {
            return true;
        }
        let mut pending_route_ids = routing
            .routes
            .iter()
            .filter(|(route_id, route)| is_pending_thread_event_route_id(route_id) && route.active)
            .map(|(route_id, _)| route_id.clone());
        let Some(pending_route_id) = pending_route_ids.next() else {
            return false;
        };
        if pending_route_ids.next().is_some() {
            return false;
        }
        let Some(mut route) = routing.routes.remove(&pending_route_id) else {
            return false;
        };
        route
            .event_mapper
            .lock()
            .expect("thread event mapper lock should not be poisoned")
            .observe_root_thread_id(thread_id);
        route.nested = false;
        let local_task_id = route.local_task_id.clone();
        routing.routes.insert(thread_id.to_owned(), route);
        let pending_replay =
            begin_pending_codex_notification_replays(&mut routing, &[thread_id.to_owned()]);
        drop(routing);

        self.store.update_task(&local_task_id, |link| {
            link.thread_id = Some(thread_id.to_owned());
            clear_runtime_handle_messages(link);
            link.updated_at = now_ms();
        });
        self.replay_codex_notifications(pending_replay);
        true
    }

    pub(super) fn unscoped_route_thread_id(&self) -> Option<String> {
        let routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        let mut active_routes = routing
            .routes
            .iter()
            .filter(|(_, route)| route.active)
            .map(|(thread_id, _)| thread_id.clone());
        if let Some(thread_id) = active_routes.next() {
            if active_routes.next().is_some() {
                return None;
            }
            return Some(thread_id);
        }

        let mut route_ids = routing.routes.keys().cloned();
        let thread_id = route_ids.next()?;
        if route_ids.next().is_some() {
            None
        } else {
            Some(thread_id)
        }
    }

    pub(super) fn mark_thread_event_route_idle(&self, thread_id: &str) {
        if let Some(route) = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned")
            .routes
            .get_mut(thread_id)
        {
            route.active = false;
        }
    }

    pub(super) fn remove_thread_event_route(&self, thread_id: &str) {
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        routing.routes.remove(thread_id);
        routing.replaying_route_generations.remove(thread_id);
        routing
            .pending_notifications
            .retain(|notification| notification.thread_id != thread_id);
    }

    pub(super) fn mark_thread_event_routes_idle_for_local_task(&self, local_task_id: &str) {
        for route in self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned")
            .routes
            .values_mut()
        {
            if route.local_task_id == local_task_id {
                route.active = false;
            }
        }
    }

    pub(super) fn replay_codex_notifications(
        &self,
        pending_replay: Option<PendingCodexNotificationReplay>,
    ) {
        let Some(PendingCodexNotificationReplay {
            route_generations,
            mut notifications,
        }) = pending_replay
        else {
            return;
        };
        loop {
            for notification in notifications {
                let Some(generation) = route_generations.get(&notification.thread_id) else {
                    continue;
                };
                self.route_codex_notification_inner(
                    notification.message,
                    Some((&notification.thread_id, *generation)),
                );
            }

            let mut routing = self
                .thread_event_routing
                .lock()
                .expect("thread event routing lock should not be poisoned");
            let active_thread_ids = route_generations
                .iter()
                .filter(|(thread_id, generation)| {
                    routing
                        .routes
                        .get(*thread_id)
                        .is_some_and(|route| route.generation == **generation)
                        && routing
                            .replaying_route_generations
                            .get(*thread_id)
                            .is_some_and(|replaying| replaying == *generation)
                })
                .map(|(thread_id, _)| thread_id.clone())
                .collect::<Vec<_>>();
            notifications = take_pending_codex_notifications(&mut routing, &active_thread_ids);
            if notifications.is_empty() {
                for (thread_id, generation) in &route_generations {
                    if routing
                        .replaying_route_generations
                        .get(thread_id)
                        .is_some_and(|replaying| replaying == generation)
                    {
                        routing.replaying_route_generations.remove(thread_id);
                    }
                }
                return;
            }
        }
    }
}

fn begin_pending_codex_notification_replays(
    routing: &mut RuntimeThreadEventRouting,
    thread_ids: &[String],
) -> Option<PendingCodexNotificationReplay> {
    let route_generations = thread_ids
        .iter()
        .filter_map(|thread_id| {
            let generation = routing.routes.get(thread_id)?.generation;
            if routing.replaying_route_generations.contains_key(thread_id) {
                return None;
            }
            routing
                .replaying_route_generations
                .insert(thread_id.clone(), generation);
            Some((thread_id.clone(), generation))
        })
        .collect::<HashMap<_, _>>();
    if route_generations.is_empty() {
        return None;
    }
    let thread_ids = route_generations.keys().cloned().collect::<Vec<_>>();
    let notifications = take_pending_codex_notifications(routing, &thread_ids);
    Some(PendingCodexNotificationReplay {
        route_generations,
        notifications,
    })
}

fn next_thread_event_route_generation(routing: &mut RuntimeThreadEventRouting) -> u64 {
    routing.next_route_generation = routing.next_route_generation.wrapping_add(1).max(1);
    routing.next_route_generation
}

fn take_pending_codex_notifications(
    routing: &mut RuntimeThreadEventRouting,
    thread_ids: &[String],
) -> Vec<PendingCodexNotification> {
    if thread_ids.is_empty() || routing.pending_notifications.is_empty() {
        return Vec::new();
    }
    let thread_ids = thread_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let mut pending = Vec::new();
    let mut remaining = VecDeque::new();
    while let Some(notification) = routing.pending_notifications.pop_front() {
        if thread_ids.contains(notification.thread_id.as_str()) {
            pending.push(notification);
        } else {
            remaining.push_back(notification);
        }
    }
    routing.pending_notifications = remaining;
    pending
}

fn codex_spawned_child_thread_ids(message: &Value) -> Vec<String> {
    let params = message.get("params").unwrap_or(message);
    let item = params.get("item").unwrap_or(params);
    if item_type(item) == "subagentactivity" {
        return string_field(item, "agentThreadId")
            .or_else(|| string_field(item, "agent_thread_id"))
            .filter(|thread_id| !thread_id.trim().is_empty())
            .into_iter()
            .collect();
    }
    if item_type(item) != "collabagenttoolcall"
        || string_field(item, "tool").as_deref() != Some("spawnAgent")
    {
        return Vec::new();
    }

    let mut thread_ids = Vec::new();
    if let Some(receiver_ids) = item.get("receiverThreadIds").and_then(Value::as_array) {
        for thread_id in receiver_ids.iter().filter_map(Value::as_str) {
            if !thread_id.trim().is_empty() && !thread_ids.iter().any(|value| value == thread_id) {
                thread_ids.push(thread_id.to_owned());
            }
        }
    }
    if let Some(agent_states) = item.get("agentsStates").and_then(Value::as_object) {
        for thread_id in agent_states.keys() {
            if !thread_id.trim().is_empty() && !thread_ids.iter().any(|value| value == thread_id) {
                thread_ids.push(thread_id.to_owned());
            }
        }
    }
    thread_ids
}
