// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) struct TranscriptProjectionInput {
    pub(super) payload: Value,
    pub(super) thread: Value,
    pub(super) local_task_id: String,
    pub(super) thread_id: String,
    pub(super) local_link: Option<RuntimeTaskLink>,
    pub(super) direct_thread_override: bool,
    pub(super) search_match_requested: bool,
    pub(super) full_item_content: bool,
    pub(super) limit: Option<usize>,
    pub(super) before_cursor: Option<String>,
    pub(super) after_cursor: Option<String>,
    pub(super) page_before_cursor: Option<String>,
    pub(super) page_after_cursor: Option<String>,
    pub(super) refresh: bool,
    pub(super) running_hint: bool,
    pub(super) started_at: Instant,
    pub(super) include_full_content: bool,
    pub(super) conversation_context_only: bool,
    pub(super) bounded_native_page: bool,
    pub(super) historical_session: bool,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn project_transcript_response(
        &self,
        input: TranscriptProjectionInput,
        cancellation: &super::super::transcript_work::Cancellation,
    ) -> Result<Value, AppIpcError> {
        let TranscriptProjectionInput {
            payload,
            mut thread,
            local_task_id,
            thread_id,
            mut local_link,
            mut direct_thread_override,
            search_match_requested,
            full_item_content,
            limit,
            before_cursor,
            after_cursor,
            page_before_cursor,
            page_after_cursor,
            refresh,
            running_hint,
            started_at,
            include_full_content,
            conversation_context_only,
            bounded_native_page,
            mut historical_session,
        } = input;
        let handler = self;
        if let Some(link) = local_link.as_ref().filter(|link| {
            super::super::conversation_sessions::is_identity_conversation(link)
                && handler
                    .store
                    .read_task(&local_task_id, |latest| {
                        latest.thread_id.as_deref() != Some(thread_id.as_str())
                    })
                    .unwrap_or(false)
        }) {
            historical_session = true;
            direct_thread_override = true;
            local_link = Some(super::super::conversation_sessions::history_link(
                link, &thread_id,
            ));
        }
        // Native history reads can overlap terminal events. Merge the latest
        // completed items and execution state rather than the pre-read snapshot.
        let mut local_link = if historical_session {
            local_link
        } else {
            let fresh = if bounded_native_page {
                handler.store.task_overview(&local_task_id)
            } else {
                handler.local_task_link(&local_task_id)
            };
            if fresh
                .as_ref()
                .and_then(|link| link.active_segment_id.as_ref())
                != local_link
                    .as_ref()
                    .and_then(|link| link.active_segment_id.as_ref())
            {
                return Err(AppIpcError::new(
                    "stale_transcript",
                    "Conversation switched tools during history read",
                ));
            }
            fresh.or(local_link)
        };
        let local_execution_running =
            !historical_session && handler.is_active_local_task(&local_task_id);
        if let Some(workspace_path) = local_link
            .as_ref()
            .map(|link| link.workspace_path.as_str())
            .filter(|path| !path.is_empty())
        {
            if let Some(thread) = thread.as_object_mut() {
                thread.insert("cwd".to_owned(), Value::String(workspace_path.to_owned()));
            }
        }
        if let Some(link) = local_link.as_ref().filter(|_| !direct_thread_override) {
            normalize_overload_recovery_thread(&mut thread, &link.runtime_handle);
            let superseded = superseded_transcript_turn_ids(&link.runtime_handle);
            if let Some(turns) = thread.get_mut("turns").and_then(Value::as_array_mut) {
                turns.retain(|turn| {
                    string_field(turn, "id").is_none_or(|id| !superseded.contains(id.as_str()))
                });
            }
        }
        let presentation_page_turn_ids = thread
            .get("turns")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|turn| string_field(turn, "id"))
            .collect::<Vec<_>>();
        let presentation_page_messages = local_link
            .as_ref()
            .filter(|_| !direct_thread_override || historical_session)
            .map(|_| super::super::transcript::transcript_page_identity(&thread));
        if !direct_thread_override && !search_match_requested {
            if before_cursor.is_none() && after_cursor.is_none() {
                handler.reconcile_native_transcript_terminal(&local_task_id, &thread);
            }
            handler.merge_active_codex_transcript_cancellable(
                &local_task_id,
                &mut thread,
                cancellation,
            )?;
            handler.repair_legacy_task_activity_time(&local_task_id, &thread);
        }
        if historical_session {
            local_link = handler
                .native_transcript_page_link(&local_task_id, &thread, cancellation)?
                .map(|link| super::super::conversation_sessions::history_link(&link, &thread_id))
                .or(local_link);
        } else if bounded_native_page && !direct_thread_override {
            local_link = handler
                .native_transcript_page_link(&local_task_id, &thread, cancellation)?
                .or(local_link);
        }
        let workspace_path = local_link
            .as_ref()
            .map(|link| link.workspace_path.clone())
            .filter(|path| !path.trim().is_empty())
            .or_else(|| string_field(&thread, "cwd"))
            .or_else(|| string_field(&payload, "workspacePath"))
            .or_else(|| string_field(&payload, "workspace_path"))
            .unwrap_or_default();

        let interaction_history_only = payload["interactionHistoryOnly"] == true;
        let context_usage = if interaction_history_only {
            None
        } else {
            transcript_context_usage(&thread)
        };
        let projection = super::super::transcript::project_transcript_cancellable(
            &thread,
            &handler.device_id,
            full_item_content,
            payload["transcriptProtocolVersion"] == 2,
            !interaction_history_only,
            cancellation,
        )?;
        let mut native_turns = projection.turns;
        let mut messages = projection.messages;
        if let Some(link) = local_link
            .as_ref()
            .filter(|_| !direct_thread_override || historical_session)
        {
            if thread.get("timeline").and_then(Value::as_bool) != Some(true) {
                merge_latest_completed_transcript_messages(
                    &mut messages,
                    link,
                    before_cursor.as_deref(),
                    after_cursor.as_deref(),
                );
            }
            let thread_id_for_filter = thread.get("id").and_then(Value::as_str);
            let raw_presentations =
                native_page_user_presentations(user_message_presentations(link), &thread);
            let mut presentations: Vec<Value> = match thread_id_for_filter {
                Some(tid) => {
                    super::handoff::filter_presentations_for_codex_thread(raw_presentations, tid)
                }
                None => raw_presentations,
            };
            if search_match_requested {
                // Search slices restore metadata only for items in their bounded
                // neighborhood; unrelated prompts stay in the original page.
                for presentation in &mut presentations {
                    presentation["ensureVisible"] = json!(false);
                }
            }
            // Live Codex items can precede the first persisted timeline page.
            if thread["timeline"] == true || link.runtime == "codex" {
                bind_native_user_presentations(&mut messages, &presentations);
            }
            attach_user_message_presentations_for_page(
                &mut messages,
                presentations,
                presentation_page_messages.as_deref().unwrap_or_default(),
                &presentation_page_turn_ids,
                page_before_cursor.is_some(),
                page_after_cursor.is_some(),
            );
            remove_superseded_transcript_turns(&mut messages, &link.runtime_handle);
        }
        if !search_match_requested {
            attach_legacy_thread_preview(&mut messages, &thread, page_before_cursor.is_some());
        }
        if before_cursor.is_none()
            && after_cursor.is_none()
            && !include_full_content
            && !interaction_history_only
            && thread.get("timeline").and_then(Value::as_bool) != Some(true)
        {
            use crate::runtime_work::store::transcript_cache::{
                measure_messages_bytes, measure_messages_bytes_within,
                task_can_evict_transcript_cache, MAX_SNAPSHOT_CACHE_BYTES_PER_TASK,
                MAX_SNAPSHOT_CACHE_MESSAGES_PER_TASK,
            };
            let snapshot_state = handler.store.read_task(&local_task_id, |link| {
                let matching_thread = link.thread_id.as_deref() == Some(thread_id.as_str());
                let can_evict = task_can_evict_transcript_cache(link);
                let changed = matching_thread
                    && (transcript_snapshot_message_refs(link).ne(messages.iter())
                        || transcript_snapshot_pagination(link)
                            != Some((page_before_cursor.clone(), page_after_cursor.clone())));
                let has_snapshot =
                    matching_thread && transcript_snapshot_message_refs(link).next().is_some();
                let history_thread_matches = link.runtime_handle["providerHistoryThreadId"]
                    .as_str()
                    == Some(thread_id.as_str());
                let recorded_tail = link.runtime_handle["completedTranscriptAssistantTail"]
                    .as_str()
                    .map(str::to_owned);
                (
                    matching_thread,
                    can_evict,
                    changed,
                    has_snapshot,
                    history_thread_matches,
                    recorded_tail,
                )
            });
            if let Some((
                true,
                can_evict,
                snapshot_changed,
                has_snapshot,
                history_thread_matches,
                recorded_tail,
            )) = snapshot_state
            {
                if !can_evict {
                    if snapshot_changed {
                        let measured_bytes = measure_messages_bytes(&messages);
                        handler.store.set_transcript_snapshot_messages(
                            &local_task_id,
                            &thread_id,
                            messages.clone(),
                            page_before_cursor.clone(),
                            page_after_cursor.clone(),
                            measured_bytes,
                        );
                    }
                } else {
                    let measured_bytes = if messages.len() > MAX_SNAPSHOT_CACHE_MESSAGES_PER_TASK {
                        None
                    } else {
                        measure_messages_bytes_within(&messages, MAX_SNAPSHOT_CACHE_BYTES_PER_TASK)
                    };
                    if let Some(measured_bytes) = measured_bytes {
                        if snapshot_changed {
                            handler.store.set_transcript_snapshot_messages(
                                &local_task_id,
                                &thread_id,
                                messages.clone(),
                                page_before_cursor.clone(),
                                page_after_cursor.clone(),
                                measured_bytes,
                            );
                        }
                    } else if !messages.is_empty() {
                        let tail =
                            crate::runtime_work::runtime_handle_messages::extract_assistant_tail_from_messages(
                                &messages,
                            );
                        let needs_record = has_snapshot
                            || !history_thread_matches
                            || tail.as_deref().is_some_and(|next_tail| {
                                recorded_tail.as_deref() != Some(next_tail)
                            });
                        if needs_record {
                            handler.store.record_evicted_transcript_snapshot(
                                &local_task_id,
                                &thread_id,
                                tail,
                            );
                        }
                    }
                }
            }
        }
        // Stitch frozen messages from prior handoff segments whenever we reach the
        // beginning of the active Codex segment (`page_before_cursor.is_none()`),
        // including when reached via scrollback `before_cursor`, while skipping
        // forward pagination (`after_cursor`) and keeping page size bounded.
        // Emit a `handoff-frozen-before:<ord>` cursor when older frozen rows remain so
        // scrollback can traverse arbitrarily long prior segments.
        let mut frozen_prefix_len = 0;
        let mut frozen_before_cursor: Option<String> = None;
        if !direct_thread_override
            && !search_match_requested
            && after_cursor.is_none()
            && page_before_cursor.is_none()
            && local_link
                .as_ref()
                .is_some_and(|link| link.handoff_count > 0)
        {
            let (frozen_rows, has_more_frozen) = if include_full_content {
                handler
                    .store
                    .read_all_frozen_handoff_messages(&local_task_id)
                    .map(|rows| (rows, false))
            } else {
                handler.store.read_frozen_handoff_messages_before(
                    &local_task_id,
                    None,
                    limit.unwrap_or(20).clamp(10, 50),
                )
            }
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
            if has_more_frozen {
                if let Some((earliest_ord, _)) = frozen_rows.first() {
                    frozen_before_cursor = Some(format!(
                        "{}{earliest_ord}",
                        super::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX
                    ));
                }
            }
            if !frozen_rows.is_empty() {
                let active_ids: HashSet<String> = messages
                    .iter()
                    .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_owned))
                    .collect();
                let mut frozen_only = Vec::with_capacity(frozen_rows.len());
                for (_, msg) in frozen_rows {
                    let dominated = msg
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| active_ids.contains(id));
                    if !dominated {
                        frozen_only.push(msg);
                    }
                }
                if !frozen_only.is_empty() {
                    if let Some(presentations) = handler
                        .store
                        .read_presentations_for_messages(&local_task_id, &frozen_only)
                        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
                    {
                        attach_user_message_presentations(&mut frozen_only, presentations);
                    }
                    frozen_prefix_len = frozen_only.len();
                    let mut combined = Vec::with_capacity(frozen_only.len() + messages.len());
                    combined.extend(frozen_only);
                    combined.extend(messages);
                    messages = combined;
                }
            }
        }
        let running = local_execution_running || codex_thread_has_in_progress_turn(&thread);
        let message_count = messages.len();
        let turn_navigation = if !interaction_history_only
            && (include_full_content
                || (before_cursor.is_none()
                    && after_cursor.is_none()
                    && page_before_cursor.is_none()
                    && frozen_before_cursor.is_none()))
        {
            transcript_turn_navigation(&messages)
        } else {
            Vec::new()
        };
        log_runtime_transcript_finished(RuntimeTranscriptLog {
            started_at,
            local_task_id: &local_task_id,
            thread_id: &thread_id,
            source: "thread_pagination",
            refresh,
            running_hint,
            limit,
            before_cursor: before_cursor.as_deref(),
            after_cursor: after_cursor.as_deref(),
            message_count,
            running,
        });

        if thread.get("timeline").and_then(Value::as_bool) == Some(true)
            && !conversation_context_only
        {
            // Only active messages can enrich native turns. Frozen segments have
            // their own canonical turns, even when a provider reused an item ID.
            let mut by_id = HashMap::new();
            let mut by_turn = HashMap::<&str, Vec<&Value>>::new();
            for message in &messages[frozen_prefix_len..] {
                if message["role"] != "user" {
                    continue;
                }
                if let Some(id) = message["id"].as_str() {
                    by_id.entry(id).or_insert(message);
                }
                if let Some(turn_id) = message["turnId"].as_str() {
                    by_turn.entry(turn_id).or_default().push(message);
                }
            }
            for turn in &mut native_turns {
                let prompts = turn["id"]
                    .as_str()
                    .and_then(|id| by_turn.remove(id))
                    .unwrap_or_default();
                let Some(items) = turn["items"].as_array_mut() else {
                    continue;
                };
                let mut seen = HashSet::new();
                for item in items
                    .iter_mut()
                    .filter(|item| item["type"] == "user_message")
                {
                    if let Some(id) = item["message"]["id"].as_str() {
                        seen.insert(id.to_owned());
                        if let Some(message) = by_id.get(id) {
                            item["message"] = (*message).clone();
                        }
                    }
                }
                let mut extra = Vec::new();
                for message in prompts {
                    if message["id"]
                        .as_str()
                        .is_some_and(|id| !seen.insert(id.to_owned()))
                    {
                        continue;
                    }
                    if let Some(id) = message
                        .get("clientUserMessageId")
                        .or_else(|| message.get("id"))
                    {
                        extra.push(json!({"id":id,"type":"user_message","message":message}));
                    }
                }
                if !extra.is_empty() {
                    items.splice(..0, extra.into_iter().rev());
                }
            }
        }
        let stitch_frozen = frozen_prefix_len > 0 && !conversation_context_only;
        if stitch_frozen {
            // Legacy Codex pages and full rollouts derive turns from runtimeItems.
            // Earlier providers may have stored only content and blocks.
            let (frozen, active) = messages.split_at(frozen_prefix_len);
            if thread["timeline"] != true {
                native_turns =
                    transcript_canonical_turns(active, TranscriptTurnItemSource::CodexItems);
            }
            let active_turn_ids: HashSet<_> = native_turns
                .iter()
                .filter_map(|turn| turn["id"].as_str())
                .collect();
            let mut combined_turns = frozen_handoff_turns(frozen);
            combined_turns.retain(|turn| {
                turn["id"]
                    .as_str()
                    .is_none_or(|id| !active_turn_ids.contains(id))
            });
            combined_turns.extend(native_turns);
            native_turns = combined_turns;
        }
        let mut assistant_before_cursor = None;
        let runtime_turns = local_link
            .as_ref()
            .filter(|_| {
                (!direct_thread_override || historical_session) && thread["timeline"] == true
            })
            .map(|link| -> Result<_, AppIpcError> {
                let mut external = Vec::new();
                if crate::runtime_work::conversation_sessions::is_identity_conversation(link) {
                    if let Some(user) = link.runtime_handle["origin"]["userId"].as_i64() {
                        let mut anchors = native_turns
                            .iter()
                            .filter_map(|turn| turn["id"].as_str())
                            .filter(|id| Some(*id) != thread["timelineContinuationTurnId"].as_str())
                            .collect::<Vec<_>>();
                        if page_before_cursor.is_none() {
                            anchors.insert(0, "assistant-head");
                        }
                        if include_full_content {
                            external = self
                                .issue_store_pool
                                .open(&self.task_store_path)
                                .map_err(super::stand_in::settings_error)?
                                .assistant_history_all(
                                    user,
                                    &link.local_task_id,
                                    &thread_id,
                                    &anchors,
                                )
                                .map_err(super::stand_in::settings_error)?;
                        } else {
                            let page = self.assistant_history_overlay(
                                link,
                                &thread_id,
                                &anchors,
                                None,
                                page_before_cursor.as_deref(),
                                page_after_cursor.as_deref(),
                            )?;
                            external = page.0;
                            assistant_before_cursor = page.1;
                        }
                    }
                }
                Ok(
                    super::transcript_overlays::runtime_transcript_overlay_turns(
                        link,
                        &native_turns,
                        &external,
                    ),
                )
            })
            .transpose()?;
        let mut response = transcript_response(TranscriptResponseInput {
            canonical_turns: (thread["timeline"] == true || stitch_frozen).then_some(native_turns),
            local_task_id,
            workspace_path,
            runtime: "codex".to_owned(),
            messages,
            context_usage,
            running,
            pagination: TranscriptPagination::Opaque {
                before_cursor: if include_full_content {
                    None
                } else {
                    assistant_before_cursor
                        .or(frozen_before_cursor)
                        .or(page_before_cursor)
                },
                after_cursor: if include_full_content {
                    None
                } else {
                    page_after_cursor
                },
            },
            full_content: include_full_content,
            conversation_context_only,
            turn_item_source: TranscriptTurnItemSource::CodexItems,
            turn_navigation,
        });
        response["threadId"] = json!(thread_id);
        if conversation_context_only {
            response["fullItemContent"] = json!(full_item_content);
        }
        if let Some(link) = local_link
            .as_ref()
            .filter(|_| !direct_thread_override || historical_session)
        {
            if let Some(runtime_turns) = runtime_turns {
                response["runtimeTurns"] = json!(runtime_turns);
            }
            response["supersededTurnIds"] =
                json!(superseded_transcript_turn_ids(&link.runtime_handle));
        }
        handler.log_suspicious_transcript_outcomes(
            &response,
            &thread,
            local_link.as_ref(),
            direct_thread_override,
        );
        Ok(response)
    }
}
