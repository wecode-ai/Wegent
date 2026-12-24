// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use ignore::WalkBuilder;

use crate::server::local_decision_proxy::DECISION_PROXY_PROTOCOL_VERSION;

const WORKSPACE_SEARCH_RESULT_LIMIT: usize = 50;
/// Base path shared with the Executor HTTP router.
const DECISION_PROXY_ROUTE_PREFIX: &str = "/v1/decision-router";
/// Fields only Executor-controlled configuration may decide.
const DECISION_PROXY_REGISTER_FORBIDDEN_FIELDS: &[&str] = &[
    "upstream",
    "upstreamUrl",
    "apiKey",
    "api_key",
    "authorization",
    "credential",
    "credentialSource",
    "models",
    "allowedModels",
    "defaultModel",
    "enabled",
];

impl RuntimeWorkRpcHandler {
    pub(super) async fn reconcile_and_resume_persisted_turns(&self) -> bool {
        // Reconcile stale handoff segments FIRST (pure local SQLite partial-index lookup)
        // before waiting on worktree I/O so incoming sends never see a desynced task row.
        self.reconcile_stale_handoff_segments_once();
        if !self.reconcile_worktrees_once().await {
            return false;
        }
        self.resume_persisted_turns().await;
        self.resume_personal_handoffs().await;
        self.start_native_child_result_delivery();
        self.spawn_message_sequence_restore();
        true
    }

