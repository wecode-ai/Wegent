// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    /// Read the exact task authorized by the Backend project-session route.
    pub(super) fn project_task_snapshot(&self, payload: &Value) -> Result<Value, AppIpcError> {
        let task_id = payload
            .as_object()
            .filter(|fields| fields.len() == 1)
            .and_then(|fields| fields.get("taskId"))
            .and_then(Value::as_str)
            .filter(|task_id| !task_id.is_empty() && task_id.trim() == *task_id)
            .ok_or_else(|| AppIpcError::new("bad_request", "A canonical taskId is required"))?;
        if let Err(error) = self.require_device_task_address(task_id, None) {
            if error.code == "not_found" {
                return Ok(json!({"success": true, "task": null}));
            }
            return Err(error);
        }
        let active = self.is_active_local_task(task_id);
        let queue_position = self.queued_local_task_position(task_id);
        let task = self
            .store
            .read_reconcile_task(task_id, |link| {
                if link.status == "archived" {
                    return None;
                }
                let mut snapshot = project_snapshot_lifecycle(link);
                apply_local_execution_state(&mut snapshot, active, queue_position);
                let pending = link.supervisor_completion_pending_for(&snapshot);
                Some((snapshot, pending))
            })
            .map_err(|_| AppIpcError::new("runtime_unavailable", "Could not read the task state"))?
            .flatten();
        let Some((link, pending)) = task.filter(|(link, _)| {
            !self.store.has_loaded_tombstone(&link.local_task_id)
                && !link
                    .thread_id
                    .as_deref()
                    .is_some_and(|thread| self.store.has_loaded_tombstone(thread))
        }) else {
            return Ok(json!({"success": true, "task": null}));
        };
        Ok(json!({"success": true, "task": project_snapshot_fields(&link, pending)}))
    }

    /// Read task identity and model configuration without starting a provider or returning profiles.
    pub(super) fn get_task(&self, payload: &Value) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &task_id,
            runtime_session_id_from_payload(payload).as_deref(),
        )?;
        let resolve_identity = payload["resolveIdentityConversation"] == true;
        let task_id = if resolve_identity {
            let resolved = self.store.identity_conversation_target(&task_id);
            if resolved != task_id {
                self.require_device_task_address(&resolved, None)?;
            }
            resolved
        } else {
            task_id
        };
        let link = self
            .store
            .task_overview(&task_id)
            .filter(|link| !self.archived_link_is_deleted(link));
        let Some(mut link) = link else {
            if resolve_identity {
                return Ok(json!({"success": true, "task": null, "conversationTaskId": task_id}));
            }
            return Ok(json!({
                "success": false,
                "code": "task_not_found",
                "error": "Task not found on the owning Runtime",
            }));
        };
        let include_permissions = payload["includeTaskPermissions"] != false;
        let operation = if include_permissions {
            "runtime task get resolved link"
        } else {
            "runtime task notification resolved link"
        };
        log_runtime_archive_link(operation, &link, false);
        if link.status == "archived" {
            return Ok(json!({
                "success": false,
                "code": "task_archived",
                "error": "This task has been archived. Restore it from archived tasks before opening it.",
            }));
        }
        apply_local_execution_state(
            &mut link,
            self.is_active_local_task(&task_id),
            self.queued_local_task_position(&task_id),
        );
        sidebar::apply_sidebar_task_pin(&mut link, |thread_id| {
            CodexGlobalProjectIndex::load().pinned_thread_order(thread_id)
        });
        link.git_info = crate::runtime_work::response::git_info_for_workspace(
            link.git_info.take(),
            &link.workspace_path,
        );
        // Return only the identity/configuration needed by a client to continue.
        // Execution profiles and transcript caches remain on the owning Runtime.
        let thread_id = link.thread_id.clone();
        let active_provider = super::conversation_provider::active_provider(&link);
        let last_turn_id = crate::runtime_work::lifecycle::native_execution_state(&link)
            .and_then(|state| state.latest_turn_id);
        let issue_permissions = include_permissions
            .then(|| self.owner_issue_permissions(&link))
            .flatten();
        let mut task = crate::runtime_work::response::local_task_json(link);
        if let Some(handle) = task["runtimeHandle"].as_object_mut() {
            handle.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "runtime"
                        | "providerInstanceId"
                        | "providerRevision"
                        | "wegentTeam"
                        | "modelSelection"
                        | "model_selection"
                        | "runtimePermissionProfile"
                        | "origin"
                        | "cloudProjectId"
                        | "cloud_project_id"
                        | "changeRequests"
                        | "queuePosition"
                        | "modelProviderRouting"
                        | "quotaWait"
                        | "connectionEventSubscriptions"
                        | "startupFailure"
                        | "standInIdentityHistorical"
                ) || (include_permissions
                    && key == super::stand_in_task_permissions::TASK_PERMISSIONS)
            });
            if let Some(permissions) = issue_permissions {
                handle.insert(
                    super::stand_in_task_permissions::TASK_PERMISSIONS.to_owned(),
                    json!(permissions),
                );
            }
            // The serializer originally adds this authoritative identity after
            // filtering the stored handle; preserve that response contract.
            handle.insert("threadId".to_owned(), json!(thread_id));
            if let Some(provider) = active_provider {
                handle.insert("activeModelProvider".to_owned(), provider);
            }
            // Preserve the current-epoch lifecycle projection, not a stored handle value.
            if let Some(turn_id) = last_turn_id {
                handle.insert("lastTurnId".to_owned(), json!(turn_id));
            }
        }
        Ok(json!({
            "success": true,
            "deviceId": self.device_id.as_str(),
            "task": task,
        }))
    }

    pub(super) async fn read_codex_turn_page(
        &self,
        thread_id: &str,
        limit: usize,
        direction: CodexTranscriptDirection,
    ) -> Result<Value, String> {
        let page = load_codex_transcript(
            &self.codex_app_server,
            CodexTranscriptRequest {
                thread_id,
                cursor: None,
                limit,
                direction,
                full_content: false,
                bounded_items: false,
                prefer_rollout_history: false,
                include_context_usage: false,
            },
        );
        #[cfg(test)]
        let page = match self.transcript_test_workers.clone() {
            Some(workers) => {
                crate::runtime_work::transcript_work::with_test_workers(workers, page).await
            }
            None => page.await,
        };
        #[cfg(not(test))]
        let page = page.await;
        page.map(|page| page.thread)
            .map_err(|error| error.to_string())
    }

    pub(super) async fn list_tasks(&self, payload: &Value) -> Result<Value, AppIpcError> {
        let started_at = Instant::now();
        let project_index = self.load_task_list_project_index(started_at);
        self.list_tasks_with_project_index(payload, &project_index, started_at)
            .await
    }

    pub(super) async fn list_tasks_for_app_ipc(
        &self,
        payload: &Value,
    ) -> Result<wegent_execution_contracts::ipc::AppIpcRuntimeResult, AppIpcError> {
        let started_at = Instant::now();
        let project_index = self.load_task_list_project_index(started_at);
        let (result, events) = self
            .build_task_list(payload, &project_index, started_at, true)
            .await?;
        self.task_list_encoder
            .encode(result, events)
            .map_err(|error| AppIpcError::new("serialization_failed", error.to_string()))
    }

    fn load_task_list_project_index(&self, started_at: Instant) -> Arc<CodexGlobalProjectIndex> {
        log_runtime_work_list_diagnostic("started", started_at, started_at, &[]);
        let stage_started_at = Instant::now();
        let project_index = CodexGlobalProjectIndex::load();
        log_runtime_work_list_diagnostic(
            "project_index_loaded",
            started_at,
            stage_started_at,
            &[
                ("projects", project_index.projects().len().to_string()),
                (
                    "project_state_loaded",
                    project_index.has_project_state().to_string(),
                ),
            ],
        );
        project_index
    }

    pub(super) async fn list_tasks_with_project_index(
        &self,
        payload: &Value,
        project_index: &CodexGlobalProjectIndex,
        started_at: Instant,
    ) -> Result<Value, AppIpcError> {
        self.build_task_list(payload, project_index, started_at, false)
            .await
            .map(|(response, _)| response)
    }

    async fn build_task_list(
        &self,
        payload: &Value,
        project_index: &CodexGlobalProjectIndex,
        started_at: Instant,
        encode_app_ipc: bool,
    ) -> Result<
        (
            Value,
            crate::local::backend::runtime_rpc_encoding::TaskListConnectionEvents,
        ),
        AppIpcError,
    > {
        let prefer_cached = bool_field(payload, "preferCached").unwrap_or(false);
        let pending_only = bool_field(payload, "pendingOnly").unwrap_or(false);
        let share_connection_events = encode_app_ipc && !prefer_cached && !pending_only;
        let awaits_user = |link: &RuntimeTaskLink| {
            matches!(
                link.interaction_status.as_deref(),
                Some("waitingForUserInput" | "awaitingUserReply")
            )
        };
        let stage_started_at = Instant::now();
        let (collected_links, catalog_complete, candidate_count) = if prefer_cached {
            let (links, count) =
                self.collect_cached_links(false, |link| !pending_only || awaits_user(link));
            (links, false, Some(count))
        } else if share_connection_events {
            let (links, complete) = self
                .collect_projected_links(false, None, |_| true, RuntimeTaskLink::task_list_summary)
                .await;
            (links, complete, None)
        } else {
            let (links, complete) = self.collect_query_links(false).await;
            (links, complete, None)
        };
        log_runtime_work_list_diagnostic(
            "links_collected",
            started_at,
            stage_started_at,
            &[("links", collected_links.len().to_string())],
        );
        let stage_started_at = Instant::now();
        let mut links = if pending_only {
            if prefer_cached {
                collected_links
            } else {
                collected_links.into_iter().filter(awaits_user).collect()
            }
        } else {
            self.visible_links_for_projects(collected_links, project_index)
        };
        self.apply_owner_issue_permissions_to_links(&mut links);
        log_runtime_work_list_diagnostic(
            "project_filter_applied",
            started_at,
            stage_started_at,
            &[("visible_links", links.len().to_string())],
        );
        let stage_started_at = Instant::now();
        let (workspaces, connection_events) = if share_connection_events {
            super::super::response::workspace_response_with_events(
                links,
                codex_project_workspaces(project_index),
                true,
            )
        } else {
            (
                workspace_response(links, codex_project_workspaces(project_index)),
                Vec::new(),
            )
        };
        let task_count = workspaces
            .iter()
            .filter_map(|workspace| workspace.get("tasks").and_then(Value::as_array))
            .map(Vec::len)
            .sum::<usize>();
        log_runtime_work_list_diagnostic(
            "response_built",
            started_at,
            stage_started_at,
            &[
                ("workspaces", workspaces.len().to_string()),
                ("tasks", task_count.to_string()),
            ],
        );
        log_executor_event(
            "runtime work list finished",
            &[
                ("elapsed_ms", elapsed_ms(started_at)),
                ("workspaces", workspaces.len().to_string()),
                ("tasks", task_count.to_string()),
                ("pending_only", pending_only.to_string()),
                (
                    "candidate_tasks",
                    candidate_count.map_or_else(|| "n/a".to_owned(), |count| count.to_string()),
                ),
            ],
        );
        // Pending decisions are framework-owned state, not a provider discovery request.
        if prefer_cached && !pending_only {
            self.reconcile_codex_threads_after_cached_list();
        }
        let mut response = json!({"success": true});
        response["workspaces"] = Value::Array(workspaces);
        response["coverage"] = json!({"authorized_index_complete":catalog_complete,"unavailable_reasons":if catalog_complete {json!({})} else {json!({"native_catalog_unavailable":1})}});
        if pending_only {
            let users = crate::local::app_ipc::human_request_viewer_ids(
                payload,
                "localIssueUserIds",
                &[0],
            )?;
            match LocalTaskStore::pending_issue_human_requests_at(
                self.task_store_path.as_ref(),
                &users,
            ) {
                Ok(pending) => response["localIssueQuestionsPending"] = json!(pending),
                Err(error) => log_executor_event(
                    "pending Issue question hint failed",
                    &[("error", error.to_string())],
                ),
            }
        }
        Ok((response, connection_events))
    }

    fn reconcile_codex_threads_after_cached_list(&self) {
        let handler = self.clone();
        tokio::spawn(async move {
            if !handler.codex_app_server.binary_available().await {
                return;
            }
            let started_at = Instant::now();
            // The bootstrap event triggers the authoritative list read; only warm the provider here.
            handler.ensure_notification_router().await;
            if let Err(error) = handler.codex_app_server.ensure_started().await {
                log_executor_event(
                    "runtime work cached list provider startup failed",
                    &[("error", error)],
                );
            }
            log_executor_event(
                "runtime work cached list reconciliation finished",
                &[("elapsed_ms", elapsed_ms(started_at))],
            );
            emit_runtime_work_changed(
                &handler.event_tx,
                &handler.device_id,
                "runtime-work-bootstrap",
            );
        });
    }

    pub(super) async fn list_archived_conversations(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        if string_field(&payload, "source")
            .is_some_and(|source| source.eq_ignore_ascii_case("cloud"))
        {
            return Ok(archived_conversations_response(
                Vec::new(),
                &self.device_id,
                &self.worktrees,
            ));
        }

        let (mut links, catalog_complete) = self.collect_query_links(true).await;
        if let Some(workspace_path) = string_field(&payload, "workspacePath")
            .or_else(|| string_field(&payload, "workspace_path"))
        {
            links.retain(|link| link.workspace_path == workspace_path);
        }
        if let Some(search) = string_field(&payload, "search") {
            links.retain(|link| {
                text_match(&link.title, &search).is_some()
                    || text_match(&link.workspace_path, &search).is_some()
            });
        }
        match string_field(&payload, "sort").as_deref() {
            Some("created") => links.sort_by_key(|link| std::cmp::Reverse(link.created_at)),
            Some("alphabetical") => links.sort_by(|left, right| left.title.cmp(&right.title)),
            _ => links.sort_by_key(|link| std::cmp::Reverse(link.updated_at)),
        }

        let mut result = archived_conversations_response(links, &self.device_id, &self.worktrees);
        result["coverage"] = json!({"authorized_index_complete":catalog_complete,"unavailable_reasons":if catalog_complete {json!({})} else {json!({"native_catalog_unavailable":1})}});
        Ok(result)
    }

    pub(super) async fn search_tasks(&self, payload: Value) -> Result<Value, AppIpcError> {
        let query = string_field(&payload, "query").unwrap_or_default();
        if query.is_empty() {
            return Ok(json!({"success": true, "items": []}));
        }
        let limit = integer_field(&payload, "limit")
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value > 0)
            .unwrap_or(20)
            .min(100);

        let mut links = self.collect_links(false).await;
        if bool_field(&payload, "includeArchived").unwrap_or(false) {
            let archived_links = self.collect_links(true).await;
            append_unique_links(&mut links, archived_links);
        }

        let mut items = Vec::new();
        let mut matched_local_task_ids = HashSet::new();
        for link in &links {
            if let Some((match_start, match_end)) = text_match(&link.title, &query) {
                let item = search_result_item(
                    link,
                    &self.device_id,
                    SearchResultMatch {
                        snippet: link.title.clone(),
                        match_start,
                        match_end,
                        message_id: String::new(),
                        message_role: "title".to_owned(),
                        message_created_at: json!(link.updated_at),
                    },
                );
                items.push((link, item));
                matched_local_task_ids.insert(link.local_task_id.clone());
                if items.len() >= limit {
                    return Ok(self.task_search_response(items));
                }
            }
        }

        for link in &links {
            if matched_local_task_ids.contains(&link.local_task_id) {
                continue;
            }
            let messages = if runtime_has_provider_transcript_reader(&link.runtime) {
                let thread_ids = match crate::runtime_work::conversation_sessions::thread_ids(link)
                {
                    Ok(ids) => ids,
                    Err(error) => {
                        log_executor_event(
                            "task search skipped invalid conversation sessions",
                            &[
                                ("local_task_id", link.local_task_id.clone()),
                                ("error", error.to_string()),
                            ],
                        );
                        continue;
                    }
                };
                let mut matched = None;
                for thread_id in thread_ids.iter().rev() {
                    matched = first_message_search_result(
                        link,
                        &self.device_id,
                        self.thread_messages(thread_id).await,
                        &query,
                    );
                    if matched.is_some() {
                        break;
                    }
                }
                if let Some(item) = matched {
                    items.push((link, item));
                    if items.len() >= limit {
                        break;
                    }
                }
                continue;
            } else {
                cached_runtime_transcript_messages(link)
            };
            if let Some(item) = first_message_search_result(link, &self.device_id, messages, &query)
            {
                items.push((link, item));
                if items.len() >= limit {
                    break;
                }
            }
        }

        Ok(self.task_search_response(items))
    }

    pub(super) async fn transcript(&self, payload: Value) -> Result<Value, AppIpcError> {
        #[cfg(test)]
        if let Some(workers) = self.transcript_test_workers.clone() {
            return super::super::transcript_work::with_test_workers(
                workers,
                self.transcript_response(payload),
            )
            .await;
        }
        self.transcript_response(payload).await
    }

    async fn transcript_response(&self, mut payload: Value) -> Result<Value, AppIpcError> {
        use crate::runtime_work::transcript_transport;
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let requested_session_id = runtime_session_id_from_payload(&payload);
        self.require_device_task_address(&task_id, requested_session_id.as_deref())?;
        let versioned = transcript_transport::requested(&payload)?;
        if payload["identityOnly"] == true {
            return self.transcript_identity(&task_id);
        }
        let runtime_directory = self
            .store
            .index_path()
            .parent()
            .ok_or_else(|| {
                AppIpcError::new(
                    "transcript_transport_failed",
                    "Missing Runtime storage directory",
                )
            })?
            .to_owned();
        let snapshot_directory = || {
            let session_id = requested_session_id.clone().or_else(|| {
                self.store
                    .read_task(&task_id, runtime_session_id_from_link)
                    .flatten()
            });
            transcript_transport::snapshot_directory(
                &runtime_directory,
                &json!({"taskId": task_id, "threadId": session_id}),
            )
        };
        if let Some(transfer) = payload.get("transcriptTransfer").cloned() {
            if !versioned {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Transcript transfer requires protocol 2",
                ));
            }
            let directory = snapshot_directory();
            return super::super::transcript_work::run(move |cancellation| {
                cancellation.check()?;
                transcript_transport::read_chunk(&directory, &transfer)
            })
            .await;
        }
        if versioned && transcript_limit(&payload).is_none() {
            let limit = 5;
            payload["limit"] = json!(limit);
        }
        let reconciliation_ids = super::transcript_read_link::reconciliation_ids(&payload)?;
        let presentation_read = ![
            "conversationContextOnly",
            "conversation_context_only",
            "navigationOnly",
            "navigation_only",
        ]
        .iter()
        .any(|key| payload[*key] == true);
        let interaction_history_only = payload["interactionHistoryOnly"] == true;
        let known_completed_segment = string_field(&payload, "knownCompletedHandoffSegmentId");
        let canonical_task_id = self.canonical_local_task_id(&task_id);
        let initial_segment = self
            .store
            .read_task(&canonical_task_id, |task| task.active_segment_id.clone())
            .flatten();
        // Retries keep the segment id but replace its first turn. Pin both before
        // reading messages so a concurrent retry cannot label old rows as new.
        let read_attempt = || {
            self.store
                .active_handoff_attempt(&canonical_task_id)
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))
        };
        let initial_attempt = if initial_segment.is_some() {
            read_attempt()?
        } else {
            None
        };
        let mut response = self.read_transcript(payload).await?;
        if presentation_read {
            if let Some(link) = self.store.task_overview(&task_id).filter(|link| {
                requested_session_id
                    .as_ref()
                    .is_none_or(|id| runtime_session_id_from_link(link).as_ref() == Some(id))
            }) {
                append_preparation_failure(&mut response, &link);
            }
        }
        if let Some(requested) = reconciliation_ids {
            if let Some(accepted) =
                self.accepted_reconciliation_ids(&task_id, &response, &requested)
            {
                response["acceptedClientUserMessageIds"] = json!(accepted);
            }
        }
        let (origin, handoff_count, active_segment_id) = self
            .store
            .read_task(&canonical_task_id, |link| {
                (
                    link.runtime_handle.get("origin").cloned(),
                    link.handoff_count,
                    link.active_segment_id.clone(),
                )
            })
            .unwrap_or((None, 0, None));
        if initial_segment != active_segment_id {
            return Err(AppIpcError::new(
                "stale_transcript",
                "Conversation switched tools during history read",
            ));
        }
        if let Some(origin) = origin {
            response["origin"] = origin;
        }
        let final_attempt = if handoff_count > 0
            && presentation_read
            && !interaction_history_only
            && (known_completed_segment.is_none() || known_completed_segment != active_segment_id)
        {
            let segments = self
                .store
                .handoff_segments_for_page(&canonical_task_id, &handoff_page_anchors(&response))
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
            // PAGE_SEGMENTS always includes the active segment last.
            let attempt = segments
                .last()
                .map(|s| (s.segment_id.clone(), s.first_turn_id.clone()));
            response["handoffSegments"] = json!(segments);
            attempt
        } else if initial_segment.is_some() {
            read_attempt()?
        } else {
            None
        };
        if initial_attempt != final_attempt {
            return Err(AppIpcError::new(
                "stale_transcript",
                "Conversation retried during history read",
            ));
        }
        if interaction_history_only {
            project_interaction_history(&mut response);
        }
        if !versioned {
            return Ok(response);
        }
        // A refresh can replace the linked provider session before publishing.
        let directory = snapshot_directory();
        super::super::transcript_work::run(move |cancellation| {
            cancellation.check()?;
            transcript_transport::encode_cancellable(&directory, response, cancellation)
        })
        .await
    }

    /// Record the resolved task's model identity before reading cached or native transcript content.
    pub(super) async fn read_thread_transcript(
        &self,
        payload: Value,
        historical_link: Option<RuntimeTaskLink>,
    ) -> Result<Value, AppIpcError> {
        self.read_selected_transcript(payload, historical_link, false)
            .await
    }

    pub(super) async fn read_latest_native_page(
        &self,
        task: &str,
        limit: usize,
    ) -> Result<Value, AppIpcError> {
        self.read_selected_transcript(
            json!({"taskId":task, "transcriptProtocolVersion":2, "limit":limit}),
            None,
            true,
        )
        .await
    }

    async fn read_selected_transcript(
        &self,
        payload: Value,
        historical_link: Option<RuntimeTaskLink>,
        require_native_page: bool,
    ) -> Result<Value, AppIpcError> {
        let started_at = Instant::now();
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        delay_desktop_e2e_transcript_response().await;
        let limit = transcript_limit(&payload);
        let before_cursor = string_field(&payload, "beforeCursor")
            .or_else(|| string_field(&payload, "before_cursor"));
        let mut after_cursor = string_field(&payload, "afterCursor")
            .or_else(|| string_field(&payload, "after_cursor"));
        if after_cursor.as_deref() == Some("start") {
            let link = historical_link
                .clone()
                .or_else(|| self.store.task_overview(&local_task_id));
            after_cursor = Some(
                if link.as_ref().is_none_or(|link| link.runtime == "codex") {
                    crate::runtime_work::codex_transcript_search::first_history_cursor()
                        .map_err(|error| AppIpcError::new("history_cursor_invalid", error))?
                } else {
                    "offset:0".to_string()
                },
            );
        }
        let search_match_requested = before_cursor
            .as_deref()
            .or(after_cursor.as_deref())
            .is_some_and(crate::runtime_work::codex_transcript_search::is_search_cursor);
        if before_cursor.is_some() && after_cursor.is_some() {
            return Err(AppIpcError::new(
                "bad_request",
                "Codex transcript pagination accepts only one cursor at a time",
            ));
        }
        let include_full_content = bool_field(&payload, "includeFullContent")
            .or_else(|| bool_field(&payload, "include_full_content"))
            .unwrap_or(false);
        let conversation_context_only = bool_field(&payload, "conversationContextOnly")
            .or_else(|| bool_field(&payload, "conversation_context_only"))
            .unwrap_or(false);
        let full_item_content = search_match_requested
            || include_full_content
            || conversation_context_only
            || payload
                .get("transcriptProtocolVersion")
                .and_then(Value::as_u64)
                == Some(2);
        let navigation_only = bool_field(&payload, "navigationOnly")
            .or_else(|| bool_field(&payload, "navigation_only"))
            .unwrap_or(false);
        if navigation_only && include_full_content {
            return Err(AppIpcError::new(
                "bad_request",
                "navigationOnly cannot be combined with includeFullContent",
            ));
        }
        let refresh = bool_field(&payload, "refresh")
            .or_else(|| bool_field(&payload, "forceRefresh"))
            .unwrap_or(false);
        let bounded_native = payload["transcriptProtocolVersion"] == 2
            && !include_full_content
            && !navigation_only
            && !search_match_requested
            && !conversation_context_only
            && !before_cursor
                .as_deref()
                .or(after_cursor.as_deref())
                .is_some_and(super::transcript_search::is_cached_search_cursor);
        if !require_native_page && historical_link.is_none() && bounded_native && limit.is_some() {
            let revision_candidates =
                super::transcript_read_link::revision_reconciliation_ids(&payload)?;
            if let Some(response) = self.read_bounded_claude_transcript(
                &local_task_id,
                runtime_session_id_from_payload(&payload).as_deref(),
                limit,
                before_cursor.as_deref(),
                after_cursor.as_deref(),
                revision_candidates.as_deref(),
            )? {
                let running = response["running"] == true;
                log_runtime_transcript_finished(RuntimeTranscriptLog {
                    started_at,
                    local_task_id: &local_task_id,
                    thread_id: response["threadId"].as_str().unwrap_or_default(),
                    source: "sqlite_visible_transcript",
                    refresh,
                    running_hint: running,
                    limit,
                    before_cursor: before_cursor.as_deref(),
                    after_cursor: after_cursor.as_deref(),
                    message_count: response["messages"].as_array().map_or(0, Vec::len),
                    running,
                });
                return Ok(response);
            }
        }
        // Cross-segment frozen history scrollback: serve older frozen messages directly
        // from SQLite in O(log N + page_size) using a narrow task projection before
        // `transcript_read_link` so we never hydrate/clone full in-memory links or call Codex.
        if historical_link.is_none() {
            if let Some(before_ord) = before_cursor
                .as_deref()
                .and_then(|raw| raw.strip_prefix(FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX))
                .and_then(|ord_str| ord_str.parse::<i64>().ok())
            {
                if let Some((workspace_path, runtime, running_hint, linked_session_id)) =
                    self.store.read_task(&local_task_id, |task| {
                        (
                            task.workspace_path.clone(),
                            task.runtime.clone(),
                            task.running,
                            runtime_session_id_from_link(task),
                        )
                    })
                {
                    let page_limit = limit.unwrap_or(20).clamp(10, 50);
                    let (frozen_rows, has_more) = self
                        .store
                        .read_frozen_handoff_messages_before(
                            &local_task_id,
                            Some(before_ord),
                            page_limit,
                        )
                        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
                    let next_before_cursor = if has_more {
                        frozen_rows
                            .first()
                            .map(|(ord, _)| format!("{FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX}{ord}"))
                    } else {
                        None
                    };
                    let mut frozen_msgs: Vec<Value> =
                        frozen_rows.into_iter().map(|(_, msg)| msg).collect();
                    if let Some(presentations) = self
                        .store
                        .read_presentations_for_messages(&local_task_id, &frozen_msgs)
                        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
                    {
                        if !presentations.is_empty() {
                            let page_messages = frozen_msgs.clone();
                            attach_user_message_presentations_for_page(
                                &mut frozen_msgs,
                                presentations,
                                &page_messages,
                                &[],
                                false,
                                false,
                            );
                        }
                    }
                    if conversation_context_only {
                        project_conversation_context_messages(&mut frozen_msgs);
                    }
                    let canonical_turns = frozen_handoff_turns(&frozen_msgs);
                    let local_execution_running = self.is_active_local_task(&local_task_id);
                    let session_id =
                        runtime_session_id_from_payload(&payload).or(linked_session_id);
                    let mut response = transcript_response(TranscriptResponseInput {
                        canonical_turns: Some(canonical_turns),
                        local_task_id: local_task_id.clone(),
                        workspace_path,
                        runtime,
                        messages: frozen_msgs,
                        context_usage: None,
                        running: local_execution_running || running_hint,
                        pagination: TranscriptPagination::Opaque {
                            before_cursor: next_before_cursor,
                            after_cursor: None,
                        },
                        full_content: false,
                        conversation_context_only,
                        turn_item_source: TranscriptTurnItemSource::CachedMessages,
                        turn_navigation: Vec::new(),
                    });
                    if let Some(ref tid) = session_id {
                        response["threadId"] = json!(tid);
                    }
                    return Ok(response);
                }
            }
        }
        let historical_session = historical_link.is_some();
        let mut native_navigation_cached = false;
        let (local_link, bounded_native_page) = if let Some(link) = historical_link {
            (Some(link), false)
        } else if require_native_page {
            let link = self.bounded_native_link(&local_task_id).ok_or_else(|| {
                AppIpcError::new(
                    "history_unavailable",
                    "Bounded provider history is unavailable",
                )
            })?;
            (Some(link), true)
        } else if navigation_only
            && !search_match_requested
            && before_cursor.is_none()
            && after_cursor.is_none()
        {
            let link = self
                .store
                .navigation_link(&local_task_id)
                .map(|(link, cached)| {
                    native_navigation_cached = cached;
                    link
                });
            (link, false)
        } else {
            self.transcript_read_link(&local_task_id, bounded_native)
        };
        if let Some(link) = local_link.as_ref() {
            log_runtime_archive_link("runtime task transcript resolved link", link, false);
        }
        let codex_client = || match local_link.as_ref() {
            Some(link) => self.conversation_history_client(link),
            None => Ok(self.codex_app_server.clone()),
        };
        let linked_session_id = local_link.as_ref().and_then(runtime_session_id_from_link);
        let requested_session_id = runtime_session_id_from_payload(&payload);
        let direct_thread_override = historical_session
            || requested_session_id
                .as_deref()
                .zip(linked_session_id.as_deref())
                .is_some_and(|(requested, linked)| requested != linked);
        let session_id = requested_session_id.or(linked_session_id);
        let running_hint = local_link.as_ref().is_some_and(|link| link.running);
        let local_execution_running = self.is_active_local_task(&local_task_id);
        if let (Some(link), Some(cursor)) = (
            local_link.as_ref(),
            before_cursor.as_deref().or(after_cursor.as_deref()),
        ) {
            if let Some(response) =
                self.assistant_history_continuation(link, session_id.as_deref(), cursor)?
            {
                return Ok(response);
            }
        }
        if let (Some(link), Some(cursor)) = (
            local_link.as_ref(),
            before_cursor
                .as_deref()
                .or(after_cursor.as_deref())
                .filter(|cursor| super::transcript_search::is_cached_search_cursor(cursor)),
        ) {
            let revision_sources = self.store.shell_revision_sources(link).map_err(|error| {
                AppIpcError::new("runtime_storage_unavailable", error.to_string())
            })?;
            if let Some(response) = super::transcript_search::cached_search_match_response(
                link,
                &revision_sources,
                cursor,
                limit,
                local_execution_running,
                after_cursor.is_some(),
            )? {
                return Ok(response);
            }
        }
        let platform_history = !direct_thread_override
            && local_link
                .as_ref()
                .is_some_and(RuntimeTaskLink::has_platform_history);
        if navigation_only {
            let frozen_rows = if !direct_thread_override
                && !platform_history
                && local_link
                    .as_ref()
                    .is_some_and(|link| !link.ephemeral && link.handoff_count > 0)
            {
                self.frozen_navigation_rows(
                    &local_task_id,
                    local_link
                        .as_ref()
                        .and_then(|link| link.active_segment_id.as_deref()),
                )
                .await?
            } else {
                Vec::new()
            };
            if let Some(link) = local_link.as_ref().filter(|link| {
                !direct_thread_override
                    && link.runtime == "claude_code"
                    && !link.ephemeral
                    && !platform_history
            }) {
                let mut messages =
                    stitch_frozen_messages(frozen_rows, cached_runtime_transcript_messages(link));
                messages.extend(self.pending_claude_approval_message(&local_task_id));
                attach_user_message_presentations_for_page(
                    &mut messages,
                    user_message_presentations(link),
                    &[],
                    &[],
                    false,
                    false,
                );
                let mut superseded = superseded_transcript_turn_ids(&link.runtime_handle);
                // After a switch the active cache and the frozen index already
                // contain visible rows only. Older tasks retain raw revisions.
                if link.handoff_count == 0 {
                    superseded.extend(self.store.shell_revision_sources(link).map_err(
                        |error| AppIpcError::new("runtime_storage_unavailable", error.to_string()),
                    )?);
                }
                retain_visible_transcript_turns(&mut messages, &superseded);
                let nav = transcript_turn_navigation(&messages);
                return Ok(transcript_navigation_response(
                    local_task_id,
                    link.workspace_path.clone(),
                    nav,
                ));
            }
            if let Some(link) = local_link.as_ref().filter(|link| {
                link.ephemeral
                    || platform_history
                    || !runtime_has_provider_transcript_reader(&link.runtime)
            }) {
                let mut messages =
                    stitch_frozen_messages(frozen_rows, cached_temporary_transcript_messages(link));
                append_unique_transcript_messages(
                    &mut messages,
                    self.active_codex_transcript_messages(&local_task_id),
                );
                let page_messages = messages.clone();
                attach_user_message_presentations_for_page(
                    &mut messages,
                    user_message_presentations(link),
                    &page_messages,
                    &[],
                    false,
                    false,
                );
                let nav = transcript_turn_navigation(&messages);
                return Ok(transcript_navigation_response(
                    local_task_id,
                    link.workspace_path.clone(),
                    nav,
                ));
            }
            let codex_handoff_frozen_nav =
                |mut active_nav: Vec<Value>| -> Result<Vec<Value>, AppIpcError> {
                    if frozen_rows.is_empty() {
                        return Ok(active_nav);
                    }
                    let ordinals: Vec<i64> = frozen_rows.iter().map(|(ord, _)| *ord).collect();
                    let mut frozen_msgs: Vec<Value> =
                        frozen_rows.into_iter().map(|(_, msg)| msg).collect();
                    if let Some(link) = local_link.as_ref() {
                        attach_user_message_presentations_for_page(
                            &mut frozen_msgs,
                            user_message_presentations(link),
                            &[],
                            &[],
                            true,
                            true,
                        );
                    }
                    let effective_frozen_total = frozen_msgs.len();
                    if ordinals.len() != effective_frozen_total {
                        return Err(AppIpcError::new(
                            "storage_error",
                            "Frozen navigation lost its ordinal binding",
                        ));
                    }
                    // Rewrite frozen entries to emit opaque `handoff-frozen-before:<cursor_ord>`
                    // cursors pointing to the NEXT frozen turn's user ordinal (or `frozen_end + 1`
                    // for the final frozen turn) so jumping loads the full prompt+response turn.
                    let frozen_end_exclusive =
                        ordinals.last().copied().unwrap_or(0).saturating_add(1);
                    let mut combined = transcript_turn_navigation(&frozen_msgs);
                    let user_ordinals: Vec<Option<i64>> = combined
                        .iter()
                        .map(|entry| {
                            entry
                                .get("messageIndex")
                                .and_then(Value::as_u64)
                                .and_then(|n| usize::try_from(n).ok())
                                .and_then(|idx| ordinals.get(idx).copied())
                        })
                        .collect();
                    for (i, entry) in combined.iter_mut().enumerate() {
                        if let Some(obj) = entry.as_object_mut() {
                            let next_turn_ord = user_ordinals
                                .get(i + 1)
                                .and_then(|ord| *ord)
                                .unwrap_or(frozen_end_exclusive);
                            obj.insert(
                                "cursor".to_owned(),
                                json!(format!(
                                    "{FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX}{next_turn_ord}"
                                )),
                            );
                        }
                    }
                    shift_navigation_entries(&mut active_nav, effective_frozen_total);
                    let seen_turns: HashSet<String> = combined
                        .iter()
                        .filter_map(|entry| {
                            entry
                                .get("turnId")
                                .or_else(|| entry.get("id"))
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        })
                        .collect();
                    for entry in active_nav {
                        if entry
                            .get("turnId")
                            .or_else(|| entry.get("id"))
                            .and_then(Value::as_str)
                            .is_some_and(|tid| seen_turns.contains(tid))
                        {
                            continue;
                        }
                        combined.push(entry);
                    }
                    for (turn_idx, entry) in combined.iter_mut().enumerate() {
                        if let Some(obj) = entry.as_object_mut() {
                            obj.insert("turnIndex".to_owned(), json!(turn_idx));
                        }
                    }
                    Ok(combined)
                };
            if !direct_thread_override
                && !native_navigation_cached
                && local_link
                    .as_ref()
                    .is_some_and(provider_transcript_is_unmaterialized)
            {
                return Ok(transcript_navigation_response(
                    local_task_id.clone(),
                    local_link
                        .as_ref()
                        .map(|link| link.workspace_path.clone())
                        .unwrap_or_default(),
                    codex_handoff_frozen_nav(Vec::new())?,
                ));
            }
            let Some(thread_id) = session_id else {
                return Ok(transcript_navigation_response(
                    local_task_id.clone(),
                    workspace_path(&payload).unwrap_or_default(),
                    codex_handoff_frozen_nav(Vec::new())?,
                ));
            };
            if !refresh {
                if let Some(navigation) = self.cached_codex_transcript_navigation(&thread_id) {
                    let workspace_path = local_link
                        .as_ref()
                        .map(|link| link.workspace_path.clone())
                        .filter(|path| !path.trim().is_empty())
                        .or_else(|| workspace_path(&payload))
                        .unwrap_or_default();
                    let active_nav = transcript_navigation_from_codex_turns(navigation);
                    return Ok(transcript_navigation_response(
                        local_task_id.clone(),
                        workspace_path,
                        codex_handoff_frozen_nav(active_nav)?,
                    ));
                }
            }
            let codex_client =
                codex_client().map_err(|error| AppIpcError::new("codex_error", error))?;
            let metadata_response = read_codex_thread_metadata(&codex_client, &thread_id)
                .await
                .map_err(|error| AppIpcError::new("codex_error", error))?;
            let thread = metadata_response
                .get("thread")
                .cloned()
                .filter(Value::is_object)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "codex_error",
                        "thread/read returned a response without thread",
                    )
                })?;
            let workspace_path = local_link
                .as_ref()
                .map(|link| link.workspace_path.clone())
                .filter(|path| !path.trim().is_empty())
                .or_else(|| string_field(&thread, "cwd"))
                .or_else(|| workspace_path(&payload))
                .unwrap_or_default();
            let prefer_rollout_history = local_link.as_ref().is_some_and(uses_rollout_history);
            let navigation = self
                .codex_transcript_navigation(
                    &codex_client,
                    &thread,
                    &thread_id,
                    prefer_rollout_history,
                    refresh,
                )
                .await?;
            let active_nav = transcript_navigation_from_codex_turns(navigation);
            return Ok(transcript_navigation_response(
                local_task_id.clone(),
                workspace_path,
                codex_handoff_frozen_nav(active_nav)?,
            ));
        }
        if let Some(link) = local_link.as_ref().filter(|link| {
            link.ephemeral
                || platform_history
                || !runtime_has_provider_transcript_reader(&link.runtime)
                || session_id.is_none()
                || (!bounded_native_page
                    && !direct_thread_override
                    && provider_transcript_is_unmaterialized(link))
        }) {
            let cached_only = if link.ephemeral || platform_history {
                let mut messages = cached_temporary_transcript_messages(link);
                append_unique_transcript_messages(
                    &mut messages,
                    self.active_codex_transcript_messages(&local_task_id),
                );
                messages
            } else {
                cached_runtime_transcript_messages(link)
            };
            let stitch_handoff = !link.ephemeral
                && !platform_history
                && link.handoff_count > 0
                && !direct_thread_override;
            let active_only_handoff = stitch_handoff && !include_full_content && {
                let first_frozen_id = self
                    .store
                    .first_frozen_message_id(&local_task_id)
                    .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
                first_frozen_id.is_some()
                    && (cached_only.is_empty()
                        || cached_only
                            .first()
                            .and_then(|m| m.get("id").and_then(Value::as_str))
                            != first_frozen_id.as_deref())
            };
            // Case 1: Active-only handoff on initial load with small/empty in-memory slice
            // (e.g., unbound Codex segment or fresh post-handoff ACP/Claude segment with
            // fewer messages than `page_budget`): stitch bounded frozen rows up to
            // `page_budget` and return proper `TranscriptPagination::Opaque` so
            // `hasMoreBefore` and `rangeStart: null` stay accurate for scrollback.
            let page_budget = limit.unwrap_or(50).clamp(20, 100);
            if active_only_handoff
                && before_cursor.is_none()
                && after_cursor.is_none()
                && cached_only.len() < page_budget
            {
                let frozen_limit = page_budget.saturating_sub(cached_only.len()).max(1);
                let (frozen_rows, has_more_frozen) = self
                    .store
                    .read_frozen_handoff_messages_before(&local_task_id, None, frozen_limit)
                    .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
                let opaque_before = if has_more_frozen {
                    frozen_rows.first().map(|(earliest_ord, _)| {
                        format!("{FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX}{earliest_ord}")
                    })
                } else {
                    None
                };
                let active_ids: HashSet<String> = cached_only
                    .iter()
                    .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_owned))
                    .collect();
                let active_start = match frozen_rows.last() {
                    Some((_, message)) => message["messageIndex"]
                        .as_u64()
                        .and_then(|index| index.checked_add(1))
                        .ok_or_else(|| {
                            AppIpcError::new("storage_error", "Invalid frozen message position")
                        })?,
                    None => 0,
                };
                let frozen_only: Vec<Value> = frozen_rows
                    .into_iter()
                    .map(|(_, msg)| msg)
                    .filter(|msg| {
                        !msg.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| active_ids.contains(id))
                    })
                    .collect();
                let mut messages = Vec::with_capacity(frozen_only.len() + cached_only.len());
                messages.extend(frozen_only);
                // Opaque pages skip transcript_page, which normally assigns these
                // indexes. Native item positions are local to each agent session.
                messages.extend(cached_only.into_iter().enumerate().map(|(i, mut message)| {
                    message["messageIndex"] = json!(active_start + i as u64);
                    message
                }));
                if matches!(link.runtime.as_str(), "claude_code" | "acp") {
                    messages.extend(self.pending_claude_approval_message(&local_task_id));
                }
                // Resolve presentations strictly for the bounded page (`O(K * log P)`),
                // falling back to in-memory filtering ONLY when SQLite is absent (`None`).
                let presentations = match self
                    .store
                    .read_presentations_for_messages(&local_task_id, &messages)
                    .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
                {
                    Some(rows) => rows,
                    None => {
                        let page_client_ids: HashSet<&str> = messages
                            .iter()
                            .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                            .filter_map(|m| {
                                m.get("clientUserMessageId")
                                    .and_then(Value::as_str)
                                    .or_else(|| m.get("id").and_then(Value::as_str))
                            })
                            .collect();
                        if page_client_ids.is_empty() {
                            Vec::new()
                        } else {
                            user_message_presentations(link)
                                .into_iter()
                                .filter(|p| {
                                    p.get("clientUserMessageId")
                                        .and_then(Value::as_str)
                                        .is_some_and(|cid| page_client_ids.contains(cid))
                                })
                                .collect()
                        }
                    }
                };
                if !presentations.is_empty() {
                    let page_messages = messages.clone();
                    attach_user_message_presentations_for_page(
                        &mut messages,
                        presentations,
                        &page_messages,
                        &[],
                        false,
                        false,
                    );
                }
                if conversation_context_only {
                    project_conversation_context_messages(&mut messages);
                }
                log_runtime_transcript_finished(RuntimeTranscriptLog {
                    started_at,
                    local_task_id: &local_task_id,
                    thread_id: session_id.as_deref().unwrap_or(""),
                    source: "runtime_handle_handoff_stitched",
                    refresh,
                    running_hint,
                    limit,
                    before_cursor: before_cursor.as_deref(),
                    after_cursor: after_cursor.as_deref(),
                    message_count: messages.len(),
                    running: link.running,
                });
                let canonical_turns =
                    transcript_canonical_turns(&messages, TranscriptTurnItemSource::CachedMessages);
                let mut response = transcript_response(TranscriptResponseInput {
                    canonical_turns: Some(canonical_turns),
                    local_task_id: local_task_id.clone(),
                    workspace_path: link.workspace_path.clone(),
                    runtime: link.runtime.clone(),
                    messages,
                    context_usage: None,
                    running: local_execution_running || link.running,
                    pagination: TranscriptPagination::Opaque {
                        before_cursor: opaque_before,
                        after_cursor: None,
                    },
                    full_content: false,
                    conversation_context_only,
                    turn_item_source: TranscriptTurnItemSource::CachedMessages,
                    turn_navigation: Vec::new(),
                });
                if let Some(ref tid) = session_id {
                    response["threadId"] = json!(tid);
                }
                return Ok(finalize_cached_transcript(
                    response,
                    link,
                    local_execution_running || link.running,
                    false,
                    self.store
                        .shell_revision_sources(link)
                        .map_err(|error| {
                            AppIpcError::new("runtime_storage_unavailable", error.to_string())
                        })?
                        .into_iter()
                        .collect(),
                ));
            }
            let full_handoff = stitch_handoff && include_full_content;
            let mut messages = if full_handoff {
                stitch_frozen_messages(
                    self.store
                        .read_all_frozen_handoff_messages(&local_task_id)
                        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?,
                    cached_only,
                )
            } else {
                cached_only
            };
            if !direct_thread_override && matches!(link.runtime.as_str(), "claude_code" | "acp") {
                messages.extend(self.pending_claude_approval_message(&local_task_id));
            }
            let page_messages = messages.clone();
            attach_user_message_presentations_for_page(
                &mut messages,
                user_message_presentations(link),
                &page_messages,
                &[],
                active_only_handoff,
                false,
            );
            if conversation_context_only {
                project_conversation_context_messages(&mut messages);
            }
            log_runtime_transcript_finished(RuntimeTranscriptLog {
                started_at,
                local_task_id: &local_task_id,
                thread_id: session_id.as_deref().unwrap_or(""),
                source: "runtime_handle",
                refresh,
                running_hint,
                limit,
                before_cursor: before_cursor.as_deref(),
                after_cursor: after_cursor.as_deref(),
                message_count: messages.len(),
                running: link.running,
            });
            // Keep `cached_transcript_response` in the same unified global `offset:<pos>`
            // coordinate space (`0..(frozen_count + active_len)`) as
            // `read_bounded_claude_transcript` so cursors never collide or skip rows when
            // pending approvals or interrupted states clear between scroll steps.
            let frozen_bounds = if active_only_handoff {
                self.store
                    .frozen_handoff_end_and_count(&local_task_id)
                    .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
            } else {
                None
            };
            let frozen_offset = frozen_bounds.map_or(0, |(_, count)| count);
            let parsed_before_offset = before_cursor
                .as_deref()
                .and_then(|c| c.strip_prefix("offset:"))
                .and_then(|s| s.parse::<usize>().ok());
            let parsed_after_offset = after_cursor
                .as_deref()
                .and_then(|c| c.strip_prefix("offset:"))
                .and_then(|s| s.parse::<usize>().ok());
            // When a cursor window touches the frozen prefix (`before - limit < frozen_offset`
            // or `after < frozen_offset`), serve that global position range directly from SQLite
            // `runtime_work_visible_messages` (`O(log N + page_size)`) instead of dropping frozen rows.
            let page_limit = limit.unwrap_or(50).clamp(1, 200);
            if frozen_offset > 0
                && (parsed_before_offset
                    .is_some_and(|p| p.saturating_sub(page_limit) < frozen_offset)
                    || parsed_after_offset.is_some_and(|p| p < frozen_offset))
            {
                let (start_pos, end_pos, mut slice_msgs, total_visible) =
                    if let Some(global_before) = parsed_before_offset {
                        let start = global_before.saturating_sub(page_limit);
                        let (msgs, total) = self
                            .store
                            .read_visible_messages_in_position_range(
                                &local_task_id,
                                start,
                                global_before,
                            )
                            .map_err(|error| {
                                AppIpcError::new("storage_error", error.to_string())
                            })?;
                        (start, start + msgs.len(), msgs, total)
                    } else {
                        let start = parsed_after_offset.unwrap_or(0);
                        let (msgs, total) = self
                            .store
                            .read_visible_messages_in_position_range(
                                &local_task_id,
                                start,
                                start.saturating_add(page_limit),
                            )
                            .map_err(|error| {
                                AppIpcError::new("storage_error", error.to_string())
                            })?;
                        (start, start + msgs.len(), msgs, total)
                    };
                if !slice_msgs.is_empty() {
                    if let Some(presentations) = self
                        .store
                        .read_presentations_for_messages(&local_task_id, &slice_msgs)
                        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
                    {
                        if !presentations.is_empty() {
                            attach_user_message_presentations_for_page(
                                &mut slice_msgs,
                                presentations,
                                &[],
                                &[],
                                false,
                                false,
                            );
                        }
                    }
                    if conversation_context_only {
                        project_conversation_context_messages(&mut slice_msgs);
                    }
                }
                if end_pos >= total_visible
                    && !direct_thread_override
                    && matches!(link.runtime.as_str(), "claude_code" | "acp")
                {
                    slice_msgs.extend(self.pending_claude_approval_message(&local_task_id));
                }
                for (idx, msg) in slice_msgs.iter_mut().enumerate() {
                    if let Some(obj) = msg.as_object_mut() {
                        obj.insert("messageIndex".to_owned(), json!(start_pos + idx));
                    }
                }
                let final_end_pos = start_pos + slice_msgs.len();
                let canonical_turns = transcript_canonical_turns(
                    &slice_msgs,
                    TranscriptTurnItemSource::CachedMessages,
                );
                let effective_running = local_execution_running || link.running;
                let mut page_response = transcript_response(TranscriptResponseInput {
                    canonical_turns: Some(canonical_turns),
                    local_task_id: local_task_id.clone(),
                    workspace_path: link.workspace_path.clone(),
                    runtime: link.runtime.clone(),
                    messages: slice_msgs,
                    context_usage: None,
                    running: effective_running,
                    pagination: TranscriptPagination::Opaque {
                        before_cursor: (start_pos > 0).then(|| format!("offset:{start_pos}")),
                        after_cursor: (end_pos < total_visible)
                            .then(|| format!("offset:{end_pos}")),
                    },
                    full_content: false,
                    conversation_context_only,
                    turn_item_source: TranscriptTurnItemSource::CachedMessages,
                    turn_navigation: Vec::new(),
                });
                page_response["rangeStart"] = json!(start_pos);
                page_response["rangeEnd"] = json!(final_end_pos);
                if let Some(ref tid) = session_id {
                    page_response["threadId"] = json!(tid);
                }
                let mut superseded = superseded_transcript_turn_ids(&link.runtime_handle);
                superseded.extend(self.store.shell_revision_sources(link).map_err(|error| {
                    AppIpcError::new("runtime_storage_unavailable", error.to_string())
                })?);
                return Ok(finalize_cached_transcript(
                    page_response,
                    link,
                    effective_running,
                    false,
                    superseded,
                ));
            }
            let shifted_before = before_cursor.as_deref().map(|cursor| {
                if frozen_offset > 0 {
                    if let Some(global_pos) = parsed_before_offset {
                        return format!("offset:{}", global_pos.saturating_sub(frozen_offset));
                    }
                }
                cursor.to_owned()
            });
            let shifted_after = after_cursor.as_deref().map(|cursor| {
                if frozen_offset > 0 {
                    if let Some(global_pos) = parsed_after_offset {
                        return format!("offset:{}", global_pos.saturating_sub(frozen_offset));
                    }
                }
                cursor.to_owned()
            });
            let mut response = cached_transcript_response(
                link,
                self.store.shell_revision_sources(link).map_err(|error| {
                    AppIpcError::new("runtime_storage_unavailable", error.to_string())
                })?,
                messages,
                local_execution_running,
                if full_handoff { None } else { limit },
                shifted_before.as_deref(),
                shifted_after.as_deref(),
            );
            if full_handoff
                && !runtime_has_provider_transcript_reader(&link.runtime)
                && response["historyUnavailable"] != true
                && response["hasMoreBefore"] == false
                && response["hasMoreAfter"] == false
            {
                response["fullContent"] = Value::Bool(true);
            }
            if let Some((frozen_end, frozen_count)) = frozen_bounds {
                if frozen_count > 0 {
                    // Shift emitted local `offset:<k>` cursors, range bounds, and messageIndex
                    // values into global `runtime_work_visible_messages` position space.
                    for key in ["beforeCursor", "afterCursor"] {
                        if let Some(local_pos) = response[key]
                            .as_str()
                            .and_then(|c| c.strip_prefix("offset:"))
                            .and_then(|s| s.parse::<usize>().ok())
                        {
                            response[key] = json!(format!("offset:{}", frozen_count + local_pos));
                        }
                    }
                    if let Some(local_start) = response["rangeStart"].as_u64() {
                        response["rangeStart"] =
                            json!(local_start.saturating_add(frozen_count as u64));
                    }
                    if let Some(local_end) = response["rangeEnd"].as_u64() {
                        response["rangeEnd"] = json!(local_end.saturating_add(frozen_count as u64));
                    }
                    shift_transcript_response_indices(&mut response, frozen_count);
                    // Omit partial active-only turnNavigation so the frontend triggers
                    // lazy `loadTurnNavigation` and includes all frozen predecessor turns.
                    response["turnNavigation"] = json!([]);
                    // Case 2: Active-only handoff paginated through `cached_only` down to its start
                    // (`beforeCursor` is null on backward/initial pagination): transition seamlessly
                    // to the opaque frozen cursor and set `hasMoreBefore: true` / `rangeStart: null`.
                    if after_cursor.is_none() && response["beforeCursor"].is_null() {
                        let next_before = frozen_end.saturating_add(1);
                        response["beforeCursor"] = json!(format!(
                            "{FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX}{next_before}"
                        ));
                        response["hasMoreBefore"] = json!(true);
                        response["rangeStart"] = Value::Null;
                    }
                }
            }
            return Ok(response);
        }

        let Some(mut thread_id) = session_id else {
            let workspace_path = workspace_path(&payload).unwrap_or_default();
            let runtime = string_field(&payload, "runtime").unwrap_or_else(|| "runtime".to_owned());
            log_runtime_transcript_finished(RuntimeTranscriptLog {
                started_at,
                local_task_id: &local_task_id,
                thread_id: "",
                source: "pending_local_task",
                refresh,
                running_hint,
                limit,
                before_cursor: before_cursor.as_deref(),
                after_cursor: after_cursor.as_deref(),
                message_count: 0,
                running: local_execution_running,
            });
            let pagination = transcript_pagination(&runtime, limit, before_cursor, after_cursor);
            let mut response = transcript_response(TranscriptResponseInput {
                canonical_turns: None,
                local_task_id,
                workspace_path,
                runtime,
                messages: Vec::new(),
                context_usage: None,
                running: local_execution_running,
                pagination,
                full_content: include_full_content,
                conversation_context_only,
                turn_item_source: TranscriptTurnItemSource::CachedMessages,
                turn_navigation: Vec::new(),
            });
            // Creation may not have registered the task yet. Absence of a local
            // execution is unknown state, not evidence that the send has settled.
            if !local_execution_running
                && !local_link
                    .as_ref()
                    .is_some_and(|link| link.completed_at.is_some())
            {
                response.as_object_mut().unwrap().remove("running");
            }
            return Ok(response);
        };
        let codex_client =
            codex_client().map_err(|error| AppIpcError::new("codex_error", error))?;

        // Archived sessions are readable without resuming them. Named Homes
        // also stay read-only here: a resume would retain their writer lock.
        let mut archived_thread = false;
        if refresh
            && !local_execution_running
            && !direct_thread_override
            && !codex_client.has_dedicated_home()
        {
            if let Some(link) = local_link
                .as_ref()
                .filter(|link| !link.ephemeral && link.status != "archived")
            {
                match self.resume_codex_thread_for_action(link, &thread_id).await {
                    Ok(resumed_id) => {
                        thread_id = resumed_id;
                        log_executor_event(
                            "runtime work transcript resumed before refresh",
                            &[
                                ("local_task_id", local_task_id.clone()),
                                ("thread_id", thread_id.clone()),
                            ],
                        );
                    }
                    Err(error)
                        if crate::runtime_work::codex_transcript_page::codex_error_is_archived_thread(
                            &error, &thread_id,
                        ) =>
                    {
                        archived_thread = true;
                        log_executor_event(
                            "runtime work transcript resume skipped archived thread",
                            &[
                                ("local_task_id", local_task_id.clone()),
                                ("thread_id", thread_id.clone()),
                            ],
                        );
                    }
                    Err(error) => return Err(AppIpcError::new("codex_error", error)),
                }
            }
        }

        let transcript_page = load_codex_transcript(
            &codex_client,
            CodexTranscriptRequest {
                thread_id: &thread_id,
                cursor: before_cursor.as_deref().or(after_cursor.as_deref()),
                limit: limit
                    .filter(|value| *value > 0)
                    .unwrap_or(CODEX_TRANSCRIPT_PAGE_SIZE)
                    .min(CODEX_TRANSCRIPT_PAGE_SIZE),
                direction: if after_cursor.is_some() || payload["sessionReadAscending"] == true {
                    CodexTranscriptDirection::Ascending
                } else {
                    CodexTranscriptDirection::Descending
                },
                full_content: include_full_content,
                bounded_items: payload["transcriptProtocolVersion"] == 2,
                prefer_rollout_history: archived_thread
                    || local_link.as_ref().is_some_and(uses_rollout_history),
                include_context_usage: payload["interactionHistoryOnly"] != true,
            },
        )
        .await;
        let CodexTranscriptPage {
            mut thread,
            before_cursor: page_before_cursor,
            after_cursor: page_after_cursor,
        } = match transcript_page {
            Ok(page) => page,
            Err(error)
                if before_cursor.is_none()
                    && after_cursor.is_none()
                    && !direct_thread_override
                    && !matches!(
                        error.0.code.as_str(),
                        "runtime_read_busy" | "request_cancelled"
                    )
                    && local_link.as_ref().is_some_and(|link| {
                        link.runtime != "codex"
                            && (transcript_snapshot_message_refs(link).next().is_some()
                                || !completed_transcript_messages(link).is_empty())
                    }) =>
            {
                let link = local_link
                    .as_ref()
                    .expect("cached transcript fallback requires a local task");
                let mut messages = transcript_snapshot_messages(link);
                append_unique_transcript_messages(
                    &mut messages,
                    cached_runtime_transcript_messages(link),
                );
                append_unique_transcript_messages(
                    &mut messages,
                    completed_transcript_messages(link),
                );
                attach_user_message_presentations_for_page(
                    &mut messages,
                    user_message_presentations(link),
                    &[],
                    &[],
                    false,
                    false,
                );
                if conversation_context_only {
                    project_conversation_context_messages(&mut messages);
                }
                log_executor_event(
                    "runtime work provider transcript unavailable; using persisted snapshot",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("thread_id", thread_id.clone()),
                        ("error", error.to_string()),
                    ],
                );
                log_runtime_transcript_finished(RuntimeTranscriptLog {
                    started_at,
                    local_task_id: &local_task_id,
                    thread_id: &thread_id,
                    source: "persisted_snapshot",
                    refresh,
                    running_hint,
                    limit,
                    before_cursor: None,
                    after_cursor: None,
                    message_count: messages.len(),
                    running: local_execution_running,
                });
                return Ok(cached_transcript_response(
                    link,
                    self.store.shell_revision_sources(link).map_err(|error| {
                        AppIpcError::new("runtime_storage_unavailable", error.to_string())
                    })?,
                    messages,
                    local_execution_running,
                    limit,
                    None,
                    None,
                ));
            }
            Err(error) => {
                log_executor_event(
                    "runtime work native transcript read failed",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("thread_id", thread_id.clone()),
                        ("code", error.0.code.clone()),
                        ("error", error.0.message.clone()),
                        (
                            "archived",
                            local_link
                                .as_ref()
                                .is_some_and(|link| link.status == "archived")
                                .to_string(),
                        ),
                    ],
                );
                return Err(error.0);
            }
        };
        for turn in thread["turns"].as_array_mut().into_iter().flatten() {
            let children = super::super::transcript::unsettled_children_of_interrupted_turn(turn);
            for id in children {
                if let Ok(snapshot) = self
                    .read_codex_recent_turns_with_client(&codex_client, &id)
                    .await
                {
                    if let Some(status) = snapshot.inactive_subagent_status() {
                        turn["childTerminalStatuses"][id] = json!(status);
                    }
                }
            }
        }
        let handler = self.clone();
        let input = super::queries_projection::TranscriptProjectionInput {
            payload,
            thread,
            local_task_id,
            thread_id,
            local_link,
            direct_thread_override,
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
            historical_session,
        };
        super::super::transcript_work::run(move |cancellation| {
            handler.project_transcript_response(input, cancellation)
        })
        .await
    }

    async fn codex_transcript_navigation(
        &self,
        client: &CodexAppServerClient,
        thread: &Value,
        thread_id: &str,
        prefer_rollout_history: bool,
        refresh: bool,
    ) -> Result<CodexTranscriptNavigation, AppIpcError> {
        if !refresh {
            if let Some(navigation) = self.cached_codex_transcript_navigation(thread_id) {
                return Ok(navigation);
            }
        }

        let navigation =
            load_codex_transcript_navigation(client, thread, thread_id, prefer_rollout_history)
                .await
                .map_err(|error| AppIpcError::new("codex_error", error))?;
        let mut cache = self
            .codex_transcript_navigation_cache
            .lock()
            .expect("Codex transcript navigation cache lock should not be poisoned");
        cache.retain(|_, entry| entry.cached_at.elapsed() < CODEX_TRANSCRIPT_NAVIGATION_CACHE_TTL);
        if cache.len() >= CODEX_TRANSCRIPT_NAVIGATION_CACHE_MAX_ENTRIES {
            if let Some(oldest_key) = cache
                .iter()
                .max_by_key(|(_, entry)| entry.cached_at.elapsed())
                .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest_key);
            }
        }
        cache.insert(
            thread_id.to_owned(),
            CachedCodexTranscriptNavigation {
                cached_at: Instant::now(),
                navigation: navigation.clone(),
            },
        );
        Ok(navigation)
    }

    fn cached_codex_transcript_navigation(
        &self,
        thread_id: &str,
    ) -> Option<CodexTranscriptNavigation> {
        self.codex_transcript_navigation_cache
            .lock()
            .expect("Codex transcript navigation cache lock should not be poisoned")
            .get(thread_id)
            .filter(|entry| entry.cached_at.elapsed() < CODEX_TRANSCRIPT_NAVIGATION_CACHE_TTL)
            .map(|entry| entry.navigation.clone())
    }
}

