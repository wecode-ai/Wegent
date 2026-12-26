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
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use super::handler::assignment_runtime_states::{receipt_pending, receipt_scope};
use super::issue_wakeups;
use super::local_execution::PersistedLocalExecution;
use super::response::{RuntimeTaskLink, RuntimeWorkspaceLink};
use super::util::normalize_workspace_path;

pub(crate) use portable_sync_feed::LineageBindOutcome;
pub(super) use sqlite::handoff_segments::PreparedHistory;
pub(crate) use sqlite::handoff_segments::{
    HandoffCommitOutcome, HandoffCommitRequest, HandoffExecutionState, HandoffInitialSegmentSeed,
    HandoffSegmentRecord, HandoffTaskMetadataPatch,
};

mod indexed_tasks;
pub(super) mod segment_retention;
use indexed_tasks::IndexedTasks;
mod assistant_work;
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
    "lastRetiredShellRevisionTurnId",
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
    "standInTiming",
    "standInRuns",
    "standInTruncatedAt",
    "standInResult",
    "standInResultReceipt",
    "standInRoleConsumedResults",
    issue_wakeups::KEY,
    "issueDelegationGrant",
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

fn decode_visible_message(bytes: &[u8]) -> io::Result<Value> {
    let message: Value = serde_json::from_slice(bytes)?;
    let role = message["role"].as_str();
    // Stored messages are normalized. Rich provider inputs have already been projected.
    let invalid_body = matches!(role, Some("user" | "assistant"))
        && (["content", "text"]
            .iter()
            .any(|key| !message[*key].is_null() && !message[*key].is_string())
            || ["attachments", "images"]
                .iter()
                .any(|key| !message[*key].is_null() && !message[*key].is_array()));
    let missing_prompt = role == Some("user")
        && !message["content"].is_string()
        && !message["text"].is_string()
        && !["images", "attachments", "questionReplies", "blocks"]
            .iter()
            .any(|key| {
                message[*key]
                    .as_array()
                    .is_some_and(|items| !items.is_empty())
            });
    if role.is_none_or(|role| role.trim().is_empty()) || invalid_body || missing_prompt {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid visible message",
        ));
    }
    Ok(message)
}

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
    last_written_payload: Arc<Mutex<Option<Vec<u8>>>>,
    sqlite: Option<Arc<Mutex<MigratedDatabase>>>,
    runtime_event_ownership: Option<Arc<sqlite::RuntimeEventOwnershipReader>>,
    legacy_storage_lock: Option<Arc<fs::File>>,
    persistence_unavailable: bool,
    #[cfg(test)]
    write_attempts: Arc<AtomicU64>,
    #[cfg(test)]
    full_task_reads: Arc<AtomicU64>,
}

type FrozenRows = Arc<tokio::sync::OnceCell<Vec<(i64, Value)>>>;

// Declare this before the lock guards at each refresh entry point. Rust
// drops locals in reverse order, including on a rejected or failed operation.
#[derive(Default)]
struct RetiredTranscripts {
    values: Vec<Value>,
    commands: Vec<background_commands::CompletedMessages>,
    positions: Vec<PresentationIndex>,
    frozen: Vec<FrozenRows>,
    active: Vec<Arc<Vec<Value>>>,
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
    segment_retention: SegmentRetentionIndex,
    #[serde(skip)]
    workspace_tasks: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    workspace_blockers: BTreeMap<String, usize>,
    #[serde(skip)]
    history_tasks: HistoryTasks<i64>,
    #[serde(skip)]
    assistant_work: assistant_work::AssistantWork,
    workspace_last_unlinked: HashMap<String, i64>,
    #[serde(skip)]
    role_children: HistoryTasks<RoleChildKey>,
    #[serde(skip)]
    assignment_tasks: BTreeMap<AssignmentTaskKey, assignment_tasks::AssignmentTasks>,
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
    supervised_tasks: BTreeMap<String, i64>,
    #[serde(skip)]
    supervisor_due: BTreeSet<(i64, String)>,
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
    pending_side_inputs: HashMap<String, PendingSideInputs>,
    #[serde(skip)]
    active_assistants: BTreeMap<(i64, String), BTreeSet<String>>,
    #[serde(skip)]
    legacy_presentation_ids: Option<BTreeMap<String, HashSet<String>>>,
    #[serde(skip)]
    presentation_indexes: HashMap<String, PresentationIndex>,
    workspaces: HashMap<String, RuntimeWorkspaceLink>,
    issue_conversations: HashMap<String, String>,
    identity_conversations: HashMap<String, String>,
    identity_conversation_instances: HashMap<String, String>,
    deleted_issue_wakeups: HashMap<String, BTreeSet<String>>,
    deleted_role_attempts: HashMap<String, DeletedRoleAttempt>,
    #[serde(default, deserialize_with = "deserialize_deleted_archived_task_ids")]
    deleted_archived_task_ids: HashMap<String, i64>,
}

impl RuntimeTaskLink {
    pub(super) fn awaiting_side_prompt(&self) -> bool {
        if !self.ephemeral || self.runtime != "acp" {
            return false;
        }
        let session = &self.runtime_handle["executorSession"];
        session.get("pendingFork").is_some() || session["pendingSideBoundary"].is_string()
    }
}

// Only the first side prompt may need replay. Index new transcript rows without
// growing the session metadata copied and persisted on every failed attempt.
#[derive(Clone, Default)]
struct PendingSideInputs {
    indexed: usize,
    turns: HashMap<String, usize>,
}