    pub(super) fn spawn_startup_worktree_reconciliation(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let handler = self.clone();
        runtime.spawn(async move {
            let mut delay = WORKTREE_RECONCILIATION_RETRY_INTERVAL;
            while !handler.reconcile_and_resume_persisted_turns().await
                && !handler
                    .store
                    .deferred_native_child_results(None, 1)
                    .is_empty()
            {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(60));
            }
            handler.schedule_worktree_prune();
        });
    }

    pub(super) async fn reconcile_worktrees_once(&self) -> bool {
        let mut reconciliation = self.worktree_reconciliation_state.lock().await;
        if reconciliation.completed {
            return true;
        }
        let now = Instant::now();
        if reconciliation.last_attempt.is_some_and(|last_attempt| {
            now.saturating_duration_since(last_attempt) < WORKTREE_RECONCILIATION_RETRY_INTERVAL
        }) {
            return false;
        }
        reconciliation.last_attempt = Some(now);
        let worktrees = self.worktrees.clone();
        let store = self.store.clone();
        let recoverable_goal_task_ids = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map lock should not be poisoned")
            .keys()
            .cloned()
            .collect::<HashSet<_>>();
        let result = tokio::task::spawn_blocking(move || {
            let reconciled = worktrees.reconcile()?;
            let mut failed_task_ids = HashSet::new();
            for outcome in reconciled
                .into_iter()
                .filter(|outcome| outcome.interrupted_preparation)
            {
                let task_id = outcome.record.worktree_id;
                if recoverable_goal_task_ids.contains(&task_id) {
                    continue;
                }
                let error = outcome.record.last_error.unwrap_or_else(|| {
                    "Executor restarted during Worktree preparation; runtime was not resumed"
                        .to_owned()
                });
                let error = AppIpcError::new("executor_restarted", error);
                if store
                    .update_task(&task_id, |link| {
                        apply_local_task_failure(link, &error);
                    })
                    .is_some()
                {
                    failed_task_ids.insert(task_id);
                }
            }
            Ok::<Vec<String>, String>(failed_task_ids.into_iter().collect())
        })
        .await;
        match result {
            Ok(Ok(failed_task_ids)) => {
                for task_id in failed_task_ids {
                    log_executor_event(
                        "interrupted worktree task reconciled without runtime restart",
                        &[("local_task_id", task_id)],
                    );
                }
                let _operation = self.turn_queue_operation.lock().await;
                let remaining_queued_turns = self
                    .turn_scheduler
                    .lock()
                    .expect("runtime turn scheduler lock should not be poisoned")
                    .queued_turns
                    .snapshot_with_seq();
                if let Err(error) = self
                    .persist_turn_queue(remaining_queued_turns, None, &[])
                    .await
                {
                    log_executor_event(
                        "runtime turn queue reconciliation persistence failed",
                        &[("error", error.message)],
                    );
                    reconciliation.last_attempt = Some(Instant::now());
                    return false;
                }
                reconciliation.completed = true;
                true
            }
            Ok(Err(error)) => {
                log_executor_event(
                    "worktree startup reconciliation failed",
                    &[("error", error)],
                );
                reconciliation.last_attempt = Some(Instant::now());
                false
            }
            Err(error) => {
                log_executor_event(
                    "worktree startup reconciliation worker failed",
                    &[("error", error.to_string())],
                );
                reconciliation.last_attempt = Some(Instant::now());
                false
            }
        }
    }

    pub(super) async fn register_harness_context(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let request = harness_context::parse_registration_payload(payload)
            .map_err(|error| AppIpcError::new("invalid_request", error))?;
        let loopback = executor_loopback_base_url().ok_or_else(|| {
            AppIpcError::new(
                "runtime_unavailable",
                "Executor HTTP server is not available",
            )
        })?;
        let token =
            harness_context::register_harness_context(&request.scope, request.user, request.model);
        Ok(json!({
            "token": token,
            "baseUrl": format!("{loopback}/v1/harness-context/{token}")
        }))
    }

    pub(super) async fn unregister_harness_context(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let token = string_field(&payload, "token")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("invalid_request", "token is required"))?;
        harness_context::unregister_harness_context(&token);
        Ok(json!({"unregistered": true}))
    }

    pub(super) async fn get_runtime_capacity(&self) -> Result<Value, AppIpcError> {
        let scheduler = self
            .turn_scheduler
            .lock()
            .expect("runtime turn scheduler lock should not be poisoned");
        let ids = scheduler.active_task_ids.keys().collect::<Vec<_>>();
        let mut result = serde_json::to_value(&scheduler.settings).expect("settings serialize");
        result.as_object_mut().expect("settings object").extend(
            json!({
                "limit": scheduler.settings.total_limit(),
                "active": ids.len(),
                "active_task_ids": ids,
                "queued": scheduler.queued_turns.len(),
                "categories": scheduler.capacity_by_kind(),
            })
            .as_object()
            .expect("capacity object")
            .clone(),
        );
        Ok(result)
    }

    pub(super) async fn get_runtime_settings(&self) -> Result<Value, AppIpcError> {
        let scheduler = self
            .turn_scheduler
            .lock()
            .expect("runtime scheduler poisoned");
        Ok(serde_json::to_value(&scheduler.settings).expect("settings serialize"))
    }

    pub(super) async fn update_runtime_settings(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate("runtime-settings");
        let _guard = gate.lock().await;
        let mut settings = self
            .turn_scheduler
            .lock()
            .expect("runtime scheduler poisoned")
            .settings
            .clone();
        let mut changed = false;
        for (camel, snake, target) in [
            (
                "maxConcurrentTasks",
                "max_concurrent_tasks",
                &mut settings.max_concurrent_tasks,
            ),
            (
                "maxConcurrentStandInTasks",
                "max_concurrent_stand_in_tasks",
                &mut settings.max_concurrent_stand_in_tasks,
            ),
            (
                "maxConcurrentAgentTasks",
                "max_concurrent_agent_tasks",
                &mut settings.max_concurrent_agent_tasks,
            ),
        ] {
            if let Some(value) = payload.get(camel).or_else(|| payload.get(snake)) {
                let limit = value.as_u64().filter(|limit| (MIN_MAX_CONCURRENT_TASKS as u64..=MAX_MAX_CONCURRENT_TASKS as u64).contains(limit))
                    .ok_or_else(|| AppIpcError::new("bad_request", format!("{camel} must be between {MIN_MAX_CONCURRENT_TASKS} and {MAX_MAX_CONCURRENT_TASKS}")))?;
                *target = limit as usize;
                changed = true;
            }
        }
        if !changed {
            return Err(AppIpcError::new(
                "bad_request",
                "At least one concurrency setting is required",
            ));
        }
        write_runtime_settings(&settings)?;
        let result = serde_json::to_value(&settings).expect("settings serialize");
        self.update_concurrency_settings(settings).await;
        Ok(result)
    }

    pub(super) async fn search_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let root = string_field(&payload, "root")
            .ok_or_else(|| AppIpcError::new("bad_request", "root is required"))?;
        let query = string_field(&payload, "query").unwrap_or_default();
        if query.trim().is_empty() {
            return Ok(json!({ "files": [] }));
        }

        let root = fs::canonicalize(&root)
            .map_err(|error| AppIpcError::new("invalid_workspace_root", error.to_string()))?;
        if !root.is_dir() {
            return Err(AppIpcError::new(
                "invalid_workspace_root",
                "Workspace search root is not a directory",
            ));
        }
        if !self.workspace_search_root_is_allowed(&root) {
            return Err(AppIpcError::new(
                "invalid_workspace_root",
                "Workspace search root has not been opened",
            ));
        }

        self.search_workspace_at_root(&root, &payload).await
    }

    pub(super) async fn search_workspace_at_root(
        &self,
        root: &Path,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let query = string_field(payload, "query").unwrap_or_default();
        if query.trim().is_empty() {
            return Ok(json!({ "files": [] }));
        }

        let cancellation_token = string_field(payload, "cancellationToken")
            .or_else(|| string_field(payload, "cancellation_token"));
        let response = self
            .codex_app_server
            .request(
                "fuzzyFileSearch",
                json!({
                    "query": query,
                    "roots": [root.to_string_lossy()],
                    "cancellationToken": cancellation_token,
                }),
            )
            .await
            .map_err(|error| AppIpcError::new("workspace_search_failed", error))?;
        let mut files = response
            .get("files")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        json!({
                            "root": item.get("root").cloned().unwrap_or(Value::Null),
                            "path": item.get("path").cloned().unwrap_or(Value::Null),
                            "fileName": item.get("file_name").cloned().unwrap_or(Value::Null),
                            "matchType": item.get("match_type").cloned().unwrap_or(Value::Null),
                            "score": item.get("score").cloned().unwrap_or(Value::Null),
                            "indices": item.get("indices").cloned().unwrap_or(Value::Null),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if files.is_empty() {
            let fallback_root = root.to_path_buf();
            let fallback_query = query.clone();
            files = tokio::task::spawn_blocking(move || {
                search_workspace_without_parent_ignores(&fallback_root, &fallback_query)
            })
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "workspace_search_failed",
                    format!("Workspace fallback search task failed: {error}"),
                )
            })?;
        }
        Ok(json!({ "files": files }))
    }

    pub(super) fn workspace_search_root_is_allowed(&self, root: &Path) -> bool {
        if self
            .opened_workspace_roots
            .lock()
            .map(|roots| {
                roots
                    .iter()
                    .any(|allowed| root == allowed || root.starts_with(allowed))
            })
            .unwrap_or(false)
        {
            return true;
        }
        let project_index = CodexGlobalProjectIndex::load();
        let project_paths = project_index
            .projects()
            .iter()
            .map(|project| project.workspace_path.as_str());
        let task_paths = self
            .store
            .list_public_catalog_task_summaries(|_| true)
            .unwrap_or_default()
            .into_iter()
            .map(|task| task.workspace_path)
            .collect::<Vec<_>>();

        project_paths
            .chain(task_paths.iter().map(String::as_str))
            .filter_map(|path| fs::canonicalize(path).ok())
            .any(|allowed| root == allowed || root.starts_with(&allowed))
    }

    pub(super) async fn get_worktree_capabilities(&self) -> Result<Value, AppIpcError> {
        Ok(json!({
            "success": true,
            "deviceId": self.device_id,
            "runtimeWorktrees": self.worktrees.capabilities(),
        }))
    }

    pub(super) async fn preflight_worktree(&self, payload: Value) -> Result<Value, AppIpcError> {
        let source_path = string_field(&payload, "sourcePath")
            .or_else(|| string_field(&payload, "source_path"))
            .ok_or_else(|| AppIpcError::new("bad_request", "sourcePath is required"))?;
        let git_ref = string_field(&payload, "ref")
            .or_else(|| string_field(&payload, "gitRef"))
            .or_else(|| string_field(&payload, "git_ref"));
        let include_branches =
            payload.get("includeBranches").and_then(Value::as_bool) == Some(true);
        let worktrees = self.worktrees.clone();
        let (preflight, branches, current_branch) = tokio::task::spawn_blocking(move || {
            let source = Path::new(&source_path);
            let preflight = worktrees.preflight(source, git_ref.as_deref());
            let current_branch = if preflight.git_repository {
                worktrees
                    .current_branch(source)
                    .map_err(|error| AppIpcError::new("worktree_branch_read_failed", error))?
            } else {
                None
            };
            let branches = if include_branches && preflight.git_repository {
                Some(
                    worktrees
                        .list_branches(source)
                        .map_err(|error| AppIpcError::new("worktree_branch_read_failed", error))?,
                )
            } else {
                None
            };
            Ok::<_, AppIpcError>((preflight, branches, current_branch))
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "worktree_preflight_failed",
                format!("Worktree preflight task failed: {error}"),
            )
        })??;
        let mut value = serde_json::to_value(preflight)
            .map_err(|error| AppIpcError::new("worktree_preflight_failed", error.to_string()))?;
        value["success"] = Value::Bool(true);
        value["deviceId"] = Value::String(self.device_id.clone());
        value["currentBranch"] = json!(current_branch);
        if let Some(branches) = branches {
            value["branches"] = json!(branches);
        }
        Ok(value)
    }

    pub(super) async fn get_worktree_settings(&self) -> Result<Value, AppIpcError> {
        let worktrees = self.worktrees.clone();
        let settings = tokio::task::spawn_blocking(move || worktrees.settings())
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_settings_failed",
                    format!("Worktree settings task failed: {error}"),
                )
            })?;
        let mut value = serde_json::to_value(settings)
            .map_err(|error| AppIpcError::new("worktree_settings_failed", error.to_string()))?;
        value["deviceId"] = Value::String(self.device_id.clone());
        Ok(value)
    }

    pub(super) async fn update_worktree_settings(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let patch = serde_json::from_value::<WorktreeSettingsPatch>(payload)
            .map_err(|error| AppIpcError::new("invalid_worktree_settings", error.to_string()))?;
        let worktrees = self.worktrees.clone();
        let settings = tokio::task::spawn_blocking(move || worktrees.update_settings(patch))
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_settings_failed",
                    format!("Worktree settings task failed: {error}"),
                )
            })?
            .map_err(|error| AppIpcError::new("worktree_settings_failed", error))?;
        self.schedule_worktree_prune();
        let mut value = serde_json::to_value(settings)
            .map_err(|error| AppIpcError::new("worktree_settings_failed", error.to_string()))?;
        value["deviceId"] = Value::String(self.device_id.clone());
        Ok(value)
    }

    pub(super) async fn prepare_worktree(&self, payload: Value) -> Result<Value, AppIpcError> {
        let source_path = string_field(&payload, "sourcePath")
            .or_else(|| string_field(&payload, "source_path"))
            .ok_or_else(|| AppIpcError::new("bad_request", "sourcePath is required"))?;
        let worktree_id = string_field(&payload, "worktreeId")
            .or_else(|| string_field(&payload, "worktree_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "worktreeId is required"))?;
        let git_ref = string_field(&payload, "ref");
        let permanent = payload
            .get("permanent")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let worktrees = self.worktrees.clone();
        let record = tokio::task::spawn_blocking(move || {
            worktrees.prepare(
                Path::new(&source_path),
                &worktree_id,
                git_ref.as_deref(),
                permanent,
            )
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "worktree_prepare_failed",
                format!("Worktree preparation task failed: {error}"),
            )
        })?
        .map_err(|error| AppIpcError::new(worktree_error_code(&error), error))?;
        self.schedule_worktree_prune();
        Ok(json!({
            "success": true,
            "deviceId": self.device_id,
            "worktree": record,
            "path": record.path,
        }))
    }

    pub(super) fn schedule_worktree_prune(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Ok(wake) = self.worktree_cleanup_wake.lock() else {
            return;
        };
        if wake.receiver_count() == 0 {
            runtime.spawn(Self::run_worktree_cleanup(
                self.worktrees.clone(),
                self.store.clone(),
                wake.subscribe(),
            ));
        }
        wake.send_replace(());
    }

    async fn run_worktree_cleanup(
        worktrees: WorktreeManager,
        store: RuntimeWorkStore,
        mut wake: watch::Receiver<()>,
    ) {
        let mut next_due = None;
        loop {
            let Some(due) = next_due else {
                if wake.changed().await.is_err() {
                    return;
                }
                next_due = Some(tokio::time::Instant::now() + WORKTREE_AUTO_CLEANUP_IDLE_DELAY);
                continue;
            };
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(due) => {}
                result = wake.changed() => {
                    if result.is_err() {
                        return;
                    }
                    let requested = tokio::time::Instant::now() + WORKTREE_AUTO_CLEANUP_IDLE_DELAY;
                    next_due = Some(due.min(requested));
                    continue;
                }
            }

            let worktrees = worktrees.clone();
            let store = store.clone();
            let result = tokio::task::spawn_blocking(move || {
                let tasks = store.list_task_summaries(true);
                worktrees.prune_auto_batch(&tasks, &store)
            })
            .await;
            let delay = match result {
                Ok(Ok(batch)) => {
                    let had_errors = !batch.errors.is_empty();
                    for error in batch.errors {
                        log_executor_event(
                            "automatic worktree cleanup could not remove a candidate",
                            &[("error", error)],
                        );
                    }
                    if !batch.removed.is_empty() {
                        Some(WORKTREE_AUTO_CLEANUP_BATCH_DELAY)
                    } else if had_errors {
                        Some(WORKTREE_AUTO_CLEANUP_ERROR_DELAY)
                    } else {
                        batch.next_snapshot_expiration
                    }
                }
                Ok(Err(error)) => {
                    log_executor_event("automatic worktree cleanup failed", &[("error", error)]);
                    Some(WORKTREE_AUTO_CLEANUP_ERROR_DELAY)
                }
                Err(error) => {
                    log_executor_event(
                        "automatic worktree cleanup worker failed",
                        &[("error", error.to_string())],
                    );
                    return;
                }
            };
            next_due = delay.map(|delay| tokio::time::Instant::now() + delay);
        }
    }

    pub(super) async fn list_worktrees(&self) -> Result<Value, AppIpcError> {
        let worktrees = self.worktrees.clone();
        let store = self.store.clone();
        let entries = tokio::task::spawn_blocking(move || {
            let tasks = store
                .list_public_catalog_task_summaries(|_| true)
                .map_err(|error| error.to_string())?;
            worktrees.list(&tasks)
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "worktree_list_failed",
                format!("Worktree list task failed: {error}"),
            )
        })?
        .map_err(|error| AppIpcError::new("worktree_list_failed", error))?;
        let items = entries
            .into_iter()
            .map(|(record, tasks)| {
                json!({
                    "deviceId": self.device_id,
                    "worktreeId": record.worktree_id,
                    "path": record.path,
                    "repositoryName": record.repository_name,
                    "sourcePath": record.source_path,
                    "createdAt": record.created_at,
                    "updatedAt": record.updated_at,
                    "state": record.state,
                    "snapshotAt": record.snapshot_at,
                    "lastError": record.last_error,
                    "conversations": tasks.into_iter().map(|task| json!({
                        "deviceId": self.device_id,
                        "taskId": task.local_task_id,
                        "threadId": task.thread_id,
                        "workspacePath": task.workspace_path,
                        "title": task.title,
                        "status": task.status,
                        "running": task.running,
                        "updatedAt": task.updated_at,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({"success": true, "deviceId": self.device_id, "items": items}))
    }

    pub(super) async fn delete_worktree(&self, payload: Value) -> Result<Value, AppIpcError> {
        let path = string_field(&payload, "path")
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let preserve_snapshot = bool_field(&payload, "preserveSnapshot")
            .or_else(|| bool_field(&payload, "preserve_snapshot"))
            .unwrap_or(true);
        let store = self.store.clone();
        let linked_path = normalize_workspace_path(&path);
        let linked = tokio::task::spawn_blocking(move || {
            store.workspace_task_summaries(&linked_path, |task| {
                task.references_worktree_path(&linked_path)
            })
        })
        .await
        .map_err(|error| {
            AppIpcError::new(
                "worktree_list_failed",
                format!("Worktree task lookup failed: {error}"),
            )
        })?;
        for task in linked.iter().filter(|task| task.status != "archived") {
            let result = self
                .archive_task(
                    json!({"taskId": task.local_task_id, "workspacePath": task.workspace_path}),
                )
                .await?;
            if result["accepted"] != true {
                return Err(AppIpcError::new(
                    "worktree_archive_failed",
                    result
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Failed to archive linked task"),
                ));
            }
        }
        let worktrees = self.worktrees.clone();
        let delete_path = PathBuf::from(&path);
        let record =
            tokio::task::spawn_blocking(move || worktrees.delete(&delete_path, preserve_snapshot))
                .await
                .map_err(|error| {
                    AppIpcError::new(
                        "worktree_delete_failed",
                        format!("Worktree deletion task failed: {error}"),
                    )
                })?
                .map_err(|error| AppIpcError::new("worktree_delete_failed", error))?;
        Ok(json!({
            "success": true,
            "deviceId": self.device_id,
            "worktree": record,
            "archivedTaskCount": linked.iter().filter(|task| task.status != "archived").count(),
        }))
    }

    pub(super) async fn apply_issue_worktree_cleanup(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        if string_field(&payload, "action").as_deref() == Some("retain") {
            return Ok(json!({"success": true, "released": []}));
        }
        let task_ids = payload
            .get("runtime_task_ids")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .map(str::to_owned)
                    .collect::<HashSet<_>>()
            })
            .unwrap_or_default();
        self.cleanup_worktrees_for_tasks(task_ids, None).await
    }

    pub(super) async fn cleanup_worktrees_for_tasks(
        &self,
        task_ids: HashSet<String>,
        archived_workspace: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        if task_ids.is_empty() {
            return Ok(json!({"success": true, "released": []}));
        }

        let worktrees = self.worktrees.clone();
        let include_unlinked_worktrees = archived_workspace.is_none();
        let entries = if let Some(path) = archived_workspace {
            let mut candidate_paths = Vec::new();
            let mut seen_candidate_keys = HashSet::new();
            for task_id in &task_ids {
                if let Some(link) = self.store.read_task(task_id, Clone::clone) {
                    if link.running {
                        return Err(AppIpcError::new(
                            "workspace_cleanup_busy",
                            "A linked Runtime task is still running",
                        ));
                    }
                    for associated in link.associated_worktree_paths() {
                        if seen_candidate_keys.insert(
                            crate::runtime_work::worktrees::association_path_key(&associated),
                        ) {
                            candidate_paths.push(associated);
                        }
                    }
                }
            }
            if seen_candidate_keys
                .insert(crate::runtime_work::worktrees::association_path_key(path))
            {
                candidate_paths.push(path.to_owned());
            }
            let records = tokio::task::spawn_blocking(move || {
                worktrees.worktrees_for_cleanup(&candidate_paths)
            })
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_list_failed",
                    format!("Worktree cleanup lookup failed: {error}"),
                )
            })?
            .map_err(|error| AppIpcError::new("worktree_list_failed", error))?;
            let mut resolved = Vec::with_capacity(records.len());
            for record in records {
                let linked = self.store.workspace_task_summaries(&record.path, |task| {
                    task.references_worktree_path(&record.path)
                });
                if linked
                    .iter()
                    .any(|task| task_ids.contains(&task.local_task_id) && task.running)
                {
                    return Err(AppIpcError::new(
                        "workspace_cleanup_busy",
                        "A linked Runtime task is still running",
                    ));
                }
                resolved.push((record, linked));
            }
            resolved
        } else {
            let tasks = self.store.list_task_summaries(true);
            if tasks
                .iter()
                .any(|task| task_ids.contains(&task.local_task_id) && task.running)
            {
                return Err(AppIpcError::new(
                    "workspace_cleanup_busy",
                    "A linked Runtime task is still running",
                ));
            }
            tokio::task::spawn_blocking(move || worktrees.list(&tasks))
                .await
                .map_err(|error| {
                    AppIpcError::new(
                        "worktree_list_failed",
                        format!("Worktree cleanup lookup failed: {error}"),
                    )
                })?
                .map_err(|error| AppIpcError::new("worktree_list_failed", error))?
        };
        let mut released = Vec::new();
        let mut shared = Vec::new();
        for (record, linked) in entries.into_iter().filter(|(record, linked)| {
            (include_unlinked_worktrees && task_ids.contains(&record.worktree_id))
                || linked
                    .iter()
                    .any(|task| task_ids.contains(&task.local_task_id))
        }) {
            if linked
                .iter()
                .any(|task| task.status != "archived" && !task_ids.contains(&task.local_task_id))
            {
                shared.push(record.path);
                continue;
            }
            let path = record.path;
            self.delete_worktree(json!({
                "path": path,
                "preserveSnapshot": true,
            }))
            .await?;
            released.push(path);
        }
        Ok(json!({
            "success": true,
            "released": released,
            "shared": shared,
        }))
    }

    pub(super) async fn restore_worktree(&self, payload: Value) -> Result<Value, AppIpcError> {
        let path = string_field(&payload, "path")
            .or_else(|| workspace_path(&payload))
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let worktrees = self.worktrees.clone();
        let restore_path = PathBuf::from(path);
        let record = tokio::task::spawn_blocking(move || worktrees.restore(&restore_path))
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_restore_failed",
                    format!("Worktree restore task failed: {error}"),
                )
            })?
            .map_err(|error| AppIpcError::new("worktree_restore_failed", error))?;
        Ok(json!({"success": true, "deviceId": self.device_id, "worktree": record}))
    }

    pub(super) async fn prune_worktrees(&self) -> Result<Value, AppIpcError> {
        let worktrees = self.worktrees.clone();
        let store = self.store.clone();
        let removed = tokio::task::spawn_blocking(move || worktrees.prune(&store))
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_prune_failed",
                    format!("Worktree prune task failed: {error}"),
                )
            })?
            .map_err(|error| AppIpcError::new("worktree_prune_failed", error))?;
        self.schedule_worktree_prune();
        Ok(json!({"success": true, "deviceId": self.device_id, "removed": removed}))
    }

    pub(super) async fn get_keybindings(&self) -> Result<Value, AppIpcError> {
        let path = runtime_work_dir().join("keybindings.json");
        let Ok(content) = fs::read_to_string(&path) else {
            return Ok(json!({ "keybindings": [] }));
        };
        let keybindings = serde_json::from_str::<Value>(&content).map_err(|error| {
            AppIpcError::new(
                "invalid_keybindings",
                format!("Failed to parse {}: {error}", path.display()),
            )
        })?;
        if !keybindings.is_array() {
            return Err(AppIpcError::new(
                "invalid_keybindings",
                "keybindings.json must contain an array",
            ));
        }
        Ok(json!({ "keybindings": keybindings }))
    }

    pub(super) async fn get_codex_stream_debug(&self) -> Result<Value, AppIpcError> {
        Ok(json!({ "enabled": codex_stream_debug_enabled() }))
    }

    pub(super) async fn register_harness_proxy(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let scope = string_field(&payload, "scope")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("invalid_request", "scope is required"))?;
        let upstream = payload
            .get("upstream")
            .cloned()
            .ok_or_else(|| AppIpcError::new("invalid_request", "upstream is required"))
            .and_then(|value| {
                serde_json::from_value::<local_model_proxy::LocalModelProxyUpstream>(value).map_err(
                    |error| {
                        AppIpcError::new(
                            "invalid_request",
                            format!("Invalid harness proxy upstream: {error}"),
                        )
                    },
                )
            })?;
        let loopback = local_model_proxy::shared_model_proxy_url().map_err(|_| {
            AppIpcError::new(
                "runtime_unavailable",
                "The local model proxy is not available",
            )
        })?;
        let token = local_model_proxy::register_harness(&scope, upstream);
        Ok(json!({
            "token": token,
            "baseUrl": format!("{loopback}/v1/harness-router/{token}")
        }))
    }

    pub(super) async fn unregister_harness_proxy(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let token = string_field(&payload, "token")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("invalid_request", "token is required"))?;
        local_model_proxy::unregister_harness(&token);
        Ok(json!({"unregistered": true}))
    }

    /// Registers a local decision route for one Smart App scope.
    ///
    /// The backend owns the model catalog and provider configuration. A caller
    /// only supplies scope and can never redirect or widen the route.
    pub(super) async fn register_decision_proxy(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let loopback = executor_loopback_base_url();
        self.decision_proxy_launch(payload, loopback.as_deref())
    }

    /// Test seam: exercises the launch payload without a bound HTTP server.
    #[cfg(test)]
    pub(super) fn register_decision_proxy_at(
        &self,
        payload: Value,
        loopback: &str,
    ) -> Result<Value, AppIpcError> {
        self.decision_proxy_launch(payload, Some(loopback))
    }

    fn decision_proxy_launch(
        &self,
        payload: Value,
        loopback: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        for forbidden in DECISION_PROXY_REGISTER_FORBIDDEN_FIELDS {
            if payload.get(*forbidden).is_some() {
                return Err(AppIpcError::new(
                    "invalid_request",
                    format!("{forbidden} must not be provided by the caller"),
                ));
            }
        }
        let scope = string_field(&payload, "scope")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("invalid_request", "scope is required"))?;
        let Some(loopback) = loopback else {
            return Err(AppIpcError::new(
                "runtime_unavailable",
                "Executor HTTP server is not available",
            ));
        };
        // Each request uses the current login snapshot to access the backend.
        let token = local_decision_proxy::register(&scope, Arc::clone(&self.backend_connection));
        Ok(json!({
            "token": token,
            "baseUrl": format!("{loopback}{DECISION_PROXY_ROUTE_PREFIX}/{token}"),
            "protocolVersion": DECISION_PROXY_PROTOCOL_VERSION,
        }))
    }

    pub(super) async fn unregister_decision_proxy(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let token = string_field(&payload, "token")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("invalid_request", "token is required"))?;
        local_decision_proxy::unregister(&token);
        Ok(json!({"unregistered": true}))
    }

    pub(super) async fn write_custom_codex_catalog(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let entries = payload
            .get("models")
            .and_then(Value::as_array)
            .ok_or_else(|| AppIpcError::new("invalid_request", "models must be an array"))?;
        let models = crate::server::codex_model_catalog::write_custom_models(entries)
            .map_err(|error| AppIpcError::new("invalid_model_catalog", error))?;
        let already_loaded = if payload["checkLoaded"] == true {
            match crate::server::codex_model_catalog::catalog_inputs_revision(&models) {
                Ok(revision) => {
                    self.codex_app_server
                        .has_loaded_catalog_inputs_revision(revision)
                        .await
                        // An override save may publish while the process state lock is pending.
                        && crate::server::codex_model_catalog::catalog_inputs_revision(&models)
                            .is_ok_and(|current| current == revision)
                }
                Err(error) => {
                    log_executor_event(
                        "codex model catalog revision unavailable",
                        &[("error", error)],
                    );
                    false
                }
            }
        } else {
            false
        };
        Ok(json!({"saved": true, "modelCount": models.len(), "alreadyLoaded": already_loaded}))
    }

    pub(super) async fn restart_codex_app_server(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let mut expected_models = crate::server::codex_model_catalog::custom_model_slugs();
        // A settings edit can change a built-in model without adding a custom model.
        if let Some(model) = string_field(&payload, "catalogModelId") {
            expected_models.push(model);
        }
        self.restart_codex_app_server_with_expected_models(payload, expected_models)
            .await
    }

    pub(super) async fn restart_codex_app_server_with_expected_models(
        &self,
        payload: Value,
        expected_models: Vec<String>,
    ) -> Result<Value, AppIpcError> {
        let _restart_guard = codex_app_server_restart_gate().write().await;
        let active_task_count = self.current_codex_turn_count();
        let force = bool_field(&payload, "force").unwrap_or(false);
        let if_idle = bool_field(&payload, "ifIdle").unwrap_or(false);
        let background_terminal_count = self.background_terminal_count();
        if (active_task_count > 0 || background_terminal_count > 0) && if_idle && !force {
            return Ok(json!({
                "restarted": false,
                "requiresConfirmation": true,
                "activeTaskCount": active_task_count,
                "backgroundTerminalCount": background_terminal_count,
                "pendingRequestCount": 0,
            }));
        }
        if payload.get("proxyUrl").is_some() || payload.get("proxy_url").is_some() {
            let proxy_url = optional_proxy_url(&payload)?;
            self.configure_codex_runtime_proxy(proxy_url, true)
                .await
                .map_err(|error| AppIpcError::new("codex_runtime_config_update_failed", error))?;
        }
        if if_idle && !force {
            match self.codex_app_server.restart_if_idle().await {
                Ok(()) => {}
                Err((active_turn_count, pending_request_count)) => {
                    return Ok(json!({
                        "restarted": false,
                        "requiresConfirmation": true,
                        "activeTaskCount": active_task_count.max(active_turn_count),
                        "pendingRequestCount": pending_request_count,
                    }));
                }
            }
        } else {
            self.codex_app_server.restart().await;
        }
        crate::server::codex_model_catalog::invalidate_models_cache()
            .map_err(|error| AppIpcError::new("codex_cache_invalidation_failed", error))?;
        if !expected_models.is_empty() {
            let mut loaded = false;
            for _ in 0..20 {
                let response = self
                    .codex_app_server
                    .request("model/list", json!({"includeHidden": true}))
                    .await
                    .map_err(|error| AppIpcError::new("codex_restart_failed", error))?;
                let available = response
                    .get("data")
                    .and_then(Value::as_array)
                    .map(|models| {
                        let known_ids: HashSet<_> = models
                            .iter()
                            .filter_map(|model| model["id"].as_str())
                            .collect();
                        expected_models
                            .iter()
                            .all(|expected| known_ids.contains(expected.as_str()))
                    })
                    .unwrap_or(false);
                if available {
                    loaded = true;
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
            if !loaded {
                return Err(AppIpcError::new(
                    "codex_catalog_not_loaded",
                    "Codex restarted but did not expose the requested catalog models",
                ));
            }
        }
        Ok(json!({
            "restarted": true,
            "requiresConfirmation": false,
            "activeTaskCount": active_task_count,
            "pendingRequestCount": 0,
        }))
    }

    pub(super) async fn set_codex_stream_debug(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let Some(enabled) = bool_field(&payload, "enabled") else {
            return Err(AppIpcError::new(
                "invalid_request",
                "enabled must be a boolean",
            ));
        };
        set_codex_stream_debug_enabled(enabled);
        Ok(json!({ "enabled": codex_stream_debug_enabled() }))
    }

    pub(super) async fn update_keybindings(&self, payload: Value) -> Result<Value, AppIpcError> {
        let Some(keybindings) = payload.get("keybindings").cloned() else {
            return Err(AppIpcError::new(
                "invalid_request",
                "Missing keybindings array",
            ));
        };
        if !keybindings.is_array() {
            return Err(AppIpcError::new(
                "invalid_request",
                "keybindings must be an array",
            ));
        }

        let path = runtime_work_dir().join("keybindings.json");
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                AppIpcError::new(
                    "keybindings_write_failed",
                    format!("Failed to create {}: {error}", parent.display()),
                )
            })?;
        }
        let payload = serde_json::to_vec_pretty(&keybindings).map_err(|error| {
            AppIpcError::new(
                "keybindings_write_failed",
                format!("Failed to serialize keybindings: {error}"),
            )
        })?;
        fs::write(&path, payload).map_err(|error| {
            AppIpcError::new(
                "keybindings_write_failed",
                format!("Failed to write {}: {error}", path.display()),
            )
        })?;
        Ok(json!({ "keybindings": keybindings }))
    }
}

