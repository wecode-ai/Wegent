// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ArchivedDeleteOutcome {
    Completed,
    Deferred(ArchivedDeleteKey),
    Failed,
}

// The queue can outlive a bulk request. Keep the identity and revision only,
// then load the authoritative conversation when cleanup actually starts.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct ArchivedDeleteKey {
    local_task_id: String,
    thread_id: Option<String>,
    status: String,
    snapshot_revision: Option<String>,
    pending_archive_deletion_at: Option<i64>,
    resume_thread: Option<String>,
}

impl ArchivedDeleteKey {
    pub(super) fn matches(&self, link: &RuntimeTaskLink) -> bool {
        self.local_task_id == link.local_task_id
            && self.thread_id == link.thread_id
            && self.status == link.status
            && (self.snapshot_revision.is_none()
                || link.snapshot_revision == self.snapshot_revision)
            && (self.pending_archive_deletion_at.is_none()
                || link.pending_archive_deletion_at == self.pending_archive_deletion_at)
    }
}

impl RuntimeTaskLink {
    pub(super) fn archived_delete_key(&self) -> ArchivedDeleteKey {
        ArchivedDeleteKey {
            local_task_id: self.local_task_id.clone(),
            thread_id: self.thread_id.clone(),
            status: self.status.clone(),
            snapshot_revision: self.snapshot_revision.clone(),
            pending_archive_deletion_at: self.pending_archive_deletion_at,
            resume_thread: None,
        }
    }
}