fn sync_side_inputs(inputs: &mut HashMap<String, PendingSideInputs>, task: &RuntimeTaskLink) {
    if !task.awaiting_side_prompt() {
        if !inputs.is_empty() {
            inputs.remove(&task.local_task_id);
        }
        return;
    }
    let Some(rows) = task.runtime_handle["messages"].as_array() else {
        inputs.remove(&task.local_task_id);
        return;
    };
    let entry = inputs.entry(task.local_task_id.clone()).or_default();
    if rows.len() < entry.indexed {
        *entry = PendingSideInputs::default();
    }
    for (index, row) in rows.iter().enumerate().skip(entry.indexed) {
        if row["role"] == "user" {
            if let Some(turn) = row["turnId"].as_str() {
                entry.turns.insert(turn.to_owned(), index);
            }
        }
    }
    entry.indexed = rows.len();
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

mod presentation_index;
pub(super) use presentation_index::PresentationIndex;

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
        self.pending_side_inputs.remove(&task.local_task_id);
        self.replace_task(task);
    }

    fn replace_task(&mut self, task: RuntimeTaskLink) {
        self.replace_task_with_history(task, ClosedHistoryChange::Detect, None, false);
    }

    fn replace_task_with_history(
        &mut self,
        mut task: RuntimeTaskLink,
        change: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
        indexed: bool,
    ) {
        if !indexed {
            self.presentation_indexes
                .insert(task.local_task_id.clone(), PresentationIndex::build(&task));
        }
        issue_wakeups::index_receipts(&mut task.runtime_handle);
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
        self.update_supervised_task(&id, super::handler::supervisor_deadline(&task));
        self.update_issue_publications(&id, issue_publications::ready(&task));
        self.update_collaboration_round(&id, collaboration_rounds::ready(&task));
        let pending = assignment_tasks::pending_scope(&task);
        self.background_commands.sync(&task);
        sync_side_inputs(&mut self.pending_side_inputs, &task);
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
        let work = assistant_work::position(&task);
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
        self.assistant_work.update(
            &id,
            previous.as_ref().and_then(assistant_work::position),
            work,
        );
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
        self.presentation_indexes.remove(id);
        self.pending_side_inputs.remove(id);
        self.detach_task(id)
    }

    fn detach_task(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.segment_retention.remove(id);
        let task = self.tasks.remove(id)?;
        self.update_active_assistant(id, active_assistant(&task), None);
        self.assistant_work
            .update(id, assistant_work::position(&task), None);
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
        self.update_supervised_task(id, None);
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

    fn apply_sqlite_changes(
        &mut self,
        changes: sqlite::DatabaseChanges,
        retired: &mut RetiredTranscripts,
    ) {
        if let Some(collection) = changes.collection {
            self.apply_collection_metadata(collection);
        }
        for (id, change) in changes.tasks {
            let frozen = match &change {
                sqlite::TaskRowChange::Full(next)
                    if next.active_segment_id.is_some()
                        && self.tasks.get(&id).is_some_and(|task| {
                            task.active_segment_id == next.active_segment_id
                        }) =>
                {
                    self.presentation_indexes.get(&id).map(|p| p.frozen.clone())
                }
                _ => None,
            };
            if !matches!(&change, sqlite::TaskRowChange::Delta { .. }) {
                retired
                    .commands
                    .extend(self.background_commands.detach(&id));
                retired
                    .positions
                    .extend(self.presentation_indexes.remove(&id));
                if let Some(task) = self.tasks.get_mut(&id) {
                    // Only the transient coordinator fields are carried forward by apply_to.
                    if let Some(handle) = task.runtime_handle.as_object_mut() {
                        for field in [
                            "messages",
                            "userMessagePresentations",
                            "completedTranscriptMessages",
                            "transcriptSnapshotMessages",
                        ] {
                            retired.values.extend(handle.remove(field));
                        }
                    }
                }
            }
            match change {
                sqlite::TaskRowChange::Full(persisted) => {
                    let previous = self.remove_task(&id);
                    let task = if let Some(mut task) = previous {
                        task.snapshot_revision = persisted.snapshot_revision.clone();
                        persisted.apply_to(&mut task);
                        task
                    } else {
                        persisted.into_runtime()
                    };
                    self.replace_task(task);
                    if let Some(frozen) = frozen {
                        self.presentation_indexes
                            .get_mut(&id)
                            .expect("Restored task has a presentation index")
                            .frozen = frozen;
                    }
                }
                sqlite::TaskRowChange::Delta {
                    metadata,
                    has_messages,
                    clear_messages,
                    truncate_to,
                    appended,
                    presentations,
                } => {
                    // A delta preserves prior presentation positions even when messages reset.
                    if clear_messages {
                        self.pending_side_inputs.remove(&id);
                    }
                    let mut task = self
                        .detach_task(&id)
                        .expect("SQLite turn delta requires a loaded task");
                    let positions = self
                        .presentation_indexes
                        .get_mut(&id)
                        .expect("Loaded task has a presentation index");
                    if task.active_segment_id != metadata.active_segment_id {
                        retired.frozen.push(std::mem::take(&mut positions.frozen));
                        retired
                            .commands
                            .extend(self.background_commands.detach(&id));
                        if let Some(handle) = task.runtime_handle.as_object_mut() {
                            for field in [
                                "messages",
                                "completedTranscriptMessages",
                                "transcriptSnapshotMessages",
                            ] {
                                retired.values.extend(handle.remove(field));
                            }
                        }
                    }
                    if let Some(keep) = truncate_to {
                        if let Some(rows) = task.runtime_handle["messages"].as_array_mut() {
                            retired.values.extend(rows.drain(keep..));
                        }
                    }
                    if clear_messages || truncate_to.is_some() {
                        retired.active.push(positions.clear_active());
                    }
                    apply_sqlite_turn_delta(
                        &mut task,
                        metadata,
                        has_messages,
                        clear_messages,
                        appended,
                        presentations,
                        positions,
                    );
                    self.replace_task_with_history(task, ClosedHistoryChange::Detect, None, true);
                }
                sqlite::TaskRowChange::Deleted => {
                    self.remove_task(&id);
                }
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
        self.assistant_work = assistant_work::AssistantWork::default();
        self.pending_assignment_states.clear();
        self.native_tasks.clear();
        self.closed_catalog_threads.clear();
        self.supervised_tasks.clear();
        self.supervisor_due.clear();
        self.issue_publications.clear();
        self.stand_in_results.clear();
        self.collaboration_rounds.clear();
        self.personal_pipeline_handoffs.clear();
        self.background_commands = BackgroundCommands::default();
        self.pending_side_inputs.clear();
        self.active_assistants.clear();
        if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
            presentations.clear();
        }
        self.segment_retention = SegmentRetentionIndex::default();
        self.presentation_indexes.clear();
        for (id, task) in self.tasks.iter_mut() {
            self.presentation_indexes
                .insert(id.clone(), PresentationIndex::build(task));
            self.segment_retention.replace(task, None);
            if let Some(assistant) = active_assistant(task) {
                self.active_assistants
                    .entry(assistant)
                    .or_default()
                    .insert(id.clone());
            }
            self.assistant_work
                .update(id, None, assistant_work::position(task));
            self.history_tasks
                .update(id, None, history_tasks::position(task));
            let (workspaces, blocker) = task_workspace(task);
            self.background_commands.sync(task);
            sync_side_inputs(&mut self.pending_side_inputs, task);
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
                self.stand_in_results.insert((updated_at, id.clone()));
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
            if let Some(deadline) = super::handler::supervisor_deadline(task) {
                self.supervised_tasks.insert(id.clone(), deadline);
                self.supervisor_due.insert((deadline, id.clone()));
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
                    .update(task, self.deleted_issue_wakeups.get(id));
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

    fn update_supervised_task(&mut self, id: &str, next: Option<i64>) {
        if self.supervised_tasks.get(id).copied() == next {
            return;
        }
        if let Some(previous) = self.supervised_tasks.remove(id) {
            self.supervisor_due.remove(&(previous, id.to_owned()));
        }
        if let Some(deadline) = next {
            self.supervised_tasks.insert(id.to_owned(), deadline);
            self.supervisor_due.insert((deadline, id.to_owned()));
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
    deleted_issue_wakeups: HashMap<String, BTreeSet<String>>,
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
    deleted_issue_wakeups: &'a HashMap<String, BTreeSet<String>>,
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
    #[serde(default)]
    supervisor_config_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_segment_seq: Option<i64>,
    #[serde(default)]
    handoff_count: u64,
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
    supervisor_config_revision: u64,
    active_segment_id: Option<String>,
    active_segment_seq: Option<i64>,
    handoff_count: u64,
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
            // In-flight checks are owned by the previous executor process.
            supervisor: input.supervisor.map(|mut state| {
                if state.status == "checking" {
                    state.status = "active".to_owned();
                }
                state
            }),
            supervisor_config_revision: input.supervisor_config_revision,
            active_segment_id: input.active_segment_id,
            active_segment_seq: input.active_segment_seq,
            handoff_count: input.handoff_count,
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
        let mut runtime_handle =
            persisted_runtime_handle(&link.runtime_handle, &link.runtime, link.handoff_count > 0);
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
            supervisor_config_revision: link.supervisor_config_revision,
            active_segment_id: link.active_segment_id.clone(),
            active_segment_seq: link.active_segment_seq,
            handoff_count: link.handoff_count,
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
            supervisor_config_revision: self.supervisor_config_revision,
            active_segment_id: self.active_segment_id,
            active_segment_seq: self.active_segment_seq,
            handoff_count: self.handoff_count,
            git_info: None,
            created_at: self.created_at,
            updated_at: self.updated_at,
            recency_at,
            completed_at: None,
            runtime_handle: persisted_runtime_handle(
                &self.runtime_handle,
                &self.runtime,
                self.handoff_count > 0,
            ),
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
        issue_wakeups::index_receipts(&mut task.runtime_handle);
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
        task.supervisor_config_revision = task
            .supervisor_config_revision
            .max(self.supervisor_config_revision);
        task.active_segment_id = self.active_segment_id;
        task.active_segment_seq = self.active_segment_seq;
        task.handoff_count = self.handoff_count;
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
            task.handoff_count > 0,
        );
        issue_wakeups::index_receipts(&mut task.runtime_handle);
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

fn persisted_runtime_handle(runtime_handle: &Value, runtime: &str, handed_off: bool) -> Value {
    let mut persisted = runtime_handle
        .as_object()
        .into_iter()
        .flat_map(|runtime_handle| runtime_handle.iter())
        .filter(|(key, _)| {
            // Keep committed segment settings across ordinary metadata rewrites and restarts.
            PERSISTED_RUNTIME_HANDLE_KEYS.contains(&key.as_str())
                || (handed_off && key.as_str() == "runtimePermissionProfile")
                || (runtime == "claude_code"
                    && (key.as_str() == "claudePermissionMode"
                        || (handed_off && key.as_str() == "runtimeExecutablePath")))
                || (matches!(runtime, "claude_code" | "acp") && key.as_str() == "messages")
        })
        .filter(|(key, _)| key.as_str() != "wegentTeam")
        .map(|(key, value)| {
            let value = if key == issue_wakeups::KEY {
                issue_wakeups::external_value(value)
            } else {
                value.clone()
            };
            (key.clone(), value)
        })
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
    positions: &mut PresentationIndex,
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
        positions.record(handle, ordinal, presentation);
    }
}

fn merge_persisted_runtime_handle(
    current: &Value,
    persisted: Value,
    runtime: &str,
    handed_off: bool,
) -> Value {
    let mut merged = persisted_runtime_handle(&persisted, runtime, handed_off)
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

struct NativePrompt<'a> {
    client_id: &'a str,
    snapshot: &'a mut dyn FnMut(&RuntimeTaskLink),
}

impl NativePrompt<'_> {
    fn take_binding(
        &self,
        task: &mut RuntimeTaskLink,
        original: &Value,
    ) -> io::Result<Option<Value>> {
        let mut projected = task
            .runtime_handle
            .as_object_mut()
            .and_then(|handle| handle.remove("userMessagePresentations"));
        let row = projected
            .as_mut()
            .and_then(Value::as_array_mut)
            .filter(|rows| rows.len() == 1)
            .and_then(Vec::pop)
            .filter(|row| row["clientUserMessageId"] == self.client_id)
            .ok_or_else(|| {
                io::Error::other("Native update changed the selected prompt identity")
            })?;
        Ok((row != *original).then_some(row))
    }
}

#[derive(Clone, Copy)]
pub(super) struct ClaudeHandoffCommit<'a> {
    pub segment: &'a str,
    pub token: &'a str,
    pub session: &'a str,
}

struct PendingTurnWrite<'a> {
    handoff: Option<ClaudeHandoffCommit<'a>>,
    turn_id: &'a str,
    guard: &'a dyn Fn(&RuntimeTaskLink) -> bool,
    message: Option<Value>,
    revision: Option<RevisionInput<'a>>,
    presentation: Option<Value>,
    native_prompt: Option<NativePrompt<'a>>,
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
        task.runtime_handle
            != persisted_runtime_handle(&task.runtime_handle, &task.runtime, task.handoff_count > 0)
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
        let index_signature = index_file_signature(&index_path);
        let persisted_index = read_persisted_index_from_path(&index_path);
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
            })),
            write_lock: Arc::new(Mutex::new(())),
            last_written_payload: Arc::new(Mutex::new(last_written_payload)),
            sqlite: None,
            runtime_event_ownership: None,
            legacy_storage_lock: None,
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
        enum OpenedStorage {
            Sqlite(sqlite::TaskDatabase),
            Legacy(fs::File),
        }
        let opened = (|| -> io::Result<OpenedStorage> {
            if let Some(database) = sqlite::TaskDatabase::open_migrated(database_path)? {
                return Ok(OpenedStorage::Sqlite(database));
            }
            if initialize_fresh && !index_path.try_exists()? {
                // Existence of an older index requires the release supervisor's stopped handoff.
                if let Some(parent) = database_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                return sqlite::TaskDatabase::open(database_path, &index_path)
                    .map(OpenedStorage::Sqlite);
            }
            // Coordinate with any in-flight stopped migration before entering legacy JSON mode.
            let legacy_lock =
                acquire_legacy_storage_shared_lock(&index_path, LEGACY_STORAGE_LOCK_WAIT)?;
            if let Some(database) = sqlite::TaskDatabase::open_migrated(database_path)? {
                return Ok(OpenedStorage::Sqlite(database));
            }
            Ok(OpenedStorage::Legacy(legacy_lock))
        })();
        match opened {
            Ok(OpenedStorage::Legacy(legacy_lock)) => {
                let mut store = Self::new(index_path);
                store.legacy_storage_lock = Some(Arc::new(legacy_lock));
                store
            }
            Ok(OpenedStorage::Sqlite(database)) => {
                match database.read_index_with_native_catalog() {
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
                }
            }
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
    ) -> io::Result<Vec<usize>> {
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
            return database.replace_task(generation, previous, current);
        }
        Ok(Vec::new())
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
        let mut retired = RetiredTranscripts::default();
        let mut index = self
            .index
            .lock()
            .map_err(|_| "Runtime task index lock is unavailable".to_owned())?;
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
            refresh_sqlite_index(&mut index, state, &mut retired)
                .map_err(|error| error.to_string())?;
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
            .map(|task| task.indexed_summary(&index.presentation_indexes[&task.local_task_id]))
            .collect()
    }

    pub(super) fn workspace_has_other_worktree_task(&self, path: &str, task_id: &str) -> bool {
        self.refresh_index_from_disk_if_changed();
        self.index.lock().ok().is_some_and(|index| {
            index
                .workspace_tasks
                .get(&workspace_task_key(path))
                .into_iter()
                .flatten()
                .filter(|id| id.as_str() != task_id)
                .filter_map(|id| index.tasks.get(id))
                .any(|task| task.references_worktree_path(path))
        })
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
            .filter_map(|id| {
                index.tasks.get(id).map(|task| {
                    task.indexed_summary(&index.presentation_indexes[&task.local_task_id])
                })
            })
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
        self.list_task_values(
            include_archived,
            |_, task| matches_task(task),
            |index, task| task.indexed_summary(&index.presentation_indexes[&task.local_task_id]),
        )
    }

    pub(super) fn list_public_catalog_task_summaries(
        &self,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> io::Result<Vec<RuntimeTaskLink>> {
        self.list_public_catalog_task_values(matches_task, RuntimeTaskLink::indexed_overview)
    }

    pub(super) fn list_public_catalog_task_values(
        &self,
        matches_task: impl Fn(&RuntimeTaskLink) -> bool,
        project: fn(&RuntimeTaskLink, &PresentationIndex) -> RuntimeTaskLink,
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
            tasks
                .into_iter()
                .map(|task| project(task, &index.presentation_indexes[&task.local_task_id]))
                .collect()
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
        let (visible, known_task) = self.with_catalog_index(|index| {
            (
                index.public_catalog_identity(task_id)
                    && thread_id.is_none_or(|id| index.public_catalog_identity(id)),
                index.tasks.contains_key(task_id),
            )
        })?;
        if !visible || known_task {
            return Ok(visible);
        }
        Ok(self.frozen_codex_threads(&[task_id])?.is_empty())
    }

    pub(super) fn frozen_codex_threads(&self, ids: &[&str]) -> io::Result<HashSet<String>> {
        let Some(sqlite) = self.sqlite.as_ref().filter(|_| !ids.is_empty()) else {
            return Ok(HashSet::new());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .frozen_codex_threads(ids)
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
            let mut retired = RetiredTranscripts::default();
            let mut index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
            let mut state = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
            refresh_sqlite_index(&mut index, &mut state, &mut retired)?;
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
        self.list_task_values(
            include_archived,
            |_, task| matches_task(task),
            |_, task| project(task),
        )
    }

    fn list_task_values<T>(
        &self,
        include_archived: bool,
        matches_task: impl Fn(&RuntimeWorkIndex, &RuntimeTaskLink) -> bool,
        project: impl Fn(&RuntimeWorkIndex, &RuntimeTaskLink) -> T,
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
        tasks
            .into_iter()
            .map(|task| project(&index, task))
            .collect()
    }

    #[cfg(test)]
    pub(super) fn supervised_task_summaries(&self) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Some(index) = self.index.lock().ok() else {
            return Vec::new();
        };
        index
            .supervised_tasks
            .keys()
            .filter_map(|id| index.tasks.get(id))
            .map(|task| task.indexed_summary(&index.presentation_indexes[&task.local_task_id]))
            .collect()
    }

    pub(super) fn due_supervised_task_ids(&self, now: i64) -> Vec<String> {
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().expect("runtime work index poisoned");
        // Rotate deferred candidates to the next tick so a busy task cannot starve peers.
        let ids: Vec<_> = index
            .supervisor_due
            .iter()
            .take_while(|(at, _)| *at <= now)
            .take(64)
            .map(|(_, id)| id.clone())
            .collect();
        for id in &ids {
            index.update_supervised_task(id, Some(now.saturating_add(5_000)));
        }
        ids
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

    pub(super) fn read_indexed_task<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink, &PresentationIndex) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().ok()?;
        let task = index.tasks.get(task_id)?;
        Some(read(task, index.presentation_indexes.get(task_id)?))
    }

    pub(super) fn task_overview(&self, task_id: &str) -> Option<RuntimeTaskLink> {
        self.read_indexed_task(task_id, RuntimeTaskLink::indexed_overview)
    }

    pub fn get_task_summary(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.read_indexed_task(local_task_id, RuntimeTaskLink::indexed_summary)
    }

    pub(super) fn has_confirmed_guidance(
        &self,
        task_id: &str,
        client: &str,
        turn: &str,
    ) -> io::Result<bool> {
        let confirmed = |entry: &Value| {
            entry["clientUserMessageId"] == client
                && entry["turnId"] == turn
                && entry["runtimeGuidance"] == true
        };
        let Some(sqlite) = &self.sqlite else {
            return Ok(self.read_task(task_id, |task| {
                super::runtime_handle_messages::iter_user_message_presentations(task).any(confirmed)
            }) == Some(true));
        };
        let ids = serde_json::to_string(&[client])?;
        let blobs = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
            .database
            .read_presentation_blobs_for_client_ids(task_id, &ids)?;
        let Some(blob) = blobs.first() else {
            return Ok(false);
        };
        Ok(confirmed(&serde_json::from_slice(blob)?))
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

    pub(super) fn pending_side_input(&self, task_id: &str, turn_id: &str) -> Option<Value> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            eprintln!(
                "[runtime-work-store] cannot replay side input: runtime index lock is poisoned"
            );
            return None;
        };
        let task = index
            .tasks
            .get(task_id)
            .filter(|task| task.awaiting_side_prompt())?;
        let rows = task.runtime_handle["messages"].as_array()?;
        let inputs = &index.pending_side_inputs.get(task_id)?.turns;
        let user = |turn: &str| {
            rows.get(*inputs.get(turn)?)
                .filter(|row| row["role"] == "user" && row["turnId"] == turn)
        };
        let selected = user(turn_id)?;
        let original = match selected.get("sideInputTurnId") {
            Some(turn) => user(turn.as_str()?)?,
            None => selected,
        };
        original
            .get("sideInputTurnId")
            .is_none()
            .then(|| original.clone())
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
        project: fn(&RuntimeTaskLink, &PresentationIndex) -> RuntimeTaskLink,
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
        Some(task.map(|task| project(task, &index.presentation_indexes[&task.local_task_id])))
    }

    pub fn find_summary_by_thread_id(&self, thread_id: &str) -> Option<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().ok()?;
        let task = index.task_by_native_id(thread_id)?;
        Some(task.indexed_summary(&index.presentation_indexes[&task.local_task_id]))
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

    pub(super) fn is_loaded_task_archived_or_deleted(&self, local_task_id: &str) -> bool {
        self.index.lock().ok().is_some_and(|index| {
            index
                .tasks
                .get(local_task_id)
                .is_some_and(|link| link.status == "archived")
                || index.has_current_tombstone(local_task_id, current_time_ms())
        })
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
                None => {
                    database.replace_task(generation, previous, Some(&link))?;
                }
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
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .bind_initial_portable_session(task, turn, session)
    }

    pub(super) fn bind_handoff_lineage_session(
        &self,
        task: &str,
        segment_id: &str,
        account_scope: &str,
        first_turn_id: &str,
        native_session_id: &str,
    ) -> io::Result<LineageBindOutcome> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(LineageBindOutcome::Bound);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .bind_handoff_lineage_session(
                task,
                segment_id,
                account_scope,
                first_turn_id,
                native_session_id,
            )
    }

    pub(super) fn is_authorized_handoff_first_turn(
        &self,
        task: &str,
        segment_id: &str,
        turn_id: &str,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .is_authorized_handoff_first_turn(task, segment_id, turn_id)
    }

    pub(super) fn handoff_retry_input(&self, task: &str, segment: &str) -> io::Result<Value> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Handoff requires SQLite"))?;
        let bytes = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_retry_bytes(task, segment)?
            .ok_or_else(|| {
                io::Error::other("Original handoff input is unavailable. Send the request again.")
            })?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub(super) fn previous_handoff_segment(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .previous_handoff_segment(task_id)
    }

    pub(super) fn frozen_handoff_end_and_count(
        &self,
        task_id: &str,
    ) -> io::Result<Option<(i64, usize)>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .frozen_handoff_end_and_count(task_id)
    }

    pub(super) fn first_frozen_message_id(&self, task_id: &str) -> io::Result<Option<String>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .first_frozen_message_id(task_id)
    }

    pub(super) fn read_frozen_handoff_messages(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Value>> {
        let (rows, _) = self.read_frozen_handoff_messages_before(task_id, None, limit)?;
        Ok(rows.into_iter().map(|(_, val)| val).collect())
    }

    pub(super) fn read_visible_messages_in_position_range(
        &self,
        task_id: &str,
        start_pos: usize,
        end_pos: usize,
    ) -> io::Result<(Vec<Value>, usize)> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok((Vec::new(), 0));
        };
        let (raw_blobs, total) = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .read_visible_message_blobs_in_position_range(task_id, start_pos, end_pos)?;
        let parsed = raw_blobs
            .into_iter()
            .map(|bytes| decode_visible_message(&bytes))
            .collect::<io::Result<Vec<_>>>()?;
        Ok((parsed, total))
    }

    pub(super) fn read_visible_messages_tail(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Value>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        let raw_blobs = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .read_visible_message_blobs_tail(task_id, limit)?;
        raw_blobs
            .into_iter()
            .map(|bytes| decode_visible_message(&bytes))
            .collect()
    }

    pub(super) fn read_frozen_handoff_messages_before(
        &self,
        task_id: &str,
        before_ordinal: Option<i64>,
        limit: usize,
    ) -> io::Result<(Vec<(i64, Value)>, bool)> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok((Vec::new(), false));
        };
        let (raw_rows, has_more) = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .read_frozen_handoff_message_blobs_before(task_id, before_ordinal, limit)?;
        let parsed = raw_rows
            .into_iter()
            .map(|(ordinal, position, bytes)| {
                // Ordinals are sparse after a retry. Keep them for cursors only.
                let mut message = decode_visible_message(&bytes)?;
                let fields = message.as_object_mut().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "Invalid frozen message")
                })?;
                fields.insert("messageIndex".into(), Value::from(position));
                Ok((ordinal, message))
            })
            .collect::<io::Result<Vec<_>>>()?;
        Ok((parsed, has_more))
    }

    pub(super) fn read_all_frozen_handoff_messages(
        &self,
        task_id: &str,
    ) -> io::Result<Vec<(i64, Value)>> {
        let mut rows = Vec::new();
        let mut cursor = None;
        loop {
            let (page, more) = self.read_frozen_handoff_messages_before(task_id, cursor, 500)?;
            let next = page.first().map(|row| row.0);
            rows.extend(page.into_iter().rev());
            if !more {
                break;
            }
            if next.is_none() || cursor.is_some_and(|before| next >= Some(before)) {
                return Err(io::Error::other("Frozen history cursor did not advance"));
            }
            cursor = next;
        }
        rows.reverse();
        Ok(rows)
    }

    pub(super) fn frozen_navigation_slot(
        &self,
        task: &str,
        segment: &str,
    ) -> io::Result<FrozenRows> {
        self.read_indexed_task(task, |link, positions| {
            (link.active_segment_id.as_deref() == Some(segment)).then(|| positions.frozen.clone())
        })
        .flatten()
        .ok_or_else(|| io::Error::other("Conversation changed while reading navigation"))
    }

    pub(super) fn frozen_navigation_page(
        &self,
        task: &str,
        after: i64,
        limit: i64,
    ) -> io::Result<Vec<(i64, Value)>> {
        self.navigation_page(task, after, limit, true)
    }

    fn navigation_page(
        &self,
        task: &str,
        after: i64,
        limit: i64,
        frozen_only: bool,
    ) -> io::Result<Vec<(i64, Value)>> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Missing SQLite history"))?;
        let lock = || {
            sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))
        };
        let mut rows = lock()?
            .database
            .navigation_page(task, after, limit, frozen_only)?;
        if rows.iter().any(|(_, preview)| preview.is_none()) {
            let path = lock()?.database.handoff_writer_path()?;
            let mut writer = sqlite::TaskDatabase::open_migrated(&path)?
                .ok_or_else(|| io::Error::other("Missing navigation database"))?;
            writer.backfill_navigation(task, &rows)?;
            rows = writer.navigation_page(task, after, limit, frozen_only)?;
        }
        rows.into_iter()
            .map(|(ordinal, bytes)| {
                Ok((
                    ordinal,
                    decode_visible_message(
                        &bytes.ok_or_else(|| io::Error::other("Missing navigation preview"))?,
                    )?,
                ))
            })
            .collect()
    }

    pub(super) fn read_presentations_for_messages(
        &self,
        task_id: &str,
        messages: &[Value],
    ) -> io::Result<Option<Vec<Value>>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        let mut seen = HashSet::new();
        let client_ids: Vec<String> = messages
            .iter()
            .filter(|msg| msg.get("role").and_then(Value::as_str) == Some("user"))
            .filter_map(|msg| {
                msg.get("clientUserMessageId")
                    .or_else(|| msg.get("client_user_message_id"))
                    .or_else(|| msg.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .filter(|id| seen.insert(id.clone()))
            .collect();
        if client_ids.is_empty() {
            return Ok(Some(Vec::new()));
        }
        let ids = serde_json::to_string(&client_ids)?;
        let raw_blobs = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .read_presentation_blobs_for_client_ids(task_id, &ids)?;
        raw_blobs
            .into_iter()
            .map(|bytes| serde_json::from_slice(&bytes).map_err(io::Error::other))
            .collect::<io::Result<Vec<_>>>()
            .map(Some)
    }

    pub(super) fn read_first_user_message(&self, task_id: &str) -> io::Result<Option<Value>> {
        let visible_prompt =
            |message: &Value| message["role"] == "user" && message["suppressedUserMessage"] != true;
        let (mut first, total) = self.read_visible_messages_in_position_range(task_id, 0, 1)?;
        if total == 0 || first.first().is_some_and(visible_prompt) {
            return Ok(first.pop());
        }
        // An imported or interrupted conversation may begin with many assistant
        // messages. Seek over compact previews and fetch only the selected body.
        let mut after = -1;
        let mut position = 0;
        while position < total {
            let rows = self.navigation_page(task_id, after, 256, false)?;
            if rows.is_empty() {
                return Err(io::Error::other("Missing conversation history"));
            }
            for (ordinal, preview) in rows {
                if visible_prompt(&preview) {
                    let (mut selected, current) = self.read_visible_messages_in_position_range(
                        task_id,
                        position,
                        position + 1,
                    )?;
                    if current != total || !selected.first().is_some_and(visible_prompt) {
                        return Err(io::Error::other(
                            "Conversation changed while reading its first prompt",
                        ));
                    }
                    return Ok(selected.pop());
                }
                after = ordinal;
                position += 1;
            }
        }
        Ok(None)
    }

    pub(super) fn active_handoff_attempt(
        &self,
        task_id: &str,
    ) -> io::Result<Option<(String, Option<String>)>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .active_handoff_attempt(task_id)
    }

    pub(super) fn handoff_segments_for_page(
        &self,
        task_id: &str,
        anchors: &std::collections::BTreeSet<&str>,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        let keys = serde_json::to_string(anchors)?;
        let rows = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_page_rows(task_id, &keys)?;
        Ok(rows
            .into_iter()
            .map(sqlite::handoff_segments::RawHandoffSegmentRow::into_record_tolerant)
            .collect())
    }

    pub(super) fn handoff_segments_for_task(
        &self,
        task_id: &str,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        let raw_rows = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_segment_raw_rows_for_task(task_id)?;
        Ok(raw_rows
            .into_iter()
            .map(sqlite::handoff_segments::RawHandoffSegmentRow::into_record_tolerant)
            .collect())
    }

    pub(super) fn handoff_segment_by_id(
        &self,
        task_id: &str,
        segment_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        let raw = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_segment_raw_by_id(task_id, segment_id)?;
        Ok(raw.map(sqlite::handoff_segments::RawHandoffSegmentRow::into_record_tolerant))
    }

    pub(super) fn active_handoff_segment(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        let raw = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .active_handoff_segment_raw(task_id)?;
        Ok(raw.map(sqlite::handoff_segments::RawHandoffSegmentRow::into_record_tolerant))
    }

    pub(super) fn handoff_segment_by_client_message(
        &self,
        task_id: &str,
        client_message_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        let raw = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_segment_raw_by_client_message(task_id, client_message_id)?;
        Ok(raw.map(sqlite::handoff_segments::RawHandoffSegmentRow::into_record_tolerant))
    }

    #[cfg(test)]
    pub(super) fn commit_handoff_segment(
        &self,
        mut request: HandoffCommitRequest,
    ) -> io::Result<HandoffCommitOutcome> {
        let history = sqlite::handoff_segments::prepare_materialized_messages(std::mem::take(
            &mut request.materialize_messages,
        ))?;
        self.publish_handoff(request, history)
    }

    // SQLite allows one writer. Queue before acquiring the shared index or
    // connection, so reads can continue while a bulk handoff owns the writer.
    fn sqlite_writer(&self) -> io::Result<Option<std::sync::MutexGuard<'_, ()>>> {
        self.sqlite
            .as_ref()
            .map(|_| {
                self.write_lock
                    .lock()
                    .map_err(|_| io::Error::other("Runtime work writer lock is poisoned"))
            })
            .transpose()
    }

    pub(super) fn publish_handoff(
        &self,
        request: HandoffCommitRequest,
        mut prepared_messages: PreparedHistory,
    ) -> io::Result<HandoffCommitOutcome> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Err(io::Error::other(
                "Portable handoff requires SQLite runtime work storage",
            ));
        };
        // Bulk exports use the existing cross-writer generation fence. Open
        // the independent writer before sampling the generation, without
        // holding the shared index or connection during the bulk transaction.
        let mut bulk_writer = if prepared_messages.bulk() {
            let path = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
                .database
                .handoff_writer_path()?;
            Some(
                sqlite::TaskDatabase::open_migrated(&path)?
                    .ok_or_else(|| io::Error::other("Missing handoff database"))?,
            )
        } else {
            None
        };
        let _writer = self.sqlite_writer()?;
        for attempt in 0..2 {
            self.refresh_index_from_disk_if_changed();
            let mut index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime work index lock is poisoned"))?;
            let next_snapshot_rev = next_snapshot_revision(
                index
                    .tasks
                    .get(&request.task_id)
                    .and_then(|task| task.snapshot_revision.as_deref()),
            );
            let mut retired_prompts = match index.tasks.get(&request.task_id) {
                Some(task) if task.runtime == "codex" && request.task_metadata_patch.is_some() => {
                    index
                        .presentation_indexes
                        .get(&request.task_id)
                        .ok_or_else(|| io::Error::other("Missing handoff presentation index"))?
                        .superseded_prompts(task)
                }
                _ => BTreeSet::new(),
            };
            let outcome = if let Some(writer) = bulk_writer.as_mut() {
                let lock_state = || {
                    sqlite
                        .lock()
                        .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))
                };
                let before = lock_state()?.generation;
                drop(index);
                let mut committed = before;
                let result = writer.commit_handoff_segment_prepared(
                    &request,
                    &mut prepared_messages,
                    &mut retired_prompts,
                    Some((&mut committed, next_snapshot_rev.as_str())),
                );
                index = self
                    .index
                    .lock()
                    .map_err(|_| io::Error::other("Runtime work index lock is poisoned"))?;
                if matches!(&result, Ok(HandoffCommitOutcome::Committed { .. })) {
                    let mut state = lock_state()?;
                    // A concurrent reader may already have applied this commit
                    // and newer changes. Never replace those with an older patch.
                    if state.generation >= committed {
                        return result;
                    }
                    state.generation = committed;
                }
                result
            } else {
                let mut state = sqlite
                    .lock()
                    .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
                let MigratedDatabase {
                    database,
                    generation,
                } = &mut *state;
                database.commit_handoff_segment_prepared(
                    &request,
                    &mut prepared_messages,
                    &mut retired_prompts,
                    Some((generation, next_snapshot_rev.as_str())),
                )
            };
            match outcome {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && attempt == 0 => {
                    drop(index);
                    continue;
                }
                Err(error) => return Err(error),
                Ok(outcome) => {
                    let mut retired = Vec::new();
                    let mut retired_commands = None;
                    let mut retired_navigation = None;
                    if let HandoffCommitOutcome::Committed {
                        ref segment,
                        handoff_count,
                    } = outcome
                    {
                        if !retired_prompts.is_empty() {
                            let RuntimeWorkIndex {
                                tasks,
                                presentation_indexes,
                                ..
                            } = &mut *index;
                            let task = tasks.get_mut(&request.task_id).expect("Committed task");
                            let positions = presentation_indexes
                                .get_mut(&request.task_id)
                                .expect("Committed presentation index");
                            for ordinal in retired_prompts {
                                positions.retire_revision(&mut task.runtime_handle, ordinal);
                            }
                        }
                        if let Some((
                            previous_native_ids,
                            native_ids,
                            previous_history_position,
                            history_position,
                        )) = index.tasks.get_mut(&request.task_id).map(|task| {
                            let prev_native = native_task_ids(task);
                            let prev_hist = history_tasks::position(task);
                            if let Some(ref patch) = request.task_metadata_patch {
                                task.runtime = patch.runtime.clone();
                                task.thread_id = None;
                                task.updated_at = request.now_ms;
                                retired = patch.apply_to_handle(&mut task.runtime_handle);
                            } else if let Some(handle) = task.runtime_handle.as_object_mut() {
                                retired.extend(handle.remove("messages"));
                            }
                            if let Some(supervisor) = task.supervisor.as_mut() {
                                supervisor.start_handoff_segment();
                            }
                            task.active_segment_id = Some(segment.segment_id.clone());
                            task.active_segment_seq = Some(segment.segment_seq);
                            task.handoff_count = handoff_count;
                            task.snapshot_revision = Some(next_snapshot_rev.clone());
                            // A native execution belongs to the outgoing segment, including idle state.
                            task.execution_state = None;
                            let next_native = native_task_ids(task);
                            let next_hist = history_tasks::position(task);
                            (prev_native, next_native, prev_hist, next_hist)
                        }) {
                            if let Some(positions) =
                                index.presentation_indexes.get_mut(&request.task_id)
                            {
                                retired_navigation = Some((
                                    std::mem::take(&mut positions.frozen),
                                    positions.clear_active(),
                                ));
                            }
                            if request.task_metadata_patch.is_some() {
                                retired_commands =
                                    index.background_commands.detach(&request.task_id);
                            }
                            index.update_native_tasks(
                                &request.task_id,
                                previous_native_ids,
                                native_ids,
                            );
                            index.history_tasks.update(
                                &request.task_id,
                                previous_history_position,
                                history_position,
                            );
                        }
                    }
                    drop(index);
                    drop(_writer);
                    // Recursively dropping the old transcript must not block other tasks.
                    drop((retired, retired_commands, retired_navigation));
                    return Ok(outcome);
                }
            }
        }
        Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "Runtime work data changed on another writer",
        ))
    }

    pub(super) fn mark_handoff_segment_running(
        &self,
        task_id: &str,
        segment_id: &str,
        launch_token: &str,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .mark_handoff_segment_running(task_id, segment_id, launch_token)
    }

    pub(super) fn prepare_handoff_segment_for_retry(
        &self,
        task_id: &str,
        expected_attempt: (&str, &str),
        new_launch_token: &str,
        new_first_turn_id: &str,
        new_source_client_message_id: Option<&str>,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        for attempt in 0..2 {
            self.refresh_index_from_disk_if_changed();
            let mut index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime work index lock is poisoned"))?;
            let result = {
                let mut state = sqlite
                    .lock()
                    .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?;
                let MigratedDatabase {
                    database,
                    generation,
                } = &mut *state;
                database.prepare_handoff_segment_for_retry_with_gen(
                    task_id,
                    expected_attempt,
                    new_launch_token,
                    new_first_turn_id,
                    new_source_client_message_id,
                    Some(generation),
                )
            };
            match result {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && attempt == 0 => {
                    drop(index);
                    continue;
                }
                Err(error) => return Err(error),
                Ok((updated, retired_turn_id, retired_presentations)) => {
                    let mut retired_active = None;
                    if updated {
                        if let Some(old_turn) = retired_turn_id.as_deref() {
                            let RuntimeWorkIndex {
                                tasks,
                                presentation_indexes,
                                ..
                            } = &mut *index;
                            if let Some(task) = tasks.get_mut(task_id) {
                                let positions = presentation_indexes
                                    .get_mut(task_id)
                                    .expect("Loaded task has a presentation index");
                                retired_active = Some(positions.clear_active());
                                for ordinal in retired_presentations {
                                    let row = task.runtime_handle["userMessagePresentations"]
                                        .get_mut(ordinal)
                                        .ok_or_else(|| {
                                            io::Error::other("Missing retired prompt presentation")
                                        })?;
                                    row["ensureVisible"] = Value::Bool(false);
                                    positions.update_preview(ordinal, row, true);
                                }
                                if let Some(messages) = task
                                    .runtime_handle
                                    .get_mut("messages")
                                    .and_then(Value::as_array_mut)
                                {
                                    messages.retain(|msg| {
                                        msg.get("turnId").and_then(Value::as_str) != Some(old_turn)
                                            && msg.get("subtaskId").and_then(Value::as_str)
                                                != Some(old_turn)
                                    });
                                }
                            }
                        }
                    }
                    drop(index);
                    drop(_writer);
                    drop(retired_active);
                    return Ok(updated);
                }
            }
        }
        Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "Runtime work data changed on another writer",
        ))
    }

    pub(super) fn bind_handoff_segment_native_session_fenced(
        &self,
        task_id: &str,
        segment_id: &str,
        native_session_id: &str,
        expected_launch_token: &str,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .bind_handoff_segment_native_session_fenced(
                task_id,
                segment_id,
                native_session_id,
                Some(expected_launch_token),
            )
    }

    #[cfg(test)]
    pub(super) fn finish_handoff_segment_first_turn(
        &self,
        task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .finish_handoff_segment_first_turn(task_id, segment_id, state, native_session_id)
    }

    pub(super) fn finish_handoff_segment_first_turn_fenced(
        &self,
        task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
        expected_launch_token: &str,
    ) -> io::Result<bool> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .finish_handoff_segment_first_turn_fenced(
                task_id,
                segment_id,
                state,
                native_session_id,
                Some(expected_launch_token),
            )
    }

    pub(super) fn handoff_directory(&self) -> io::Result<std::path::PathBuf> {
        let path = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Missing handoff database"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_writer_path()?;
        path.parent()
            .map(std::path::Path::to_path_buf)
            .ok_or_else(|| io::Error::other("Missing handoff directory"))
    }

    pub(super) fn stale_unfinished_handoff_segments(
        &self,
        current_boot_id: &str,
        active_task_ids: &HashSet<String>,
        limit: usize,
        cursor: Option<(String, String, i64)>,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .stale_unfinished_handoff_segments(current_boot_id, active_task_ids, limit, cursor)
    }

    pub(super) fn recover_handoff_attempt(
        &self,
        segment: &HandoffSegmentRecord,
    ) -> io::Result<bool> {
        let token = segment
            .launch_token
            .as_deref()
            .ok_or_else(|| io::Error::other("Missing launch token"))?;
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(false);
        };
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .mark_single_handoff_segment_recovery_required(
                &segment.task_id,
                &segment.segment_id,
                token,
            )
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
        let _writer = self.sqlite_writer()?;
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
        let _writer = self.sqlite_writer()?;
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
        let _writer = self.sqlite_writer()?;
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

    /// Bind a native turn to one saved prompt alongside the task metadata.
    /// The updater may be staged again after a peer write. The event snapshot
    /// only needs the opening prompt, never the rest of the transcript.
    pub(super) fn update_native_prompt<T>(
        &self,
        task_id: &str,
        client_id: Option<&str>,
        mut update: impl FnMut(&mut RuntimeTaskLink),
        snapshot: impl Fn(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        if let Some(client_id) =
            client_id.filter(|id| self.sqlite.is_some() && !id.is_empty() && id.trim() == *id)
        {
            let mut result = None;
            let write = self.write_task_rows_incrementally_result(
                task_id,
                PendingTurnWrite {
                    handoff: None,
                    turn_id: "",
                    guard: &|_| true,
                    message: None,
                    revision: None,
                    presentation: None,
                    native_prompt: Some(NativePrompt {
                        client_id,
                        snapshot: &mut |task| result = Some(snapshot(task)),
                    }),
                    terminal_status: None,
                },
                |task| {
                    update(task);
                    (false, None)
                },
                || (),
            );
            match write {
                Ok(Some(())) => return result,
                Err(error) => {
                    log_incremental_task_write_error(error);
                    return None;
                }
                // Unindexed legacy prompts and identity-only sends need the full handle.
                Ok(None) => {}
            }
        }
        self.update_task_with_persistence(task_id, update, true, snapshot)
    }

    /// A thread-binding update can append to the closed-session history.
    pub(super) fn update_task_thread(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed(local_task_id, |task, _| updater(task), true, true, |_| ())
    }

    /// Platform Codex history belongs to the provider. Keep its local echo
    /// available for pane refreshes without creating a durable Shell row.
    pub(super) fn append_codex_platform_input(&self, task_id: &str, message: Value) -> Option<()> {
        self.refresh_index_from_disk_if_changed();
        if self.persistence_unavailable {
            return None;
        }
        let mut index = self.index.lock().expect("runtime work index poisoned");
        let task = index.tasks.get_mut(task_id)?;
        if task.runtime != "codex" {
            return None;
        }
        super::runtime_handle_messages::append_runtime_handle_message(
            &mut task.runtime_handle,
            message,
        );
        Some(())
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
                handoff: None,
                turn_id,
                guard: &|_| true,
                message,
                revision: None,
                presentation,
                native_prompt: None,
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
            None,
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
        handoff: Option<ClaudeHandoffCommit<'_>>,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        mut update_metadata: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff,
                turn_id,
                guard: &guard,
                message: Some(message),
                revision: None,
                presentation: None,
                native_prompt: None,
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
                handoff: None,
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
                native_prompt: None,
                terminal_status: Some(PortableTurnStatus::Completed),
            },
            |task| {
                task.runtime_handle["executorSession"] = replacement_session.clone();
                task.runtime_handle["lastTurnId"] = Value::String(replacement_turn_id.to_owned());
                // Never claim an old writer's backlog was retired by a later edit.
                if task.runtime_handle["lastShellRevisionTurnId"]
                    == task.runtime_handle["lastRetiredShellRevisionTurnId"]
                {
                    task.runtime_handle["lastRetiredShellRevisionTurnId"] =
                        Value::String(replacement_turn_id.to_owned());
                }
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

    /// Apply a metadata-only compare-and-set on every generation, without copying history.
    pub(super) fn update_task_metadata_when(
        &self,
        task_id: &str,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        mut update: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: None,
                turn_id: "",
                guard: &guard,
                message: None,
                revision: None,
                presentation: None,
                native_prompt: None,
                terminal_status: None,
            },
            |task| {
                update(task);
                (false, None)
            },
            || (),
        )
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
                handoff: None,
                turn_id: "",
                guard: &|_| true,
                message: None,
                revision: None,
                presentation: None,
                native_prompt: None,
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
            if turn_write.handoff.is_some() {
                return Err(io::Error::other("Handoff requires SQLite"));
            }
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
            handoff,
            turn_id,
            guard,
            message,
            revision,
            presentation,
            native_prompt,
            terminal_status,
        } = turn_write;
        let _writer = self.sqlite_writer()?;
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
        let selected = if let Some(prompt) = native_prompt.as_ref() {
            let state = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
            let ordinal = state.database.prompt_ordinal(task_id, prompt.client_id)?;
            if state.database.generation()? != state.generation {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Native prompt changed on another writer",
                ));
            }
            let Some(ordinal) = ordinal else {
                return Ok(None);
            };
            let row = &task.runtime_handle["userMessagePresentations"][ordinal];
            if row["clientUserMessageId"] != prompt.client_id {
                return Err(io::Error::other(
                    "Native prompt index does not match the selected input",
                ));
            }
            Some(ordinal)
        } else {
            None
        };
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
        let selected_prompt =
            selected.and_then(|index| presentations.as_ref().map(|rows| &rows[index]));
        if let Some(row) = selected_prompt {
            next.runtime_handle["userMessagePresentations"] = Value::Array(vec![row.clone()]);
        }
        let (clear_messages, role_receipt) = update(&mut next);
        let binding = native_prompt
            .as_ref()
            .zip(selected_prompt)
            .map(|(prompt, row)| {
                prompt
                    .take_binding(&mut next, row)
                    .map(|bound| *presentation = bound)
            })
            .transpose();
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
        let mut retired_prompts = Vec::new();
        let written = if let Err(error) = binding {
            Err(error)
        } else if changed || role_receipt.is_some() {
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
                            handoff: *handoff,
                            turn,
                            revision: revision.as_ref().map(|revision| sqlite::TurnRevision {
                                retired: Some(&mut retired_prompts),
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
                if let (Some(prompt), Some(original)) = (native_prompt, selected_prompt) {
                    let row = presentation.as_ref().unwrap_or(original);
                    next.runtime_handle["userMessagePresentations"] =
                        Value::Array(vec![row.clone()]);
                    (prompt.snapshot)(&next);
                }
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
                for ordinal in retired_prompts {
                    index
                        .presentation_indexes
                        .get_mut(task_id)
                        .expect("Loaded task has a presentation index")
                        .retire_revision(&mut next.runtime_handle, ordinal);
                }
                if let (Some(presentation), Some(ordinal)) =
                    (presentation.take(), presentation_index)
                {
                    index
                        .presentation_indexes
                        .get_mut(task_id)
                        .expect("Loaded task has a presentation index")
                        .record(&mut next.runtime_handle, ordinal, presentation);
                }
                let retired_active = if clear_messages || revision.is_some() {
                    Some(
                        index
                            .presentation_indexes
                            .get_mut(task_id)
                            .expect("Loaded task has a presentation index")
                            .clear_active(),
                    )
                } else {
                    None
                };
                if let Some(messages) = messages.filter(|_| !clear_messages) {
                    next.runtime_handle["messages"] = messages;
                }
                if let Some(revision) = revision.take() {
                    if next.handoff_count > 0 {
                        if let Some(messages) = next.runtime_handle["messages"].as_array_mut() {
                            while messages
                                .last()
                                .is_some_and(|m| m["turnId"] == revision.source_turn_id)
                            {
                                messages.pop();
                            }
                        }
                    }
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
                index.replace_task_with_history(next, ClosedHistoryChange::Detect, None, true);
                self.enqueue_stand_in(observation);
                if let Some(committed) = committed.take() {
                    committed();
                }
                drop(index);
                drop(_writer);
                drop(retired_active);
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
            let changes = self.write_task_rows(Some(link), Some(&updated))?;
            let same_segment = link.active_segment_id == updated.active_segment_id;
            let mut retired = None;
            if same_segment {
                let RuntimeWorkIndex {
                    tasks,
                    presentation_indexes,
                    ..
                } = &mut *index;
                let positions = presentation_indexes
                    .get_mut(local_task_id)
                    .expect("Loaded task has a presentation index");
                let before = &tasks
                    .get(local_task_id)
                    .expect("Loaded task")
                    .runtime_handle;
                for ordinal in changes {
                    positions.replace(ordinal, before, &updated.runtime_handle);
                }
                retired = Some(positions.clear_active());
            }
            index.replace_task_with_history(updated.clone(), change, native_child, same_segment);
            drop(index);
            drop(_write_guard);
            drop(retired);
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
        index.replace_task_with_history(updated.clone(), change, native_child, false);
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
        let _writer = self.sqlite_writer().ok()?;
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        if local_task_id != new_local_task_id && index.tasks.contains_key(new_local_task_id) {
            return None;
        }
        let previous = index.tasks.get(local_task_id)?;
        let mut task = previous.clone();
        if !matches(previous) {
            return None;
        }
        let before = MetadataSnapshot::capture(&task);
        updater(&mut task);
        task.local_task_id = new_local_task_id.to_owned();
        before.advance(&mut task);
        self.write_task_rows(Some(previous), Some(&task)).ok()?;
        if local_task_id != new_local_task_id {
            index.remove_task(local_task_id)?;
            if self.sqlite.is_none() {
                index
                    .workspace_last_unlinked
                    .insert(task_unlink_key(local_task_id), current_time_ms());
            }
        }
        let updated = task.clone();
        index.insert_task(task);
        drop(index);
        self.persist_current_index();
        Some(updated)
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
        self.refresh_index_from_disk_if_changed();
        if self.persistence_unavailable {
            return;
        }
        let Ok(mut index) = self.index.lock() else {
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
        let _writer = if persist {
            self.sqlite_writer().ok()?
        } else {
            None
        };
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        let index_presentations = index.legacy_presentation_ids.is_some();
        let RuntimeWorkIndex {
            tasks,
            presentation_indexes,
            background_commands,
            pending_side_inputs,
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
        let previous_work = assistant_work::position(task);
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
        // Generic edits can replace an existing message without changing the length.
        if let Some(positions) = presentation_indexes.get_mut(local_task_id) {
            positions.clear_active();
        }
        issue_wakeups::index_receipts(&mut task.runtime_handle);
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
        if metadata_changed {
            if let Some(previous) = previous.filter(|_| persist) {
                let changed = match self.write_task_rows(Some(&previous), Some(task)) {
                    Ok(positions) => positions,
                    Err(error) => {
                        *task = previous;
                        background_commands.forget(local_task_id);
                        background_commands.sync(task);
                        eprintln!("[runtime-work-store] task update failed: {error}");
                        return None;
                    }
                };
                if !changed.is_empty() {
                    let positions = presentation_indexes
                        .get_mut(local_task_id)
                        .expect("Loaded task has a presentation index");
                    for ordinal in changed {
                        positions.replace(ordinal, &previous.runtime_handle, &task.runtime_handle);
                    }
                }
            } else {
                presentation_indexes
                    .insert(local_task_id.to_owned(), PresentationIndex::build(task));
            }
        }
        let observation = lifecycle_changed
            .then(|| super::stand_in_telemetry::snapshot(task))
            .flatten();
        self.enqueue_stand_in(observation);
        let updated = snapshot(task);
        let workspace = task_workspace(task);
        let history_position = history_tasks::position(task);
        let work = assistant_work::position(task);
        let assistant = active_assistant(task);
        let role_child = RoleChildKey::position(task);
        let assignment = AssignmentTaskKey::from_task(task);
        let native_ids = native_task_ids(task);
        let supervised = super::handler::supervisor_deadline(task);
        let pending_publication = issue_publications::ready(task);
        let pending_result = pending_stand_in_result_at(task);
        let pending_round = collaboration_rounds::ready(task);
        let handoff = personal_pipeline_handoffs::updated_at(task);
        let pending_assignment = assignment_tasks::pending_scope(task);
        background_commands.sync(task);
        sync_side_inputs(pending_side_inputs, task);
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
        index
            .assistant_work
            .update(local_task_id, previous_work, work);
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
        if metadata_changed || previous_assignment != assignment {
            index.update_assignment_task(local_task_id, previous_assignment, assignment);
        }
        let should_persist = persist && metadata_changed;
        drop(index);
        drop(_writer);
        if should_persist {
            self.persist_current_index();
        }
        self.flush_stand_in();
        Some(updated)
    }

    pub fn delete_task(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        self.delete_task_when(local_task_id, |_| true)
    }

    pub(super) fn finish_archived_task_deletion(
        &self,
        original: &RuntimeTaskLink,
    ) -> Option<RuntimeTaskLink> {
        self.delete_task_when(&original.local_task_id, |current| {
            current.thread_id == original.thread_id
                && current.snapshot_revision == original.snapshot_revision
        })
    }

    fn delete_task_when(
        &self,
        local_task_id: &str,
        should_delete: impl FnOnce(&RuntimeTaskLink) -> bool,
    ) -> Option<RuntimeTaskLink> {
        let _writer = self.sqlite_writer().ok()?;
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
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
        if self.persistence_unavailable || self.refresh_database_index().is_some() {
            return;
        }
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

    fn refresh_database_index(&self) -> Option<bool> {
        let mut retired = RetiredTranscripts::default();
        let sqlite = self.sqlite.as_ref()?;
        let (Ok(mut index), Ok(mut state)) = (self.index.lock(), sqlite.lock()) else {
            return Some(false);
        };
        match refresh_sqlite_index(&mut index, &mut state, &mut retired) {
            Ok(()) => Some(true),
            Err(error) => {
                eprintln!("[runtime-work-store] SQLite runtime work reload failed: {error}");
                Some(false)
            }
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

fn refresh_sqlite_index(
    index: &mut RuntimeWorkIndex,
    state: &mut MigratedDatabase,
    retired: &mut RetiredTranscripts,
) -> io::Result<()> {
    if state.database.generation()? != state.generation {
        if let Some(changes) = state.database.read_changes(state.generation, index)? {
            state.generation = changes.generation;
            index.apply_sqlite_changes(changes, retired);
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
            // Hold exclusive legacy-storage lock across writer probes, snapshot import,
            // verification, and SQLite commit so no concurrent Executor can enter legacy mode.
            let _legacy_lock = acquire_legacy_storage_exclusive_lock(&legacy)?;
            assert_no_live_home_writers(workbench_home)?;
            fs::create_dir_all(workbench_home.join("data"))?;
            sqlite::TaskDatabase::migrate_stopped(&database, &legacy)?;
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

const LEGACY_STORAGE_LOCK_WAIT: Duration = Duration::from_secs(5);
const LEGACY_STORAGE_LOCK_POLL: Duration = Duration::from_millis(25);

fn legacy_storage_lock_path(index_path: &Path) -> PathBuf {
    index_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(".legacy-storage.lock")
}

fn open_legacy_storage_lock_file(index_path: &Path) -> io::Result<fs::File> {
    let lock_path = legacy_storage_lock_path(index_path);
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(&lock_path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other(
            "Runtime work legacy storage lock must be a regular file",
        ));
    }
    Ok(file)
}

fn acquire_legacy_storage_exclusive_lock(index_path: &Path) -> io::Result<fs::File> {
    let file = open_legacy_storage_lock_file(index_path)?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|_| {
        io::Error::new(
            io::ErrorKind::WouldBlock,
            "Runtime work migration blocked by an active writer",
        )
    })?;
    Ok(file)
}

fn acquire_legacy_storage_shared_lock(index_path: &Path, wait: Duration) -> io::Result<fs::File> {
    let file = open_legacy_storage_lock_file(index_path)?;
    let deadline = Instant::now() + wait;
    loop {
        if fs2::FileExt::try_lock_shared(&file).is_ok() {
            return Ok(file);
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Runtime work legacy storage is locked by an active migration",
            ));
        }
        std::thread::sleep(LEGACY_STORAGE_LOCK_POLL.min(deadline - now));
    }
}

fn assert_no_live_home_writers(workbench_home: &Path) -> io::Result<()> {
    probe_existing_lock_uncontended(&workbench_home.join("app-ipc.sock.lock"))?;
    probe_codex_home_writers(&workbench_home.join("codex"))?;
    let agents_root = workbench_home.join("agents");
    match fs::symlink_metadata(&agents_root) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            for entry in fs::read_dir(&agents_root)? {
                let entry = entry?;
                let path = entry.path();
                if entry.file_type()?.is_dir() {
                    probe_codex_home_writers(&path)?;
                }
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    #[cfg(windows)]
    {
        for relative in [
            "runtime-work/index.json",
            "data/tasks.sqlite",
            "data/tasks.sqlite-wal",
            "data/tasks.sqlite-shm",
        ] {
            probe_windows_file_unopened(&workbench_home.join(relative))?;
        }
        probe_windows_live_executors(workbench_home)?;
    }
    Ok(())
}

fn probe_codex_home_writers(codex_home: &Path) -> io::Result<()> {
    probe_existing_lock_uncontended(&codex_home.join(".execution.lock"))?;
    let locks_dir = codex_home.join("thread-writer-locks");
    match fs::symlink_metadata(&locks_dir) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            for entry in fs::read_dir(&locks_dir)? {
                let entry = entry?;
                let path = entry.path();
                if path.extension().and_then(|ext| ext.to_str()) == Some("lock") {
                    probe_existing_lock_uncontended(&path)?;
                }
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    Ok(())
}

fn probe_existing_lock_uncontended(path: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::other(
            "Runtime work migration lock probe requires a regular file",
        ));
    }
    let file = match fs::OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    fs2::FileExt::try_lock_exclusive(&file).map_err(|_| {
        io::Error::new(
            io::ErrorKind::WouldBlock,
            "Runtime work storage migration is blocked by an active writer",
        )
    })?;
    let _ = fs2::FileExt::unlock(&file);
    Ok(())
}

#[cfg(windows)]
fn probe_windows_file_unopened(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;

    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Ok(());
    }
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(path)
        .map(|_| ())
        .map_err(|error| {
            if matches!(error.raw_os_error(), Some(32 | 33)) {
                io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Runtime work storage migration is blocked by an active writer",
                )
            } else {
                error
            }
        })
}

#[cfg(windows)]
fn probe_windows_live_executors(workbench_home: &Path) -> io::Result<()> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::ProcessStatus::EnumProcesses;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    struct OwnedHandle(HANDLE);
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    let target_home = normalize_windows_home_path(workbench_home);
    let current_pid = std::process::id();
    let mut pids = vec![0u32; 2048];
    let mut bytes_needed = 0u32;
    loop {
        let cb = (pids.len() * std::mem::size_of::<u32>()) as u32;
        let ok = unsafe { EnumProcesses(pids.as_mut_ptr(), cb, &mut bytes_needed) };
        if ok == 0 {
            return Ok(());
        }
        if (bytes_needed as usize) < pids.len() * std::mem::size_of::<u32>() || pids.len() >= 65536
        {
            pids.truncate((bytes_needed as usize) / std::mem::size_of::<u32>());
            break;
        }
        pids.resize(pids.len() * 2, 0);
    }

    for pid in pids {
        if pid == 0 || pid == current_pid {
            continue;
        }
        let raw =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if raw.is_null() {
            continue;
        }
        let handle = OwnedHandle(raw);
        let mut name_buf = vec![0u16; 1024];
        let mut name_len = name_buf.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle.0, 0, name_buf.as_mut_ptr(), &mut name_len) }
            == 0
        {
            continue;
        }
        let image = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let basename = image.rsplit(['\\', '/']).next().unwrap_or("");
        if !basename.eq_ignore_ascii_case("wegent-executor.exe") {
            continue;
        }
        if windows_executor_targets_home(handle.0, &target_home) {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Runtime work storage migration is blocked by an active legacy executor",
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn windows_executor_targets_home(
    handle: windows_sys::Win32::Foundation::HANDLE,
    target_home: &str,
) -> bool {
    use core::ffi::c_void;
    use windows_sys::Win32::Foundation::NTSTATUS;
    use windows_sys::Win32::System::Threading::RTL_USER_PROCESS_PARAMETERS;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ProcessBasicInformation {
        exit_status: NTSTATUS,
        peb_base_address: *mut c_void,
        affinity_mask: usize,
        base_priority: i32,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct PebPrefix {
        reserved1: [u8; 2],
        being_debugged: u8,
        reserved2: [u8; 1],
        reserved3: [*mut c_void; 2],
        ldr: *mut c_void,
        process_parameters: *mut RTL_USER_PROCESS_PARAMETERS,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process_handle: windows_sys::Win32::Foundation::HANDLE,
            process_information_class: u32,
            process_information: *mut c_void,
            process_information_length: u32,
            return_length: *mut u32,
        ) -> NTSTATUS;
    }

    let mut pbi: ProcessBasicInformation = unsafe { std::mem::zeroed() };
    let mut ret_len = 0u32;
    let status = unsafe {
        NtQueryInformationProcess(
            handle,
            0,
            (&mut pbi as *mut ProcessBasicInformation).cast::<c_void>(),
            std::mem::size_of::<ProcessBasicInformation>() as u32,
            &mut ret_len,
        )
    };
    if status < 0 || pbi.peb_base_address.is_null() {
        return false;
    }
    let Some(peb) = read_windows_remote_value::<PebPrefix>(handle, pbi.peb_base_address) else {
        return false;
    };
    if peb.process_parameters.is_null() {
        return false;
    }
    let Some(params) = read_windows_remote_value::<RTL_USER_PROCESS_PARAMETERS>(
        handle,
        peb.process_parameters.cast::<c_void>(),
    ) else {
        return false;
    };
    if let Some(command_line) = read_windows_remote_utf16(
        handle,
        params.CommandLine.Buffer.cast::<c_void>(),
        (params.CommandLine.Length as usize) / 2,
    ) {
        if is_executor_helper_command_line(&command_line) {
            return false;
        }
    }
    let env_ptr_addr =
        (peb.process_parameters as usize) + std::mem::size_of::<RTL_USER_PROCESS_PARAMETERS>();
    let Some(env_ptr) =
        read_windows_remote_value::<*const u16>(handle, env_ptr_addr as *const c_void)
    else {
        return false;
    };
    if env_ptr.is_null() {
        return false;
    }
    let Some(env_block) = read_windows_remote_env_block(handle, env_ptr) else {
        return false;
    };
    let mut configured_home: Option<String> = None;
    let mut user_profile: Option<String> = None;
    for entry in env_block.split(|&unit| unit == 0) {
        if entry.is_empty() {
            break;
        }
        let pair = String::from_utf16_lossy(entry);
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if key.eq_ignore_ascii_case("WEGENT_EXECUTOR_HOME") {
            configured_home = Some(trimmed.to_owned());
        } else if key.eq_ignore_ascii_case("USERPROFILE") {
            user_profile = Some(trimmed.to_owned());
        }
    }
    let candidate = configured_home.map(PathBuf::from).or_else(|| {
        user_profile
            .or_else(|| std::env::var("USERPROFILE").ok())
            .map(|profile| PathBuf::from(profile).join(".wegent-executor"))
    });
    candidate.is_some_and(|path| normalize_windows_home_path(&path) == target_home)
}

#[cfg(windows)]
fn read_windows_remote_value<T: Copy>(
    handle: windows_sys::Win32::Foundation::HANDLE,
    address: *const core::ffi::c_void,
) -> Option<T> {
    #[link(name = "kernel32")]
    extern "system" {
        fn ReadProcessMemory(
            hprocess: windows_sys::Win32::Foundation::HANDLE,
            lpbaseaddress: *const core::ffi::c_void,
            lpbuffer: *mut core::ffi::c_void,
            nsize: usize,
            lpnumberofbytesread: *mut usize,
        ) -> windows_sys::core::BOOL;
    }

    let mut value = std::mem::MaybeUninit::<T>::uninit();
    let mut bytes_read = 0usize;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            address,
            value.as_mut_ptr().cast::<core::ffi::c_void>(),
            std::mem::size_of::<T>(),
            &mut bytes_read,
        )
    };
    if ok == 0 || bytes_read != std::mem::size_of::<T>() {
        return None;
    }
    Some(unsafe { value.assume_init() })
}

#[cfg(windows)]
fn read_windows_remote_utf16(
    handle: windows_sys::Win32::Foundation::HANDLE,
    address: *const core::ffi::c_void,
    unit_count: usize,
) -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn ReadProcessMemory(
            hprocess: windows_sys::Win32::Foundation::HANDLE,
            lpbaseaddress: *const core::ffi::c_void,
            lpbuffer: *mut core::ffi::c_void,
            nsize: usize,
            lpnumberofbytesread: *mut usize,
        ) -> windows_sys::core::BOOL;
    }

    if address.is_null() || unit_count == 0 {
        return None;
    }
    let capped = unit_count.min(32 * 1024);
    let mut buffer = vec![0u16; capped];
    let mut bytes_read = 0usize;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            address,
            buffer.as_mut_ptr().cast::<core::ffi::c_void>(),
            capped * std::mem::size_of::<u16>(),
            &mut bytes_read,
        )
    };
    if ok == 0 || bytes_read < 2 {
        return None;
    }
    buffer.truncate(bytes_read / 2);
    Some(String::from_utf16_lossy(&buffer))
}

