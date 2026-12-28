// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::codex_timeline::next_open_timeline_turn_id;
use super::command_items::{merge_codex_command_item, merge_codex_turn_items};
use super::*;

impl ActiveCodexTranscriptItems {
    pub(super) fn item(&self, id: &str) -> Option<&Value> {
        self.item_positions
            .get(id)
            .and_then(|&position| self.items.get(&position))
    }

    pub(super) fn item_mut(&mut self, id: &str) -> Option<&mut Value> {
        self.item_positions
            .get(id)
            .and_then(|&position| self.items.get_mut(&position))
    }

    pub(super) fn push_item(&mut self, id: String, item: Value) {
        debug_assert_eq!(item["id"].as_str().map(str::trim), Some(id.as_str()));
        let position = self.items.last_key_value().map_or(0, |(&key, _)| key + 1);
        let previous = self.item_positions.insert(id, position);
        debug_assert!(previous.is_none());
        self.items.insert(position, item);
    }

    fn has_pending_mcp_elicitation(&self) -> bool {
        self.items.values().any(|item| {
            item["type"] == "mcpElicitation"
                && item["renderPayload"]["interactionStatus"] == "pending"
        })
    }

    fn has_pending_user_input(&self) -> bool {
        self.user_input_requests.values().any(|pending| *pending)
            || self.has_pending_mcp_elicitation()
    }
}

