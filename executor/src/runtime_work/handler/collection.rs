// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

mod catalog;

pub(super) type TaskSendGates = Arc<Mutex<std::collections::BTreeMap<String, Weak<TaskSendGate>>>>;

pub(in crate::runtime_work::handler) struct TaskSendGate {
    pub(super) id: String,
    registry: TaskSendGates,
    mutex: Arc<AsyncMutex<()>>,
    pub(super) prediction: AsyncMutex<()>,
    pub(super) supervisor_settings: AsyncMutex<()>,
    // Preparation can already own the send gate. Never wait for settings from it.
    pub(super) supervisor_workspace: AsyncMutex<()>,
    session_transition: AsyncMutex<()>,
    pub(super) handoff_registration: Mutex<()>,
    pub(super) codex_delivery: Mutex<()>,
    #[cfg(test)]
    pub(super) before_handoff_publish: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    pub(super) native_settled: tokio::sync::Notify,
}

impl std::ops::Deref for TaskSendGate {
    type Target = AsyncMutex<()>;

    fn deref(&self) -> &Self::Target {
        &self.mutex
    }
}

impl TaskSendGate {
    pub(super) fn try_session_transition(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, ()>, AppIpcError> {
        self.session_transition.try_lock().map_err(|_| {
            AppIpcError::new(
                "task_busy",
                "Wait for the current compaction or tool switch to finish",
            )
        })
    }

    pub(in crate::runtime_work::handler) async fn lock_owned(self: Arc<Self>) -> TaskSendGuard {
        TaskSendGuard {
            _guard: Arc::clone(&self.mutex).lock_owned().await,
            _gate: self,
        }
    }

    pub(in crate::runtime_work::handler) fn try_lock_owned(
        self: Arc<Self>,
    ) -> Result<TaskSendGuard, tokio::sync::TryLockError> {
        Ok(TaskSendGuard {
            _guard: Arc::clone(&self.mutex).try_lock_owned()?,
            _gate: self,
        })
    }
}

pub(in crate::runtime_work::handler) struct TaskSendGuard {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    _gate: Arc<TaskSendGate>,
}

impl Drop for TaskSendGate {
    fn drop(&mut self) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // A caller can replace an expired Weak while this destructor waits for the map.
        if registry
            .get(&self.id)
            .is_some_and(|entry| std::ptr::eq(entry.as_ptr(), self))
        {
            registry.remove(&self.id);
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn require_device_task_address(
        &self,
        task_id: &str,
        thread_id: Option<&str>,
    ) -> Result<(), AppIpcError> {
        if !self
            .store
            .device_catalog_address_is_public(task_id, thread_id)
            .map_err(|_| {
                AppIpcError::new("task_read_failed", "Could not read runtime task ownership")
            })?
        {
            return Err(AppIpcError::new("not_found", "runtime task was not found"));
        }
        Ok(())
    }

    pub(super) async fn archive_link_from_payload(
        &self,
        payload: &Value,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let Some(expected) = payload.get("confirmedArchive") else {
            return self.task_link_from_payload(payload, false).await;
        };
        let missing = || AppIpcError::new("not_found", "Confirmed archive task changed");
        let id = runtime_task_id(payload).ok_or_else(missing)?;
        self.require_device_task_address(&id, runtime_session_id_from_payload(payload).as_deref())?;
        if let Some(link) = self.local_task_link(&id) {
            return Ok(link);
        }
        // Catalog-only conversations use their native thread ID as the task ID.
        // Never scan the entire retained task store for each archive request.
        if expected["threadId"].as_str() != Some(&id) || !can_search_codex_catalog(payload, None) {
            return Err(missing());
        }
        self.native_archive_link(&id).await
    }

    pub(super) async fn native_archive_link(
        &self,
        id: &str,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let missing = || AppIpcError::new("not_found", "Confirmed native archive task changed");
        if !is_codex_thread_id(id) {
            return Err(missing());
        }
        let response = read_codex_thread_metadata(&self.codex_app_server, id)
            .await
            .map_err(|_| missing())?;
        let thread = &response["thread"];
        if thread["id"] != id
            || string_field(thread, "cwd").is_none()
            || thread["archived"] == true
            || thread["path"].as_str().is_some_and(|path| {
                path.split(['/', '\\'])
                    .any(|part| part == "archived_sessions")
            })
        {
            return Err(missing());
        }
        Ok(self.link_from_thread(thread, None))
    }

    pub(super) async fn task_link_from_payload(
        &self,
        payload: &Value,
        archived: bool,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let id = self.authorized_task_id(payload)?;
        let stored = self
            .local_task_link(&id)
            .or_else(|| self.local_task_by_thread_id(&id));
        self.resolve_task_link(payload, archived, id, stored).await
    }

    fn authorized_task_id(&self, payload: &Value) -> Result<String, AppIpcError> {
        let local_task_id = runtime_task_id(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &local_task_id,
            runtime_session_id_from_payload(payload).as_deref(),
        )?;
        Ok(local_task_id)
    }

    // Restore and delete load the authoritative task under the send gate.
    fn archived_task_lookup(
        &self,
        payload: &Value,
    ) -> Result<(String, Option<RuntimeTaskLink>), AppIpcError> {
        let id = self.authorized_task_id(payload)?;
        let stored = self
            .store
            .get_task_summary(&id)
            .or_else(|| self.local_task_by_thread_id(&id));
        Ok((id, stored))
    }

    pub(super) async fn archived_task_identity(
        &self,
        payload: &Value,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let (id, stored) = self.archived_task_lookup(payload)?;
        self.resolve_task_link(payload, true, id, stored).await
    }

    pub(super) async fn delete_archived_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let (id, stored) = self.archived_task_lookup(&payload)?;
        // Cleanup can retire the row before a repeated delete arrives. The
        // receipt already rules out recovery from the native catalog.
        if stored.is_none()
            && self.store.has_loaded_tombstone(&id)
            && can_search_codex_catalog(&payload, None)
        {
            let link = Self::pending_task_link(&payload, id, true)?;
            return Ok(Self::deleted_archive_failure(&link));
        }
        let link = self.resolve_task_link(&payload, true, id, stored).await?;
        Ok(self.delete_archived_link(link).await)
    }