fn search_workspace_without_parent_ignores(root: &Path, query: &str) -> Vec<Value> {
    let mut matches = WalkBuilder::new(root)
        .hidden(false)
        .follow_links(false)
        .parents(false)
        .require_git(false)
        .build()
        .filter_map(Result::ok)
        .filter(|entry| entry.depth() > 0)
        .filter_map(|entry| {
            let file_type = entry.file_type()?;
            if !file_type.is_file() && !file_type.is_dir() {
                return None;
            }
            let relative = entry.path().strip_prefix(root).ok()?;
            let relative_text = relative.to_string_lossy();
            let file_name = entry.file_name().to_string_lossy();
            let (score, indices) = score_workspace_search_match(&relative_text, &file_name, query)?;
            Some(json!({
                "root": root.to_string_lossy(),
                "path": relative_text,
                "fileName": file_name,
                "matchType": if file_type.is_dir() { "directory" } else { "file" },
                "score": score,
                "indices": indices,
            }))
        })
        .collect::<Vec<_>>();
    matches.sort_by(|left, right| {
        let left_score = left["score"].as_u64().unwrap_or_default();
        let right_score = right["score"].as_u64().unwrap_or_default();
        right_score.cmp(&left_score).then_with(|| {
            left["path"]
                .as_str()
                .unwrap_or_default()
                .cmp(right["path"].as_str().unwrap_or_default())
        })
    });
    matches.truncate(WORKSPACE_SEARCH_RESULT_LIMIT);
    matches
}

