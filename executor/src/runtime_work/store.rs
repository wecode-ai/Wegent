// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::runtime_work::conversation_sessions::{
    ConversationSession, HISTORY_PRUNED_THROUGH, PENDING_ISSUE_START, ROLLOUT_OBSERVATION,
    SEGMENT_NATIVE_HOME, SESSIONS_KEY,
};
use std::{
    cmp::Reverse,
    collections::{btree_map::Entry, BTreeMap, BTreeSet, HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use super::handler::assignment_runtime_states::{receipt_pending, receipt_scope};
use super::local_execution::PersistedLocalExecution;
use super::response::{RuntimeTaskLink, RuntimeWorkspaceLink};
use super::util::normalize_workspace_path;

mod indexed_tasks;
pub(super) mod segment_retention;
use indexed_tasks::IndexedTasks;
mod history_tasks;
use history_tasks::HistoryTasks;
mod background_commands;
use background_commands::BackgroundCommands;

pub(crate) mod collaboration_rounds;
pub(crate) mod issue_publications;
mod stand_in_results;
use super::stand_in_result::pending_updated_at as pending_stand_in_result_at;
mod personal_pipeline_handoffs;
use segment_retention::{ClosedHistoryChange, SegmentRetentionIndex};

const INDEX_VERSION: u64 = 1;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct NativeRestoreBinding {
    pub task_id: String,
    pub thread_id: String,
    pub account_scope: String,
    pub transcript_id: String,
    pub sequence: u64,
}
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
    "lastShellRevisionTurnId",
    "providerInstanceId",
    "providerRevision",
    "protectedClaudeState",
    "protectedClaudeSession",
    "protectedAcpState",
    "protectedAcpSession",
    "protectedAcpCloudModel",
    personal_pipeline_handoffs::KEY,
    "portableInitialCodexTurn",
    "portableCodexContinuation",
    "goal",
    "lastTurnId",
    "lastRequestTurnId",
    "modelSelection",
    "model_selection",
    "origin",
    "personalRuntimeControl",
    "personalRuntimeControlScope",
    super::stand_in_task_permissions::TASK_PERMISSIONS,
    super::stand_in_task_permissions::TASK_PERMISSION_REVISION,
    "standInTaskPermissionsAccount",
    "standInOwnerRequest",
    OWNER_STOPPED_THROUGH,
    "standInResult",
    "standInResultReceipt",
    "standInRoleConsumedResults",
    "standInIssueWakeups",
    PENDING_ISSUE_START,
    "startupFailure",
    "standInPublicTurn",
    "standInIssueReplies",
    "standInIssueReplyPendingCount",
    "assignmentReceiptState",
    "assignmentReceiptObservation",
    "assignmentPublicResultRevision",
    "issueHumanRequestOutbox",
    "issueHumanRequestPendingCount",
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
    issue_publication_cursor: Arc<Mutex<Option<String>>>,
    stand_in_result_cursor: Arc<Mutex<Option<stand_in_results::ResultKey>>>,
    assignment_state_cursor: Arc<Mutex<Option<assignment_tasks::AssignmentStateCursor>>>,
    telemetry: Arc<telemetry::Telemetry>,
    index: Arc<Mutex<RuntimeWorkIndex>>,
    index_file: Arc<Mutex<IndexFileState>>,
    write_lock: Arc<Mutex<()>>,
    deferred_worktree_cleanup: Arc<tokio::sync::Notify>,
    last_written_payload: Arc<Mutex<Option<Vec<u8>>>>,
    sqlite: Option<Arc<Mutex<MigratedDatabase>>>,
    runtime_event_ownership: Option<Arc<sqlite::RuntimeEventOwnershipReader>>,
    persistence_unavailable: bool,
    #[cfg(test)]
    write_attempts: Arc<AtomicU64>,
    #[cfg(test)]
    full_task_reads: Arc<AtomicU64>,
}

struct MigratedDatabase {
    database: sqlite::TaskDatabase,
    generation: u64,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
struct RuntimeWorkIndex {
    version: u64,
    tasks: IndexedTasks,
    #[serde(skip)]
    staged_task: Option<String>,
    #[serde(skip)]
    worktree_cleanup_deferred: bool,
    #[cfg(test)]
    #[serde(skip)]
    staged_task_waiter: Option<std::sync::mpsc::Sender<()>>,
    #[serde(skip)]
    segment_retention: SegmentRetentionIndex,
    #[serde(skip)]
    workspace_tasks: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    workspace_blockers: BTreeMap<String, usize>,
    #[serde(skip)]
    history_tasks: HistoryTasks<i64>,
    workspace_last_unlinked: HashMap<String, i64>,
    #[serde(skip)]
    role_children: HistoryTasks<RoleChildKey>,
    #[serde(skip)]
    assignment_tasks: BTreeMap<AssignmentTaskKey, BTreeSet<String>>,
    #[serde(skip)]
    pending_assignment_states: BTreeMap<(String, i64), BTreeSet<String>>,
    #[serde(skip)]
    native_tasks: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    closed_catalog_threads: BTreeMap<String, usize>,
    #[serde(skip)]
    private_catalog_tasks: BTreeMap<String, String>,
    #[serde(skip)]
    private_catalog_threads: BTreeSet<String>,
    #[serde(skip)]
    supervised_tasks: BTreeSet<String>,
    #[serde(skip)]
    issue_publications: BTreeSet<String>,
    #[serde(skip)]
    stand_in_results: BTreeSet<stand_in_results::ResultKey>,
    #[serde(skip)]
    collaboration_rounds: BTreeSet<String>,
    #[serde(skip)]
    personal_pipeline_handoffs: BTreeSet<(Reverse<i64>, String)>,
    #[serde(skip)]
    background_commands: BackgroundCommands,
    #[serde(skip)]
    active_assistants: BTreeMap<(i64, String), BTreeSet<String>>,
    #[serde(skip)]
    legacy_presentation_ids: Option<BTreeMap<String, HashSet<String>>>,
    workspaces: HashMap<String, RuntimeWorkspaceLink>,
    issue_conversations: HashMap<String, String>,
    identity_conversations: HashMap<String, String>,
    identity_conversation_instances: HashMap<String, String>,
    deleted_issue_wakeups: HashMap<String, Vec<String>>,
    deleted_role_attempts: HashMap<String, DeletedRoleAttempt>,
    #[serde(default, deserialize_with = "deserialize_deleted_archived_task_ids")]
    deleted_archived_task_ids: HashMap<String, i64>,
}

fn supervision_enabled(task: &RuntimeTaskLink) -> bool {
    task.status != "archived"
        && task
            .supervisor
            .as_ref()
            .is_some_and(|supervisor| supervisor.status != "disabled")
}

fn native_task_ids(task: &RuntimeTaskLink) -> [Option<String>; 2] {
    let executor_session = task.runtime_handle["executorSession"]["sessionId"].as_str();
    [
        task.thread_id.clone(),
        executor_session
            .filter(|_| matches!(task.runtime.as_str(), "claude_code" | "acp"))
            .map(str::to_owned),
    ]
}

fn closed_catalog_thread_ids(sessions: Option<&Value>) -> BTreeSet<String> {
    sessions
        .and_then(|sessions| Vec::<ConversationSession>::deserialize(sessions).ok())
        .into_iter()
        .flatten()
        .map(|session| session.thread_id)
        .collect()
}

fn update_closed_catalog_threads(
    threads: &mut BTreeMap<String, usize>,
    previous: Option<&Value>,
    next: Option<&Value>,
) {
    if previous == next {
        return;
    }
    let previous = closed_catalog_thread_ids(previous);
    let next = closed_catalog_thread_ids(next);
    for id in previous.difference(&next) {
        if let Entry::Occupied(mut entry) = threads.entry(id.to_owned()) {
            *entry.get_mut() -= 1;
            if *entry.get() == 0 {
                entry.remove();
            }
        }
    }
    for id in next.difference(&previous) {
        *threads.entry(id.to_owned()).or_default() += 1;
    }
}

fn presentation_ids(task: &RuntimeTaskLink) -> HashSet<String> {
    task.runtime_handle["userMessagePresentations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|presentation| presentation["clientUserMessageId"].as_str())
        .map(str::to_owned)
        .collect()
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

fn active_assistant(task: &RuntimeTaskLink) -> Option<(i64, String)> {
    if !task.running
        && !matches!(
            task.status.as_str(),
            "active" | "running" | "pending" | "queued"
        )
        && task.interaction_status.is_none()
    {
        return None;
    }
    let (user, role) = assistant_task_owner(&task.runtime_handle["origin"])?;
    Some((user, role.to_owned()))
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
    fn workspace_has_other_worktree_task(&self, path: &str, task_id: &str) -> bool {
        self.workspace_tasks
            .get(&workspace_task_key(path))
            .into_iter()
            .flatten()
            .filter(|id| id.as_str() != task_id)
            .filter_map(|id| self.tasks.get(id))
            .any(|task| task.references_worktree_path(path))
    }

    fn has_current_tombstone(&self, id: &str, now_ms: i64) -> bool {
        self.deleted_archived_task_ids
            .get(id)
            .is_some_and(|at| archived_task_tombstone_is_current(id, *at, now_ms))
    }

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
        if task.status != "archived" {
            self.remove_deleted_role_attempt(&task);
        }
        self.background_commands.forget(&task.local_task_id);
        self.replace_task(task);
    }

    fn replace_task(&mut self, task: RuntimeTaskLink) {
        self.replace_task_with_history(task, ClosedHistoryChange::Detect, None);
    }

    fn replace_task_with_history(
        &mut self,
        task: RuntimeTaskLink,
        change: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
    ) {
        let id = task.local_task_id.clone();
        let workspace = task_workspace(&task);
        self.segment_retention
            .update(&task, self.tasks.get(&id), change);
        let role_child = RoleChildKey::position(&task);
        let assignment = AssignmentTaskKey::from_task(&task);
        let native_ids = native_task_ids(&task);
        if self.legacy_presentation_ids.is_some() {
            self.replace_legacy_presentation_ids(&id, presentation_ids(&task));
        }
        self.update_supervised_task(&id, supervision_enabled(&task));
        self.update_issue_publications(&id, issue_publications::ready(&task));
        self.update_collaboration_round(&id, collaboration_rounds::ready(&task));
        let pending = assignment_tasks::pending_scope(&task);
        self.background_commands.sync(&task);
        let handoff = personal_pipeline_handoffs::updated_at(&task);
        let result = pending_stand_in_result_at(&task);
        update_closed_catalog_threads(
            &mut self.closed_catalog_threads,
            self.tasks
                .get(&id)
                .and_then(|task| task.runtime_handle.get(SESSIONS_KEY)),
            task.runtime_handle.get(SESSIONS_KEY),
        );
        let history_position = history_tasks::position(&task);
        let assistant = active_assistant(&task);
        let previous = if let Some(child) = native_child {
            let previous = self
                .tasks
                .replace_preserving_child_results(id.clone(), task);
            self.tasks.update_native_child_result_key(&id, child);
            previous
        } else {
            self.tasks.insert(id.clone(), task)
        };
        self.update_active_assistant(&id, previous.as_ref().and_then(active_assistant), assistant);
        self.history_tasks.update(
            &id,
            previous.as_ref().and_then(history_tasks::position),
            history_position,
        );
        self.update_stand_in_result(
            &id,
            previous.as_ref().and_then(pending_stand_in_result_at),
            result,
        );
        self.update_personal_pipeline_handoff(
            &id,
            previous
                .as_ref()
                .and_then(personal_pipeline_handoffs::updated_at),
            handoff,
        );
        self.update_pending_assignment_state(
            &id,
            previous.as_ref().and_then(assignment_tasks::pending_scope),
            pending,
        );
        self.update_native_tasks(
            &id,
            previous.as_ref().map(native_task_ids).unwrap_or_default(),
            native_ids,
        );
        self.update_workspace_task(&id, previous.as_ref().map(task_workspace), workspace);
        self.role_children.update(
            &id,
            previous.as_ref().and_then(RoleChildKey::position),
            role_child,
        );
        self.update_assignment_task(
            &id,
            previous.as_ref().and_then(AssignmentTaskKey::from_task),
            assignment,
        );
    }

    fn remove_task(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.segment_retention.remove(id);
        let task = self.tasks.remove(id)?;
        self.update_active_assistant(id, active_assistant(&task), None);
        self.history_tasks
            .update(id, history_tasks::position(&task), None);
        self.background_commands.forget(id);
        self.set_native_catalog_private(id, None);
        if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
            presentations.remove(id);
        }
        self.remove_workspace_task(task_workspace(&task), id);
        self.role_children
            .update(id, RoleChildKey::position(&task), None);
        self.update_assignment_task(id, AssignmentTaskKey::from_task(&task), None);
        self.supervised_tasks.remove(id);
        self.issue_publications.remove(id);
        self.update_stand_in_result(id, pending_stand_in_result_at(&task), None);
        self.collaboration_rounds.remove(id);
        self.update_personal_pipeline_handoff(
            id,
            personal_pipeline_handoffs::updated_at(&task),
            None,
        );
        self.update_pending_assignment_state(id, assignment_tasks::pending_scope(&task), None);
        self.update_native_tasks(id, native_task_ids(&task), Default::default());
        update_closed_catalog_threads(
            &mut self.closed_catalog_threads,
            task.runtime_handle.get(SESSIONS_KEY),
            None,
        );
        Some(task)
    }

    fn apply_sqlite_changes(&mut self, changes: sqlite::DatabaseChanges) {
        if let Some(collection) = changes.collection {
            self.apply_collection_metadata(collection);
        }
        for (id, change) in changes.tasks {
            let previous = self.remove_task(&id);
            match change {
                sqlite::TaskRowChange::Full(persisted) => {
                    let task = if let Some(mut task) = previous {
                        task.snapshot_revision = persisted.snapshot_revision.clone();
                        persisted.apply_to(&mut task);
                        task
                    } else {
                        persisted.into_runtime()
                    };
                    self.replace_task(task);
                }
                sqlite::TaskRowChange::Delta {
                    metadata,
                    has_messages,
                    clear_messages,
                    appended,
                    presentations,
                } => {
                    let mut task = previous.expect("SQLite turn delta requires a loaded task");
                    apply_sqlite_turn_delta(
                        &mut task,
                        metadata,
                        has_messages,
                        clear_messages,
                        appended,
                        presentations,
                    );
                    self.replace_task(task);
                }
                sqlite::TaskRowChange::Deleted => {}
            }
        }
        for (id, thread) in changes.native_visibility {
            self.set_native_catalog_private(&id, thread);
        }
    }

    fn set_native_catalog_private(&mut self, task: &str, thread: Option<String>) {
        if let Some(previous) = self.private_catalog_tasks.remove(task) {
            self.private_catalog_threads.remove(&previous);
        }
        if let Some(thread) = thread {
            self.private_catalog_threads.insert(thread.clone());
            self.private_catalog_tasks.insert(task.to_owned(), thread);
        }
    }

    fn public_catalog_identity(&self, id: &str) -> bool {
        !self.private_catalog_tasks.contains_key(id) && !self.private_catalog_threads.contains(id)
    }

    fn apply_collection_metadata(&mut self, persisted: PersistedRuntimeWorkIndex) {
        self.version = persisted.version;
        for (path, unlinked_at) in persisted.workspace_last_unlinked {
            let known = self.workspace_last_unlinked.entry(path).or_default();
            *known = (*known).max(unlinked_at);
        }
        self.workspaces = persisted.workspaces;
        self.issue_conversations = persisted.issue_conversations;
        self.identity_conversations = persisted.identity_conversations;
        self.identity_conversation_instances = persisted.identity_conversation_instances;
        self.deleted_issue_wakeups = persisted.deleted_issue_wakeups;
        self.deleted_role_attempts = persisted.deleted_role_attempts;
        self.deleted_archived_task_ids = persisted.deleted_archived_task_ids;
    }

    fn rebuild_task_indexes(&mut self) {
        self.workspace_tasks.clear();
        self.workspace_blockers.clear();
        self.role_children = HistoryTasks::default();
        self.assignment_tasks.clear();
        self.history_tasks = HistoryTasks::default();
        self.pending_assignment_states.clear();
        self.native_tasks.clear();
        self.closed_catalog_threads.clear();
        self.supervised_tasks.clear();
        self.issue_publications.clear();
        self.stand_in_results.clear();
        self.collaboration_rounds.clear();
        self.personal_pipeline_handoffs.clear();
        self.background_commands = BackgroundCommands::default();
        self.active_assistants.clear();
        if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
            presentations.clear();
        }
        self.segment_retention = SegmentRetentionIndex::default();
        for (id, task) in self.tasks.iter_mut() {
            self.segment_retention.replace(task, None);
            if let Some(assistant) = active_assistant(task) {
                self.active_assistants
                    .entry(assistant)
                    .or_default()
                    .insert(id.clone());
            }
            self.history_tasks
                .update(id, None, history_tasks::position(task));
            let (workspaces, blocker) = task_workspace(task);
            self.background_commands.sync(task);
            if let Some(scope) = assignment_tasks::pending_scope(task) {
                self.pending_assignment_states
                    .entry(scope)
                    .or_default()
                    .insert(id.clone());
            }
            if collaboration_rounds::ready(task) {
                self.collaboration_rounds.insert(id.clone());
            }
            if let Some(updated_at) = personal_pipeline_handoffs::updated_at(task) {
                self.personal_pipeline_handoffs
                    .insert((Reverse(updated_at), id.clone()));
            }
            issue_publications::seed_counts(&mut task.runtime_handle);
            if let Some(updated_at) = pending_stand_in_result_at(task) {
                self.stand_in_results
                    .insert((Reverse(updated_at), id.clone()));
            }
            if issue_publications::ready(task) {
                self.issue_publications.insert(id.clone());
            }
            if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
                let ids = presentation_ids(task);
                if !ids.is_empty() {
                    presentations.insert(id.clone(), ids);
                }
            }
            if supervision_enabled(task) {
                self.supervised_tasks.insert(id.clone());
            }
            update_closed_catalog_threads(
                &mut self.closed_catalog_threads,
                None,
                task.runtime_handle.get(SESSIONS_KEY),
            );
            for native_id in native_task_ids(task).into_iter().flatten() {
                self.native_tasks
                    .entry(native_id)
                    .or_default()
                    .insert(id.clone());
            }
            for workspace in workspaces {
                self.workspace_tasks
                    .entry(workspace.clone())
                    .or_default()
                    .insert(id.clone());
                if blocker {
                    *self.workspace_blockers.entry(workspace).or_default() += 1;
                }
            }
            if let Some(key) = AssignmentTaskKey::from_task(task) {
                self.assignment_tasks
                    .entry(key)
                    .or_default()
                    .insert(id.clone());
            }
            self.role_children
                .update(id, None, RoleChildKey::position(task));
        }
        self.reconstruct_missing_identity_conversations();
    }

    fn replace_legacy_presentation_ids(&mut self, task_id: &str, ids: HashSet<String>) {
        if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
            if ids.is_empty() {
                presentations.remove(task_id);
            } else {
                presentations.insert(task_id.to_owned(), ids);
            }
        }
    }

    fn update_active_assistant(
        &mut self,
        id: &str,
        previous: Option<(i64, String)>,
        next: Option<(i64, String)>,
    ) {
        if previous == next {
            return;
        }
        if let Some(previous) = previous {
            if let Entry::Occupied(mut entry) = self.active_assistants.entry(previous) {
                entry.get_mut().remove(id);
                if entry.get().is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some(next) = next {
            self.active_assistants
                .entry(next)
                .or_default()
                .insert(id.to_owned());
        }
    }

    fn update_issue_publications(&mut self, id: &str, ready: bool) {
        if ready {
            self.issue_publications.insert(id.to_owned());
        } else {
            self.issue_publications.remove(id);
        }
    }

    fn update_supervised_task(&mut self, id: &str, enabled: bool) {
        if !enabled {
            self.supervised_tasks.remove(id);
        } else if !self.supervised_tasks.contains(id) {
            self.supervised_tasks.insert(id.to_owned());
        }
    }

    fn task_by_native_id(&self, native_id: &str) -> Option<&RuntimeTaskLink> {
        let id = self.native_tasks.get(native_id)?.first()?;
        self.tasks.get(id)
    }

    fn update_native_tasks(
        &mut self,
        id: &str,
        previous: [Option<String>; 2],
        next: [Option<String>; 2],
    ) {
        for previous_id in previous
            .iter()
            .filter(|alias| !next.contains(alias))
            .flatten()
        {
            if let Entry::Occupied(mut entry) = self.native_tasks.entry(previous_id.clone()) {
                entry.get_mut().remove(id);
                if entry.get().is_empty() {
                    entry.remove();
                }
            }
        }
        for next_id in next
            .iter()
            .filter(|alias| !previous.contains(alias))
            .flatten()
        {
            self.native_tasks
                .entry(next_id.clone())
                .or_default()
                .insert(id.to_owned());
        }
    }

    fn remove_workspace_blocker(&mut self, workspace: &str) {
        if let Entry::Occupied(mut entry) = self.workspace_blockers.entry(workspace.to_owned()) {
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
                let (workspace, _) = entry.remove_entry();
                if self.legacy_presentation_ids.is_some() {
                    self.workspace_last_unlinked
                        .insert(workspace, current_time_ms());
                }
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

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
struct PersistedRuntimeWorkIndex {
    version: u64,
    tasks: HashMap<String, PersistedRuntimeTask>,
    workspace_last_unlinked: HashMap<String, i64>,
    // Hydrated from SQLite ownership only. Legacy JSON never carries authority.
    #[serde(skip)]
    private_catalog_tasks: BTreeMap<String, String>,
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
        let mut runtime_handle = persisted_runtime_handle(&link.runtime_handle, &link.runtime);
        if receipt_scope(link).is_some() {
            runtime_handle["assignmentReceiptPending"] = serde_json::json!(receipt_pending(link));
        }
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
            runtime_handle,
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
                || (matches!(runtime, "claude_code" | "acp") && key.as_str() == "messages")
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

fn apply_sqlite_turn_delta(
    task: &mut RuntimeTaskLink,
    metadata: PersistedRuntimeTask,
    has_messages: bool,
    clear_messages: bool,
    appended: Vec<Value>,
    presentations: Vec<(usize, Value)>,
) {
    let mut messages = task
        .runtime_handle
        .as_object_mut()
        .and_then(|handle| handle.remove("messages"));
    let saved_presentations = task
        .runtime_handle
        .as_object_mut()
        .and_then(|handle| handle.remove("userMessagePresentations"));
    if clear_messages {
        messages = None;
    }
    task.snapshot_revision = metadata.snapshot_revision.clone();
    metadata.apply_to(task);
    let handle = &mut task.runtime_handle;
    if has_messages && matches!(task.runtime.as_str(), "claude_code" | "acp") {
        let mut messages = match messages {
            Some(Value::Array(values)) => values,
            _ => Vec::new(),
        };
        messages.extend(appended);
        handle["messages"] = Value::Array(messages);
    }
    if let Some(previous) = saved_presentations {
        handle["userMessagePresentations"] = previous;
    }
    for (ordinal, presentation) in presentations {
        super::runtime_handle_messages::record_runtime_presentation_at(
            handle,
            presentation,
            ordinal,
        );
    }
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

fn log_incremental_task_write_error(error: io::Error) -> Option<()> {
    eprintln!("[runtime-work-store] incremental task write failed: {error}");
    None
}

pub(super) struct ShellTurnRevision<'a> {
    pub(super) source_turn_id: &'a str,
    pub(super) source_session_id: &'a str,
    pub(super) replacement_turn_id: &'a str,
    pub(super) replacement_session: Value,
    pub(super) user: Value,
    pub(super) reply: Value,
    pub(super) presentation: Option<Value>,
    pub(super) timestamp: i64,
}

struct RevisionInput<'a> {
    source_turn_id: &'a str,
    user: Value,
}

struct PendingTurnWrite<'a> {
    turn_id: &'a str,
    guard: &'a dyn Fn(&RuntimeTaskLink) -> bool,
    message: Option<Value>,
    revision: Option<RevisionInput<'a>>,
    presentation: Option<Value>,
    terminal_status: Option<PortableTurnStatus>,
}

#[derive(Clone, Copy)]
pub(super) enum PortableTurnStatus {
    Completed,
    Failed,
    Cancelled,
}

#[derive(PartialEq)]
struct TaskLifecycle {
    running: bool,
    status: String,
    thread_status: String,
    turn_status: Option<String>,
    interaction_status: Option<String>,
    completed_at: Option<i64>,
    last_turn_id: Value,
    origin: Value,
}

fn task_lifecycle(task: &RuntimeTaskLink) -> TaskLifecycle {
    TaskLifecycle {
        running: task.running,
        status: task.status.clone(),
        thread_status: task.thread_status.clone(),
        turn_status: task.turn_status.clone(),
        interaction_status: task.interaction_status.clone(),
        completed_at: task.completed_at,
        last_turn_id: task.runtime_handle["lastTurnId"].clone(),
        origin: task.runtime_handle["origin"].clone(),
    }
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
    #[cfg(unix)]
    file_id: (u64, u64),
}

struct IndexFileState {
    signature: Option<IndexFileSignature>,
    readable: bool,
    staged_signature: Option<IndexFileSignature>,
    #[cfg(windows)]
    staged_file_id: Option<(u64, [u8; 16])>,
    #[cfg(windows)]
    persisted_file_id: Option<(u64, [u8; 16])>,
    // A best-effort in-memory task update can advance this revision without
    // changing the on-disk signature. Receipt proof must check both.
    persisted_task_revision: Option<u64>,
}

pub(super) struct VisibleTranscriptPage {
    pub task: RuntimeTaskLink,
    pub total: usize,
    pub range: std::ops::Range<usize>,
    pub messages: Vec<Value>,
    pub projections: Option<Vec<Value>>,
    pub revision_sources: Vec<String>,
}

impl RuntimeWorkStore {
    /// Read the revision-visible transcript and metadata from the same SQLite snapshot.
    pub(super) fn visible_transcript_page(
        &self,
        task_id: &str,
        revision_candidates: Option<&[String]>,
        select_range: impl FnOnce(usize) -> std::ops::Range<usize>,
    ) -> io::Result<Option<VisibleTranscriptPage>> {
        let Some(sqlite) = &self.sqlite else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
            .database
            .visible_transcript_page(task_id, revision_candidates, select_range)
    }

    pub(super) fn index_path(&self) -> &Path {
        &self.index_path
    }

    #[cfg(test)]
    pub(super) fn legacy_index_write_attempts(&self) -> u64 {
        self.write_attempts.load(Ordering::Relaxed)
    }

    pub fn new(index_path: PathBuf) -> Self {
        #[cfg(not(windows))]
        let (index_signature, persisted_index) = (
            index_file_signature(&index_path),
            read_persisted_index_from_path(&index_path),
        );
        #[cfg(windows)]
        let (index_signature, persisted_index, persisted_file_id) =
            load_windows_legacy_index(&index_path).unwrap_or_default();
        let readable = persisted_index
            .as_ref()
            .is_some_and(|index| index.version == INDEX_VERSION);
        let persisted_index = persisted_index.unwrap_or_default();
        let migration_required = persisted_index_requires_migration(&persisted_index);
        let mut index = persisted_index_into_runtime(persisted_index, true);
        let last_written_payload = (!migration_required)
            .then(|| serialize_index(&mut index).ok())
            .flatten();
        let store = Self::from_loaded_index(
            index_path,
            index,
            index_signature,
            readable,
            last_written_payload,
        );
        #[cfg(windows)]
        if readable {
            store.index_file.lock().unwrap().persisted_file_id = persisted_file_id;
        }
        if migration_required {
            store.persist_current_index();
        }
        store
    }

    fn from_loaded_index(
        index_path: PathBuf,
        index: RuntimeWorkIndex,
        index_signature: Option<IndexFileSignature>,
        readable: bool,
        last_written_payload: Option<Vec<u8>>,
    ) -> Self {
        let persisted_task_revision = readable.then(|| index.tasks.revision());
        Self {
            telemetry: Arc::default(),
            issue_publication_cursor: Arc::default(),
            stand_in_result_cursor: Arc::default(),
            assignment_state_cursor: Arc::default(),
            index_path,
            index: Arc::new(Mutex::new(index)),
            index_file: Arc::new(Mutex::new(IndexFileState {
                signature: index_signature,
                readable,
                staged_signature: None,
                #[cfg(windows)]
                staged_file_id: None,
                #[cfg(windows)]
                persisted_file_id: None,
                persisted_task_revision,
            })),
            write_lock: Arc::new(Mutex::new(())),
            deferred_worktree_cleanup: Arc::default(),
            last_written_payload: Arc::new(Mutex::new(last_written_payload)),
            sqlite: None,
            runtime_event_ownership: None,
            persistence_unavailable: false,
            #[cfg(test)]
            write_attempts: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            full_task_reads: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(super) fn uses_legacy_storage(&self) -> bool {
        self.sqlite.is_none() && !self.persistence_unavailable
    }

    // Acquire after the store's writer mutex and before reading the index for
    // persistence. Separate stores have independent in-memory state.
    fn lock_legacy_index_file(&self) -> io::Result<Option<fs::File>> {
        if self.uses_legacy_storage() {
            persistence::lock_index_writer(&self.index_path).map(Some)
        } else {
            Ok(None)
        }
    }

    pub fn from_env() -> Self {
        let database = crate::task_runtime::LocalTaskStore::default_path();
        let initialize_fresh = std::env::var("WEWORK_DESKTOP_DATA_SCHEMA").as_deref() == Ok("3");
        let store = Self::open_device(default_index_path(), &database, initialize_fresh);
        store.set_telemetry_path(database);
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
        if self.sqlite.is_some() {
            drop(index);
            for (id, status) in &changes {
                if let Err(error) = self.try_update_task(id, |task| {
                    task.goal_execution_status = Some((*status).to_owned());
                }) {
                    eprintln!("[runtime-work-store] Goal recovery snapshot not saved: {error}");
                }
            }
            return;
        }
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

    pub(super) fn open_device(
        index_path: PathBuf,
        database_path: &Path,
        initialize_fresh: bool,
    ) -> Self {
        let database = (|| -> io::Result<Option<sqlite::TaskDatabase>> {
            let database = sqlite::TaskDatabase::open_migrated(database_path)?;
            if database.is_some() || !initialize_fresh || index_path.try_exists()? {
                return Ok(database);
            }
            // Existence of an older index requires the release supervisor's stopped handoff.
            if let Some(parent) = database_path.parent() {
                fs::create_dir_all(parent)?;
            }
            sqlite::TaskDatabase::open(database_path, &index_path).map(Some)
        })();
        match database {
            Ok(None) => Self::new(index_path),
            Ok(Some(database)) => match database.read_index_with_native_catalog() {
                Ok((generation, index)) => {
                    let mut store = Self::from_loaded_index(
                        index_path,
                        persisted_index_into_runtime(index, false),
                        None,
                        false,
                        None,
                    );
                    store.sqlite = Some(Arc::new(Mutex::new(MigratedDatabase {
                        database,
                        generation,
                    })));
                    store.runtime_event_ownership = Some(Arc::new(
                        sqlite::RuntimeEventOwnershipReader::new(database_path.to_path_buf()),
                    ));
                    store
                }
                Err(error) => Self::unavailable(index_path, error),
            },
            Err(error) => Self::unavailable(index_path, error),
        }
    }

    fn unavailable(index_path: PathBuf, error: io::Error) -> Self {
        eprintln!("[runtime-work-store] SQLite runtime work persistence unavailable: {error}");
        let mut store =
            Self::from_loaded_index(index_path, RuntimeWorkIndex::default(), None, false, None);
        store.persistence_unavailable = true;
        store
    }

    fn write_task_rows(
        &self,
        previous: Option<&RuntimeTaskLink>,
        current: Option<&RuntimeTaskLink>,
    ) -> io::Result<()> {
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if let Some(sqlite) = self.sqlite.as_ref() {
            let mut state = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
            let MigratedDatabase {
                database,
                generation,
            } = &mut *state;
            database.replace_task(generation, previous, current)?;
        }
        Ok(())
    }

    pub(super) fn active_assistant_tasks(
        &self,
        user: i64,
        role: &str,
    ) -> Result<Vec<String>, String> {
        let missing_legacy_index = || {
            self.sqlite.is_none()
                && !self.persistence_unavailable
                && fs::metadata(&self.index_path)
                    .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        };
        if !self.task_index_is_readable() && !missing_legacy_index() {
            return Err("Runtime task index is unavailable".into());
        }
        self.index
            .lock()
            .map(|index| {
                index
                    .active_assistants
                    .get(&(user, role.to_owned()))
                    .into_iter()
                    .flatten()
                    .cloned()
                    .collect()
            })
            .map_err(|_| "Runtime task index lock is unavailable".into())
    }

    pub fn list_task_summaries(&self, include_archived: bool) -> Vec<RuntimeTaskLink> {
        self.list_filtered_task_summaries(include_archived, |_| true)
    }

    pub(super) fn task_index_is_readable(&self) -> bool {
        if let Some(readable) = self.refresh_database_index() {
            return readable;
        }
        if self.persistence_unavailable {
            return false;
        }
        self.refresh_index_from_disk(true);
        self.index_file.lock().is_ok_and(|file| file.readable)
    }

    pub(super) fn worktree_unlink_times(&self) -> HashMap<String, i64> {
        self.refresh_index_from_disk_if_changed();
        let mut times = self
            .index
            .lock()
            .map(|index| index.workspace_last_unlinked.clone())
            .unwrap_or_default();
        if let Some(sqlite) = &self.sqlite {
            if let Ok(sqlite) = sqlite.lock() {
                if let Ok(persisted) = sqlite.database.workspace_unlink_times() {
                    for (key, time) in persisted {
                        let known = times.entry(key).or_default();
                        *known = (*known).max(time);
                    }
                }
            }
        }
        times
    }

    pub(super) fn with_reclaimable_worktree<T>(
        &self,
        task_id: &str,
        path: &str,
        allow_archived: bool,
        run: impl FnOnce(Option<i64>) -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        self.refresh_index_from_disk_if_changed();
        let mut index = self
            .index
            .lock()
            .map_err(|_| "Runtime task index lock is unavailable".to_owned())?;
        // A staged task can be about to add a workspace reference. Defer
        // destructive reclamation until the committed reference index is current.
        if index.staged_task.is_some() {
            index.worktree_cleanup_deferred = true;
            return Ok(None);
        }
        let mut database = self
            .sqlite
            .as_ref()
            .map(|sqlite| {
                sqlite
                    .lock()
                    .map_err(|_| "Runtime task storage lock is unavailable".to_owned())
            })
            .transpose()?;
        if let Some(state) = database.as_mut() {
            refresh_sqlite_index(&mut index, state).map_err(|error| error.to_string())?;
        } else if self.persistence_unavailable
            || !self.index_file.lock().is_ok_and(|file| file.readable)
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
        let persisted_unlink = database
            .as_ref()
            .map(|state| state.database.workspace_unlink_time(task_id, path))
            .transpose()
            .map_err(|error| error.to_string())?
            .flatten();
        drop(database);
        let legacy_unlink = last_worktree_unlink(&index.workspace_last_unlinked, task_id, path);
        run(persisted_unlink.max(legacy_unlink)).map(Some)
    }

    pub(super) async fn deferred_worktree_cleanup_ready(&self) {
        self.deferred_worktree_cleanup.notified().await;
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

    pub(super) fn workspace_has_other_worktree_task(&self, path: &str, task_id: &str) -> bool {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .ok()
            .is_some_and(|index| index.workspace_has_other_worktree_task(path, task_id))
    }

    pub(super) fn history_task_batch(
        &self,
        user: i64,
        cursor: &str,
        limit: usize,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .history_tasks
            .ids_after(&user, cursor)
            .take(limit)
            .filter_map(|id| index.tasks.get(id).map(RuntimeTaskLink::list_summary))
            .collect()
    }

    pub(super) fn history_search_batch(
        &self,
        user: i64,
        after: Option<(i64, &str)>,
        limit: usize,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .history_tasks
            .recent_ids_after(&user, after)
            .take(limit)
            .filter_map(|id| {
                index
                    .tasks
                    .get(id)
                    .map(RuntimeTaskLink::context_search_summary)
            })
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

    pub(super) fn list_public_catalog_task_summaries(
        &self,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> io::Result<Vec<RuntimeTaskLink>> {
        self.list_public_catalog_task_values(matches_task, RuntimeTaskLink::list_summary)
    }

    pub(super) fn list_public_catalog_task_values(
        &self,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
        project: fn(&RuntimeTaskLink) -> RuntimeTaskLink,
    ) -> io::Result<Vec<RuntimeTaskLink>> {
        let now_ms = current_time_ms();
        self.with_catalog_index(|index| {
            let mut tasks = index
                .tasks
                .values()
                .filter(|task| {
                    index.public_catalog_identity(&task.local_task_id)
                        && !index.has_current_tombstone(&task.local_task_id, now_ms)
                        && !task.thread_id.as_deref().is_some_and(|id| {
                            !index.public_catalog_identity(id)
                                || index.has_current_tombstone(id, now_ms)
                        })
                        && matches_task(task)
                })
                .collect::<Vec<_>>();
            tasks.sort_by_key(|task| Reverse(task.updated_at));
            tasks.into_iter().map(project).collect()
        })
    }

    pub(super) fn refresh_catalog_visibility(&self) -> io::Result<()> {
        self.with_catalog_index(|_| ())
    }

    pub(super) fn device_catalog_address_is_public(
        &self,
        task_id: &str,
        thread_id: Option<&str>,
    ) -> io::Result<bool> {
        self.with_catalog_index(|index| {
            index.public_catalog_identity(task_id)
                && thread_id.is_none_or(|id| index.public_catalog_identity(id))
        })
    }

    pub(super) fn public_catalog_identity(&self, id: &str) -> bool {
        self.index
            .lock()
            .is_ok_and(|index| index.public_catalog_identity(id))
    }

    pub(super) fn public_runtime_addresses(&self, addresses: &[Option<&str>]) -> bool {
        !self.persistence_unavailable
            && self
                .runtime_event_ownership
                .as_ref()
                .is_none_or(|reader| reader.addresses_are_public(addresses))
    }

    pub(super) fn public_runtime_issue_status_address(&self, task_id: &str) -> bool {
        !self.persistence_unavailable
            && self
                .runtime_event_ownership
                .as_ref()
                .is_none_or(|reader| reader.issue_status_address_is_public(task_id))
    }

    fn with_catalog_index<T>(&self, read: impl FnOnce(&RuntimeWorkIndex) -> T) -> io::Result<T> {
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if let Some(sqlite) = &self.sqlite {
            let mut index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
            let mut state = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
            refresh_sqlite_index(&mut index, &mut state)?;
            drop(state);
            return Ok(read(&index));
        }
        self.refresh_index_from_disk_if_changed();
        let index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        Ok(read(&index))
    }

    pub(super) fn list_filtered_task_values<T>(
        &self,
        include_archived: bool,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
        project: impl Fn(&RuntimeTaskLink) -> T,
    ) -> Vec<T> {
        self.list_task_values(include_archived, |_, task| matches_task(task), project)
    }

    fn list_task_values<T>(
        &self,
        include_archived: bool,
        matches_task: impl Fn(&RuntimeWorkIndex, &RuntimeTaskLink) -> bool,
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
            .filter(|task| matches_task(&index, task))
            .collect::<Vec<_>>();
        tasks.sort_by_key(|task| Reverse(task.updated_at));
        tasks.into_iter().map(project).collect()
    }

    pub(super) fn supervised_task_summaries(&self) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Some(index) = self.index.lock().ok() else {
            return Vec::new();
        };
        index
            .supervised_tasks
            .iter()
            .filter_map(|id| index.tasks.get(id))
            .map(RuntimeTaskLink::list_summary)
            .collect()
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

    pub(super) fn has_user_message_presentation(
        &self,
        task_id: &str,
        client_id: &str,
    ) -> io::Result<bool> {
        if let Some(sqlite) = &self.sqlite {
            return sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
                .database
                .has_user_message_presentation(task_id, client_id);
        }
        self.refresh_index_from_disk_if_changed();
        Ok(self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?
            .legacy_presentation_ids
            .as_ref()
            .and_then(|presentations| presentations.get(task_id))
            .is_some_and(|ids| ids.contains(client_id)))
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
        self.with_loaded_task(local_task_id, |link| link.map(read))
            .flatten()
    }

    pub(super) fn with_loaded_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(Option<&RuntimeTaskLink>) -> T,
    ) -> Option<T> {
        let index = self.index.lock().ok()?;
        Some(read(index.tasks.get(local_task_id)))
    }

    pub(super) fn read_binding_task<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> io::Result<Option<T>> {
        if let Some(sqlite) = &self.sqlite {
            let state = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
            return Ok(state
                .database
                .binding_task(task_id)?
                .map(|task| read(&task.into_runtime())));
        }
        self.refresh_index_from_disk_if_changed();
        self.read_reconcile_task(task_id, read)
    }

    pub(super) fn read_reconcile_task<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> io::Result<Option<T>> {
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        let index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime work index lock is poisoned"))?;
        Ok(index.tasks.get(task_id).map(read))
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
                .is_some_and(|time| archived_task_tombstone_is_current(id, *time, now_ms))
        };
        if is_deleted(local_task_id) || task.thread_id.as_deref().is_some_and(is_deleted) {
            return None;
        }
        Some(read(task))
    }

    /// A visible native thread may have no local task. The loaded index was refreshed
    /// before collecting the page, so the per-thread lookup does not touch storage.
    pub(super) fn loaded_public_catalog_thread(
        &self,
        thread_id: &str,
        project: fn(&RuntimeTaskLink) -> RuntimeTaskLink,
    ) -> Option<Option<RuntimeTaskLink>> {
        let index = self.index.lock().ok()?;
        if index.closed_catalog_threads.contains_key(thread_id)
            || !index.public_catalog_identity(thread_id)
        {
            return None;
        }
        let task = index.task_by_native_id(thread_id);
        if task.is_some_and(|task| !index.public_catalog_identity(&task.local_task_id)) {
            return None;
        }
        Some(task.map(project))
    }

    pub fn find_summary_by_thread_id(&self, thread_id: &str) -> Option<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .ok()?
            .task_by_native_id(thread_id)
            .map(RuntimeTaskLink::list_summary)
    }

    pub(super) fn canonical_local_task_id(&self, task_id: &str) -> String {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .ok()
            .and_then(|index| {
                index
                    .tasks
                    .get(task_id)
                    .or_else(|| index.task_by_native_id(task_id))
                    .map(|task| task.local_task_id.clone())
            })
            .unwrap_or_else(|| task_id.to_owned())
    }

    pub fn is_deleted_archived_task_id(&self, task_id: &str) -> bool {
        self.refresh_index_from_disk_if_changed();
        self.has_loaded_tombstone(task_id)
    }

    pub(super) fn has_loaded_tombstone(&self, task_id: &str) -> bool {
        self.index
            .lock()
            .ok()
            .is_some_and(|index| index.has_current_tombstone(task_id, current_time_ms()))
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
        let task_ids = task_ids.into_iter().collect::<Vec<_>>();
        self.change_index(
            |_| task_ids.clone(),
            |index| {
                for task_id in task_ids.iter().cloned() {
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
            },
        )
    }

    pub fn unmark_deleted_archived_link(&self, link: &RuntimeTaskLink) -> io::Result<()> {
        self.change_index(
            |_| Vec::new(),
            |index| {
                let mut changed = index.remove_deleted_role_attempt(link);
                for task_id in std::iter::once(&link.local_task_id).chain(link.thread_id.iter()) {
                    changed |= index.deleted_archived_task_ids.remove(task_id).is_some();
                }
                Ok(changed)
            },
        )
    }

    pub fn upsert_task(&self, mut link: RuntimeTaskLink) {
        if self.sqlite.is_some() {
            if let Err(error) = self.try_upsert_task(link) {
                eprintln!("[runtime-work-store] task upsert failed: {error}");
            }
            return;
        }
        if self.persistence_unavailable {
            return;
        }
        let Some((mut index, write_guard)) = self.lock_task_mutation(&link.local_task_id, true)
        else {
            return;
        };
        index.advance_task_revision(&mut link);
        self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&link));
        index.insert_task(link);
        drop(index);
        drop(write_guard);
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
        let accepts_source = |index: &RuntimeWorkIndex| {
            issue_identity.is_none_or(|identity| {
                index.issue_conversations.get(identity).map(String::as_str) == source
            }) && matches(source.and_then(|source| index.tasks.get(source)))
        };
        if self.sqlite.is_some() {
            let poisoned = || io::Error::other("Runtime index lock is poisoned");
            let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
            self.refresh_index_with_write_lock(true);
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            if self.persistence_unavailable {
                return Err(io::Error::other("Runtime work persistence is unavailable"));
            }
            if !accepts_source(&index) {
                return Ok(None);
            }
            index.advance_task_revision(&mut link);
            if link.status != "archived" && index.matches_deleted_role_attempt(&link) {
                // Restoring this exact role attempt also clears its collection tombstone.
                self.change_sqlite_collection(
                    &mut index,
                    vec![link.local_task_id.clone()],
                    |next| {
                        next.insert_task(link.clone());
                        Ok(true)
                    },
                )?;
            } else {
                let previous = index.tasks.get(&link.local_task_id);
                if previous.is_none_or(|task| task.snapshot_revision != link.snapshot_revision) {
                    self.write_task_rows(previous, Some(&link))?;
                    index.replace_task(link.clone());
                }
            }
        } else {
            let mut inserted = false;
            self.change_index(
                |_| Vec::new(),
                |index| {
                    if !accepts_source(index) {
                        return Ok(false);
                    }
                    index.advance_task_revision(&mut link);
                    index.insert_task(link.clone());
                    inserted = true;
                    Ok(true)
                },
            )?;
            if !inserted {
                return Ok(None);
            }
        }
        self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&link));
        self.flush_stand_in();
        Ok(Some(link))
    }

    pub(super) fn commit_native_restore(
        &self,
        link: RuntimeTaskLink,
        expected: Option<&RuntimeTaskLink>,
    ) -> io::Result<RuntimeTaskLink> {
        self.commit_native_restore_inner(link, expected, None)
    }

    pub(super) fn commit_scoped_native_restore(
        &self,
        link: RuntimeTaskLink,
        expected: Option<&RuntimeTaskLink>,
        binding: &NativeRestoreBinding,
    ) -> io::Result<RuntimeTaskLink> {
        if self.sqlite.is_none()
            || link.local_task_id != binding.task_id
            || link.thread_id.as_deref() != Some(binding.thread_id.as_str())
            || !super::util::is_codex_runtime(&link.runtime)
            || link.ephemeral
            || binding.task_id.is_empty()
            || binding.thread_id.is_empty()
            || binding.transcript_id.is_empty()
            || binding.sequence == 0
            || binding.account_scope.len() != 64
            || !binding
                .account_scope
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid account-scoped native restore",
            ));
        }
        self.commit_native_restore_inner(link, expected, Some(binding))
    }

    fn commit_native_restore_inner(
        &self,
        mut link: RuntimeTaskLink,
        expected: Option<&RuntimeTaskLink>,
        binding: Option<&NativeRestoreBinding>,
    ) -> io::Result<RuntimeTaskLink> {
        let key = &link.local_task_id;
        let check_current = |index: &RuntimeWorkIndex, task_id: &str| {
            let current = index.tasks.get(task_id);
            let same_target = match (current, expected) {
                (None, None) => true,
                (Some(current), Some(expected)) => {
                    current.snapshot_revision == expected.snapshot_revision
                        && current.thread_id == expected.thread_id
                }
                _ => false,
            };
            let now = current_time_ms();
            let tombstoned = index.has_current_tombstone(task_id, now)
                || current
                    .and_then(|task| task.thread_id.as_deref())
                    .is_some_and(|thread| index.has_current_tombstone(thread, now));
            if !same_target || tombstoned {
                return Err(io::Error::other(
                    "The local task changed during transcript restore",
                ));
            }
            Ok(())
        };
        if let Some(sqlite) = &self.sqlite {
            // Account restores refresh before taking the account lock. The SQLite transaction
            // checks the index generation again and rejects intervening writes.
            if binding.is_none() {
                self.refresh_index_from_disk_if_changed();
            }
            let poisoned = || io::Error::other("Runtime index lock is poisoned");
            let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            check_current(&index, key)?;
            let mut state = sqlite.lock().map_err(|_| poisoned())?;
            let MigratedDatabase {
                database,
                generation,
            } = &mut *state;
            if database.sync_enrollment(key)?.is_some() {
                return Err(io::Error::other(
                    "The task has a synchronization account scope",
                ));
            }
            if binding.is_none() {
                let thread_owned = match link.thread_id.as_deref() {
                    Some(thread) if thread != key => {
                        database.restore_binding(thread, true)?.is_some()
                    }
                    _ => false,
                };
                if database.restore_binding(key, false)?.is_some()
                    || database.restore_binding(key, true)?.is_some()
                    || thread_owned
                {
                    return Err(io::Error::other(
                        "The native conversation has an account owner",
                    ));
                }
            }
            if let Some(binding) = binding {
                let has_other_native_task = |id: &str| {
                    index
                        .native_tasks
                        .get(id)
                        .is_some_and(|ids| ids.len() > 1 || ids.first().is_some_and(|id| id != key))
                };
                if index.has_current_tombstone(&binding.thread_id, current_time_ms())
                    || (binding.thread_id != *key && index.tasks.contains_key(&binding.thread_id))
                    || has_other_native_task(&binding.thread_id)
                    || has_other_native_task(key)
                {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "A different task or deletion already owns the native conversation",
                    ));
                }
            }
            index.advance_task_revision(&mut link);
            let previous = index.tasks.get(&link.local_task_id);
            match binding {
                Some(binding) => {
                    database.restore_scoped_task(generation, previous, &link, binding)?
                }
                None => database.replace_task(generation, previous, Some(&link))?,
            }
            if let Some(binding) = binding {
                index.set_native_catalog_private(&binding.task_id, Some(binding.thread_id.clone()));
            }
            index.insert_task(link.clone());
        } else {
            let key = key.clone();
            self.change_index(
                |_| vec![key.clone()],
                |index| {
                    check_current(index, &key)?;
                    index.advance_task_revision(&mut link);
                    index.insert_task(link.clone());
                    Ok(true)
                },
            )?;
        }
        if binding.is_none() {
            self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&link));
            self.flush_stand_in();
        }
        Ok(link)
    }

    pub(super) fn native_restore_by_task(
        &self,
        task_id: &str,
    ) -> io::Result<Option<NativeRestoreBinding>> {
        self.native_restore_binding(task_id, false)
    }

    #[cfg(test)]
    pub(super) fn native_restore_by_thread(
        &self,
        thread_id: &str,
    ) -> io::Result<Option<NativeRestoreBinding>> {
        self.native_restore_binding(thread_id, true)
    }

    fn native_restore_binding(
        &self,
        id: &str,
        by_thread: bool,
    ) -> io::Result<Option<NativeRestoreBinding>> {
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .restore_binding(id, by_thread)
    }

    pub(super) fn try_create_scoped_task(
        &self,
        mut task: RuntimeTaskLink,
        scope: &str,
        turn_id: &str,
    ) -> io::Result<()> {
        self.refresh_index_from_disk_if_changed();
        let _write_guard = self
            .write_lock
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
        let mut index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
        index.advance_task_revision(&mut task);
        {
            let mut state = self
                .sqlite
                .as_ref()
                .ok_or_else(|| io::Error::other("Scoped tasks require SQLite"))?
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
            let MigratedDatabase {
                database,
                generation,
            } = &mut *state;
            database.create_scoped_task(generation, &task, scope, turn_id)?;
        }
        self.enqueue_stand_in(super::stand_in_telemetry::snapshot(&task));
        index.insert_task(task);
        drop(index);
        drop(_write_guard);
        self.flush_stand_in();
        Ok(())
    }

    pub(super) fn sync_enrollment(&self, task_id: &str) -> io::Result<Option<String>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .sync_enrollment(task_id)
    }

    pub(super) fn sync_initial_turn_scope(
        &self,
        task_id: &str,
        turn_id: &str,
        require_verified: bool,
    ) -> io::Result<Option<String>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .sync_initial_turn_scope(task_id, turn_id, require_verified)
    }

    pub(super) fn bind_initial_portable_session(
        &self,
        task: &str,
        turn: &str,
        session: &str,
    ) -> io::Result<()> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .bind_initial_portable_session(task, turn, session)
    }

    pub(super) fn has_portable_continuation(&self, task: &str, turn: &str) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .has_portable_continuation(task, turn)
    }

    pub(super) fn enroll_portable_continuation(
        &self,
        task: &str,
        turn: &str,
        scope: &str,
        generation: &str,
    ) -> io::Result<()> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .enroll_portable_continuation(task, turn, scope, generation)
    }

    pub(super) fn deliver_portable_continuation(
        &self,
        task: &str,
        turn: &str,
        session: Option<&str>,
        scope: Option<(&str, &str)>,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .deliver_portable_continuation(task, turn, session, scope)
    }

    pub(super) fn record_shell_approval_scope(
        &self,
        task_id: &str,
        turn_id: &str,
        account_scope: Option<&str>,
    ) -> io::Result<()> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .record_shell_approval_scope(task_id, turn_id, account_scope)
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

    /// A thread-binding update can append to the closed-session history.
    pub(super) fn update_task_thread(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed(local_task_id, |task, _| updater(task), true, true, |_| ())
    }

    /// Append the current Shell turn without cloning or comparing earlier messages.
    pub fn record_shell_message(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Option<Value>,
        presentation: Option<Value>,
        mut update: impl FnMut(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.write_task_rows_incrementally(
            task_id,
            PendingTurnWrite {
                turn_id,
                guard: &|_| true,
                message,
                revision: None,
                presentation,
                terminal_status: None,
            },
            |task| {
                update(task);
                (false, None)
            },
            || (),
        )
    }

    pub(super) fn record_shell_outcome(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Value,
        timestamp: i64,
        terminal_status: Option<PortableTurnStatus>,
    ) -> Option<()> {
        self.record_shell_outcome_if(
            task_id,
            turn_id,
            message,
            timestamp,
            terminal_status,
            |_| true,
            |_| {},
        )
        .unwrap_or_else(log_incremental_task_write_error)
    }

    /// Commit the reply with its task metadata. The updater may run again after a generation conflict.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn record_shell_outcome_if(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Value,
        timestamp: i64,
        terminal_status: Option<PortableTurnStatus>,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        mut update_metadata: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                turn_id,
                guard: &guard,
                message: Some(message),
                revision: None,
                presentation: None,
                terminal_status,
            },
            |task| {
                task.updated_at = timestamp;
                update_metadata(task);
                (false, None)
            },
            || (),
        )
    }

    pub(super) fn record_shell_turn_revision(
        &self,
        task_id: &str,
        edit: ShellTurnRevision<'_>,
    ) -> io::Result<Option<()>> {
        let ShellTurnRevision {
            source_turn_id,
            source_session_id,
            replacement_turn_id,
            replacement_session,
            user,
            reply,
            presentation,
            timestamp,
        } = edit;
        if replacement_turn_id == source_turn_id
            || replacement_session["runtimeTaskId"] != task_id
            || replacement_session["agent"] != "ClaudeCode"
            || replacement_session["sessionId"]
                .as_str()
                .is_none_or(|id| id == source_session_id)
            || replacement_session["lastUserInput"]["turnId"] != replacement_turn_id
            || user["turnId"] != replacement_turn_id
            || user["role"] != "user"
            || reply["turnId"] != replacement_turn_id
            || reply["role"] != "assistant"
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Inconsistent Claude turn revision",
            ));
        }
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                turn_id: replacement_turn_id,
                guard: &|task| {
                    let session = &task.runtime_handle["executorSession"];
                    task.runtime == "claude_code"
                        && session["runtimeTaskId"] == task_id
                        && session["sessionId"] == source_session_id
                        && session["lastUserInput"]["turnId"] == source_turn_id
                },
                message: Some(reply),
                revision: Some(RevisionInput {
                    source_turn_id,
                    user,
                }),
                presentation,
                terminal_status: Some(PortableTurnStatus::Completed),
            },
            |task| {
                task.runtime_handle["executorSession"] = replacement_session.clone();
                task.runtime_handle["lastTurnId"] = Value::String(replacement_turn_id.to_owned());
                task.runtime_handle["lastShellRevisionTurnId"] =
                    Value::String(replacement_turn_id.to_owned());
                task.updated_at = timestamp;
                (false, None)
            },
            || (),
        )
    }

    pub(super) fn shell_turn_replacement(
        &self,
        task_id: &str,
        source_turn_id: &str,
    ) -> io::Result<Option<String>> {
        let state = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Turn revisions require SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
        state
            .database
            .shell_turn_replacement(task_id, source_turn_id)
    }

    /// Resolve the revisions belonging to the same persisted snapshot as the messages.
    pub(super) fn shell_revision_sources(&self, task: &RuntimeTaskLink) -> io::Result<Vec<String>> {
        let Some(visible_through) = task.runtime_handle["lastShellRevisionTurnId"].as_str() else {
            return Ok(Vec::new());
        };
        let state = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Turn revisions require SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
        state
            .database
            .shell_revision_sources(&task.local_task_id, visible_through)
    }

    pub(super) fn portable_turn(&self, task_id: &str, turn_id: &str) -> io::Result<Option<Value>> {
        let state = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Portable history requires SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
        state.database.portable_turn(task_id, turn_id)
    }

    pub(super) fn portable_feed_page(
        &self,
        scope: &str,
        cursor: Option<&PortableFeedCursor>,
    ) -> io::Result<portable_sync_feed::Page> {
        self.sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Portable history requires SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
            .database
            .portable_feed_page(scope, cursor)
    }

    pub(super) fn read_portable_feed_turn(
        &self,
        scope: &str,
        receipt_id: &str,
    ) -> io::Result<Option<portable_sync_feed::Turn>> {
        self.sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Portable history requires SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
            .database
            .read_portable_feed_turn(scope, receipt_id)
    }

    pub(super) fn has_portable_feed_receipt(
        &self,
        scope: &str,
        receipt_id: &str,
    ) -> io::Result<bool> {
        self.sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Portable history requires SQLite"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
            .database
            .has_portable_feed_receipt(scope, receipt_id)
    }

    pub(super) fn has_stand_in_role_receipt(
        &self,
        task: &RuntimeTaskLink,
        command_id: &str,
    ) -> bool {
        if let Some(sqlite) = &self.sqlite {
            return sqlite.lock().ok().is_some_and(|state| {
                state
                    .database
                    .has_role_receipt(&task.local_task_id, command_id)
                    .unwrap_or_else(|error| {
                        eprintln!("[runtime-work-store] role receipt lookup failed: {error}");
                        false
                    })
            });
        }
        task.runtime_handle["standInRoleConsumedResults"]
            .as_array()
            .is_some_and(|receipts| receipts.iter().any(|receipt| receipt == command_id))
    }

    pub(super) fn update_task_metadata(
        &self,
        task_id: &str,
        update: impl FnMut(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.record_shell_message(task_id, "", None, None, update)
    }

    /// The settlement can explicitly invalidate a native transcript cache.
    /// A competing device writer can require staging the same update again.
    /// Release its execution claim after publishing the write and before emitting telemetry.
    pub(super) fn settle_task(
        &self,
        task_id: &str,
        update: impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: impl FnOnce(),
    ) -> Option<()> {
        self.write_task_rows_incrementally(
            task_id,
            PendingTurnWrite {
                turn_id: "",
                guard: &|_| true,
                message: None,
                revision: None,
                presentation: None,
                terminal_status: None,
            },
            update,
            committed,
        )
    }

    fn write_task_rows_incrementally(
        &self,
        task_id: &str,
        turn_write: PendingTurnWrite<'_>,
        update: impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: impl FnOnce(),
    ) -> Option<()> {
        self.write_task_rows_incrementally_result(task_id, turn_write, update, committed)
            .unwrap_or_else(log_incremental_task_write_error)
    }

    fn write_task_rows_incrementally_result(
        &self,
        task_id: &str,
        mut turn_write: PendingTurnWrite<'_>,
        mut update: impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: impl FnOnce(),
    ) -> io::Result<Option<()>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            if turn_write.revision.is_some() {
                return Err(io::Error::other("Turn revisions require SQLite"));
            }
            let PendingTurnWrite {
                guard,
                message,
                presentation,
                ..
            } = turn_write;
            let accepted = std::cell::Cell::new(false);
            return Ok(self.update_task_with_persistence(task_id, |task| {
                if !guard(task) {
                    return;
                }
                accepted.set(true);
                let (clear_messages, role_receipt) = update(task);
                if clear_messages {
                    super::runtime_handle_messages::clear_runtime_handle_messages(task);
                }
                if let Some(receipt) = role_receipt {
                    let value = &mut task.runtime_handle["standInRoleConsumedResults"];
                    if let Some(receipts) = value.as_array_mut() {
                        if !receipts.iter().any(|entry| entry == &receipt) {
                            receipts.push(Value::String(receipt));
                        }
                    } else {
                        *value = Value::Array(vec![Value::String(receipt)]);
                    }
                }
                if let Some(presentation) = presentation {
                    super::runtime_handle_messages::append_runtime_handle_user_message_presentation(
                        &mut task.runtime_handle,
                        presentation,
                    );
                }
                if let Some(message) = message {
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut task.runtime_handle,
                        message,
                    );
                }
            }, true, |_| { if accepted.get() { committed(); } }).filter(|_| accepted.get()));
        };
        if turn_write
            .message
            .as_ref()
            .is_some_and(|message| message["id"].as_str().is_none())
        {
            return Err(io::Error::other("shell message requires a stable id"));
        }
        let mut committed = Some(committed);
        for _ in 0..2 {
            match self.try_write_task_rows_incrementally(
                sqlite,
                task_id,
                &mut turn_write,
                &mut update,
                &mut committed,
            ) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                outcome => return outcome,
            }
        }
        self.try_write_task_rows_incrementally(
            sqlite,
            task_id,
            &mut turn_write,
            &mut update,
            &mut committed,
        )
    }

    fn try_write_task_rows_incrementally(
        &self,
        sqlite: &Mutex<MigratedDatabase>,
        task_id: &str,
        turn_write: &mut PendingTurnWrite<'_>,
        update: &mut impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: &mut Option<impl FnOnce()>,
    ) -> io::Result<Option<()>> {
        let PendingTurnWrite {
            turn_id,
            guard,
            message,
            revision,
            presentation,
            terminal_status,
        } = turn_write;
        self.refresh_index_from_disk_if_changed();
        let mut index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        let Some(task) = index.tasks.get_mut(task_id) else {
            return Ok(None);
        };
        if !guard(task) {
            return Ok(None);
        }
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return Ok(None);
        };
        let messages = handle.remove("messages");
        let presentations = handle.remove("userMessagePresentations");
        let native_snapshot = handle.remove("transcriptSnapshotMessages");
        let completed_transcript = handle.remove("completedTranscriptMessages");
        let presentation_count = presentations
            .as_ref()
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let mut next = task.clone();
        let before = MetadataSnapshot::capture(task);
        let lifecycle_before = task_lifecycle(task);
        let (clear_messages, role_receipt) = update(&mut next);
        let clear_messages = clear_messages && messages.is_some();
        let lifecycle_changed = lifecycle_before != task_lifecycle(&next);
        let metadata_changed = before.advance(&mut next);
        if (message.is_some() || presentation.is_some() || clear_messages) && !metadata_changed {
            next.snapshot_revision =
                Some(next_snapshot_revision(task.snapshot_revision.as_deref()));
        }
        let changed = metadata_changed
            || message.is_some()
            || presentation.is_some()
            || clear_messages
            || next.updated_at != task.updated_at;
        if changed {
            if let Some(state) = next.execution_state.as_mut() {
                if task.execution_state.as_ref().map(|old| &old.revision) == Some(&state.revision) {
                    state.revision = super::events::next_runtime_event_sequence().to_string();
                }
            }
        }
        let mut metadata = PersistedRuntimeTask::from_runtime(&next);
        let latest_message = message.as_ref().or_else(|| {
            messages
                .as_ref()
                .filter(|_| !clear_messages)
                .and_then(Value::as_array)
                .and_then(|messages| messages.last())
        });
        metadata.local_execution =
            PersistedLocalExecution::from_runtime_with_latest_message(&next, latest_message);
        let turn = message.as_ref().and_then(|message| {
            message["id"]
                .as_str()
                .map(|operation| (operation, *turn_id, message))
        });
        let written = if changed || role_receipt.is_some() {
            sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))
                .and_then(|mut state| {
                    let MigratedDatabase {
                        database,
                        generation,
                    } = &mut *state;
                    database.record_turn(
                        generation,
                        &metadata,
                        sqlite::IncrementalWrite {
                            turn,
                            revision: revision.as_ref().map(|revision| sqlite::TurnRevision {
                                source_turn_id: revision.source_turn_id,
                                user: &revision.user,
                            }),
                            presentation: presentation
                                .as_ref()
                                .map(|value| (value, presentation_count)),
                            clear_messages,
                            role_receipt: role_receipt.as_deref(),
                            terminal_status: *terminal_status,
                            changed,
                        },
                    )
                })
        } else {
            Ok(Some(None))
        };
        match written {
            Ok(Some(presentation_index)) => {
                // The thread tag owns its transient completed cache.
                if let Some(completed) = completed_transcript.filter(|_| {
                    revision.is_none()
                        && next.runtime_handle.get("completedTranscriptThreadId")
                            == task.runtime_handle.get("completedTranscriptThreadId")
                }) {
                    next.runtime_handle["completedTranscriptMessages"] = completed;
                }
                if let Some(snapshot) = native_snapshot.filter(|_| revision.is_none()) {
                    next.runtime_handle["transcriptSnapshotMessages"] = snapshot;
                }
                if let Some(presentations) = presentations {
                    next.runtime_handle["userMessagePresentations"] = presentations;
                }
                if let (Some(presentation), Some(index)) = (presentation.take(), presentation_index)
                {
                    super::runtime_handle_messages::record_runtime_presentation_at(
                        &mut next.runtime_handle,
                        presentation,
                        index,
                    );
                }
                if let Some(messages) = messages.filter(|_| !clear_messages) {
                    next.runtime_handle["messages"] = messages;
                }
                if let Some(revision) = revision.take() {
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut next.runtime_handle,
                        revision.user,
                    );
                }
                if let Some(message) = message.take() {
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut next.runtime_handle,
                        message,
                    );
                }
                let observation = lifecycle_changed
                    .then(|| super::stand_in_telemetry::snapshot(&next))
                    .flatten();
                index.replace_task(next);
                self.enqueue_stand_in(observation);
                if let Some(committed) = committed.take() {
                    committed();
                }
                drop(index);
                self.flush_stand_in();
                Ok(Some(()))
            }
            result => {
                if let Some(completed) = completed_transcript {
                    task.runtime_handle["completedTranscriptMessages"] = completed;
                }
                if let Some(snapshot) = native_snapshot {
                    task.runtime_handle["transcriptSnapshotMessages"] = snapshot;
                }
                if let Some(presentations) = presentations {
                    task.runtime_handle["userMessagePresentations"] = presentations;
                }
                if let Some(messages) = messages {
                    task.runtime_handle["messages"] = messages;
                }
                result?;
                if revision.is_some() {
                    return Ok(None);
                }
                if let Some(committed) = committed.take() {
                    committed();
                }
                Ok(Some(()))
            }
        }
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
        let _file_guard = self.lock_legacy_index_file()?;
        self.refresh_index_with_write_lock(true);
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        if issue_identity.is_some_and(|identity| {
            index.issue_conversations.get(identity).map(String::as_str) != Some(local_task_id)
        }) {
            return Ok(None);
        }
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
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
        if self.sqlite.is_some() {
            let before = MetadataSnapshot::capture(&updated);
            updater(&mut updated);
            before.advance(&mut updated);
            self.write_task_rows(Some(link), Some(&updated))?;
            index.replace_task_with_history(updated.clone(), change, native_child);
            return Ok(Some(updated));
        }
        let previous_workspace = task_workspace(&updated);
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
        index
            .tasks
            .replace_preserving_child_results(local_task_id.to_owned(), previous);
        index.replace_task_with_history(updated.clone(), change, native_child);
        let task_revision = index.tasks.revision();
        drop(index);
        *self
            .last_written_payload
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))? = Some(payload);
        self.update_index_signature(Some(task_revision));
        Ok(Some(updated))
    }

    pub fn rekey_task_when(
        &self,
        local_task_id: &str,
        new_local_task_id: &str,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        if local_task_id == new_local_task_id {
            return self.try_update_task_when(local_task_id, matches, updater);
        }
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _writer = self.write_lock.lock().map_err(|_| poisoned())?;
        let _file_guard = self.lock_legacy_index_file()?;
        self.refresh_index_with_write_lock(true);
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if index.tasks.contains_key(new_local_task_id) {
            return Ok(None);
        }
        let Some(previous) = index.tasks.get(local_task_id) else {
            return Ok(None);
        };
        if !matches(previous) {
            return Ok(None);
        }
        let mut task = previous.clone();
        let before = MetadataSnapshot::capture(&task);
        updater(&mut task);
        task.local_task_id = new_local_task_id.to_owned();
        before.advance(&mut task);
        if self.sqlite.is_none() {
            self.write_legacy_rekey(&mut index, local_task_id, &task)?;
        } else {
            self.write_task_rows(Some(previous), Some(&task))?;
        }
        index.remove_task(local_task_id);
        if self.sqlite.is_none() {
            index
                .workspace_last_unlinked
                .insert(task_unlink_key(local_task_id), current_time_ms());
        }
        index.insert_task(task.clone());
        if self.sqlite.is_none() {
            self.update_index_signature(Some(index.tasks.revision()));
        }
        Ok(Some(task))
    }

    pub(super) fn durable_rekey_destination(
        &self,
        source_id: &str,
        destination_id: &str,
        matches: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.read_durable_index(
            true,
            |index| {
                if index.tasks.contains_key(source_id) {
                    return None;
                }
                index
                    .tasks
                    .get(destination_id)
                    .filter(|link| matches(link))
                    .cloned()
            },
            |index| {
                if index.tasks.contains_key(source_id) {
                    return None;
                }
                index
                    .tasks
                    .get(destination_id)
                    .cloned()
                    .map(PersistedRuntimeTask::into_runtime)
                    .filter(&matches)
            },
            Option::is_some,
        )
    }

    // Stage only the persisted rekey row and affected collection metadata.
    // Existing readers and derived indexes see the original task until the
    // snapshot reaches disk; a failed write leaves that task in place.
    fn write_legacy_rekey(
        &self,
        index: &mut RuntimeWorkIndex,
        local_task_id: &str,
        task: &RuntimeTaskLink,
    ) -> io::Result<()> {
        let previous = index
            .tasks
            .remove(local_task_id)
            .expect("task still indexed");
        let mut unlinks = vec![task_unlink_key(local_task_id)];
        if index.legacy_presentation_ids.is_some() {
            unlinks.extend(task_workspace(&previous).0.into_iter().filter(|workspace| {
                index
                    .workspace_tasks
                    .get(workspace)
                    .is_some_and(|ids| ids.len() == 1)
            }));
        }
        let stamp = current_time_ms();
        let previous_unlinks: Vec<_> = unlinks
            .into_iter()
            .map(|key| {
                let prior = index.workspace_last_unlinked.insert(key.clone(), stamp);
                (key, prior)
            })
            .collect();
        let deleted_role = if task.status != "archived" && index.matches_deleted_role_attempt(task)
        {
            index.deleted_role_attempts.remove(&task.local_task_id)
        } else {
            None
        };
        index.tasks.insert(task.local_task_id.clone(), task.clone());
        let written = serialize_index(index)
            .map_err(io::Error::from)
            .and_then(|payload| {
                self.write_index_payload(&payload)?;
                Ok(payload)
            });
        index.tasks.remove(&task.local_task_id);
        index.tasks.insert(local_task_id.to_owned(), previous);
        for (key, prior) in previous_unlinks {
            if let Some(time) = prior {
                index.workspace_last_unlinked.insert(key, time);
            } else {
                index.workspace_last_unlinked.remove(&key);
            }
        }
        if let Some(deleted_role) = deleted_role {
            index
                .deleted_role_attempts
                .insert(task.local_task_id.clone(), deleted_role);
        }
        let payload = written?;
        *self.last_written_payload.lock().map_err(|_| {
            persistence::uncertain_index_commit(io::Error::other(
                "Runtime payload lock is poisoned",
            ))
        })? = Some(payload);
        Ok(())
    }

    pub(super) fn background_terminal_count(&self) -> usize {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .expect("Runtime index lock is poisoned")
            .background_commands
            .running()
    }

    pub(super) fn append_completed_codex_messages<T>(
        &self,
        task: &str,
        update: impl FnOnce(&mut RuntimeTaskLink) -> Option<(String, Vec<Value>)>,
        merge: impl Fn(&mut Value, &Value),
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.update_task_indexed(
            task,
            |task, commands| {
                if let Some((thread, messages)) = update(task) {
                    commands.append(task, &thread, messages, merge);
                }
            },
            true,
            false,
            snapshot,
        )
    }

    pub(super) fn update_completed_codex_command(
        &self,
        task: &str,
        command: &str,
        update: impl FnMut(&mut serde_json::Map<String, Value>),
    ) {
        if self.persistence_unavailable {
            return;
        }
        let Some((mut index, write_guard)) = self.lock_task_mutation(task, false) else {
            return;
        };
        let RuntimeWorkIndex {
            tasks,
            background_commands,
            ..
        } = &mut *index;
        if let Some(link) = tasks.get_mut(task) {
            background_commands.update(link, command, update);
        }
        drop(index);
        drop(write_guard);
    }

    // The durable writer stages precisely one task without publishing it.
    // Mutations of that task must follow the staged write, but other tasks may
    // keep changing and subsequently persist the latest index.
    fn lock_task_mutation(
        &self,
        task_id: &str,
        serialize_creation: bool,
    ) -> Option<(MutexGuard<'_, RuntimeWorkIndex>, Option<MutexGuard<'_, ()>>)> {
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().ok()?;
        let staged = index.staged_task.as_deref() == Some(task_id);
        if staged || (serialize_creation && !index.tasks.contains_key(task_id)) {
            #[cfg(test)]
            if staged {
                if let Some(waiter) = &index.staged_task_waiter {
                    let _ = waiter.send(());
                }
            }
            drop(index);
            let writer = self.write_lock.lock().ok()?;
            self.refresh_index_with_write_lock(false);
            Some((self.index.lock().ok()?, Some(writer)))
        } else {
            Some((index, None))
        }
    }

    fn update_task_with_persistence<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
        persist: bool,
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            persist,
            false,
            snapshot,
        )
    }

    fn update_task_indexed<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink, &mut BackgroundCommands),
        persist: bool,
        may_bind_thread: bool,
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        let (mut index, write_guard) = self.lock_task_mutation(local_task_id, false)?;
        let index_presentations = index.legacy_presentation_ids.is_some();
        let RuntimeWorkIndex {
            tasks,
            background_commands,
            closed_catalog_threads,
            ..
        } = &mut *index;
        let task = tasks.get_mut(local_task_id)?;
        if self.persistence_unavailable {
            return None;
        }
        let previous = self.sqlite.is_some().then(|| task.clone());
        let previous_workspace = task_workspace(task);
        let previous_history_position = history_tasks::position(task);
        let previous_assistant = active_assistant(task);
        let previous_role_child = RoleChildKey::position(task);
        let previous_assignment = AssignmentTaskKey::from_task(task);
        let previous_pending = assignment_tasks::pending_scope(task);
        let previous_native_ids = native_task_ids(task);
        let previous_closed_sessions =
            may_bind_thread.then(|| task.runtime_handle.get(SESSIONS_KEY).cloned());
        let previous_handoff = personal_pipeline_handoffs::updated_at(task);
        let previous_result = pending_stand_in_result_at(task);
        let before = MetadataSnapshot::capture(task);
        let revision_before = task
            .execution_state
            .as_ref()
            .map(|state| state.revision.clone());
        let updated_at_before = task.updated_at;
        let lifecycle_before = task_lifecycle(task);
        updater(task, background_commands);
        let lifecycle_changed = lifecycle_before != task_lifecycle(task);
        let metadata_changed = before.advance(task);
        if lifecycle_changed || metadata_changed || task.updated_at != updated_at_before {
            if let Some(state) = task.execution_state.as_mut() {
                // The revision versions the whole snapshot, not only native turn progress.
                if Some(&state.revision) == revision_before.as_ref() {
                    state.revision = super::events::next_runtime_event_sequence().to_string();
                }
            }
        }
        if persist && metadata_changed {
            if let Some(previous) = previous {
                if let Err(error) = self.write_task_rows(Some(&previous), Some(task)) {
                    *task = previous;
                    background_commands.forget(local_task_id);
                    background_commands.sync(task);
                    eprintln!("[runtime-work-store] task update failed: {error}");
                    return None;
                }
            }
        }
        let observation = lifecycle_changed
            .then(|| super::stand_in_telemetry::snapshot(task))
            .flatten();
        self.enqueue_stand_in(observation);
        let updated = snapshot(task);
        let workspace = task_workspace(task);
        let history_position = history_tasks::position(task);
        let assistant = active_assistant(task);
        let role_child = RoleChildKey::position(task);
        let assignment = AssignmentTaskKey::from_task(task);
        let native_ids = native_task_ids(task);
        let supervised = supervision_enabled(task);
        let pending_publication = issue_publications::ready(task);
        let pending_result = pending_stand_in_result_at(task);
        let pending_round = collaboration_rounds::ready(task);
        let handoff = personal_pipeline_handoffs::updated_at(task);
        let pending_assignment = assignment_tasks::pending_scope(task);
        background_commands.sync(task);
        if let Some(previous_closed_sessions) = previous_closed_sessions {
            update_closed_catalog_threads(
                closed_catalog_threads,
                previous_closed_sessions.as_ref(),
                task.runtime_handle.get(SESSIONS_KEY),
            );
        }
        if index_presentations {
            let ids = presentation_ids(task);
            index.replace_legacy_presentation_ids(local_task_id, ids);
        }
        index.update_active_assistant(local_task_id, previous_assistant, assistant);
        index.update_supervised_task(local_task_id, supervised);
        index.update_issue_publications(local_task_id, pending_publication);
        index.update_stand_in_result(local_task_id, previous_result, pending_result);
        index.update_collaboration_round(local_task_id, pending_round);
        index.update_personal_pipeline_handoff(local_task_id, previous_handoff, handoff);
        index.update_pending_assignment_state(local_task_id, previous_pending, pending_assignment);
        index.update_native_tasks(local_task_id, previous_native_ids, native_ids);
        index.update_workspace_task(local_task_id, Some(previous_workspace), workspace);
        index
            .history_tasks
            .update(local_task_id, previous_history_position, history_position);
        index
            .role_children
            .update(local_task_id, previous_role_child, role_child);
        index.update_assignment_task(local_task_id, previous_assignment, assignment);
        let should_persist = persist && metadata_changed;
        drop(index);
        drop(write_guard);
        if should_persist {
            self.persist_current_index();
        }
        self.flush_stand_in();
        Some(updated)
    }

    pub fn delete_task(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.delete_task_when(local_task_id, |_| true)
    }

    fn delete_task_when(
        &self,
        local_task_id: &str,
        should_delete: impl FnOnce(&RuntimeTaskLink) -> bool,
    ) -> Option<RuntimeTaskLink> {
        let (mut index, write_guard) = self.lock_task_mutation(local_task_id, false)?;
        let previous = index.tasks.get(local_task_id)?;
        if !should_delete(previous) {
            return None;
        }
        self.write_task_rows(Some(previous), None).ok()?;
        let removed = index.remove_task(local_task_id)?;
        if self.sqlite.is_none() {
            index
                .workspace_last_unlinked
                .insert(task_unlink_key(local_task_id), current_time_ms());
        }
        drop(index);
        drop(write_guard);
        self.persist_current_index();
        Some(removed)
    }

    fn persist_current_index(&self) {
        if self.sqlite.is_some() || self.persistence_unavailable {
            return;
        }
        let Ok(_write_guard) = self.write_lock.lock() else {
            return;
        };
        let (payload, task_revision) = {
            let Ok(mut index) = self.index.lock() else {
                return;
            };
            match serialize_index(&mut index) {
                Ok(payload) => (payload, index.tasks.revision()),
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

        let _file_guard = match self.lock_legacy_index_file() {
            Ok(guard) => guard,
            Err(error) => {
                eprintln!(
                    "[runtime-work-store] failed to lock index {}: {error}",
                    self.index_path.display()
                );
                return;
            }
        };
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
        self.update_index_signature(Some(task_revision));
    }

    pub(super) fn refresh_index_from_disk_if_changed(&self) {
        self.refresh_index_from_disk(false);
    }

    fn refresh_index_from_disk(&self, retry_unreadable: bool) {
        if self.persistence_unavailable || self.refresh_database_index().is_some() {
            return;
        }
        // An unchanged index needs no persistence lock on a startup read.
        // The fork writer can also expose its exact replacement signature
        // before directory sync. Readers may keep using the committed index
        // through that local write, but external changes still require refresh.
        let signature = index_file_signature(&self.index_path);
        if self.index_file.lock().ok().is_some_and(|file| {
            (!retry_unreadable || file.readable)
                && (file.signature == signature
                    || (signature.is_some() && file.staged_signature == signature))
        }) {
            return;
        }
        let Ok(_write_guard) = self.write_lock.lock() else {
            return;
        };
        self.refresh_index_with_write_lock(retry_unreadable);
    }

    // The caller holds both the store and legacy file writer guards. Recheck
    // the signature so a write cannot bless an index we failed to load or
    // overwrite a newer file.
    fn write_index_payload(&self, payload: &[u8]) -> io::Result<()> {
        #[cfg(windows)]
        let mut prepared = (None, None);
        self.write_index_payload_with(
            payload,
            |_temporary| {
                #[cfg(windows)]
                {
                    prepared = (
                        _temporary
                            .metadata()
                            .ok()
                            .map(|meta| index_metadata_signature(&meta)),
                        persistence::windows_open_file_id(_temporary),
                    );
                }
            },
            persistence::sync_parent_directory,
        )?;
        #[cfg(windows)]
        if let Ok(mut file) = self.index_file.lock() {
            (file.staged_signature, file.staged_file_id) = prepared;
        }
        Ok(())
    }

    fn write_index_payload_with(
        &self,
        payload: &[u8],
        prepare_replace: impl FnOnce(&fs::File),
        sync_parent: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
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
        persistence::atomic_write_file_with(&self.index_path, payload, prepare_replace, sync_parent)
    }

    fn refresh_index_with_write_lock(&self, retry_unreadable: bool) {
        if self.persistence_unavailable || self.refresh_database_index().is_some() {
            return;
        }
        let current_signature = index_file_signature(&self.index_path);
        let needs_refresh = self.index_file.lock().ok().is_some_and(|file| {
            file.signature != current_signature || (retry_unreadable && !file.readable)
        });
        if !needs_refresh {
            return;
        }

        #[cfg(not(windows))]
        let persisted_index = read_persisted_index_from_path(&self.index_path);
        #[cfg(windows)]
        let (current_signature, persisted_index, persisted_file_id) =
            load_windows_legacy_index(&self.index_path).unwrap_or((current_signature, None, None));
        let persisted_index = persisted_index.filter(|index| index.version == INDEX_VERSION);
        let readable = persisted_index.is_some();
        if let Ok(mut index) = self.index.lock() {
            if let Some(persisted_index) = persisted_index {
                merge_persisted_index(&mut index, persisted_index);
            }
            if let Ok(mut file) = self.index_file.lock() {
                *file = IndexFileState {
                    signature: current_signature,
                    readable,
                    staged_signature: None,
                    #[cfg(windows)]
                    staged_file_id: None,
                    #[cfg(windows)]
                    persisted_file_id: persisted_file_id.filter(|_| readable),
                    persisted_task_revision: readable.then(|| index.tasks.revision()),
                };
            }
        }
        if let Ok(mut last_payload) = self.last_written_payload.lock() {
            *last_payload = None;
        }
    }

    fn refresh_database_index(&self) -> Option<bool> {
        let sqlite = self.sqlite.as_ref()?;
        let (Ok(mut index), Ok(mut state)) = (self.index.lock(), sqlite.lock()) else {
            return Some(false);
        };
        match refresh_sqlite_index(&mut index, &mut state) {
            Ok(()) => Some(true),
            Err(error) => {
                eprintln!("[runtime-work-store] SQLite runtime work reload failed: {error}");
                Some(false)
            }
        }
    }

    fn update_index_signature(&self, persisted_task_revision: Option<u64>) {
        if let Ok(mut file) = self.index_file.lock() {
            let signature = index_file_signature(&self.index_path);
            *file = IndexFileState {
                signature,
                readable: signature.is_some(),
                staged_signature: None,
                #[cfg(windows)]
                staged_file_id: None,
                #[cfg(windows)]
                persisted_file_id: file
                    .staged_file_id
                    .filter(|_| signature.is_some() && file.staged_signature == signature),
                persisted_task_revision,
            };
        }
    }
}

fn refresh_sqlite_index(
    index: &mut RuntimeWorkIndex,
    state: &mut MigratedDatabase,
) -> io::Result<()> {
    if state.database.generation()? != state.generation {
        if let Some(changes) = state.database.read_changes(state.generation, index)? {
            state.generation = changes.generation;
            index.apply_sqlite_changes(changes);
        }
    }
    Ok(())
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

#[cfg(windows)]
type WindowsLegacyIndex = (
    Option<IndexFileSignature>,
    Option<PersistedRuntimeWorkIndex>,
    Option<(u64, [u8; 16])>,
);

#[cfg(windows)]
fn load_windows_legacy_index(index_path: &Path) -> Option<WindowsLegacyIndex> {
    use std::io::Read;

    let mut file = fs::File::open(index_path).ok()?;
    let identity = persistence::windows_open_file_id(&file);
    let signature = index_metadata_signature(&file.metadata().ok()?);
    let mut content = String::new();
    let persisted = file
        .read_to_string(&mut content)
        .ok()
        .and_then(|_| serde_json::from_str(&content).ok());
    // Tie the loaded generation to this handle. The indexed proof rechecks
    // its signature and identity against the live path under the writer guard.
    let identity = (index_metadata_signature(&file.metadata().ok()?) == signature)
        .then_some(identity)
        .flatten();
    Some((Some(signature), persisted, identity))
}

fn persisted_index_into_runtime(
    persisted: PersistedRuntimeWorkIndex,
    index_legacy_presentations: bool,
) -> RuntimeWorkIndex {
    let mut index = RuntimeWorkIndex {
        private_catalog_threads: persisted.private_catalog_tasks.values().cloned().collect(),
        private_catalog_tasks: persisted.private_catalog_tasks.clone(),
        legacy_presentation_ids: index_legacy_presentations.then(BTreeMap::new),
        ..Default::default()
    };
    merge_persisted_index(&mut index, persisted);
    index
}

fn merge_persisted_index(current: &mut RuntimeWorkIndex, mut persisted: PersistedRuntimeWorkIndex) {
    current.tasks.merge(std::mem::take(&mut persisted.tasks));
    current.apply_collection_metadata(persisted);
    current.rebuild_task_indexes();
}

fn serialize_index(index: &mut RuntimeWorkIndex) -> Result<Vec<u8>, serde_json::Error> {
    serialize_index_with_staged_task(index, None)
}

fn serialize_index_with_staged_task(
    index: &mut RuntimeWorkIndex,
    staged_task: Option<&RuntimeTaskLink>,
) -> Result<Vec<u8>, serde_json::Error> {
    serialize_index_with_task_overlay(index, staged_task, None)
}

fn serialize_index_with_task_overlay(
    index: &mut RuntimeWorkIndex,
    staged_task: Option<&RuntimeTaskLink>,
    removed_task_id: Option<&str>,
) -> Result<Vec<u8>, serde_json::Error> {
    let cutoff = current_time_ms() - DELETED_ARCHIVED_TASK_ID_TTL_MS;
    index
        .workspace_last_unlinked
        .retain(|_, time| *time >= cutoff);
    let mut deleted_archived_task_ids = index.deleted_archived_task_ids.clone();
    prune_deleted_archived_task_ids(&mut deleted_archived_task_ids, current_time_ms());
    // An overlay can remove a workspace reference from the persisted row.
    // Preview the corresponding unlink times without publishing them to readers.
    let mut staged_unlinks = Vec::new();
    let previous_id = removed_task_id.or(staged_task.map(|task| task.local_task_id.as_str()));
    if let Some(previous) = previous_id.and_then(|id| index.tasks.get(id)) {
        let next = staged_task.map(task_workspace).unwrap_or_default();
        let next_keys: HashSet<&str> = next.0.iter().map(String::as_str).collect();
        let mut keys = Vec::new();
        if removed_task_id.is_none() || index.legacy_presentation_ids.is_some() {
            keys.extend(task_workspace(previous).0.into_iter().filter(|key| {
                !next_keys.contains(key.as_str())
                    && index
                        .workspace_tasks
                        .get(key)
                        .is_some_and(|ids| ids.len() == 1)
            }));
        }
        keys.extend(removed_task_id.map(task_unlink_key));
        for key in keys {
            let prior = index
                .workspace_last_unlinked
                .insert(key.clone(), current_time_ms());
            staged_unlinks.push((key, prior));
        }
    }
    let metadata = serde_json::to_vec(&PersistedIndexMetadata {
        version: INDEX_VERSION,
        workspace_last_unlinked: &index.workspace_last_unlinked,
        workspaces: &index.workspaces,
        issue_conversations: &index.issue_conversations,
        identity_conversations: &index.identity_conversations,
        identity_conversation_instances: &index.identity_conversation_instances,
        deleted_issue_wakeups: &index.deleted_issue_wakeups,
        deleted_role_attempts: &index.deleted_role_attempts,
        deleted_archived_task_ids: &deleted_archived_task_ids,
    });
    for (key, prior) in staged_unlinks {
        if let Some(time) = prior {
            index.workspace_last_unlinked.insert(key, time);
        } else {
            index.workspace_last_unlinked.remove(&key);
        }
    }
    let mut payload = metadata?;
    // Append the tasks member to the serialized metadata object. Task entries
    // already include their escaped JSON keys and serialized values.
    payload.pop();
    payload.extend_from_slice(b",\"tasks\":");
    index
        .tasks
        .write_encoded(&mut payload, staged_task, removed_task_id)?;
    payload.push(b'}');
    Ok(payload)
}

fn collection_metadata(index: &RuntimeWorkIndex) -> PersistedRuntimeWorkIndex {
    PersistedRuntimeWorkIndex {
        version: INDEX_VERSION,
        tasks: HashMap::new(),
        workspace_last_unlinked: index.workspace_last_unlinked.clone(),
        private_catalog_tasks: BTreeMap::new(),
        workspaces: index.workspaces.clone(),
        issue_conversations: index.issue_conversations.clone(),
        identity_conversations: index.identity_conversations.clone(),
        identity_conversation_instances: index.identity_conversation_instances.clone(),
        deleted_issue_wakeups: index.deleted_issue_wakeups.clone(),
        deleted_role_attempts: index.deleted_role_attempts.clone(),
        deleted_archived_task_ids: index.deleted_archived_task_ids.clone(),
    }
}

fn index_file_signature(index_path: &Path) -> Option<IndexFileSignature> {
    fs::metadata(index_path)
        .ok()
        .map(|metadata| index_metadata_signature(&metadata))
}

fn index_metadata_signature(metadata: &fs::Metadata) -> IndexFileSignature {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let modified_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    IndexFileSignature {
        len: metadata.len(),
        modified_ns,
        #[cfg(unix)]
        file_id: (metadata.dev(), metadata.ino()),
    }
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

fn archived_task_tombstone_is_current(id: &str, deleted_at: i64, now_ms: i64) -> bool {
    !id.trim().is_empty()
        && deleted_at > 0
        && now_ms.saturating_sub(deleted_at) <= DELETED_ARCHIVED_TASK_ID_TTL_MS
}

fn prune_deleted_archived_task_ids(ids: &mut HashMap<String, i64>, now_ms: i64) {
    ids.retain(|id, deleted_at| archived_task_tombstone_is_current(id, *deleted_at, now_ms));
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

pub fn runtime_work_storage_command(
    command: &str,
    workbench_home: &Path,
    export: Option<&Path>,
) -> io::Result<()> {
    if !workbench_home.is_absolute() || export.is_some_and(|path| !path.is_absolute()) {
        return Err(io::Error::other(
            "Runtime work storage requires absolute paths",
        ));
    }
    let database = workbench_home.join("data/tasks.sqlite");
    let legacy = workbench_home.join("runtime-work/index.json");
    match (command, export) {
        ("migrate", None) => {
            fs::create_dir_all(workbench_home.join("data"))?;
            sqlite::TaskDatabase::open(&database, &legacy)?;
            Ok(())
        }
        ("replace-staged", None) => {
            let marker: Value = serde_json::from_slice(&fs::read(
                workbench_home.join("migrations/legacy-development-history-v1.json"),
            )?)?;
            if !workbench_home
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".development-history-"))
                || marker["pending"] != true
                || !fs::symlink_metadata(workbench_home)?.is_dir()
                || !fs::symlink_metadata(&legacy)?.is_file()
                || !fs::symlink_metadata(&database)?.is_file()
            {
                return Err(io::Error::other(
                    "Replacement requires a staged development history import",
                ));
            }
            let mut database = sqlite::TaskDatabase::open_migrated(&database)?
                .ok_or_else(|| io::Error::other("Staged runtime work database has not migrated"))?;
            database.replace_staged_snapshot(&legacy)
        }
        ("export", Some(destination)) => {
            let database = sqlite::TaskDatabase::open_migrated(&database)?.ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "Runtime work has not migrated")
            })?;
            database.export_legacy(destination)
        }
        _ => Err(io::Error::other("Unsupported runtime work storage command")),
    }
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