    async fn resolve_task_link(
        &self,
        payload: &Value,
        archived: bool,
        local_task_id: String,
        stored_link: Option<RuntimeTaskLink>,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        match stored_link {
            Some(link) if (link.status == "archived") == archived => {
                log_runtime_archive_link(
                    "runtime task payload matched local link",
                    &link,
                    archived,
                );
                return Ok(link);
            }
            Some(ref link) => log_runtime_archive_link(
                "runtime task payload skipped local link status mismatch",
                link,
                archived,
            ),
            None => {}
        }

        if !can_search_codex_catalog(payload, stored_link.as_ref()) {
            return Err(AppIpcError::new("not_found", "runtime task was not found"));
        }
        for link in self.collect_links(archived).await {
            if link.local_task_id == local_task_id
                || link.thread_id.as_deref() == Some(local_task_id.as_str())
            {
                log_runtime_archive_link(
                    "runtime task payload matched collected link",
                    &link,
                    archived,
                );
                return Ok(link);
            }
        }

        Self::pending_task_link(payload, local_task_id, archived)
    }

    fn pending_task_link(
        payload: &Value,
        local_task_id: String,
        archived: bool,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let workspace_path = workspace_path(payload)
            .ok_or_else(|| AppIpcError::new("not_found", "runtime task was not found"))?;
        // A local task ID identifies Wework's persisted task record; it is not a
        // Codex thread ID. Keep this unresolved until a provider thread is known.
        let mut link =
            RuntimeTaskLink::new_pending(local_task_id.clone(), workspace_path, local_task_id);
        link.status = if archived { "archived" } else { "active" }.to_owned();
        link.running = false;
        link.continuable = !archived;
        log_runtime_archive_link("runtime task payload created pending link", &link, archived);
        Ok(link)
    }