fn score_workspace_search_match(
    relative_path: &str,
    file_name: &str,
    query: &str,
) -> Option<(u32, Vec<u32>)> {
    let query_chars = query.to_lowercase().chars().collect::<Vec<_>>();
    if query_chars.is_empty() {
        return None;
    }
    let path_chars = relative_path.to_lowercase().chars().collect::<Vec<_>>();
    let mut indices = Vec::with_capacity(query_chars.len());
    let mut query_index = 0;
    for (path_index, path_char) in path_chars.iter().enumerate() {
        if query_chars.get(query_index) != Some(path_char) {
            continue;
        }
        indices.push(path_index as u32);
        query_index += 1;
        if query_index == query_chars.len() {
            break;
        }
    }
    if query_index != query_chars.len() {
        return None;
    }

    let normalized_name = file_name.to_lowercase();
    let normalized_query = query.to_lowercase();
    let score = if normalized_name == normalized_query {
        1_000
    } else if normalized_name.starts_with(&normalized_query) {
        900
    } else if normalized_name.contains(&normalized_query) {
        800
    } else {
        let span = indices
            .last()
            .zip(indices.first())
            .map(|(last, first)| last.saturating_sub(*first))
            .unwrap_or_default();
        500_u32.saturating_sub(span)
    };
    Some((score, indices))
}

