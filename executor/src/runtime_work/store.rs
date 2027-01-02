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
use wegent_protocol::JsonFields;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use super::handler::assignment_runtime_states::{receipt_pending, receipt_scope};
use super::issue_wakeups;
use super::local_execution::PersistedLocalExecution;
use super::response::{RuntimeTaskLink, RuntimeWorkspaceLink};
use super::util::normalize_workspace_path;

pub(super) use sqlite::handoff_segments::PreparedHistory;
pub(crate) use sqlite::handoff_segments::{
    HandoffCommitOutcome, HandoffCommitRequest, HandoffExecutionState, HandoffInitialSegmentSeed,
    HandoffSegmentRecord, HandoffTaskMetadataPatch, UnfinishedHandoff,
};

mod attachment_index;
mod ci_waits;
mod indexed_tasks;
pub(super) mod segment_retention;
use indexed_tasks::IndexedTasks;
mod assistant_work;
mod history_tasks;
use history_tasks::HistoryTasks;
mod background_commands;
use background_commands::BackgroundCommands;
pub(super) use background_commands::CompletedMessages;
pub(super) mod transcript_cache;
use transcript_cache::TranscriptCacheIndex;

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
pub(super) const PENDING_TERMINAL_CLEANUP: &str = "pendingTerminalCleanupThreadId";
pub(super) const CONFIRMED_MANAGER_STOP: &str = "confirmedManagerStopExecutionId";
const PERSISTED_RUNTIME_HANDLE_KEYS: &[&str] = &[
    PENDING_TERMINAL_CLEANUP,
    "standInIdentityHistorical",
    "answeredAsyncQuestions",
    "pendingAsyncQuestions",
    "mcpAppContexts",
    "cloudProjectId",
    "cloud_project_id",
    collaboration_rounds::KEY,
    "collaborationManagerContext",
    "collaborationDispatchTaskId",
    "collaborationDispatchStopped",
    CONFIRMED_MANAGER_STOP,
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
    "managerContinuation",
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
    issue_publications::PENDING_REPLIES,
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
    "delegatedCiRepositories",
    "delegatedCiWait",
    "delegatedCiWaitSeq",
    "delegatedCiClosedCommand",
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
    validate_visible_message(&message)?;
    Ok(message)
}

fn validate_visible_message(message: &Value) -> io::Result<()> {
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
    Ok(())
}

#[derive(Default)]
struct AttachmentDelta {
    clear_messages: bool,
    presentation: Option<(usize, Value)>,
    message: Option<(usize, Value)>,
}

enum TaskMutation<'a> {
    MayBindThread,
    Metadata,
    PresentationsOnly,
    Incremental(&'a std::cell::RefCell<AttachmentDelta>),
    WithTranscript,
    PreserveAttachments,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum TranscriptAccess {
    Detached,
    ClearMessagesOnly,
    PresentationsOnly,
    Full,
}

fn detach_transcript_fields(handle: &mut Value) -> (Option<Value>, Option<Value>) {
    let Some(object) = handle.as_object_mut() else {
        return (None, None);
    };
    (
        object.remove("messages"),
        object.remove("userMessagePresentations"),
    )
}

fn attach_transcript_field(handle: &mut Value, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        if !handle.is_object() {
            *handle = Value::Object(serde_json::Map::new());
        }
        if let Some(object) = handle.as_object_mut() {
            object.insert(key.to_owned(), value);
        }
    }
}

#[derive(Clone)]
pub(crate) struct RuntimeWorkStore {
    index_path: PathBuf,
    issue_publication_cursor: Arc<Mutex<Option<String>>>,
    stand_in_result_cursor: Arc<Mutex<Option<stand_in_results::ResultKey>>>,
    navigation_cache: Arc<Mutex<frozen_navigation::Cache>>,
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

mod frozen_navigation;
use frozen_navigation::FrozenRows;

// Only sealed rows may be skipped. A peer commit must be attributable
// to the change journal before we reuse the prefix across connections.
#[derive(Clone, Copy, PartialEq)]
struct FrozenPrefix {
    data_version: i64,
    generation: u64,
    last_ordinal: i64,
    length: usize,
}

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
    collaboration_round_members: HashMap<String, BTreeSet<String>>,
    #[serde(skip)]
    personal_pipeline_handoffs: BTreeSet<(Reverse<i64>, String)>,
    #[serde(skip)]
    background_commands: BackgroundCommands,
    #[serde(skip)]
    transcript_cache: TranscriptCacheIndex,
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
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    manager_replies: sqlite::ManagerReplies,
    #[serde(default, deserialize_with = "deserialize_deleted_archived_task_ids")]
    deleted_archived_task_ids: HashMap<String, i64>,
}

impl RuntimeTaskLink {
    // Archive transactions use a projection without messages and presentations.
    // A Stand-in rotation is the only revision change included in this patch.
    fn archive_marker_changed(&self, previous: &Self) -> bool {
        self.pending_archive_deletion_at != previous.pending_archive_deletion_at
            && (self.snapshot_revision == previous.snapshot_revision
                || (self.pending_archive_deletion_at.is_some()
                    && self.status == "archived"
                    && previous.status == "archived"
                    && self.runtime_handle["standInIdentityHistorical"] == true
                    && previous.runtime_handle["standInIdentityHistorical"] != true))
    }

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
    // Pre-marker executors kept interrupted deletions only in the bounded
    // history. Reserve their existing entries until the worker handles them.
    fn legacy_archive_markers(&self, additional: usize) -> HashSet<String> {
        let mut pending = HashSet::new();
        if self.deleted_archived_task_ids.len() + additional <= DELETED_ARCHIVED_TASK_ID_MAX_COUNT {
            return pending;
        }
        for id in self.deleted_archived_task_ids.keys() {
            if self
                .archived_marker_owner(id)
                .is_some_and(|task| task.pending_archive_deletion_at.is_none())
            {
                pending.insert(id.clone());
            }
        }
        pending
    }

    fn archived_marker_owner(&self, id: &str) -> Option<&RuntimeTaskLink> {
        self.tasks
            .get(id)
            .or_else(|| {
                self.task_by_native_id(id)
                    .filter(|task| task.thread_id.as_deref() == Some(id))
            })
            .filter(|task| task.status == "archived")
    }

    fn has_current_tombstone(&self, id: &str, now_ms: i64) -> bool {
        // Only completed deletion receipts expire. A pending archive must
        // survive downtime until cleanup commits or explicitly rolls back.
        self.deleted_archived_task_ids
            .get(id)
            .is_some_and(|at| archived_task_tombstone_is_current(id, *at, now_ms))
            || self
                .archived_marker_owner(id)
                .is_some_and(|task| task.pending_archive_deletion_at.is_some())
    }

    fn archived_source_is_current(&self, link: &RuntimeTaskLink) -> bool {
        let now = current_time_ms();
        if self.has_current_tombstone(&link.local_task_id, now)
            || link
                .thread_id
                .as_deref()
                .is_some_and(|id| self.has_current_tombstone(id, now))
        {
            return false;
        }
        match self.tasks.get(&link.local_task_id) {
            Some(current) => {
                current.status == "archived"
                    && current.thread_id == link.thread_id
                    && current.snapshot_revision == link.snapshot_revision
            }
            // An archived Codex thread may only exist in the native catalog.
            None => link.snapshot_revision.is_none(),
        }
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
        self.transcript_cache.forget(&task.local_task_id);
        self.pending_side_inputs.remove(&task.local_task_id);
        self.replace_task(task);
    }

    fn replace_task(&mut self, task: RuntimeTaskLink) {
        self.replace_task_with_history(
            task,
            ClosedHistoryChange::Detect,
            None,
            false,
            None,
            None,
            None,
        );
    }

    // SQLite already identified the changed presentation rows. Archive and
    // restore keep the same segment and can usually reuse the whole index.
    fn replace_written_task(
        &mut self,
        task: RuntimeTaskLink,
        changes: Vec<usize>,
        history: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
        attachments: Option<attachment_index::AttachmentIndex>,
    ) -> Option<Arc<Vec<Value>>> {
        let previous = self
            .tasks
            .get(&task.local_task_id)
            .filter(|old| old.active_segment_id == task.active_segment_id);
        let retired = previous.map(|old| {
            let positions = self
                .presentation_indexes
                .get_mut(&task.local_task_id)
                .expect("Loaded task has a presentation index");
            for ordinal in changes {
                positions.replace(ordinal, &old.runtime_handle, &task.runtime_handle);
            }
            positions.clear_active()
        });
        self.replace_task_with_history(
            task,
            history,
            native_child,
            retired.is_some(),
            attachments,
            None,
            None,
        );
        retired
    }

