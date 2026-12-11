// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::runtime_work::conversation_sessions::{
    HISTORY_PRUNED_THROUGH, PENDING_ISSUE_START, ROLLOUT_OBSERVATION, SEGMENT_NATIVE_HOME,
    SESSIONS_KEY,
};
use std::{
    cmp::Reverse,
    collections::{btree_map::Entry, BTreeMap, BTreeSet, HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use super::local_execution::PersistedLocalExecution;
use super::response::{RuntimeTaskLink, RuntimeWorkspaceLink};
use super::util::normalize_workspace_path;

mod indexed_tasks;
pub(super) mod segment_retention;
use indexed_tasks::IndexedTasks;
use segment_retention::{ClosedHistoryChange, SegmentRetentionIndex};

const INDEX_VERSION: u64 = 1;
const DELETED_ARCHIVED_TASK_ID_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const DELETED_ARCHIVED_TASK_ID_MAX_COUNT: usize = 2_000;
pub(super) const OWNER_STOPPED_THROUGH: &str = "standInOwnerStoppedThroughRevision";
const PERSISTED_RUNTIME_HANDLE_KEYS: &[&str] = &[
    "standInIdentityHistorical",
    "answeredAsyncQuestions",
    "pendingAsyncQuestions",
    "mcpAppContexts",
    "cloudProjectId",
    "cloud_project_id",
    "cloudCollaborationRound",
    "collaborationManagerContext",
    "collaborationDispatchTaskId",
    "cloudTranscript",
    "executionRequest",
    "execution_request",
    "executorSession",
    "goal",
    "lastTurnId",
    "modelSelection",
    "model_selection",
    "origin",
    "personalRuntimeControl",
    "personalRuntimeControlScope",
    super::stand_in_task_permissions::TASK_PERMISSIONS,
    "standInTaskPermissionsAccount",
    "standInOwnerRequest",
    OWNER_STOPPED_THROUGH,
    "standInResult",
    "standInResultReceipt",
    "assignmentReceiptState",
    "standInRoleConsumedResults",
    "standInIssueWakeups",
    PENDING_ISSUE_START,
    "startupFailure",
    "standInPublicTurn",
    "standInIssueReplies",
    "overloadRecoveryTurnIds",
    "quotaWait",
    "runtime",
    "supersededTranscriptTurnIds",
    super::native_transcript::SUPERSEDED_TRANSCRIPT_RESTORES,
    "threadPath",
    "wegentTeam",
    "turnIdsBySubtask",
    "userMessagePresentations",
    "changeRequests",
    SESSIONS_KEY,
    HISTORY_PRUNED_THROUGH,
    SEGMENT_NATIVE_HOME,
    ROLLOUT_OBSERVATION,
    super::handler::NATIVE_CHILDREN,
    super::handler::NATIVE_CHILD_RESULTS,
    super::handler::NATIVE_CHILD_PARENT_OUTCOME,
    "connectionEventSubscriptions",
];

#[derive(Clone)]
pub(crate) struct RuntimeWorkStore {
    index_path: PathBuf,
    telemetry: Arc<telemetry::Telemetry>,
    index: Arc<Mutex<RuntimeWorkIndex>>,
    index_file: Arc<Mutex<IndexFileState>>,
    write_lock: Arc<Mutex<()>>,
    last_written_payload: Arc<Mutex<Option<Vec<u8>>>>,
    #[cfg(test)]
    write_attempts: Arc<AtomicU64>,
    #[cfg(test)]
    full_task_reads: Arc<AtomicU64>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
struct RuntimeWorkIndex {
    version: u64,
    tasks: IndexedTasks,
    #[serde(skip)]
    segment_retention: SegmentRetentionIndex,
    #[serde(skip)]
    workspace_tasks: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    workspace_blockers: BTreeMap<String, usize>,
    workspace_last_unlinked: HashMap<String, i64>,
    #[serde(skip)]
    role_children: BTreeMap<RoleChildKey, BTreeSet<String>>,
    workspaces: HashMap<String, RuntimeWorkspaceLink>,
    issue_conversations: HashMap<String, String>,
    identity_conversations: HashMap<String, String>,
    identity_conversation_instances: HashMap<String, String>,
    deleted_issue_wakeups: HashMap<String, Vec<String>>,
    deleted_role_attempts: HashMap<String, DeletedRoleAttempt>,
    #[serde(default, deserialize_with = "deserialize_deleted_archived_task_ids")]
    deleted_archived_task_ids: HashMap<String, i64>,
}

pub(super) fn assistant_task_owner(origin: &Value) -> Option<(i64, &str)> {
    if origin["initiatedBy"] != "stand_in"
        && !matches!(
            origin["type"].as_str(),
            Some("stand_in_identity" | "stand_in_coordinator" | "stand_in_schedule")
        )
    {
        return None;
    }
    Some((
        origin["userId"].as_i64()?,
        origin["standInId"].as_str().unwrap_or("@primary"),
    ))
}

pub(super) fn workspace_task_key(path: &str) -> String {
    if cfg!(windows) {
        return normalize_workspace_path(
            &crate::path_compat::strip_windows_verbatim_prefix(Path::new(path)).to_string_lossy(),
        );
    }
    normalize_workspace_path(path)
}

fn task_unlink_key(task_id: &str) -> String {
    // A worktree path cannot contain a NUL byte.
    format!("\0{task_id}")
}

pub(super) fn last_worktree_unlink(
    times: &HashMap<String, i64>,
    task_id: &str,
    path: &str,
) -> Option<i64> {
    times
        .get(&workspace_task_key(path))
        .max(times.get(&task_unlink_key(task_id)))
        .copied()
}

fn blocks_archived_cleanup(task: &RuntimeTaskLink) -> bool {
    task.running || task.status != "archived"
}

fn task_workspace(task: &RuntimeTaskLink) -> (Vec<String>, bool) {
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    let mut push_key = |path: &str| {
        if path.trim().is_empty() {
            return;
        }
        let key = workspace_task_key(path);
        if seen.insert(key.clone()) {
            keys.push(key);
        }
    };
    push_key(&task.workspace_path);
    for path in &task.managed_worktree_paths {
        push_key(path);
    }
    if keys.is_empty() {
        keys.push(workspace_task_key(&task.workspace_path));
    }
    (keys, blocks_archived_cleanup(task))
}

impl RuntimeWorkIndex {
    fn advance_task_revision(&self, link: &mut RuntimeTaskLink) {
        if let Some(previous) = self.tasks.get(&link.local_task_id) {
            // A native archive/restore receipt may arrive after the role starts a new conversation.
            if previous.runtime_handle["standInIdentityHistorical"] == true {
                link.runtime_handle["standInIdentityHistorical"] = Value::Bool(true);
            }
            MetadataSnapshot::capture(previous).advance(link);
        } else if link.snapshot_revision.is_none() {
            link.snapshot_revision = Some(next_snapshot_revision(None));
        }
    }

    fn insert_task(&mut self, task: RuntimeTaskLink) {
        let id = task.local_task_id.clone();
        if task.status != "archived" {
            self.remove_deleted_role_attempt(&task);
        }
        let workspace = task_workspace(&task);
        let role_child = RoleChildKey::from_task(&task);
        self.segment_retention.replace(&task, self.tasks.get(&id));
        let previous = self.tasks.insert(id.clone(), task);
        self.update_workspace_task(&id, previous.as_ref().map(task_workspace), workspace);
        self.update_role_child_task(
            &id,
            previous.as_ref().and_then(RoleChildKey::from_task),
            role_child,
        );
    }

    fn rebuild_task_indexes(&mut self) {
        self.workspace_tasks.clear();
        self.workspace_blockers.clear();
        self.role_children.clear();
        self.segment_retention = SegmentRetentionIndex::default();
        for (id, task) in self.tasks.iter() {
            self.segment_retention.replace(task, None);
            let (workspaces, blocker) = task_workspace(task);
            for workspace in workspaces {
                self.workspace_tasks
                    .entry(workspace.clone())
                    .or_default()
                    .insert(id.clone());
                if blocker {
                    *self.workspace_blockers.entry(workspace).or_default() += 1;
                }
            }
            if let Some(key) = RoleChildKey::from_task(task) {
                self.role_children
                    .entry(key)
                    .or_default()
                    .insert(id.clone());
            }
        }
        self.reconstruct_missing_identity_conversations();
    }

    fn remove_workspace_blocker(&mut self, workspace: &str) {
        if let std::collections::btree_map::Entry::Occupied(mut entry) =
            self.workspace_blockers.entry(workspace.to_owned())
        {
            *entry.get_mut() -= 1;
            if *entry.get() == 0 {
                entry.remove();
            }
        }
    }

    fn remove_single_workspace_task(&mut self, workspace: &str, blocker: bool, id: &str) {
        if blocker {
            self.remove_workspace_blocker(workspace);
        }
        if let Entry::Occupied(mut entry) = self.workspace_tasks.entry(workspace.to_owned()) {
            entry.get_mut().remove(id);
            if entry.get().is_empty() {
                entry.remove();
                self.workspace_last_unlinked
                    .insert(workspace.to_owned(), current_time_ms());
            }
        }
    }

    fn remove_workspace_task(&mut self, (workspaces, blocker): (Vec<String>, bool), id: &str) {
        for workspace in workspaces {
            self.remove_single_workspace_task(&workspace, blocker, id);
        }
    }

    fn update_workspace_task(
        &mut self,
        id: &str,
        previous: Option<(Vec<String>, bool)>,
        (workspaces, blocker): (Vec<String>, bool),
    ) {
        let next_set: HashSet<&str> = workspaces.iter().map(String::as_str).collect();
        let mut retained = HashSet::new();
        if let Some((previous_workspaces, was_blocker)) = previous {
            for prev in previous_workspaces {
                if next_set.contains(prev.as_str()) {
                    match (was_blocker, blocker) {
                        (true, false) => self.remove_workspace_blocker(&prev),
                        (false, true) => {
                            *self.workspace_blockers.entry(prev.clone()).or_default() += 1
                        }
                        _ => {}
                    }
                    retained.insert(prev);
                } else {
                    self.remove_single_workspace_task(&prev, was_blocker, id);
                }
            }
        }
        for workspace in workspaces {
            if retained.contains(&workspace) {
                continue;
            }
            if blocker {
                *self
                    .workspace_blockers
                    .entry(workspace.clone())
                    .or_default() += 1;
            }
            self.workspace_tasks
                .entry(workspace)
                .or_default()
                .insert(id.to_owned());
        }
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct PersistedRuntimeWorkIndex {
    version: u64,
    tasks: HashMap<String, PersistedRuntimeTask>,
    workspace_last_unlinked: HashMap<String, i64>,
    workspaces: HashMap<String, RuntimeWorkspaceLink>,
    issue_conversations: HashMap<String, String>,
    identity_conversations: HashMap<String, String>,
    identity_conversation_instances: HashMap<String, String>,
    deleted_issue_wakeups: HashMap<String, Vec<String>>,
    deleted_role_attempts: HashMap<String, DeletedRoleAttempt>,
    #[serde(default, deserialize_with = "deserialize_deleted_archived_task_ids")]
    deleted_archived_task_ids: HashMap<String, i64>,
}

#[derive(Serialize)]
struct PersistedIndexMetadata<'a> {
    version: u64,
    workspace_last_unlinked: &'a HashMap<String, i64>,
    workspaces: &'a HashMap<String, RuntimeWorkspaceLink>,
    issue_conversations: &'a HashMap<String, String>,
    identity_conversations: &'a HashMap<String, String>,
    identity_conversation_instances: &'a HashMap<String, String>,
    deleted_issue_wakeups: &'a HashMap<String, Vec<String>>,
    deleted_role_attempts: &'a HashMap<String, DeletedRoleAttempt>,
    deleted_archived_task_ids: &'a HashMap<String, i64>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(from = "PersistedRuntimeTaskInput")]
#[serde(default)]
struct PersistedRuntimeTask {
    snapshot_revision: Option<String>,
    local_task_id: String,
    thread_id: Option<String>,
    workspace_path: String,
    title: String,
    runtime: String,
    archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_execution: Option<PersistedLocalExecution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gateway_binding: Option<crate::agents::model_gateway::GatewayBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    execution_backend: Option<super::response::ExecutionBackend>,
    continuable: bool,
    goal_status: Option<String>,
    goal_execution_status: Option<String>,
    interaction_status: Option<String>,
    supervisor: Option<super::response::RuntimeSupervisorState>,
    created_at: i64,
    updated_at: i64,
    recency_at: i64,
    runtime_handle: Value,
    parent: Option<Value>,
    ephemeral: bool,
    runtime_project_key: Option<String>,
    runtime_workspace_roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    managed_worktree_paths: Vec<String>,
    project_instructions: String,
    project_plugin_ids: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct PersistedRuntimeTaskInput {
    snapshot_revision: Option<String>,
    local_task_id: String,
    thread_id: Option<String>,
    workspace_path: String,
    title: String,
    runtime: String,
    archived: bool,
    local_execution: Option<PersistedLocalExecution>,
    gateway_binding: Option<crate::agents::model_gateway::GatewayBinding>,
    execution_backend: Option<super::response::ExecutionBackend>,
    status: Option<String>,
    continuable: bool,
    goal_status: Option<String>,
    goal_execution_status: Option<String>,
    interaction_status: Option<String>,
    supervisor: Option<super::response::RuntimeSupervisorState>,
    created_at: i64,
    updated_at: i64,
    recency_at: i64,
    runtime_handle: Value,
    parent: Option<Value>,
    ephemeral: bool,
    runtime_project_key: Option<String>,
    runtime_workspace_roots: Vec<String>,
    managed_worktree_paths: Vec<String>,
    project_instructions: String,
    project_plugin_ids: Vec<String>,
}

impl From<PersistedRuntimeTaskInput> for PersistedRuntimeTask {
    fn from(input: PersistedRuntimeTaskInput) -> Self {
        Self {
            snapshot_revision: input.snapshot_revision,
            local_execution: input.local_execution,
            gateway_binding: input.gateway_binding,
            execution_backend: input.execution_backend,
            local_task_id: input.local_task_id,
            thread_id: input.thread_id,
            workspace_path: input.workspace_path,
            title: input.title,
            runtime: input.runtime,
            archived: input.archived
                || input
                    .status
                    .as_deref()
                    .is_some_and(|status| status.eq_ignore_ascii_case("archived")),
            continuable: input.continuable,
            goal_status: input.goal_status,
            goal_execution_status: input.goal_execution_status,
            interaction_status: input.interaction_status,
            supervisor: input.supervisor,
            created_at: input.created_at,
            updated_at: input.updated_at,
            recency_at: input.recency_at,
            runtime_handle: input.runtime_handle,
            parent: input.parent,
            ephemeral: input.ephemeral,
            runtime_project_key: input.runtime_project_key,
            runtime_workspace_roots: input.runtime_workspace_roots,
            managed_worktree_paths: input.managed_worktree_paths,
            project_instructions: input.project_instructions,
            project_plugin_ids: input.project_plugin_ids,
        }
    }
}

impl PersistedRuntimeTask {
    fn from_runtime(link: &RuntimeTaskLink) -> Self {
        Self {
            snapshot_revision: link.snapshot_revision.clone(),
            local_execution: PersistedLocalExecution::from_runtime(link),
            gateway_binding: link.gateway_binding.clone(),
            execution_backend: link.execution_backend.clone(),
            local_task_id: link.local_task_id.clone(),
            thread_id: link.thread_id.clone(),
            workspace_path: link.workspace_path.clone(),
            title: link.title.clone(),
            runtime: link.runtime.clone(),
            archived: link.status == "archived",
            continuable: link.continuable,
            goal_status: link.goal_status.clone(),
            goal_execution_status: link.goal_execution_status.clone(),
            interaction_status: link.interaction_status.clone(),
            supervisor: link.supervisor.clone(),
            created_at: link.created_at,
            updated_at: link.updated_at,
            recency_at: link.recency_at,
            runtime_handle: persisted_runtime_handle(&link.runtime_handle, &link.runtime),
            parent: link.parent.clone(),
            ephemeral: link.ephemeral,
            runtime_project_key: link.runtime_project_key.clone(),
            runtime_workspace_roots: link.runtime_workspace_roots.clone(),
            managed_worktree_paths: link.managed_worktree_paths.clone(),
            project_instructions: link.project_instructions.clone(),
            project_plugin_ids: link.project_plugin_ids.clone(),
        }
    }

    fn into_runtime(self) -> RuntimeTaskLink {
        let execution = self.local_execution.clone();
        // A native Codex input request belongs to the previous process.
        let interaction_status = self
            .interaction_status
            .filter(|status| self.runtime != "codex" || status != "waitingForUserInput");
        let recency_at = if self.recency_at > 0 {
            self.recency_at
        } else {
            self.updated_at.max(self.created_at)
        };
        let mut task = RuntimeTaskLink {
            snapshot_revision: self.snapshot_revision,
            local_task_id: self.local_task_id,
            thread_id: self.thread_id,
            workspace_path: self.workspace_path,
            title: self.title,
            runtime: self.runtime.clone(),
            status: if self.archived {
                "archived".to_owned()
            } else {
                "active".to_owned()
            },
            running: false,
            continuable: self.continuable,
            thread_status: "notLoaded".to_owned(),
            turn_status: None,
            goal_status: self.goal_status,
            goal_execution_status: self.goal_execution_status,
            interaction_status,
            supervisor: self.supervisor,
            git_info: None,
            created_at: self.created_at,
            updated_at: self.updated_at,
            recency_at,
            completed_at: None,
            runtime_handle: persisted_runtime_handle(&self.runtime_handle, &self.runtime),
            task_list_connection_events: Default::default(),
            execution_state: None,
            gateway_binding: self.gateway_binding,
            execution_backend: self.execution_backend,
            parent: self.parent,
            ephemeral: self.ephemeral,
            runtime_project_key: self.runtime_project_key,
            runtime_workspace_roots: self.runtime_workspace_roots,
            managed_worktree_paths: self.managed_worktree_paths,
            project_instructions: self.project_instructions,
            project_plugin_ids: self.project_plugin_ids,
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
        };
        if let Some(execution) = execution {
            execution.restore(&mut task);
        }
        task.restore_legacy_supervisor_review();
        task
    }

    fn apply_to(self, task: &mut RuntimeTaskLink) {
        task.gateway_binding = self.gateway_binding;
        task.execution_backend = self.execution_backend;
        task.thread_id = self.thread_id;
        task.workspace_path = self.workspace_path;
        task.title = self.title;
        task.runtime = self.runtime;
        task.continuable = self.continuable;
        task.goal_status = self.goal_status;
        task.goal_execution_status = self.goal_execution_status;
        task.interaction_status = self.interaction_status;
        task.supervisor = self.supervisor;
        task.created_at = self.created_at;
        task.updated_at = self.updated_at;
        task.recency_at = if self.recency_at > 0 {
            self.recency_at
        } else {
            self.updated_at.max(self.created_at)
        };
        task.runtime_handle = merge_persisted_runtime_handle(
            &task.runtime_handle,
            self.runtime_handle,
            &task.runtime,
        );
        task.parent = self.parent;
        task.ephemeral = self.ephemeral;
        task.runtime_project_key = self.runtime_project_key;
        task.runtime_workspace_roots = self.runtime_workspace_roots;
        task.managed_worktree_paths = self.managed_worktree_paths;
        task.project_instructions = self.project_instructions;
        task.project_plugin_ids = self.project_plugin_ids;

        if !task.running {
            if let Some(execution) = self.local_execution {
                execution.restore(task);
            }
        }
        if self.archived {
            task.status = "archived".to_owned();
        } else if task.status == "archived" {
            task.status = "active".to_owned();
        }
        task.restore_legacy_supervisor_review();
    }
}

fn persisted_runtime_handle(runtime_handle: &Value, runtime: &str) -> Value {
    let mut persisted = runtime_handle
        .as_object()
        .into_iter()
        .flat_map(|runtime_handle| runtime_handle.iter())
        .filter(|(key, _)| {
            PERSISTED_RUNTIME_HANDLE_KEYS.contains(&key.as_str())
                || (runtime == "claude_code" && key.as_str() == "messages")
        })
        .filter(|(key, _)| key.as_str() != "wegentTeam")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<serde_json::Map<String, Value>>();
    if let Some(team_id) = runtime_handle
        .get("wegentTeam")
        .and_then(|team| team.get("id"))
        .cloned()
    {
        persisted.insert(
            "wegentTeam".to_owned(),
            serde_json::json!({ "id": team_id }),
        );
    }
    Value::Object(persisted)
}

fn merge_persisted_runtime_handle(current: &Value, persisted: Value, runtime: &str) -> Value {
    let mut merged = persisted_runtime_handle(&persisted, runtime)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let current = current.as_object();
    // Materialized profiles and coordinator identities remain memory-only.
    for key in [
        "queuePosition",
        "lastError",
        "lastErrorCode",
        "collaborationMemberRuntimeProfiles",
        "collaborationCoordinatorIdentity",
    ] {
        if let Some(value) = current.and_then(|runtime_handle| runtime_handle.get(key)) {
            merged.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(merged)
}

fn persisted_task_fingerprint(task: &RuntimeTaskLink) -> Vec<u8> {
    let mut persisted = PersistedRuntimeTask::from_runtime(task);
    persisted.updated_at = 0;
    persisted.snapshot_revision = None;
    serde_json::to_vec(&persisted).unwrap_or_default()
}

fn next_snapshot_revision(previous: Option<&str>) -> String {
    let previous = previous
        .and_then(|revision| revision.parse::<u64>().ok())
        .unwrap_or_default();
    super::events::next_runtime_event_sequence()
        .max(previous.saturating_add(1))
        .to_string()
}

struct MetadataSnapshot {
    fingerprint: Vec<u8>,
    revision: Option<String>,
}

impl MetadataSnapshot {
    fn capture(task: &RuntimeTaskLink) -> Self {
        Self {
            fingerprint: persisted_task_fingerprint(task),
            revision: task.snapshot_revision.clone(),
        }
    }

    fn advance(&self, task: &mut RuntimeTaskLink) -> bool {
        let changed = self.fingerprint != persisted_task_fingerprint(task);
        task.snapshot_revision = if changed {
            Some(next_snapshot_revision(self.revision.as_deref()))
        } else {
            self.revision.clone()
        };
        changed
    }
}

fn persisted_index_requires_migration(index: &PersistedRuntimeWorkIndex) -> bool {
    index.tasks.values().any(|task| {
        task.runtime_handle != persisted_runtime_handle(&task.runtime_handle, &task.runtime)
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct IndexFileSignature {
    len: u64,
    modified_ns: u128,
}

struct IndexFileState {
    signature: Option<IndexFileSignature>,
    readable: bool,
}

fn provider_thread_ids(link: &RuntimeTaskLink) -> impl Iterator<Item = &str> {
    let session = (link.runtime == "claude_code")
        .then(|| link.runtime_handle["executorSession"]["sessionId"].as_str())
        .flatten();
    link.thread_id.as_deref().into_iter().chain(session)
}

impl RuntimeWorkStore {
    pub(super) fn index_path(&self) -> &Path {
        &self.index_path
    }

    pub fn new(index_path: PathBuf) -> Self {
        let index_signature = index_file_signature(&index_path);
        let persisted_index = read_persisted_index_from_path(&index_path);
        let readable = persisted_index
            .as_ref()
            .is_some_and(|index| index.version == INDEX_VERSION);
        let persisted_index = persisted_index.unwrap_or_default();
        let migration_required = persisted_index_requires_migration(&persisted_index);
        let mut index = persisted_index_into_runtime(persisted_index);
        let last_written_payload = (!migration_required)
            .then(|| serialize_index(&mut index).ok())
            .flatten();
        let store = Self {
            telemetry: Arc::default(),
            index_path,
            index: Arc::new(Mutex::new(index)),
            index_file: Arc::new(Mutex::new(IndexFileState {
                signature: index_signature,
                readable,
            })),
            write_lock: Arc::new(Mutex::new(())),
            last_written_payload: Arc::new(Mutex::new(last_written_payload)),
            #[cfg(test)]
            write_attempts: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            full_task_reads: Arc::new(AtomicU64::new(0)),
        };
        if migration_required {
            store.persist_current_index();
        }
        store
    }

    pub fn from_env() -> Self {
        let store = Self::new(default_index_path());
        store.set_telemetry_path(crate::task_runtime::LocalTaskStore::default_path());
        store
    }

    /// Reconcile the shared index with the Goals this executor actually recovered.
    pub(super) fn restore_goal_execution_statuses(
        &self,
        recovered_status: impl Fn(&str) -> Option<&'static str>,
    ) {
        let mut index = self.index.lock().expect("runtime work index poisoned");
        let changes: Vec<_> = index
            .tasks
            .iter()
            .filter_map(|(id, task)| {
                let previous = task.goal_execution_status.as_deref();
                let next = recovered_status(&task.local_task_id).or_else(|| {
                    (task.goal_status.as_deref() == Some("active")
                        && super::util::is_codex_runtime(&task.runtime)
                        && matches!(previous, Some("running" | "recovering")))
                    .then_some("needsAttention")
                });
                next.filter(|status| Some(*status) != previous)
                    .map(|status| (id.clone(), status))
            })
            .collect();
        for (id, status) in &changes {
            index
                .tasks
                .update(id, |task| {
                    task.goal_execution_status = Some((*status).to_owned());
                    task.snapshot_revision =
                        Some(next_snapshot_revision(task.snapshot_revision.as_deref()));
                })
                .expect("Goal task still indexed");
        }
        drop(index);
        if !changes.is_empty() {
            self.persist_current_index();
        }
    }

    pub(super) fn active_assistant_tasks(
        &self,
        user: i64,
        role: &str,
    ) -> Result<Vec<String>, String> {
        if !self.task_index_is_readable()
            && !fs::metadata(&self.index_path)
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        {
            return Err("Runtime task index is unavailable".into());
        }
        self.index
            .lock()
            .map(|index| index.tasks.active_assistant_tasks(user, role))
            .map_err(|_| "Runtime task index lock is unavailable".into())
    }

    pub fn list_task_summaries(&self, include_archived: bool) -> Vec<RuntimeTaskLink> {
        self.list_filtered_task_summaries(include_archived, |_| true)
    }

    pub(super) fn task_index_is_readable(&self) -> bool {
        self.refresh_index_from_disk(true);
        self.index_file.lock().is_ok_and(|file| file.readable)
    }

    pub(super) fn worktree_unlink_times(&self) -> HashMap<String, i64> {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .map(|index| index.workspace_last_unlinked.clone())
            .unwrap_or_default()
    }

    pub(super) fn with_reclaimable_worktree<T>(
        &self,
        task_id: &str,
        path: &str,
        allow_archived: bool,
        run: impl FnOnce(Option<i64>) -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        self.refresh_index_from_disk_if_changed();
        let index = self
            .index
            .lock()
            .map_err(|_| "Runtime task index lock is unavailable".to_owned())?;
        if !self.index_file.lock().is_ok_and(|file| file.readable)
            || fs::File::open(&self.index_path).is_err()
        {
            return Err("Runtime task index is unreadable".to_owned());
        }
        let key = workspace_task_key(path);
        let linked = if allow_archived {
            index.workspace_blockers.contains_key(&key)
        } else {
            index.workspace_tasks.contains_key(&key)
        };
        if index
            .tasks
            .get(task_id)
            .is_some_and(|task| !allow_archived || blocks_archived_cleanup(task))
            || linked
        {
            return Ok(None);
        }
        run(last_worktree_unlink(
            &index.workspace_last_unlinked,
            task_id,
            path,
        ))
        .map(Some)
    }

    pub(super) fn background_terminal_count(&self) -> usize {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .map_or(0, |index| index.tasks.background_terminal_count())
    }

    pub(super) fn workspace_task_summaries(
        &self,
        path: &str,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Some(index) = self.index.lock().ok() else {
            return Vec::new();
        };
        index
            .workspace_tasks
            .get(&workspace_task_key(path))
            .into_iter()
            .flatten()
            .filter_map(|id| index.tasks.get(id))
            .filter(|task| matches_task(task))
            .map(RuntimeTaskLink::list_summary)
            .collect()
    }

    pub(super) fn list_filtered_task_summaries(
        &self,
        include_archived: bool,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> Vec<RuntimeTaskLink> {
        self.list_filtered_task_values(
            include_archived,
            matches_task,
            RuntimeTaskLink::list_summary,
        )
    }

    pub(super) fn list_filtered_task_values<T>(
        &self,
        include_archived: bool,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
        project: impl Fn(&RuntimeTaskLink) -> T,
    ) -> Vec<T> {
        self.refresh_index_from_disk_if_changed();
        let Some(index) = self.index.lock().ok() else {
            return Vec::new();
        };
        let mut tasks = index
            .tasks
            .values()
            .filter(|task| include_archived || task.status != "archived")
            .filter(|task| matches_task(task))
            .collect::<Vec<_>>();
        tasks.sort_by_key(|task| Reverse(task.updated_at));
        tasks.into_iter().map(project).collect()
    }

    pub(super) fn deferred_native_child_results(
        &self,
        after: Option<(&str, &str)>,
        limit: usize,
    ) -> Vec<(String, String, Value)> {
        self.index
            .lock()
            .map(|index| index.tasks.deferred_native_child_results(after, limit))
            .unwrap_or_default()
    }

    pub(super) fn any_unarchived_task(
        &self,
        matches: impl FnMut(&RuntimeTaskLink) -> bool,
    ) -> bool {
        self.refresh_index_from_disk_if_changed();
        self.index.lock().is_ok_and(|index| {
            index
                .tasks
                .values()
                .filter(|task| task.status != "archived")
                .any(matches)
        })
    }

    pub fn get_task(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        #[cfg(test)]
        self.full_task_reads.fetch_add(1, Ordering::Relaxed);
        self.read_task(local_task_id, Clone::clone)
    }

    #[cfg(test)]
    pub fn full_task_read_count(&self) -> u64 {
        self.full_task_reads.load(Ordering::Relaxed)
    }

    pub fn get_task_summary(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.read_task(local_task_id, RuntimeTaskLink::list_summary)
    }

    /// Read task metadata without copying its buffered transcript.
    pub fn read_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        self.read_loaded_task(local_task_id, read)
    }

    /// Read the live index after an explicit refresh outside another subsystem's lock.
    pub(super) fn read_loaded_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.index.lock().ok()?.tasks.get(local_task_id).map(read)
    }

    // The caller has already refreshed the index outside the native writer.
    // Recheck freshness under the store locks before inspecting the selected task.
    pub(super) fn try_read_current_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> io::Result<Option<T>> {
        fn unavailable<T>(error: std::sync::TryLockError<T>) -> io::Error {
            match error {
                std::sync::TryLockError::WouldBlock => io::ErrorKind::WouldBlock.into(),
                std::sync::TryLockError::Poisoned(_) => {
                    io::Error::other("Runtime index lock poisoned")
                }
            }
        }
        let _write = self.write_lock.try_lock().map_err(unavailable)?;
        let index = self.index.try_lock().map_err(unavailable)?;
        let file = self.index_file.try_lock().map_err(unavailable)?;
        let signature = index_file_signature(&self.index_path);
        if file.signature != signature {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if signature.is_none() || !file.readable {
            return Ok(None);
        }
        Ok(index.tasks.get(local_task_id).map(read))
    }

    pub(super) fn read_retained_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().ok()?;
        let task = index.tasks.get(local_task_id)?;
        let now_ms = current_time_ms();
        let is_deleted = |id: &str| {
            index
                .deleted_archived_task_ids
                .get(id)
                .is_some_and(|time| valid_archive_tombstone(id, *time, now_ms))
        };
        if is_deleted(local_task_id) || task.thread_id.as_deref().is_some_and(is_deleted) {
            return None;
        }
        Some(read(task))
    }

    pub(super) fn catalog_threads(&self) -> (HashMap<String, String>, HashSet<String>) {
        self.refresh_index_from_disk_if_changed();
        let mut owners = HashMap::new();
        let mut closed = HashSet::new();
        if let Ok(index) = self.index.lock() {
            for (id, link) in index.tasks.iter() {
                for thread in provider_thread_ids(link) {
                    owners
                        .entry(thread.to_owned())
                        .or_insert_with(|| id.clone());
                }
                if link
                    .runtime_handle
                    .get(super::conversation_sessions::SESSIONS_KEY)
                    .is_some()
                {
                    closed.extend(
                        super::conversation_sessions::stored_sessions(link)
                            .unwrap_or_default()
                            .into_iter()
                            .map(|session| session.thread_id),
                    );
                }
            }
        }
        (owners, closed)
    }

    pub fn find_summary_by_thread_id(&self, thread_id: &str) -> Option<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .ok()?
            .tasks
            .values()
            .find(|link| provider_thread_ids(link).any(|id| id == thread_id))
            .map(RuntimeTaskLink::list_summary)
    }

    pub fn is_deleted_archived_task_id(&self, task_id: &str) -> bool {
        self.read_deleted_archived_ids(|ids| ids.contains_key(task_id))
    }

    pub(super) fn deleted_archived_ids(&self) -> std::collections::HashSet<String> {
        self.read_deleted_archived_ids(|ids| ids.keys().cloned().collect())
    }

    fn read_deleted_archived_ids<T: Default>(
        &self,
        read: impl FnOnce(&HashMap<String, i64>) -> T,
    ) -> T {
        self.refresh_index_from_disk_if_changed();
        let Some(mut index) = self.index.lock().ok() else {
            return T::default();
        };
        let before_deleted_count = index.deleted_archived_task_ids.len();
        prune_deleted_archived_task_ids(&mut index.deleted_archived_task_ids, current_time_ms());
        let deleted = read(&index.deleted_archived_task_ids);
        let should_persist = index.deleted_archived_task_ids.len() != before_deleted_count;
        drop(index);
        if should_persist {
            self.persist_current_index();
        }
        deleted
    }

    #[cfg(test)]
    pub fn mark_deleted_archived_task_ids(
        &self,
        task_ids: impl IntoIterator<Item = String>,
    ) -> io::Result<()> {
        self.mark_deleted_archived_tasks(task_ids, None)
    }

    pub fn mark_deleted_archived_link(&self, link: &RuntimeTaskLink) -> io::Result<()> {
        let ids = std::iter::once(link.local_task_id.clone()).chain(link.thread_id.iter().cloned());
        self.mark_deleted_archived_tasks(ids, Some(link))
    }

    fn mark_deleted_archived_tasks(
        &self,
        task_ids: impl IntoIterator<Item = String>,
        link: Option<&RuntimeTaskLink>,
    ) -> io::Result<()> {
        let now_ms = current_time_ms();
        self.change_index(|index| {
            for task_id in task_ids {
                if !task_id.trim().is_empty() {
                    snapshot_deleted_issue_wakeups(index, &task_id);
                    index.deleted_archived_task_ids.insert(task_id, now_ms);
                }
            }
            if let Some(link) = link {
                index.snapshot_deleted_role_attempt(link);
            }
            prune_deleted_archived_task_ids(&mut index.deleted_archived_task_ids, now_ms);
            Ok(true)
        })
    }

    pub fn unmark_deleted_archived_link(&self, link: &RuntimeTaskLink) -> io::Result<()> {
        self.change_index(|index| {
            let mut changed = index.remove_deleted_role_attempt(link);
            for task_id in std::iter::once(&link.local_task_id).chain(link.thread_id.iter()) {
                changed |= index.deleted_archived_task_ids.remove(task_id).is_some();
            }
            Ok(changed)
        })
    }

    pub fn upsert_task(&self, mut link: RuntimeTaskLink) {
        self.refresh_index_from_disk_if_changed();
        let Some(mut index) = self.index.lock().ok() else {
            return;
        };
        index.advance_task_revision(&mut link);
        self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&link));
        index.insert_task(link);
        drop(index);
        self.persist_current_index();
        self.flush_stand_in();
    }

    /// A delegated task cannot be acknowledged until its link is durable.
    pub fn try_upsert_task(&self, link: RuntimeTaskLink) -> io::Result<RuntimeTaskLink> {
        self.try_upsert_task_if_source_matches(link, None, None, |_| true)
            .map(|link| link.expect("unconditional task upsert"))
    }

    pub(super) fn try_upsert_task_if_source_matches(
        &self,
        mut link: RuntimeTaskLink,
        source: Option<&str>,
        issue_identity: Option<&str>,
        matches: impl FnOnce(Option<&RuntimeTaskLink>) -> bool,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        let mut inserted = false;
        self.change_index_when(
            |index| {
                issue_identity.is_none_or(|identity| {
                    index.issue_conversations.get(identity).map(String::as_str) == source
                }) && matches(source.and_then(|source| index.tasks.get(source)))
            },
            |index| {
                index.advance_task_revision(&mut link);
                index.insert_task(link.clone());
                inserted = true;
                Ok(true)
            },
        )?;
        if !inserted {
            return Ok(None);
        }
        self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&link));
        self.flush_stand_in();
        Ok(Some(link))
    }

    pub fn update_task(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        self.update_task_with_persistence(local_task_id, updater, true, Clone::clone)
    }

    /// Mutate metadata without copying the task's in-memory transcript into a discarded result.
    pub fn update_task_without_snapshot(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_with_persistence(local_task_id, updater, true, |_| ())
    }

    /// Commit durable application metadata before making the update visible in memory.
    pub fn try_update_task(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_with_issue_binding(local_task_id, None, updater)
    }

    pub(super) fn try_update_task_with_issue_binding(
        &self,
        local_task_id: &str,
        issue_identity: Option<&str>,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_matching(
            local_task_id,
            issue_identity,
            |_| true,
            updater,
            ClosedHistoryChange::Detect,
            None,
        )
    }

    pub(super) fn try_update_task_when(
        &self,
        local_task_id: &str,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_matching(
            local_task_id,
            None,
            matches,
            updater,
            ClosedHistoryChange::Detect,
            None,
        )
    }

    /// Persist a single child result and update its delivery index after the write commits.
    pub(super) fn try_update_native_child_result(
        &self,
        local_task_id: &str,
        child: &str,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_matching(
            local_task_id,
            None,
            matches,
            updater,
            ClosedHistoryChange::Detect,
            Some(child),
        )
    }

    pub(super) fn try_update_task_segments(
        &self,
        local_task_id: &str,
        change: ClosedHistoryChange<'_>,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_matching(local_task_id, None, matches, updater, change, None)
    }

    fn try_update_task_matching(
        &self,
        local_task_id: &str,
        issue_identity: Option<&str>,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
        change: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        self.refresh_index_with_write_lock(true);
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        if issue_identity.is_some_and(|identity| {
            index.issue_conversations.get(identity).map(String::as_str) != Some(local_task_id)
        }) {
            return Ok(None);
        }
        let Some(link) = index.tasks.get(local_task_id) else {
            return Ok(None);
        };
        if matches!(
            change,
            ClosedHistoryChange::Retire | ClosedHistoryChange::Acknowledge
        ) && !index.segment_retention.validate_head(link)?
        {
            return Ok(None);
        }
        if !matches(link) {
            return Ok(None);
        }
        let mut updated = link.clone();
        let previous_workspace = task_workspace(&updated);
        let previous_role_child = RoleChildKey::from_task(&updated);
        let before = MetadataSnapshot::capture(&updated);
        updater(&mut updated);
        before.advance(&mut updated);
        let workspace = task_workspace(&updated);
        let next_keys: HashSet<&str> = workspace.0.iter().map(String::as_str).collect();
        let mut previous_unlinks = Vec::new();
        for prev in &previous_workspace.0 {
            if !next_keys.contains(prev.as_str())
                && index
                    .workspace_tasks
                    .get(prev)
                    .is_some_and(|ids| ids.len() == 1)
            {
                let prior = index
                    .workspace_last_unlinked
                    .insert(prev.clone(), current_time_ms());
                previous_unlinks.push((prev.clone(), prior));
            }
        }

        // Readers cannot observe the staged task while the index lock is held.
        // Leave the derived indexes untouched until the atomic write succeeds.
        let previous = index
            .tasks
            .replace_preserving_child_results(local_task_id.to_owned(), updated.clone())
            .expect("task still indexed");
        let written = serialize_index(&mut index)
            .map_err(io::Error::from)
            .and_then(|payload| {
                self.write_index_payload(&payload)?;
                Ok(payload)
            });
        let payload = match written {
            Ok(payload) => payload,
            Err(error) => {
                index
                    .tasks
                    .replace_preserving_child_results(local_task_id.to_owned(), previous);
                for (key, prior) in previous_unlinks {
                    if let Some(time) = prior {
                        index.workspace_last_unlinked.insert(key, time);
                    } else {
                        index.workspace_last_unlinked.remove(&key);
                    }
                }
                return Err(error);
            }
        };
        if let Some(child) = native_child {
            index
                .tasks
                .update_native_child_result_key(local_task_id, child);
        }
        index
            .segment_retention
            .update(&updated, Some(&previous), change);
        index.update_workspace_task(local_task_id, Some(previous_workspace), workspace);
        index.update_role_child_task(
            local_task_id,
            previous_role_child,
            RoleChildKey::from_task(&updated),
        );
        drop(index);
        *self.last_written_payload.lock().map_err(|_| poisoned())? = Some(payload);
        self.update_index_signature();
        Ok(Some(updated))
    }

    pub fn rekey_task_when(
        &self,
        local_task_id: &str,
        new_local_task_id: &str,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        if local_task_id != new_local_task_id && index.tasks.contains_key(new_local_task_id) {
            return None;
        }
        if !matches(index.tasks.get(local_task_id)?) {
            return None;
        }
        let mut task = index.tasks.remove(local_task_id)?;
        index.segment_retention.remove(local_task_id);
        if local_task_id != new_local_task_id {
            index
                .workspace_last_unlinked
                .insert(task_unlink_key(local_task_id), current_time_ms());
        }
        index.remove_workspace_task(task_workspace(&task), local_task_id);
        index.update_role_child_task(local_task_id, RoleChildKey::from_task(&task), None);
        let before = MetadataSnapshot::capture(&task);
        updater(&mut task);
        task.local_task_id = new_local_task_id.to_owned();
        before.advance(&mut task);
        let updated = task.clone();
        index.insert_task(task);
        drop(index);
        self.persist_current_index();
        Some(updated)
    }

    fn update_task_with_persistence<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
        persist: bool,
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        let (
            updated,
            previous_workspace,
            workspace,
            previous_role_child,
            role_child,
            metadata_changed,
        ) = index.tasks.update(local_task_id, |task| {
            let previous_workspace = task_workspace(task);
            let previous_role_child = RoleChildKey::from_task(task);
            let before = MetadataSnapshot::capture(task);
            let revision_before = task
                .execution_state
                .as_ref()
                .map(|state| state.revision.clone());
            let updated_at_before = task.updated_at;
            let lifecycle_before = (
                task.running,
                task.status.clone(),
                task.thread_status.clone(),
                task.turn_status.clone(),
                task.interaction_status.clone(),
                task.completed_at,
                task.runtime_handle["lastTurnId"].clone(),
                task.runtime_handle["origin"].clone(),
            );
            updater(task);
            let lifecycle_changed = lifecycle_before
                != (
                    task.running,
                    task.status.clone(),
                    task.thread_status.clone(),
                    task.turn_status.clone(),
                    task.interaction_status.clone(),
                    task.completed_at,
                    task.runtime_handle["lastTurnId"].clone(),
                    task.runtime_handle["origin"].clone(),
                );
            let metadata_changed = before.advance(task);
            if lifecycle_changed || metadata_changed || task.updated_at != updated_at_before {
                if let Some(state) = task.execution_state.as_mut() {
                    // The revision versions the whole snapshot, not only native turn progress.
                    if Some(&state.revision) == revision_before.as_ref() {
                        state.revision = super::events::next_runtime_event_sequence().to_string();
                    }
                }
            }
            let observation = lifecycle_changed
                .then(|| super::stand_in_telemetry::snapshot(task))
                .flatten();
            self.enqueue_stand_in(observation);
            let updated = snapshot(task);
            let workspace = task_workspace(task);
            let role_child = RoleChildKey::from_task(task);
            (
                updated,
                previous_workspace,
                workspace,
                previous_role_child,
                role_child,
                metadata_changed,
            )
        })?;
        index.update_workspace_task(local_task_id, Some(previous_workspace), workspace);
        index.update_role_child_task(local_task_id, previous_role_child, role_child);
        let should_persist = persist && metadata_changed;
        drop(index);
        if should_persist {
            self.persist_current_index();
        }
        self.flush_stand_in();
        Some(updated)
    }

    pub fn delete_task(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        let removed = index.tasks.remove(local_task_id)?;
        index.segment_retention.remove(local_task_id);
        index
            .workspace_last_unlinked
            .insert(task_unlink_key(local_task_id), current_time_ms());
        index.remove_workspace_task(task_workspace(&removed), local_task_id);
        index.update_role_child_task(local_task_id, RoleChildKey::from_task(&removed), None);
        drop(index);
        self.persist_current_index();
        Some(removed)
    }

    fn persist_current_index(&self) {
        let Ok(_write_guard) = self.write_lock.lock() else {
            return;
        };
        let payload = {
            let Ok(mut index) = self.index.lock() else {
                return;
            };
            match serialize_index(&mut index) {
                Ok(payload) => payload,
                Err(error) => {
                    eprintln!(
                        "[runtime-work-store] failed to serialize index {}: {error}",
                        self.index_path.display()
                    );
                    return;
                }
            }
        };
        if self
            .last_written_payload
            .lock()
            .ok()
            .is_some_and(|last_payload| last_payload.as_ref() == Some(&payload))
        {
            return;
        }

        #[cfg(test)]
        self.write_attempts.fetch_add(1, Ordering::Relaxed);
        if let Err(error) = self.write_index_payload(&payload) {
            eprintln!(
                "[runtime-work-store] failed to persist index {}: {error}",
                self.index_path.display()
            );
            return;
        }
        if let Ok(mut last_payload) = self.last_written_payload.lock() {
            *last_payload = Some(payload);
        }
        self.update_index_signature();
    }

    pub(super) fn refresh_index_from_disk_if_changed(&self) {
        self.refresh_index_from_disk(false);
    }

    fn refresh_index_from_disk(&self, retry_unreadable: bool) {
        // An unchanged index needs no persistence lock on a startup read.
        let signature = index_file_signature(&self.index_path);
        if self
            .index_file
            .lock()
            .ok()
            .is_some_and(|file| file.signature == signature && (!retry_unreadable || file.readable))
        {
            return;
        }
        let Ok(_write_guard) = self.write_lock.lock() else {
            return;
        };
        self.refresh_index_with_write_lock(retry_unreadable);
    }

    // The caller holds write_lock. Recheck the signature at replacement so a
    // write cannot bless an index we failed to load or overwrite a newer file.
    fn write_index_payload(&self, payload: &[u8]) -> io::Result<()> {
        let signature = index_file_signature(&self.index_path);
        let file = self
            .index_file
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        if file.signature != signature {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Runtime task index changed before persistence",
            ));
        }
        if !file.readable {
            match fs::symlink_metadata(&self.index_path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
                Ok(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Runtime task index is unreadable or unsupported",
                    ));
                }
            }
        }
        drop(file);
        atomic_write_file(&self.index_path, payload)
    }

    fn refresh_index_with_write_lock(&self, retry_unreadable: bool) {
        let current_signature = index_file_signature(&self.index_path);
        let needs_refresh = self.index_file.lock().ok().is_some_and(|file| {
            file.signature != current_signature || (retry_unreadable && !file.readable)
        });
        if !needs_refresh {
            return;
        }

        let persisted_index = read_persisted_index_from_path(&self.index_path)
            .filter(|index| index.version == INDEX_VERSION);
        let readable = persisted_index.is_some();
        if let Ok(mut index) = self.index.lock() {
            if let Some(persisted_index) = persisted_index {
                merge_persisted_index(&mut index, persisted_index);
            }
            if let Ok(mut file) = self.index_file.lock() {
                *file = IndexFileState {
                    signature: current_signature,
                    readable,
                };
            }
        }
        if let Ok(mut last_payload) = self.last_written_payload.lock() {
            *last_payload = None;
        }
    }

    fn update_index_signature(&self) {
        if let Ok(mut file) = self.index_file.lock() {
            let signature = index_file_signature(&self.index_path);
            *file = IndexFileState {
                signature,
                readable: signature.is_some(),
            };
        }
    }
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

fn read_persisted_index_from_path(index_path: &Path) -> Option<PersistedRuntimeWorkIndex> {
    let content = fs::read_to_string(index_path).ok()?;
    serde_json::from_str(&content).ok()
}

fn persisted_index_into_runtime(persisted: PersistedRuntimeWorkIndex) -> RuntimeWorkIndex {
    let mut index = RuntimeWorkIndex::default();
    merge_persisted_index(&mut index, persisted);
    index
}

fn merge_persisted_index(current: &mut RuntimeWorkIndex, persisted: PersistedRuntimeWorkIndex) {
    current.tasks.merge(persisted.tasks);
    current.version = persisted.version;
    for (path, unlinked_at) in persisted.workspace_last_unlinked {
        let known = current.workspace_last_unlinked.entry(path).or_default();
        *known = (*known).max(unlinked_at);
    }
    current.workspaces = persisted.workspaces;
    current.issue_conversations = persisted.issue_conversations;
    current.identity_conversations = persisted.identity_conversations;
    current.identity_conversation_instances = persisted.identity_conversation_instances;
    current.deleted_issue_wakeups = persisted.deleted_issue_wakeups;
    current.deleted_role_attempts = persisted.deleted_role_attempts;
    current.deleted_archived_task_ids = persisted.deleted_archived_task_ids;
    current.rebuild_task_indexes();
}

fn serialize_index(index: &mut RuntimeWorkIndex) -> Result<Vec<u8>, serde_json::Error> {
    let cutoff = current_time_ms() - DELETED_ARCHIVED_TASK_ID_TTL_MS;
    index
        .workspace_last_unlinked
        .retain(|_, time| *time >= cutoff);
    let mut deleted_archived_task_ids = index.deleted_archived_task_ids.clone();
    prune_deleted_archived_task_ids(&mut deleted_archived_task_ids, current_time_ms());
    let mut payload = serde_json::to_vec(&PersistedIndexMetadata {
        version: INDEX_VERSION,
        workspace_last_unlinked: &index.workspace_last_unlinked,
        workspaces: &index.workspaces,
        issue_conversations: &index.issue_conversations,
        identity_conversations: &index.identity_conversations,
        identity_conversation_instances: &index.identity_conversation_instances,
        deleted_issue_wakeups: &index.deleted_issue_wakeups,
        deleted_role_attempts: &index.deleted_role_attempts,
        deleted_archived_task_ids: &deleted_archived_task_ids,
    })?;
    // Append the tasks member to the serialized metadata object. Task entries
    // already include their escaped JSON keys and serialized values.
    payload.pop();
    payload.extend_from_slice(b",\"tasks\":");
    index.tasks.write_encoded(&mut payload)?;
    payload.push(b'}');
    Ok(payload)
}

fn index_file_signature(index_path: &Path) -> Option<IndexFileSignature> {
    let metadata = fs::metadata(index_path).ok()?;
    let modified_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    Some(IndexFileSignature {
        len: metadata.len(),
        modified_ns,
    })
}

fn deserialize_deleted_archived_task_ids<'de, D>(
    deserializer: D,
) -> Result<HashMap<String, i64>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    let now_ms = current_time_ms();
    let mut ids = match value {
        Value::Array(items) => items
            .into_iter()
            .filter_map(|item| item.as_str().map(|id| (id.to_owned(), now_ms)))
            .collect::<HashMap<_, _>>(),
        Value::Object(entries) => entries
            .into_iter()
            .filter_map(|(id, value)| timestamp_from_value(&value).map(|timestamp| (id, timestamp)))
            .collect::<HashMap<_, _>>(),
        _ => HashMap::new(),
    };
    prune_deleted_archived_task_ids(&mut ids, now_ms);
    Ok(ids)
}