fn runtime_settings_path() -> PathBuf {
    runtime_work_dir().join("settings.json")
}

pub(super) fn read_runtime_settings() -> RuntimeSettings {
    let path = runtime_settings_path();
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return RuntimeSettings::default();
        }
        Err(error) => {
            log_executor_event(
                "runtime settings read failed",
                &[
                    ("path", path.display().to_string()),
                    ("error", error.to_string()),
                ],
            );
            return RuntimeSettings::default();
        }
    };
    let settings = match serde_json::from_str::<RuntimeSettings>(&content) {
        Ok(settings) => settings,
        Err(error) => {
            log_executor_event(
                "runtime settings parse failed",
                &[
                    ("path", path.display().to_string()),
                    ("error", error.to_string()),
                ],
            );
            return RuntimeSettings::default();
        }
    };
    settings
}

fn write_runtime_settings(settings: &RuntimeSettings) -> Result<(), AppIpcError> {
    let path = runtime_settings_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            AppIpcError::new(
                "runtime_settings_failed",
                format!("Failed to create {}: {error}", parent.display()),
            )
        })?;
    }
    let payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| AppIpcError::new("runtime_settings_failed", error.to_string()))?;
    fs::write(&path, payload).map_err(|error| {
        AppIpcError::new(
            "runtime_settings_failed",
            format!("Failed to write {}: {error}", path.display()),
        )
    })
}

