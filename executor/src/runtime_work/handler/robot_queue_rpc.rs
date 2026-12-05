// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::automations::AutomationRunStatus;
use crate::runtime_work::util::infer_worktree_id;

static LAST_RUNTIME_STATUS_OBSERVATION: AtomicU64 = AtomicU64::new(0);

fn next_runtime_status_observation() -> i64 {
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
                if ticks.is_multiple_of(LOCAL_ISSUE_HEARTBEAT_TICKS) {
                    handler.heartbeat_local_issue_executions();
                    for link in handler.local_task_links(false) {
                        handler.sync_public_issue_replies(&link.local_task_id);
                        if link.runtime_handle["issueHumanRequestOutbox"]
                            .as_object()
                            .is_some_and(|outbox| !outbox.is_empty())
                        {
                            handler.sync_issue_human_requests(&link.local_task_id);
                        }
                    }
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
                    if !is_reply
                        || wegent_protocol::collaboration::issue_reply_explicitly_refused(&response)
                    {
                        let _ = store.reject_runtime_dispatch(execution.id, &error);
                    } else {
                        let _ = store.fail_execution(execution.id, &error, false);
                    }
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

    pub(crate) async fn reconcile_bound_task_statuses(&self) {
        if !self.task_store_path.exists() {
            return;
        }
        let store = self.issue_store_pool.open(&self.task_store_path);
        let (store, bound_ids) = match store.and_then(|store| {
            let ids = store.bound_runtime_task_ids(&self.device_id)?;
            Ok((store, ids))
        }) {
            Ok(result) => result,
            Err(error) => {
                log_executor_event(
                    "runtime task Issue status reconciliation unavailable",
                    &[("error", error.to_string())],
                );
                return;
            }
        };
        if bound_ids.is_empty() {
            return;
        }
        let (links, _) = self
            .collect_links_catalog(false, Some(CODEX_THREAD_LIST_MAX_ITEMS), |link| {
                bound_ids.contains(&link.local_task_id)
            })
            .await;
        let observations = links
            .iter()
            .filter_map(|link| {
                self.runtime_link_issue_execution_status(link)
                    .map(|status| {
                        (
                            link.local_task_id.as_str(),
                            status,
                            next_runtime_status_observation(),
                        )
                    })
            })
            .collect::<Vec<_>>();
        match store.project_bound_task_statuses(&self.device_id, &observations) {
            Ok(0) => {}
            Ok(changed) => log_executor_event(
                "runtime task Issue statuses reconciled",
                &[("changed", changed.to_string())],
            ),
            Err(error) => log_executor_event(
                "runtime task Issue status reconciliation failed",
                &[("error", error.to_string())],
            ),
        }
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
        self.project_bound_task_status_in(&store, local_task_id, execution_status, observed_at_ms);
    }

    fn project_bound_task_status_in(
        &self,
        store: &LocalTaskStore,
        local_task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
    ) {
        match store.project_bound_task_status(
            &self.device_id,
            local_task_id,
            execution_status,
            observed_at_ms,
        ) {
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
    }

    pub(super) fn project_runtime_link_status(&self, link: &RuntimeTaskLink) {
        self.project_runtime_link_status_at(link, link.updated_at);
    }

    pub(super) fn project_runtime_link_status_now(&self, link: &RuntimeTaskLink) {
        self.project_runtime_link_status_at(link, next_runtime_status_observation());
    }

    fn project_runtime_link_status_at(&self, link: &RuntimeTaskLink, observed_at_ms: i64) {
        if let Some(status) = self.runtime_link_issue_execution_status(link) {
            self.project_bound_task_status(&link.local_task_id, status, observed_at_ms);
        }
    }

    fn runtime_link_issue_execution_status(&self, link: &RuntimeTaskLink) -> Option<&'static str> {
        let queued_private = (!link.running
            && matches!(link.status.as_str(), "queued" | "pending"))
        .then(|| {
            self.turn_scheduler
                .lock()
                .expect("runtime turn scheduler poisoned")
                .queued_turns
                .iter()
                .find(|turn| turn.local_task_id == link.local_task_id)
                .map(|turn| super::super::util::is_private_discussion(&turn.request))
        })
        .flatten();
        if queued_private.unwrap_or_else(|| {
            super::super::util::is_private_discussion(&runtime_event_request_from_link(link))
        }) {
            return None;
        }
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
