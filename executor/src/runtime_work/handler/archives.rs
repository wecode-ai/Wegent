// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::tasks::{ArchivedForkCleanupState, ArchivedForkDeletion};
use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ArchivedDeleteOutcome {
    Completed,
    Deferred,
    ReceiptCheckPending { allow_native_cleanup: bool },
    FinalizationPending(ArchivedDeleteFinalization),
    RollbackPending(ArchivedDeleteRollback),
    NotPending,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ArchivedDeleteFinalization {
    LocalCleanup(Option<uuid::Uuid>),
    Index(Option<uuid::Uuid>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ArchivedDeleteRollback {
    pub(super) generation: Option<uuid::Uuid>,
    pub(super) errors: Vec<String>,
}

enum ArchivedDeleteRetry {
    ForkReference,
    StartupReceipt { allow_native_cleanup: bool },
    Finalization(ArchivedDeleteFinalization),
    Rollback(ArchivedDeleteRollback),
}

impl ArchivedDeleteRetry {
    fn attempt(&self, attempt: usize, queued_epoch: u64, progress_epoch: u64) -> usize {
        if matches!(self, Self::ForkReference) && queued_epoch != progress_epoch {
            return 0;
        }
        attempt
    }

    fn next_attempt(&self, attempt: usize, outcome: &ArchivedDeleteOutcome) -> Option<usize> {
        match (self, outcome) {
            (Self::StartupReceipt { .. }, ArchivedDeleteOutcome::Deferred)
            | (
                Self::StartupReceipt { .. } | Self::ForkReference,
                ArchivedDeleteOutcome::FinalizationPending(_)
                | ArchivedDeleteOutcome::RollbackPending(_),
            ) => Some(0),
            (
                _,
                ArchivedDeleteOutcome::ReceiptCheckPending { .. }
                | ArchivedDeleteOutcome::FinalizationPending(_)
                | ArchivedDeleteOutcome::RollbackPending(_),
            ) => Some(attempt),
            _ if attempt < ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT => Some(attempt),
            _ => None,
        }
    }
}

type DeferredArchiveDeletion = (RuntimeTaskLink, usize, ArchivedDeleteRetry, u64);
pub(super) const ARCHIVED_LOCAL_CLEANUP_RECHECK_INTERVAL: Duration = Duration::from_secs(30);
const ARCHIVED_LOCAL_CLEANUP_RECHECK_BATCH: usize = 8;
pub(super) const ARCHIVED_FORK_CLEANUP_CONFLICT: &str = "archived_fork_cleanup_conflict";
pub(super) const ARCHIVED_FORK_DELETION_UNCERTAIN: &str = "archived_fork_deletion_uncertain";

struct NamedCodexTask {
    client: CodexAppServerClient,
    home: PathBuf,
}

enum ArchivedThreadDeleteFailure {
    Rejected(String),
    Unknown(String),
}

pub(super) async fn run_worktree_restore_blocking<F>(restore: F) -> Result<bool, String>
where
    F: FnOnce() -> Result<bool, String> + Send + 'static,
{
    tokio::task::spawn_blocking(restore)
        .await
        .map_err(|error| format!("Worktree restore task failed: {error}"))?
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn archive_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let cleanup = bool_field(&payload, "cleanupWorktree").unwrap_or(false);
        let mut result = self.archive_task_only(payload).await?;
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

    async fn archive_task_only(&self, payload: Value) -> Result<Value, AppIpcError> {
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
        let mut link = self.task_link_from_payload(&payload, false).await?;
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
        let stop_result = self
            .cancel_task(json!({
                "taskId": link.local_task_id,
                "workspacePath": link.workspace_path,
            }))
            .await?;
        if stop_result["accepted"] != true {
            return Ok(stop_result);
        }
        let _discovered_guard = self.guard_discovered_task_action(&link).await;
        let refreshed = self.task_link_from_payload(&payload, false).await?;
        self.require_discovered_task_still_exists(&link, &refreshed)?;
        link = refreshed;
        let archive_thread_id = is_codex_runtime(&link.runtime)
            .then(|| runtime_session_id_from_link(&link))
            .flatten();
        log_runtime_archive_link("runtime task archive resolved link", &link, false);
        if let Some(thread_id) = archive_thread_id.as_deref() {
            let named = match self.named_archived_fork(&link) {
                Ok(named) => named,
                Err(error) => return Ok(task_action_failure(&link, error)),
            };
            if let Err(error) = self
                .call_archived_thread_method(named.as_ref(), "thread/archive", thread_id)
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
                    if named.is_some() {
                        return Ok(task_action_failure(
                            &link,
                            format!(
                                "Could not archive the fork in its original Codex Home: {error}"
                            ),
                        ));
                    }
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
            let client = named
                .as_ref()
                .map_or(&self.codex_app_server, |fork| &fork.client);
            client.unsubscribe_thread(thread_id).await;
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
        link.updated_at = now_ms();
        let stored = if link.runtime == "acp" {
            let stored = match self.store.try_upsert_task(link.clone()) {
                Ok(stored) => stored,
                Err(error) => return Ok(task_action_failure(&link, error.to_string())),
            };
            self.project_runtime_link_status(&stored);
            stored
        } else {
            self.upsert_local_task(link.clone());
            link
        };
        let link = stored;
        self.discard_provider_sessions(&link);
        log_runtime_archive_link("runtime task archive stored link", &link, true);
        emit_runtime_work_changed(&self.event_tx, &self.device_id, &link.local_task_id);
        Ok(task_action_success(&link))
    }

    fn named_archived_fork(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Option<NamedCodexTask>, String> {
        if Self::archived_fork_backlink(link).is_none() {
            return Ok(None);
        }
        self.named_codex_task(link)
    }

    pub(super) fn codex_task_home(link: &RuntimeTaskLink) -> Option<PathBuf> {
        if !is_codex_runtime(&link.runtime) {
            return None;
        }
        let request = runtime_event_request_from_link(link);
        crate::agents::instance_home::request_home(&request)
    }

    fn named_codex_task(&self, link: &RuntimeTaskLink) -> Result<Option<NamedCodexTask>, String> {
        let Some(home) = Self::codex_task_home(link) else {
            return Ok(None);
        };
        let client = self.codex_app_server.for_home(home.clone())?;
        Ok(Some(NamedCodexTask { client, home }))
    }

    async fn call_archived_thread_method(
        &self,
        named: Option<&NamedCodexTask>,
        method: &str,
        thread_id: &str,
    ) -> Result<Value, String> {
        let payload = json!({"threadId": thread_id});
        match named {
            Some(fork) => fork.client.request(method, payload).await,
            None => {
                self.call_codex_thread_method_without_list_invalidation(method, payload)
                    .await
            }
        }
    }

    pub(super) async fn cleanup_missing_rollout_task(
        &self,
        link: &RuntimeTaskLink,
        thread_id: &str,
        archive_error: String,
    ) -> Value {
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
        self.store.delete_task(&link.local_task_id);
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
        let mut link = self.task_link_from_payload(&payload, true).await?;
        let _discovered_guard = self.guard_discovered_task_action(&link).await;
        if _discovered_guard.is_some() {
            link = self.revalidate_discovered_task(link, true).await?;
        }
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
            let named = match self.named_archived_fork(&link) {
                Ok(named) => named,
                Err(error) => return Ok(task_action_failure(&link, error)),
            };
            if let Err(error) = self
                .call_archived_thread_method(named.as_ref(), "thread/unarchive", thread_id)
                .await
            {
                return Ok(task_action_failure(&link, error));
            }
        }

        link.status = "active".to_owned();
        link.running = false;
        link.continuable = true;
        link.updated_at = now_ms();
        self.upsert_local_task(link.clone());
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
        let _discovered_guard = self.guard_discovered_task_action(&link).await;
        if _discovered_guard.is_some() {
            link = self.revalidate_discovered_task(link, false).await?;
        }
        link = self
            .store
            .materialize_discovered_task(link)
            .map_err(|error| AppIpcError::new("task_state_update_failed", error.to_string()))?
            .ok_or_else(|| {
                AppIpcError::new("task_not_found", "Task was deleted before its rename")
            })?;
        if let Some(thread_id) = link.thread_id.as_deref() {
            let params = json!({"threadId": thread_id, "name": title});
            let result = match self.named_codex_task(&link) {
                Ok(Some(named)) => named.client.request("thread/name/set", params).await,
                Ok(None) => {
                    self.call_codex_thread_method("thread/name/set", params)
                        .await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                return Ok(task_action_failure(&link, error));
            }
        }

        link = match self.commit_runtime_task_title(&link.local_task_id, title, None) {
            Ok(updated) => updated,
            Err(error) if link.thread_id.is_some() => {
                let mut response = task_action_failure(
                    &link,
                    format!(
                        "Codex renamed the thread, but saving the local title failed. Retry the same rename. {}",
                        error.message
                    ),
                );
                response["codexRename"] = json!({"nativeUpdated": true, "stateUpdated": false});
                return Ok(response);
            }
            Err(error) => return Err(error),
        };

        let mut response = task_action_success(&link);
        response["codexRename"] = json!({"stateUpdated": true});
        Ok(response)
    }

    async fn guard_discovered_task_action(
        &self,
        link: &RuntimeTaskLink,
    ) -> Option<super::collection::TaskSendGuard> {
        if !is_codex_runtime(&link.runtime)
            || self.store.get_task_summary(&link.local_task_id).is_some()
        {
            return None;
        }
        Some(self.task_send_gate(&link.local_task_id).lock_owned().await)
    }

    async fn revalidate_discovered_task(
        &self,
        link: RuntimeTaskLink,
        archived: bool,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        if let Some(current) = self.local_task_link(&link.local_task_id).or_else(|| {
            link.thread_id
                .as_deref()
                .and_then(|id| self.local_task_by_thread_id(id))
        }) {
            return if (current.status == "archived") == archived {
                Ok(current)
            } else {
                Err(AppIpcError::new("not_found", "runtime task was not found"))
            };
        }
        let Some(thread_id) = link.thread_id.as_deref() else {
            return Ok(link);
        };
        let response = self
            .codex_app_server
            .request(
                "thread/read",
                json!({"threadId": thread_id, "includeTurns": false}),
            )
            .await
            .map_err(|error| {
                if codex_thread_is_already_deleted(&error, thread_id)
                    || codex_error_is_missing_rollout(&error, thread_id)
                {
                    AppIpcError::new("not_found", "runtime task was not found")
                } else {
                    AppIpcError::new("task_read_failed", error)
                }
            })?;
        if response["thread"]["id"].as_str() != Some(thread_id) {
            return Err(AppIpcError::new(
                "invalid_response",
                "thread/read returned a different thread",
            ));
        }
        Ok(link)
    }

    fn require_discovered_task_still_exists(
        &self,
        previous: &RuntimeTaskLink,
        current: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        if previous.thread_id.is_some()
            && current.thread_id.is_none()
            && self
                .store
                .get_task_summary(&current.local_task_id)
                .is_none()
        {
            return Err(AppIpcError::new("not_found", "runtime task was not found"));
        }
        Ok(())
    }

    pub(super) async fn get_task_goal(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        if is_claude_runtime(&link.runtime) {
            let mut response = task_action_success(&link);
            response["goal"] = self.get_claude_goal(&link).unwrap_or(Value::Null);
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
                if !projection.apply_if_current(|| {
                    self.hydrate_runtime_task_goal_status(
                        &link.local_task_id,
                        string_field(&goal, "status"),
                    );
                }) {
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
        let link = self.task_link_from_payload(&payload, false).await?;
        let gate = self.task_send_gate(&format!("goal-status:{}", link.local_task_id));
        let _guard = gate.lock().await;
        let sequence_gate = self.task_send_gate(&link.local_task_id);
        let _sequence_guard = sequence_gate.lock().await;
        let _mutation = self.begin_goal_status_mutation(&link.local_task_id);
        let link = self
            .store
            .get_task(&link.local_task_id)
            .ok_or_else(|| AppIpcError::new("not_found", "Conversation no longer exists"))?;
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
        if is_claude_runtime(&link.runtime) {
            let goal = self.set_claude_goal(&link, &payload);
            self.sync_runtime_task_goal_status(
                &link.local_task_id,
                string_field(&goal, "status"),
                Some(&goal),
            );
            let mut response = task_action_success(&link);
            response["goal"] = goal;
            return Ok(response);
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
                self.prepare_goal_model_route(&link, &thread_id, &payload)
                    .await
                    .map_err(|error| error.message)?;
                self.invalidate_portable_codex_provenance(&link.local_task_id, None)
                    .map_err(|error| error.message)?;
                self.call_codex_thread_method("thread/goal/set", Value::Object(params))
                    .await
            })
            .await;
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
        let _mutation = self.begin_goal_status_mutation(&link.local_task_id);
        if is_claude_runtime(&link.runtime) {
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

    pub(super) async fn delete_archived_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, true).await?;
        Ok(self.delete_archived_link(link).await)
    }

    pub(super) async fn delete_archived_link(&self, mut link: RuntimeTaskLink) -> Value {
        let gate = self.task_send_gate(&link.local_task_id);
        let guard = gate.lock().await;
        let link = if Self::archived_fork_backlink(&link).is_some() {
            // A keyed fork already owns a durable backlink. Reuse it so a
            // stale request cannot recreate a fork another writer removed.
            match self.store.current_archived_fork_cleanup_target(&link, true) {
                Ok(Some(current)) => current,
                Ok(None) => {
                    return task_action_failure(&link, "The archived fork was removed".to_owned());
                }
                Err(error) => return task_action_failure(&link, error.to_string()),
            }
        } else {
            if let Some(current) = self.local_task_link(&link.local_task_id) {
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
                super::collection::preserve_archived_worktree_metadata(&mut link, current);
            }
            self.store.upsert_task(link.clone());
            self.local_task_link(&link.local_task_id).unwrap_or(link)
        };
        // Reject incomplete named Home configuration before publishing a new
        // deletion intent. This does not alter any previously accepted intent.
        if let Err(error) = self.named_archived_fork(&link) {
            return task_action_failure(&link, error);
        }
        let origin = &link.runtime_handle["origin"];
        if origin["type"] == "stand_in_identity" {
            if let Some(user) = origin["userId"].as_i64() {
                if let Ok(identity) = super::stand_in_conversations::scoped_conversation_task_id(
                    user,
                    origin["standInId"].as_str(),
                    &origin["conversationScope"],
                ) {
                    if self
                        .store
                        .identity_conversation_matches(&identity, &link.local_task_id)
                    {
                        if let Err(error) = self.store.reserve_identity_conversation(&identity) {
                            return task_action_failure(&link, error.to_string());
                        }
                    }
                }
            }
        }
        if let Err(error) = self.record_archived_fork_deletion(&link).await {
            if error.code == ARCHIVED_FORK_DELETION_UNCERTAIN {
                // The journal can already authorize recovery after restart.
                // Keep this request pending and let cleanup verify durability.
                self.report_archived_cleanup(&link, vec![error.message]);
            } else {
                return task_action_failure(&link, error.message);
            }
        }
        drop(guard);
        let background = match self.archived_delete_tx.send(link.clone()) {
            Ok(()) => true,
            Err(error) => {
                log_executor_event(
                    "runtime archived conversation background enqueue failed",
                    &[
                        ("local_task_id", link.local_task_id.clone()),
                        ("error", error.to_string()),
                    ],
                );
                self.delete_archived_link_background(link.clone(), false)
                    .await;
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
        mut rx: mpsc::UnboundedReceiver<RuntimeTaskLink>,
    ) {
        let handler = self.clone();
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        // Snapshot before accepting new requests so queued work is not replayed twice.
        let mut interrupted = Vec::new();
        let mut unmarked = Vec::new();
        for link in self
            .store
            .list_filtered_task_summaries(true, |link| link.status == "archived")
        {
            // The summary read loaded the index once. The worker revalidates
            // tombstones before native cleanup.
            if self.store.has_loaded_tombstone(&link.local_task_id)
                || link
                    .thread_id
                    .as_deref()
                    .is_some_and(|thread| self.store.has_loaded_tombstone(thread))
            {
                interrupted.push(link);
            } else if Self::archived_fork_backlink(&link).is_some() {
                unmarked.push(link);
            }
        }
        handle.spawn(async move {
            // Finished receipts can outlive the deletion marker or task row.
            // Discover the journal once off the request path.
            let mut unmarked_pending = true;
            let candidates = handler.find_unmarked_archived_forks(unmarked);
            tokio::pin!(candidates);
            // A parent thread can be queued before the fork that references it.
            // Defer only that conflict until incoming cleanup work has drained,
            // then retry the parent so a bulk delete can finish.
            let mut deferred = VecDeque::new();
            let mut local_rechecks = BTreeMap::new();
            let mut local_recheck_sequence = 0;
            let mut local_recheck_batch = 0;
            let mut progress_epoch = 0_u64;
            for link in interrupted {
                let outcome = handler
                    .resume_interrupted_archived_cleanup(&link, true, true, true)
                    .await;
                if let Some(work) = archive_delete_retry(link, 0, progress_epoch, outcome) {
                    queue_archive_delete_retry(
                        work, &mut deferred, &mut local_rechecks, &mut local_recheck_sequence,
                    );
                }
            }
            loop {
                // A due batch cannot starve fresh deletions. If none is ready,
                // take the next due retry without waiting on another interval.
                let fresh = if local_recheck_batch == ARCHIVED_LOCAL_CLEANUP_RECHECK_BATCH {
                    local_recheck_batch = 0;
                    rx.try_recv().ok()
                } else {
                    None
                };
                let next = if let Some(link) = fresh {
                    Some((link, 0, ArchivedDeleteRetry::ForkReference, progress_epoch))
                } else {
                    let recheck_at = local_rechecks.first_key_value().map(|((deadline, _), _)| *deadline);
                    tokio::select! {
                        biased;
                        (links, journal) = &mut candidates, if unmarked_pending => {
                            unmarked_pending = false;
                            tokio::spawn(handler.clone().retire_orphaned_archived_fork_deletions(journal));
                            for link in links {
                                queue_archive_delete_retry(
                                    (link, 0, ArchivedDeleteRetry::StartupReceipt { allow_native_cleanup: false }, progress_epoch),
                                    &mut deferred, &mut local_rechecks, &mut local_recheck_sequence,
                                );
                            }
                            continue;
                        },
                        _ = async {
                            tokio::time::sleep_until(recheck_at.expect("queued local recheck")).await;
                        }, if recheck_at.is_some() => {
                            local_recheck_batch += 1;
                            local_rechecks.pop_first().map(|(_, work)| work)
                        },
                        message = rx.recv() => match message {
                            Some(link) => {
                                local_recheck_batch = 0;
                                Some((link, 0, ArchivedDeleteRetry::ForkReference, progress_epoch))
                            }
                            None => break,
                        },
                        _ = sleep(ARCHIVED_BACKGROUND_FORK_RETRY_DELAY), if !deferred.is_empty() => {
                            local_recheck_batch = 0;
                            deferred.pop_front()
                        }
                    }
                };
                let Some((link, attempt, retry, queued_epoch)) = next else {
                    continue;
                };
                let attempt = retry.attempt(attempt, queued_epoch, progress_epoch);
                let allow_retry = attempt < ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT;
                let outcome = match &retry {
                    ArchivedDeleteRetry::ForkReference => {
                        handler
                            .delete_archived_link_background(link.clone(), allow_retry)
                            .await
                    }
                    ArchivedDeleteRetry::StartupReceipt { allow_native_cleanup } => {
                        handler
                            .resume_interrupted_archived_cleanup(
                                &link, *allow_native_cleanup, true, attempt == 0,
                            )
                            .await
                    }
                    ArchivedDeleteRetry::Finalization(stage) => {
                        handler.finalize_archived_cleanup(&link, *stage, false).await
                    }
                    ArchivedDeleteRetry::Rollback(rollback) => {
                        handler.resume_archived_rollback(&link, rollback.clone(), false).await
                    }
                };
                if outcome == ArchivedDeleteOutcome::Completed {
                    // A deletion can release parents that were originally queued first.
                    progress_epoch = progress_epoch.wrapping_add(1);
                } else if let Some(work) = retry
                    .next_attempt(attempt, &outcome)
                    .and_then(|attempt| archive_delete_retry(link, attempt, progress_epoch, outcome))
                {
                    queue_archive_delete_retry(
                        work, &mut deferred, &mut local_rechecks, &mut local_recheck_sequence,
                    );
                }
                sleep(ARCHIVED_BACKGROUND_DELETE_INTERVAL).await;
            }
            while let Some((link, _, retry, _)) = deferred.pop_front() {
                match retry {
                    ArchivedDeleteRetry::ForkReference => {
                        handler.delete_archived_link_background(link, false).await;
                    }
                    ArchivedDeleteRetry::StartupReceipt { allow_native_cleanup: true } => {
                        handler
                            .resume_interrupted_archived_cleanup(&link, true, false, false)
                            .await;
                    }
                    ArchivedDeleteRetry::StartupReceipt { allow_native_cleanup: false } => {}
                    ArchivedDeleteRetry::Finalization(stage) => {
                        handler.finalize_archived_cleanup(&link, stage, false).await;
                    }
                    ArchivedDeleteRetry::Rollback(rollback) => {
                        handler.resume_archived_rollback(&link, rollback, false).await;
                    }
                }
            }
        });
    }

    async fn find_unmarked_archived_forks(
        &self,
        candidates: Vec<RuntimeTaskLink>,
    ) -> (Vec<RuntimeTaskLink>, Option<HashSet<uuid::Uuid>>) {
        let candidates = Arc::new(candidates);
        let pending = Arc::clone(&candidates);
        let store = self.store.clone();
        match tokio::task::spawn_blocking(move || {
            let journal = Self::archived_fork_deletion_inventory(&store)
                .map_err(|error| {
                    log_executor_event(
                        "runtime archived fork deletion inventory failed",
                        &[("error", error.to_string())],
                    );
                })
                .ok();
            let inventory = Self::archived_fork_receipt_inventory(&store, pending.len())
                .unwrap_or_else(|error| {
                    log_executor_event(
                        "runtime archived fork receipt inventory failed",
                        &[("error", error.to_string())],
                    );
                    None
                });
            let links = pending
                .iter()
                .filter(|link| {
                    let Some((operation, _)) = Self::archived_fork_backlink(link) else {
                        return false;
                    };
                    journal.as_ref().map_or_else(
                        || Self::may_have_archived_fork_deletion(&store, operation),
                        |journal| journal.contains(&operation),
                    ) || inventory.as_ref().map_or_else(
                        || Self::may_have_archived_fork_receipt(&store, operation),
                        |operations| operations.contains(&operation),
                    )
                })
                .cloned()
                .collect();
            (links, journal)
        })
        .await
        {
            Ok(links) => links,
            Err(error) => {
                log_executor_event(
                    "runtime archived fork receipt lookup failed",
                    &[("error", error.to_string())],
                );
                // Recheck individually on the worker if the blocking job was interrupted.
                (Arc::unwrap_or_clone(candidates), None)
            }
        }
    }

    async fn resume_interrupted_archived_cleanup(
        &self,
        link: &RuntimeTaskLink,
        allow_native_cleanup: bool,
        allow_fork_reference_retry: bool,
        report_failure: bool,
    ) -> ArchivedDeleteOutcome {
        match self.archived_fork_cleanup_state(link).await {
            Ok(ArchivedForkCleanupState::Finished(generation)) => {
                // A repaired receipt can uncover a different failure at the
                // index writer. Report the first error in this next stage.
                self.finalize_archived_cleanup(
                    link,
                    ArchivedDeleteFinalization::LocalCleanup(generation),
                    true,
                )
                .await
            }
            Ok(ArchivedForkCleanupState::Cancelled(rollback)) => {
                self.resume_archived_rollback(link, rollback, report_failure)
                    .await
            }
            Ok(ArchivedForkCleanupState::Pending(intent)) => {
                self.delete_archived_link_native(
                    link.clone(),
                    allow_fork_reference_retry,
                    Some(intent),
                    report_failure,
                )
                .await
            }
            Ok(ArchivedForkCleanupState::Unrecorded)
                if allow_native_cleanup && self.archived_link_is_deleted(link) =>
            {
                self.delete_archived_link_native(
                    link.clone(),
                    allow_fork_reference_retry,
                    None,
                    report_failure,
                )
                .await
            }
            Ok(ArchivedForkCleanupState::Unrecorded) => ArchivedDeleteOutcome::NotPending,
            Err(error) if error.code == ARCHIVED_FORK_CLEANUP_CONFLICT => {
                self.report_archived_cleanup(link, vec![error.message]);
                ArchivedDeleteOutcome::Failed
            }
            Err(error) => {
                // Until the receipt is readable, do not run native cleanup again.
                if report_failure {
                    self.report_archived_cleanup(link, vec![error.message]);
                }
                ArchivedDeleteOutcome::ReceiptCheckPending {
                    allow_native_cleanup,
                }
            }
        }
    }

    pub(super) async fn delete_archived_link_background(
        &self,
        link: RuntimeTaskLink,
        allow_fork_reference_retry: bool,
    ) -> ArchivedDeleteOutcome {
        if Self::archived_fork_backlink(&link).is_some() {
            return self
                .resume_interrupted_archived_cleanup(&link, true, allow_fork_reference_retry, true)
                .await;
        }
        self.delete_archived_link_native(link, allow_fork_reference_retry, None, true)
            .await
    }

    async fn delete_archived_link_native(
        &self,
        link: RuntimeTaskLink,
        allow_fork_reference_retry: bool,
        intent: Option<ArchivedForkDeletion>,
        report_failure: bool,
    ) -> ArchivedDeleteOutcome {
        let is_fork = Self::archived_fork_backlink(&link).is_some();
        let current = if is_fork {
            match self
                .store
                .current_archived_fork_cleanup_target(&link, intent.is_some())
            {
                Ok(current) => current,
                Err(error) => {
                    self.report_archived_cleanup(&link, vec![error.to_string()]);
                    return ArchivedDeleteOutcome::Failed;
                }
            }
        } else {
            self.local_task_link(&link.local_task_id).filter(|current| {
                current.thread_id == link.thread_id
                    && current.status == link.status
                    && (link.snapshot_revision.is_none()
                        || current.snapshot_revision == link.snapshot_revision)
                    && current.parent == link.parent
            })
        };
        let Some(current) = current else {
            if is_fork {
                let store = self.store.clone();
                let original = link.clone();
                let verified = tokio::task::spawn_blocking(move || {
                    store.verify_archived_fork_task_absent(&original)
                })
                .await
                .map_err(|error| error.to_string())
                .and_then(|result| result.map_err(|error| error.to_string()));
                if let Err(error) = verified {
                    self.report_archived_cleanup(&link, vec![error]);
                    return ArchivedDeleteOutcome::Failed;
                }
            }
            return ArchivedDeleteOutcome::Completed;
        };
        if intent
            .as_ref()
            .is_some_and(|intent| !intent.matches_cleanup_scope(&current))
        {
            self.report_archived_cleanup(
                &current,
                vec!["Fork deletion journal does not match the archived cleanup scope".into()],
            );
            return ArchivedDeleteOutcome::Failed;
        }
        let generation = intent.as_ref().and_then(ArchivedForkDeletion::generation);
        let link = current;
        // Resolving the named Home does not contact Codex. A bad Home needs
        // configuration repair, not a paced retry that repeats local cleanup.
        // The current failure cannot settle any earlier indeterminate delete.
        let named = match self.named_archived_fork(&link) {
            Ok(named) => named,
            Err(error) => {
                self.report_archived_cleanup(&link, vec![error]);
                return ArchivedDeleteOutcome::Failed;
            }
        };
        if intent.as_ref().is_some_and(|intent| {
            !intent.matches_codex_home(named.as_ref().map(|named| named.home.as_path()))
        }) {
            self.report_archived_cleanup(
                &link,
                vec!["Archived fork Codex Home changed before cleanup".into()],
            );
            return ArchivedDeleteOutcome::Failed;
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
                        if let Err(error) = self.delete_conversation_segment(&candidate).await {
                            if allow_fork_reference_retry
                                && codex_thread_has_fork_history_reference(&error)
                            {
                                return ArchivedDeleteOutcome::Deferred;
                            }
                            errors.push(error);
                            break;
                        }
                    }
                }
                Err(error) => errors.push(error.to_string()),
            }
        }
        if let Some(thread_id) = link
            .thread_id
            .as_deref()
            .filter(|_| errors.is_empty() && is_codex_runtime(&link.runtime))
        {
            let started_at = Instant::now();
            let result = match self
                .call_archived_thread_method(named.as_ref(), "thread/delete", thread_id)
                .await
            {
                Err(error) => archived_thread_delete_outcome(named, error, thread_id).await,
                Ok(_) => Ok(()),
            };
            match result {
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
                Err(ArchivedThreadDeleteFailure::Rejected(error))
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
                    return ArchivedDeleteOutcome::Deferred;
                }
                Err(ArchivedThreadDeleteFailure::Unknown(error)) if is_fork => {
                    // A disconnected request can have committed at Codex.
                    // Keep the intent until a later call establishes the result.
                    if report_failure {
                        self.report_archived_cleanup(&link, vec![error]);
                    }
                    return ArchivedDeleteOutcome::ReceiptCheckPending {
                        allow_native_cleanup: true,
                    };
                }
                Err(
                    ArchivedThreadDeleteFailure::Unknown(error)
                    | ArchivedThreadDeleteFailure::Rejected(error),
                ) => {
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

        if errors.is_empty() && !is_fork {
            if let Err(error) = self
                .clean_archived_task_after_native(&link.local_task_id, unshared_worktree_paths)
                .await
            {
                errors.push(error.message);
            }
        }
        if errors.is_empty() {
            let stage = if is_fork {
                ArchivedDeleteFinalization::LocalCleanup(generation)
            } else {
                ArchivedDeleteFinalization::Index(None)
            };
            return self.finalize_archived_cleanup(&link, stage, true).await;
        }
        self.resume_archived_rollback(&link, ArchivedDeleteRollback { generation, errors }, true)
            .await
    }

    async fn clean_archived_task_after_native(
        &self,
        sequence_task: &str,
        unshared_worktree_paths: Vec<String>,
    ) -> Result<(), AppIpcError> {
        if !unshared_worktree_paths.is_empty() {
            let worktrees = self.worktrees.clone();
            let forgotten = tokio::task::spawn_blocking(move || {
                let mut forget_errors = Vec::new();
                for path in unshared_worktree_paths {
                    let path = PathBuf::from(path);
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
                return Err(AppIpcError::new("storage_error", error));
            }
        }
        self.delete_archived_message_sequence(sequence_task).await
    }

    async fn finish_archived_local_cleanup(
        &self,
        link: &RuntimeTaskLink,
        generation: Option<uuid::Uuid>,
    ) -> Result<(), AppIpcError> {
        // Native success must survive any later local failure or restart.
        let Some((sequence_task, unshared_worktree_paths)) = self
            .prepare_archived_fork_local_cleanup(link, generation)
            .await?
        else {
            return Ok(());
        };
        self.clean_archived_task_after_native(&sequence_task, unshared_worktree_paths)
            .await
    }

    async fn resume_archived_rollback(
        &self,
        link: &RuntimeTaskLink,
        mut rollback: ArchivedDeleteRollback,
        report_failure: bool,
    ) -> ArchivedDeleteOutcome {
        if rollback.errors.is_empty() {
            rollback
                .errors
                .push("Archived deletion was rolled back".into());
        }
        match self.rollback_archived_deletion(link, &rollback).await {
            Ok(()) => {
                self.report_archived_cleanup(link, rollback.errors);
                ArchivedDeleteOutcome::NotPending
            }
            Err(error) if error.code == ARCHIVED_FORK_CLEANUP_CONFLICT => {
                ArchivedDeleteOutcome::Failed
            }
            Err(error) => {
                if report_failure {
                    let mut errors = rollback.errors.clone();
                    errors.push(error.message);
                    self.report_archived_cleanup(link, errors);
                }
                ArchivedDeleteOutcome::RollbackPending(rollback)
            }
        }
    }

    async fn finalize_archived_cleanup(
        &self,
        link: &RuntimeTaskLink,
        start_stage: ArchivedDeleteFinalization,
        report_failure: bool,
    ) -> ArchivedDeleteOutcome {
        let mut stage = start_stage;
        let result = async {
            let generation = match stage {
                ArchivedDeleteFinalization::LocalCleanup(generation) => {
                    self.finish_archived_local_cleanup(link, generation).await?;
                    stage = ArchivedDeleteFinalization::Index(generation);
                    generation
                }
                ArchivedDeleteFinalization::Index(generation) => generation,
            };
            self.finish_archived_deletion(link, generation).await
        }
        .await;
        match result {
            Ok(()) => {
                self.report_archived_cleanup(link, Vec::new());
                ArchivedDeleteOutcome::Completed
            }
            Err(error) if error.code == ARCHIVED_FORK_CLEANUP_CONFLICT => {
                self.report_archived_cleanup(link, vec![error.message]);
                ArchivedDeleteOutcome::Failed
            }
            Err(error) => {
                // Retry from the failed stage while this worker is alive.
                if report_failure || stage != start_stage {
                    self.report_archived_cleanup(link, vec![error.message]);
                }
                ArchivedDeleteOutcome::FinalizationPending(stage)
            }
        }
    }

    fn report_archived_cleanup(&self, link: &RuntimeTaskLink, errors: Vec<String>) {
        if errors.is_empty() {
            self.history_maintenance_wakeup.notify_one();
        } else {
            log_executor_event(
                "runtime archived conversation background cleanup failed",
                &[
                    ("local_task_id", link.local_task_id.clone()),
                    ("error", errors.join("; ")),
                ],
            );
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

async fn archived_thread_delete_outcome(
    named: Option<NamedCodexTask>,
    error: String,
    thread_id: &str,
) -> Result<(), ArchivedThreadDeleteFailure> {
    if codex_thread_has_fork_history_reference(&error) {
        return Err(ArchivedThreadDeleteFailure::Rejected(error));
    }
    let Some(named) = named else {
        return if codex_thread_is_already_deleted(&error, thread_id) {
            Ok(())
        } else {
            Err(ArchivedThreadDeleteFailure::Unknown(error))
        };
    };
    if error == format!("thread not found: {thread_id}") {
        return Ok(());
    }
    if !codex_error_is_missing_rollout(&error, thread_id) {
        return Err(ArchivedThreadDeleteFailure::Unknown(error));
    }
    let database = named.home.join("state_5.sqlite");
    let child = thread_id.to_owned();
    let absent = tokio::task::spawn_blocking(move || {
        super::orphan_archives::index_is_absent_at(&database, &child)
    })
    .await;
    let message = format!("Could not verify fork deletion in its original Codex Home: {error}");
    match absent {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(ArchivedThreadDeleteFailure::Rejected(message)),
        _ => Err(ArchivedThreadDeleteFailure::Unknown(message)),
    }
}

fn codex_thread_has_fork_history_reference(error: &str) -> bool {
    error.contains("forked history still references it")
}

fn archive_delete_retry(
    link: RuntimeTaskLink,
    attempt: usize,
    epoch: u64,
    outcome: ArchivedDeleteOutcome,
) -> Option<DeferredArchiveDeletion> {
    let retry = match outcome {
        ArchivedDeleteOutcome::Deferred => ArchivedDeleteRetry::ForkReference,
        ArchivedDeleteOutcome::ReceiptCheckPending {
            allow_native_cleanup,
        } => ArchivedDeleteRetry::StartupReceipt {
            allow_native_cleanup,
        },
        ArchivedDeleteOutcome::FinalizationPending(stage) => {
            ArchivedDeleteRetry::Finalization(stage)
        }
        ArchivedDeleteOutcome::RollbackPending(rollback) => ArchivedDeleteRetry::Rollback(rollback),
        _ => return None,
    };
    Some((link, attempt.saturating_add(1), retry, epoch))
}

fn queue_archive_delete_retry(
    work: DeferredArchiveDeletion,
    native: &mut VecDeque<DeferredArchiveDeletion>,
    local: &mut BTreeMap<(tokio::time::Instant, u64), DeferredArchiveDeletion>,
    sequence: &mut u64,
) {
    if matches!(work.2, ArchivedDeleteRetry::ForkReference) {
        native.push_back(work);
        return;
    }
    let delay = if work.1 > ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT {
        ARCHIVED_LOCAL_CLEANUP_RECHECK_INTERVAL
    } else {
        ARCHIVED_BACKGROUND_FORK_RETRY_DELAY
    };
    local.insert((tokio::time::Instant::now() + delay, *sequence), work);
    *sequence = sequence.wrapping_add(1);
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
    fn archived_fork_resumes_local_cleanup_after_message_sequence_failure() {
        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let index = root.path().join("index.json");
            let queue = root.path().join("turn-queue.sqlite");
            fs::create_dir(&queue).unwrap();
            let (events, _) = broadcast::channel(8);
            let open_handler = || {
                let mut handler =
                    RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                        "device-1",
                        "/bin/false",
                        events.clone(),
                        None,
                        None,
                    );
                handler.store = RuntimeWorkStore::new(index.clone());
                handler.turn_queue_path = Arc::new(queue.clone());
                handler
            };
            let handler = open_handler();
            let link = handler
                .store
                .try_insert_fork_task(RuntimeTaskLink {
                    local_task_id: "child".into(),
                    thread_id: Some("child".into()),
                    runtime: "codex".into(),
                    status: "archived".into(),
                    parent: Some(json!({
                        "forkOperationId": uuid::Uuid::new_v4(),
                        "threadId": "parent",
                        "lastTurnId": "turn",
                    })),
                    ..Default::default()
                })
                .unwrap();
            handler.record_archived_fork_deletion(&link).await.unwrap();
            let ArchivedForkCleanupState::Pending(intent) =
                handler.archived_fork_cleanup_state(&link).await.unwrap()
            else {
                panic!("Expected a pending deletion generation");
            };
            let generation = intent.generation();
            assert!(generation.is_some());
            assert_eq!(
                handler
                    .finalize_archived_cleanup(
                        &link,
                        ArchivedDeleteFinalization::LocalCleanup(generation),
                        true
                    )
                    .await,
                ArchivedDeleteOutcome::FinalizationPending(
                    ArchivedDeleteFinalization::LocalCleanup(generation)
                )
            );
            assert!(handler.archived_link_is_deleted(&link));
            assert!(handler.store.get_task("child").is_some());
            drop(handler);

            fs::remove_dir(&queue).unwrap();
            let reopened = open_handler();
            assert!(matches!(
                reopened.archived_fork_cleanup_state(&link).await.unwrap(),
                ArchivedForkCleanupState::Finished(saved) if saved == generation
            ));
            let writer_lock = index.with_file_name("index.json.writer.lock");
            fs::remove_file(&writer_lock).unwrap();
            fs::create_dir(&writer_lock).unwrap();
            let outcome = reopened
                .resume_interrupted_archived_cleanup(&link, false, false, true)
                .await;
            let Some((link, _, ArchivedDeleteRetry::Finalization(stage), _)) =
                archive_delete_retry(link, 0, 0, outcome)
            else {
                panic!("Expected a retry after the index write failed");
            };
            assert_eq!(stage, ArchivedDeleteFinalization::Index(generation));
            assert!(reopened.archived_link_is_deleted(&link));

            fs::remove_dir(&writer_lock).unwrap();
            // Successful finalization must not open the message queue again.
            fs::create_dir(&queue).unwrap();
            assert_eq!(
                reopened
                    .finalize_archived_cleanup(&link, stage, false)
                    .await,
                ArchivedDeleteOutcome::Completed
            );
            assert!(reopened.store.get_task("child").is_none());

            // A transcript ACK advances the revision while native deletion
            // is in flight. The queue failure forces recovery after restart.
            let changed = reopened
                .store
                .try_insert_fork_task(RuntimeTaskLink {
                    local_task_id: "changed-child".into(),
                    thread_id: Some("changed-child".into()),
                    parent: Some(json!({
                        "forkOperationId": uuid::Uuid::new_v4(),
                        "threadId": "parent",
                        "lastTurnId": "turn",
                    })),
                    ..link.clone()
                })
                .unwrap();
            reopened
                .record_archived_fork_deletion(&changed)
                .await
                .unwrap();
            let ArchivedForkCleanupState::Pending(intent) = reopened
                .archived_fork_cleanup_state(&changed)
                .await
                .unwrap()
            else {
                panic!("Expected a pending deletion generation");
            };
            let generation = intent.generation();
            assert!(generation.is_some());
            let ack = reopened
                .acknowledge_transcript_turn(json!({
                    "taskId": "changed-child",
                    "transcriptId": "changed-child",
                    "nativeThreadId": "changed-child",
                    "sequence": 1,
                    "rolloutEnd": 1024,
                }))
                .unwrap();
            assert_eq!(ack["reason"], "acknowledged");
            let updated = reopened.store.get_task("changed-child").unwrap();
            assert_ne!(changed.snapshot_revision, updated.snapshot_revision);
            assert!(matches!(
                reopened.archived_fork_cleanup_state(&updated).await,
                Err(error) if error.code == ARCHIVED_FORK_CLEANUP_CONFLICT
            ));
            assert_eq!(
                reopened
                    .finalize_archived_cleanup(
                        &changed,
                        ArchivedDeleteFinalization::LocalCleanup(generation),
                        true
                    )
                    .await,
                ArchivedDeleteOutcome::FinalizationPending(
                    ArchivedDeleteFinalization::LocalCleanup(generation)
                )
            );
            drop(reopened);
            fs::remove_dir(&queue).unwrap();
            let restarted = open_handler();
            assert_eq!(
                restarted
                    .store
                    .get_task("changed-child")
                    .unwrap()
                    .snapshot_revision,
                updated.snapshot_revision
            );
            assert!(matches!(
                restarted.archived_fork_cleanup_state(&changed).await.unwrap(),
                ArchivedForkCleanupState::Finished(saved) if saved == generation
            ));
            assert!(matches!(
                restarted.archived_fork_cleanup_state(&updated).await.unwrap(),
                ArchivedForkCleanupState::Finished(saved) if saved == generation
            ));

            let changed_worktree = restarted
                .store
                .update_task("changed-child", |current| {
                    current.workspace_path =
                        root.path().join("other-worktree").display().to_string();
                })
                .unwrap();
            assert!(matches!(
                restarted.record_archived_fork_deletion(&changed_worktree).await,
                Err(error) if error.code == ARCHIVED_FORK_CLEANUP_CONFLICT
            ));
            assert_eq!(
                restarted
                    .resume_interrupted_archived_cleanup(&changed_worktree, true, false, true)
                    .await,
                ArchivedDeleteOutcome::Failed
            );
            let current = restarted
                .store
                .update_task("changed-child", |current| {
                    current.workspace_path.clone_from(&updated.workspace_path);
                })
                .unwrap();
            restarted
                .record_archived_fork_deletion(&current)
                .await
                .unwrap();
            assert!(matches!(
                restarted.archived_fork_cleanup_state(&current).await.unwrap(),
                ArchivedForkCleanupState::Finished(saved) if saved == generation
            ));
            assert_eq!(
                restarted
                    .resume_interrupted_archived_cleanup(&current, true, false, true)
                    .await,
                ArchivedDeleteOutcome::Completed
            );
            assert!(restarted.store.get_task("changed-child").is_none());

            let pending = restarted
                .store
                .try_insert_fork_task(RuntimeTaskLink {
                    local_task_id: "pending-child".into(),
                    thread_id: Some("pending-child".into()),
                    parent: Some(json!({
                        "forkOperationId": uuid::Uuid::new_v4(),
                        "threadId": "parent",
                        "lastTurnId": "turn",
                    })),
                    ..link
                })
                .unwrap();
            restarted
                .record_archived_fork_deletion(&pending)
                .await
                .unwrap();
            let rekeyed = restarted
                .store
                .rekey_task_when(
                    "pending-child",
                    "rekeyed-child",
                    |_| true,
                    |current| {
                        current
                            .workspace_path
                            .clone_from(&changed_worktree.workspace_path)
                    },
                )
                .unwrap()
                .unwrap();
            assert_eq!(
                restarted
                    .resume_interrupted_archived_cleanup(&rekeyed, true, false, true)
                    .await,
                ArchivedDeleteOutcome::Failed
            );
            assert!(matches!(
                restarted
                    .archived_fork_cleanup_state(&rekeyed)
                    .await
                    .unwrap(),
                ArchivedForkCleanupState::Pending(_)
            ));
            assert!(restarted.store.get_task("rekeyed-child").is_some());
        });
    }

    #[test]
    fn completed_fork_leaf_resets_retry_budgets_for_queued_parents() {
        let limit = ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT;
        assert_eq!(
            ArchivedDeleteRetry::ForkReference.attempt(limit, 5, 5),
            limit
        );
        assert_eq!(ArchivedDeleteRetry::ForkReference.attempt(limit, 5, 6), 0);
        assert_eq!(
            ArchivedDeleteRetry::Finalization(ArchivedDeleteFinalization::Index(None))
                .attempt(limit, 5, 6),
            limit
        );
    }

    #[test]
    fn startup_fork_receipt_checks_stay_queued_after_the_native_retry_budget() {
        let retry = ArchivedDeleteRetry::StartupReceipt {
            allow_native_cleanup: true,
        };
        let limit = ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT;
        assert_eq!(
            retry.next_attempt(
                limit,
                &ArchivedDeleteOutcome::ReceiptCheckPending {
                    allow_native_cleanup: true
                }
            ),
            Some(limit)
        );
    }

    #[test]
    fn local_finalization_stays_queued_without_extending_native_retries() {
        let limit = ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT;
        assert_eq!(
            ArchivedDeleteRetry::Finalization(ArchivedDeleteFinalization::LocalCleanup(None))
                .next_attempt(
                    limit,
                    &ArchivedDeleteOutcome::FinalizationPending(ArchivedDeleteFinalization::Index(
                        None
                    )),
                ),
            Some(limit)
        );
        assert_eq!(
            ArchivedDeleteRetry::ForkReference
                .next_attempt(limit, &ArchivedDeleteOutcome::Deferred),
            None
        );
    }
}