pub(super) fn optional_proxy_url(payload: &Value) -> Result<Option<String>, AppIpcError> {
    let Some(value) = payload.get("proxyUrl").or_else(|| payload.get("proxy_url")) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let proxy_url = value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            AppIpcError::new("invalid_proxy_url", "proxyUrl must be a string or null")
        })?;
    let parsed = url::Url::parse(proxy_url)
        .map_err(|_| AppIpcError::new("invalid_proxy_url", "proxyUrl must be a valid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5")
        || parsed.host_str().is_none()
        || parsed.port().is_none()
    {
        return Err(AppIpcError::new(
            "invalid_proxy_url",
            "proxyUrl must use http, https, or socks5 and include host and port",
        ));
    }
    Ok(Some(proxy_url.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn handler_uses_the_frozen_manager_storage_capability_and_gate() {
        let root = tempfile::tempdir().expect("temporary runtime work directory");
        let mut handler = RuntimeWorkRpcHandler::new("device-cloud", "/bin/false");
        handler.worktrees = WorktreeManager::new_for_device_with_storage(
            root.path().join("worktrees.json"),
            "device-cloud",
            false,
        );

        let capabilities = handler.get_worktree_capabilities().await.unwrap();
        let preflight = handler
            .preflight_worktree(json!({"sourcePath": root.path().join("source")}))
            .await
            .unwrap();
        let prepare_error = handler
            .prepare_worktree(json!({
                "sourcePath": root.path().join("source"),
                "worktreeId": "task-1",
            }))
            .await
            .unwrap_err();

        assert_eq!(
            capabilities["runtimeWorktrees"]["persistentStorageVerified"],
            false
        );
        assert_eq!(preflight["supported"], false);
        assert_eq!(
            preflight["errorCode"],
            "worktree_persistent_storage_unverified"
        );
        assert_eq!(prepare_error.code, "worktree_persistent_storage_unverified");
    }

    #[tokio::test]
    async fn issue_cleanup_defers_while_a_linked_runtime_task_is_running() {
        let root = tempfile::tempdir().expect("temporary runtime work directory");
        let mut handler = RuntimeWorkRpcHandler::new("device-cloud", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
        let mut task = RuntimeTaskLink::new_pending(
            "runtime-task-1".to_owned(),
            root.path().join("workspace").display().to_string(),
            "Running task".to_owned(),
        );
        task.running = true;
        handler.store.upsert_task(task);

        let error = handler
            .apply_issue_worktree_cleanup(json!({
                "action": "release",
                "runtime_task_ids": ["runtime-task-1"],
            }))
            .await
            .unwrap_err();

        assert_eq!(error.code, "workspace_cleanup_busy");
    }

    #[tokio::test]
    async fn reopened_issue_cleanup_is_acknowledged_without_touching_worktrees() {
        let handler = RuntimeWorkRpcHandler::new("device-cloud", "/bin/false");

        let result = handler
            .apply_issue_worktree_cleanup(json!({
                "action": "retain",
                "runtime_task_ids": ["runtime-task-1"],
            }))
            .await
            .unwrap();

        assert_eq!(result, json!({"success": true, "released": []}));
    }

    #[test]
    fn workspace_fallback_search_ignores_parent_gitignore_boundary() {
        let repository = tempfile::tempdir().expect("temporary repository");
        fs::create_dir(repository.path().join(".git")).expect("git marker");
        fs::write(repository.path().join(".gitignore"), "workspace/\n").expect("parent gitignore");
        let workspace = repository.path().join("workspace");
        fs::create_dir_all(workspace.join("cloud-context-folder")).expect("workspace folder");
        fs::write(
            workspace.join("cloud-context-folder/nested.txt"),
            "context\n",
        )
        .expect("nested context");
        fs::write(workspace.join("auth.ts"), "export const auth = true\n").expect("workspace file");

        let folder_matches =
            search_workspace_without_parent_ignores(&workspace, "cloud-context-folder");
        let file_matches = search_workspace_without_parent_ignores(&workspace, "auth");

        assert!(folder_matches.iter().any(|item| {
            item["path"] == "cloud-context-folder" && item["matchType"] == "directory"
        }));
        assert!(file_matches
            .iter()
            .any(|item| item["path"] == "auth.ts" && item["matchType"] == "file"));
    }
}
