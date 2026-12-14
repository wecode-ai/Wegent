// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::automations::AutomationRunStatus;
use crate::runtime_work::util::infer_worktree_id;
use crate::task_runtime::TaskRuntimeError;

static LAST_RUNTIME_STATUS_OBSERVATION: AtomicU64 = AtomicU64::new(0);

pub(super) fn next_runtime_status_observation() -> i64 {
    let wall_clock = now_ms().max(1) as u64;
    let mut previous = LAST_RUNTIME_STATUS_OBSERVATION.load(Ordering::Relaxed);
    loop {
        let next = wall_clock.max(previous.saturating_add(1));
        match LAST_RUNTIME_STATUS_OBSERVATION.compare_exchange_weak(
            previous,
            next,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return next.min(i64::MAX as u64) as i64,
            Err(actual) => previous = actual,
        }
    }
}

const LOCAL_ISSUE_PULL_INTERVAL: Duration = Duration::from_secs(1);
const LOCAL_ISSUE_LEASE_SECONDS: u64 = 300;
const LOCAL_ISSUE_HEARTBEAT_TICKS: u64 = 30;
const LOCAL_BINDING_RECHECK_MS: i64 = 30_000;

impl RuntimeWorkRpcHandler {
    pub(super) fn start_local_issue_scheduler(&self) {
        if self
            .local_issue_scheduler_started
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            self.local_issue_scheduler_started
                .store(false, Ordering::Release);
            return;
        };
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(LOCAL_ISSUE_PULL_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut ticks = 0u64;
            loop {
                interval.tick().await;
                ticks = ticks.wrapping_add(1);
                let heartbeat = ticks.is_multiple_of(LOCAL_ISSUE_HEARTBEAT_TICKS);
                if heartbeat || !handler.store.uses_legacy_storage() {
                    handler.reconcile_bound_task_statuses().await;
                }
                if heartbeat {
                    let background = handler.clone();
                    tokio::spawn(async move {
                        background
                            .reconcile_bound_task_statuses_with_external_probe(true)
                            .await;
                    });
                    handler.heartbeat_local_issue_executions();
                    handler.flush_issue_publications();
                }
                handler.reconcile_local_project_coordination().await;
                handler.drain_local_issue_queue().await;
            }
        });
    }

    async fn drain_local_issue_queue(&self) {
        loop {
            let available = {
                let scheduler = self
                    .turn_scheduler
                    .lock()
                    .expect("runtime turn scheduler lock should not be poisoned");
                scheduler.available(RuntimeTaskKind::Agent)
            };
            if available == 0 {
                return;
            }

            let store = match self.issue_store_pool.open(&self.task_store_path) {
                Ok(store) => store,
                Err(error) => {
                    log_executor_event(
                        "local Issue queue open failed",
                        &[("error", error.to_string())],
                    );
                    return;
                }
            };
            if let Err(error) = store.tick_project_automations() {
                log_executor_event(
                    "local project automation scheduling failed",
                    &[("error", error.to_string())],
                );
            }
            // Claim materializes nested runtime payloads. Always load the catalog
            // for a nonempty queue; a top-level routing probe can also race enqueue.
            let catalog = match store.has_queued_executions() {
                Ok(true) => match self.runner_catalog().await {
                    Ok(catalog) => Some(catalog),
                    Err(error) => {
                        log_executor_event(
                            "local runner catalog failed",
                            &[("error", error.message)],
                        );
                        return;
                    }
                },
                Ok(false) => return,
                Err(error) => {
                    log_executor_event(
                        "local queue inspection failed",
                        &[("error", error.to_string())],
                    );
                    return;
                }
            };
            let execution = match store.claim_next_execution_with_catalog(
                Some(&self.device_id),
                &self.device_id,
                LOCAL_ISSUE_LEASE_SECONDS,
                catalog.as_ref(),
            ) {
                Ok(Some(execution)) => execution,
                Ok(None) => return,
                Err(error) => {
                    log_executor_event(
                        "local Issue queue claim failed",
                        &[("error", error.to_string())],
                    );
                    return;
                }
            };
            let runtime_task_id = execution.runtime_task_id.clone().unwrap_or_default();
            let Some(mut payload) = execution.execution_payload.clone() else {
                let _ = store.fail_runtime_preflight(
                    execution.id,
                    "Claimed local Issue has no Runtime payload",
                );
                continue;
            };
            if let Err(error) = self.materialize_runner_cloud_models(&mut payload).await {
                let _ = store.fail_runtime_preflight(execution.id, &error.message);
                continue;
            }
            if execution_request(&payload).is_none() {
                let _ = store.fail_runtime_preflight(
                    execution.id,
                    "Claimed local Issue has no materialized executionRequest",
                );
                continue;
            }
            let start_requested = store
                .request_runtime_start(
                    execution.id,
                    &self.device_id,
                    &runtime_task_id,
                    LOCAL_ISSUE_LEASE_SECONDS,
                )
                .ok()
                .flatten()
                .is_some();
            if !start_requested {
                continue;
            }
            let is_reply = payload.get("runtimeAction").and_then(Value::as_str) == Some("send");
            let result = if is_reply {
                self.send_message(payload).await
            } else {
                self.create_task(payload).await
            };
            match result {
                Ok(response)
                    if response.get("accepted").and_then(Value::as_bool) == Some(true)
                        && (is_reply
                            || response.get("taskId").and_then(Value::as_str)
                                == Some(runtime_task_id.as_str())) =>
                {
                    let execution_context = response
                        .get("workspacePath")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|path| !path.is_empty())
                        .map(|workspace_path| {
                            json!({
                            "runtime": response.get("runtime").and_then(Value::as_str),
                            "threadId": response
                                .get("runtimeHandle")
                                .and_then(|handle| handle.get("threadId"))
                                .and_then(Value::as_str),
                            "workspacePath": workspace_path,
                            "workspaceKind": infer_workspace_kind(workspace_path),
                            "worktreeId": infer_worktree_id(workspace_path),
                            })
                        });
                    let model_selection = response
                        .get("runtimeHandle")
                        .and_then(|handle| {
                            handle
                                .get("modelSelection")
                                .or_else(|| handle.get("model_selection"))
                        })
                        .filter(|selection| selection.is_object());
                    if execution_context.is_some() || model_selection.is_some() {
                        if let Err(error) = store.update_execution_binding_runtime(
                            execution.id,
                            execution_context.as_ref(),
                            model_selection,
                        ) {
                            log_executor_event(
                                "local Issue Runtime binding persistence failed",
                                &[
                                    ("execution_id", execution.id.to_string()),
                                    ("error", error.to_string()),
                                ],
                            );
                        }
                    }
                    if let Err(error) = store.confirm_runtime_accepted(
                        execution.id,
                        &self.device_id,
                        &runtime_task_id,
                        LOCAL_ISSUE_LEASE_SECONDS,
                    ) {
                        log_executor_event(
                            "local Issue Runtime acceptance persistence failed",
                            &[
                                ("execution_id", execution.id.to_string()),
                                ("error", error.to_string()),
                            ],
                        );
                    }
                }
                Ok(response) => {
                    let error = format!("Runtime rejected local Issue dispatch: {response}");
                    let _ = store.reject_runtime_dispatch(execution.id, &error);
                    return;
                }
                Err(error) => {
                    let _ = store.fail_execution(execution.id, &error.message, false);
                    return;
                }
            }
        }
    }

    fn heartbeat_local_issue_executions(&self) {
        let runtime_task_ids = {
            let scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            scheduler
                .active_task_ids
                .keys()
                .cloned()
                .chain(
                    scheduler
                        .queued_turns
                        .iter()
                        .map(|turn| turn.local_task_id.clone()),
                )
                .collect::<Vec<_>>()
        };
        let Ok(store) = self.issue_store_pool.open(&self.task_store_path) else {
            return;
        };
        for runtime_task_id in runtime_task_ids {
            let Ok(Some(execution)) = store.execution_by_runtime_task_id(&runtime_task_id) else {
                continue;
            };
            let _ = store.heartbeat_execution(
                execution.id,
                Some(&self.device_id),
                Some(&runtime_task_id),
                LOCAL_ISSUE_LEASE_SECONDS,
            );
        }
    }

    pub(super) fn track_default_work_item_async(
        &self,
        local_task_id: String,
        task_title: String,
        description: String,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let link = self.local_task_link(&local_task_id)?;
        if link.ephemeral || super::super::conversation_sessions::is_identity_conversation(&link) {
            return None;
        }
        let handler = self.clone();
        let device_id = self.device_id.clone();
        let task_store_path = self.task_store_path.clone();
        let worker_task_id = local_task_id.clone();
        Some(tokio::spawn(async move {
            let binding_result = tokio::task::spawn_blocking(move || {
                let store = LocalTaskStore::open(task_store_path.as_ref())?;
                store.ensure_default_work_item_binding(
                    &device_id,
                    &worker_task_id,
                    &task_title,
                    &description,
                )
            })
            .await;
            match binding_result {
                Ok(Ok(binding)) => {
                    log_executor_event(
                        "runtime task default Issue bound",
                        &[
                            ("local_task_id", binding.task_id.clone()),
                            (
                                "loop_item_id",
                                binding.loop_item_id.clone().unwrap_or_default(),
                            ),
                        ],
                    );
                    if let Some(link) = handler.local_task_link(&binding.task_id) {
                        handler.project_runtime_link_status_now(&link);
                    }
                }
                Ok(Err(error)) => log_executor_event(
                    "runtime task default Issue binding failed",
                    &[
                        ("local_task_id", local_task_id),
                        ("error", error.to_string()),
                    ],
                ),
                Err(error) => log_executor_event(
                    "runtime task default Issue binding worker failed",
                    &[
                        ("local_task_id", local_task_id),
                        ("error", error.to_string()),
                    ],
                ),
            }
        }))
    }

    pub(super) async fn reconcile_new_task_binding(&self, device_id: &str, task_id: &str) {
        if device_id != self.device_id {
            return;
        }
        let observed_at = next_runtime_status_observation();
        let Ok((status, _)) = self.observe_bound_task_status(task_id, true).await else {
            return;
        };
        if let Some(status) = status {
            self.project_bound_task_status(task_id, status, observed_at);
        }
    }

    async fn observe_bound_task_status(
        &self,
        task_id: &str,
        probe_external: bool,
    ) -> std::io::Result<(Option<&'static str>, bool)> {
        let snapshot = self.store.read_binding_task(task_id, |link| {
            let private =
                super::super::util::is_private_discussion(&runtime_event_request_from_link(link));
            let link = link.with_runtime_handle(json!({
                "origin": link.runtime_handle["origin"],
                "personalPipeline": link.runtime_handle["personalPipeline"],
                "queuePosition": link.runtime_handle["queuePosition"],
            }));
            (link, private)
        })?;
        Ok(match snapshot {
            Some((mut link, private)) if self.is_reconcilable_binding(&link, task_id) => {
                // Completion can be durable before the process releases its scheduler slot.
                let settled = matches!(
                    link.status.as_str(),
                    "done" | "completed" | "succeeded" | "failed" | "cancelled"
                );
                apply_local_execution_state(
                    &mut link,
                    !settled && self.is_active_local_task(task_id),
                    self.queued_local_task_position(task_id),
                );
                (
                    self.visible_issue_execution_status(
                        task_id,
                        Self::runtime_link_status(&link),
                        || private,
                    ),
                    false,
                )
            }
            // Externally imported Codex threads may have no owned session row yet.
            None if uuid::Uuid::parse_str(task_id).is_ok()
                && !self.store.has_loaded_tombstone(task_id) =>
            {
                let status = if probe_external && self.codex_app_server.binary_available().await {
                    self.codex_app_server
                        .request(
                            "thread/read",
                            json!({"threadId":task_id,"includeTurns":false}),
                        )
                        .await
                        .ok()
                        .and_then(|result| {
                            let thread = result.get("thread")?.as_object()?;
                            (thread.get("id")?.as_str()? == task_id)
                                .then(|| self.link_from_thread(&result["thread"], None))
                        })
                        .filter(|link| self.is_reconcilable_binding(link, task_id))
                        .and_then(|link| self.runtime_link_issue_execution_status(&link))
                } else {
                    None
                };
                (status, true)
            }
            _ => (None, false),
        })
    }

    fn is_reconcilable_binding(&self, link: &RuntimeTaskLink, task_id: &str) -> bool {
        link.local_task_id == task_id
            && link.status != "archived"
            && !link.ephemeral
            && !self.store.has_loaded_tombstone(task_id)
            && !link
                .thread_id
                .as_deref()
                .is_some_and(|id| self.store.has_loaded_tombstone(id))
            && (link.runtime_handle["origin"]["type"] != "stand_in_coordinator"
                || link.interaction_status.is_some())
    }

    pub(crate) async fn reconcile_bound_task_statuses(&self) {
        self.reconcile_bound_task_statuses_with_external_probe(false)
            .await;
    }

    async fn reconcile_bound_task_statuses_with_external_probe(&self, probe_external: bool) {
        if !self.task_store_path.exists() {
            return;
        }
        let result = self.drain_bound_task_statuses(probe_external).await;
        if let Err(error) = result {
            log_executor_event(
                "runtime task Issue status reconciliation unavailable",
                &[("error", error.to_string())],
            );
        }
    }

    async fn drain_bound_task_statuses(
        &self,
        probe_external: bool,
    ) -> Result<(), TaskRuntimeError> {
        let _guard = if probe_external {
            None
        } else {
            let Ok(guard) = self.local_binding_reconciliation_gate.try_lock() else {
                return Ok(());
            };
            Some(guard)
        };
        let store = self.issue_store_pool.open(&self.task_store_path)?;
        if !probe_external {
            store.seed_binding_reconciliation(&self.device_id, self.store.uses_legacy_storage())?;
        }
        for (task_id, revision) in
            store.due_binding_reconciliation(&self.device_id, now_ms(), probe_external)?
        {
            let observed_at = next_runtime_status_observation();
            let mut retry = None;
            if store.has_reconcilable_binding(&self.device_id, &task_id)? {
                let observation = self.observe_bound_task_status(&task_id, probe_external);
                let observation = if probe_external {
                    tokio::time::timeout(Duration::from_secs(3), observation)
                        .await
                        .unwrap_or(Ok((None, true)))
                } else {
                    observation.await
                };
                let Ok((status, external)) = observation else {
                    log_executor_event(
                        "runtime task Issue status observation deferred",
                        &[("local_task_id", task_id.clone())],
                    );
                    store.finish_binding_reconciliation(
                        &self.device_id,
                        &task_id,
                        &revision,
                        Some((
                            now_ms().saturating_add(LOCAL_BINDING_RECHECK_MS),
                            probe_external,
                        )),
                    )?;
                    continue;
                };
                if external {
                    let delay = if probe_external {
                        LOCAL_BINDING_RECHECK_MS
                    } else {
                        0
                    };
                    retry = Some((now_ms().saturating_add(delay), true));
                }
                if let Some(status) = status {
                    if !self.project_bound_task_status_in(
                        &store,
                        &task_id,
                        status,
                        observed_at,
                        Some(&revision),
                    ) {
                        retry = Some((now_ms().saturating_add(LOCAL_BINDING_RECHECK_MS), external));
                    }
                }
            }
            store.finish_binding_reconciliation(&self.device_id, &task_id, &revision, retry)?;
        }
        Ok(())
    }

    pub(super) fn project_bound_task_status(
        &self,
        local_task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
    ) {
        if !self.task_store_path.exists() {
            return;
        }
        let store = match self.issue_store_pool.open(&self.task_store_path) {
            Ok(store) => store,
            Err(error) => {
                log_executor_event(
                    "runtime task Issue status store unavailable",
                    &[
                        ("local_task_id", local_task_id.to_owned()),
                        ("error", error.to_string()),
                    ],
                );
                return;
            }
        };
        self.project_bound_task_status_in(
            &store,
            local_task_id,
            execution_status,
            observed_at_ms,
            None,
        );
    }

    fn project_bound_task_status_in(
        &self,
        store: &LocalTaskStore,
        local_task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
        revision: Option<&[u8]>,
    ) -> bool {
        if !self
            .store
            .public_runtime_issue_status_address(local_task_id)
        {
            return false;
        }
        let result = store.project_bound_task_status_if_current(
            &self.device_id,
            local_task_id,
            execution_status,
            observed_at_ms,
            revision,
        );
        let success = result.is_ok();
        match result {
            Ok(0) => {}
            Ok(changed) => log_executor_event(
                "runtime task Issue status projected",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("execution_status", execution_status.to_owned()),
                    ("observed_at_ms", observed_at_ms.to_string()),
                    ("changed", changed.to_string()),
                ],
            ),
            Err(error) => log_executor_event(
                "runtime task Issue status projection failed",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("execution_status", execution_status.to_owned()),
                    ("observed_at_ms", observed_at_ms.to_string()),
                    ("error", error.to_string()),
                ],
            ),
        }
        success
    }

    pub(super) fn project_runtime_link_status(&self, link: &RuntimeTaskLink) {
        self.project_runtime_link_status_at(link, link.updated_at);
    }

    pub(super) fn project_runtime_link_status_now(&self, link: &RuntimeTaskLink) {
        self.project_runtime_link_status_at(link, next_runtime_status_observation());
    }

    pub(super) fn project_persisted_task_status_now(&self, task_id: &str) {
        if let Some((native, status, private)) = self.store.read_task(task_id, |link| {
            (
                crate::runtime_work::lifecycle::native_execution_state(link),
                Self::runtime_link_status(link),
                super::super::util::is_private_discussion(&runtime_event_request_from_link(link)),
            )
        }) {
            if let Some(native) = native {
                self.release_settled_native_capacity(task_id, &native);
            }
            if let Some(status) = self.visible_issue_execution_status(task_id, status, || private) {
                self.project_bound_task_status(task_id, status, next_runtime_status_observation());
            }
        }
    }

    pub(super) fn project_runtime_link_status_at(
        &self,
        link: &RuntimeTaskLink,
        observed_at_ms: i64,
    ) {
        if let Some(status) = self.runtime_link_issue_execution_status(link) {
            self.project_bound_task_status(&link.local_task_id, status, observed_at_ms);
        }
    }

    fn runtime_link_issue_execution_status(&self, link: &RuntimeTaskLink) -> Option<&'static str> {
        self.visible_issue_execution_status(
            &link.local_task_id,
            Self::runtime_link_status(link),
            || super::super::util::is_private_discussion(&runtime_event_request_from_link(link)),
        )
    }

    fn visible_issue_execution_status(
        &self,
        task_id: &str,
        status: Option<&'static str>,
        private: impl FnOnce() -> bool,
    ) -> Option<&'static str> {
        let status = status?;
        let queued_private = (status == "queued")
            .then(|| {
                self.turn_scheduler
                    .lock()
                    .expect("runtime turn scheduler poisoned")
                    .queued_turns
                    .first_private(task_id)
            })
            .flatten();
        (!queued_private.unwrap_or_else(private)).then_some(status)
    }

    fn runtime_link_status(link: &RuntimeTaskLink) -> Option<&'static str> {
        if link.status == "archived" {
            Some("archived")
        } else if link.running || link.status == "running" {
            Some("running")
        } else {
            match link.status.as_str() {
                "queued" | "pending" => Some("queued"),
                "failed" | "error" => Some("failed"),
                "cancelled" | "canceled" | "interrupted" => Some("cancelled"),
                _ if matches!(link.status.as_str(), "done" | "completed" | "succeeded")
                    || link.completed_at.is_some() =>
                {
                    Some(
                        if personal_pipeline::project_pipeline_has_next_stage(link) {
                            "running"
                        } else {
                            "succeeded"
                        },
                    )
                }
                _ => None,
            }
        }
    }

    pub(super) fn runtime_task_is_private_discussion(&self, local_task_id: &str) -> bool {
        self.store.read_task(local_task_id, |link| {
            super::super::util::is_private_discussion(&runtime_event_request_from_link(link))
        }) == Some(true)
    }

    pub(super) fn project_queue_progress(
        &self,
        local_task_id: &str,
        content: &str,
        private_discussion: bool,
    ) {
        if private_discussion {
            return;
        }
        if self.store.read_task(local_task_id, |link| {
            link.runtime_handle["origin"]["projectStore"] == "local"
        }) != Some(true)
        {
            return;
        }
        if let Err(error) = self
            .issue_store_pool
            .open(&self.task_store_path)
            .and_then(|store| store.update_execution_progress(local_task_id, content))
        {
            log_executor_event(
                "local Issue progress persistence failed",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("error", error.to_string()),
                ],
            );
        }
    }

    pub(super) fn start_queue_run(&self, local_task_id: &str, request: &ExecutionRequest) {
        if super::super::util::is_private_discussion(request) {
            return;
        }
        if let Err(error) = self
            .issue_store_pool
            .open(&self.task_store_path)
            .and_then(|store| store.mark_runtime_running(local_task_id))
        {
            log_executor_event(
                "local Issue start persistence failed",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("error", error.to_string()),
                ],
            );
        }
    }

    /// Report a finished local-project robot run back to the store.
    ///
    /// The Executor owns local-project queue claiming and execution. The
    /// runtime task id recorded on the execution row identifies the finished
    /// run and closes the Issue execution lifecycle in the shared local store.
    pub(super) fn finish_queue_run(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        status: AutomationRunStatus,
        error: Option<String>,
        result_content: Option<String>,
    ) {
        if super::super::util::is_private_discussion(request) {
            return;
        }
        let result = (|| {
            let store = self.issue_store_pool.open(&self.task_store_path)?;
            let result_text = result_content.unwrap_or_default();
            let error_text = error.unwrap_or_else(|| "Local runtime run failed".to_owned());
            let (comment_status, comment_content) = match status {
                AutomationRunStatus::Succeeded | AutomationRunStatus::NeedsAttention => {
                    ("completed", result_text.as_str())
                }
                AutomationRunStatus::Failed => ("failed", error_text.as_str()),
                AutomationRunStatus::Cancelled => ("cancelled", error_text.as_str()),
                _ => ("streaming", ""),
            };
            if let Some(execution) = store.execution_by_runtime_task_id(local_task_id)? {
                let execution_id = execution.id;
                match status {
                    AutomationRunStatus::Succeeded | AutomationRunStatus::NeedsAttention => {
                        store.complete_execution(execution_id, Some(&result_text))?;
                    }
                    AutomationRunStatus::Failed => {
                        store.fail_execution(execution_id, &error_text, false)?;
                    }
                    AutomationRunStatus::Cancelled => {
                        store.cancel_execution_observed(execution_id, Some(&error_text))?;
                    }
                    _ => {}
                }
            }
            if comment_status != "streaming" {
                store.finish_runtime_comment(local_task_id, comment_status, comment_content)?;
            }
            Ok::<_, crate::task_runtime::TaskRuntimeError>(())
        })();
        if let Err(error) = result {
            log_executor_event(
                "local Issue result persistence failed",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("error", error.to_string()),
                ],
            );
        }
    }
}