fn project_snapshot_lifecycle(link: &RuntimeTaskLink) -> RuntimeTaskLink {
    let pipeline = &link.runtime_handle["personalPipeline"];
    let count = pipeline["members"]
        .as_array()
        .map(|members| members.len() as u64)
        .or_else(|| pipeline["count"].as_u64());
    RuntimeTaskLink {
        snapshot_revision: link.snapshot_revision.clone(),
        local_task_id: link.local_task_id.clone(),
        thread_id: link.thread_id.clone(),
        runtime: link.runtime.clone(),
        status: link.status.clone(),
        running: link.running,
        thread_status: link.thread_status.clone(),
        turn_status: link.turn_status.clone(),
        goal_status: link.goal_status.clone(),
        goal_execution_status: link.goal_execution_status.clone(),
        interaction_status: link.interaction_status.clone(),
        continuable: link.continuable,
        updated_at: link.updated_at,
        completed_at: link.completed_at,
        execution_state: link.execution_state.clone(),
        runtime_handle: json!({
            "queuePosition": link.runtime_handle["queuePosition"],
            "lastTurnId": link.runtime_handle["lastTurnId"].as_str(),
            "personalPipeline": {
                "stage": pipeline["stage"].as_u64(),
                "phase": pipeline["phase"].as_str(),
                "count": count,
            },
        }),
        ..RuntimeTaskLink::default()
    }
}