    pub(super) async fn recover_send_task_link(
        &self,
        payload: &Value,
        local_task_id: &str,
        existing_link: Option<&RuntimeTaskLink>,
    ) -> Option<RuntimeTaskLink> {
        if existing_link
            .and_then(runtime_session_id_from_link)
            .is_some()
        {
            return existing_link.cloned();
        }
        if !can_search_codex_catalog(payload, existing_link) {
            return None;
        }

        let workspace_path = workspace_path(payload).unwrap_or_default();
        let mut workspace_matches = Vec::new();
        for link in self.collect_links(false).await {
            if link.local_task_id == local_task_id
                || link.thread_id.as_deref() == Some(local_task_id)
            {
                return Some(link);
            }

            if !workspace_path.is_empty()
                && link.workspace_path == workspace_path
                && runtime_session_id_from_link(&link).is_some()
            {
                workspace_matches.push(link);
            }
        }

        if workspace_matches.len() == 1 {
            workspace_matches.pop()
        } else {
            None
        }
    }

    pub(super) async fn thread_messages(&self, thread_id: &str) -> Vec<Value> {
        match load_codex_transcript(
            &self.codex_app_server,
            CodexTranscriptRequest {
                thread_id,
                cursor: None,
                limit: CODEX_TRANSCRIPT_PAGE_SIZE,
                direction: CodexTranscriptDirection::Descending,
                full_content: true,
                bounded_items: false,
                prefer_rollout_history: false,
                include_context_usage: false,
            },
        )
        .await
        {
            Ok(page) => transcript_messages(&page.thread, &self.device_id),
            Err(error) => {
                eprintln!("failed to read Codex app-server thread {thread_id}: {error}");
                Vec::new()
            }
        }
    }

    pub(super) async fn call_codex_thread_method(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let result = self
            .call_codex_thread_method_without_list_invalidation(method, params)
            .await;
        result
    }

    pub(super) async fn call_codex_thread_method_without_list_invalidation(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        // Archiving already detached the route. Rebinding it during deletion
        // can write a native home and invalidate the pending deletion.
        if method != "thread/delete" {
            if let Some(thread_id) = codex_stream_thread_id(&params) {
                self.register_thread_event_route_from_store(&thread_id);
            }
        }
        self.ensure_notification_router().await;
        match method {
            "thread/goal/set" | "thread/goal/clear" => {
                self.codex_app_server
                    .mutate_thread_goal(method, params)
                    .await
            }
            _ => self.codex_app_server.request(method, params).await,
        }
    }

    pub(super) fn link_from_thread(
        &self,
        thread: &Value,
        local_link: Option<RuntimeTaskLink>,
    ) -> RuntimeTaskLink {
        let local_active = local_link
            .as_ref()
            .is_some_and(|link| self.is_active_local_task(&link.local_task_id));
        let queue_position = local_link
            .as_ref()
            .and_then(|link| self.queued_local_task_position(&link.local_task_id));
        let workspace_path = local_link
            .as_ref()
            .map(|link| link.workspace_path.clone())
            .filter(|path| !path.trim().is_empty())
            .or_else(|| string_field(thread, "cwd"))
            .unwrap_or_else(|| "~/.codex".to_owned());
        let mut link =
            RuntimeTaskLink::from_thread_metadata(thread, local_link, workspace_path, local_active);
        if queue_position.is_some() {
            apply_local_execution_state(&mut link, local_active, queue_position);
        }
        if let Some(path) = string_field(thread, "path") {
            link.runtime_handle["threadPath"] = Value::String(path);
        }
        link
    }

    pub(super) fn local_task_links(&self, include_archived: bool) -> Vec<RuntimeTaskLink> {
        self.store.list_task_summaries(include_archived)
    }

    pub(super) fn local_task_link(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.store.get_task(local_task_id)
    }