#[cfg(windows)]
fn read_windows_remote_env_block(
    handle: windows_sys::Win32::Foundation::HANDLE,
    env_ptr: *const u16,
) -> Option<Vec<u16>> {
    #[link(name = "kernel32")]
    extern "system" {
        fn ReadProcessMemory(
            hprocess: windows_sys::Win32::Foundation::HANDLE,
            lpbaseaddress: *const core::ffi::c_void,
            lpbuffer: *mut core::ffi::c_void,
            nsize: usize,
            lpnumberofbytesread: *mut usize,
        ) -> windows_sys::core::BOOL;
    }

    const PAGE_BYTES: usize = 4096;
    const MAX_PAGES: usize = 128;
    let mut all = Vec::new();
    let mut addr = env_ptr as usize;
    for _ in 0..MAX_PAGES {
        let to_page_end = PAGE_BYTES - (addr & (PAGE_BYTES - 1));
        let read_bytes = to_page_end & !1usize;
        if read_bytes < 2 {
            break;
        }
        let mut chunk = vec![0u16; read_bytes / 2];
        let mut bytes_read = 0usize;
        let ok = unsafe {
            ReadProcessMemory(
                handle,
                addr as *const core::ffi::c_void,
                chunk.as_mut_ptr().cast::<core::ffi::c_void>(),
                read_bytes,
                &mut bytes_read,
            )
        };
        let units_read = bytes_read / 2;
        if units_read > 0 {
            all.extend_from_slice(&chunk[..units_read]);
            if all.windows(2).any(|pair| pair == [0, 0]) {
                return Some(all);
            }
        }
        if ok == 0 || bytes_read < read_bytes {
            break;
        }
        addr += bytes_read;
    }
    if all.is_empty() {
        None
    } else {
        Some(all)
    }
}

#[cfg(windows)]
fn is_executor_helper_command_line(command_line: &str) -> bool {
    [
        "--workbench-lock",
        "--workbench-schema",
        "--runtime-work-storage",
        "--codex-home-migration",
    ]
    .iter()
    .any(|flag| command_line.contains(flag))
}

#[cfg(windows)]
fn normalize_windows_home_path(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('/', "\\");
    let stripped = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    stripped.trim_end_matches('\\').to_ascii_lowercase()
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

mod portable_sync_feed;
mod sqlite;
pub(super) use portable_sync_feed::Cursor as PortableFeedCursor;