fn user_input_request_key(id: &Value) -> Option<String> {
    match id {
        Value::Number(id) => Some(id.to_string()),
        Value::String(id) if !id.trim().is_empty() => Some(id.clone()),
        _ => None,
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn refresh_pending_user_input_status(&self, local_task_id: &str) {
        let Ok(items) = self.active_codex_transcript_items.lock() else {
            return;
        };
        if let Some(active) = items.get(local_task_id) {
            self.set_pending_user_input_status(local_task_id, active);
        }
    }

    // Called with the transcript lock held: a concurrent response must not clear a new request.
    fn set_pending_user_input_status(
        &self,
        local_task_id: &str,
        active: &ActiveCodexTranscriptItems,
    ) {
        if active.has_pending_user_input() {
            self.set_interaction_status(local_task_id, Some(INTERACTION_WAITING_FOR_USER_INPUT));
        } else if self.local_task_link(local_task_id).is_some_and(|link| {
            link.interaction_status.as_deref() == Some(INTERACTION_WAITING_FOR_USER_INPUT)
        }) {
            self.set_interaction_status(local_task_id, None);
        }
    }

    pub(super) fn request_user_input_response_key(
        &self,
        local_task_id: &str,
        turn_id: &str,
        response: &Value,
    ) -> Option<String> {
        if let Some(id) = super::super::mcp_elicitation::response_id(response) {
            return user_input_request_key(id);
        }
        let items = self.active_codex_transcript_items.lock().ok()?;
        let active = items
            .get(local_task_id)
            .filter(|active| active.turn_id == turn_id)?;
        if active.has_pending_mcp_elicitation() {
            return None;
        }
        let mut pending = active
            .user_input_requests
            .iter()
            .filter(|(_, pending)| **pending);
        let (id, _) = pending.next()?;
        pending.next().is_none().then(|| id.clone())
    }

    pub(super) fn settle_request_user_input_response(
        &self,
        local_task_id: &str,
        turn_id: &str,
        request_id: Option<&str>,
        response: &Value,
    ) -> bool {
        let Ok(mut items) = self.active_codex_transcript_items.lock() else {
            return false;
        };
        let Some(active) = items
            .get_mut(local_task_id)
            .filter(|active| active.turn_id == turn_id)
        else {
            return false;
        };
        let pending_mcp = active.items.values().any(|item| {
            super::super::mcp_elicitation::accepts_response(item, response) == Some(true)
        });
        let newly_answered = request_id
            .and_then(|id| active.user_input_requests.get_mut(id))
            .is_some_and(|pending| std::mem::replace(pending, false));
        if let Some(item) = active.items.values_mut().find(|item| {
            newly_answered
                && item["type"] == "userInputRequest"
                && user_input_request_key(&item["renderPayload"]["requestId"]).as_deref()
                    == request_id
        }) {
            item["renderPayload"]["response"] = response.clone();
            item["renderPayload"]["interactionStatus"] = json!("answered");
            item["renderPayload"]["settledAtUnixMs"] = json!(now_ms());
        }
        // MCP requests stay pending until their own answered/cancelled/expired notification.
        self.set_pending_user_input_status(local_task_id, active);
        newly_answered || pending_mcp
    }

    /// Replayed requests cannot reopen a settled card or extend its original deadline.
    pub(super) fn normalize_pending_mcp_elicitation(
        &self,
        local_task_id: &str,
        message: &mut Value,
    ) -> bool {
        if message["method"] == super::super::codex_user_input::APPROVAL_SETTLED_METHOD
            || message["method"] == super::super::mcp_elicitation::SETTLED_METHOD
        {
            return true;
        }
        let Some(item) = super::super::mcp_elicitation::item(message)
            .or_else(|| super::super::codex_user_input::request_item(message))
        else {
            return true;
        };
        let cached = self
            .active_codex_transcript_items
            .lock()
            .ok()
            .and_then(|items| {
                let id = item["id"].as_str()?;
                items
                    .get(local_task_id)?
                    .item(id.trim())
                    .filter(|existing| existing["id"].as_str() == Some(id))
                    .map(|existing| existing["renderPayload"].clone())
            });
        let Some(cached) = cached else {
            return true;
        };
        if cached["interactionStatus"] != "pending" {
            return false;
        }
        if let Some(deadline) = cached.get("expiresAtUnixMs") {
            message["params"]["expiresAtUnixMs"] = deadline.clone();
        }
        true
    }

    pub(super) fn begin_active_codex_transcript(
        &self,
        local_task_id: &str,
        thread_id: &str,
        turn_id: &str,
    ) {
        let private_discussion = self.runtime_task_is_private_discussion(local_task_id);
        let Ok(mut active_items) = self.active_codex_transcript_items.lock() else {
            return;
        };
        let guidance_references = active_items
            .get_mut(local_task_id)
            .filter(|active| active.thread_id == thread_id && active.turn_id == turn_id)
            .map(|active| std::mem::take(&mut active.guidance_references))
            .unwrap_or_default();
        active_items.insert(
            local_task_id.to_owned(),
            ActiveCodexTranscriptItems {
                thread_id: thread_id.to_owned(),
                turn_id: turn_id.to_owned(),
                private_discussion,
                items: BTreeMap::new(),
                item_positions: BTreeMap::new(),
                unfinished_response_id: None,
                user_input_requests: HashMap::new(),
                guidance_references,
                running_commands: Arc::default(),
            },
        );
        if let Some(active) = active_items.get(local_task_id) {
            self.set_pending_user_input_status(local_task_id, active);
        }
    }

    #[cfg(test)]
    pub(super) fn clear_active_codex_transcript(&self, local_task_id: &str) {
        if let Ok(mut active_items) = self.active_codex_transcript_items.lock() {
            active_items.remove(local_task_id);
        }
    }

    pub(super) fn persist_and_clear_active_codex_transcript(
        &self,
        local_task_id: &str,
        status: &str,
        expected_turn_id: Option<&str>,
    ) {
        // Native success commits its buffer at the native completion boundary.
        if status == "completed"
            && self
                .local_task_link(local_task_id)
                .is_some_and(|link| link.execution_state.is_some())
        {
            return;
        }
        let mut active_items = self.active_codex_transcript_items.lock().ok();
        let active = active_items.as_mut().and_then(|items| {
            if expected_turn_id.is_some_and(|expected| {
                items
                    .get(local_task_id)
                    .is_some_and(|active| active.turn_id != expected)
            }) {
                return None;
            }
            items.remove(local_task_id)
        });
        let Some(mut active) = active.filter(|active| !active.items.is_empty()) else {
            return;
        };
        for item in active.items.values_mut() {
            super::super::mcp_elicitation::settle_pending(item);
        }
        let completed_at = now_ms();
        let workspace_path = self
            .store
            .read_task(local_task_id, |link| link.workspace_path.clone())
            .unwrap_or_default();
        let thread = json!({
            "cwd": workspace_path,
            "turns": [{
                "id": active.turn_id,
                "items": active.items.into_values().collect::<Vec<_>>(),
                "itemsView": "full",
                "status": status,
                "completedAt": completed_at,
            }],
        });
        let messages = transcript_messages(&thread, &self.device_id)
            .into_iter()
            .filter(|message| {
                string_field(message, "role")
                    .is_some_and(|role| role.eq_ignore_ascii_case("assistant"))
            })
            .collect::<Vec<_>>();
        if messages.is_empty() {
            return;
        }
        self.store.append_completed_codex_messages(
            local_task_id,
            |link| {
                link.updated_at = link.updated_at.max(completed_at);
                Some((active.thread_id, messages))
            },
            |_, _| {},
            |_| (),
        );
        drop(active_items);
    }

    pub(super) fn persist_completed_codex_turn_from_notification(
        &self,
        local_task_id: &str,
        message: &Value,
    ) -> Option<crate::agents::CodexAppServerTurn> {
        let notification = codex_notification(message);
        if notification.method != "turn/completed" {
            return None;
        }
        let mut turn = notification
            .params
            .get("turn")
            .filter(|turn| turn.is_object())
            .cloned()?;
        let turn_id = string_field(&turn, "id")?;
        // Completion notifications can omit items already delivered through the stream.
        let mut active_items = self.active_codex_transcript_items.lock().ok();
        let streamed_items = active_items.as_ref().and_then(|items| {
            items
                .get(local_task_id)
                .filter(|active| active.turn_id == turn_id && !active.items.is_empty())
                .map(|active| active.items.values().cloned().collect())
        });
        if let Some(streamed_items) = streamed_items {
            let completed_items = turn
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let observed_order = completed_items
                .iter()
                .filter_map(|item| string_field(item, "id"))
                .collect::<Vec<_>>();
            turn["items"] = Value::Array(streamed_items);
            merge_codex_turn_items(&mut turn, completed_items, &observed_order);
        }
        let thread_id = string_field(notification.params, "threadId")
            .or_else(|| {
                self.store
                    .read_task(local_task_id, |link| link.thread_id.clone())
                    .flatten()
            })
            .unwrap_or_default();
        let workspace_path = self
            .store
            .read_task(local_task_id, |link| link.workspace_path.clone())
            .unwrap_or_default();
        let completed_at = timestamp_ms_field(&turn, "completedAt").unwrap_or_else(now_ms);
        let result = crate::agents::completed_native_codex_turn(&thread_id, &turn);
        let messages = transcript_messages(
            &json!({"cwd": workspace_path, "turns": [turn]}),
            &self.device_id,
        )
        .into_iter()
        .filter(|message| {
            string_field(message, "role").is_some_and(|role| role.eq_ignore_ascii_case("assistant"))
        })
        .collect::<Vec<_>>();
        if !messages.is_empty() {
            self.store.append_completed_codex_messages(
                local_task_id,
                |link| {
                    link.updated_at = link.updated_at.max(completed_at);
                    Some((thread_id, messages))
                },
                |incoming, cached| merge_completed_transcript_message(incoming, cached.clone()),
                |_| (),
            );
        }
        if let Some(active_items) = active_items.as_mut() {
            if active_items
                .get(local_task_id)
                .is_some_and(|active| active.turn_id == turn_id)
            {
                if let Some(mut active) = active_items.remove(local_task_id) {
                    active.items.clear();
                    active.item_positions.clear();
                    active.user_input_requests.clear();
                    self.set_pending_user_input_status(local_task_id, &active);
                }
            }
        }
        drop(active_items);
        Some(result)
    }

    pub(super) fn record_active_codex_transcript_item(
        &self,
        local_task_id: &str,
        turn_id: &str,
        message: &Value,
    ) {
        let notification = codex_notification(message);
        if notification.method == super::super::codex_user_input::APPROVAL_SETTLED_METHOD {
            if let (Some(key), Ok(mut items)) = (
                message.get("id").and_then(user_input_request_key),
                self.active_codex_transcript_items.lock(),
            ) {
                if let Some(active) = items
                    .get_mut(local_task_id)
                    .filter(|active| active.turn_id == turn_id)
                {
                    active.user_input_requests.insert(key, false);
                }
            }
        }
        if notification.method != "mcpServer/elicitation/request"
            && codex_notification_requires_user_input(message)
        {
            let Some(request_id) = message.get("id").and_then(user_input_request_key) else {
                return;
            };
            let Ok(mut items) = self.active_codex_transcript_items.lock() else {
                return;
            };
            if let Some(active) = items
                .get_mut(local_task_id)
                .filter(|active| active.turn_id == turn_id)
            {
                active.user_input_requests.entry(request_id).or_insert(true);
            }
            if super::super::codex_user_input::request_item(message).is_none() {
                return;
            }
        }
        if notification.method == "error"
            && super::super::events::codex_retry_discarded_response(notification.params)
        {
            if let Ok(mut items) = self.active_codex_transcript_items.lock() {
                if let Some(active) = items
                    .get_mut(local_task_id)
                    .filter(|active| active.turn_id == turn_id)
                {
                    if let Some(id) = active.unfinished_response_id.take() {
                        if active
                            .item(&id)
                            .is_some_and(|item| item["lifecycleCompleted"] != true)
                        {
                            if let Some(position) = active.item_positions.remove(&id) {
                                active.items.remove(&position);
                            }
                        }
                    }
                }
            }
            return;
        }
        let text_item_type = match notification.method.as_str() {
            "item/plan/delta" => Some("plan"),
            "item/agentMessage/delta" => Some("agentMessage"),
            _ => None,
        };
        if let Some(text_item_type) = text_item_type {
            self.record_active_codex_text_delta(
                local_task_id,
                turn_id,
                notification.params,
                text_item_type,
            );
            return;
        }
        let interaction = super::super::mcp_elicitation::item(message)
            .or_else(|| super::super::codex_user_input::request_item(message));
        if interaction.is_some()
            && notification.params.get("turnId").and_then(Value::as_str) != Some(turn_id)
        {
            return;
        }
        if interaction.is_none()
            && !matches!(
                notification.method.as_str(),
                "item/started" | "item/completed"
            )
        {
            return;
        }
        let mut item = interaction.unwrap_or_else(|| notification_item(notification.params));
        if !item.is_object() {
            return;
        }
        item["lifecycleCompleted"] = json!(notification.method == "item/completed");
        if is_codex_context_compaction_item_type(&item_type(&item)) || item_type(&item) == "plan" {
            item["status"] = json!(if notification.method == "item/completed" {
                "done"
            } else {
                "pending"
            });
        }
        let Some(item_id) = string_field(&item, "id") else {
            return;
        };
        let Ok(mut active_items) = self.active_codex_transcript_items.lock() else {
            return;
        };
        let Some(transcript) = active_items.get_mut(local_task_id) else {
            return;
        };
        if transcript.turn_id != turn_id {
            return;
        }
        transcript.running_commands.record_transcript_item(&item);
        if let Some(existing) = transcript.item_mut(&item_id) {
            let created_at = existing
                .get("createdAt")
                .or_else(|| existing.get("created_at"))
                .cloned();
            *existing = if matches!(
                existing["type"].as_str(),
                Some("mcpElicitation" | "userInputRequest")
            ) {
                super::super::mcp_elicitation::merge(existing, item)
            } else {
                merge_codex_command_item(existing, item)
            };
            if existing.get("createdAt").is_none() && existing.get("created_at").is_none() {
                if let (Some(object), Some(created_at)) = (existing.as_object_mut(), created_at) {
                    object.insert("createdAt".to_owned(), created_at);
                }
            }
        } else {
            transcript.push_item(item_id, item);
        }
        let progress = (notification.method == "item/completed").then(|| {
            transcript
                .items
                .values()
                .filter_map(|item| {
                    (string_field(item, "type").as_deref() == Some("agentMessage"))
                        .then(|| string_field(item, "text"))
                        .flatten()
                })
                .collect::<Vec<_>>()
                .join("\n\n")
        });
        let private_discussion = transcript.private_discussion;
        drop(active_items);
        if let Some(progress) = progress.filter(|text| !text.is_empty()) {
            self.project_queue_progress(local_task_id, &progress, private_discussion);
        }
    }

    pub(super) fn merge_active_codex_transcript(&self, local_task_id: &str, thread: &mut Value) {
        self.merge_active_codex_transcript_checked(local_task_id, thread, &|| Ok(()))
            .expect("Non-cancellable transcript merge cannot be cancelled");
    }

    pub(super) fn merge_active_codex_transcript_cancellable(
        &self,
        local_task_id: &str,
        thread: &mut Value,
        cancellation: &super::super::transcript_work::Cancellation,
    ) -> Result<(), AppIpcError> {
        self.merge_active_codex_transcript_checked(local_task_id, thread, &|| cancellation.check())
    }

    pub(super) fn merge_active_codex_transcript_checked(
        &self,
        local_task_id: &str,
        thread: &mut Value,
        checkpoint: &dyn Fn() -> Result<(), AppIpcError>,
    ) -> Result<(), AppIpcError> {
        // The lifecycle is published before its transcript buffer is created.
        // Preserve that native identity across a concurrent historical read.
        let link = self.store.get_task_summary(local_task_id);
        let state = link
            .as_ref()
            .and_then(crate::runtime_work::lifecycle::native_execution_state);
        let positioned = thread["timeline"] == true;
        // Goal recovery can commit a new native boundary before its notification
        // is routed. Observe only a continuation after this task's known turn;
        // an abandoned turn from the previous process must stay interrupted.
        let observed_turn_id = link
            .as_ref()
            .filter(|link| {
                link.running
                    && link
                        .thread_id
                        .as_deref()
                        .is_some_and(|id| thread["id"] == id)
            })
            .and_then(|link| {
                let executions = self
                    .active_local_executions
                    .lock()
                    .expect("active local execution map lock should not be poisoned");
                let control = executions
                    .get(local_task_id)
                    .filter(|control| !control.stop_requested)?;
                // The native callback can bind the next Goal turn before its
                // lifecycle notification. This identity does not require a
                // user message or a start boundary in the historical page.
                if let (Some(state), Some(active)) = (state.as_ref(), control.codex_turn.as_ref()) {
                    let turn = &active.turn;
                    if positioned
                        && state.phase
                            == crate::runtime_work::lifecycle::NativeExecutionPhase::Continuing
                        && link.thread_id.as_deref() == Some(turn.thread_id.as_str())
                        && state.latest_turn_id.as_deref() != Some(turn.turn_id.as_str())
                    {
                        return Some(turn.turn_id.clone());
                    }
                }
                drop(executions);
                next_open_timeline_turn_id(thread, link.runtime_handle["lastTurnId"].as_str()?)
            });
        let owned_turn_id = observed_turn_id.or_else(|| {
            state
                .as_ref()
                .and_then(|state| state.turn_id.clone())
                .or_else(|| {
                    state
                        .is_some_and(|state| {
                            state.phase
                                == crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
                        })
                        .then(|| self.active_codex_turn(local_task_id))
                        .flatten()
                        .map(|turn| turn.turn_id)
                })
        });
        let active_guard = self.active_codex_transcript_items.lock().ok();
        let active = active_guard
            .as_ref()
            .and_then(|items| items.get(local_task_id));
        let Some(turn_id) = owned_turn_id.or_else(|| active.map(|turn| turn.turn_id.clone()))
        else {
            return Ok(());
        };
        let mut active_items = Vec::new();
        let mut observed_order = Vec::new();
        if let Some(active) = active.filter(|active| active.turn_id == turn_id) {
            for item in active.items.values() {
                checkpoint()?;
                if let Some(id) = string_field(item, "id") {
                    observed_order.push(id);
                }
                // Historical bodies are already covered by the bounded native page.
                if !positioned || item["lifecycleCompleted"] != true {
                    active_items.push(item.clone());
                }
            }
        }
        drop(active_guard);
        let Some(turns) = thread.get_mut("turns").and_then(Value::as_array_mut) else {
            return Ok(());
        };
        if let Some(turn) = turns
            .iter_mut()
            .find(|turn| string_field(turn, "id").as_deref() == Some(turn_id.as_str()))
        {
            // Turn-list status can synthesize interruption without a terminal boundary.
            // Execution identity remains authoritative for this open turn even when
            // every observed item has already been persisted.
            if !positioned || turn["timelineCompleted"] != true {
                turn["status"] = json!("inProgress");
                turn["completedAt"] = Value::Null;
                turn["durationMs"] = Value::Null;
                turn["error"] = Value::Null;
            }
            let active_items = active_items
                .into_iter()
                .filter(|item| {
                    if !positioned {
                        return true;
                    }
                    let existing = turn["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|native| native["id"] == item["id"]);
                    existing.is_none_or(|native| {
                        item_type(native) == "commandexecution"
                            && !matches!(native["status"].as_str(), Some("completed" | "failed"))
                    })
                })
                .collect();
            merge_codex_turn_items(turn, active_items, &observed_order);
            return Ok(());
        }
        if active_items.is_empty() {
            return Ok(());
        }
        turns.push(json!({
            "id": turn_id,
            "items": active_items,
            "itemsView": "full",
            "status": "inProgress",
        }));
        Ok(())
    }

    pub(super) fn active_codex_transcript_messages(&self, local_task_id: &str) -> Vec<Value> {
        let workspace_path = self
            .store
            .read_task(local_task_id, |link| link.workspace_path.clone())
            .unwrap_or_default();
        let mut thread = json!({"cwd": workspace_path, "turns": []});
        self.merge_active_codex_transcript(local_task_id, &mut thread);
        transcript_messages(&thread, &self.device_id)
    }
}
