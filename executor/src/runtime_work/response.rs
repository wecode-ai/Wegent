// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    cmp::Reverse,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

mod connection_subscriptions;
pub(crate) use connection_subscriptions::task_connection_subscriptions;
mod task_workspace;
mod workspaces;
pub(crate) use workspaces::{workspace_response, workspace_response_with_events};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::util::{
    model_provider_routing, now_ms, string_field, timestamp_ms_field, workspace_group_path,
    workspace_label,
};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeSupervisorSuggestion {
    pub id: String,
    pub message: String,
    pub rationale: String,
    pub status: String,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub source_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_client_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_receipt: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeSupervisorState {
    pub mode: String,
    pub status: String,
    pub instructions: String,
    #[serde(default)]
    pub model_selection: Option<Value>,
    /// Device-derived service identity only. Never persist the native URL or credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_native_endpoint: Option<String>,
    /// Digest of the authorized local API destination, protocol and upstream model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_interface_route: Option<String>,
    /// Device-derived Codex service and model identity. Contains no credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_native_route: Option<String>,
    #[serde(default = "default_supervisor_interval_seconds")]
    pub interval_seconds: u64,
    #[serde(default = "default_supervisor_review_mode")]
    pub review_mode: String,
    #[serde(default = "default_supervisor_trigger_mode")]
    pub trigger_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_targets: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_commit_oid: Option<String>,
    #[serde(default = "default_supervisor_max_auto_corrections")]
    pub max_auto_corrections_per_user_turn: u32,
    #[serde(default)]
    pub consecutive_auto_corrections: u32,
    #[serde(default)]
    pub resume_auto_on_user_send: bool,
    #[serde(default)]
    pub data_egress_acknowledged: bool,
    pub last_evaluated_at: Option<i64>,
    #[serde(default)]
    pub last_content_hash: Option<String>,
    pub last_error: Option<String>,
    /// Opaque identity of the latest shell input (including queued prompts) or accepted Codex owner steer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_id: Option<String>,
    pub suggestions: Vec<RuntimeSupervisorSuggestion>,
    #[serde(default = "legacy_supervisor_completion_review")]
    pub completion_review: Option<RuntimeSupervisorCompletionReview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_failures: Option<CompletionFailures>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompletionFailures {
    pub id: String,
    pub count: u8,
}

fn default_supervisor_review_mode() -> String {
    crate::runtime_work::supervisor_review::REVIEW_MODE_FAST.to_owned()
}

fn default_supervisor_trigger_mode() -> String {
    crate::runtime_work::supervisor_review::TRIGGER_MODE_INTERVAL.to_owned()
}

fn default_supervisor_max_auto_corrections() -> u32 {
    crate::runtime_work::supervisor_review::DEFAULT_MAX_AUTO_CORRECTIONS
}

impl Default for RuntimeSupervisorState {
    fn default() -> Self {
        Self {
            mode: "auto".to_owned(),
            status: "active".to_owned(),
            instructions: String::new(),
            model_selection: None,
            claude_native_endpoint: None,
            model_interface_route: None,
            codex_native_route: None,
            interval_seconds: default_supervisor_interval_seconds(),
            review_mode: default_supervisor_review_mode(),
            trigger_mode: default_supervisor_trigger_mode(),
            review_targets: None,
            baseline_commit_oid: None,
            max_auto_corrections_per_user_turn: default_supervisor_max_auto_corrections(),
            consecutive_auto_corrections: 0,
            resume_auto_on_user_send: false,
            data_egress_acknowledged: false,
            last_evaluated_at: None,
            last_content_hash: None,
            last_error: None,
            input_id: None,
            suggestions: Vec::new(),
            completion_review: None,
            completion_failures: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum RuntimeSupervisorCompletionReview {
    Legacy,
    Reviewed {
        completion_id: String,
        approved: bool,
    },
}

fn legacy_supervisor_completion_review() -> Option<RuntimeSupervisorCompletionReview> {
    Some(RuntimeSupervisorCompletionReview::Legacy)
}

impl RuntimeSupervisorState {
    pub(super) fn finish_check(&mut self) {
        if self.status == "checking" {
            self.status = "active".to_owned();
        }
    }

    pub(super) fn supersede_pending(&mut self) {
        for suggestion in &mut self.suggestions {
            // An interrupted delivery must still be recoverable from its original receipt.
            if suggestion.status == "pending" && suggestion.accepted_client_message_id.is_none() {
                suggestion.status = "superseded".to_owned();
            }
        }
    }

    pub(super) fn start_handoff_segment(&mut self) {
        self.finish_check();
        self.input_id = None;
        self.supersede_pending();
        self.completion_review = None;
        self.completion_failures = None;
        self.last_content_hash = None;
        if self.trigger_mode
            == crate::runtime_work::supervisor_review::TRIGGER_MODE_ON_TURN_COMPLETE
        {
            self.last_evaluated_at = None;
        }
    }

    pub fn failure_count(&self, id: &str) -> u8 {
        self.completion_failures
            .as_ref()
            .filter(|f| f.id == id)
            .map_or(0, |f| f.count)
    }

    pub fn retries_exhausted(&self, id: &str) -> bool {
        self.trigger_mode == crate::runtime_work::supervisor_review::TRIGGER_MODE_ON_TURN_COMPLETE
            && self.failure_count(id) >= 3
    }

    pub fn reviewed_completion(&self, completion_id: &str) -> Option<bool> {
        match &self.completion_review {
            Some(RuntimeSupervisorCompletionReview::Reviewed {
                completion_id: reviewed,
                approved,
            }) if reviewed == completion_id => Some(*approved),
            _ => None,
        }
    }
}

fn default_supervisor_interval_seconds() -> u64 {
    30
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct ExecutionBackend {
    #[serde(default)]
    pub task_id: Option<String>,
    pub url: String,
    pub owner: i64,
    pub device: String,
}

pub(crate) const CONNECTION_EVENT_SUBSCRIPTIONS: &str = "connectionEventSubscriptions";
type SubscriptionSlots = Arc<std::collections::HashMap<String, usize>>;

#[derive(Debug, Default)]
pub(super) struct ChangeRequestIndex {
    pub github: OnceLock<std::collections::HashSet<String>>,
    pub gitlab: OnceLock<std::collections::HashSet<String>>,
}

#[derive(Debug)]
pub(super) struct EventTargets {
    pub urls: Value,
    pub index: ChangeRequestIndex,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct TaskListEventHistory {
    shared: OnceLock<Arc<Mutex<Weak<Value>>>>,
    projected: Option<Arc<Value>>,
    // Point removals and transcript-only edits preserve subscription positions.
    pub(super) slots: OnceLock<Option<SubscriptionSlots>>,
    // Live entries are invalidated by IndexedTasks on any metadata edit.
    // Only short-lived identity snapshots consume the frozen copy below.
    targets: OnceLock<Arc<EventTargets>>,
    pub(super) frozen_targets: Option<Arc<EventTargets>>,
}

impl TaskListEventHistory {
    pub(super) fn invalidate_projection(&mut self) {
        self.shared = OnceLock::new();
        self.projected = None;
    }

    fn project(&self, subscriptions: &[Value]) -> Self {
        // Only an in-flight response or a bounded wire cache owns the copy.
        let mut shared = self.shared.get_or_init(Default::default).lock().unwrap();
        let projected = shared.upgrade().unwrap_or_else(|| {
            let value = Arc::new(Value::Array(task_connection_subscriptions(subscriptions)));
            *shared = Arc::downgrade(&value);
            value
        });
        Self {
            projected: Some(projected),
            ..Self::default()
        }
    }

    pub(super) fn take_projection(&mut self) -> Option<Arc<Value>> {
        self.projected.take()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct RuntimeTaskLink {
    pub snapshot_revision: Option<String>,
    // Internal cleanup state is never accepted from a transport or exported to clients.
    #[serde(skip)]
    pub(super) pending_archive_deletion_at: Option<i64>,
    pub local_task_id: String,
    pub thread_id: Option<String>,
    pub workspace_path: String,
    pub title: String,
    pub runtime: String,
    pub status: String,
    #[serde(skip)]
    pub running: bool,
    pub continuable: bool,
    pub thread_status: String,
    pub turn_status: Option<String>,
    pub goal_status: Option<String>,
    pub goal_execution_status: Option<String>,
    pub interaction_status: Option<String>,
    pub supervisor: Option<RuntimeSupervisorState>,
    #[serde(default)]
    pub supervisor_config_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_segment_seq: Option<i64>,
    #[serde(default)]
    pub handoff_count: u64,
    #[serde(skip)]
    pub git_info: Option<Value>,
    pub created_at: i64,
    pub updated_at: i64,
    pub recency_at: i64,
    pub completed_at: Option<i64>,
    pub runtime_handle: Value,
    #[serde(skip)]
    pub task_list_connection_events: TaskListEventHistory,
    #[serde(skip)]
    pub execution_state: Option<super::lifecycle::NativeExecutionState>,
    #[serde(skip)]
    pub gateway_binding: Option<crate::agents::model_gateway::GatewayBinding>,
    #[serde(skip)]
    pub execution_backend: Option<ExecutionBackend>,
    pub parent: Option<Value>,
    pub ephemeral: bool,
    pub runtime_project_key: Option<String>,
    pub runtime_workspace_roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub managed_worktree_paths: Vec<String>,
    pub project_instructions: String,
    pub project_plugin_ids: Vec<String>,
    #[serde(skip)]
    pub list_order: Option<usize>,
    #[serde(skip)]
    pub sidebar_order: Option<usize>,
    #[serde(skip)]
    pub group_workspace_path: Option<String>,
    #[serde(skip)]
    pub group_project_key: Option<String>,
    #[serde(skip)]
    pub preserve_execution_path: bool,
    #[serde(skip)]
    pub pinned: bool,
    #[serde(skip)]
    pub pinned_order: Option<usize>,
}

impl RuntimeTaskLink {
    pub fn supervisor_completion_id(&self) -> Option<String> {
        self.completion_id_for(self.supervisor.as_ref()?)
    }

    fn completion_id_for(&self, supervisor: &RuntimeSupervisorState) -> Option<String> {
        if supervisor.mode != "auto"
            || supervisor.status == "disabled"
            || supervisor.trigger_mode
                == crate::runtime_work::supervisor_review::TRIGGER_MODE_MANUAL
            || self.running
            || self.status != "done"
        {
            return None;
        }
        self.finished_turn_id()
    }

    pub(super) fn finished_turn_id(&self) -> Option<String> {
        let completed_at = self.completed_at?;
        Some(
            self.runtime_handle["lastTurnId"]
                .as_str()
                .map(|turn_id| format!("turn:{turn_id}"))
                .unwrap_or_else(|| format!("completed-at:{completed_at}")),
        )
    }

    fn supervisor_completion_pending(&self) -> bool {
        self.supervisor_completion_pending_for(self)
    }

    pub(super) fn supervisor_completion_pending_for(&self, lifecycle: &Self) -> bool {
        self.supervisor.as_ref().is_some_and(|supervisor| {
            lifecycle.completion_id_for(supervisor).is_some_and(|id| {
                supervisor.reviewed_completion(&id) != Some(true)
                    && !supervisor.retries_exhausted(&id)
            })
        })
    }

    pub fn restore_legacy_supervisor_review(&mut self) {
        let completion_id = self.supervisor_completion_id();
        let completed_at = self.completed_at;
        let Some(supervisor) = self.supervisor.as_mut() else {
            return;
        };
        if !matches!(
            supervisor.completion_review,
            Some(RuntimeSupervisorCompletionReview::Legacy)
        ) {
            return;
        }
        // Keep already checked idle tasks idle across upgrades. New task snapshots
        // persist an explicit null until the specific completed turn is reviewed.
        supervisor.completion_review = completion_id
            .filter(|_| {
                completed_at
                    .zip(supervisor.last_evaluated_at)
                    .is_some_and(|(completed, evaluated)| evaluated >= completed)
                    && supervisor.last_content_hash.is_some()
                    && supervisor.last_error.is_none()
            })
            .map(
                |completion_id| RuntimeSupervisorCompletionReview::Reviewed {
                    completion_id,
                    approved: true,
                },
            );
    }

    pub fn new_pending(local_task_id: String, workspace_path: String, title: String) -> Self {
        Self::new_pending_with_runtime(local_task_id, workspace_path, title, "codex")
    }

    pub fn new_pending_with_runtime(
        local_task_id: String,
        workspace_path: String,
        title: String,
        runtime: impl Into<String>,
    ) -> Self {
        let runtime = runtime.into();
        let now = now_ms();
        Self {
            local_task_id,
            snapshot_revision: None,
            pending_archive_deletion_at: None,
            thread_id: None,
            workspace_path,
            title,
            runtime: runtime.clone(),
            status: "active".to_owned(),
            running: false,
            continuable: true,
            thread_status: "notLoaded".to_owned(),
            turn_status: None,
            goal_status: None,
            goal_execution_status: None,
            interaction_status: None,
            supervisor: None,
            supervisor_config_revision: 0,
            active_segment_id: None,
            active_segment_seq: None,
            handoff_count: 0,
            git_info: None,
            created_at: now,
            updated_at: now,
            recency_at: now,
            completed_at: None,
            task_list_connection_events: Default::default(),
            runtime_handle: json!({ "runtime": runtime }),
            execution_state: None,
            gateway_binding: None,
            execution_backend: None,
            parent: None,
            ephemeral: false,
            runtime_project_key: None,
            runtime_workspace_roots: Vec::new(),
            managed_worktree_paths: Vec::new(),
            project_instructions: String::new(),
            project_plugin_ids: Vec::new(),
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
        }
    }

    pub fn new_imported(
        local_task_id: String,
        workspace_path: String,
        title: String,
        runtime: String,
        runtime_handle: Value,
        parent: Value,
    ) -> Self {
        let now = now_ms();
        Self {
            snapshot_revision: None,
            pending_archive_deletion_at: None,
            local_task_id,
            thread_id: None,
            workspace_path,
            title,
            runtime,
            status: "active".to_owned(),
            running: false,
            continuable: true,
            thread_status: "notLoaded".to_owned(),
            turn_status: None,
            goal_status: None,
            goal_execution_status: None,
            interaction_status: None,
            supervisor: None,
            supervisor_config_revision: 0,
            active_segment_id: None,
            active_segment_seq: None,
            handoff_count: 0,
            git_info: None,
            created_at: now,
            updated_at: now,
            recency_at: now,
            completed_at: None,
            task_list_connection_events: Default::default(),
            runtime_handle,
            execution_state: None,
            gateway_binding: None,
            execution_backend: None,
            parent: Some(parent),
            ephemeral: false,
            runtime_project_key: None,
            runtime_workspace_roots: Vec::new(),
            managed_worktree_paths: Vec::new(),
            project_instructions: String::new(),
            project_plugin_ids: Vec::new(),
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
        }
    }

    pub fn from_thread_metadata(
        thread: &Value,
        local_link: Option<RuntimeTaskLink>,
        workspace_path: String,
        execution_running: bool,
    ) -> Self {
        let thread_id = string_field(thread, "id").unwrap_or_default();
        let local_archived = local_link
            .as_ref()
            .is_some_and(|link| link.status == "archived");
        let goal_status = local_link
            .as_ref()
            .and_then(|link| link.goal_status.clone());
        let supervisor = local_link.as_ref().and_then(|link| link.supervisor.clone());
        let git_info = thread
            .get("gitInfo")
            .or_else(|| thread.get("git_info"))
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| local_link.as_ref().and_then(|link| link.git_info.clone()));
        let local_completed_at = local_link.as_ref().and_then(|link| link.completed_at);
        let created_at = local_link
            .as_ref()
            .filter(|link| super::conversation_sessions::is_identity_conversation(link))
            .map(|link| link.created_at)
            .or_else(|| timestamp_ms_field(thread, "createdAt"))
            .unwrap_or_else(now_ms);
        let recency_at = timestamp_ms_field(thread, "recencyAt")
            .or_else(|| timestamp_ms_field(thread, "recency_at"))
            .or_else(|| local_link.as_ref().map(|link| link.recency_at))
            .unwrap_or(created_at);
        let local_settled_status = local_link.as_ref().and_then(local_settled_status);
        let provider_turn_running =
            codex_thread_has_in_progress_turn_after(thread, local_completed_at);
        let running = !local_archived && (execution_running || provider_turn_running);
        let mut status = merged_task_status(thread, running, local_archived);
        let mut thread_status =
            codex_thread_status_type(thread).unwrap_or_else(|| "notLoaded".to_owned());
        let mut turn_status = task_turn_status(thread, running);
        if !running {
            if let Some(local_settled_status) = local_settled_status.as_deref() {
                status = local_settled_status.to_owned();
                if local_settled_status == "cancelled" {
                    thread_status = "idle".to_owned();
                    turn_status = Some("interrupted".to_owned());
                } else if local_settled_status == "done" {
                    thread_status = "idle".to_owned();
                    turn_status = Some("completed".to_owned());
                } else {
                    thread_status = local_settled_status.to_owned();
                    turn_status = Some(local_settled_status.to_owned());
                }
            } else {
                if runtime_status_is_running(&status) {
                    status = "active".to_owned();
                }
                if runtime_status_is_running(&thread_status) {
                    thread_status = "idle".to_owned();
                }
                if turn_status
                    .as_deref()
                    .is_some_and(runtime_status_is_running)
                {
                    turn_status = Some("completed".to_owned());
                }
            }
        }
        Self {
            local_task_id: local_link
                .as_ref()
                .map(|link| link.local_task_id.clone())
                .unwrap_or_else(|| thread_id.clone()),
            thread_id: Some(thread_id),
            workspace_path,
            title: local_link
                .as_ref()
                .map(|link| link.title.clone())
                .or_else(|| string_field(thread, "name"))
                .or_else(|| string_field(thread, "preview"))
                .unwrap_or_else(|| "Codex conversation".to_owned()),
            runtime: "codex".to_owned(),
            snapshot_revision: local_link
                .as_ref()
                .and_then(|link| link.snapshot_revision.clone()),
            pending_archive_deletion_at: local_link
                .as_ref()
                .and_then(|link| link.pending_archive_deletion_at),
            status,
            running,
            continuable: !local_archived,
            thread_status,
            turn_status,
            goal_status,
            goal_execution_status: local_link
                .as_ref()
                .and_then(|link| link.goal_execution_status.clone()),
            interaction_status: local_link
                .as_ref()
                .and_then(|link| link.interaction_status.clone()),
            supervisor,
            supervisor_config_revision: local_link
                .as_ref()
                .map_or(0, |link| link.supervisor_config_revision),
            active_segment_id: local_link
                .as_ref()
                .and_then(|link| link.active_segment_id.clone()),
            active_segment_seq: local_link.as_ref().and_then(|link| link.active_segment_seq),
            handoff_count: local_link.as_ref().map_or(0, |link| link.handoff_count),
            git_info,
            created_at,
            updated_at: if running {
                timestamp_ms_field(thread, "updatedAt")
                    .unwrap_or_else(now_ms)
                    .max(local_link.as_ref().map_or(0, |link| link.updated_at))
            } else {
                local_completed_at
                    .or_else(|| timestamp_ms_field(thread, "updatedAt"))
                    .unwrap_or_else(now_ms)
            },
            recency_at,
            completed_at: if running || local_settled_status.is_some() {
                local_completed_at
            } else {
                local_completed_at.or_else(|| timestamp_ms_field(thread, "updatedAt"))
            },
            execution_state: local_link
                .as_ref()
                .and_then(|link| link.execution_state.clone()),
            execution_backend: local_link
                .as_ref()
                .and_then(|link| link.execution_backend.clone()),
            gateway_binding: local_link
                .as_ref()
                .and_then(|link| link.gateway_binding.clone()),
            parent: local_link.as_ref().and_then(|link| link.parent.clone()),
            ephemeral: local_link.as_ref().is_some_and(|link| link.ephemeral),
            runtime_project_key: local_link
                .as_ref()
                .and_then(|link| link.runtime_project_key.clone()),
            runtime_workspace_roots: local_link
                .as_ref()
                .map(|link| link.runtime_workspace_roots.clone())
                .unwrap_or_default(),
            managed_worktree_paths: local_link
                .as_ref()
                .map(|link| link.managed_worktree_paths.clone())
                .unwrap_or_default(),
            project_instructions: local_link
                .as_ref()
                .map(|link| link.project_instructions.clone())
                .unwrap_or_default(),
            project_plugin_ids: local_link
                .as_ref()
                .map(|link| link.project_plugin_ids.clone())
                .unwrap_or_default(),
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
            task_list_connection_events: local_link
                .as_ref()
                .map(|link| link.task_list_connection_events.clone())
                .unwrap_or_default(),
            runtime_handle: local_link
                .map(|link| link.runtime_handle)
                .unwrap_or_else(|| json!({})),
        }
    }

    pub(crate) fn associated_worktree_paths(&self) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut paths = Vec::new();
        let source = if !self.managed_worktree_paths.is_empty() {
            self.managed_worktree_paths.as_slice()
        } else {
            std::slice::from_ref(&self.workspace_path)
        };
        for path in source {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = super::util::normalize_workspace_path(trimmed);
            if seen.insert(key) {
                paths.push(trimmed.to_owned());
            }
        }
        paths
    }

    pub(crate) fn references_worktree_path(&self, path: &str) -> bool {
        self.associated_worktree_paths()
            .iter()
            .any(|candidate| super::worktrees::same_path(candidate, path))
    }

    pub(crate) fn has_platform_history(&self) -> bool {
        self.execution_backend
            .as_ref()
            .is_some_and(|binding| binding.task_id.is_some())
    }

    pub(super) fn indexed_overview(&self, index: &super::store::PresentationIndex) -> Self {
        let handle = project_runtime_handle_list(
            &self.runtime_handle,
            SummaryTarget::Internal,
            Some(index),
            false,
        );
        self.with_runtime_handle(Value::Object(handle))
    }

    pub fn list_summary(&self) -> Self {
        self.project_list_summary(SummaryTarget::Internal, None)
    }

    pub(super) fn context_search_summary(&self) -> Self {
        let mut handle = Map::new();
        if let Some(origin) = self.runtime_handle.get("origin") {
            handle.insert("origin".into(), origin.clone());
        }
        let request = &self.runtime_handle["executionRequest"];
        let identity = ["user_id", "standInDelegation", "standInSourceBindings"]
            .into_iter()
            .filter_map(|key| {
                request
                    .get(key)
                    .map(|value| (key.to_owned(), value.clone()))
            })
            .collect();
        handle.insert("executionRequest".into(), Value::Object(identity));
        self.with_runtime_handle(Value::Object(handle))
    }

    pub(super) fn task_list_summary(&self, index: &super::store::PresentationIndex) -> Self {
        self.project_list_summary(SummaryTarget::ClientList, Some(index))
    }

    pub(super) fn indexed_summary(&self, index: &super::store::PresentationIndex) -> Self {
        self.project_list_summary(SummaryTarget::Internal, Some(index))
    }

    pub(super) fn control_continuation_snapshot(&self) -> Self {
        if self.has_platform_history() {
            // The authenticated platform thread provides the history, not the caller.
            self.shell_execution_snapshot()
        } else {
            self.continuation_snapshot()
        }
    }

    pub(super) fn has_goal_recovery(&self) -> bool {
        self.goal_execution_status.is_some()
            && self
                .goal_status
                .as_deref()
                .is_none_or(|status| status == "active")
    }

    pub(super) fn continuation_snapshot(&self) -> Self {
        // Platform sends and unbound Codex recovery can require the buffered history.
        if !self.has_platform_history() {
            if super::util::is_codex_runtime(&self.runtime) && self.thread_id.is_some() {
                // Native resume uses the thread ID. Retry resolves turn mappings in the store.
                return self.execution_snapshot_without(&[
                    "turnIdsBySubtask",
                    "supersededTranscriptTurnIds",
                    super::native_transcript::SUPERSEDED_TRANSCRIPT_RESTORES,
                ]);
            }
            if matches!(self.runtime.as_str(), "claude_code" | "acp") {
                return self.shell_execution_snapshot();
            }
        }
        self.clone()
    }

    pub(super) fn navigation_snapshot(&self) -> Self {
        self.execution_snapshot_without(&["turnIdsBySubtask", "turn_ids_by_subtask"])
    }

    pub(crate) fn shell_execution_snapshot(&self) -> Self {
        self.execution_snapshot_without(&[])
    }

    // Event authorization checks the identity, not the public task projection.
    // Never copy the frozen completion set or sibling payloads for that check.
    pub(super) fn event_identity_snapshot(&self) -> Self {
        let mut identity = self.execution_snapshot_without(&[
            CONNECTION_EVENT_SUBSCRIPTIONS,
            "delegatedCiWait",
            "standInResult",
            "turnIdsBySubtask",
            "changeRequests",
        ]);
        identity.task_list_connection_events.frozen_targets =
            self.runtime_handle.get("changeRequests").map(|urls| {
                Arc::clone(self.task_list_connection_events.targets.get_or_init(|| {
                    Arc::new(EventTargets {
                        urls: urls.clone(),
                        index: Default::default(),
                    })
                }))
            });
        identity
    }

    pub(super) fn matches_event_targets(&self, snapshot: &Self) -> bool {
        let current = &self.runtime_handle["changeRequests"];
        match &snapshot.task_list_connection_events.frozen_targets {
            Some(saved) => {
                self.task_list_connection_events
                    .targets
                    .get()
                    .is_some_and(|targets| Arc::ptr_eq(targets, saved))
                    || current == &saved.urls
            }
            None => current == &snapshot.runtime_handle["changeRequests"],
        }
    }

    fn execution_snapshot_without(&self, excluded: &[&str]) -> Self {
        let handle = self.runtime_handle.as_object().map(|handle| {
            handle
                .iter()
                .filter(|(field, _)| {
                    !excluded.contains(&field.as_str())
                        && !matches!(
                            field.as_str(),
                            "messages"
                                | "completedTranscriptMessages"
                                | "transcriptSnapshotMessages"
                                | "userMessagePresentations"
                        )
                })
                .map(|(field, value)| (field.clone(), value.clone()))
                .collect()
        });
        self.with_runtime_handle(
            handle
                .map(Value::Object)
                .unwrap_or_else(|| self.runtime_handle.clone()),
        )
    }

    fn project_list_summary(
        &self,
        target: SummaryTarget,
        index: Option<&super::store::PresentationIndex>,
    ) -> Self {
        let events = if matches!(target, SummaryTarget::ClientList) {
            self.runtime_handle
                .get(CONNECTION_EVENT_SUBSCRIPTIONS)
                .and_then(Value::as_array)
                .map(|subscriptions| self.task_list_connection_events.project(subscriptions))
        } else {
            None
        };
        let runtime_handle = Value::Object(project_runtime_handle_list(
            &self.runtime_handle,
            target,
            index,
            true,
        ));
        self.with_projected_handle(runtime_handle, events.unwrap_or_default())
    }

    pub(super) fn with_runtime_handle(&self, runtime_handle: Value) -> Self {
        self.with_projected_handle(runtime_handle, TaskListEventHistory::default())
    }

    fn with_projected_handle(
        &self,
        runtime_handle: Value,
        task_list_connection_events: TaskListEventHistory,
    ) -> Self {
        Self {
            snapshot_revision: self.snapshot_revision.clone(),
            pending_archive_deletion_at: self.pending_archive_deletion_at,
            local_task_id: self.local_task_id.clone(),
            thread_id: self.thread_id.clone(),
            workspace_path: self.workspace_path.clone(),
            title: self.title.clone(),
            runtime: self.runtime.clone(),
            status: self.status.clone(),
            running: self.running,
            continuable: self.continuable,
            thread_status: self.thread_status.clone(),
            turn_status: self.turn_status.clone(),
            goal_status: self.goal_status.clone(),
            goal_execution_status: self.goal_execution_status.clone(),
            interaction_status: self.interaction_status.clone(),
            supervisor: self.supervisor.as_ref().map(|sup| RuntimeSupervisorState {
                mode: sup.mode.clone(),
                status: sup.status.clone(),
                instructions: sup.instructions.clone(),
                model_selection: sup.model_selection.clone(),
                claude_native_endpoint: sup.claude_native_endpoint.clone(),
                model_interface_route: sup.model_interface_route.clone(),
                codex_native_route: sup.codex_native_route.clone(),
                interval_seconds: sup.interval_seconds,
                review_mode: sup.review_mode.clone(),
                trigger_mode: sup.trigger_mode.clone(),
                review_targets: sup.review_targets.clone(),
                baseline_commit_oid: sup.baseline_commit_oid.clone(),
                max_auto_corrections_per_user_turn: sup.max_auto_corrections_per_user_turn,
                consecutive_auto_corrections: sup.consecutive_auto_corrections,
                resume_auto_on_user_send: sup.resume_auto_on_user_send,
                data_egress_acknowledged: sup.data_egress_acknowledged,
                last_evaluated_at: sup.last_evaluated_at,
                last_content_hash: sup.last_content_hash.clone(),
                last_error: sup.last_error.clone(),
                completion_review: sup.completion_review.clone(),
                completion_failures: sup.completion_failures.clone(),
                input_id: sup.input_id.clone(),
                suggestions: sup
                    .suggestions
                    .iter()
                    .map(|s| RuntimeSupervisorSuggestion {
                        id: s.id.clone(),
                        message: s.message.clone(),
                        rationale: s.rationale.clone(),
                        status: s.status.clone(),
                        created_at: s.created_at,
                        resolved_at: s.resolved_at,
                        source_turn_id: s.source_turn_id.clone(),
                        segment_id: s.segment_id.clone(),
                        target_turn_id: s.target_turn_id.clone(),
                        target_request_id: None,
                        config_revision: s.config_revision,
                        accepted_receipt: None,
                        accepted_client_message_id: None,
                    })
                    .collect(),
            }),
            supervisor_config_revision: self.supervisor_config_revision,
            active_segment_id: self.active_segment_id.clone(),
            active_segment_seq: self.active_segment_seq,
            handoff_count: self.handoff_count,
            git_info: self.git_info.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            recency_at: self.recency_at,
            completed_at: self.completed_at,
            runtime_handle,
            task_list_connection_events,
            execution_state: self.execution_state.clone(),
            gateway_binding: self.gateway_binding.clone(),
            execution_backend: self.execution_backend.clone(),
            parent: self.parent.clone(),
            ephemeral: self.ephemeral,
            runtime_project_key: self.runtime_project_key.clone(),
            runtime_workspace_roots: self.runtime_workspace_roots.clone(),
            managed_worktree_paths: self.managed_worktree_paths.clone(),
            project_instructions: self.project_instructions.clone(),
            project_plugin_ids: self.project_plugin_ids.clone(),
            list_order: self.list_order,
            sidebar_order: self.sidebar_order,
            group_workspace_path: self.group_workspace_path.clone(),
            group_project_key: self.group_project_key.clone(),
            preserve_execution_path: self.preserve_execution_path,
            pinned: self.pinned,
            pinned_order: self.pinned_order,
        }
    }
}

fn git_workspace_info(workspace_path: &str) -> (Option<String>, Option<String>) {
    let Some((git_dir, common_git_dir)) = git_directories_at_workspace(workspace_path) else {
        return (None, None);
    };
    let branch = fs::read_to_string(git_dir.join("HEAD"))
        .ok()
        .and_then(|head| {
            head.trim()
                .strip_prefix("ref: refs/heads/")
                .map(str::to_owned)
        });
    let origin_url = fs::read_to_string(common_git_dir.join("config"))
        .ok()
        .and_then(|config| git_origin_url(&config));
    (branch, origin_url)
}

pub(crate) fn git_info_for_workspace(
    git_info: Option<Value>,
    workspace_path: &str,
) -> Option<Value> {
    apply_workspace_git_info(git_info, &git_workspace_info(workspace_path))
}

fn apply_workspace_git_info(
    mut git_info: Option<Value>,
    (current_branch, origin_url): &(Option<String>, Option<String>),
) -> Option<Value> {
    if let Some(fields) = git_info.as_mut().and_then(Value::as_object_mut) {
        // Thread metadata can supply a Git URL when no local origin is found.
        // Apply the same projection rule to every key used by the workbench.
        for key in ["originUrl", "origin_url", "repoUrl", "repo_url"] {
            let Some(value) = fields.get(key).and_then(Value::as_str) else {
                continue;
            };
            match crate::local::command::strip_http_userinfo(value) {
                Some(value) => fields.insert(key.to_owned(), Value::String(value)),
                None => fields.remove(key),
            };
        }
    }
    if current_branch.is_none() && origin_url.is_none() {
        return git_info;
    }
    if !git_info.as_ref().is_some_and(Value::is_object) {
        git_info = Some(json!({}));
    }
    let fields = git_info.as_mut().and_then(Value::as_object_mut)?;
    if let Some(current_branch) = current_branch {
        fields.insert(
            "currentBranch".to_owned(),
            Value::String(current_branch.clone()),
        );
    }
    if let Some(origin_url) = origin_url {
        fields.insert("originUrl".to_owned(), Value::String(origin_url.clone()));
    }
    git_info
}

fn git_directories_at_workspace(workspace_path: &str) -> Option<(PathBuf, PathBuf)> {
    let workspace = Path::new(workspace_path);
    let dot_git = workspace.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        let pointer = fs::read_to_string(&dot_git).ok()?;
        let path = pointer.trim().strip_prefix("gitdir:")?.trim();
        let path = PathBuf::from(path);
        if path.is_absolute() {
            path
        } else {
            workspace.join(path)
        }
    };
    let common_git_dir = fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .map(|value| PathBuf::from(value.trim()))
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                git_dir.join(path)
            }
        })
        .unwrap_or_else(|| git_dir.clone());
    Some((git_dir, common_git_dir))
}

fn git_origin_url(config: &str) -> Option<String> {
    let mut in_origin = false;
    let mut lines = config.strip_prefix('\u{feff}').unwrap_or(config).lines();
    while let Some(line) = lines.next() {
        let mut line = line.trim_start();
        if line.starts_with('[') {
            in_origin = false;
            let Some((origin, rest)) = read_git_config_section(line) else {
                continue;
            };
            in_origin = origin;
            line = rest.trim_start();
        }
        if line.starts_with(['#', ';']) {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if in_origin && key.trim().eq_ignore_ascii_case("url") {
            let value = read_git_config_value(value, &mut lines)?;
            return crate::local::command::strip_http_userinfo(&value)
                .filter(|value| !value.is_empty());
        }
        if value.ends_with('\\') {
            // Do not mistake a continuation of another value for a section.
            read_git_config_value(value, &mut lines)?;
        }
    }
    None
}

fn read_git_config_section(line: &str) -> Option<(bool, &str)> {
    let header = line.strip_prefix('[')?;
    let separator =
        header.find(|character: char| character == ']' || character.is_ascii_whitespace())?;
    let (section, rest) = header.split_at(separator);
    if let Some(rest) = rest.strip_prefix(']') {
        // Git lowercases subsections only in its deprecated dotted form.
        return Some((section.eq_ignore_ascii_case("remote.origin"), rest));
    }

    let quoted = rest.trim_start().strip_prefix('"')?;
    let mut subsection = String::new();
    let mut chars = quoted.char_indices();
    while let Some((index, character)) = chars.next() {
        match character {
            '"' => {
                let rest = quoted[index + 1..].strip_prefix(']')?;
                return Some((
                    section.eq_ignore_ascii_case("remote") && subsection == "origin",
                    rest,
                ));
            }
            '\\' => subsection.push(chars.next()?.1),
            character => subsection.push(character),
        }
    }
    None
}

fn read_git_config_value<'a>(mut line: &'a str, lines: &mut std::str::Lines<'a>) -> Option<String> {
    let mut value = String::new();
    let mut quoted = false;
    let mut end = 0;
    'logical: loop {
        let mut chars = line.chars();
        while let Some(character) = chars.next() {
            match character {
                '\\' => {
                    let escaped = match chars.next() {
                        Some('n') => '\n',
                        Some('t') => '\t',
                        Some('b') => '\u{8}',
                        Some(character @ ('\\' | '"')) => character,
                        Some(_) => return None,
                        None => {
                            line = lines.next()?;
                            continue 'logical;
                        }
                    };
                    value.push(escaped);
                    end = value.len();
                }
                '"' => quoted = !quoted,
                '#' | ';' if !quoted => break 'logical,
                character if !quoted && value.is_empty() && character.is_ascii_whitespace() => {}
                character => {
                    value.push(character);
                    if quoted || !character.is_ascii_whitespace() {
                        end = value.len();
                    }
                }
            }
        }
        break;
    }
    if quoted {
        return None;
    }
    value.truncate(end);
    Some(value)
}

impl Default for RuntimeTaskLink {
    fn default() -> Self {
        let now = now_ms();
        Self {
            snapshot_revision: None,
            pending_archive_deletion_at: None,
            local_task_id: String::new(),
            thread_id: None,
            workspace_path: String::new(),
            title: String::new(),
            runtime: "codex".to_owned(),
            status: "active".to_owned(),
            running: false,
            continuable: true,
            thread_status: "notLoaded".to_owned(),
            turn_status: None,
            goal_status: None,
            goal_execution_status: None,
            interaction_status: None,
            supervisor: None,
            supervisor_config_revision: 0,
            active_segment_id: None,
            active_segment_seq: None,
            handoff_count: 0,
            git_info: None,
            created_at: now,
            updated_at: now,
            recency_at: now,
            completed_at: None,
            task_list_connection_events: Default::default(),
            runtime_handle: json!({}),
            execution_state: None,
            gateway_binding: None,
            execution_backend: None,
            parent: None,
            ephemeral: false,
            runtime_project_key: None,
            runtime_workspace_roots: Vec::new(),
            managed_worktree_paths: Vec::new(),
            project_instructions: String::new(),
            project_plugin_ids: Vec::new(),
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct RuntimeWorkspaceLink {
    pub workspace_path: String,
    pub title: String,
    pub runtime: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub workspace_source: String,
    pub remote_host_id: Option<String>,
    pub remote_account_scope: Option<String>,
    pub project_key: String,
    pub project_kind: String,
    pub project_source: String,
    pub owner_project_key: Option<String>,
    pub project_roots: Vec<String>,
    pub project_sidebar_order: Option<usize>,
    pub project_pinned: bool,
    pub project_pinned_order: Option<usize>,
    pub project_active: bool,
    pub project_appearance: Option<Value>,
    pub default_project_space: Option<Value>,
    pub project_ai_settings: Option<Value>,
}

impl Default for RuntimeWorkspaceLink {
    fn default() -> Self {
        Self {
            workspace_path: String::new(),
            title: String::new(),
            runtime: "codex".to_owned(),
            created_at: now_ms(),
            updated_at: now_ms(),
            workspace_source: "local".to_owned(),
            remote_host_id: None,
            remote_account_scope: None,
            project_key: String::new(),
            project_kind: "local".to_owned(),
            project_source: "legacy_root".to_owned(),
            owner_project_key: None,
            project_roots: Vec::new(),
            project_sidebar_order: None,
            project_pinned: false,
            project_pinned_order: None,
            project_active: false,
            project_appearance: None,
            default_project_space: None,
            project_ai_settings: None,
        }
    }
}

fn compare_runtime_task_links(
    left: &RuntimeTaskLink,
    right: &RuntimeTaskLink,
) -> std::cmp::Ordering {
    match (left.list_order, right.list_order) {
        (Some(left_order), Some(right_order)) => left_order
            .cmp(&right_order)
            .then_with(|| runtime_task_sort_time(right).cmp(&runtime_task_sort_time(left)))
            .then_with(|| left.local_task_id.cmp(&right.local_task_id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => runtime_task_sort_time(right)
            .cmp(&runtime_task_sort_time(left))
            .then_with(|| left.local_task_id.cmp(&right.local_task_id)),
    }
}

fn runtime_task_sort_time(link: &RuntimeTaskLink) -> i64 {
    link.recency_at
}

pub(crate) fn archived_conversations_response(
    mut links: Vec<RuntimeTaskLink>,
    device_id: &str,
    worktrees: &super::worktrees::WorktreeManager,
) -> Value {
    links.sort_by_key(|link| Reverse(link.updated_at));
    let mut items = Vec::with_capacity(links.len());
    let archive_root = worktrees.archive_root_resolver();
    let mut groups = std::collections::HashMap::<String, (String, u64)>::new();
    for link in &links {
        let (key, name) = archived_conversation_project(link, &archive_root);
        items.push(archived_conversation_item(link, device_id, &key, &name));
        groups.entry(key).or_insert((name, 0)).1 += 1;
    }
    let total = items.len();
    let mut project_groups = groups
        .into_iter()
        .map(|(project_key, (project_name, count))| {
            json!({
                "projectKey": project_key,
                "projectName": project_name,
                "count": count,
            })
        })
        .collect::<Vec<_>>();
    project_groups.sort_by(|left, right| {
        left["projectName"]
            .as_str()
            .unwrap_or("")
            .cmp(right["projectName"].as_str().unwrap_or(""))
    });

    json!({
        "success": true,
        "items": items,
        "projectGroups": project_groups,
        "total": total,
    })
}

pub(crate) struct SearchResultMatch {
    pub snippet: String,
    pub match_start: usize,
    pub match_end: usize,
    pub message_id: String,
    pub message_role: String,
    pub message_created_at: Value,
}

pub(crate) fn search_result_item(
    link: &RuntimeTaskLink,
    device_id: &str,
    result_match: SearchResultMatch,
) -> Value {
    json!({
        "address": runtime_task_address(link, device_id),
        "taskId": link.local_task_id,
        "workspacePath": link.workspace_path,
        "runtime": link.runtime,
        "title": link.title,
        "snippet": result_match.snippet,
        "matchStart": result_match.match_start,
        "matchEnd": result_match.match_end,
        "messageId": result_match.message_id,
        "messageRole": result_match.message_role,
        "messageCreatedAt": result_match.message_created_at,
        "updatedAt": link.updated_at,
        "deviceName": device_id,
        "project": Value::Null,
    })
}

pub(crate) fn local_task_json(link: RuntimeTaskLink) -> Value {
    let location = link.workspace_location();
    local_task_json_with_location(link, location)
}

fn local_task_json_with_location(
    mut link: RuntimeTaskLink,
    (workspace_kind, worktree_id): (&'static str, Option<String>),
) -> Value {
    let native_state = crate::runtime_work::lifecycle::native_execution_state(&link);
    if let Some(state) = &native_state {
        crate::runtime_work::lifecycle::project_native_execution(&mut link, state);
    }
    let supervisor_completion_pending = link.supervisor_completion_pending();
    let queue_position = link
        .runtime_handle
        .get("queuePosition")
        .and_then(Value::as_u64);
    let permissions = super::stand_in_task_permissions::task_permissions(&link);
    let fields = runtime_handle_list_summary_fields(&link.runtime_handle, true, None);
    let mut runtime_handle = match std::mem::take(&mut link.runtime_handle) {
        Value::Object(handle) => handle,
        _ => Map::new(),
    };
    runtime_handle.retain(|key, _| !runtime_handle_list_payload_key(key) && !private_ci_field(key));
    if let Some(Value::Object(result)) = runtime_handle.get_mut("standInResult") {
        result.retain(|key, _| !private_ci_result_field(key));
    }
    apply_runtime_handle_list_summary_fields(&mut runtime_handle, fields);
    apply_runtime_handle_identity(&mut runtime_handle, &link, permissions);
    let mut task = Map::new();
    task.insert(
        "supervisorCompletionPending".to_owned(),
        Value::Bool(supervisor_completion_pending),
    );
    task.insert(
        "modelSelection".to_owned(),
        runtime_handle
            .get("modelSelection")
            .or_else(|| runtime_handle.get("model_selection"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    task.insert("taskId".to_owned(), Value::String(link.local_task_id));
    task.insert(
        "workspacePath".to_owned(),
        Value::String(link.workspace_path.clone()),
    );
    task.insert("title".to_owned(), Value::String(link.title));
    task.insert("runtime".to_owned(), Value::String(link.runtime));
    task.insert(
        "workspaceKind".to_owned(),
        Value::String(workspace_kind.to_owned()),
    );
    if let Some(worktree_id) = worktree_id {
        task.insert("worktreeId".to_owned(), Value::String(worktree_id));
    }
    if let Some(state) = native_state.as_ref() {
        task.insert("executionState".to_owned(), json!(state));
    }
    task.insert("runtimeHandle".to_owned(), Value::Object(runtime_handle));
    if let Some(revision) = link.snapshot_revision {
        task.insert("snapshotRevision".to_owned(), json!(revision));
    }
    if let Some(queue_position) = queue_position {
        task.insert("queuePosition".to_owned(), json!(queue_position));
    }
    task.insert("running".to_owned(), Value::Bool(link.running));
    task.insert("continuable".to_owned(), Value::Bool(link.continuable));
    task.insert(
        "threadStatus".to_owned(),
        Value::String(link.thread_status.clone()),
    );
    if let Some(turn_status) = link.turn_status.clone() {
        task.insert("turnStatus".to_owned(), Value::String(turn_status));
    }
    if link.goal_status.is_some() || native_state.is_some() {
        task.insert("goalStatus".to_owned(), json!(link.goal_status));
    }
    if let Some(goal_execution_status) = link.goal_execution_status.clone() {
        task.insert(
            "goalExecutionStatus".to_owned(),
            Value::String(goal_execution_status),
        );
    }
    task.insert(
        "interactionStatus".to_owned(),
        link.interaction_status
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    if let Some(mut supervisor) = link.supervisor {
        // Strip server-side idempotency receipts before serialization.
        for suggestion in &mut supervisor.suggestions {
            suggestion.accepted_receipt = None;
            suggestion.accepted_client_message_id = None;
        }
        if let Ok(supervisor) = serde_json::to_value(supervisor) {
            task.insert("supervisor".to_owned(), supervisor);
        }
    }
    if link.supervisor_config_revision > 0 {
        task.insert(
            "supervisorConfigRevision".to_owned(),
            json!(link.supervisor_config_revision),
        );
    }
    if let Some(segment_id) = link.active_segment_id.clone() {
        task.insert("activeSegmentId".to_owned(), Value::String(segment_id));
    }
    if let Some(segment_seq) = link.active_segment_seq {
        task.insert("activeSegmentSeq".to_owned(), json!(segment_seq));
    }
    if link.handoff_count > 0 {
        task.insert("handoffCount".to_owned(), json!(link.handoff_count));
    }
    task.insert("pinned".to_owned(), Value::Bool(link.pinned));
    if let Some(order) = link.pinned_order {
        task.insert("pinnedOrder".to_owned(), json!(order));
    }
    if let Some(thread_id) = link.thread_id.clone() {
        task.insert("threadId".to_owned(), Value::String(thread_id));
    }
    if let Some(order) = link.sidebar_order {
        task.insert("sidebarOrder".to_owned(), json!(order));
    }
    if let Some(git_info) = link.git_info {
        task.insert("gitInfo".to_owned(), git_info);
    }
    task.insert("status".to_owned(), Value::String(link.status));
    task.insert(
        "createdAt".to_owned(),
        Value::Number(link.created_at.into()),
    );
    task.insert(
        "updatedAt".to_owned(),
        Value::Number(link.updated_at.into()),
    );
    task.insert(
        "recencyAt".to_owned(),
        Value::Number(link.recency_at.into()),
    );
    // Explicitly clear completion in patch-merged clients while retaining the
    // historical timestamp internally for ordering and stale-provider recovery.
    if link.running {
        task.insert("completedAt".to_owned(), Value::Null);
    } else if let Some(completed_at) = link.completed_at {
        task.insert("completedAt".to_owned(), Value::Number(completed_at.into()));
    }
    if let Some(parent) = link.parent {
        task.insert("parent".to_owned(), parent);
    }
    Value::Object(task)
}

fn archived_conversation_item(
    link: &RuntimeTaskLink,
    device_id: &str,
    project_key: &str,
    project_name: &str,
) -> Value {
    let selection = link
        .runtime_handle
        .get("modelSelection")
        .or_else(|| link.runtime_handle.get("model_selection"));
    let model_name = selection.and_then(|selection| {
        string_field(selection, "modelName").or_else(|| string_field(selection, "model_name"))
    });
    let model_provider = selection.and_then(|selection| {
        let options = selection.get("options")?;
        string_field(options, "weworkCloudModelNamespace")
            .or_else(|| string_field(options, "codexProviderId"))
            .or_else(|| string_field(options, "runnerModelProvider"))
    });
    json!({
        "id": link.local_task_id,
        "taskId": link.local_task_id,
        "threadId": link.thread_id,
        "title": link.title,
        "projectKey": project_key,
        "projectName": project_name,
        "workspacePath": link.workspace_path,
        "workspaceKind": link.workspace_kind(),
        "runtimeHandle": archived_cleanup_runtime_handle(link),
        "modelName": model_name,
        "modelProvider": model_provider,
        "deviceId": device_id,
        "deviceName": device_id,
        "source": "local",
        "runtime": link.runtime,
        "createdAt": link.created_at,
        "updatedAt": link.updated_at,
    })
}

pub(super) fn archived_conversation_project(
    link: &RuntimeTaskLink,
    archive_root: impl FnOnce(&str) -> Option<String>,
) -> (String, String) {
    let key = link
        .group_workspace_path
        .clone()
        .or_else(|| archive_root(&link.workspace_path))
        .unwrap_or_else(|| workspace_group_path(&link.workspace_path));
    let name = workspace_label(&key);
    (key, name)
}

fn archived_cleanup_runtime_handle(link: &RuntimeTaskLink) -> Value {
    let mut paths = Vec::new();
    collect_cleanup_attachment_paths(&link.runtime_handle, &mut paths);
    if let Some(parent) = &link.parent {
        collect_cleanup_attachment_paths(parent, &mut paths);
    }
    paths.sort();
    paths.dedup();
    json!({
        "cleanupAttachments": paths
            .into_iter()
            .map(|path| json!({"local_path": path}))
            .collect::<Vec<_>>(),
    })
}

fn collect_cleanup_attachment_paths(value: &Value, paths: &mut Vec<String>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_cleanup_attachment_paths(item, paths);
            }
        }
        Value::Object(map) => {
            for (key, value) in map {
                if matches!(
                    key.as_str(),
                    "local_path" | "localPath" | "local_preview_url" | "localPreviewUrl"
                ) {
                    if let Some(path) = value
                        .as_str()
                        .map(str::trim)
                        .filter(|path| !path.is_empty())
                    {
                        paths.push(path.to_owned());
                    }
                }
                collect_cleanup_attachment_paths(value, paths);
            }
        }
        _ => {}
    }
}

fn runtime_task_address(link: &RuntimeTaskLink, device_id: &str) -> Value {
    let mut address = Map::new();
    address.insert("deviceId".to_owned(), Value::String(device_id.to_owned()));
    address.insert(
        "workspacePath".to_owned(),
        Value::String(link.workspace_path.clone()),
    );
    address.insert(
        "taskId".to_owned(),
        Value::String(link.local_task_id.clone()),
    );
    address.insert(
        "runtimeHandle".to_owned(),
        Value::Object(runtime_handle_with_thread_id(link)),
    );
    Value::Object(address)
}

fn runtime_handle_with_thread_id(link: &RuntimeTaskLink) -> Map<String, Value> {
    let mut runtime_handle = runtime_handle_list_summary_map(&link.runtime_handle);
    apply_runtime_handle_identity(
        &mut runtime_handle,
        link,
        super::stand_in_task_permissions::task_permissions(link),
    );
    runtime_handle
}

fn apply_runtime_handle_identity(
    runtime_handle: &mut Map<String, Value>,
    link: &RuntimeTaskLink,
    permissions: Option<crate::protocol::StandInTaskPermissions>,
) {
    use super::stand_in_task_permissions::TASK_PERMISSIONS;
    // Expose the effective session permission without mutating the launch
    // profile used by a failed first-turn retry.
    if link.runtime == "claude_code"
        && runtime_handle
            .get("claudePermissionMode")
            .and_then(Value::as_str)
            == Some("plan")
    {
        runtime_handle.insert(
            "runtimePermissionProfile".into(),
            Value::from(crate::agents::CODEX_READ_ONLY_PERMISSION_PROFILE),
        );
    } else if link.runtime == "codex" {
        if let Some(profile) = super::util::execution_request_field(runtime_handle)
            .and_then(|req| {
                req.get("runtime_permission_profile")
                    .or_else(|| req.get("runtimePermissionProfile"))
            })
            .and_then(Value::as_str)
            .and_then(super::store::HandoffTaskMetadataPatch::canonical_permission)
        {
            runtime_handle.insert("runtimePermissionProfile".into(), Value::from(profile));
        }
    }
    super::issue_wakeups::export(runtime_handle);
    runtime_handle.remove(TASK_PERMISSIONS);
    if let Some(permissions) = permissions {
        runtime_handle.insert(TASK_PERMISSIONS.to_owned(), json!(permissions));
    }
    runtime_handle.remove("modelProviderRouting");
    if let Some(routing) = model_provider_routing(&link.runtime) {
        runtime_handle.insert("modelProviderRouting".to_owned(), json!(routing));
    }
    runtime_handle.insert(
        "threadId".to_owned(),
        link.thread_id
            .as_ref()
            .map(|thread_id| Value::String(thread_id.clone()))
            .unwrap_or(Value::Null),
    );
}

pub(crate) fn runtime_handle_list_summary_map(runtime_handle: &Value) -> Map<String, Value> {
    project_runtime_handle_list(runtime_handle, SummaryTarget::Client, None, true)
}

enum SummaryTarget {
    Internal,
    Client,
    ClientList,
}

// Only the executor consumes the live and frozen sets of wait IDs. Filter
// before cloning so a task-list request never copies either set into IPC.
fn private_ci_field(key: &str) -> bool {
    matches!(
        key,
        "delegatedCiWait"
            | "delegatedCiWaitSeq"
            | "delegatedCiClosedCommand"
            | "delegatedCiRepositories"
    )
}

fn private_ci_result_field(key: &str) -> bool {
    matches!(key, "ciWaits" | "ciWaitsSeq" | "ciOutcome" | "ciAdmission")
}

fn project_runtime_handle_list(
    runtime_handle: &Value,
    target: SummaryTarget,
    index: Option<&super::store::PresentationIndex>,
    include_turn_mappings: bool,
) -> Map<String, Value> {
    let client = !matches!(target, SummaryTarget::Internal);
    let mut summary: Map<String, Value> = runtime_handle
        .as_object()
        .map(|object| {
            object
                .iter()
                .filter(|(key, _)| {
                    !(runtime_handle_list_payload_key(key) || client && private_ci_field(key))
                        && (include_turn_mappings
                            || !matches!(key.as_str(), "turnIdsBySubtask" | "turn_ids_by_subtask"))
                })
                .map(|(key, value)| {
                    if client && key == "standInResult" {
                        if let Some(result) = value.as_object() {
                            let visible = result
                                .iter()
                                .filter(|(field, _)| !private_ci_result_field(field))
                                .map(|(field, value)| (field.clone(), value.clone()))
                                .collect();
                            return (key.clone(), Value::Object(visible));
                        }
                    }
                    (key.clone(), value.clone())
                })
                .collect()
        })
        .unwrap_or_default();
    apply_runtime_handle_list_summary_fields(
        &mut summary,
        runtime_handle_list_summary_fields(
            runtime_handle,
            !matches!(target, SummaryTarget::ClientList),
            index,
        ),
    );
    summary
}

struct RuntimeHandleListSummaryFields {
    fields: Map<String, Value>,
    replace_user_source: bool,
}

fn runtime_handle_list_summary_fields(
    runtime_handle: &Value,
    include_connection_events: bool,
    index: Option<&super::store::PresentationIndex>,
) -> RuntimeHandleListSummaryFields {
    let mut fields = Map::new();
    if let Some(runs) = runtime_handle["standInRuns"].as_array() {
        if let Some(latest) = runs.last() {
            fields.insert("standInLastRun".into(), latest.clone());
        }
        if runs.len() > 1 {
            fields.insert("standInPreviousAt".into(), runs[runs.len() - 2][1].clone());
        }
    }
    if let Some(subscriptions) = runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS]
        .as_array()
        .filter(|_| include_connection_events)
    {
        fields.insert(
            CONNECTION_EVENT_SUBSCRIPTIONS.into(),
            Value::Array(task_connection_subscriptions(subscriptions)),
        );
    }
    let presentations = runtime_handle["userMessagePresentations"].as_array();
    if let Some(state) = runtime_handle.get("personalPipeline") {
        let count = state["members"]
            .as_array()
            .map(|members| members.len() as u64)
            .or_else(|| state["count"].as_u64());
        fields.insert(
            "personalPipeline".into(),
            json!({
                "root":state["root"], "stage":state["stage"], "phase":state["phase"], "count":count
            }),
        );
    }
    if let Some(presentations) = presentations {
        if let Some(turn) = runtime_handle["lastTurnId"].as_str() {
            let source = match index {
                Some(index) => index
                    .latest_source(runtime_handle)
                    .and_then(|pos| presentations.get(pos))
                    .and_then(|p| p["source"]["source"].as_str()),
                None => presentations.iter().rev().find_map(|presentation| {
                    (presentation["turnId"] == turn)
                        .then(|| presentation["source"]["source"].as_str())
                        .flatten()
                }),
            };
            if let Some(source) = source {
                fields.insert(
                    "latestUserMessageSource".into(),
                    json!({"source":source,"turnId":turn}),
                );
            }
        }
    }
    if let Some(transcript) = runtime_handle["cloudTranscript"].as_object() {
        fields.insert(
            "cloudTranscript".into(),
            Value::Object(
                transcript
                    .iter()
                    .filter(|(key, _)| key.as_str() != "messages")
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
            ),
        );
    }
    RuntimeHandleListSummaryFields {
        fields,
        replace_user_source: presentations.is_some(),
    }
}

fn apply_runtime_handle_list_summary_fields(
    summary: &mut Map<String, Value>,
    fields: RuntimeHandleListSummaryFields,
) {
    if fields.replace_user_source {
        summary.remove("latestUserMessageSource");
    }
    summary.extend(fields.fields);
}

fn runtime_handle_list_payload_key(key: &str) -> bool {
    matches!(
        key,
        "message"
            | "standInRuns"
            | "cloudTranscript"
            | CONNECTION_EVENT_SUBSCRIPTIONS
            | "collaborationMemberRuntimeProfiles"
            | "personalPipeline"
            | super::handler::NATIVE_CHILD_RESULTS
            | super::handler::NATIVE_CHILD_PARENT_OUTCOME
            | "messages"
            | "userMessagePresentations"
            | "cachedMessage"
            | "cachedMessages"
            | "cached_message"
            | "cached_messages"
            | "completedTranscriptMessages"
            | "completedTranscriptBackgroundTerminalCount"
            | "transcriptSnapshotMessages"
            | "transcriptSnapshotPagination"
    )
}

fn thread_status(thread: &Value) -> String {
    match codex_thread_status_type(thread)
        .unwrap_or_else(|| "idle".to_owned())
        .replace(['_', '-'], "")
        .to_ascii_lowercase()
        .as_str()
    {
        "archived" => "archived",
        "systemerror" | "failed" | "error" => "failed",
        "active" | "running" | "inprogress" => "running",
        _ => "active",
    }
    .to_owned()
}

fn merged_task_status(thread: &Value, running: bool, archived: bool) -> String {
    if archived {
        return "archived".to_owned();
    }
    if running {
        return "running".to_owned();
    }
    thread_status(thread)
}

fn local_settled_status(link: &RuntimeTaskLink) -> Option<String> {
    link.completed_at?;
    match link
        .status
        .replace(['_', '-'], "")
        .to_ascii_lowercase()
        .as_str()
    {
        "failed" | "error" | "systemerror" => Some("failed".to_owned()),
        "cancelled" | "canceled" | "interrupted" | "aborted" => Some("cancelled".to_owned()),
        "done" | "completed" | "complete" | "succeeded" | "success" => Some("done".to_owned()),
        _ => None,
    }
}

fn task_turn_status(thread: &Value, running: bool) -> Option<String> {
    if running {
        return Some("inProgress".to_owned());
    }
    thread
        .get("turns")
        .and_then(Value::as_array)
        .and_then(|turns| turns.last())
        .and_then(|turn| string_field(turn, "status"))
        .map(normalize_codex_turn_status)
}

pub(super) fn codex_thread_has_in_progress_turn(thread: &Value) -> bool {
    codex_thread_has_in_progress_turn_after(thread, None)
}

fn codex_thread_has_in_progress_turn_after(
    thread: &Value,
    local_completed_at: Option<i64>,
) -> bool {
    thread
        .get("turns")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|turn| {
            string_field(turn, "status").is_some_and(|status| runtime_status_is_running(&status))
        })
        .any(|turn| {
            let Some(completed_at) = local_completed_at else {
                return true;
            };
            timestamp_ms_field(turn, "startedAt")
                .or_else(|| timestamp_ms_field(turn, "started_at"))
                .is_some_and(|started_at| started_at > completed_at)
        })
}

pub(super) fn codex_thread_in_progress_turn_id(thread: &Value) -> Option<String> {
    thread
        .get("turns")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .rev()
        .find(|turn| {
            string_field(turn, "status").is_some_and(|status| runtime_status_is_running(&status))
        })
        .and_then(|turn| string_field(turn, "id"))
}

pub(super) fn codex_thread_terminal_task_status(thread: &Value) -> Option<&'static str> {
    let status = thread
        .get("turns")
        .and_then(Value::as_array)
        .and_then(|turns| turns.last())
        .and_then(|turn| string_field(turn, "status"))?;
    match status.replace(['_', '-'], "").to_ascii_lowercase().as_str() {
        "inprogress" | "running" | "active" => None,
        "interrupted" | "cancelled" | "canceled" | "aborted" => Some("cancelled"),
        "failed" | "error" => Some("failed"),
        "completed" | "done" => Some("done"),
        _ => None,
    }
}

fn normalize_codex_turn_status(status: String) -> String {
    match status.replace(['_', '-'], "").to_ascii_lowercase().as_str() {
        "inprogress" | "running" | "active" => "inProgress".to_owned(),
        "interrupted" | "cancelled" | "canceled" | "aborted" => "interrupted".to_owned(),
        "failed" | "error" => "failed".to_owned(),
        _ => "completed".to_owned(),
    }
}

pub(super) fn runtime_status_is_running(status: &str) -> bool {
    matches!(
        status.replace(['_', '-'], "").to_ascii_lowercase().as_str(),
        "active" | "running" | "inprogress" | "busy" | "pending"
    )
}

pub(super) fn codex_thread_status_type(thread: &Value) -> Option<String> {
    let status = thread.get("status")?;
    status.as_str().map(str::to_owned).or_else(|| {
        status
            .get("type")
            .and_then(Value::as_str)
            .map(str::to_owned)
    })
}

#[cfg(test)]
mod tests;