fn project_snapshot_fields(link: &RuntimeTaskLink, supervisor_pending: bool) -> Value {
    let mut task = json!({
        "taskId": link.local_task_id,
        "status": link.status,
        "running": link.running,
        "threadStatus": link.thread_status,
        "continuable": link.continuable,
        "updatedAt": link.updated_at,
        "interactionStatus": link.interaction_status,
        "supervisorCompletionPending": supervisor_pending,
    });
    if let Some(revision) = &link.snapshot_revision {
        task["snapshotRevision"] = json!(revision);
    }
    if link.running || link.completed_at.is_some() {
        task["completedAt"] = json!(link.completed_at.filter(|_| !link.running));
    }
    if let Some(status) = &link.turn_status {
        task["turnStatus"] = json!(status);
    }
    if let Some(status) = &link.goal_execution_status {
        task["goalExecutionStatus"] = json!(status);
    }
    if let Some(position) = link.runtime_handle["queuePosition"].as_u64() {
        task["queuePosition"] = json!(position);
    }
    if let Some(turn) = link.runtime_handle["lastTurnId"].as_str() {
        task["lastTurnId"] = json!(turn);
    }
    let execution = crate::runtime_work::lifecycle::native_execution_state(link);
    if link.goal_status.is_some() || execution.is_some() {
        task["goalStatus"] = json!(link.goal_status);
    }
    if let Some(state) = execution {
        task["executionState"] = json!({
            "epoch": state.epoch,
            "revision": state.revision,
            "phase": state.phase,
            "turnId": state.turn_id,
            "latestTurnId": state.latest_turn_id,
            "outcome": state.outcome,
            "executionOutcome": state.execution_outcome,
            "continuation": state.continuation,
            "startedAt": state.started_at,
            "completedAt": state.completed_at,
            "durationMs": state.duration_ms,
        });
    }
    task
}