    pub(super) fn archived_link_is_deleted(&self, link: &RuntimeTaskLink) -> bool {
        self.store.is_deleted_archived_task_id(&link.local_task_id)
            || link
                .thread_id
                .as_deref()
                .is_some_and(|thread_id| self.store.is_deleted_archived_task_id(thread_id))
    }

    pub(super) fn mark_archived_link_deleted(
        &self,
        link: &RuntimeTaskLink,
    ) -> std::io::Result<(Option<String>, Option<i64>)> {
        let version = self.store.mark_deleted_archived_link(link)?;
        self.discard_provider_sessions(link);
        Ok(version)
    }

    pub(super) async fn archived_cleanup_links(
        &self,
        payload: &Value,
    ) -> Result<Vec<RuntimeTaskLink>, AppIpcError> {
        let items = payload
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if items.is_empty() {
            return Ok(self.collect_links(true).await);
        }

        let mut links = Vec::new();
        let mut seen = HashSet::new();
        for item in items {
            let local_task_id = runtime_task_id(&item)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            let payload_thread_id = runtime_session_id_from_payload(&item);
            self.require_device_task_address(&local_task_id, payload_thread_id.as_deref())?;
            let mut link = archived_link_from_payload_item(&item, local_task_id, payload_thread_id);
            let persisted = self
                .store
                .get_task_summary(&link.local_task_id)
                .or_else(|| {
                    runtime_session_id_from_link(&link)
                        .and_then(|thread_id| self.local_task_by_thread_id(&thread_id))
                });
            if let Some(existing) = persisted {
                preserve_archived_worktree_metadata(&mut link, existing);
            }
            if seen.insert(link.local_task_id.clone()) {
                links.push(link);
            }
        }
        Ok(links)
    }

    pub(super) fn local_task_by_thread_id(&self, thread_id: &str) -> Option<RuntimeTaskLink> {
        self.store.find_summary_by_thread_id(thread_id)
    }

    pub(super) fn canonical_local_task_id(&self, task_id: &str) -> String {
        self.store.canonical_local_task_id(task_id)
    }

    pub(super) async fn wait_for_native_settlement(
        &self,
        gate: &TaskSendGate,
        deadline: tokio::time::Instant,
    ) -> bool {
        loop {
            // Register before reading state so a concurrent notify_waiters cannot be lost.
            let settled = gate.native_settled.notified();
            if !self.native_task_holds_capacity(&gate.id) {
                // A ready notification can win timeout_at even after the deadline.
                return tokio::time::Instant::now() < deadline;
            }
            if tokio::time::timeout_at(deadline, settled).await.is_err() {
                return false;
            }
        }
    }

    pub(super) fn task_send_gate(&self, local_task_id: &str) -> Arc<TaskSendGate> {
        // Both aliases must share a gate so send and history edits serialize.
        let id = self.canonical_local_task_id(local_task_id);
        self.task_send_gate_for_canonical_id(&id)
    }