pub(super) async fn run_worktree_restore_blocking<F>(restore: F) -> Result<bool, String>
where
    F: FnOnce() -> Result<bool, String> + Send + 'static,
{
    tokio::task::spawn_blocking(restore)
        .await
        .map_err(|error| format!("Worktree restore task failed: {error}"))?
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CodexInterruptOutcome {
    Stopped,
    StatusOmittedInactive,
    StillActive,
    ReadFailed,
}

pub(super) struct ArchiveLaunchFence {
    archiving_tasks: Arc<Mutex<HashMap<String, usize>>>,
    local_task_id: String,
}

impl Drop for ArchiveLaunchFence {
    fn drop(&mut self) {
        let mut archiving = self
            .archiving_tasks
            .lock()
            .expect("archiving tasks lock poisoned");
        if let Some(count) = archiving.get_mut(&self.local_task_id) {
            if *count <= 1 {
                archiving.remove(&self.local_task_id);
            } else {
                *count -= 1;
            }
        }
    }
}

fn archive_stop_timeout_response(link: &RuntimeTaskLink) -> Value {
    json!({
        "success": false,
        "accepted": false,
        "taskId": link.local_task_id,
        "workspacePath": link.workspace_path,
        "runtime": link.runtime,
        "error": "runtime task execution did not stop within timeout",
        "code": "runtime_task_stop_timeout",
    })
}

impl RuntimeWorkRpcHandler {
    pub(super) fn is_task_archiving_or_archived_loaded(&self, local_task_id: &str) -> bool {
        if self
            .archiving_tasks
            .lock()
            .expect("archiving tasks lock poisoned")
            .contains_key(local_task_id)
        {
            return true;
        }
        self.store.is_loaded_task_archived_or_deleted(local_task_id)
    }

    pub(super) fn begin_archive_fence(&self, local_task_id: &str) -> ArchiveLaunchFence {
        // Linearize against prepare_authorized_launch, which holds stand_in_lifecycle_gate
        // while registering new executions into active_local_executions.
        let _lifecycle_guard = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("stand-in lifecycle gate poisoned");
        *self
            .archiving_tasks
            .lock()
            .expect("archiving tasks lock poisoned")
            .entry(local_task_id.to_owned())
            .or_insert(0) += 1;
        ArchiveLaunchFence {
            archiving_tasks: Arc::clone(&self.archiving_tasks),
            local_task_id: local_task_id.to_owned(),
        }
    }

    pub(super) async fn archive_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.archive_task_with_stop_timeout(payload, Duration::from_secs(10))
            .await
    }

    pub(super) async fn archive_task_with_stop_timeout(
        &self,
        payload: Value,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        let cleanup = bool_field(&payload, "cleanupWorktree").unwrap_or(false);
        let mut result = self
            .archive_task_only_with_stop_timeout(payload, stop_timeout)
            .await?;
        if cleanup && result["accepted"] == true {
            // Resolve managed paths from the archived task, never from client-supplied paths.
            // Shared worktrees remain until all linked tasks have been archived.
            let task_id = result["taskId"].as_str().ok_or_else(|| {
                AppIpcError::new(
                    "archive_task_id_missing",
                    "Archived task identity is missing",
                )
            })?;
            let workspace_path = result["workspacePath"].as_str().ok_or_else(|| {
                AppIpcError::new(
                    "archive_task_path_missing",
                    "Archived task workspace is missing",
                )
            })?;
            if let Err(error) = Box::pin(self.cleanup_worktrees_for_tasks(
                HashSet::from([task_id.to_owned()]),
                Some(workspace_path),
            ))
            .await
            {
                result["cleanupError"] = json!(error.message);
            }
        }
        Ok(result)
    }

    async fn archive_task_only_with_stop_timeout(
        &self,
        payload: Value,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        log_executor_event(
            "runtime task archive requested",
            &[
                (
                    "payload_task_id",
                    runtime_task_id(&payload).unwrap_or_else(|| "none".to_owned()),
                ),
                (
                    "payload_workspace_path",
                    workspace_path(&payload).unwrap_or_else(|| "none".to_owned()),
                ),
                (
                    "payload_address_task_id",
                    payload
                        .get("address")
                        .and_then(runtime_task_id)
                        .unwrap_or_else(|| "none".to_owned()),
                ),
            ],
        );
        let mut link = self.archive_link_from_payload(&payload).await?;
        if let Some(expected) = payload.get("confirmedArchive") {
            self.check_project_archive(&link, expected)?;
        }
        // Cancel any in-flight project/worktree preparation before waiting for it to settle so
        // archival interrupts long-running setup commands instead of timing out.
        let stopped_preparation = self
            .stop_preparing_turn_before_send_gate(&link.local_task_id, None, None)
            .await?;
        if !self
            .wait_for_worktree_preparation_to_finish(&link.local_task_id)
            .await
        {
            return Ok(json!({
                "success": false,
                "accepted": false,
                "taskId": link.local_task_id,
                "workspacePath": link.workspace_path,
                "runtime": link.runtime,
                "error": "runtime task worktree preparation did not stop within timeout",
                "code": "worktree_runtime_stop_timeout",
            }));
        }
        // Keep the send gate held from stop through archival so queued sequence wakeups
        // or concurrent sends cannot start a new turn before status becomes "archived".
        let send_gate = self.task_send_gate(&link.local_task_id);
        let _send_guard = if stopped_preparation {
            match tokio::time::timeout(stop_timeout, send_gate.lock()).await {
                Ok(guard) => guard,
                Err(_) => return Ok(archive_stop_timeout_response(&link)),
            }
        } else {
            send_gate.lock().await
        };
        if let Some(expected) = payload.get("confirmedArchive") {
            self.check_project_archive(&link, expected)?;
        }
        let _archive_fence = self.begin_archive_fence(&link.local_task_id);
        let stop_deadline = tokio::time::Instant::now() + stop_timeout;
        let stop_result = self
            .cancel_task_under_send_gate(
                &link.local_task_id,
                Some(&link),
                None,
                stop_timeout,
                true,
                None,
            )
            .await?;
        if stop_result["accepted"] != true {
            return Ok(stop_result);
        }
        // Local cancellation can precede Codex's turn/completed notification.
        // Keep the archive fence up while using the remaining stop budget.
        if stop_result["cleanupPending"] == true
            || !self
                .wait_for_native_settlement(&send_gate, stop_deadline)
                .await
        {
            return Ok(archive_stop_timeout_response(&link));
        }
        // Revoke any unlaunched scheduler reservation handed out right before the archive
        // fence so an already-dequeued turn cannot start even after a later unarchive.
        {
            let _operation = self.turn_queue_operation.lock().await;
            let _lifecycle_guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            if self.is_busy_local_task(&link.local_task_id) {
                return Ok(archive_stop_timeout_response(&link));
            }
            self.turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .release_session_and_bound(&link.local_task_id);
        }
        link = self.archive_link_from_payload(&payload).await?;
        if let Some(expected) = payload.get("confirmedArchive") {
            self.check_project_archive(&link, expected)?;
        }
        let archive_thread_id = is_codex_runtime(&link.runtime)
            .then(|| runtime_session_id_from_link(&link))
            .flatten();
        log_runtime_archive_link("runtime task archive resolved link", &link, false);
        if let Some(thread_id) = archive_thread_id.as_deref() {
            if let Err(error) = self
                .call_codex_thread_method("thread/archive", json!({"threadId": thread_id}))
                .await
            {
                log_executor_event(
                    "runtime task archive codex failed",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        ("thread_id", thread_id.to_owned()),
                        ("error", error.clone()),
                    ],
                );
                if codex_error_is_missing_rollout(&error, thread_id) {
                    return Ok(self
                        .cleanup_missing_rollout_task(&link, thread_id, error)
                        .await);
                }
                return Ok(task_action_failure(&link, error));
            }
            log_executor_event(
                "runtime task archive codex accepted",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("thread_id", thread_id.to_owned()),
                ],
            );
            self.codex_app_server.unsubscribe_thread(thread_id).await;
            self.remove_thread_event_route(thread_id);
        } else {
            log_executor_event(
                "runtime task archive skipped codex",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("reason", "missing_thread_id".to_owned()),
                ],
            );
        }

        link.status = "archived".to_owned();
        link.running = false;
        link.continuable = false;
        // End the check in the archive write itself. A later cleanup write would
        // invalidate the revision on a queued permanent deletion.
        if let Some(supervisor) = link.supervisor.as_mut() {
            supervisor.finish_check();
        }
        link.updated_at = now_ms();
        let stored = {
            let _lifecycle_guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            let stored = match self.store.try_upsert_task(link.clone()) {
                Ok(stored) => stored,
                Err(error) => return Ok(task_action_failure(&link, error.to_string())),
            };
            self.project_runtime_link_status(&stored);
            stored
        };
        let link = stored;
        self.cancel_in_flight_supervisor(&link.local_task_id);
        self.discard_provider_sessions(&link);
        log_runtime_archive_link("runtime task archive stored link", &link, true);
        emit_runtime_work_changed(&self.event_tx, &self.device_id, &link.local_task_id);
        // Use the same worktree root as the archive list without reading other tasks.
        let (key, name) = crate::runtime_work::response::archived_conversation_project(
            &link,
            self.worktrees.archive_root_resolver(),
        );
        let mut receipt = task_action_success(&link);
        receipt["projectKey"] = json!(key);
        receipt["projectName"] = json!(name);
        Ok(receipt)
    }

    pub(super) async fn cleanup_missing_rollout_task(
        &self,
        link: &RuntimeTaskLink,
        thread_id: &str,
        archive_error: String,
    ) -> Value {
        // A missing native rollout does not make the other segments disposable.
        if link.active_segment_id.is_some() || link.handoff_count > 0 {
            return task_action_failure(link, archive_error);
        }
        match self.store.active_handoff_segment(&link.local_task_id) {
            Ok(None) => {}
            Ok(Some(_)) => return task_action_failure(link, archive_error),
            Err(error) => return task_action_failure(link, error.to_string()),
        }
        let started_at = Instant::now();
        let delete_result = self
            .call_codex_thread_method_without_list_invalidation(
                "thread/delete",
                json!({"threadId": thread_id}),
            )
            .await;
        match &delete_result {
            Ok(_) => log_executor_event(
                "runtime task archive missing rollout deleted codex thread",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("thread_id", thread_id.to_owned()),
                    ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
                ],
            ),
            Err(error) => log_executor_event(
                "runtime task archive missing rollout codex delete failed",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("thread_id", thread_id.to_owned()),
                    ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
                    ("error", error.clone()),
                ],
            ),
        }

        if let Err(error) = delete_result {
            if !codex_thread_is_already_deleted(&error, thread_id) {
                return task_action_failure(link, error);
            }
        }
        if let Err(error) = self
            .delete_archived_message_sequence(&link.local_task_id)
            .await
        {
            return task_action_failure(link, error.message);
        }
        if let Err(error) = self.mark_archived_link_deleted(link) {
            return task_action_failure(link, error.to_string());
        }
        if self.store.delete_task(&link.local_task_id).is_some() {
            self.forget_deleted_supervisor(&link.local_task_id);
            self.remove_merge_receipts(&link.local_task_id).await;
        }
        self.history_maintenance_wakeup.notify_one();
        let mut response = task_action_success(link);
        response["cleaned"] = json!(true);
        response["cleanupReason"] = json!("missing_rollout");
        response["archiveError"] = json!(archive_error);
        response
    }

    pub(super) async fn archive_project_conversations(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let project_index = CodexGlobalProjectIndex::load();
        let workspace_path = runtime_project_workspace_path(&payload, &project_index)
            .ok_or_else(|| AppIpcError::new("bad_request", "runtimeProjectKey is required"))?;
        let links =
            self.visible_links_for_projects(self.collect_links(false).await, &project_index);
        let project_links = links
            .into_iter()
            .filter(|link| {
                let group_path = link
                    .group_workspace_path
                    .clone()
                    .unwrap_or_else(|| workspace_group_path(&link.workspace_path));
                group_path == workspace_path
            })
            .collect::<Vec<_>>();
        self.archive_links_bulk(project_links).await
    }

    pub(super) async fn archive_all_conversations(&self) -> Result<Value, AppIpcError> {
        let project_index = CodexGlobalProjectIndex::load();
        let links =
            self.visible_links_for_projects(self.collect_links(false).await, &project_index);
        self.archive_links_bulk(links).await
    }

    pub(super) async fn archive_links_bulk(
        &self,
        links: Vec<RuntimeTaskLink>,
    ) -> Result<Value, AppIpcError> {
        let requested_count = links.len();
        let mut accepted_count = 0_usize;
        let mut results = Vec::new();
        let archive_results = stream::iter(links)
            .map(|link| {
                let handler = self.clone();
                async move {
                    handler
                        .archive_task(json!({
                            "taskId": link.local_task_id,
                            "workspacePath": link.workspace_path,
                            "runtimeHandle": link.runtime_handle,
                        }))
                        .await
                }
            })
            .buffered(8)
            .collect::<Vec<_>>()
            .await;
        for result in archive_results {
            let result = result?;
            if result["accepted"].as_bool() == Some(true) {
                accepted_count += 1;
            }
            results.push(result);
        }

        Ok(json!({
            "success": accepted_count == requested_count,
            "accepted": accepted_count == requested_count,
            "requestedCount": requested_count,
            "acceptedCount": accepted_count,
            "results": results,
        }))
    }

    pub(super) async fn unarchive_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.archived_task_identity(&payload).await?;
        // Serialize native restore with the deletion receipt for this conversation.
        // The background worker runs after the gate is released, so the persisted
        // tombstone must also be checked before restoring files and at commit.
        let gate = self.task_send_gate(&link.local_task_id);
        let _guard = gate.lock().await;
        let mut link = match self.store.unarchive_source(&link) {
            Ok(Some(current)) => current,
            Ok(None) => link,
            Err(error) => return Ok(task_action_failure(&link, error.to_string())),
        };
        let associated_worktree_paths = link.associated_worktree_paths();
        let _worktree_guards = self
            .lock_worktree_lifecycle_paths(&associated_worktree_paths)
            .await;
        let worktrees = self.worktrees.clone();
        let worktree_paths: Vec<PathBuf> = associated_worktree_paths
            .into_iter()
            .map(PathBuf::from)
            .collect();
        if let Err(error) = run_worktree_restore_blocking(move || {
            let mut restored_any = false;
            for path in worktree_paths {
                restored_any |= worktrees.restore_if_known(&path)?;
            }
            Ok(restored_any)
        })
        .await
        {
            return Ok(task_action_failure(&link, error));
        }
        if let Some(thread_id) = link
            .thread_id
            .as_deref()
            .filter(|_| is_codex_runtime(&link.runtime))
        {
            if let Err(error) = self
                .call_codex_thread_method("thread/unarchive", json!({"threadId": thread_id}))
                .await
            {
                return Ok(task_action_failure(&link, error));
            }
        }

        link.status = "active".to_owned();
        link.running = false;
        link.continuable = true;
        link.updated_at = now_ms();
        let link = self
            .store
            .commit_unarchive(link)
            .map_err(|error| AppIpcError::new("unarchive_failed", error.to_string()))?;
        self.project_runtime_link_status(&link);
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.work.changed",
            &link.local_task_id,
            &runtime_event_request_from_link(&link),
            json!({"taskId":link.local_task_id,"archived":false}),
        );
        Ok(task_action_success(&link))
    }

    pub(super) async fn rename_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let title = string_field(&payload, "title")
            .or_else(|| string_field(&payload, "name"))
            .ok_or_else(|| AppIpcError::new("bad_request", "title is required"))?;
        let mut link = self.task_link_from_payload(&payload, false).await?;
        link = self
            .store
            .materialize_discovered_task(link)
            .map_err(|error| AppIpcError::new("task_state_update_failed", error.to_string()))?
            .ok_or_else(|| {
                AppIpcError::new("task_not_found", "Task was deleted before its rename")
            })?;
        if let Some(thread_id) = link.thread_id.as_deref() {
            if let Err(error) = self
                .call_codex_thread_method(
                    "thread/name/set",
                    json!({"threadId": thread_id, "name": title}),
                )
                .await
            {
                return Ok(task_action_failure(&link, error));
            }
        }

        link = self.commit_runtime_task_title(link, title, None)?;

        let mut response = task_action_success(&link);
        response["codexRename"] = json!({"stateUpdated": true});
        Ok(response)
    }

    pub(super) async fn get_task_goal(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        super::tasks::require_current_handoff_session(&link, &payload)?;
        if is_claude_runtime(&link.runtime) || acp_turns::is_antigravity_acp_task(&link) {
            let mut response = task_action_success(&link);
            response["goal"] = self.get_claude_goal(&link).unwrap_or(Value::Null);
            return Ok(response);
        }
        if link.runtime == "acp" {
            let mut response = task_action_success(&link);
            response["goal"] = Value::Null;
            return Ok(response);
        }
        let Some(thread_id) = codex_thread_id_from_link(&link) else {
            return Ok(task_goal_missing_session(&link));
        };

        let projection = self.begin_goal_status_read(&link.local_task_id);
        match self
            .call_codex_thread_method("thread/goal/get", json!({"threadId": thread_id}))
            .await
        {
            Ok(result) => {
                let goal = result
                    .get("goal")
                    .cloned()
                    .map(normalize_runtime_goal_timestamps)
                    .unwrap_or(Value::Null);
                if !projection.apply_if_current(self, &link, &goal)? {
                    log_executor_event(
                        "runtime work Goal snapshot projection skipped",
                        &[("local_task_id", link.local_task_id.clone())],
                    );
                }
                let mut response = task_action_success(&link);
                response["goal"] = goal;
                Ok(response)
            }
            Err(error) => Ok(task_action_failure(&link, error)),
        }
    }

    pub(super) async fn set_task_goal(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.set_task_goal_checked(payload, None).await
    }

    pub(super) async fn set_task_goal_checked(
        &self,
        payload: Value,
        control: Option<super::control::GoalControl<'_>>,
    ) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        let gate = self.task_send_gate(&format!("goal-status:{}", link.local_task_id));
        let _guard = gate.lock().await;
        let sequence_gate = self.task_send_gate(&link.local_task_id);
        let _sequence_guard = sequence_gate.lock().await;
        let current = self
            .store
            .get_task(&link.local_task_id)
            .ok_or_else(|| AppIpcError::new("not_found", "Conversation no longer exists"))?;
        if let Some(check) = &control {
            check.verify(self, &link.local_task_id, Some(&current))?;
        }
        if !link.same_goal_session(&current) {
            return Err(super::tasks::stale_handoff_session());
        }
        let link = current;
        super::tasks::require_current_handoff_session(&link, &payload)?;
        let mutation = self.begin_goal_status_mutation(&link.local_task_id);
        if let Some(expected) = payload.get("eventGoalExpected") {
            let current = self
                .get_task_goal(json!({"taskId":link.local_task_id}))
                .await?;
            if current["accepted"] != true
                || current["goal"]["status"] != expected["status"]
                || super::control::connection_events::goal_identity(&current["goal"])
                    != super::control::connection_events::goal_identity(expected)
            {
                return Err(AppIpcError::new(
                    "goal_changed",
                    "The user changed the waiting Goal",
                ));
            }
        }
        if is_claude_runtime(&link.runtime) || acp_turns::is_antigravity_acp_task(&link) {
            let goal = self.set_claude_goal(&link, &payload)?;
            self.sync_runtime_task_goal_status(
                &link.local_task_id,
                string_field(&goal, "status"),
                Some(&goal),
            );
            let mut response = task_action_success(&link);
            response["goal"] = goal;
            return Ok(response);
        }
        if link.runtime == "acp" {
            return Err(AppIpcError::new(
                "goal_unsupported",
                "Goals are not supported for this ACP execution tool",
            ));
        }
        let Some(thread_id) = codex_thread_id_from_link(&link) else {
            return Ok(task_goal_missing_session(&link));
        };

        let mut params = Map::new();
        params.insert("threadId".to_owned(), Value::String(thread_id.clone()));
        if let Some(objective) = payload.get("objective").cloned() {
            params.insert("objective".to_owned(), objective);
        }
        if let Some(status) = payload.get("status").cloned() {
            params.insert("status".to_owned(), status);
        }
        if let Some(token_budget) = payload
            .get("tokenBudget")
            .or_else(|| payload.get("token_budget"))
            .cloned()
        {
            params.insert("tokenBudget".to_owned(), token_budget);
        }

        // Keep the resumed route live until the native Goal mutation completes.
        let result = self
            .codex_app_server
            .run_thread_action(&thread_id, async {
                let prepared = match self
                    .prepare_goal_model_route(&link, &thread_id, &payload)
                    .await
                {
                    Ok(prepared) => prepared,
                    Err(error) => return Ok(Err(error.message)),
                };
                if let Some(check) = &control {
                    if let Err(error) = check.verify(self, &link.local_task_id, None) {
                        self.rollback_goal_model_route(
                            &thread_id,
                            &link.local_task_id,
                            prepared,
                            Some(&mutation),
                        );
                        return Err(error);
                    }
                }
                if let Err(error) =
                    self.invalidate_portable_codex_provenance(&link.local_task_id, None)
                {
                    self.rollback_goal_model_route(
                        &thread_id,
                        &link.local_task_id,
                        prepared,
                        Some(&mutation),
                    );
                    return Ok(Err(error.message));
                }
                drop(prepared);
                Ok::<_, AppIpcError>(
                    self.call_codex_thread_method("thread/goal/set", Value::Object(params))
                        .await,
                )
            })
            .await?;
        match result {
            Ok(result) => {
                log_executor_event(
                    "runtime Goal mutation result",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        (
                            "thread_id",
                            result["goal"]["threadId"]
                                .as_str()
                                .unwrap_or("none")
                                .to_owned(),
                        ),
                        (
                            "goal_status",
                            result["goal"]["status"]
                                .as_str()
                                .unwrap_or("none")
                                .to_owned(),
                        ),
                    ],
                );
                let goal = result
                    .get("goal")
                    .cloned()
                    .map(normalize_runtime_goal_timestamps)
                    .unwrap_or(Value::Null);
                let status = string_field(&goal, "status");
                if status.as_deref() == Some("active") {
                    self.activate_confirmed_runtime_task_goal(&link.local_task_id, &goal);
                    // A successful activation must survive shutdown even when
                    // no local send still owns the native continuation.
                    self.persist_goal(&link.local_task_id).await?;
                    // Route preparation loaded the session before activation; native Goal owns continuation.
                } else {
                    self.sync_runtime_task_goal_status(&link.local_task_id, status, Some(&goal));
                }
                let mut response = task_action_success(&link);
                response["goal"] = goal;
                response["resumed"] = Value::Bool(false);
                Ok(response)
            }
            // A timed-out mutation can still activate the native Goal. Only an
            // authoritative inactive Goal snapshot may release its route lease.
            Err(error) => Ok(task_action_failure(&link, error)),
        }
    }

    pub(super) async fn clear_task_goal(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.clear_task_goal_with_sequence_gate(payload, false)
            .await
    }

    pub(super) async fn clear_completed_sequence_goal(
        &self,
        task: &str,
    ) -> Result<Value, AppIpcError> {
        self.clear_task_goal_with_sequence_gate(json!({"taskId":task}), true)
            .await
    }

    async fn clear_task_goal_with_sequence_gate(
        &self,
        payload: Value,
        completed_sequence_goal: bool,
    ) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        // The sequence driver already holds both gates in this order.
        let goal_gate = (!completed_sequence_goal)
            .then(|| self.task_send_gate(&format!("goal-status:{}", link.local_task_id)));
        let _goal_guard = match goal_gate.as_ref() {
            Some(gate) => Some(gate.lock().await),
            None => None,
        };
        let sequence_gate =
            (!completed_sequence_goal).then(|| self.task_send_gate(&link.local_task_id));
        let _sequence_guard = match sequence_gate.as_ref() {
            Some(gate) => Some(gate.lock().await),
            None => None,
        };
        super::tasks::require_current_handoff_session(&link, &payload)?;
        self.check_goal_session(&link)?;
        let _mutation = self.begin_goal_status_mutation(&link.local_task_id);
        if is_claude_runtime(&link.runtime) || acp_turns::is_antigravity_acp_task(&link) {
            let cleared = self.clear_claude_goal(&link);
            if cleared {
                self.pause_message_sequence_for_cleared_goal(&link.local_task_id)
                    .await?;
            }
            self.sync_runtime_task_goal_status(&link.local_task_id, None, None);
            let mut response = task_action_success(&link);
            response["cleared"] = Value::Bool(cleared);
            return Ok(response);
        }
        if link.runtime == "acp" {
            let mut response = task_action_success(&link);
            response["cleared"] = Value::Bool(false);
            return Ok(response);
        }
        let Some(thread_id) = codex_thread_id_from_link(&link) else {
            return Ok(task_goal_missing_session(&link));
        };

        if completed_sequence_goal {
            let current = self
                .call_codex_thread_method("thread/goal/get", json!({"threadId": thread_id}))
                .await
                .map_err(|error| AppIpcError::new("goal_read_failed", error))?;
            if !current["goal"].is_null() && current["goal"]["status"] != "complete" {
                return Err(AppIpcError::new(
                    "goal_changed",
                    "The previous Goal is still active",
                ));
            }
        }

        match self
            .call_codex_thread_method("thread/goal/clear", json!({"threadId": thread_id}))
            .await
        {
            Ok(result) => {
                if result["cleared"] == true && !completed_sequence_goal {
                    self.pause_message_sequence_for_cleared_goal(&link.local_task_id)
                        .await?;
                }
                self.sync_runtime_task_goal_status(&link.local_task_id, None, None);
                let mut response = task_action_success(&link);
                response["cleared"] = result.get("cleared").cloned().unwrap_or(Value::Bool(false));
                Ok(response)
            }
            Err(error) => Ok(task_action_failure(&link, error)),
        }
    }

    pub(super) fn deleted_archive_failure(link: &RuntimeTaskLink) -> Value {
        task_action_failure(
            link,
            "The archived conversation changed or was deleted".into(),
        )
    }

    pub(super) async fn delete_archived_link(&self, link: RuntimeTaskLink) -> Value {
        let gate = self.task_send_gate(&link.local_task_id);
        let guard = gate.lock().await;
        let current = self.store.read_task(
            &link.local_task_id,
            RuntimeTaskLink::shell_execution_snapshot,
        );
        // A concurrent delete may have committed while we waited. Avoid
        // re-inserting a retired row or preparing another collection write.
        if link.status == "archived"
            && (self.store.has_loaded_tombstone(&link.local_task_id)
                || link
                    .thread_id
                    .as_deref()
                    .is_some_and(|id| self.store.has_loaded_tombstone(id)))
        {
            return Self::deleted_archive_failure(&link);
        }
        let link = if let Some(current) = current {
            if current.thread_id != link.thread_id
                || current.status != link.status
                || (link.snapshot_revision.is_some()
                    && current.snapshot_revision != link.snapshot_revision)
            {
                return task_action_failure(
                    &link,
                    "The local task changed before deletion".to_owned(),
                );
            }
            // Queue the authoritative provider bindings without copying the
            // transcript. The cleanup worker needs the attachment references.
            current
        } else {
            match self.store.try_upsert_task(link.clone()) {
                Ok(stored) => stored,
                Err(error) => return task_action_failure(&link, error.to_string()),
            }
        };
        let mut key = link.archived_delete_key();
        // Rotating a Stand-in identity can advance the archived task's revision.
        // Queue the exact revision committed with the deletion marker.
        (key.snapshot_revision, key.pending_archive_deletion_at) =
            match self.mark_archived_link_deleted(&link) {
                Ok(version) => version,
                Err(error) => return task_action_failure(&link, error.to_string()),
            };
        drop(guard);
        let background = match self.archived_delete_tx.send(key) {
            Ok(()) => true,
            Err(error) => {
                log_executor_event(
                    "runtime archived conversation background enqueue failed",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        ("error", error.to_string()),
                    ],
                );
                if self.delete_archived_link_background(&error.0, false).await
                    == ArchivedDeleteOutcome::Failed
                {
                    return task_action_failure(
                        &link,
                        "Archived conversation cleanup failed".into(),
                    );
                }
                false
            }
        };

        let mut response = task_action_success(&link);
        response["deleted"] = json!(true);
        response["cleanup"] = json!({
            "background": background,
            "taskId": link.local_task_id,
            "workspacePath": link.workspace_path,
        });
        response
    }

    pub(super) fn spawn_archived_delete_worker(
        &self,
        mut rx: mpsc::UnboundedReceiver<ArchivedDeleteKey>,
    ) {
        let handler = self.clone();
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        // Snapshot before accepting new requests so queued work is not replayed twice.
        let interrupted = self
            .store
            .list_task_summaries(true)
            .into_iter()
            .filter(|link| link.status == "archived" && self.archived_link_is_deleted(link))
            .map(|link| link.archived_delete_key())
            .collect::<Vec<_>>();
        handle.spawn(async move {
            // A parent thread can be queued before the fork that references it.
            // Defer only that conflict until incoming cleanup work has drained,
            // then retry the parent so a bulk delete can finish.
            let mut deferred = VecDeque::new();
            for key in interrupted {
                if let ArchivedDeleteOutcome::Deferred(key) =
                    handler.delete_archived_link_background(&key, true).await
                {
                    deferred.push_back((key, 1_usize));
                }
            }
            loop {
                let next = tokio::select! {
                    biased;
                    message = rx.recv() => match message {
                        Some(key) => Some((key, 0_usize)),
                        None => break,
                    },
                    _ = sleep(ARCHIVED_BACKGROUND_FORK_RETRY_DELAY), if !deferred.is_empty() => {
                        deferred.pop_front()
                    }
                };
                let Some((key, attempt)) = next else {
                    continue;
                };
                let allow_retry = attempt < ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT;
                match handler
                    .delete_archived_link_background(&key, allow_retry)
                    .await
                {
                    ArchivedDeleteOutcome::Deferred(key) => {
                        deferred.push_back((key, attempt + 1));
                    }
                    ArchivedDeleteOutcome::Completed => {
                        // A deletion can release parents that were originally
                        // queued first. Reset their retry budgets so dependency
                        // chains of any depth converge instead of exhausting a
                        // fixed number of attempts while children are removed.
                        reset_deferred_fork_retry_attempts(&mut deferred);
                    }
                    ArchivedDeleteOutcome::Failed => {}
                }
                sleep(ARCHIVED_BACKGROUND_DELETE_INTERVAL).await;
            }
            while let Some((key, _)) = deferred.pop_front() {
                handler.delete_archived_link_background(&key, false).await;
            }
        });
    }

    pub(super) async fn delete_archived_link_background(
        &self,
        key: &ArchivedDeleteKey,
        allow_fork_reference_retry: bool,
    ) -> ArchivedDeleteOutcome {
        let Some(mut link) = self.local_task_link(&key.local_task_id) else {
            return ArchivedDeleteOutcome::Completed;
        };
        if !key.matches(&link) {
            return ArchivedDeleteOutcome::Completed;
        }
        let mut errors = Vec::new();

        let unshared_worktree_paths: Vec<String> = link
            .associated_worktree_paths()
            .into_iter()
            .filter(|path| {
                !self
                    .store
                    .workspace_has_other_worktree_task(path, &link.local_task_id)
            })
            .collect();
        let cleanup_link = link.clone();
        let cleanup_paths = unshared_worktree_paths.clone();
        let worktrees = self.worktrees.clone();
        let cleanup = tokio::task::spawn_blocking(move || {
            cleanup_task_files_response_for_worktrees(
                &worktrees,
                &cleanup_link,
                true,
                false,
                &cleanup_paths,
            )
        })
        .await
        .unwrap_or_else(|error| {
            json!({
                "taskId": link.local_task_id,
                "workspacePath": link.workspace_path,
                "targetCount": 0,
                "cleanableCount": 0,
                "skippedCount": 0,
                "errorCount": 1,
                "bytes": 0,
                "items": [],
                "error": error.to_string(),
            })
        });
        log_executor_event(
            "runtime archived conversation background cleanup finished",
            &[
                ("local_task_id", link.local_task_id.clone()),
                (
                    "error_count",
                    cleanup
                        .get("errorCount")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        .to_string(),
                ),
            ],
        );
        if let Some(error) = cleanup.get("error").and_then(Value::as_str) {
            errors.push(error.to_owned());
        }
        if let Some(items) = cleanup.get("items").and_then(Value::as_array) {
            errors.extend(items.iter().filter_map(|item| {
                item.get("error").and_then(Value::as_str).map(|error| {
                    format!(
                        "{}: {error}",
                        item["path"].as_str().unwrap_or(&link.workspace_path)
                    )
                })
            }));
        }
        if errors.is_empty() && super::super::conversation_sessions::is_identity_conversation(&link)
        {
            match super::super::conversation_sessions::stored_sessions(&link) {
                Ok(segments) => {
                    for segment in segments {
                        let candidate =
                            super::super::store::segment_retention::RetentionCandidate {
                                task_id: link.local_task_id.clone(),
                                thread_id: segment.thread_id,
                                closed_at: segment.closed_at,
                                retired: segment.retired_at.is_some(),
                            };
                        if let Err(error) = self
                            .delete_conversation_segment(&candidate, Some(&mut link))
                            .await
                        {
                            if allow_fork_reference_retry
                                && codex_thread_has_fork_history_reference(&error)
                            {
                                return ArchivedDeleteOutcome::Deferred(link.archived_delete_key());
                            }
                            errors.push(error);
                            break;
                        }
                    }
                }
                Err(error) => errors.push(error.to_string()),
            }
        }
        let frozen = if errors.is_empty() {
            match self.store.archived_codex_history(&link) {
                Ok(threads) => threads,
                Err(error) => {
                    errors.push(error.to_string());
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        let active = link
            .thread_id
            .as_deref()
            .filter(|_| is_codex_runtime(&link.runtime));
        // A deferred fork may follow many successful deletions. Resume at the
        // exact blocked ID after rechecking the task revision and thread owners.
        let mut resume = key.resume_thread.as_deref();
        for thread_id in frozen.iter().map(String::as_str).chain(active) {
            if !errors.is_empty() {
                break;
            }
            if let Some(blocked) = resume {
                if blocked != thread_id {
                    continue;
                }
                resume = None;
            }
            let started_at = Instant::now();
            match self
                .call_codex_thread_method_without_list_invalidation(
                    "thread/delete",
                    json!({"threadId": thread_id}),
                )
                .await
            {
                Ok(_) => {
                    let elapsed = started_at.elapsed();
                    if elapsed >= ARCHIVED_BACKGROUND_THREAD_DELETE_SLOW_THRESHOLD {
                        log_executor_event(
                            "runtime archived conversation background thread delete slow",
                            &[
                                ("local_task_id", link.local_task_id.clone()),
                                ("thread_id", thread_id.to_owned()),
                                ("elapsed_ms", elapsed.as_millis().to_string()),
                            ],
                        );
                    }
                }
                Err(error) if codex_thread_is_already_deleted(&error, thread_id) => {}
                Err(error)
                    if allow_fork_reference_retry
                        && codex_thread_has_fork_history_reference(&error) =>
                {
                    log_executor_event(
                        "runtime archived conversation thread delete deferred",
                        &[
                            ("local_task_id", link.local_task_id.clone()),
                            ("thread_id", thread_id.to_owned()),
                            ("error", error),
                        ],
                    );
                    let mut pending = link.archived_delete_key();
                    pending.resume_thread = Some(thread_id.to_owned());
                    return ArchivedDeleteOutcome::Deferred(pending);
                }
                Err(error) => {
                    errors.push(error.clone());
                    log_executor_event(
                        "runtime archived conversation background thread delete failed",
                        &[
                            ("local_task_id", link.local_task_id.clone()),
                            ("thread_id", thread_id.to_owned()),
                            ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
                            ("error", error),
                        ],
                    );
                }
            }
        }

        if errors.is_empty() && resume.is_some() {
            errors.push("Archived conversation changed during cleanup".to_owned());
        }
        if errors.is_empty() && !unshared_worktree_paths.is_empty() {
            let worktrees = self.worktrees.clone();
            let forget_paths: Vec<PathBuf> = unshared_worktree_paths
                .into_iter()
                .map(PathBuf::from)
                .collect();
            let forgotten = tokio::task::spawn_blocking(move || {
                let mut forget_errors = Vec::new();
                for path in forget_paths {
                    if let Err(error) = worktrees.forget_if_known(&path) {
                        forget_errors.push(format!("{}: {error}", path.display()));
                    }
                }
                if forget_errors.is_empty() {
                    Ok(())
                } else {
                    Err(forget_errors.join("; "))
                }
            })
            .await;
            if let Err(error) = forgotten
                .map_err(|error| error.to_string())
                .and_then(|result| result.map_err(|error| error.to_string()))
            {
                errors.push(error.clone());
                log_executor_event(
                    "runtime archived conversation worktree snapshot cleanup failed",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        ("error", error),
                    ],
                );
            }
        }
        if errors.is_empty() {
            if let Err(error) = self
                .delete_archived_message_sequence(&link.local_task_id)
                .await
            {
                errors.push(error.message);
            }
        }
        if errors.is_empty() {
            use super::providers::antigravity::{catalog, ANTIGRAVITY_ID};
            match self
                .store
                .used_acp_provider(&link, ANTIGRAVITY_ID, catalog::MANAGED_REVISION)
            {
                Ok(true) => {
                    if let Err(error) = catalog::delete_profile(&link.local_task_id).await {
                        errors.push(format!(
                            "Could not clean up the Antigravity conversation profile: {error}"
                        ));
                    }
                }
                Ok(false) => {}
                Err(error) => errors.push(error.to_string()),
            }
        }
        if errors.is_empty() {
            match self.store.finish_archived_task_deletion(&link, &frozen) {
                Ok(true) => {
                    self.forget_deleted_supervisor(&link.local_task_id);
                    self.remove_merge_receipts(&link.local_task_id).await;
                    self.history_maintenance_wakeup.notify_one();
                }
                Ok(false) => errors
                    .push("Could not remove the archived conversation after cleanup".to_owned()),
                Err(error) => errors.push(error.to_string()),
            }
        }
        if !errors.is_empty() {
            log_executor_event(
                "runtime archived conversation background cleanup failed",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("error", errors.join("; ")),
                ],
            );
            // Preserve the archived task and worktree metadata so cleanup can be retried.
            if let Err(error) = self.store.unmark_deleted_archived_link(&link) {
                log_executor_event(
                    "runtime archived conversation deletion rollback failed",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        ("error", error.to_string()),
                    ],
                );
            }
        }
        if let Some(event_tx) = &self.event_tx {
            let _ = event_tx.send(json!({
                "type": "event",
                "event": "runtime.work.changed",
                "payload": {
                    "event_type": "runtime.work.changed",
                    "taskId": link.local_task_id,
                    "deviceId": self.device_id,
                    "runtime": link.runtime,
                    "eventSeq": next_runtime_event_sequence(),
                    "data": {
                        "archiveCleanup": {
                            "workspacePath": link.workspace_path,
                            "errors": errors,
                        },
                    },
                },
            }));
        }
        if errors.is_empty() {
            ArchivedDeleteOutcome::Completed
        } else {
            ArchivedDeleteOutcome::Failed
        }
    }

    pub(super) async fn delete_archived_tasks_bulk(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let links = self.archived_cleanup_links(&payload).await?;
        let results = stream::iter(links)
            .map(|link| {
                let handler = self.clone();
                async move { handler.delete_archived_link(link).await }
            })
            .buffer_unordered(8)
            .collect::<Vec<_>>()
            .await;
        let deleted_count = results
            .iter()
            .filter(|result| result["deleted"] == true)
            .count();

        Ok(json!({
            "success": true,
            "accepted": true,
            "requestedCount": results.len(),
            "acceptedCount": deleted_count,
            "deletedCount": deleted_count,
            "results": results,
        }))
    }

    pub(super) async fn preview_archived_conversation_cleanup(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let links = self.archived_cleanup_links(&payload).await?;
        let cleaning_task_ids: HashSet<String> = links
            .iter()
            .map(|link| link.local_task_id.clone())
            .collect();
        let previews = stream::iter(links)
            .map(|link| {
                let worktrees = self.worktrees.clone();
                let unshared_paths: Vec<String> = self
                    .archived_cleanup_worktree_actions(&link, &cleaning_task_ids)
                    .into_iter()
                    .map(|action| action.path)
                    .collect();
                async move {
                    let fallback = link.clone();
                    tokio::task::spawn_blocking(move || {
                        cleanup_task_files_preview_for_worktrees(&worktrees, &link, &unshared_paths)
                    })
                    .await
                    .unwrap_or_else(|error| cleanup_join_error_response(&fallback, error))
                }
            })
            .buffer_unordered(8)
            .collect::<Vec<_>>();
        let previews = previews.await;
        Ok(cleanup_summary_response(previews, false))
    }

    pub(super) async fn cleanup_archived_conversations(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let links = self.archived_cleanup_links(&payload).await?;
        let cleaning_task_ids = Arc::new(
            links
                .iter()
                .map(|link| link.local_task_id.clone())
                .collect::<HashSet<String>>(),
        );
        let results = stream::iter(links)
            .map(|link| {
                let handler = self.clone();
                let cleaning_task_ids = cleaning_task_ids.clone();
                async move {
                    let fallback = link.clone();
                    let associated = link.associated_worktree_paths();
                    let _worktree_guards = handler.lock_worktree_lifecycle_paths(&associated).await;
                    if handler
                        .store
                        .read_task(&link.local_task_id, |task| task.status != "archived")
                        == Some(true)
                    {
                        return json!({
                            "taskId": link.local_task_id,
                            "workspacePath": link.workspace_path,
                            "targetCount": 0,
                            "cleanableCount": 0,
                            "skippedCount": 0,
                            "errorCount": 0,
                            "bytes": 0,
                            "items": [],
                        });
                    }
                    let actions =
                        handler.archived_cleanup_worktree_actions(&link, &cleaning_task_ids);
                    let worktrees = handler.worktrees.clone();
                    tokio::task::spawn_blocking(move || {
                        cleanup_task_files_response_for_worktree_actions(
                            &worktrees, &link, true, false, &actions,
                        )
                    })
                    .await
                    .unwrap_or_else(|error| cleanup_join_error_response(&fallback, error))
                }
            })
            .buffer_unordered(8)
            .collect::<Vec<_>>();
        let results = results.await;
        Ok(cleanup_summary_response(results, true))
    }

    fn archived_cleanup_worktree_actions(
        &self,
        link: &RuntimeTaskLink,
        cleaning_task_ids: &HashSet<String>,
    ) -> Vec<WorktreeCleanupAction> {
        link.associated_worktree_paths()
            .into_iter()
            .filter_map(|path| {
                let other_refs = self.store.workspace_task_summaries(&path, |task| {
                    task.local_task_id != link.local_task_id && task.references_worktree_path(&path)
                });
                if other_refs.iter().any(|task| task.status != "archived") {
                    return None;
                }
                let preserve_snapshot = other_refs
                    .iter()
                    .any(|task| !cleaning_task_ids.contains(&task.local_task_id));
                Some(WorktreeCleanupAction {
                    path,
                    preserve_snapshot,
                })
            })
            .collect()
    }
}