fn timestamp_from_value(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
}

fn prune_deleted_archived_task_ids(ids: &mut HashMap<String, i64>, now_ms: i64) {
    ids.retain(|id, deleted_at| valid_archive_tombstone(id, *deleted_at, now_ms));
    if ids.len() <= DELETED_ARCHIVED_TASK_ID_MAX_COUNT {
        return;
    }

    let mut newest = ids
        .iter()
        .map(|(id, deleted_at)| (id.clone(), *deleted_at))
        .collect::<Vec<_>>();
    newest.sort_by_key(|(_, deleted_at)| Reverse(*deleted_at));
    newest.truncate(DELETED_ARCHIVED_TASK_ID_MAX_COUNT);
    *ids = newest.into_iter().collect();
}

fn valid_archive_tombstone(id: &str, deleted_at: i64, now_ms: i64) -> bool {
    !id.trim().is_empty()
        && deleted_at > 0
        && now_ms.saturating_sub(deleted_at) <= DELETED_ARCHIVED_TASK_ID_TTL_MS
}

fn default_index_path() -> PathBuf {
    runtime_work_dir().join("index.json")
}

pub(crate) fn runtime_work_dir() -> PathBuf {
    executor_home().join("runtime-work")
}

fn executor_home() -> PathBuf {
    crate::config::paths::executor_home()
}

#[cfg(test)]
mod tests;

mod identity_conversations;
mod issue_conversations;
mod role_children;
mod task_materialization;
use issue_conversations::snapshot_deleted_issue_wakeups;
use role_children::{DeletedRoleAttempt, RoleChildKey};

mod telemetry;

mod persistence;
pub(crate) use persistence::atomic_write_file;

mod archive_references;
pub(crate) use archive_references::exclude_archive_references;