#[cfg(test)]
mod active_assistant_index_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn assistant_stop_index_tracks_reloaded_tasks_and_lifecycle_changes() {
        for use_sqlite in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let json = root.path().join("index.json");
            let sqlite = root.path().join("tasks.sqlite");
            let open = || {
                if use_sqlite {
                    RuntimeWorkStore::open_device(json.clone(), &sqlite, true)
                } else {
                    RuntimeWorkStore::new(json.clone())
                }
            };
            let writer = open();
            writer.upsert_task(RuntimeTaskLink {
                local_task_id: "legacy-schedule".into(),
                status: "queued".into(),
                runtime: "codex".into(),
                runtime_handle: json!({"origin":{"type":"stand_in_schedule","userId":7}}),
                ..Default::default()
            });

            let reader = open();
            let active = |user, role| reader.active_assistant_tasks(user, role).unwrap();
            assert_eq!(active(7, "@primary"), ["legacy-schedule"]);
            assert!(active(8, "@primary").is_empty());

            writer
                .update_task("legacy-schedule", |task| {
                    task.runtime_handle["origin"]["standInId"] = json!("review");
                })
                .unwrap();
            assert!(active(7, "@primary").is_empty());
            assert_eq!(active(7, "review"), ["legacy-schedule"]);

            writer
                .update_task("legacy-schedule", |task| {
                    task.status = "done".into();
                    task.turn_status = Some("completed".into());
                    task.completed_at = Some(1234);
                    task.runtime_handle["lastTurnId"] = json!("completed-turn");
                })
                .unwrap();
            assert!(active(7, "review").is_empty());
        }
    }
}

mod assignment_tasks;
use assignment_tasks::AssignmentTaskKey;
mod fork_tasks;
mod identity_conversations;
mod issue_conversations;
mod role_children;
mod task_materialization;
use issue_conversations::snapshot_deleted_issue_wakeups;
use role_children::{DeletedRoleAttempt, RoleChildKey};

mod telemetry;

mod persistence;
pub(in crate::runtime_work) use persistence::index_commit_is_uncertain;
pub(crate) use persistence::{atomic_write_file, atomic_write_fork_receipt, sync_parent_directory};

mod archive_references;
pub(crate) use archive_references::exclude_archive_references;

mod portable_sync_feed;
mod sqlite;
pub(super) use portable_sync_feed::Cursor as PortableFeedCursor;