pub(super) fn codex_thread_is_already_deleted(error: &str, thread_id: &str) -> bool {
    error.contains(&format!("thread not found: {thread_id}"))
        || (codex_error_is_missing_rollout(error, thread_id)
            && super::orphan_archives::index_is_absent(thread_id).unwrap_or(false))
}

fn codex_thread_has_fork_history_reference(error: &str) -> bool {
    error.contains("forked history still references it")
}

fn reset_deferred_fork_retry_attempts(deferred: &mut VecDeque<(ArchivedDeleteKey, usize)>) {
    for (_, attempt) in deferred {
        *attempt = 0;
    }
}

fn cleanup_join_error_response(link: &RuntimeTaskLink, error: tokio::task::JoinError) -> Value {
    json!({
        "taskId": link.local_task_id,
        "workspacePath": link.workspace_path,
        "targetCount": 0,
        "cleanableCount": 0,
        "skippedCount": 0,
        "errorCount": 1,
        "bytes": 0,
        "items": [],
        "error": error.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archived_codex_identity_cleanup_survives_retirement_and_fork_deferral() {
        use crate::runtime_work::{
            conversation_sessions::{bind_thread, SEGMENT_NATIVE_HOME},
            handler::tests::{install_native_history, isolated_runtime_work_handler_for_device},
        };

        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path();
            let _home = crate::test_env::ScalarEnv::set("HOME", dir.to_str().unwrap());
            let mut handler = isolated_runtime_work_handler_for_device(dir, "device");
            handler.store = RuntimeWorkStore::open_device(
                dir.join("index.json"),
                &dir.join("history.sqlite"),
                true,
            );
            let history = dir.join("history");
            install_native_history(&mut handler, &history, vec![], None);
            fs::write(history.join("thread_archive.json"), "{}").unwrap();
            fs::write(history.join("thread_delete.json"), "{}").unwrap();
            let id = "stand-in-chat-7-primary";
            let mut link = RuntimeTaskLink {
                local_task_id: id.into(),
                workspace_path: dir.join("workspace").display().to_string(),
                status: "done".into(),
                runtime: "codex".into(),
                thread_id: Some("first".into()),
                runtime_handle: json!({
                    "origin":{"type":"stand_in_identity","userId":7},
                    "executionRequest":{"user_id":7}
                }),
                ..Default::default()
            };
            for thread in ["second", "active"] {
                link.runtime_handle[SEGMENT_NATIVE_HOME] =
                    json!(crate::agents::wework_codex_home());
                assert!(bind_thread(&mut link, thread, now_ms(), None));
            }
            handler.store.try_upsert_task(link).unwrap();
            let address = json!({"taskId":id});
            let archived = handler.archive_task(address.clone()).await.unwrap();
            assert_eq!(archived["accepted"], true, "{archived}");
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            handler.archived_delete_tx = tx;

            // The failed native request has already retired the first segment.
            fs::write(
                history.join("thread_delete.error-once.json"),
                json!({"code":-32000,"message":"native deletion interrupted"}).to_string(),
            )
            .unwrap();
            let queued = handler.delete_archived_task(address.clone()).await.unwrap();
            assert_eq!(queued["accepted"], true, "{queued}");
            let key = rx.try_recv().unwrap();
            assert_eq!(
                handler.delete_archived_link_background(&key, true).await,
                ArchivedDeleteOutcome::Failed
            );
            let retained = handler.store.get_task(id).unwrap();
            assert!(retained.pending_archive_deletion_at.is_none());
            assert!(!handler.archived_link_is_deleted(&retained));

            // Acknowledge the first segment, then defer the second until its fork is gone.
            let measurement = handler
                .store
                .pending_closed_rollout_measurements(None, 1)
                .pop()
                .unwrap();
            fs::write(
                history.join("thread_delete.error-after-first.json"),
                json!({"code":-32000,"message":"forked history still references it"}).to_string(),
            )
            .unwrap();
            let queued = handler.delete_archived_task(address).await.unwrap();
            assert_eq!(queued["accepted"], true, "{queued}");
            let key = rx.try_recv().unwrap();
            // A late measurement and the periodic sweep must not steal the pending archive.
            handler
                .store
                .observe_closed_rollout(&measurement, 128)
                .unwrap();
            handler.maintain_conversation_segments(&mut None).await;
            let ArchivedDeleteOutcome::Deferred(key) =
                handler.delete_archived_link_background(&key, true).await
            else {
                panic!("Expected a deferred fork deletion");
            };
            let pending = handler.store.get_task(id).unwrap();
            assert!(handler.archived_link_is_deleted(&pending));
            assert_eq!(pending.snapshot_revision, key.snapshot_revision);
            handler.route_codex_notification(json!({
                "method":"turn/completed",
                "params":{"threadId":"active","turn":{"id":"late","status":"completed"}}
            }));
            assert!(!handler.thread_event_route_exists("active"));
            assert_eq!(
                handler.delete_archived_link_background(&key, false).await,
                ArchivedDeleteOutcome::Completed
            );
            assert!(handler.store.get_task(id).is_none());
            assert!(!handler.thread_event_route_exists("active"));
            handler
                .codex_app_server
                .request("test/stop", json!({}))
                .await
                .unwrap();
            let requests = fs::read_to_string(history.join("requests.jsonl")).unwrap();
            let deleted = requests
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|call| call["method"] == "thread/delete")
                .map(|call| call["params"]["threadId"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(deleted, ["first", "first", "second", "second", "active"]);
        });
    }

    #[test]
    fn archived_identity_rotation_commits_with_deletion_and_cleanup() {
        crate::test_env::run_with_executor_home(async {
            let dir = tempfile::tempdir().unwrap();
            let db = dir.path().join("tasks.sqlite");
            let open = || RuntimeWorkStore::open_device(dir.path().join("index.json"), &db, true);
            let mut handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
            handler.store = open();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            handler.archived_delete_tx = tx;
            let identity = "stand-in-chat-7-primary";
            let mut replacement = RuntimeTaskLink {
                local_task_id: identity.into(),
                workspace_path: dir.path().join("workspace").display().to_string(),
                status: "archived".into(),
                runtime: "claude_code".into(),
                runtime_handle: json!({
                    "origin":{"type":"stand_in_identity","userId":7},
                    "executionRequest":{"user_id":7},
                    "messages":[{"role":"user","content":"Keep until cleanup"}]
                }),
                ..Default::default()
            };
            handler.store.try_upsert_task(replacement.clone()).unwrap();
            let id = handler
                .store
                .reserve_identity_conversation(identity)
                .unwrap();
            replacement.local_task_id = id.clone();
            replacement.runtime_handle["origin"]["runtimeTaskId"] = json!(id);
            replacement.runtime_handle["origin"]["conversationIdentityTaskId"] = json!(identity);
            let archived = handler.store.try_upsert_task(replacement).unwrap();
            let address = json!({"taskId":id});
            let connection = rusqlite::Connection::open(&db).unwrap();
            connection.execute_batch(
                "CREATE TRIGGER reject_marker BEFORE UPDATE OF metadata ON runtime_work_tasks
                 WHEN json_extract(CAST(NEW.metadata AS TEXT), '$.pending_archive_deletion_at') IS NOT NULL
                 BEGIN SELECT RAISE(ABORT, 'reject marker'); END;"
            ).unwrap();
            let rejected = handler.delete_archived_task(address.clone()).await.unwrap();
            assert_eq!(rejected["accepted"], false, "{rejected}");
            assert!(
                rejected["error"]
                    .as_str()
                    .unwrap()
                    .contains("reject marker"),
                "{rejected}"
            );
            assert_eq!(open().current_identity_conversation(identity), id);
            assert!(rx.try_recv().is_err());
            connection
                .execute_batch("DROP TRIGGER reject_marker")
                .unwrap();

            let deleted = handler.delete_archived_task(address.clone()).await.unwrap();
            assert_eq!(deleted["accepted"], true, "{deleted}");
            let key = rx.try_recv().unwrap();
            let reader = open();
            let pending = reader.get_task(&id).unwrap();
            assert_eq!(pending.runtime_handle["standInIdentityHistorical"], true);
            assert_eq!(
                pending.runtime_handle["messages"],
                archived.runtime_handle["messages"]
            );
            assert!(pending.pending_archive_deletion_at.is_some());
            assert_ne!(pending.snapshot_revision, archived.snapshot_revision);
            assert_eq!(key.snapshot_revision, pending.snapshot_revision);
            let next = reader.current_identity_conversation(identity);
            assert_ne!(next, id);
            assert!(reader.mark_deleted_archived_link(&archived).is_err());
            reader
                .release_uncreated_identity_conversation(identity, &id, &next)
                .unwrap();
            assert_eq!(reader.current_identity_conversation(identity), next);
            // A peer may have rolled back cleanup while this key was still queued.
            reader.unmark_deleted_archived_link(&pending).unwrap();
            assert_eq!(
                handler.delete_archived_link_background(&key, false).await,
                ArchivedDeleteOutcome::Completed
            );
            assert!(reader.get_task(&id).is_some());
            let retry = handler.delete_archived_task(address).await.unwrap();
            assert_eq!(retry["accepted"], true, "{retry}");
            let key = rx.try_recv().unwrap();
            assert_eq!(
                handler.delete_archived_link_background(&key, false).await,
                ArchivedDeleteOutcome::Completed
            );
            assert!(reader.get_task(&id).is_none());
            assert!(reader.get_task(identity).is_some());
            assert_eq!(reader.current_identity_conversation(identity), next);
        });
    }

    #[test]
    fn completed_fork_leaf_resets_retry_budgets_for_queued_parents() {
        let mut deferred = ["a", "b", "c", "d"]
            .into_iter()
            .map(|id| {
                (
                    RuntimeTaskLink::new_pending(
                        id.to_owned(),
                        format!("/tmp/{id}"),
                        id.to_owned(),
                    )
                    .archived_delete_key(),
                    ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT,
                )
            })
            .collect::<VecDeque<_>>();

        reset_deferred_fork_retry_attempts(&mut deferred);

        assert!(deferred.iter().all(|(_, attempt)| *attempt == 0));
    }
}