    #[allow(clippy::too_many_arguments)]
    fn replace_task_with_history(
        &mut self,
        mut task: RuntimeTaskLink,
        change: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
        indexed: bool,
        attachments: Option<attachment_index::AttachmentIndex>,
        detached_collaboration_round: Option<Option<String>>,
        retired: Option<&mut RetiredTranscripts>,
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
        let next_collaboration_round = collaboration_rounds::active_round_id(&task);
        let pending = assignment_tasks::pending_scope(&task);
        self.background_commands.sync(&task);
        let now = Instant::now();
        let pinned_by_consumer = self.track_pending_collaboration_round_consumer(&task);
        self.transcript_cache.sync_completed_preserving_recency(
            &task,
            &self.background_commands,
            pinned_by_consumer,
            now,
        );
        self.transcript_cache
            .sync_snapshot_preserving_recency(&task, pinned_by_consumer, now);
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
            let previous = if let Some(attachments) = attachments {
                self.tasks
                    .replace_preserving_child_results_with_attachments(
                        id.clone(),
                        task,
                        attachments,
                    )
            } else {
                self.tasks
                    .replace_preserving_child_results(id.clone(), task)
            };
            self.tasks.update_native_child_result_key(&id, child);
            previous
        } else if let Some(attachments) = attachments {
            self.tasks
                .insert_with_attachments(id.clone(), task, attachments)
        } else {
            self.tasks.insert(id.clone(), task)
        };
        let previous_collaboration_round = detached_collaboration_round.unwrap_or_else(|| {
            previous
                .as_ref()
                .and_then(collaboration_rounds::active_round_id)
        });
        if previous_collaboration_round != next_collaboration_round
            && self.collaboration_round_members.contains_key(&id)
        {
            if let Some(retired) = retired {
                self.release_stale_collaboration_round_members(&id, now, retired);
            } else {
                let mut released_retired = RetiredTranscripts::default();
                self.release_stale_collaboration_round_members(&id, now, &mut released_retired);
            }
        }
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
        self.manager_replies.remove(id);
        self.presentation_indexes.remove(id);
        self.pending_side_inputs.remove(id);
        self.detach_task(id)
    }

    fn pending_collaboration_round_manager(&self, task: &RuntimeTaskLink) -> Option<String> {
        let origin = task.runtime_handle.get_object("origin")?;
        if origin.get_str("dispatchRole") != Some("member") {
            return None;
        }
        let manager_id = origin
            .get_str("managerRuntimeTaskId")
            .filter(|id| !id.is_empty())?;
        let round_id = origin
            .get_str("coordinationRoundId")
            .filter(|id| !id.is_empty())?;
        if !self.collaboration_rounds.contains(manager_id) {
            return None;
        }
        self.tasks
            .get(manager_id)
            .is_some_and(|manager| {
                manager
                    .runtime_handle
                    .get(collaboration_rounds::KEY)
                    .and_then(|round| round.get("round_id"))
                    .and_then(Value::as_str)
                    == Some(round_id)
            })
            .then(|| manager_id.to_owned())
    }

    fn track_pending_collaboration_round_consumer(&mut self, task: &RuntimeTaskLink) -> bool {
        let Some(manager_id) = self.pending_collaboration_round_manager(task) else {
            return false;
        };
        self.collaboration_round_members
            .entry(manager_id)
            .or_default()
            .insert(task.local_task_id.clone());
        true
    }

    fn track_pending_collaboration_round_consumer_by_id(&mut self, id: &str) -> bool {
        let Some(manager_id) = self
            .tasks
            .get(id)
            .and_then(|task| self.pending_collaboration_round_manager(task))
        else {
            return false;
        };
        self.collaboration_round_members
            .entry(manager_id)
            .or_default()
            .insert(id.to_owned());
        true
    }

    fn has_pending_collaboration_round_consumer_by_id(&self, id: &str) -> bool {
        self.tasks
            .get(id)
            .and_then(|task| self.pending_collaboration_round_manager(task))
            .is_some()
    }

    fn release_stale_collaboration_round_members(
        &mut self,
        manager_id: &str,
        now: Instant,
        retired: &mut RetiredTranscripts,
    ) {
        let Some(members) = self.collaboration_round_members.remove(manager_id) else {
            return;
        };
        for member_id in members {
            if self.track_pending_collaboration_round_consumer_by_id(&member_id) {
                continue;
            }
            let RuntimeWorkIndex {
                tasks,
                background_commands,
                transcript_cache,
                ..
            } = self;
            if let Some(task) = tasks.transcript_mut(&member_id) {
                background_commands.mark_needs_trim(&member_id);
                background_commands.trim_task(task, false);
            }
            background_commands.drain_retired(&mut retired.values);
            if let Some(task) = tasks.get(&member_id) {
                transcript_cache.sync_completed_preserving_recency(
                    task,
                    background_commands,
                    false,
                    now,
                );
                transcript_cache.sync_snapshot_preserving_recency(task, false, now);
            }
        }
    }

    fn evict_task_transcript_caches(&mut self, id: &str, retired: &mut RetiredTranscripts) {
        let pinned_by_consumer = self.track_pending_collaboration_round_consumer_by_id(id);
        if let Some(task) = self.tasks.transcript_mut(id) {
            if !transcript_cache::task_can_evict_transcript_cache(task) {
                return;
            }
            if !pinned_by_consumer && !self.background_commands.has_running_commands(id) {
                self.transcript_cache.forget_completed(id);
                self.background_commands
                    .evict_task(task, false, &mut retired.values);
            }
            if !pinned_by_consumer {
                self.transcript_cache
                    .evict_snapshot_from_task(task, &mut retired.values);
            }
        } else {
            self.transcript_cache.forget(id);
        }
    }

    fn enforce_transcript_cache_budgets(&mut self, now: Instant, retired: &mut RetiredTranscripts) {
        let completed_evictions = self.transcript_cache.pop_completed_evictions(now);
        for id in completed_evictions {
            let pinned_by_consumer = self.track_pending_collaboration_round_consumer_by_id(&id);
            let RuntimeWorkIndex {
                tasks,
                background_commands,
                transcript_cache,
                ..
            } = &mut *self;
            if let Some(task) = tasks.transcript_mut(&id) {
                if !background_commands.evict_task(task, pinned_by_consumer, &mut retired.values) {
                    // Command flipped back to running or a collaboration round still
                    // needs this member's result; keep it pinned.
                    let bytes = background_commands.total_bytes(&id);
                    transcript_cache.sync_completed_preserving_recency(
                        task,
                        background_commands,
                        pinned_by_consumer,
                        now,
                    );
                    if bytes == 0 {
                        transcript_cache.forget_completed(&id);
                    }
                }
            }
        }
        let snapshot_evictions = self.transcript_cache.pop_snapshot_evictions(now);
        for id in snapshot_evictions {
            let pinned_by_consumer = self.track_pending_collaboration_round_consumer_by_id(&id);
            if pinned_by_consumer {
                if let Some(task) = self.tasks.get(&id) {
                    self.transcript_cache
                        .sync_snapshot_preserving_recency(task, true, now);
                }
                continue;
            }
            if let Some(task) = self.tasks.transcript_mut(&id) {
                self.transcript_cache
                    .evict_snapshot_from_task(task, &mut retired.values);
            }
        }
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
        self.transcript_cache.forget(id);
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
            if matches!(
                &change,
                sqlite::TaskRowChange::Full(_) | sqlite::TaskRowChange::Deleted
            ) {
                retired
                    .commands
                    .extend(self.background_commands.detach(&id));
                retired
                    .positions
                    .extend(self.presentation_indexes.remove(&id));
                if let Some(task) = self.tasks.get_mut_preserving_attachments(&id) {
                    // Only the transient coordinator fields are carried forward by apply_to.
                    if let Some(handle) = task.runtime_handle.as_object_mut() {
                        for field in [
                            "messages",
                            "userMessagePresentations",
                            "completedTranscriptMessages",
                            "transcriptSnapshotMessages",
                            "providerHistoryThreadId",
                            "completedTranscriptAssistantTail",
                            "completedTranscriptAssistantTailMessageId",
                            "completedTranscriptAssistantTailIsLatest",
                        ] {
                            retired.values.extend(handle.remove(field));
                        }
                    }
                }
            }
            match change {
                sqlite::TaskRowChange::CiRemovals(removals) => {
                    removals.apply(
                        self.tasks
                            .ci_removal_mut(&id)
                            .expect("validated CI wait task"),
                    );
                }
                sqlite::TaskRowChange::Full(persisted) => {
                    let prev_round = self
                        .tasks
                        .get(&id)
                        .and_then(collaboration_rounds::active_round_id);
                    let task = if let Some(mut task) = self.remove_task(&id) {
                        task.snapshot_revision = persisted.snapshot_revision.clone();
                        persisted.apply_to(&mut task);
                        task
                    } else {
                        persisted.into_runtime()
                    };
                    self.replace_task_with_history(
                        task,
                        ClosedHistoryChange::Detect,
                        None,
                        false,
                        None,
                        Some(prev_round),
                        Some(retired),
                    );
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
                    let mut attachments = self.tasks.take_attachments(&id);
                    // A delta preserves prior presentation positions even when messages reset.
                    if clear_messages {
                        self.pending_side_inputs.remove(&id);
                    }
                    let mut task = self
                        .detach_task(&id)
                        .expect("SQLite turn delta requires a loaded task");
                    let prev_round = collaboration_rounds::active_round_id(&task);
                    let positions = self
                        .presentation_indexes
                        .get_mut(&id)
                        .expect("Loaded task has a presentation index");
                    if task.active_segment_id != metadata.active_segment_id {
                        attachments.clear_source(attachment_index::MESSAGE_SOURCE);
                        retired.frozen.push(std::mem::take(&mut positions.frozen));
                        retired
                            .commands
                            .extend(self.background_commands.detach(&id));
                        if let Some(handle) = task.runtime_handle.as_object_mut() {
                            for field in [
                                "messages",
                                "completedTranscriptMessages",
                                "transcriptSnapshotMessages",
                                "providerHistoryThreadId",
                                "completedTranscriptAssistantTail",
                                "completedTranscriptAssistantTailMessageId",
                                "completedTranscriptAssistantTailIsLatest",
                            ] {
                                retired.values.extend(handle.remove(field));
                            }
                        }
                    }
                    if let Some(keep) = truncate_to {
                        if let Some(rows) = task.runtime_handle["messages"].as_array_mut() {
                            for ordinal in keep..rows.len() {
                                attachments.set_entry(
                                    attachment_index::MESSAGE_SOURCE,
                                    ordinal,
                                    &Value::Null,
                                );
                            }
                            retired.values.extend(rows.drain(keep..));
                        }
                    }
                    if clear_messages || truncate_to.is_some() {
                        retired.active.push(positions.clear_active());
                    }
                    apply_sqlite_turn_delta(
                        &mut task,
                        &mut attachments,
                        metadata,
                        has_messages,
                        clear_messages,
                        appended,
                        presentations,
                        positions,
                    );
                    self.replace_task_with_history(
                        task,
                        ClosedHistoryChange::Detect,
                        None,
                        true,
                        Some(attachments),
                        Some(prev_round),
                        Some(retired),
                    );
                }
                sqlite::TaskRowChange::Deleted => {
                    self.remove_task(&id);
                    self.release_stale_collaboration_round_members(&id, Instant::now(), retired);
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
        self.manager_replies = persisted.manager_replies;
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
        self.collaboration_round_members.clear();
        self.personal_pipeline_handoffs.clear();
        self.background_commands = BackgroundCommands::default();
        self.transcript_cache.clear();
        self.pending_side_inputs.clear();
        self.active_assistants.clear();
        if let Some(presentations) = self.legacy_presentation_ids.as_mut() {
            presentations.clear();
        }
        self.segment_retention = SegmentRetentionIndex::default();
        self.presentation_indexes.clear();
        // Seed active collaboration rounds before syncing transcript caches so
        // member tasks belonging to a pending round are pinned immediately.
        for (id, task) in self.tasks.iter() {
            if collaboration_rounds::ready(task) {
                self.collaboration_rounds.insert(id.clone());
            }
        }
        let now = Instant::now();
        let mut pinned_members = HashMap::<String, BTreeSet<String>>::new();
        let mut pinned_member_ids = HashSet::<String>::new();
        for (id, task) in self.tasks.iter() {
            if let Some(manager_id) = self.pending_collaboration_round_manager(task) {
                pinned_members
                    .entry(manager_id)
                    .or_default()
                    .insert(id.clone());
                pinned_member_ids.insert(id.clone());
            }
        }
        self.collaboration_round_members = pinned_members;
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
            let pinned_by_consumer = pinned_member_ids.contains(id);
            self.background_commands.sync(task);
            self.transcript_cache.sync_completed(
                task,
                &self.background_commands,
                pinned_by_consumer,
                now,
            );
            self.transcript_cache
                .sync_snapshot(task, None, pinned_by_consumer, now);
            sync_side_inputs(&mut self.pending_side_inputs, task);
            if let Some(scope) = assignment_tasks::pending_scope(task) {
                self.pending_assignment_states
                    .entry(scope)
                    .or_default()
                    .insert(id.clone());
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
        self.tasks.rebuild_attachments();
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
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    manager_replies: sqlite::ManagerReplies,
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
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    manager_replies: &'a sqlite::ManagerReplies,
    deleted_archived_task_ids: &'a HashMap<String, i64>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(from = "PersistedRuntimeTaskInput")]
#[serde(default)]
struct PersistedRuntimeTask {
    snapshot_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_archive_deletion_at: Option<i64>,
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
    // Pre-trigger executors immediately schedule any active "supervisor".
    // Keep the new policy out of their scheduler, including on rollback.
    #[serde(rename = "supervisor_v2", skip_serializing_if = "Option::is_none")]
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
    pending_archive_deletion_at: Option<i64>,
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
    #[serde(alias = "supervisor_v2")]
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
            pending_archive_deletion_at: input.pending_archive_deletion_at,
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
                state.finish_check();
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
            pending_archive_deletion_at: link.pending_archive_deletion_at,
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
            pending_archive_deletion_at: self.pending_archive_deletion_at,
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
        task.pending_archive_deletion_at = self.pending_archive_deletion_at;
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
            } else if let (super::CONNECTION_EVENT_SUBSCRIPTIONS, Value::Array(items)) =
                (key.as_str(), value)
            {
                Value::Array(
                    items
                        .iter()
                        .filter(|item| !item.is_null())
                        .cloned()
                        .collect(),
                )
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

// A retry retires only the failed attempt. Keep surviving attachments at their new offsets.
fn retire_retry_messages(tasks: &mut IndexedTasks, task_id: &str, turn: &str) {
    let Some(rows) = tasks
        .transcript_mut(task_id)
        .and_then(|task| task.runtime_handle.get_mut("messages"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    let mut rows = std::mem::take(rows);
    let mut original = 0;
    let mut kept = 0;
    rows.retain(|row| {
        let keep = row["turnId"] != turn && row["subtaskId"] != turn;
        if keep {
            if original != kept {
                tasks.set_attachment_entry(task_id, attachment_index::MESSAGE_SOURCE, kept, row);
            }
            kept += 1;
        }
        original += 1;
        keep
    });
    for ordinal in kept..original {
        tasks.set_attachment_entry(
            task_id,
            attachment_index::MESSAGE_SOURCE,
            ordinal,
            &Value::Null,
        );
    }
    tasks
        .transcript_mut(task_id)
        .expect("Loaded retry task")
        .runtime_handle["messages"] = Value::Array(rows);
}

// SQLite validates each ordinal against the current presentation length before committing.
fn record_indexed_presentation(
    handle: &mut Value,
    positions: &mut PresentationIndex,
    attachments: &mut attachment_index::AttachmentIndex,
    ordinal: usize,
    presentation: Value,
) {
    attachments.set_entry(
        attachment_index::PRESENTATION_SOURCE,
        ordinal,
        &presentation,
    );
    positions.record(handle, ordinal, presentation);
}

#[allow(clippy::too_many_arguments)]
fn apply_sqlite_turn_delta(
    task: &mut RuntimeTaskLink,
    attachments: &mut attachment_index::AttachmentIndex,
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
        attachments.clear_source(attachment_index::MESSAGE_SOURCE);
    }
    task.snapshot_revision = metadata.snapshot_revision.clone();
    metadata.apply_to(task);
    let handle = &mut task.runtime_handle;
    if has_messages && matches!(task.runtime.as_str(), "claude_code" | "acp") {
        let mut messages = match messages {
            Some(Value::Array(values)) => values,
            _ => {
                attachments.clear_source(attachment_index::MESSAGE_SOURCE);
                Vec::new()
            }
        };
        let base = messages.len();
        for (offset, entry) in appended.iter().enumerate() {
            attachments.set_entry(attachment_index::MESSAGE_SOURCE, base + offset, entry);
        }
        messages.extend(appended);
        handle["messages"] = Value::Array(messages);
    } else {
        attachments.clear_source(attachment_index::MESSAGE_SOURCE);
    }
    if let Some(previous) = saved_presentations {
        handle["userMessagePresentations"] = previous;
    } else {
        attachments.clear_source(attachment_index::PRESENTATION_SOURCE);
    }
    for (ordinal, presentation) in presentations {
        record_indexed_presentation(handle, positions, attachments, ordinal, presentation);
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
    source_session_id: &'a str,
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

#[derive(Debug, PartialEq, Eq)]
pub(super) struct HandoffAttempt {
    pub(super) segment_id: String,
    pub(super) first_turn_id: Option<String>,
    pub(super) claude_session_id: Option<String>,
}

#[derive(Clone, Copy)]
pub(super) struct HandoffSessionCommit<'a> {
    pub segment: &'a str,
    pub token: &'a str,
    pub session: &'a str,
    pub runtime: &'static str,
    pub portable_session: &'a str,
}

#[derive(Clone, Copy)]
pub(super) enum HandoffWrite<'a> {
    Launch {
        segment: &'a str,
        token: &'a str,
    },
    CodexRoute {
        thread: &'a str,
        launch: Option<(&'a str, &'a str)>,
    },
    Bind(HandoffSessionCommit<'a>),
}

struct PendingTurnWrite<'a> {
    handoff: Option<HandoffWrite<'a>>,
    turn_id: &'a str,
    guard: &'a dyn Fn(&RuntimeTaskLink) -> bool,
    message: Option<Value>,
    allow_duplicate_message: bool,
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
            navigation_cache: Arc::default(),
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

    fn write_task_metadata_row(
        &self,
        previous: &RuntimeTaskLink,
        current: &RuntimeTaskLink,
        detached_messages: Option<&Value>,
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
            let messages = detached_messages
                .or_else(|| current.runtime_handle.get("messages"))
                .and_then(Value::as_array);
            database.replace_task_metadata(
                generation,
                previous,
                current,
                messages.is_some(),
                messages.and_then(|rows| rows.last()),
            )?;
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

    /// Resolve only the candidates announced on one provider page. Reject
    /// collisions rather than guessing which task owns a native session ID.
    pub(super) fn native_catalog_owners(
        &self,
        ids: &[&str],
        account: Option<&str>,
        mut accepts: impl FnMut(usize, &str, &RuntimeTaskLink) -> bool,
    ) -> io::Result<BTreeMap<String, String>> {
        let mut owners = self.with_catalog_index(|index| {
            let now = current_time_ms();
            ids.iter()
                .enumerate()
                .filter_map(|(pos, &id)| {
                    let tasks = index.native_tasks.get(id)?;
                    let owner = tasks.first()?;
                    if tasks.len() != 1
                        || !index.public_catalog_identity(id)
                        || !index.public_catalog_identity(owner)
                        || index.closed_catalog_threads.contains_key(id)
                        || index.has_current_tombstone(owner, now)
                        || index.has_current_tombstone(id, now)
                        || !accepts(pos, id, index.tasks.get(owner)?)
                    {
                        return None;
                    }
                    Some((id.to_owned(), owner.clone()))
                })
                .collect::<BTreeMap<_, _>>()
        })?;
        if let Some(sqlite) = self.sqlite.as_ref().filter(|_| !owners.is_empty()) {
            let excluded = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
                .database
                .other_account_tasks(&owners, account)?;
            owners.retain(|_, owner| !excluded.contains(owner));
        }
        Ok(owners)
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

    fn with_catalog_index<T>(
        &self,
        read: impl FnOnce(&mut RuntimeWorkIndex) -> T,
    ) -> io::Result<T> {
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
            return Ok(read(&mut index));
        }
        self.refresh_index_from_disk_if_changed();
        let mut index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        Ok(read(&mut index))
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
        self.read_loaded_indexed_task(task_id, read)
    }

    pub(super) fn read_loaded_indexed_task<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink, &PresentationIndex) -> T,
    ) -> Option<T> {
        self.read_loaded_task_indexes(task_id, |task, positions, _| read(task, positions))
    }

    pub(super) fn read_native_transcript_task<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink, &PresentationIndex, Option<&CompletedMessages>) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        self.read_loaded_task_indexes(task_id, |task, positions, commands| {
            read(task, positions, commands.completed(task_id))
        })
    }

    fn read_loaded_task_indexes<T>(
        &self,
        task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink, &PresentationIndex, &BackgroundCommands) -> T,
    ) -> Option<T> {
        let index = self.index.lock().ok()?;
        let task = index.tasks.get(task_id)?;
        Some(read(
            task,
            index.presentation_indexes.get(task_id)?,
            &index.background_commands,
        ))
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

    // Called on a blocking worker before acquiring the project writer lock.
    // Keep bindings stable through replacement without refreshing storage.
    pub(super) fn guard_thread_bindings<'a>(
        &self,
        bindings: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Option<impl Drop + '_> {
        let index = self
            .index
            .lock()
            .map_err(|error| {
                crate::logging::log_executor_event(
                    "Sidebar write could not acquire task index",
                    &[("reason", error.to_string())],
                );
            })
            .ok()?;
        for (task, thread) in bindings {
            if index.tasks.get(task)?.thread_id.as_deref() != Some(thread) {
                return None;
            }
        }
        Some(index)
    }

    pub(super) fn read_retained_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        self.read_loaded_retained_task(local_task_id, read)
    }

    pub(super) fn read_loaded_retained_task<T>(
        &self,
        local_task_id: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        let index = self.index.lock().ok()?;
        let task = index.tasks.get(local_task_id)?;
        let now_ms = current_time_ms();
        let is_deleted = |id: &str| index.has_current_tombstone(id, now_ms);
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

    pub(super) fn used_acp_provider(
        &self,
        link: &RuntimeTaskLink,
        instance: &str,
        revision: &str,
    ) -> io::Result<bool> {
        if link.runtime_handle["providerInstanceId"] == instance
            && link.runtime_handle["providerRevision"] == revision
        {
            return Ok(true);
        }
        if link.active_segment_id.is_none() && link.handoff_count == 0 {
            return Ok(false);
        }
        self.sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Handoff history is unavailable"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .used_acp_provider(&link.local_task_id, instance, revision)
    }

    pub(super) fn archived_codex_history(&self, link: &RuntimeTaskLink) -> io::Result<Vec<String>> {
        let Some(sqlite) = &self.sqlite else {
            if link.active_segment_id.is_some() || link.handoff_count > 0 {
                return Err(io::Error::other("Handoff history is unavailable"));
            }
            return Ok(Vec::new());
        };
        let task = &link.local_task_id;
        let threads = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .archived_codex_history(task)?;
        if threads.is_empty() {
            return Ok(threads);
        }
        self.with_catalog_index(|index| {
            if !index.tasks.get(task).is_some_and(|current| {
                current.status == "archived" && current.snapshot_revision == link.snapshot_revision
            }) {
                return Err(io::Error::other(
                    "Archived conversation changed during cleanup",
                ));
            }
            for id in &threads {
                if (id != task && index.tasks.contains_key(id))
                    || !index.public_catalog_identity(id)
                    || index.closed_catalog_threads.contains_key(id)
                    || index.native_tasks.get(id).is_some_and(|owners| {
                        owners.iter().any(|owner| {
                            owner != task
                                && index.tasks.get(owner).is_none_or(|other| {
                                    super::util::is_codex_runtime(&other.runtime)
                                })
                        })
                    })
                {
                    return Err(io::Error::other(
                        "Another conversation owns an archived Codex thread",
                    ));
                }
            }
            Ok(threads)
        })?
    }

    #[cfg(test)]
    pub(super) fn mark_deleted_archived_task_ids(
        &self,
        task_ids: impl IntoIterator<Item = String>,
    ) -> io::Result<()> {
        self.mark_deleted_archived_tasks(task_ids, None).map(|_| ())
    }

    fn archive_tombstone_ids(&self, link: &RuntimeTaskLink) -> io::Result<Vec<String>> {
        // A stale catalog page can outlive the segment rows. Mark all of the
        // task's native identities in the same collection update as the task.
        let mut ids = self.archived_codex_history(link)?;
        ids.push(link.local_task_id.clone());
        ids.extend(link.thread_id.iter().cloned());
        Ok(ids)
    }

    pub fn mark_deleted_archived_link(
        &self,
        link: &RuntimeTaskLink,
    ) -> io::Result<(Option<String>, Option<i64>)> {
        self.mark_deleted_archived_tasks(self.archive_tombstone_ids(link)?, Some(link))
    }

    fn mark_deleted_archived_tasks(
        &self,
        task_ids: impl IntoIterator<Item = String>,
        link: Option<&RuntimeTaskLink>,
    ) -> io::Result<(Option<String>, Option<i64>)> {
        let now_ms = current_time_ms();
        let task_ids = task_ids.into_iter().collect::<Vec<_>>();
        let pending = std::cell::Cell::new(HashSet::new());
        let mut version = (
            link.and_then(|source| source.snapshot_revision.clone()),
            None,
        );
        self.change_index_when(
            |current| {
                // SQLite projects only selected tasks into the write. Check
                // earlier pending deletions against the full, locked index.
                pending.set(current.legacy_archive_markers(task_ids.len()));
                true
            },
            |_| task_ids.clone(),
            RuntimeTaskLink::shell_execution_snapshot,
            |index| {
                // Another executor can commit a restore after the initial read.
                if link.is_some_and(|source| {
                    source.status == "archived"
                        && source.snapshot_revision.is_some()
                        && !index.archived_source_is_current(source)
                }) {
                    return Err(io::Error::other(
                        "The archived conversation changed or was deleted",
                    ));
                }
                for task_id in task_ids.iter().cloned() {
                    if !task_id.trim().is_empty() {
                        snapshot_deleted_issue_wakeups(index, &task_id);
                        index.deleted_archived_task_ids.insert(task_id, now_ms);
                    }
                }
                if let Some(link) = link {
                    if link.status == "archived" {
                        index.rotate_archived_identity(&link.local_task_id)?;
                    }
                    index.snapshot_deleted_role_attempt(link);
                    if let Some(task) = index
                        .tasks
                        .get_mut_preserving_attachments(&link.local_task_id)
                        .filter(|task| task.status == "archived")
                    {
                        task.pending_archive_deletion_at = Some(now_ms);
                        version = (
                            task.snapshot_revision.clone(),
                            task.pending_archive_deletion_at,
                        );
                    }
                }
                prune_deleted_archived_task_ids(
                    &mut index.deleted_archived_task_ids,
                    now_ms,
                    &pending.take(),
                );
                Ok(true)
            },
        )?;
        Ok(version)
    }

    pub fn unmark_deleted_archived_link(&self, link: &RuntimeTaskLink) -> io::Result<()> {
        let ids = self.archive_tombstone_ids(link)?;
        self.change_index_when(
            |_| true,
            |_| vec![link.local_task_id.clone()],
            RuntimeTaskLink::shell_execution_snapshot,
            |index| {
                let mut changed = index.remove_deleted_role_attempt(link);
                if let Some(task) = index
                    .tasks
                    .get_mut_preserving_attachments(&link.local_task_id)
                {
                    if (link.snapshot_revision.is_some()
                        && link.snapshot_revision != task.snapshot_revision)
                        || (link.pending_archive_deletion_at.is_some()
                            && link.pending_archive_deletion_at != task.pending_archive_deletion_at)
                    {
                        return Err(io::Error::other(
                            "Archived conversation changed during cleanup",
                        ));
                    }
                    changed |= task.pending_archive_deletion_at.take().is_some();
                } else if link.pending_archive_deletion_at.is_some() {
                    return Err(io::Error::other(
                        "Archived conversation is no longer pending",
                    ));
                }
                for task_id in &ids {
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
        link: RuntimeTaskLink,
        source: Option<&str>,
        issue_identity: Option<&str>,
        matches: impl FnOnce(Option<&RuntimeTaskLink>) -> bool,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_upsert_task_when(link, |index, _| {
            issue_identity.is_none_or(|identity| {
                index.issue_conversations.get(identity).map(String::as_str) == source
            }) && matches(source.and_then(|source| index.tasks.get(source)))
        })
    }

    pub(super) fn unarchive_source(
        &self,
        link: &RuntimeTaskLink,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.with_catalog_index(|index| {
            if !index.archived_source_is_current(link) {
                return Err(io::Error::other(
                    "The archived conversation changed or was deleted",
                ));
            }
            // Alias lookups can yield a list summary without the conversation history.
            Ok(index.tasks.get(&link.local_task_id).cloned())
        })?
    }

    pub(super) fn commit_unarchive(&self, link: RuntimeTaskLink) -> io::Result<RuntimeTaskLink> {
        self.try_upsert_task_when(link, RuntimeWorkIndex::archived_source_is_current)?
            .ok_or_else(|| io::Error::other("The archived conversation changed or was deleted"))
    }

    fn try_upsert_task_when(
        &self,
        mut link: RuntimeTaskLink,
        accepts_source: impl FnOnce(&RuntimeWorkIndex, &RuntimeTaskLink) -> bool,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        if self.sqlite.is_some() {
            let poisoned = || io::Error::other("Runtime index lock is poisoned");
            let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
            self.refresh_index_with_write_lock(true);
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            if self.persistence_unavailable {
                return Err(io::Error::other("Runtime work persistence is unavailable"));
            }
            if !accepts_source(&index, &link) {
                return Ok(None);
            }
            index.advance_task_revision(&mut link);
            if link.status != "archived" && index.matches_deleted_role_attempt(&link) {
                // Restoring this exact role attempt also clears its collection tombstone.
                self.change_sqlite_collection(
                    &mut index,
                    vec![link.local_task_id.clone()],
                    Clone::clone,
                    |next| {
                        next.insert_task(link.clone());
                        Ok(true)
                    },
                )?;
            } else {
                let previous = index.tasks.get(&link.local_task_id);
                if previous.is_none_or(|task| task.snapshot_revision != link.snapshot_revision) {
                    let changes = self.write_task_rows(previous, Some(&link))?;
                    let retired = index.replace_written_task(
                        link.clone(),
                        changes,
                        ClosedHistoryChange::Detect,
                        None,
                        None,
                    );
                    drop(index);
                    drop(_write_guard);
                    drop(retired);
                }
            }
        } else {
            let mut inserted = false;
            self.change_index(
                |_| Vec::new(),
                |index| {
                    if !accepts_source(index, &link) {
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

    #[cfg(test)]
    pub(super) fn read_frozen_handoff_messages(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Value>> {
        let (rows, _) = self.read_frozen_handoff_messages_before(task_id, None, limit)?;
        Ok(rows.into_iter().map(|(_, val)| val).collect())
    }

    pub(super) fn read_handoff_context_tail(
        &self,
        task_id: &str,
        limit: usize,
        frozen_only: bool,
        token_cap: usize,
    ) -> io::Result<(Vec<Value>, usize)> {
        let path = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Missing SQLite history"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_writer_path()?;
        sqlite::TaskDatabase::read_handoff_context_tail(
            &path,
            task_id,
            limit,
            frozen_only,
            token_cap,
        )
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

    pub(super) fn frozen_navigation_page(
        &self,
        task: &str,
        after: i64,
        limit: i64,
        encoded_bytes: &mut usize,
    ) -> io::Result<Vec<(i64, Value)>> {
        self.navigation_page(task, after, limit, true, encoded_bytes)
    }

    fn navigation_page(
        &self,
        task: &str,
        after: i64,
        limit: i64,
        frozen_only: bool,
        encoded_bytes: &mut usize,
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
                let bytes = bytes.ok_or_else(|| io::Error::other("Missing navigation preview"))?;
                *encoded_bytes = encoded_bytes.saturating_add(bytes.len());
                Ok((ordinal, decode_visible_message(&bytes)?))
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
            .filter(|msg| msg.get_str("role") == Some("user"))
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
        let index = || {
            self.index
                .lock()
                .map_err(|_| io::Error::other("Runtime index is poisoned"))
        };
        let cached = index()?
            .presentation_indexes
            .get(task_id)
            .map(|p| (p.frozen.clone(), p.before_first_prompt.as_deref().copied()));
        let (mut cursor, frozen_end) = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Missing SQLite history"))?
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .frozen_prompt_cursor(task_id, cached.as_ref().and_then(|(_, p)| *p))?;
        let save = |cursor: FrozenPrefix| -> io::Result<()> {
            if let Some((slot, previous)) = &cached {
                if cursor.length > 0 && *previous != Some(cursor) {
                    if let Some(positions) =
                        index()?.presentation_indexes.get_mut(task_id).filter(|p| {
                            Arc::ptr_eq(slot, &p.frozen)
                                && p.before_first_prompt.as_deref() == previous.as_ref()
                        })
                    {
                        positions.before_first_prompt = Some(Box::new(cursor));
                    }
                }
            }
            Ok(())
        };
        let mut after = cursor.last_ordinal;
        let mut position = cursor.length;
        while position < total {
            let rows = self.navigation_page(task_id, after, 256, false, &mut 0)?;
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
                    save(cursor)?;
                    return Ok(selected.pop());
                }
                after = ordinal;
                position += 1;
                if ordinal <= frozen_end {
                    cursor.last_ordinal = ordinal;
                    cursor.length = position;
                }
            }
        }
        save(cursor)?;
        Ok(None)
    }

    pub(super) fn active_handoff_attempt(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffAttempt>> {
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
        sequences: Option<&[Value]>,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        let keys = sequences.map(serde_json::to_string).transpose()?;
        let raw_rows = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .handoff_segment_raw_rows_for_task(task_id, keys.as_deref())?;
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
        let mut bulk_writer = prepared_messages.take_writer(self)?;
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
                    let mut retired_attachments = None;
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
                            let task = tasks
                                .get_mut_preserving_attachments(&request.task_id)
                                .expect("Committed task");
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
                        )) = index
                            .tasks
                            .get_mut_preserving_attachments(&request.task_id)
                            .map(|task| {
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
                            })
                        {
                            retired_attachments = index.tasks.clear_attachment_source(
                                &request.task_id,
                                attachment_index::MESSAGE_SOURCE,
                            );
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
                    drop((
                        retired,
                        retired_commands,
                        retired_navigation,
                        retired_attachments,
                    ));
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
                            if let Some(task) = tasks.get_mut_preserving_attachments(task_id) {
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
                                retire_retry_messages(tasks, task_id, old_turn);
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

    pub(super) fn commit_codex_handoff_session(
        &self,
        task: &str,
        segment: &str,
        token: &str,
        thread: &str,
    ) -> io::Result<bool> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Handoff requires SQLite"))?;
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .commit_codex_handoff_session(task, segment, token, thread)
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

    pub(super) fn unfinished_handoff_page(
        &self,
        limit: usize,
        cursor: Option<(String, String, i64)>,
    ) -> io::Result<Vec<UnfinishedHandoff>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(Vec::new());
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .unfinished_handoff_page(limit, cursor)
    }

    pub(super) fn unfinished_handoff_for_task(
        &self,
        task: &str,
    ) -> io::Result<Option<UnfinishedHandoff>> {
        let Some(sqlite) = self.sqlite.as_ref() else {
            return Ok(None);
        };
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .unfinished_handoff_for_task(task)
    }

    pub(super) fn recover_handoff_batch(
        &self,
        attempts: &[UnfinishedHandoff],
    ) -> io::Result<Vec<(String, io::Error)>> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Handoff requires SQLite"))?;
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .recover_handoff_batch(attempts)
    }

    pub(super) fn settle_unfinished_handoff(
        &self,
        task: &str,
        segment: &str,
        token: &str,
        state: HandoffExecutionState,
    ) -> io::Result<bool> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Handoff requires SQLite"))?;
        let _writer = self.sqlite_writer()?;
        sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
            .database
            .settle_unfinished_handoff(task, segment, token, state)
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

    pub(super) fn repair_legacy_activity_time(&self, id: &str, thread_updated_at: i64) {
        let needs_repair = |task: &RuntimeTaskLink| {
            !task.running && task.completed_at.is_none() && task.updated_at > thread_updated_at
        };
        // Most transcript reads need no write. Recheck under the write lock in case a turn started.
        if self.read_task(id, needs_repair) != Some(true) {
            return;
        }
        self.update_task_indexed(
            id,
            |task, _| {
                if needs_repair(task) {
                    task.updated_at = thread_updated_at;
                    task.completed_at = Some(thread_updated_at);
                }
            },
            true,
            TaskMutation::PreserveAttachments,
            |_| (),
        );
    }

    pub(super) fn update_task_title(
        &self,
        id: &str,
        update: impl FnOnce(&mut String, &mut i64),
    ) -> Option<RuntimeTaskLink> {
        self.update_task_indexed(
            id,
            |task, _| update(&mut task.title, &mut task.updated_at),
            true,
            TaskMutation::PreserveAttachments,
            Clone::clone,
        )
    }

    pub fn update_task(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        self.update_task_with_persistence(local_task_id, updater, true, Clone::clone)
    }

    /// Update a task with full read/write access to its in-memory messages and presentations.
    #[cfg(test)]
    pub(super) fn update_task_with_transcript(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            true,
            TaskMutation::WithTranscript,
            Clone::clone,
        )
    }

    /// Return the exact revision produced by this write for the handoff CAS.
    /// A concurrent metadata change invalidates the switch, but does not
    /// undo a confirmed stop on the same thread and segment.
    pub(super) fn acknowledge_terminal_cleanup(
        &self,
        task_id: &str,
        expected_revision: Option<&str>,
        still_pending: impl Fn(&RuntimeTaskLink) -> bool,
    ) -> io::Result<Option<String>> {
        let mut source_unchanged = false;
        let mut revision = None;
        self.update_task_metadata_with_handoff(
            task_id,
            None,
            still_pending,
            |task| {
                source_unchanged = task.snapshot_revision.as_deref() == expected_revision;
                if let Some(handle) = task.runtime_handle.as_object_mut() {
                    handle.remove(PENDING_TERMINAL_CLEANUP);
                }
            },
            |saved| revision = saved.snapshot_revision.clone(),
        )?;
        Ok(if source_unchanged { revision } else { None })
    }

    /// Mutate metadata without copying the task's in-memory transcript into a discarded result.
    pub fn update_task_without_snapshot(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_with_persistence(local_task_id, updater, true, |_| ())
    }

    /// Mutate a task including messages/presentations without cloning a snapshot result.
    pub(super) fn update_task_without_snapshot_with_transcript(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            true,
            TaskMutation::WithTranscript,
            |_| (),
        )
    }

    /// Transfer ordering from queue admission to the task index before
    /// copying task metadata or writing the new lifecycle to disk.
    pub(super) fn update_task_after_queue_change(
        &self,
        task: &str,
        release_queue: impl FnOnce(),
        update: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed_with_lock_hook(
            task,
            |task, _| update(task),
            true,
            TaskMutation::Metadata,
            release_queue,
            |_| (),
        )
    }

    /// Mutate presentations and metadata without cloning a snapshot or rescanning message attachments.
    pub(super) fn update_task_without_snapshot_presentations(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            true,
            TaskMutation::PresentationsOnly,
            |_| (),
        )
    }

    /// Update a task that may clear in-memory messages without touching presentations.
    pub(super) fn update_task_clearing_messages(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<RuntimeTaskLink> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            true,
            TaskMutation::MayBindThread,
            Clone::clone,
        )
    }

    /// Mutate metadata and optionally append one message without rescanning existing attachments.
    pub(super) fn update_task_maybe_append_message(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink) -> Option<Value>,
    ) -> Option<()> {
        let delta = std::cell::RefCell::new(AttachmentDelta::default());
        self.update_task_indexed(
            local_task_id,
            |task, _| {
                if let Some(message) = updater(task) {
                    let entry = message.clone();
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut task.runtime_handle,
                        message,
                    );
                    if let Some(ordinal) = task.runtime_handle["messages"]
                        .as_array()
                        .and_then(|rows| rows.len().checked_sub(1))
                    {
                        delta.borrow_mut().message = Some((ordinal, entry));
                    }
                }
            },
            true,
            TaskMutation::Incremental(&delta),
            |_| (),
        )
    }

    /// Upsert one user message presentation incrementally without scanning historical attachments.
    pub(super) fn upsert_user_message_presentation(
        &self,
        task_id: &str,
        presentation: Value,
        mut update: impl FnMut(&mut RuntimeTaskLink),
    ) -> Option<()> {
        let valid_presentation = presentation
            .get_str("clientUserMessageId")
            .is_some()
            .then_some(presentation);
        self.record_shell_message(task_id, "", None, valid_presentation, |task| update(task))
    }

    /// Update metadata, optionally clear in-memory messages, and upsert one send presentation incrementally.
    pub(super) fn record_task_send(
        &self,
        task_id: &str,
        presentation: Option<Value>,
        mut update: impl FnMut(&mut RuntimeTaskLink) -> bool,
    ) -> Option<()> {
        let valid_presentation =
            presentation.filter(|value| value.get_str("clientUserMessageId").is_some());
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: None,
                turn_id: "",
                guard: &|_| true,
                message: None,
                allow_duplicate_message: false,
                revision: None,
                presentation: valid_presentation,
                native_prompt: None,
                terminal_status: None,
            },
            |task| (update(task), None),
            |_| (),
        )
        .unwrap_or_else(log_incremental_task_write_error)
    }

    /// Append one message to `runtime_handle["messages"]` and update only its attachment slot.
    pub(super) fn append_runtime_message(&self, local_task_id: &str, message: Value) -> Option<()> {
        if let Some(runtime) = self.read_task(local_task_id, |task| task.runtime.clone()) {
            if runtime == "codex" {
                return self.append_codex_platform_input(local_task_id, message);
            }
            if matches!(runtime.as_str(), "claude_code" | "acp") && message.get_str("id").is_some()
            {
                let turn_id = message.get_str("turnId").unwrap_or_default().to_owned();
                return self.record_shell_message(
                    local_task_id,
                    &turn_id,
                    Some(message),
                    None,
                    |_| {},
                );
            }
        }
        self.update_task_maybe_append_message(local_task_id, |_| Some(message))
    }

    /// Settle a Shell task turn incrementally, optionally clearing prior in-memory messages and appending one reply.
    pub(super) fn record_shell_settlement(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Value,
        mut update: impl FnMut(&mut RuntimeTaskLink) -> bool,
    ) -> Option<()> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: None,
                turn_id,
                guard: &|_| true,
                message: Some(message),
                allow_duplicate_message: true,
                revision: None,
                presentation: None,
                native_prompt: None,
                terminal_status: None,
            },
            |task| (update(task), None),
            |_| (),
        )
        .unwrap_or_else(log_incremental_task_write_error)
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
                    allow_duplicate_message: false,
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
                |_| (),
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
        let fallback_mutation = if client_id.is_some() {
            TaskMutation::WithTranscript
        } else {
            TaskMutation::Metadata
        };
        self.update_task_indexed(
            task_id,
            |task, _| update(task),
            true,
            fallback_mutation,
            snapshot,
        )
    }

    /// A thread-binding update can append to the closed-session history.
    pub(super) fn update_task_thread(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_indexed(
            local_task_id,
            |task, _| updater(task),
            true,
            TaskMutation::MayBindThread,
            |_| (),
        )
    }

    /// Bind the task before native notifications arrive. The handoff segment and
    /// portable lineage still belong to the successful first-turn settlement.
    pub(super) fn bind_codex_handoff_thread(
        &self,
        task_id: &str,
        thread: &str,
        launch: Option<(&str, &str)>,
        current: impl Fn(&RuntimeTaskLink) -> bool,
        update: impl FnMut(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.update_task_metadata_with_handoff(
            task_id,
            Some(HandoffWrite::CodexRoute { thread, launch }),
            |task| {
                current(task)
                    && launch.is_none_or(|(segment, _)| {
                        task.active_segment_id.as_deref() == Some(segment)
                            && task.status != "archived"
                            && task.thread_id.as_deref().is_none_or(|id| id == thread)
                    })
            },
            update,
            |_| (),
        )
        .unwrap_or_else(log_incremental_task_write_error)
    }

    /// Platform Codex history belongs to the provider. Keep its local echo
    /// available for pane refreshes without creating a durable Shell row.
    pub(super) fn append_codex_platform_input(&self, task_id: &str, message: Value) -> Option<()> {
        self.refresh_index_from_disk_if_changed();
        if self.persistence_unavailable {
            return None;
        }
        let mut index = self.index.lock().expect("runtime work index poisoned");
        let task = index.tasks.transcript_mut(task_id)?;
        if task.runtime != "codex" {
            return None;
        }
        super::runtime_handle_messages::append_runtime_handle_message(
            &mut task.runtime_handle,
            message,
        );
        let appended = task.runtime_handle["messages"]
            .as_array()
            .and_then(|rows| rows.last().map(|row| (rows.len() - 1, row.clone())));
        if let Some((ordinal, row)) = appended {
            index.tasks.set_attachment_entry(
                task_id,
                attachment_index::MESSAGE_SOURCE,
                ordinal,
                &row,
            );
        }
        Some(())
    }

    /// The opening prompt and the request belong to one launch attempt. A retry
    /// may replace its token without changing the segment or the task identity.
    pub(super) fn record_handoff_launch(
        &self,
        task_id: &str,
        (segment, token): (&str, &str),
        presentation: Option<Value>,
        mut update: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: Some(HandoffWrite::Launch { segment, token }),
                turn_id: "",
                guard: &|task| {
                    task.active_segment_id.as_deref() == Some(segment)
                        && task.status != "archived"
                        && !task.has_platform_history()
                },
                message: None,
                allow_duplicate_message: false,
                revision: None,
                presentation,
                native_prompt: None,
                terminal_status: None,
            },
            |task| {
                update(task);
                (true, None)
            },
            |_| (),
        )
    }

    /// Append the current Shell turn without cloning or comparing earlier messages.
    pub fn record_shell_message(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Option<Value>,
        presentation: Option<Value>,
        update: impl FnMut(&mut RuntimeTaskLink),
    ) -> Option<()> {
        self.record_shell_message_if(task_id, turn_id, message, presentation, |_| true, update)
            .unwrap_or_else(log_incremental_task_write_error)
    }

    /// Recheck the target on each generation before committing the input and metadata together.
    pub(super) fn record_shell_message_if(
        &self,
        task_id: &str,
        turn_id: &str,
        message: Option<Value>,
        presentation: Option<Value>,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        mut update: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: None,
                turn_id,
                guard: &guard,
                message,
                allow_duplicate_message: false,
                revision: None,
                presentation,
                native_prompt: None,
                terminal_status: None,
            },
            |task| {
                update(task);
                (false, None)
            },
            |_| (),
        )
    }

    #[cfg(test)]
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
        handoff: Option<HandoffWrite<'_>>,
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
                allow_duplicate_message: false,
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
            |_| (),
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
            || source_session_id.trim().is_empty()
            || replacement_session["runtimeTaskId"] != task_id
            || replacement_session["agent"] != "ClaudeCode"
            || replacement_session["sessionId"]
                .as_str()
                .is_none_or(|id| id.trim().is_empty() || id == source_session_id)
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
                allow_duplicate_message: false,
                revision: Some(RevisionInput {
                    source_turn_id,
                    source_session_id,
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
            |_| (),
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
        update: impl FnMut(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.update_task_metadata_with_handoff(task_id, None, guard, update, |_| ())
    }

    fn update_task_metadata_with_handoff(
        &self,
        task_id: &str,
        handoff: Option<HandoffWrite<'_>>,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        mut update: impl FnMut(&mut RuntimeTaskLink),
        committed: impl FnOnce(&RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff,
                turn_id: "",
                guard: &guard,
                message: None,
                allow_duplicate_message: false,
                revision: None,
                presentation: None,
                native_prompt: None,
                terminal_status: None,
            },
            |task| {
                update(task);
                (false, None)
            },
            committed,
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
        self.try_settle_task_when(task_id, |_| true, update, committed)
            .unwrap_or_else(log_incremental_task_write_error)
    }

    pub(super) fn try_settle_task_when(
        &self,
        task_id: &str,
        guard: impl Fn(&RuntimeTaskLink) -> bool,
        update: impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: impl FnOnce(),
    ) -> io::Result<Option<()>> {
        self.write_task_rows_incrementally_result(
            task_id,
            PendingTurnWrite {
                handoff: None,
                turn_id: "",
                guard: &guard,
                message: None,
                allow_duplicate_message: false,
                revision: None,
                presentation: None,
                native_prompt: None,
                terminal_status: None,
            },
            update,
            |_| committed(),
        )
    }

    fn write_task_rows_incrementally_result(
        &self,
        task_id: &str,
        mut turn_write: PendingTurnWrite<'_>,
        mut update: impl FnMut(&mut RuntimeTaskLink) -> (bool, Option<String>),
        committed: impl FnOnce(&RuntimeTaskLink),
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
                allow_duplicate_message,
                presentation,
                ..
            } = turn_write;
            let accepted = std::cell::Cell::new(false);
            let delta = std::cell::RefCell::new(AttachmentDelta::default());
            return Ok(self
                .update_task_indexed(
                    task_id,
                    |task, _| {
                        if !guard(task) {
                            return;
                        }
                        accepted.set(true);
                        let duplicate_message = allow_duplicate_message
                            && message
                                .as_ref()
                                .and_then(|row| row.get_str("id"))
                                .is_some_and(|id| {
                                    task.runtime_handle["messages"]
                                        .as_array()
                                        .is_some_and(|rows| {
                                            rows.iter().any(|row| {
                                                row.get_str("id") == Some(id)
                                            })
                                        })
                                });
                        let (clear_messages, role_receipt) = update(task);
                        if clear_messages && !duplicate_message {
                            super::runtime_handle_messages::clear_runtime_handle_messages(task);
                            if task.runtime_handle.get("messages").is_none() {
                                delta.borrow_mut().clear_messages = true;
                            }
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
                            let entry = presentation.clone();
                            if let Some(ordinal) = super::runtime_handle_messages::upsert_runtime_handle_user_message_presentation(
                                &mut task.runtime_handle,
                                presentation,
                            ) {
                                delta.borrow_mut().presentation = Some((ordinal, entry));
                            }
                        }
                        if !duplicate_message {
                            if let Some(message) = message {
                                let entry = message.clone();
                                super::runtime_handle_messages::append_runtime_handle_message(
                                    &mut task.runtime_handle,
                                    message,
                                );
                                if let Some(ordinal) = task.runtime_handle["messages"]
                                    .as_array()
                                    .and_then(|rows| rows.len().checked_sub(1))
                                {
                                    delta.borrow_mut().message = Some((ordinal, entry));
                                }
                            }
                        }
                    },
                    true,
                    TaskMutation::Incremental(&delta),
                    |task| {
                        if accepted.get() {
                            committed(task);
                        }
                    },
                )
                .filter(|_| accepted.get()));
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
        committed: &mut Option<impl FnOnce(&RuntimeTaskLink)>,
    ) -> io::Result<Option<()>> {
        let PendingTurnWrite {
            handoff,
            turn_id,
            guard,
            message,
            allow_duplicate_message,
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
        // The callback cannot mutate the detached rows. Preserve the index on a
        // rejected write, and check the single replaced row on successful commit.
        let Some(task) = index.tasks.transcript_mut(task_id) else {
            return Ok(None);
        };
        if !guard(task) {
            return Ok(None);
        }
        let codex_route = matches!(handoff, Some(HandoffWrite::CodexRoute { .. }));
        let handoff = if let Some(HandoffWrite::CodexRoute { thread, launch }) = *handoff {
            let same = task.thread_id.as_deref() == Some(thread);
            if !same && !self.frozen_codex_threads(&[thread])?.is_empty() {
                return Ok(None);
            }
            if let Some((segment, token)) = launch.filter(|_| same) {
                let state = sqlite
                    .lock()
                    .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
                if !state
                    .database
                    .matches_codex_route(task_id, segment, token, thread)?
                {
                    return Ok(None);
                }
            }
            if same && task.runtime_handle.get(PENDING_ISSUE_START).is_none() {
                // Route registration also runs after settlement. Only the temporary
                // local echo can need cleanup now, never the portable SQLite rows.
                if let Some(messages) = task
                    .runtime_handle
                    .as_object_mut()
                    .and_then(|h| h.remove("messages"))
                {
                    let attachments = index
                        .tasks
                        .clear_attachment_source(task_id, attachment_index::MESSAGE_SOURCE);
                    let active = index
                        .presentation_indexes
                        .get_mut(task_id)
                        .expect("Loaded task has a presentation index")
                        .clear_active();
                    drop(index);
                    drop(_writer);
                    drop((messages, active, attachments));
                }
                return Ok(Some(()));
            }
            launch.map(|(segment, token)| HandoffWrite::Launch { segment, token })
        } else {
            *handoff
        };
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
        let original_non_object =
            (!task.runtime_handle.is_object()).then(|| task.runtime_handle.clone());
        if original_non_object.is_some() {
            task.runtime_handle = Value::Object(serde_json::Map::new());
        }
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return Ok(None);
        };
        let mut messages = handle.remove("messages");
        let presentations = handle.remove("userMessagePresentations");
        let mut native_snapshot = handle.remove("transcriptSnapshotMessages");
        let mut completed_transcript = handle.remove("completedTranscriptMessages");
        let mut history_evidence_thread = handle.remove("providerHistoryThreadId");
        let mut assistant_tail = handle.remove("completedTranscriptAssistantTail");
        let assistant_tail_message_id = handle.remove("completedTranscriptAssistantTailMessageId");
        let assistant_tail_is_latest = handle.remove("completedTranscriptAssistantTailIsLatest");
        let presentation_count = presentations
            .as_ref()
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let mut next = task.clone();
        next.task_list_connection_events = Default::default();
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
        let sqlite_clear_messages =
            clear_messages && matches!(next.runtime.as_str(), "claude_code" | "acp");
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
        let existing_tail_if_kept = messages
            .as_ref()
            .and_then(Value::as_array)
            .and_then(|messages| messages.last());
        let existing_tail_message = existing_tail_if_kept.filter(|_| !clear_messages);
        let latest_message = message.as_ref().or(existing_tail_message);
        metadata.local_execution =
            PersistedLocalExecution::from_runtime_with_latest_message(&next, latest_message);
        let fallback_local_execution = (*allow_duplicate_message && message.is_some()).then(|| {
            PersistedLocalExecution::from_runtime_with_latest_message(&next, existing_tail_if_kept)
        });
        let turn = message.as_ref().and_then(|message| {
            message["id"]
                .as_str()
                .map(|operation| (operation, *turn_id, message))
        });
        let mut retired_prompts = Vec::new();
        let removed_workspaces: Vec<String> = if task.workspace_path != next.workspace_path
            || task.runtime_workspace_roots != next.runtime_workspace_roots
            || task.managed_worktree_paths != next.managed_worktree_paths
        {
            let next_keys: HashSet<String> = task_workspace(&next).0.into_iter().collect();
            task_workspace(task)
                .0
                .into_iter()
                .filter(|key| !next_keys.contains(key))
                .collect()
        } else {
            Vec::new()
        };
        let written = if let Err(error) = binding {
            Err(error)
        } else if changed
            || role_receipt.is_some()
            || handoff.is_some()
            || !removed_workspaces.is_empty()
        {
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
                            handoff,
                            turn,
                            revision: revision.as_ref().map(|revision| sqlite::TurnRevision {
                                retired: Some(&mut retired_prompts),
                                source_turn_id: revision.source_turn_id,
                                source_session_id: revision.source_session_id,
                                user: &revision.user,
                            }),
                            presentation: presentation
                                .as_ref()
                                .map(|value| (value, presentation_count)),
                            clear_messages: sqlite_clear_messages,
                            allow_duplicate_message: *allow_duplicate_message,
                            fallback_local_execution: fallback_local_execution
                                .as_ref()
                                .map(Option::as_ref),
                            role_receipt: role_receipt.as_deref(),
                            removed_workspaces: &removed_workspaces,
                            terminal_status: *terminal_status,
                            changed: changed || !removed_workspaces.is_empty(),
                        },
                    )
                })
        } else {
            Ok(Some((None, false, false)))
        };
        match written {
            Ok(Some((presentation_index, message_written, cleared_in_sqlite))) => {
                let apply_clear = clear_messages
                    && (!*allow_duplicate_message || message_written || cleared_in_sqlite);
                if let (Some(prompt), Some(original)) = (native_prompt, selected_prompt) {
                    let row = presentation.as_ref().unwrap_or(original);
                    next.runtime_handle["userMessagePresentations"] =
                        Value::Array(vec![row.clone()]);
                    (prompt.snapshot)(&next);
                }
                // Drop the old thread's detached caches outside the shared locks.
                let retired_echo = codex_route.then(|| messages.take());
                let retired_thread = (codex_route && next.thread_id != task.thread_id).then(|| {
                    (
                        completed_transcript.take(),
                        native_snapshot.take(),
                        history_evidence_thread.take(),
                        assistant_tail.take(),
                    )
                });
                if let Some(completed) = completed_transcript.filter(|_| {
                    revision.is_none()
                        && next.runtime_handle.get("completedTranscriptThreadId")
                            == task.runtime_handle.get("completedTranscriptThreadId")
                }) {
                    next.runtime_handle["completedTranscriptMessages"] = completed;
                }
                if let Some(snapshot) = native_snapshot.filter(|_| {
                    revision.is_none()
                        && next.runtime_handle.get("transcriptSnapshotThreadId")
                            == task.runtime_handle.get("transcriptSnapshotThreadId")
                }) {
                    next.runtime_handle["transcriptSnapshotMessages"] = snapshot;
                }
                if revision.is_none() && next.thread_id == task.thread_id {
                    if let Some(evidence) = history_evidence_thread {
                        next.runtime_handle["providerHistoryThreadId"] = evidence;
                    }
                    if let Some(tail) = assistant_tail {
                        next.runtime_handle["completedTranscriptAssistantTail"] = tail;
                    }
                    if let Some(message_id) = assistant_tail_message_id {
                        next.runtime_handle["completedTranscriptAssistantTailMessageId"] =
                            message_id;
                    }
                    if let Some(is_latest) = assistant_tail_is_latest {
                        next.runtime_handle["completedTranscriptAssistantTailIsLatest"] = is_latest;
                    }
                }
                // A message-only write keeps the subscription keys in place.
                // Never carry the cached public response across a task replacement.
                let slots = if metadata_changed {
                    None
                } else {
                    task.task_list_connection_events
                        .slots
                        .get()
                        .cloned()
                        .flatten()
                };
                let mut attachments = index.tasks.take_attachments(task_id);
                if let Some(presentations) = presentations {
                    next.runtime_handle["userMessagePresentations"] = presentations;
                } else {
                    attachments.clear_source(attachment_index::PRESENTATION_SOURCE);
                }
                let positions = index
                    .presentation_indexes
                    .get_mut(task_id)
                    .expect("Loaded task has a presentation index");
                for ordinal in retired_prompts {
                    positions.retire_revision(&mut next.runtime_handle, ordinal);
                }
                if let (Some(presentation), Some(ordinal)) =
                    (presentation.take(), presentation_index)
                {
                    record_indexed_presentation(
                        &mut next.runtime_handle,
                        positions,
                        &mut attachments,
                        ordinal,
                        presentation,
                    );
                }
                let retired_active = (apply_clear || codex_route || revision.is_some())
                    .then(|| positions.clear_active());
                let retired_attachments = if let Some(messages) = messages.filter(|_| !apply_clear)
                {
                    next.runtime_handle["messages"] = messages;
                    None
                } else {
                    Some(attachments.clear_source(attachment_index::MESSAGE_SOURCE))
                };
                if let Some(revision) = revision.take() {
                    if next.handoff_count > 0 {
                        if let Some(messages) = next.runtime_handle["messages"].as_array_mut() {
                            while messages
                                .last()
                                .is_some_and(|m| m["turnId"] == revision.source_turn_id)
                            {
                                messages.pop();
                                attachments.set_entry(
                                    attachment_index::MESSAGE_SOURCE,
                                    messages.len(),
                                    &Value::Null,
                                );
                            }
                        }
                    }
                    let ordinal = next.runtime_handle["messages"]
                        .as_array()
                        .map_or(0, Vec::len);
                    attachments.set_entry(
                        attachment_index::MESSAGE_SOURCE,
                        ordinal,
                        &revision.user,
                    );
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut next.runtime_handle,
                        revision.user,
                    );
                }
                if message_written {
                    if let Some(message) = message.take() {
                        let ordinal = next
                            .runtime_handle
                            .get_array("messages")
                            .map_or(0, Vec::len);
                        attachments.set_entry(attachment_index::MESSAGE_SOURCE, ordinal, &message);
                        super::runtime_handle_messages::append_runtime_handle_message(
                            &mut next.runtime_handle,
                            message,
                        );
                    }
                }
                let observation = lifecycle_changed
                    .then(|| super::stand_in_telemetry::snapshot(&next))
                    .flatten();
                index.replace_task_with_history(
                    next,
                    ClosedHistoryChange::Detect,
                    None,
                    true,
                    Some(attachments),
                    None,
                    None,
                );
                if let Some(slots) = slots {
                    let task = index.tasks.transcript_mut(task_id).expect("replaced task");
                    task.task_list_connection_events.slots = Some(slots).into();
                }
                self.enqueue_stand_in(observation);
                if let Some(committed) = committed.take() {
                    committed(index.tasks.get(task_id).expect("replaced task"));
                }
                drop(index);
                drop(_writer);
                drop((
                    retired_active,
                    retired_echo,
                    retired_thread,
                    retired_attachments,
                ));
                self.flush_stand_in();
                Ok(Some(()))
            }
            result => {
                if let Some(original) = original_non_object {
                    task.runtime_handle = original;
                } else {
                    if let Some(completed) = completed_transcript {
                        task.runtime_handle["completedTranscriptMessages"] = completed;
                    }
                    if let Some(snapshot) = native_snapshot {
                        task.runtime_handle["transcriptSnapshotMessages"] = snapshot;
                    }
                    if let Some(evidence) = history_evidence_thread {
                        task.runtime_handle["providerHistoryThreadId"] = evidence;
                    }
                    if let Some(tail) = assistant_tail {
                        task.runtime_handle["completedTranscriptAssistantTail"] = tail;
                    }
                    if let Some(message_id) = assistant_tail_message_id {
                        task.runtime_handle["completedTranscriptAssistantTailMessageId"] =
                            message_id;
                    }
                    if let Some(is_latest) = assistant_tail_is_latest {
                        task.runtime_handle["completedTranscriptAssistantTailIsLatest"] = is_latest;
                    }
                    if let Some(presentations) = presentations {
                        task.runtime_handle["userMessagePresentations"] = presentations;
                    }
                    if let Some(messages) = messages {
                        task.runtime_handle["messages"] = messages;
                    }
                }
                result?;
                if revision.is_some() || matches!(handoff, Some(HandoffWrite::Launch { .. })) {
                    return Ok(None);
                }
                if let Some(committed) = committed.take() {
                    committed(task);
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

    #[cfg(test)]
    pub(super) fn try_update_task_with_transcript(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.try_update_task_matching(
            local_task_id,
            None,
            |_| true,
            updater,
            ClosedHistoryChange::Detect,
            None,
            TranscriptAccess::Full,
            Clone::clone,
        )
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
            TranscriptAccess::Detached,
            Clone::clone,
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
            TranscriptAccess::Detached,
            Clone::clone,
        )
    }

    /// Persist metadata with the same compare-and-write and rollback as a full
    /// update, without copying the transcript back to a caller that only needs an ACK.
    pub(super) fn try_update_task_metadata_when(
        &self,
        local_task_id: &str,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<()>> {
        self.try_update_task_matching(
            local_task_id,
            None,
            matches,
            updater,
            ClosedHistoryChange::Detect,
            None,
            TranscriptAccess::Detached,
            |_| (),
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
            TranscriptAccess::Detached,
            Clone::clone,
        )
    }

    pub(super) fn try_update_task_segments(
        &self,
        local_task_id: &str,
        change: ClosedHistoryChange<'_>,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
    ) -> io::Result<Option<RuntimeTaskLink>> {
        let access = if matches!(change, ClosedHistoryChange::Retire) {
            TranscriptAccess::PresentationsOnly
        } else {
            TranscriptAccess::ClearMessagesOnly
        };
        self.try_update_task_matching(
            local_task_id,
            None,
            matches,
            updater,
            change,
            None,
            access,
            Clone::clone,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn try_update_task_matching<T>(
        &self,
        local_task_id: &str,
        issue_identity: Option<&str>,
        matches: impl FnOnce(&RuntimeTaskLink) -> bool,
        updater: impl FnOnce(&mut RuntimeTaskLink),
        change: ClosedHistoryChange<'_>,
        native_child: Option<&str>,
        transcript_access: TranscriptAccess,
        snapshot: fn(&RuntimeTaskLink) -> T,
    ) -> io::Result<Option<T>> {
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
        let had_messages = link.runtime_handle.get("messages").is_some();
        let (mut detached_messages, mut detached_presentations) = match transcript_access {
            TranscriptAccess::Detached => {
                let link_mut = index
                    .tasks
                    .get_mut_preserving_attachments(local_task_id)
                    .expect("task still indexed");
                detach_transcript_fields(&mut link_mut.runtime_handle)
            }
            TranscriptAccess::ClearMessagesOnly => {
                let link_mut = index
                    .tasks
                    .get_mut_preserving_attachments(local_task_id)
                    .expect("task still indexed");
                let presentations = link_mut
                    .runtime_handle
                    .as_object_mut()
                    .and_then(|handle| handle.remove("userMessagePresentations"));
                (None, presentations)
            }
            TranscriptAccess::PresentationsOnly => {
                let link_mut = index
                    .tasks
                    .get_mut_preserving_attachments(local_task_id)
                    .expect("task still indexed");
                let messages = link_mut
                    .runtime_handle
                    .as_object_mut()
                    .and_then(|handle| handle.remove("messages"));
                (messages, None)
            }
            TranscriptAccess::Full => (None, None),
        };
        let link = index.tasks.get(local_task_id).expect("task still indexed");
        let mut updated = link.clone();
        let previous_workspace = task_workspace(&updated);
        let before = MetadataSnapshot::capture(&updated);
        updater(&mut updated);
        before.advance(&mut updated);
        let messages_written = match transcript_access {
            TranscriptAccess::Detached | TranscriptAccess::PresentationsOnly => {
                updated.runtime_handle.get("messages").is_some()
            }
            TranscriptAccess::ClearMessagesOnly => false,
            TranscriptAccess::Full => true,
        };
        let cleared_messages = transcript_access == TranscriptAccess::ClearMessagesOnly
            && had_messages
            && updated.runtime_handle.get("messages").is_none();
        let presentations_written = match transcript_access {
            TranscriptAccess::Detached | TranscriptAccess::ClearMessagesOnly => updated
                .runtime_handle
                .get("userMessagePresentations")
                .is_some(),
            TranscriptAccess::PresentationsOnly | TranscriptAccess::Full => true,
        };
        let runtime_changed = updated.runtime != link.runtime;
        let segment_changed = updated.active_segment_id != link.active_segment_id;
        let task_id_changed = updated.local_task_id != link.local_task_id;
        let metadata_only = !messages_written
            && !cleared_messages
            && !presentations_written
            && !runtime_changed
            && !segment_changed
            && !task_id_changed;

        if self.sqlite.is_some() && metadata_only {
            let write = self.write_task_metadata_row(link, &updated, detached_messages.as_ref());
            let target = if write.is_ok() {
                &mut updated
            } else {
                index
                    .tasks
                    .get_mut_preserving_attachments(local_task_id)
                    .expect("task still indexed")
            };
            attach_transcript_field(&mut target.runtime_handle, "messages", detached_messages);
            attach_transcript_field(
                &mut target.runtime_handle,
                "userMessagePresentations",
                detached_presentations,
            );
            write?;
            let attachments = index.tasks.take_attachments(local_task_id);
            let result = snapshot(&updated);
            index.replace_task_with_history(
                updated,
                change,
                native_child,
                true,
                Some(attachments),
                None,
                None,
            );
            return Ok(Some(result));
        }

        if !messages_written {
            if let Some(messages) = detached_messages.as_ref() {
                attach_transcript_field(
                    &mut updated.runtime_handle,
                    "messages",
                    Some(messages.clone()),
                );
            }
        }
        if !presentations_written {
            if let Some(presentations) = detached_presentations.as_ref() {
                attach_transcript_field(
                    &mut updated.runtime_handle,
                    "userMessagePresentations",
                    Some(presentations.clone()),
                );
            }
        }
        {
            let link_mut = index
                .tasks
                .get_mut_preserving_attachments(local_task_id)
                .expect("task still indexed");
            attach_transcript_field(
                &mut link_mut.runtime_handle,
                "messages",
                detached_messages.take(),
            );
            attach_transcript_field(
                &mut link_mut.runtime_handle,
                "userMessagePresentations",
                detached_presentations.take(),
            );
        }
        if self.sqlite.is_some() {
            let link = index.tasks.get(local_task_id).expect("task still indexed");
            let changes = self.write_task_rows(Some(link), Some(&updated))?;
            let attachments = if transcript_access == TranscriptAccess::Full {
                None
            } else {
                let mut attachments = index.tasks.take_attachments(local_task_id);
                if cleared_messages {
                    attachments.clear_source(attachment_index::MESSAGE_SOURCE);
                } else if messages_written {
                    attachments
                        .replace_source(attachment_index::MESSAGE_SOURCE, &updated.runtime_handle);
                }
                for &ordinal in &changes {
                    attachments.set_entry(
                        attachment_index::PRESENTATION_SOURCE,
                        ordinal,
                        &updated.runtime_handle["userMessagePresentations"][ordinal],
                    );
                }
                Some(attachments)
            };
            let result = snapshot(&updated);
            let retired =
                index.replace_written_task(updated, changes, change, native_child, attachments);
            drop(index);
            drop(_write_guard);
            drop(retired);
            return Ok(Some(result));
        }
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
        // Swap only the link during atomic serialization so derived indexes are untouched.
        let previous = index
            .tasks
            .swap_link(local_task_id.to_owned(), updated)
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
                index.tasks.swap_link(local_task_id.to_owned(), previous);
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
        let updated = index
            .tasks
            .swap_link(local_task_id.to_owned(), previous)
            .expect("task still indexed");
        let attachments = if transcript_access == TranscriptAccess::Full {
            None
        } else {
            let mut attachments = index.tasks.take_attachments(local_task_id);
            if cleared_messages {
                attachments.clear_source(attachment_index::MESSAGE_SOURCE);
            } else if messages_written {
                attachments
                    .replace_source(attachment_index::MESSAGE_SOURCE, &updated.runtime_handle);
            }
            if presentations_written {
                attachments.replace_source(
                    attachment_index::PRESENTATION_SOURCE,
                    &updated.runtime_handle,
                );
            }
            Some(attachments)
        };
        let result = snapshot(&updated);
        index.replace_task_with_history(
            updated,
            change,
            native_child,
            metadata_only,
            attachments,
            None,
            None,
        );
        drop(index);
        *self.last_written_payload.lock().map_err(|_| poisoned())? = Some(payload);
        self.update_index_signature();
        Ok(Some(result))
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
        let mut retired = RetiredTranscripts::default();
        if local_task_id != new_local_task_id {
            index.remove_task(local_task_id)?;
            index.release_stale_collaboration_round_members(
                local_task_id,
                Instant::now(),
                &mut retired,
            );
            if self.sqlite.is_none() {
                index
                    .workspace_last_unlinked
                    .insert(task_unlink_key(local_task_id), current_time_ms());
            }
        }
        let updated = task.clone();
        index.insert_task(task);
        drop(index);
        drop(retired);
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

    #[cfg(test)]
    pub(super) fn transcript_cache_stats(&self) -> transcript_cache::TranscriptCacheStats {
        self.index
            .lock()
            .expect("Runtime index lock is poisoned")
            .transcript_cache
            .stats()
    }

    pub(super) fn evict_idle_transcript_caches(&self) {
        self.evict_transcript_caches_at(Instant::now());
    }

    pub(super) fn evict_transcript_caches_at(&self, now: Instant) {
        let mut retired = RetiredTranscripts::default();
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        index.enforce_transcript_cache_budgets(now, &mut retired);
        drop(index);
        drop(retired);
    }

    pub(super) fn set_transcript_snapshot_messages(
        &self,
        local_task_id: &str,
        thread_id: &str,
        messages: Vec<Value>,
        before_cursor: Option<String>,
        after_cursor: Option<String>,
        measured_bytes: usize,
    ) {
        let mut retired = RetiredTranscripts::default();
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        let now = Instant::now();
        let pinned_by_consumer =
            index.track_pending_collaboration_round_consumer_by_id(local_task_id);
        if let Some(task) = index.tasks.transcript_mut(local_task_id) {
            if task.thread_id.as_deref() == Some(thread_id) {
                super::runtime_handle_messages::set_transcript_snapshot_messages(
                    &mut task.runtime_handle,
                    thread_id,
                    messages,
                    before_cursor,
                    after_cursor,
                );
                let RuntimeWorkIndex {
                    tasks,
                    transcript_cache,
                    ..
                } = &mut *index;
                if let Some(task_ref) = tasks.get(local_task_id) {
                    transcript_cache.sync_snapshot(
                        task_ref,
                        Some(measured_bytes),
                        pinned_by_consumer,
                        now,
                    );
                }
                index.enforce_transcript_cache_budgets(now, &mut retired);
            }
        }
        drop(index);
        drop(retired);
    }

    pub(super) fn record_evicted_transcript_snapshot(
        &self,
        local_task_id: &str,
        thread_id: &str,
        assistant_tail: Option<String>,
    ) {
        let mut retired = RetiredTranscripts::default();
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        let pinned_by_consumer =
            index.has_pending_collaboration_round_consumer_by_id(local_task_id);
        if let Some(task) = index.tasks.transcript_mut(local_task_id) {
            if !pinned_by_consumer
                && task.thread_id.as_deref() == Some(thread_id)
                && transcript_cache::task_can_evict_transcript_cache(task)
            {
                if !task.runtime_handle.is_object() {
                    task.runtime_handle = Value::Object(serde_json::Map::new());
                }
                if let Some(handle) = task.runtime_handle.as_object_mut() {
                    if let Some(Value::Array(old)) = handle.remove("transcriptSnapshotMessages") {
                        retired.values.extend(old);
                    }
                    handle.remove("transcriptSnapshotThreadId");
                    handle.remove("transcriptSnapshotPagination");
                    transcript_cache::record_evicted_history_metadata(
                        handle,
                        thread_id,
                        assistant_tail,
                    );
                }
                index.transcript_cache.forget_snapshot(local_task_id);
            }
        }
        drop(index);
        drop(retired);
    }

    // A notification only appends completed output. Platform settlement also edits input
    // history and must keep using the general mutation path below.
    pub(super) fn record_completed_codex_output(
        &self,
        task: &str,
        completed_at: i64,
        thread: &str,
        messages: Vec<Value>,
        merge: impl Fn(&mut Value, &Value),
    ) {
        self.update_task_indexed_with_preserve(
            task,
            |link, commands, preserve_cache| {
                link.updated_at = link.updated_at.max(completed_at);
                commands.append(link, thread, messages, preserve_cache, merge);
            },
            true,
            TaskMutation::PreserveAttachments,
            || (),
            |_| (),
        );
    }

    pub(super) fn append_completed_codex_messages<T>(
        &self,
        task: &str,
        update: impl FnOnce(&mut RuntimeTaskLink) -> (bool, Option<Value>, Option<(String, Vec<Value>)>),
        merge: impl Fn(&mut Value, &Value),
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        let delta = std::cell::RefCell::new(AttachmentDelta::default());
        self.update_task_indexed_with_preserve(
            task,
            |task, commands, preserve_cache| {
                let (clear_messages, appended_message, completed) = update(task);
                if clear_messages {
                    super::runtime_handle_messages::clear_runtime_handle_messages(task);
                    if task.runtime_handle.get("messages").is_none() {
                        delta.borrow_mut().clear_messages = true;
                    }
                }
                if let Some(message) = appended_message {
                    let entry = message.clone();
                    super::runtime_handle_messages::append_runtime_handle_message(
                        &mut task.runtime_handle,
                        message,
                    );
                    if let Some(ordinal) = task.runtime_handle["messages"]
                        .as_array()
                        .and_then(|rows| rows.len().checked_sub(1))
                    {
                        delta.borrow_mut().message = Some((ordinal, entry));
                    }
                }
                if let Some((thread, messages)) = completed {
                    commands.append(task, &thread, messages, preserve_cache, merge);
                }
            },
            true,
            TaskMutation::Incremental(&delta),
            || (),
            snapshot,
        )
    }

    pub(super) fn update_completed_codex_command(
        &self,
        task: &str,
        command: &str,
        update: impl FnMut(&mut serde_json::Map<String, Value>) -> isize,
    ) {
        self.refresh_index_from_disk_if_changed();
        if self.persistence_unavailable {
            return;
        }
        let mut retired = RetiredTranscripts::default();
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        let now = Instant::now();
        let pinned_by_consumer = index.track_pending_collaboration_round_consumer_by_id(task);
        {
            let RuntimeWorkIndex {
                tasks,
                background_commands,
                transcript_cache,
                ..
            } = &mut *index;
            tasks.update_completed_command(
                background_commands,
                task,
                command,
                pinned_by_consumer,
                update,
            );
            if let Some(link) = tasks.get(task) {
                transcript_cache.sync_completed_preserving_recency(
                    link,
                    background_commands,
                    pinned_by_consumer,
                    now,
                );
            }
            background_commands.drain_retired(&mut retired.values);
        }
        index.enforce_transcript_cache_budgets(now, &mut retired);
        drop(index);
        drop(retired);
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
            TaskMutation::Metadata,
            snapshot,
        )
    }

    fn update_task_indexed<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink, &mut BackgroundCommands),
        persist: bool,
        mutation: TaskMutation<'_>,
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.update_task_indexed_with_preserve(
            local_task_id,
            |task, commands, _| updater(task, commands),
            persist,
            mutation,
            || (),
            snapshot,
        )
    }

    fn update_task_indexed_with_lock_hook<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink, &mut BackgroundCommands),
        persist: bool,
        mutation: TaskMutation<'_>,
        on_locked: impl FnOnce(),
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.update_task_indexed_with_preserve(
            local_task_id,
            |task, commands, _| updater(task, commands),
            persist,
            mutation,
            on_locked,
            snapshot,
        )
    }

    fn update_task_indexed_with_preserve<T>(
        &self,
        local_task_id: &str,
        updater: impl FnOnce(&mut RuntimeTaskLink, &mut BackgroundCommands, bool),
        persist: bool,
        mutation: TaskMutation<'_>,
        on_locked: impl FnOnce(),
        snapshot: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Option<T> {
        let _writer = if persist {
            self.sqlite_writer().ok()?
        } else {
            None
        };
        self.refresh_index_from_disk_if_changed();
        let mut retired = RetiredTranscripts::default();
        let mut index = self.index.lock().ok()?;
        on_locked();
        let preserve_cache_before =
            index.has_pending_collaboration_round_consumer_by_id(local_task_id);
        let index_presentations = index.legacy_presentation_ids.is_some();
        let RuntimeWorkIndex {
            tasks,
            presentation_indexes,
            background_commands,
            pending_side_inputs,
            closed_catalog_threads,
            ..
        } = &mut *index;
        let task = tasks.get_mut_preserving_attachments(local_task_id)?;
        if self.persistence_unavailable {
            return None;
        }
        let had_messages = task.runtime_handle.get("messages").is_some();
        let (mut detached_messages, mut detached_presentations) = match mutation {
            TaskMutation::Metadata | TaskMutation::PreserveAttachments => {
                detach_transcript_fields(&mut task.runtime_handle)
            }
            TaskMutation::MayBindThread => {
                let presentations = task
                    .runtime_handle
                    .as_object_mut()
                    .and_then(|handle| handle.remove("userMessagePresentations"));
                (None, presentations)
            }
            TaskMutation::PresentationsOnly => {
                let messages = task
                    .runtime_handle
                    .as_object_mut()
                    .and_then(|handle| handle.remove("messages"));
                (messages, None)
            }
            TaskMutation::WithTranscript | TaskMutation::Incremental(_) => (None, None),
        };
        let previous = self.sqlite.is_some().then(|| task.clone());
        let previous_workspace = task_workspace(task);
        let previous_history_position = history_tasks::position(task);
        let previous_work = assistant_work::position(task);
        let previous_assistant = active_assistant(task);
        let previous_role_child = RoleChildKey::position(task);
        let previous_assignment = AssignmentTaskKey::from_task(task);
        let previous_pending = assignment_tasks::pending_scope(task);
        let previous_native_ids = native_task_ids(task);
        let previous_closed_sessions = matches!(mutation, TaskMutation::MayBindThread)
            .then(|| task.runtime_handle.get(SESSIONS_KEY).cloned());
        let previous_handoff = personal_pipeline_handoffs::updated_at(task);
        let previous_result = pending_stand_in_result_at(task);
        let previous_collaboration_round = collaboration_rounds::active_round_id(task);
        let before = MetadataSnapshot::capture(task);
        let revision_before = task
            .execution_state
            .as_ref()
            .map(|state| state.revision.clone());
        let updated_at_before = task.updated_at;
        let lifecycle_before = task_lifecycle(task);
        updater(task, background_commands, preserve_cache_before);
        issue_wakeups::index_receipts(&mut task.runtime_handle);
        let messages_written = matches!(
            mutation,
            TaskMutation::Metadata
                | TaskMutation::PreserveAttachments
                | TaskMutation::PresentationsOnly
        ) && task.runtime_handle.get("messages").is_some();
        let cleared_messages = matches!(mutation, TaskMutation::MayBindThread)
            && had_messages
            && task.runtime_handle.get("messages").is_none();
        let presentations_written = matches!(
            mutation,
            TaskMutation::Metadata
                | TaskMutation::PreserveAttachments
                | TaskMutation::MayBindThread
        ) && task
            .runtime_handle
            .get("userMessagePresentations")
            .is_some();
        let runtime_changed = previous
            .as_ref()
            .is_some_and(|prev| prev.runtime != task.runtime);
        let task_id_changed = previous
            .as_ref()
            .is_some_and(|prev| prev.local_task_id != task.local_task_id);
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
        let metadata_only_sqlite = matches!(
            mutation,
            TaskMutation::Metadata
                | TaskMutation::PreserveAttachments
                | TaskMutation::MayBindThread
        ) && !messages_written
            && !cleared_messages
            && !presentations_written
            && !runtime_changed
            && !task_id_changed;
        if metadata_changed {
            if let Some(mut previous) = previous.filter(|_| persist) {
                let write_result = if metadata_only_sqlite {
                    self.write_task_metadata_row(&previous, task, detached_messages.as_ref())
                        .map(|()| Vec::new())
                } else {
                    if !messages_written {
                        if let Some(messages) = detached_messages.as_ref() {
                            attach_transcript_field(
                                &mut task.runtime_handle,
                                "messages",
                                Some(messages.clone()),
                            );
                        }
                    }
                    if !presentations_written {
                        if let Some(presentations) = detached_presentations.as_ref() {
                            attach_transcript_field(
                                &mut task.runtime_handle,
                                "userMessagePresentations",
                                Some(presentations.clone()),
                            );
                        }
                    }
                    attach_transcript_field(
                        &mut previous.runtime_handle,
                        "messages",
                        detached_messages.take(),
                    );
                    attach_transcript_field(
                        &mut previous.runtime_handle,
                        "userMessagePresentations",
                        detached_presentations.take(),
                    );
                    self.write_task_rows(Some(&previous), Some(task))
                };
                let changed = match write_result {
                    Ok(changes) => changes,
                    Err(error) => {
                        attach_transcript_field(
                            &mut previous.runtime_handle,
                            "messages",
                            detached_messages,
                        );
                        attach_transcript_field(
                            &mut previous.runtime_handle,
                            "userMessagePresentations",
                            detached_presentations,
                        );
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
            } else if presentations_written
                || matches!(
                    mutation,
                    TaskMutation::PresentationsOnly | TaskMutation::WithTranscript
                )
                || matches!(mutation, TaskMutation::Incremental(delta) if delta.borrow().presentation.is_some())
            {
                presentation_indexes
                    .insert(local_task_id.to_owned(), PresentationIndex::build(task));
            }
        }
        // A generic transcript edit can replace a message without changing the length.
        if messages_written
            || cleared_messages
            || runtime_changed
            || matches!(mutation, TaskMutation::WithTranscript)
            || matches!(mutation, TaskMutation::Incremental(delta) if delta.borrow().clear_messages)
        {
            if let Some(positions) = presentation_indexes.get_mut(local_task_id) {
                positions.clear_active();
            }
        }
        if !messages_written {
            attach_transcript_field(&mut task.runtime_handle, "messages", detached_messages);
        }
        if !presentations_written {
            attach_transcript_field(
                &mut task.runtime_handle,
                "userMessagePresentations",
                detached_presentations,
            );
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
        let next_collaboration_round = collaboration_rounds::active_round_id(task);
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
        match mutation {
            TaskMutation::PreserveAttachments => {}
            TaskMutation::Incremental(delta) => {
                let delta = delta.borrow();
                if delta.clear_messages {
                    index
                        .tasks
                        .clear_attachment_source(local_task_id, attachment_index::MESSAGE_SOURCE);
                }
                if let Some((ordinal, entry)) = &delta.presentation {
                    index.tasks.set_attachment_entry(
                        local_task_id,
                        attachment_index::PRESENTATION_SOURCE,
                        *ordinal,
                        entry,
                    );
                }
                if let Some((ordinal, entry)) = &delta.message {
                    index.tasks.set_attachment_entry(
                        local_task_id,
                        attachment_index::MESSAGE_SOURCE,
                        *ordinal,
                        entry,
                    );
                }
            }
            TaskMutation::WithTranscript => index.tasks.sync_attachments(local_task_id),
            TaskMutation::PresentationsOnly => {
                if messages_written {
                    index
                        .tasks
                        .sync_attachment_source(local_task_id, attachment_index::MESSAGE_SOURCE);
                }
                index
                    .tasks
                    .sync_attachment_source(local_task_id, attachment_index::PRESENTATION_SOURCE);
            }
            TaskMutation::MayBindThread => {
                if cleared_messages {
                    index
                        .tasks
                        .clear_attachment_source(local_task_id, attachment_index::MESSAGE_SOURCE);
                }
                if presentations_written {
                    index.tasks.sync_attachment_source(
                        local_task_id,
                        attachment_index::PRESENTATION_SOURCE,
                    );
                }
            }
            TaskMutation::Metadata => {
                if messages_written {
                    index
                        .tasks
                        .sync_attachment_source(local_task_id, attachment_index::MESSAGE_SOURCE);
                }
                if presentations_written {
                    index.tasks.sync_attachment_source(
                        local_task_id,
                        attachment_index::PRESENTATION_SOURCE,
                    );
                }
            }
        }
        index
            .assistant_work
            .update(local_task_id, previous_work, work);
        index.update_active_assistant(local_task_id, previous_assistant, assistant);
        index.update_supervised_task(local_task_id, supervised);
        index.update_issue_publications(local_task_id, pending_publication);
        index.update_stand_in_result(local_task_id, previous_result, pending_result);
        index.update_collaboration_round(local_task_id, pending_round);
        let now = Instant::now();
        if previous_collaboration_round != next_collaboration_round {
            index.release_stale_collaboration_round_members(local_task_id, now, &mut retired);
        }
        index.update_personal_pipeline_handoff(local_task_id, previous_handoff, handoff);
        index.update_pending_assignment_state(local_task_id, previous_pending, pending_assignment);
        index.update_native_tasks(local_task_id, previous_native_ids, native_ids);
        index.update_workspace_task(local_task_id, Some(previous_workspace), workspace);
        index
            .history_tasks
            .update(local_task_id, previous_history_position, history_position);
        let pinned_by_consumer =
            index.track_pending_collaboration_round_consumer_by_id(local_task_id);
        let status_archived = {
            let RuntimeWorkIndex {
                tasks,
                background_commands,
                transcript_cache,
                ..
            } = &mut *index;
            if let Some(task) = tasks.transcript_mut(local_task_id) {
                background_commands.trim_task(task, pinned_by_consumer);
            }
            background_commands.drain_retired(&mut retired.values);
            if let Some(task) = tasks.get(local_task_id) {
                if matches!(
                    mutation,
                    TaskMutation::Incremental(_) | TaskMutation::PreserveAttachments
                ) {
                    transcript_cache.sync_completed(
                        task,
                        background_commands,
                        pinned_by_consumer,
                        now,
                    );
                } else {
                    transcript_cache.sync_completed_preserving_recency(
                        task,
                        background_commands,
                        pinned_by_consumer,
                        now,
                    );
                }
                transcript_cache.sync_snapshot_preserving_recency(task, pinned_by_consumer, now);
                task.status == "archived" && !task.running
            } else {
                false
            }
        };
        if status_archived {
            index.evict_task_transcript_caches(local_task_id, &mut retired);
        }
        index.enforce_transcript_cache_budgets(now, &mut retired);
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

    pub(super) fn finish_archived_task_deletion(
        &self,
        original: &RuntimeTaskLink,
        frozen: &[String],
    ) -> io::Result<bool> {
        let id = &original.local_task_id;
        let mut removed = false;
        let legacy = std::cell::Cell::new(HashSet::new());
        self.change_index_when(
            |current| {
                legacy.set(current.legacy_archive_markers(frozen.len() + 2));
                true
            },
            |_| vec![id.clone()],
            RuntimeTaskLink::shell_execution_snapshot,
            |index| {
                if !index.tasks.get(id).is_some_and(|task| {
                    task.thread_id == original.thread_id
                        && task.snapshot_revision == original.snapshot_revision
                        && task.pending_archive_deletion_at == original.pending_archive_deletion_at
                }) {
                    return Ok(false);
                }
                index.remove_task(id);
                let mut retired = RetiredTranscripts::default();
                index.release_stale_collaboration_round_members(id, Instant::now(), &mut retired);
                let now = current_time_ms();
                if self.sqlite.is_none() {
                    index
                        .workspace_last_unlinked
                        .insert(task_unlink_key(id), now);
                }
                // Long-running cleanup may have outlived the bounded catalog
                // history. Publish the final receipts atomically with removal.
                for key in frozen
                    .iter()
                    .chain(std::iter::once(id))
                    .chain(original.thread_id.iter())
                {
                    if !key.trim().is_empty() {
                        index.deleted_archived_task_ids.insert(key.clone(), now);
                    }
                }
                let mut reserved = legacy.take();
                // Favor the finishing task over other markers on a coarse clock.
                for key in std::iter::once(id).chain(original.thread_id.iter()) {
                    if reserved.len() < DELETED_ARCHIVED_TASK_ID_MAX_COUNT {
                        reserved.insert(key.clone());
                    }
                }
                prune_deleted_archived_task_ids(
                    &mut index.deleted_archived_task_ids,
                    now,
                    &reserved,
                );
                removed = true;
                Ok(true)
            },
        )?;
        Ok(removed)
    }

    pub fn delete_task(&self, local_task_id: &str) -> Option<RuntimeTaskLink> {
        let _writer = self.sqlite_writer().ok()?;
        self.refresh_index_from_disk_if_changed();
        let mut index = self.index.lock().ok()?;
        let previous = index.tasks.get(local_task_id)?;
        self.write_task_rows(Some(previous), None).ok()?;
        let mut retired = RetiredTranscripts::default();
        let removed = index.remove_task(local_task_id)?;
        index.release_stale_collaboration_round_members(
            local_task_id,
            Instant::now(),
            &mut retired,
        );
        if self.sqlite.is_none() {
            index
                .workspace_last_unlinked
                .insert(task_unlink_key(local_task_id), current_time_ms());
        }
        drop(index);
        drop(retired);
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
    if current.deleted_archived_task_ids.len() > DELETED_ARCHIVED_TASK_ID_MAX_COUNT {
        let pending = current.legacy_archive_markers(0);
        prune_deleted_archived_task_ids(
            &mut current.deleted_archived_task_ids,
            current_time_ms(),
            &pending,
        );
    }
}

fn serialize_index(index: &mut RuntimeWorkIndex) -> Result<Vec<u8>, serde_json::Error> {
    let cutoff = current_time_ms() - DELETED_ARCHIVED_TASK_ID_TTL_MS;
    index
        .workspace_last_unlinked
        .retain(|_, time| *time >= cutoff);
    let mut deleted_archived_task_ids = index.deleted_archived_task_ids.clone();
    prune_deleted_archived_task_ids(
        &mut deleted_archived_task_ids,
        current_time_ms(),
        &index.legacy_archive_markers(0),
    );
    let mut payload = serde_json::to_vec(&PersistedIndexMetadata {
        version: INDEX_VERSION,
        workspace_last_unlinked: &index.workspace_last_unlinked,
        workspaces: &index.workspaces,
        issue_conversations: &index.issue_conversations,
        identity_conversations: &index.identity_conversations,
        identity_conversation_instances: &index.identity_conversation_instances,
        deleted_issue_wakeups: &index.deleted_issue_wakeups,
        deleted_role_attempts: &index.deleted_role_attempts,
        manager_replies: &index.manager_replies,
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
        manager_replies: Default::default(),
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
    // The task rows have not been loaded yet, so the history limit cannot
    // distinguish pending work from completed deletions at this point.
    ids.retain(|id, at| archived_task_tombstone_is_current(id, *at, now_ms));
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

fn prune_deleted_archived_task_ids(
    ids: &mut HashMap<String, i64>,
    now_ms: i64,
    pending: &HashSet<String>,
) {
    ids.retain(|id, deleted_at| archived_task_tombstone_is_current(id, *deleted_at, now_ms));
    if ids.len() <= DELETED_ARCHIVED_TASK_ID_MAX_COUNT {
        return;
    }

    let mut completed = ids
        .iter()
        .filter(|(id, _)| !pending.contains(*id))
        .map(|(id, at)| (Reverse(*at), id))
        .collect::<Vec<_>>();
    let limit = DELETED_ARCHIVED_TASK_ID_MAX_COUNT.saturating_sub(pending.len());
    if limit == 0 {
        ids.retain(|id, _| pending.contains(id));
    } else if completed.len() > limit {
        let (_, (time, id), _) = completed.select_nth_unstable(limit - 1);
        let cutoff = (*time, (*id).clone());
        ids.retain(|id, at| pending.contains(id) || (Reverse(*at), id) <= (cutoff.0, &cutoff.1));
        if ids.capacity() > ids.len() * 2 {
            ids.shrink_to_fit();
        }
    }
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
pub(crate) use identity_conversations::is_rotated_identity_task_id;
mod issue_conversations;
mod role_children;
mod task_materialization;
use issue_conversations::snapshot_deleted_issue_wakeups;
use role_children::{DeletedRoleAttempt, RoleChildKey};

mod telemetry;

mod persistence;
pub(crate) use persistence::{atomic_write_file, atomic_write_guarded};

mod archive_references;
pub(crate) use archive_references::exclude_archive_references;

mod portable_sync_feed;
mod sqlite;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[repr(i64)]
pub(crate) enum ReplyState {
    Accepted = 0,
    Stopped = 1,
    Removing = 2,
}
pub(super) use portable_sync_feed::Cursor as PortableFeedCursor;