    pub(super) fn task_send_gate_for_canonical_id(&self, id: &str) -> Arc<TaskSendGate> {
        let mut registry = self
            .task_send_gates
            .lock()
            .expect("task send gate map lock should not be poisoned");
        if let Some(gate) = registry.get(id).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(TaskSendGate {
            id: id.to_owned(),
            registry: Arc::clone(&self.task_send_gates),
            mutex: Arc::new(AsyncMutex::new(())),
            prediction: AsyncMutex::new(()),
            supervisor_settings: AsyncMutex::new(()),
            supervisor_workspace: AsyncMutex::new(()),
            session_transition: AsyncMutex::new(()),
            handoff_registration: Mutex::new(()),
            codex_delivery: Mutex::new(()),
            #[cfg(test)]
            before_handoff_publish: Mutex::new(None),
            native_settled: tokio::sync::Notify::new(),
        });
        registry.insert(id.to_owned(), Arc::downgrade(&gate));
        gate
    }
}

pub(super) fn preserve_archived_worktree_metadata(
    link: &mut RuntimeTaskLink,
    existing: RuntimeTaskLink,
) {
    if link.managed_worktree_paths.is_empty() {
        link.managed_worktree_paths = existing.managed_worktree_paths;
    }
    if link.runtime_workspace_roots.is_empty() {
        link.runtime_workspace_roots = existing.runtime_workspace_roots;
    }
}

pub(super) struct WorktreeLifecycleGuard {
    key: String,
    gates: Arc<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>>,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for WorktreeLifecycleGuard {
    fn drop(&mut self) {
        drop(self.guard.take());
        if let Ok(mut map) = self.gates.lock() {
            if map
                .get(&self.key)
                .is_some_and(|gate| gate.strong_count() == 0)
            {
                map.remove(&self.key);
            }
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn lock_assistant_delivery(&self, key: String) -> TaskSendGuard {
        self.task_send_gate_for_canonical_id(&key)
            .lock_owned()
            .await
    }

    pub(super) async fn lock_worktree_lifecycle_paths(
        &self,
        paths: &[String],
    ) -> Vec<WorktreeLifecycleGuard> {
        let mut keys: Vec<String> = paths
            .iter()
            .map(|path| {
                let key = crate::runtime_work::worktrees::association_path_key(path);
                if cfg!(any(windows, target_os = "macos")) {
                    key.to_lowercase()
                } else {
                    key
                }
            })
            .filter(|key| !key.is_empty())
            .collect();
        keys.sort();
        keys.dedup();
        let gates: Vec<(String, Arc<AsyncMutex<()>>)> = {
            let mut map = self
                .worktree_lifecycle_gates
                .lock()
                .expect("worktree lifecycle gate map lock should not be poisoned");
            keys.into_iter()
                .map(|key| {
                    let gate = if let Some(gate) = map.get(&key).and_then(Weak::upgrade) {
                        gate
                    } else {
                        let gate = Arc::new(AsyncMutex::new(()));
                        map.insert(key.clone(), Arc::downgrade(&gate));
                        gate
                    };
                    (key, gate)
                })
                .collect()
        };
        let mut guards = Vec::with_capacity(gates.len());
        for (key, gate) in gates {
            let guard = gate.lock_owned().await;
            guards.push(WorktreeLifecycleGuard {
                key,
                gates: self.worktree_lifecycle_gates.clone(),
                guard: Some(guard),
            });
        }
        guards
    }

    pub(super) fn upsert_local_task(&self, link: RuntimeTaskLink) {
        self.project_runtime_link_status(&link);
        self.store.upsert_task(link);
    }

    pub(super) fn running_task_count(&self) -> Value {
        let running_count = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .len();
        json!({
            "success": true,
            "runningCount": running_count,
        })
    }

    pub(super) fn sync_runtime_task_goal_from_notification(
        &self,
        local_task_id: &str,
        message: &Value,
    ) -> bool {
        let notification = codex_notification(message);
        let goal_status = match notification.method.as_str() {
            "thread/goal/updated" => notification
                .params
                .get("goal")
                .and_then(|goal| string_field(goal, "status")),
            "thread/goal/cleared" => None,
            _ => return false,
        };
        let goal_is_active = goal_status.as_deref() == Some("active");
        self.observe_runtime_task_goal_status(local_task_id, goal_status);
        goal_is_active
    }

    pub(super) fn observe_runtime_task_goal_status(
        &self,
        local_task_id: &str,
        goal_status: Option<String>,
    ) {
        // Delayed native notifications are projections, not authority to
        // permanently cancel a wait established by a newer Goal mutation.
        self.with_goal_status_change(local_task_id, |mutating| {
            // A notification cannot settle the route being activated by an
            // in-flight mutation. Its response or a later read is authoritative.
            self.update_runtime_task_goal_status(local_task_id, goal_status, !mutating, false);
        });
        self.schedule_connection_goal_reconciliation(local_task_id);
    }

    pub(super) fn sync_runtime_task_goal_status(
        &self,
        local_task_id: &str,
        goal_status: Option<String>,
        goal: Option<&Value>,
    ) {
        self.cancel_connection_goal_waits(local_task_id, goal_status.as_deref(), goal);
        self.with_goal_status_change(local_task_id, |_| {
            self.update_runtime_task_goal_status(local_task_id, goal_status, true, false);
        });
    }

    pub(super) fn activate_confirmed_runtime_task_goal(&self, local_task_id: &str, goal: &Value) {
        self.cancel_connection_goal_waits(local_task_id, Some("active"), Some(goal));
        self.with_goal_status_change(local_task_id, |_| {
            let active_turn = self.active_codex_turn(local_task_id);
            let registered = self.register_active_goal_turn(local_task_id, active_turn.as_ref());
            self.update_runtime_task_goal_status(
                local_task_id,
                Some("active".into()),
                true,
                registered,
            );
        });
    }

    pub(super) fn hydrate_runtime_task_goal_status(
        &self,
        source: &RuntimeTaskLink,
        goal_status: Option<String>,
    ) -> Result<(), AppIpcError> {
        let task = &source.local_task_id;
        let inactive = goal_status.as_deref() != Some("active");
        let mut completed = false;
        // A peer can change the session even while local delivery is fenced.
        // Settle both fields in the same guarded write, including on a retry.
        self.store
            .update_task_metadata_when(
                task,
                |live| source.same_goal_session(live),
                |live| {
                    completed = live.goal_status != goal_status
                        && goal_status.as_deref() == Some("complete");
                    live.goal_status.clone_from(&goal_status);
                    if inactive && live.goal_execution_status.take().is_some() {
                        live.updated_at = now_ms().max(live.updated_at);
                    }
                },
            )
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
            .ok_or_else(super::tasks::stale_handoff_session)?;
        if inactive {
            self.retire_active_goal_turn(task, false);
        }
        if completed {
            self.wake_message_sequence(task);
        }
        Ok(())
    }

    fn update_runtime_task_goal_status(
        &self,
        local_task_id: &str,
        goal_status: Option<String>,
        settle_inactive: bool,
        mark_running: bool,
    ) {
        let goal_is_active = goal_status.as_deref() == Some("active");
        let goal_completed = goal_status.as_deref() == Some("complete");
        let mut changed = false;
        self.store
            .update_task_without_snapshot(local_task_id, |link| {
                changed = link.goal_status != goal_status;
                if changed {
                    link.goal_status = goal_status;
                }
                if mark_running && link.goal_execution_status.as_deref() != Some("running") {
                    link.goal_execution_status = Some("running".into());
                    link.updated_at = now_ms().max(link.updated_at);
                } else if changed {
                    link.updated_at = now_ms();
                }
            });
        if !goal_is_active && settle_inactive {
            self.clear_active_goal_turn(local_task_id);
        }
        if changed && goal_completed {
            self.wake_message_sequence(local_task_id);
        }
    }
}

fn can_search_codex_catalog(payload: &Value, stored_link: Option<&RuntimeTaskLink>) -> bool {
    if let Some(link) = stored_link {
        return is_codex_runtime(&link.runtime);
    }
    string_field(payload, "runtime")
        .or_else(|| string_field(&payload["address"], "runtime"))
        .or_else(|| string_field(&payload["source"], "runtime"))
        .is_none_or(|runtime| is_codex_runtime(&runtime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn send_gate_reuses_native_alias_until_owned_guard_releases_it() {
        let (handler, root) = super::super::tests::isolated_runtime_work_handler("send-gate");
        let mut task =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/workspace".into(), "Task".into());
        task.thread_id = Some("thread".into());
        handler.upsert_local_task(task);
        let guard = handler.task_send_gate("thread").lock_owned().await;

        assert!(handler.task_send_gate("task").try_lock_owned().is_err());
        assert_eq!(handler.task_send_gates.lock().unwrap().len(), 1);

        drop(guard);
        assert!(handler.task_send_gates.lock().unwrap().is_empty());
        assert!(handler.task_send_gate("task").try_lock_owned().is_ok());
        let _ = fs::remove_dir_all(root);
    }
}