fn shift_message_index_field(value: &mut Value, delta: u64) {
    if let Some(obj) = value.as_object_mut() {
        if let Some(idx) = obj.get("messageIndex").and_then(Value::as_u64) {
            obj.insert("messageIndex".to_owned(), json!(idx.saturating_add(delta)));
        }
    }
}

fn shift_navigation_entries(navs: &mut [Value], delta: usize) {
    if delta == 0 {
        return;
    }
    let delta_u64 = delta as u64;
    for nav in navs {
        shift_message_index_field(nav, delta_u64);
        if let Some(obj) = nav.as_object_mut() {
            if let Some(local_pos) = obj
                .get("cursor")
                .and_then(Value::as_str)
                .and_then(|c| c.strip_prefix("offset:"))
                .and_then(|s| s.parse::<usize>().ok())
            {
                obj.insert(
                    "cursor".to_owned(),
                    json!(format!("offset:{}", local_pos + delta)),
                );
            }
        }
    }
}

fn handoff_page_anchors<'a>(response: &'a Value) -> std::collections::BTreeSet<&'a str> {
    let mut anchors = std::collections::BTreeSet::new();
    let mut add = |item: &'a Value| {
        for field in [
            "clientUserMessageId",
            "client_user_message_id",
            "id",
            "turnId",
            "turn_id",
            "subtaskId",
            "subtask_id",
        ] {
            if let Some(key) = item
                .get(field)
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                anchors.insert(key);
            }
        }
    };
    for message in response["messages"].as_array().into_iter().flatten() {
        add(message);
    }
    for turn in ["turns", "runtimeTurns"]
        .into_iter()
        .filter_map(|field| response[field].as_array())
        .flatten()
    {
        add(turn);
        for item in turn["items"].as_array().into_iter().flatten() {
            add(item);
            if let Some(message) = item.get("message") {
                add(message);
            }
        }
    }
    anchors
}

fn shift_transcript_response_indices(response: &mut Value, delta: usize) {
    if delta == 0 {
        return;
    }
    let delta_u64 = delta as u64;
    if let Some(msgs) = response.get_mut("messages").and_then(Value::as_array_mut) {
        for msg in msgs {
            shift_message_index_field(msg, delta_u64);
        }
    }
    if let Some(turns) = response.get_mut("turns").and_then(Value::as_array_mut) {
        for turn in turns {
            shift_message_index_field(turn, delta_u64);
            if let Some(index) = turn["messageIndex"].as_u64() {
                turn["position"] = json!(index);
            }
            if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    shift_message_index_field(item, delta_u64);
                    if let Some(message) = item.get_mut("message") {
                        shift_message_index_field(message, delta_u64);
                    }
                }
            }
        }
    }
    if let Some(navs) = response
        .get_mut("turnNavigation")
        .and_then(Value::as_array_mut)
    {
        shift_navigation_entries(navs, delta);
    }
}

pub(super) const FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX: &str = "handoff-frozen-before:";

impl RuntimeWorkRpcHandler {
    async fn frozen_navigation_rows(
        &self,
        task: &str,
        expected: Option<&str>,
    ) -> Result<Vec<(i64, Value)>, AppIpcError> {
        let storage_error =
            |error: std::io::Error| AppIpcError::new("storage_error", error.to_string());
        let changed = || {
            AppIpcError::new(
                "storage_error",
                "Conversation changed while reading navigation",
            )
        };
        let active = || {
            self.store
                .active_handoff_attempt(task)
                .map_err(storage_error)?
                .map(|(id, _)| id)
                .ok_or_else(changed)
        };
        let segment = active()?;
        if expected.is_some_and(|id| id != segment) {
            return Err(changed());
        }
        let slot = self
            .store
            .frozen_navigation_slot(task, &segment)
            .map_err(storage_error)?;
        let rows = slot
            .get_or_try_init(|| async {
                let task = task.to_owned();
                let store = self.store.clone();
                crate::runtime_work::transcript_work::run(move |cancel| {
                    let mut rows = Vec::new();
                    let mut after = -1;
                    const PAGE: i64 = 1024;
                    let storage_error = |error: std::io::Error| {
                        AppIpcError::new("storage_error", error.to_string())
                    };
                    loop {
                        cancel.check()?;
                        let page = store
                            .frozen_navigation_page(&task, after, PAGE)
                            .map_err(storage_error)?;
                        let Some(last) = page.last() else {
                            break;
                        };
                        after = last.0;
                        let done = page.len() < PAGE as usize;
                        rows.extend(page);
                        if done {
                            break;
                        }
                    }
                    Ok(rows)
                })
                .await
            })
            .await?;
        if active()? != segment {
            return Err(changed());
        }
        Ok(rows.clone())
    }
}

fn stitch_frozen_messages(frozen_rows: Vec<(i64, Value)>, messages: Vec<Value>) -> Vec<Value> {
    if frozen_rows.is_empty() {
        return messages;
    }
    let active_ids: HashSet<String> = messages
        .iter()
        .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let mut stitched: Vec<Value> = frozen_rows
        .into_iter()
        .map(|(_, msg)| msg)
        .filter(|msg| {
            !msg.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| active_ids.contains(id))
        })
        .collect();
    stitched.extend(messages);
    stitched
}

pub(super) fn uses_rollout_history(link: &RuntimeTaskLink) -> bool {
    // Native timeline paging rejects archived threads. Read their canonical
    // history directly, without unarchiving or resuming an execution.
    link.status == "archived"
        || link
            .runtime_handle
            .get("cloudTranscript")
            .is_some_and(Value::is_object)
}

async fn delay_desktop_e2e_transcript_response() {
    let Some(delay_ms) = std::env::var("WEWORK_E2E_RUNTIME_TRANSCRIPT_DELAY_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
    else {
        return;
    };
    tokio::time::sleep(std::time::Duration::from_millis(delay_ms.min(10_000))).await;
}
