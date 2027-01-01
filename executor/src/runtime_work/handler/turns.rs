// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::agents::{CODEX_APP_SERVER_ACTIVE_GOAL_INTERRUPTED, CODEX_APP_SERVER_EXECUTOR_SHUTDOWN};
use std::sync::atomic::Ordering;
use wegent_protocol::chat_errors::error_info;

mod ci_queue;
#[path = "providers/codex/session.rs"]
mod codex_session;
mod issue_role_launch;

const WORKTREE_PREPARATION_STOP_WAIT_ATTEMPTS: usize = 600;
const WORKTREE_PREPARATION_STOP_WAIT_MS: u64 = 50;
const ISSUE_ACCOUNT_GRANT_TIMEOUT: Duration = Duration::from_secs(120);

fn project_admitted_turn(link: &mut RuntimeTaskLink, turn: &SpawnTurnRequest) {
    // A queued child result may have lost its parent while an earlier event ran.
    // Keep the completed turn and its request intact until launch rejects the result.
    if stand_in_proposal_continuations::stale_native_resume(link, &turn.request) {
        return;
    }
    if let Some(next) = turn
        .request
        .extra
        .get("standInDelegation")
        .filter(|delegation| delegation["roleDelegation"].is_object())
        .and_then(|delegation| delegation["attempt"].as_u64())
    {
        if next > super::stand_in_role_delegation::role_attempt(link) {
            if let Some(handle) = link.runtime_handle.as_object_mut() {
                handle.remove("standInResult");
                handle.remove("standInResultReceipt");
            }
        }
    }
    // A CI input can park again before its first native turn.
    super::control::connection_events::ci::remember_wait_owner(link, &turn.request);
    // Admission owns capacity before preparation or the native RPC starts.
    crate::runtime_work::lifecycle::begin_native_request(link);
    store_runtime_execution_request(&mut link.runtime_handle, &turn.request);
}

fn needs_restored_issue_credentials(request: &ExecutionRequest) -> bool {
    let credentials = [
        request.auth_token.as_deref(),
        request.runtime_auth_token.as_deref(),
        request.skill_identity_token.as_deref(),
    ];
    request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true))
        && credentials
            .into_iter()
            .flatten()
            .filter(|token| !token.trim().is_empty())
            .any(|token| {
                !request
                    .extra
                    .contains_key(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT)
                    || crate::plugin_account_auth::local_http::token_claims(token)
                        .and_then(|claims| claims["exp"].as_i64())
                        .is_some_and(|expiry| expiry <= chrono::Utc::now().timestamp())
            })
}

#[derive(Clone, Eq, Hash, PartialEq)]
pub(super) enum QueueRecord {
    Goal(String),
    Command(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ForceStartOutcome {
    Started,
    PreparationFailed,
    NotStarted,
}

#[derive(Default)]
struct AdmittedQueueDelta {
    forced: bool,
    admitted_seqs: Vec<i64>,
    starting: Vec<SpawnTurnRequest>,
    before_entries: HashMap<String, (i64, SpawnTurnRequest)>,
    after_entries: Vec<(String, i64, SpawnTurnRequest)>,
    remaining_quota_waits: HashMap<String, Option<Value>>,
    full_replace: Option<(RuntimeTurnScheduler, Option<QueuedTurnSnapshot>)>,
}

impl AdmittedQueueDelta {
    fn capture_seqs(
        scheduler: &mut RuntimeTurnScheduler,
        seqs: Vec<i64>,
        queue_reconciled: bool,
    ) -> Self {
        if !queue_reconciled {
            let previous = scheduler.clone();
            let admitted = scheduler.admit_seqs_with_seq(seqs);
            let remaining = scheduler.queued_turns.snapshot_with_seq();
            let (admitted_seqs, starting) = admitted.into_iter().unzip();
            return Self {
                forced: false,
                admitted_seqs,
                starting,
                before_entries: HashMap::new(),
                after_entries: Vec::new(),
                remaining_quota_waits: HashMap::new(),
                full_replace: Some((previous, Some(remaining))),
            };
        }
        let mut affected_pairs = Vec::new();
        let mut seen_pairs = HashSet::new();
        for &seq in &seqs {
            if let Some(pair) = scheduler.queued_turns.task_subtask_for_seq(seq) {
                if seen_pairs.insert(pair.clone()) {
                    affected_pairs.push(pair);
                }
            }
        }
        let mut before_entries = HashMap::new();
        for (task_id, subtask_id) in &affected_pairs {
            for (key, seq, turn) in scheduler
                .queued_turns
                .entries_for_task_subtask(task_id, subtask_id)
            {
                before_entries.insert(key, (seq, turn));
            }
        }
        let admitted = scheduler.admit_seqs_with_seq(seqs);
        let (admitted_seqs, starting): (Vec<_>, Vec<_>) = admitted.into_iter().unzip();
        let mut after_entries = Vec::new();
        for (task_id, subtask_id) in &affected_pairs {
            after_entries.extend(
                scheduler
                    .queued_turns
                    .entries_for_task_subtask(task_id, subtask_id),
            );
        }
        let mut remaining_quota_waits = HashMap::new();
        for turn in &starting {
            if turn.request.extra.contains_key(quota_recovery::MARKER)
                && !remaining_quota_waits.contains_key(&turn.local_task_id)
            {
                let next_wait = scheduler
                    .queued_turns
                    .first_quota_wait_for_task(&turn.local_task_id);
                remaining_quota_waits.insert(turn.local_task_id.clone(), next_wait);
            }
        }
        Self {
            forced: false,
            admitted_seqs,
            starting,
            before_entries,
            after_entries,
            remaining_quota_waits,
            full_replace: None,
        }
    }

    fn capture_force_start(
        scheduler: &mut RuntimeTurnScheduler,
        store: &RuntimeWorkStore,
        local_task_id: &str,
        queue_reconciled: bool,
    ) -> Result<Option<Self>, AppIpcError> {
        let Some(seq) = scheduler.first_local_seq(local_task_id) else {
            return Ok(None);
        };
        if !queue_reconciled {
            let previous = scheduler.clone();
            scheduler.refresh_automatic_waits(store, None);
            let (seq, turn) = scheduler
                .force_start_with_seq(local_task_id)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "runtime_queue_failed",
                        "queued turn is waiting for its session",
                    )
                })?;
            let remaining = scheduler.queued_turns.snapshot_with_seq();
            return Ok(Some(Self {
                forced: true,
                admitted_seqs: vec![seq],
                starting: vec![turn],
                before_entries: HashMap::new(),
                after_entries: Vec::new(),
                remaining_quota_waits: HashMap::new(),
                full_replace: Some((previous, Some(remaining))),
            }));
        }
        scheduler.refresh_automatic_waits(store, None);
        let affected_pair = scheduler.queued_turns.task_subtask_for_seq(seq);
        let mut before_entries = HashMap::new();
        if let Some((task_id, subtask_id)) = affected_pair.as_ref() {
            for (key, entry_seq, turn) in scheduler
                .queued_turns
                .entries_for_task_subtask(task_id, subtask_id)
            {
                before_entries.insert(key, (entry_seq, turn));
            }
        }
        let (seq, turn) = scheduler
            .force_start_with_seq(local_task_id)
            .ok_or_else(|| {
                AppIpcError::new(
                    "runtime_queue_failed",
                    "queued turn is waiting for its session",
                )
            })?;
        let after_entries = affected_pair
            .as_ref()
            .map(|(task_id, subtask_id)| {
                scheduler
                    .queued_turns
                    .entries_for_task_subtask(task_id, subtask_id)
            })
            .unwrap_or_default();
        let mut remaining_quota_waits = HashMap::new();
        if turn.request.extra.contains_key(quota_recovery::MARKER) {
            let next_wait = scheduler
                .queued_turns
                .first_quota_wait_for_task(&turn.local_task_id);
            remaining_quota_waits.insert(turn.local_task_id.clone(), next_wait);
        }
        Ok(Some(Self {
            forced: true,
            admitted_seqs: vec![seq],
            starting: vec![turn],
            before_entries,
            after_entries,
            remaining_quota_waits,
            full_replace: None,
        }))
    }

    // Rebuild from the original order, including eligible tasks beyond the
    // initial capacity cutoff. Storage failures can still roll this batch back.
    fn reselect(
        &mut self,
        scheduler: &mut RuntimeTurnScheduler,
        eligible: impl FnMut(i64, &SpawnTurnRequest) -> bool,
    ) {
        let reconciled = self.full_replace.is_none();
        std::mem::take(self).rollback(scheduler);
        let seqs = scheduler.peek_available_seqs_where(eligible);
        *self = Self::capture_seqs(scheduler, seqs, reconciled);
    }

    fn rollback(self, scheduler: &mut RuntimeTurnScheduler) {
        if let Some((previous, _)) = self.full_replace {
            *scheduler = previous;
            return;
        }
        for (seq, mut turn) in self.admitted_seqs.into_iter().zip(self.starting) {
            scheduler.release_session(&turn.local_task_id);
            turn.clear_reservation_owner();
            scheduler.queued_turns.insert_with_seq(seq, turn);
        }
    }
}

pub(super) enum AuthorizedLaunchAction {
    Finished(bool),
    Async {
        turn: Box<SpawnTurnRequest>,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        refresh_credentials: bool,
        account_role: Option<super::stand_in_task_permissions::IssueAccountRole>,
        revalidate_role: bool,
    },
}

fn is_empty_runtime_origin(origin: &Value) -> bool {
    origin.is_null() || origin.as_object().is_some_and(|object| object.is_empty())
}

pub(super) fn personal_runtime_handle_scope(runtime_handle: &Value) -> bool {
    super::super::util::runtime_origin(runtime_handle).is_none_or(is_empty_runtime_origin)
        && ["cloudProjectId", "cloud_project_id", "wegentTeam"]
            .iter()
            .all(|key| {
                runtime_handle[*key].is_null() && runtime_handle["executionRequest"][*key].is_null()
            })
        && ["standInDelegation", "standInSchedule"].iter().all(|key| {
            runtime_handle[*key].is_null() && runtime_handle["executionRequest"][*key].is_null()
        })
}

pub(super) fn personal_runtime_scope(request: &ExecutionRequest, runtime_handle: &Value) -> bool {
    request
        .extra
        .get("origin")
        .is_none_or(is_empty_runtime_origin)
        && cloud_project_id(request).is_none()
        && !request.extra.contains_key("standInDelegation")
        && !request.extra.contains_key("standInSchedule")
        && personal_runtime_handle_scope(runtime_handle)
}

fn private_assistant_turn(request: &ExecutionRequest, handle: &Value, actor: Option<i64>) -> bool {
    let Some(user) = actor.filter(|id| *id > 0) else {
        return false;
    };
    let stored = &handle["origin"];
    let Some(origin) = request.extra.get("origin") else {
        return false;
    };
    stored["type"] == "stand_in_identity"
        && origin["type"] == "stand_in_identity"
        && stored["userId"] == user
        && origin["userId"] == user
        && handle["executionRequest"]["user_id"] == user
        && stored["standInId"] == origin["standInId"]
        && stored["conversationScope"].is_null()
        && origin["conversationScope"].is_null()
        && cloud_project_id(request).is_none()
        && !request.extra.contains_key("standInDelegation")
        && !request.extra.contains_key("standInSchedule")
}

fn interrupted_by_runtime_stop(result: &Result<crate::agents::CodexAppServerTurn, String>) -> bool {
    matches!(result, Err(error) if error == CODEX_APP_SERVER_EXECUTOR_SHUTDOWN
        || error == CODEX_APP_SERVER_ACTIVE_GOAL_INTERRUPTED)
}

pub(super) fn fail_unlaunched_turn(
    link: &mut RuntimeTaskLink,
    request: &ExecutionRequest,
    error: &AppIpcError,
) {
    apply_local_task_failure(link, error);
    let timestamp = link.completed_at.unwrap_or_else(now_ms);
    record_preparation_failure(
        link,
        request,
        error,
        &error_info(Some(&error.code), Some(&error.message)),
        timestamp,
    );
}

fn record_preparation_failure(
    link: &mut RuntimeTaskLink,
    request: &ExecutionRequest,
    error: &AppIpcError,
    failure_info: &Value,
    timestamp: i64,
) {
    let mut diagnostic = link.runtime_handle["startupFailure"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let message = crate::agents::redact_diagnostic_text(&error.message);
    diagnostic.insert("code".into(), json!(error.code));
    diagnostic.insert("message".into(), json!(message));
    diagnostic.insert("subtaskId".into(), json!(request.subtask_id));
    // A continuation can fail before the provider allocates a new turn ID.
    if let Some((_, Some(id))) = initial_turn_presentation(request) {
        diagnostic.insert("clientUserMessageId".into(), Value::String(id));
    } else {
        diagnostic.remove("clientUserMessageId");
    }
    diagnostic.insert("createdAt".into(), json!(timestamp));
    diagnostic.insert("failedAt".into(), json!(timestamp));
    diagnostic.insert("errorInfo".into(), failure_info.clone());
    link.runtime_handle["startupFailure"] = Value::Object(diagnostic);
    link.runtime_handle["lastError"] = json!(message);
    link.runtime_handle["lastErrorCode"] = json!(error.code);
}

impl SpawnTurnRequest {
    // Only native admission can carry owner identity across queue persistence.
    pub(super) fn queue_direct_owner(&mut self) {
        self.request.extra.remove(QUEUED_DIRECT_OWNER);
        if let Some(user) = self.request.direct_owner_id.take() {
            self.request
                .extra
                .insert(QUEUED_DIRECT_OWNER.into(), json!(user));
        }
    }

    pub(super) fn restore_direct_owner(&mut self) {
        self.request.direct_owner_id = self
            .request
            .extra
            .remove(QUEUED_DIRECT_OWNER)
            .and_then(|id| id.as_i64());
    }

    pub(super) fn prepare_native_continuation(&mut self, thread_id: String) {
        self.request.prompt = json!("");
        for key in [
            "client_user_message_id",
            "clientUserMessageId",
            "resource_event_keys",
            "runtime_generated_user_message",
            "additionalContext",
            "additional_context",
            command_journal::INTERRUPTED_TURN,
        ] {
            self.request.extra.remove(key);
        }
        self.request.new_session = false;
        self.send_payload = None;
        self.direct_thread_id = None;
        self.fork_thread_id = None;
        self.fork_thread_path = None;
        self.resume_thread_id = Some(thread_id);
        self.initial_thread_goal = None;
    }
}

/// Autonomous work reuses the execution profile, never the previous input or its grant.
/// Keep the original command receipt intact for recovery and replay checks.
pub(super) fn clear_previous_input(request: &mut ExecutionRequest) {
    request.direct_owner_id = None;
    for key in [
        QUEUED_DIRECT_OWNER,
        "runtime_command_id",
        "runtime_command_input",
        "client_user_message_id",
        "clientUserMessageId",
        "runtime_generated_user_message",
        "resource_event_keys",
    ] {
        request.extra.remove(key);
    }
}

pub(super) fn initial_turn_presentation(
    request: &ExecutionRequest,
) -> Option<(String, Option<String>)> {
    // Native continuations have no new user input to present.
    if request.extra.contains_key(quota_recovery::MARKER)
        || request
            .extra
            .contains_key(command_journal::INTERRUPTED_TURN)
        || request
            .extra
            .get(RESUME_GOAL_ONLY_MARKER)
            .and_then(Value::as_bool)
            == Some(true)
    {
        return None;
    }
    let client_user_message_id = request
        .extra
        .get("client_user_message_id")
        .or_else(|| request.extra.get("clientUserMessageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    Some((request.subtask_id.clone(), client_user_message_id))
}

#[derive(Default)]
pub(super) struct RuntimeTurnQueueState {
    pub(super) isolation: turn_queue_store::Isolation,
    pub(super) queued_turns: VecDeque<SpawnTurnRequest>,
    pub(super) active_goal_turns: HashMap<String, SpawnTurnRequest>,
    pub(super) commands: command_journal::CommandJournal,
}

pub(super) fn runtime_turn_queue_path() -> PathBuf {
    runtime_work_dir().join(turn_queue_store::FILE_NAME)
}

#[cfg(test)]
pub(super) fn read_runtime_turn_queue(
    queue_path: &Path,
) -> Result<VecDeque<SpawnTurnRequest>, String> {
    read_runtime_turn_state(queue_path).map(|state| state.queued_turns)
}

pub(super) fn read_runtime_turn_state(queue_path: &Path) -> Result<RuntimeTurnQueueState, String> {
    turn_queue_store::read(queue_path)
        .map_err(|error| format!("Failed to read {}: {error}", queue_path.display()))
}

#[cfg(test)]
pub(super) fn write_runtime_turn_queue(
    queue_path: &Path,
    turns: &VecDeque<SpawnTurnRequest>,
) -> Result<(), String> {
    write_runtime_turn_state(queue_path, turns, &HashMap::new(), &Default::default())
}

#[cfg(test)]
pub(super) fn write_runtime_turn_state(
    queue_path: &Path,
    turns: &VecDeque<SpawnTurnRequest>,
    active_goal_turns: &HashMap<String, SpawnTurnRequest>,
    commands: &command_journal::CommandJournal,
) -> Result<(), String> {
    let changes = turn_queue_store::Changes {
        replace: true,
        queued: turn_queue_store::queue_entries(turns)
            .enumerate()
            .map(|(pos, (key, turn))| (key, pos as i64, turn.clone()))
            .collect(),
        goals: active_goal_turns
            .iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect(),
        commands: commands
            .iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect(),
        ..Default::default()
    };
    turn_queue_store::write(queue_path, changes).map_err(|error| error.to_string())
}

pub(super) fn remove_worktree_turns_after_restart(
    worktrees: &WorktreeManager,
    turns: &mut VecDeque<SpawnTurnRequest>,
    commands: &mut command_journal::CommandJournal,
) -> usize {
    let initial_count = turns.len();
    turns.retain(|turn| {
        if turn.request.extra.contains_key(quota_recovery::MARKER)
            || turn
                .request
                .extra
                .contains_key(command_journal::INTERRUPTED_TURN)
            || turn
                .request
                .extra
                .get(RESUME_GOAL_ONLY_MARKER)
                .and_then(Value::as_bool)
                == Some(true)
        {
            return true;
        }
        let deferred_worktree = super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS
            .iter()
            .any(|key| turn.request.extra.contains_key(*key));
        let managed_worktree = turn
            .request
            .project_workspace_path
            .as_deref()
            .is_some_and(|path| worktrees.is_managed_path_or_descendant(Path::new(path)))
            || turn
                .request
                .runtime_workspace_roots
                .iter()
                .any(|path| worktrees.is_managed_path_or_descendant(Path::new(path)));
        if !deferred_worktree && !managed_worktree {
            return true;
        }
        if let Some(id) = turn
            .request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
        {
            if let Some(command) = commands.get_mut(&command_journal::key(&turn.local_task_id, id))
            {
                command.release_unlaunched_ci_events();
            }
        }
        false
    });
    initial_count - turns.len()
}

pub(super) fn hook_user(request: &ExecutionRequest) -> HookUser {
    hook_user_with_name(request, None)
}

/// Resolve the reporting user, using the connected account name only when the
/// request itself carries no identity.
pub(super) fn hook_user_with_name(request: &ExecutionRequest, fallback: Option<&str>) -> HookUser {
    let nested_user = request.extra.get("user").and_then(Value::as_object);
    let id = request
        .extra
        .get("user_id")
        .or_else(|| nested_user.and_then(|user| user.get("id")))
        .and_then(hook_user_id);
    let name = request
        .user_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            nested_user.and_then(|user| {
                ["name", "user_name", "username"]
                    .iter()
                    .find_map(|key| user.get(*key).and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
        })
        .or_else(|| fallback.map(str::trim).filter(|value| !value.is_empty()))
        .unwrap_or("anonymous")
        .to_owned();
    HookUser { id, name }
}

fn hook_user_id(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => {
            let value = value.trim();
            (!value.is_empty()).then(|| value.to_owned())
        }
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TurnAdmission {
    Normal,
    Forced,
    Queue,
    Continuation,
}

#[derive(Clone, Copy)]
enum ReservationRelease {
    TaskControl,
    Owned(Option<ReservationOwner>),
}

pub(super) struct RemovedTurn {
    delivery: Option<((String, String), Arc<platform_turns::Delivery>)>,
}

const USE_SAVED_STAND_IN_PERMISSIONS: &str = "useSavedStandInTaskPermissions";
const QUEUED_DIRECT_OWNER: &str = "queuedDirectOwnerId";
pub(super) const SAVED_TASK_GRANT_ACCOUNT: &str = "savedRoleGrantAccount";
pub(super) const CONTROL_ACCOUNT_PENDING: &str = "control_account_pending";
pub(super) const ISSUE_DEVICE_REGISTRATION_PENDING: &str = "issue_device_registration_pending";

/// The authenticated account that owns a saved permission grant. The Backend
/// URL only routes a connection and never identifies the account, so devices
/// can reach one account system through different HTTP entry points.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct ControlAccountScope {
    pub(super) user: i64,
}

impl ControlAccountScope {
    pub(super) fn from_connection(connection: &ConnectionConfig) -> Option<Self> {
        let user = connection.authenticated_user_id?;
        if connection.auth_token.trim().is_empty() {
            return None;
        }
        Self::new(user)
    }

    pub(super) fn new(user: i64) -> Option<Self> {
        Some(Self {
            user: (user > 0).then_some(user)?,
        })
    }
}
#[derive(Default)]
pub(super) enum ControlConnectionReadiness {
    #[default]
    Disconnected,
    Authenticating,
    AwaitingRegistration,
    Resolved,
}

pub(super) fn ci_requires_control_account(request: &ExecutionRequest) -> bool {
    super::control::connection_events::ci::is_ci_input(request)
        && request
            .extra
            .get("origin")
            .and_then(|origin| origin["userId"].as_i64())
            .is_some_and(|user| user > 0)
}

impl ControlConnectionReadiness {
    pub(super) fn from_connection(
        connection: Option<&ConnectionConfig>,
        owner_cache: Option<&super::runtime_owner::ConnectionOwnerCache>,
    ) -> Self {
        match connection {
            None => Self::Disconnected,
            Some(connection)
                if connection.backend_url.is_empty() || connection.auth_token.is_empty() =>
            {
                Self::Disconnected
            }
            Some(connection)
                if owner_cache.is_some_and(|cache| {
                    super::runtime_owner::usable_owner_credential(connection)
                        && super::runtime_owner::cached_connection_owner(cache, connection)
                            .is_some()
                }) =>
            {
                Self::Resolved
            }
            Some(_) => Self::Authenticating,
        }
    }

    pub(super) fn waits_for(&self, request: &ExecutionRequest) -> bool {
        if matches!(self, Self::Resolved) {
            return false;
        }
        if matches!(self, Self::AwaitingRegistration) {
            return request
                .extra
                .get(SAVED_TASK_GRANT_ACCOUNT)
                .is_some_and(|account| account["issueIdentity"].is_string())
                && needs_restored_issue_credentials(request);
        }
        if ci_requires_control_account(request) {
            return matches!(self, Self::Disconnected);
        }
        let StandInPermissionSource::ControlSavedTask(scope) =
            StandInPermissionSource::queued_account(request)
        else {
            return false;
        };
        self.waits_for_scope(&scope)
    }

    pub(super) fn waits_for_scope(&self, _scope: &ControlAccountScope) -> bool {
        match self {
            Self::Disconnected => true,
            Self::Authenticating => true,
            Self::Resolved | Self::AwaitingRegistration => false,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum StandInPermissionSource {
    SourcePolicy,
    SavedTask,
    ControlSavedTask(ControlAccountScope),
    UnscopedControlSavedTask,
    OwnerTurn,
}

impl StandInPermissionSource {
    pub(super) fn has_account_scope(request: &ExecutionRequest) -> bool {
        request.extra.contains_key(SAVED_TASK_GRANT_ACCOUNT)
            || request
                .extra
                .get(USE_SAVED_STAND_IN_PERMISSIONS)
                .is_some_and(Value::is_object)
    }

    pub(super) fn queued_account(request: &ExecutionRequest) -> Self {
        if let Some(account) = request.extra.get(SAVED_TASK_GRANT_ACCOUNT) {
            return Self::from_queued_value(Some(account));
        }
        Self::from_queued_request(request)
    }

    pub(super) fn from_queued_request(request: &ExecutionRequest) -> Self {
        Self::from_queued_value(request.extra.get(USE_SAVED_STAND_IN_PERMISSIONS))
    }

    pub(super) fn from_queued_value(value: Option<&Value>) -> Self {
        match value {
            Some(Value::Bool(true)) => Self::SavedTask,
            Some(Value::String(scope)) if scope == "owner-turn" => Self::OwnerTurn,
            Some(scope @ Value::Object(_)) => scope["controlUserId"]
                .as_i64()
                .and_then(ControlAccountScope::new)
                .map_or(Self::UnscopedControlSavedTask, Self::ControlSavedTask),
            _ => Self::SourcePolicy,
        }
    }

    pub(super) fn queued_value(&self) -> Option<Value> {
        match self {
            Self::SourcePolicy => None,
            Self::SavedTask => Some(Value::Bool(true)),
            Self::ControlSavedTask(scope) => Some(json!({"controlUserId": scope.user})),
            Self::UnscopedControlSavedTask => Some(json!({})),
            Self::OwnerTurn => Some(json!("owner-turn")),
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn persist_turn_queue(
        &self,
        turns: impl Into<QueuedTurnSnapshot>,
        previous: Option<&RuntimeTurnScheduler>,
        starting: &[SpawnTurnRequest],
    ) -> Result<(), AppIpcError> {
        self.persist_turn_queue_with_owner(turns.into(), previous, starting, None)
            .await
    }

    async fn persist_turn_queue_with_owner(
        &self,
        turns: QueuedTurnSnapshot,
        previous: Option<&RuntimeTurnScheduler>,
        starting: &[SpawnTurnRequest],
        scoped_owner: Option<(String, stand_in_tasks::ScopedFollowupAdmission)>,
    ) -> Result<(), AppIpcError> {
        for turn in starting {
            self.queue_isolation
                .check(&turn.local_task_id)
                .map_err(|error| AppIpcError::new("runtime_queue_failed", error.to_string()))?;
        }
        let admissions = match previous {
            Some(previous) => Some((
                previous
                    .queued_turns
                    .iter()
                    .map(|turn| turn.local_task_id.clone())
                    .collect(),
                turns
                    .iter()
                    .map(|turn| {
                        (
                            turn.local_task_id.clone(),
                            turn.request
                                .extra
                                .get(RESUME_GOAL_ONLY_MARKER)
                                .and_then(Value::as_bool)
                                == Some(true),
                        )
                    })
                    .collect(),
            )),
            None if !turns.0.is_empty() => Some((
                HashSet::new(),
                turns
                    .iter()
                    .map(|turn| {
                        (
                            turn.local_task_id.clone(),
                            turn.request
                                .extra
                                .get(RESUME_GOAL_ONLY_MARKER)
                                .and_then(Value::as_bool)
                                == Some(true),
                        )
                    })
                    .collect(),
            )),
            None => None,
        };
        let baseline = previous.filter(|_| self.queue_reconciled.load(Ordering::Acquire));
        let mut old: HashMap<_, _> = baseline
            .into_iter()
            .flat_map(|s| turn_queue_store::queue_entries_with_seq(s.queued_turns.iter_with_seq()))
            .map(|(key, seq, turn)| (key, (seq, turn)))
            .collect();
        let mut changes = turn_queue_store::Changes {
            replace: baseline.is_none(),
            keep_quota_rechecks: self.queue_reconciled.load(Ordering::Acquire),
            ..Default::default()
        };
        let mut changed_turns = VecDeque::new();
        let mut replaced = Vec::new();
        for (key, seq, turn) in turn_queue_store::queue_entries_with_seq(turns.iter_with_seq()) {
            match old.remove(&key) {
                Some((old_seq, before)) if before == turn => {
                    if old_seq != seq {
                        changes.moved.push((key, seq));
                    }
                }
                before => {
                    if let Some((_, turn)) = before {
                        replaced.push(turn);
                    }
                    changes.queued.push((key, seq, turn.clone()));
                    changed_turns.push_back(turn.clone());
                }
            }
        }
        let journal = {
            let saved = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            if changes.replace {
                saved.clone()
            } else {
                old.values()
                    .map(|(_, turn)| *turn)
                    .chain(replaced)
                    .chain(changed_turns.iter())
                    .chain(starting)
                    .filter_map(|turn| {
                        let id = turn.request.extra.get("runtime_command_id")?.as_str()?;
                        let key = command_journal::key(&turn.local_task_id, id);
                        Some((key.clone(), saved.get(&key)?.clone()))
                    })
                    .collect()
            }
        };
        let mut commands = journal;
        command_journal::project_queue(&mut commands, &changed_turns, starting)?;
        changes.removed.extend(old.into_keys());
        // Command-free quota checks leave an encrypted queue record until
        // they are parked again, cancelled, or admitted to the native runner.
        changes
            .removed
            .extend(changed_turns.iter().filter_map(quota_recovery::recheck_key));
        changes.queued.extend(starting.iter().filter_map(|turn| {
            quota_recovery::recheck_key(turn)
                .map(|key| (key, turn_queue_store::QUOTA_RECHECK_POSITION, turn.clone()))
        }));
        changes.commands.extend(
            commands
                .iter()
                .map(|(key, value)| (key.clone(), Some(value.clone()))),
        );
        {
            let goals = self
                .active_goal_turns
                .lock()
                .expect("active Goal map poisoned");
            if changes.replace {
                changes
                    .goals
                    .extend(goals.iter().map(|(k, v)| (k.clone(), Some(v.clone()))));
            } else {
                let tasks: HashSet<_> = changed_turns
                    .iter()
                    .chain(starting)
                    .map(|turn| &turn.local_task_id)
                    .collect();
                changes.goals.extend(
                    tasks
                        .into_iter()
                        .map(|task| (task.clone(), goals.get(task).cloned())),
                );
            }
        }
        let owner_admissions: Vec<_> = changed_turns
            .iter()
            .chain(starting)
            .filter(|turn| turn.platform_command.is_none())
            .filter_map(|turn| {
                turn.request
                    .extra
                    .get("standInOwnerRequest")
                    .map(|owner| (turn.local_task_id.clone(), owner.clone()))
            })
            .collect();
        self.commit_queue_changes_with_owner(changes, scoped_owner)
            .await?;
        for turn in starting {
            if turn.request.extra.contains_key(quota_recovery::MARKER) {
                let durable_dispatch = quota_recovery::recheck_key(turn).is_some()
                    || turn
                        .request
                        .extra
                        .get("runtime_command_id")
                        .and_then(Value::as_str)
                        .and_then(|id| commands.get(&command_journal::key(&turn.local_task_id, id)))
                        .is_some_and(|command| {
                            command.state == command_journal::CommandState::Dispatching
                        });
                log_executor_event(
                    "quota recovery dispatch committed",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("durable_dispatch", durable_dispatch.to_string()),
                    ],
                );
            }
        }
        self.queue_reconciled.store(true, Ordering::Release);
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .extend(commands);
        for (task, owner) in &owner_admissions {
            self.record_stand_in_owner_admission(task, owner);
        }
        // Only admitted turns replace the current request. Queued follow-ups
        // retain their own context without changing the active native turn.
        for turn in starting.iter().filter(|turn| {
            turn.platform_command.is_none() && !self.is_stale_queued_handoff_turn(turn)
        }) {
            self.store
                .update_task_metadata(&turn.local_task_id, |link| {
                    project_admitted_turn(link, turn);
                });
        }
        if let Some((previous, current)) = admissions {
            self.sync_native_queue_admissions(previous, current);
        }
        self.project_quota_waits(turns.iter());
        self.ensure_quota_waker();
        self.quota_wake.notify_one();
        Ok(())
    }

    pub(super) async fn spawn_turn(&self, turn: SpawnTurnRequest) -> Result<(), AppIpcError> {
        self.schedule_turn(
            turn,
            TurnAdmission::Normal,
            StandInPermissionSource::SourcePolicy,
        )
        .await
        .map(|_| ())
    }

    #[cfg(test)]
    pub(super) async fn queue_turn(&self, turn: SpawnTurnRequest) -> Result<(), AppIpcError> {
        self.schedule_turn(
            turn,
            TurnAdmission::Queue,
            StandInPermissionSource::SourcePolicy,
        )
        .await
        .map(|_| ())
    }

    pub(super) async fn submit_continuation(
        &self,
        turn: SpawnTurnRequest,
        permission_source: StandInPermissionSource,
    ) -> Result<(), AppIpcError> {
        self.schedule_turn(turn, TurnAdmission::Continuation, permission_source)
            .await
            .map(|_| ())
    }

    pub(super) async fn schedule_turn(
        &self,
        mut turn: SpawnTurnRequest,
        admission: TurnAdmission,
        permission_source: StandInPermissionSource,
    ) -> Result<bool, AppIpcError> {
        turn.queue_direct_owner();
        // Discard caller-supplied permissions and recheck the grant on use.
        turn.request.extra.remove(USE_SAVED_STAND_IN_PERMISSIONS);
        if let Some(persisted) = permission_source
            .queued_value()
            .filter(|_| !turn.request.extra.contains_key("resource_event_keys"))
        {
            turn.request
                .extra
                .insert(USE_SAVED_STAND_IN_PERMISSIONS.into(), persisted);
        }
        let kind_was_bound = turn.task_kind.is_some();
        turn.bind_task_kind(&self.store);
        self.bind_saved_task_grant_account(&mut turn, kind_was_bound);
        use super::super::stand_in_task_permissions::{
            task_permission_revision, TASK_PERMISSION_REVISION,
        };
        turn.request.extra.remove(TASK_PERMISSION_REVISION);
        if permission_source == StandInPermissionSource::SavedTask
            && super::automatic_turns::is_automatic_input(&turn.request)
        {
            if let Some(revision) = self
                .store
                .read_task(&turn.local_task_id, |link| {
                    super::providers::binds_automatic_permission_revision(&turn.runtime, link)
                        .then(|| task_permission_revision(link))
                        .flatten()
                })
                .flatten()
            {
                turn.request
                    .extra
                    .insert(TASK_PERMISSION_REVISION.into(), json!(revision.to_string()));
            }
        }
        let account_pending = if StandInPermissionSource::has_account_scope(&turn.request) {
            match self.validate_saved_task_grant_account(&turn.local_task_id, &turn.request) {
                Ok(_) => false,
                Err(error) if error.code == CONTROL_ACCOUNT_PENDING => true,
                Err(error) => return Err(error),
            }
        } else {
            false
        };
        // Binding restores the task's immutable creation origin, including its initial
        // askBeforeAct flag. Recompute live source confirmation so both manual confirmation
        // and newly granted continuous reply scopes take effect on existing conversations.
        let refresh_connection_confirmation =
            turn.request.extra.get("origin").is_some_and(|origin| {
                origin["initiatedBy"] == "stand_in"
                    && matches!(
                        origin["type"].as_str(),
                        Some("connection_work" | "dingtalk_work")
                    )
            }) && turn.request.extra.contains_key("standInSourceBindings");
        if turn.request.extra.get("standInManualConfirmation") == Some(&Value::Bool(true))
            || refresh_connection_confirmation
        {
            self.refresh_stand_in_confirmation(
                &turn.local_task_id,
                &turn.runtime,
                &mut turn.request,
            )?;
        }
        self.apply_project_workspace_roots(&mut turn.request);
        let (accepted, _) =
            super::dispatch::boxed_rpc(|| self.submit_turn(turn, admission, None)).await?;
        if account_pending && accepted {
            self.ensure_quota_waker();
            self.quota_wake.notify_one();
        }
        Ok(accepted)
    }

    pub(super) async fn submit_turn(
        &self,
        turn: SpawnTurnRequest,
        admission: TurnAdmission,
        delivery: Option<((String, String), Arc<platform_turns::Delivery>)>,
    ) -> Result<(bool, crate::protocol::TaskStatus), AppIpcError> {
        use crate::protocol::TaskStatus;
        let local_task_id = turn.local_task_id.clone();
        self.record_assistant_execution_placement(&turn.request, &local_task_id)
            .await?;
        let operation = self.turn_queue_operation.lock().await;
        let command = turn.platform_command.clone();
        let (restored_platform_batch, starting): (bool, Vec<SpawnTurnRequest>) =
            if let Some((key, binding)) = delivery {
                if let Some(status) = self.delivery_receipt_locked(&turn, &key).await? {
                    let pending = self
                        .command_journal
                        .lock()
                        .expect("command journal poisoned")
                        .get(&command_journal::key(&key.0, &key.1))
                        .and_then(|command| command.pending_terminal.clone());
                    let needs_delivery =
                        matches!(pending, Some(command_journal::TerminalDelivery::Pending(_)))
                            || (pending.is_none() && status == TaskStatus::Cancelled);
                    let claimed = needs_delivery && {
                        let mut scheduler =
                            self.turn_scheduler.lock().expect("turn scheduler poisoned");
                        if !scheduler.platform_turns.contains_key(&key) {
                            scheduler.insert_platform_turn(key.clone(), binding.clone());
                            true
                        } else {
                            false
                        }
                    };
                    drop(operation);
                    if claimed {
                        let result = if let Some(command_journal::TerminalDelivery::Pending(
                            event,
                        )) = pending
                        {
                            self.deliver_saved_terminal(&key, binding.job.as_ref(), *event)
                                .await
                        } else {
                            binding.deliver_queue_cancellation(self, &key).await
                        };
                        self.close_delivery(&key.0, &key.1, 0);
                        result?;
                    }
                    return Ok((false, status));
                }
                let restored = self
                    .command_journal
                    .lock()
                    .expect("command journal poisoned")
                    .contains_key(&command_journal::key(&key.0, &key.1));
                if restored {
                    self.store.refresh_index_from_disk_if_changed();
                    let queue_reconciled = self.queue_reconciled.load(Ordering::Acquire);
                    let admitted = {
                        let lifecycle_guard = self
                            .stand_in_lifecycle_gate
                            .lock()
                            .expect("stand-in lifecycle gate poisoned");
                        if self.turn_is_archiving_or_archived_loaded(&turn, Some(&binding)) {
                            return Err(AppIpcError::new(
                                "task_archived",
                                "Restore the archived task before continuing it",
                            ));
                        }
                        let mut scheduler =
                            self.turn_scheduler.lock().expect("turn scheduler poisoned");
                        scheduler.insert_platform_turn(key, binding);
                        if self.startup_recovery_deferred.load(Ordering::Acquire)
                            || !scheduler.has_schedulable_kind()
                        {
                            None
                        } else {
                            scheduler.refresh_automatic_waits(&self.store, None);
                            let seqs = scheduler.peek_available_seqs();
                            if seqs.is_empty() {
                                None
                            } else {
                                let delta = AdmittedQueueDelta::capture_seqs(
                                    &mut scheduler,
                                    seqs,
                                    queue_reconciled,
                                );
                                drop(lifecycle_guard);
                                Some(delta)
                            }
                        }
                    };
                    let starting = if let Some(delta) = admitted {
                        self.commit_admitted_queue_delta(delta).await?
                    } else {
                        Vec::new()
                    };
                    (true, starting)
                } else {
                    (
                        false,
                        self.reserve_authorized_turn(turn, admission, false, Some((key, binding)))
                            .await?
                            .0
                            .into_iter()
                            .collect(),
                    )
                }
            } else {
                if self.existing_command(&turn)?.is_some() {
                    return Ok((false, TaskStatus::Running));
                }
                let mut turn = turn;
                self.begin_personal_pipeline(&mut turn)?;
                let Some((reserved, diagnostics)) =
                    super::dispatch::boxed_rpc(|| self.reserve_local_request(turn, admission))
                        .await?
                else {
                    return Ok((false, TaskStatus::Running));
                };
                if let Some(diagnostics) = diagnostics {
                    log_executor_event(
                        "runtime work turn queued",
                        &[
                            ("local_task_id", local_task_id.clone()),
                            ("admission", diagnostics.to_string()),
                        ],
                    );
                }
                (false, reserved.into_iter().collect())
            };
        drop(operation);
        let running = starting
            .iter()
            .any(|turn| turn.local_task_id == local_task_id && turn.platform_command == command);
        if restored_platform_batch {
            // Do not serially wait for unrelated sessions woken by a platform bind restore.
            for turn in starting {
                if self.is_stale_queued_handoff_turn(&turn) {
                    self.cancel_unlaunched_archived_turn(turn);
                    continue;
                }
                self.start_queued_turn(turn);
            }
        } else {
            for turn in starting {
                self.launch_reserved_turn(turn).await?;
            }
        }
        Ok((
            true,
            if running {
                TaskStatus::Running
            } else {
                TaskStatus::Pending
            },
        ))
    }

    async fn reserve_local_request(
        &self,
        mut turn: SpawnTurnRequest,
        admission: TurnAdmission,
    ) -> Result<Option<(Option<SpawnTurnRequest>, Option<Value>)>, AppIpcError> {
        let local_task_id = turn.local_task_id.clone();
        // Request preparation can overlap the previous turn's queue drain.
        // Use the live ownership state while holding the admission lock.
        let queue_only = admission == TurnAdmission::Queue
            || (admission == TurnAdmission::Continuation
                && (self.is_busy_local_task(&local_task_id)
                    || self.native_task_holds_capacity(&local_task_id)));
        let goal_resume =
            turn.request.extra.get(RESUME_GOAL_ONLY_MARKER) == Some(&Value::Bool(true));
        if goal_resume {
            let needs_attention = self
                .active_goal_turns
                .lock()
                .expect("active Goal turn map lock should not be poisoned")
                .get(&local_task_id)
                .is_some_and(|turn| {
                    turn.request.extra.get(GOAL_NEEDS_ATTENTION_MARKER) == Some(&Value::Bool(true))
                });
            // Check under admission so concurrent activations cannot enqueue
            // duplicate resumes behind an already owned native continuation.
            if !needs_attention
                && (self.is_active_local_task(&local_task_id)
                    || self.native_task_holds_capacity(&local_task_id)
                    || self.queued_local_task_position(&local_task_id).is_some())
            {
                return Ok(None);
            }
        }
        // Existing threads retain their native model, even without a per-turn selection.
        let resolved_default = is_codex_runtime(&turn.runtime)
            && turn.direct_thread_id.is_none()
            && turn.fork_thread_id.is_none()
            && turn.resume_thread_id.is_none()
            && (turn.request.new_session
                || !self.local_task_link(&local_task_id).is_some_and(|link| {
                    super::super::conversation_sessions::is_identity_conversation(&link)
                }))
            && self
                .resolve_retired_codex_default(&mut turn.request)
                .await?;
        if resolved_default {
            self.retain_runtime_model_config(&local_task_id, &turn.request.model_config);
            self.store.update_task(&local_task_id, |link| {
                if let Some(request) = link.runtime_handle["executionRequest"].as_object_mut() {
                    let mut model = turn.request.model_config.clone();
                    redact_execution_profile_secrets(&mut model);
                    request.insert("model_config".into(), model);
                }
            });
        }
        if turn.request.extra.get("standInAutomatic") == Some(&Value::Bool(true)) {
            let user = turn
                .request
                .extra
                .get("user_id")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "permission_denied",
                        "Automatic input requires an execution identity",
                    )
                })?;
            let store = LocalTaskStore::open(self.task_store_path.as_ref())
                .map_err(super::stand_in::settings_error)?;
            let settings = store
                .personal_stand_in(user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            turn.request.extra.insert(
                "standInAutomaticVersion".into(),
                json!(LocalTaskStore::coordination_configuration_version(
                    &settings
                )),
            );
        }
        if turn.request.extra.contains_key("standInSchedule") {
            let scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            if queue_only
                || !scheduler.has_capacity(&turn)
                || scheduler.has_ready_queued_kind(turn.task_kind())
            {
                return Err(AppIpcError::new(
                    "runtime_schedule_capacity",
                    "Scheduled work cannot enter a delayed queue; retry when execution capacity is available",
                ));
            }
        }
        let journaled_goal = self.turn_runs_active_goal(&turn);
        if !journaled_goal {
            command_journal::bind_recovery_command(&mut turn);
        }
        let previous_goal_status = self
            .store
            .read_task(&local_task_id, |link| link.goal_execution_status.clone())
            .flatten();
        let previous_goal = if journaled_goal {
            let previous = self
                .active_goal_turns
                .lock()
                .expect("active Goal turn map lock should not be poisoned")
                .insert(local_task_id.clone(), turn.clone());
            self.set_goal_execution_status(
                &local_task_id,
                if goal_resume {
                    Some("recovering")
                } else {
                    Some("running")
                },
            );
            previous
        } else {
            None
        };
        let (turn_to_start, admission_diagnostics) = match super::dispatch::boxed_rpc(|| {
            self.reserve_authorized_turn(turn, admission, queue_only, None)
        })
        .await
        {
            Ok(reservation) => reservation,
            Err(error) => {
                if journaled_goal {
                    let mut goals = self
                        .active_goal_turns
                        .lock()
                        .expect("active Goal turn map lock should not be poisoned");
                    if let Some(previous) = previous_goal {
                        goals.insert(local_task_id.clone(), previous);
                    } else {
                        goals.remove(&local_task_id);
                    }
                    drop(goals);
                    self.set_goal_execution_status(&local_task_id, previous_goal_status.as_deref());
                }
                return Err(error);
            }
        };
        Ok(Some((turn_to_start, admission_diagnostics)))
    }

    /// The caller holds the admission lock across replay checks, reservation and queue persistence.
    pub(super) async fn reserve_authorized_turn(
        &self,
        turn: SpawnTurnRequest,
        admission: TurnAdmission,
        queue_only: bool,
        delivery: Option<((String, String), Arc<platform_turns::Delivery>)>,
    ) -> Result<(Option<SpawnTurnRequest>, Option<Value>), AppIpcError> {
        self.validate_assistant_role_lifecycle(&turn.request, &turn.local_task_id)?;
        let local_task_id = turn.local_task_id.clone();
        let scoped_owner = turn
            .scoped_followup
            .clone()
            .map(|scope| (local_task_id.clone(), scope));
        self.store.refresh_index_from_disk_if_changed();
        let (previous, turn_to_start, queued_turns, mut admission_diagnostics, dropped_quota_turns) = {
            let lifecycle_guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            if self.turn_is_archiving_or_archived_loaded(
                &turn,
                delivery.as_ref().map(|(_, binding)| binding.as_ref()),
            ) {
                return Err(AppIpcError::new(
                    "task_archived",
                    "Restore the archived task before continuing it",
                ));
            }
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            let previous = scheduler.clone();
            if let Some((key, binding)) = delivery {
                scheduler.insert_platform_turn(key, binding);
            }
            scheduler.refresh_automatic_waits(
                &self.store,
                turn.is_automatic_input().then_some(local_task_id.as_str()),
            );
            let mut dropped_quota_turns = Vec::new();
            if turn.platform_command.is_none()
                && !turn.request.extra.contains_key(quota_recovery::MARKER)
            {
                scheduler.retain_queued_for_task(&local_task_id, |queued| {
                    let keep = !queued.request.extra.contains_key(quota_recovery::MARKER);
                    if !keep {
                        dropped_quota_turns.push(queued.clone());
                    }
                    keep
                });
            }
            let kind = turn.task_kind();
            let task_reserved = scheduler.session_reserved(&turn);
            let active_kind_count = scheduler.active(kind);
            let kind_limit = scheduler.settings.limit(kind);
            let ready_predecessor = scheduler.has_ready_queued_kind(kind);
            let quota_ready = quota_recovery::is_ready(&turn, now_ms());
            let automatic_input =
                turn.request.extra.get("standInAutomatic") == Some(&Value::Bool(true));
            let turn_to_start = if queue_only {
                scheduler.enqueue_queued(turn);
                None
            } else if admission == TurnAdmission::Forced
                && !task_reserved
                && !scheduler.waiting_for_control_account(&turn)
            {
                Some(scheduler.enqueue_forced(turn))
            } else {
                scheduler.enqueue(turn)
            };
            drop(lifecycle_guard);
            let admission_diagnostics = turn_to_start.is_none().then(|| {
                json!({
                    "method": match admission {
                        TurnAdmission::Normal => "normal",
                        TurnAdmission::Forced => "forced",
                        TurnAdmission::Queue => "queue",
                        TurnAdmission::Continuation => "continuation",
                    },
                    "queueOnly": queue_only,
                    "taskReserved": task_reserved,
                    "activeKindCount": active_kind_count,
                    "kindLimit": kind_limit,
                    "readyPredecessor": ready_predecessor,
                    "quotaReady": quota_ready,
                    "automaticInput": automatic_input,
                })
            });
            let queued_turns = scheduler.queued_turns.snapshot_with_seq();
            (
                previous,
                turn_to_start,
                queued_turns,
                admission_diagnostics,
                dropped_quota_turns,
            )
        };
        if let Some(diagnostics) = admission_diagnostics.as_mut() {
            // Read ownership without the scheduler mutex, before persistence
            // projects the queued follow-up onto native execution state.
            diagnostics["ownership"] = self.turn_admission_ownership(&local_task_id);
        }
        super::dispatch::boxed_rpc(|| {
            self.commit_reserved_turns_with_owner(
                previous,
                queued_turns,
                turn_to_start.as_slice(),
                scoped_owner,
            )
        })
        .await?;
        for dropped in dropped_quota_turns {
            self.fail_removed_handoff_turn(&dropped);
        }
        Ok((turn_to_start, admission_diagnostics))
    }

    fn turn_admission_ownership(&self, local_task_id: &str) -> Value {
        let (native, interaction_waiting) = self
            .store
            .read_task(local_task_id, |link| {
                (
                    crate::runtime_work::lifecycle::native_execution_state(link),
                    link.interaction_status
                        .as_deref()
                        .is_some_and(|status| !status.is_empty()),
                )
            })
            .unwrap_or_default();
        let preparing = self
            .preparing_turns
            .lock()
            .expect("preparation map poisoned")
            .contains_key(local_task_id);
        json!({
            "localExecutionActive": self.is_active_local_task(local_task_id),
            "localPreparationActive": preparing,
            "localCodexTurnPresent": self.active_codex_turn(local_task_id).is_some(),
            "nativePhase": native.as_ref().map(|state| state.phase),
            "nativeGenerationPresent": native.as_ref().is_some_and(|state| state.process_generation.is_some()),
            "nativeOutcome": native.as_ref().and_then(|state| state.execution_outcome.as_ref().or(state.outcome.as_ref())),
            "interactionWaiting": interaction_waiting,
        })
    }

    fn log_turn_cleanup_stage(&self, task_id: &str, execution_id: u64, stage: &str) {
        log_executor_event(
            "runtime work turn cleanup",
            &[
                ("local_task_id", task_id.to_owned()),
                ("stage", stage.to_owned()),
                (
                    "local_execution_owned",
                    self.is_current_local_task_execution(task_id, execution_id)
                        .to_string(),
                ),
            ],
        );
    }

    pub(super) fn turn_runs_active_goal(&self, turn: &SpawnTurnRequest) -> bool {
        if turn
            .request
            .extra
            .get(RESUME_GOAL_ONLY_MARKER)
            .and_then(Value::as_bool)
            == Some(true)
        {
            return true;
        }
        if let Some(goal) = turn.initial_thread_goal.as_ref() {
            return string_field(goal, "status").as_deref().unwrap_or("active") == "active";
        }
        // A queued follow-up must not replace the native /goal recovery request.
        if (is_claude_runtime(&turn.runtime) || turn.runtime == "acp")
            && !super::claude_turns::is_claude_goal_invocation(&turn.request)
        {
            return false;
        }
        self.store.read_task(&turn.local_task_id, |link| {
            link.goal_status.as_deref() == Some("active")
        }) == Some(true)
    }

    pub(super) fn record_active_goal_thread(&self, local_task_id: &str, thread_id: &str) {
        if self.bind_active_goal_thread(local_task_id, thread_id) {
            self.set_goal_execution_status(local_task_id, Some("running"));
            self.persist_active_goal_thread(local_task_id);
        }
    }

    pub(super) fn bind_active_goal_thread(&self, local_task_id: &str, thread_id: &str) -> bool {
        let mut active_goal_turns = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map lock should not be poisoned");
        let Some(turn) = active_goal_turns.get_mut(local_task_id) else {
            return false;
        };
        turn.direct_thread_id = None;
        turn.fork_thread_id = None;
        turn.fork_thread_path = None;
        turn.resume_thread_id = Some(thread_id.to_owned());
        turn.initial_thread_goal = None;
        turn.request.extra.remove(GOAL_NEEDS_ATTENTION_MARKER);
        true
    }

    pub(super) fn persist_active_goal_thread(&self, local_task_id: &str) {
        let handler = self.clone();
        let local_task_id = local_task_id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = handler.persist_goal(&local_task_id).await {
                log_executor_event(
                    "active Goal turn persistence failed",
                    &[("local_task_id", local_task_id), ("error", error.message)],
                );
            }
        });
    }

    pub(super) fn journal_active_goal_turn(
        &self,
        local_task_id: &str,
        active_turn: Option<&ActiveCodexTurn>,
    ) {
        if !self.ensure_active_goal_turn(local_task_id, active_turn) {
            return;
        }
        let handler = self.clone();
        let local_task_id = local_task_id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = handler.persist_goal(&local_task_id).await {
                log_executor_event(
                    "active Goal notification persistence failed",
                    &[("local_task_id", local_task_id), ("error", error.message)],
                );
            }
        });
    }

    pub(super) fn ensure_active_goal_turn(
        &self,
        local_task_id: &str,
        active_turn: Option<&ActiveCodexTurn>,
    ) -> bool {
        if !self.register_active_goal_turn(local_task_id, active_turn) {
            return false;
        }
        self.set_goal_execution_status(local_task_id, Some("running"));
        true
    }

    pub(super) fn register_active_goal_turn(
        &self,
        local_task_id: &str,
        active_turn: Option<&ActiveCodexTurn>,
    ) -> bool {
        if self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map poisoned")
            .contains_key(local_task_id)
        {
            return false;
        }
        let request = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(local_task_id)
            .and_then(|execution| execution.request.clone());
        let Some(mut request) = request.or_else(|| {
            let link = self.local_task_link(local_task_id)?;
            // A paused native Goal can be reactivated after its local send
            // has finished. Reuse its saved execution profile, never replay
            // the old user command or invent a profile for an unowned thread.
            execution_request(&link.runtime_handle)?;
            let mut request = runtime_event_request_from_link(&link);
            if let Some(config) = self.runtime_model_config(local_task_id) {
                request.model_config = config;
            }
            request.subtask_id = format!("{local_task_id}-goal-recovery");
            request.prompt = Value::String(String::new());
            clear_previous_input(&mut request);
            request
                .extra
                .insert(RESUME_GOAL_ONLY_MARKER.to_owned(), Value::Bool(true));
            Some(request)
        }) else {
            return false;
        };
        // Event triggers belong to the first admitted input. Autonomous Goal
        // recovery retains its command receipt without resubmitting that input.
        request.extra.remove("resource_event_keys");
        let thread_id = active_turn.map(|turn| turn.thread_id.clone()).or_else(|| {
            self.local_task_link(local_task_id)
                .and_then(|link| link.thread_id)
        });
        let persisted_turn = SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: local_task_id.to_owned(),
            runtime: "codex".to_owned(),
            request,
            send_payload: None,
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: thread_id,
            initial_thread_goal: None,
        };
        // Native metadata may arrive through a passive or compaction content route.
        // Only admission owns replacement of an existing recovery request.
        let mut goals = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map lock should not be poisoned");
        let std::collections::hash_map::Entry::Vacant(entry) =
            goals.entry(local_task_id.to_owned())
        else {
            return false;
        };
        entry.insert(persisted_turn);
        true
    }

    pub(super) fn clear_active_goal_turn(&self, local_task_id: &str) {
        self.retire_active_goal_turn(local_task_id, true);
    }

    pub(super) fn retire_active_goal_turn(&self, local_task_id: &str, clear_status: bool) {
        self.release_goal_model_routes(local_task_id);
        let removed = self
            .active_goal_turns
            .lock()
            .expect("active Goal turn map lock should not be poisoned")
            .remove(local_task_id)
            .is_some();
        if clear_status {
            self.set_goal_execution_status(local_task_id, None);
        }
        if !removed {
            return;
        }
        let handler = self.clone();
        let local_task_id = local_task_id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = handler.persist_goal(&local_task_id).await {
                log_executor_event(
                    "active Goal turn cleanup persistence failed",
                    &[("local_task_id", local_task_id), ("error", error.message)],
                );
            }
        });
    }

    pub(super) fn mark_active_goal_turn_needs_attention(&self, local_task_id: &str) {
        {
            let mut active_goal_turns = self
                .active_goal_turns
                .lock()
                .expect("active Goal turn map lock should not be poisoned");
            let Some(turn) = active_goal_turns.get_mut(local_task_id) else {
                return;
            };
            turn.request
                .extra
                .insert(GOAL_NEEDS_ATTENTION_MARKER.to_owned(), Value::Bool(true));
        }
        self.set_goal_execution_status(local_task_id, Some("needsAttention"));
        let handler = self.clone();
        let local_task_id = local_task_id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = handler.persist_goal(&local_task_id).await {
                log_executor_event(
                    "active Goal attention state persistence failed",
                    &[("error", error.message)],
                );
            }
        });
    }

    // Fixtures enqueue recovery directly to verify admission and durable failure handling.
    #[cfg(test)]
    pub(super) async fn resume_active_goal(
        &self,
        local_task_id: &str,
    ) -> Result<bool, AppIpcError> {
        let turn = {
            let active_goal_turns = self
                .active_goal_turns
                .lock()
                .expect("active Goal turn map lock should not be poisoned");
            let Some(turn) = active_goal_turns.get(local_task_id) else {
                return Ok(false);
            };
            turn.clone()
        };
        let mut turn = turn;
        turn.request.extra.remove("resource_event_keys");
        turn.request.extra.remove(GOAL_NEEDS_ATTENTION_MARKER);
        turn.request
            .extra
            .insert(RESUME_GOAL_ONLY_MARKER.to_owned(), Value::Bool(true));
        // A native Goal mutation may update only disk state when its session
        // has unloaded. Resume it through the existing owner and admission flow.
        self.schedule_turn(
            turn,
            TurnAdmission::Normal,
            StandInPermissionSource::SourcePolicy,
        )
        .await
    }

    pub(super) async fn persist_goal(&self, task: &str) -> Result<(), AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        let result = self.write_goal_locked(task).await;
        if result.is_err() {
            self.retry_queue_record(task, QueueRecord::Goal(task.to_owned()));
        }
        result
    }

    async fn write_goal_locked(&self, task: &str) -> Result<(), AppIpcError> {
        let turn = self
            .active_goal_turns
            .lock()
            .expect("active Goal map poisoned")
            .get(task)
            .cloned();
        self.commit_queue_changes(turn_queue_store::Changes {
            goals: vec![(task.to_owned(), turn)],
            ..Default::default()
        })
        .await
    }

    // The engine has already applied this change. Retry only its current record,
    // including a Goal deletion, under the same lock as normal queue writes.
    pub(super) fn retry_queue_record(&self, task: &str, record: QueueRecord) {
        if self.queue_restore_failed || self.queue_isolation.tasks.contains(task) {
            return;
        }
        if !self
            .retrying_queue_records
            .lock()
            .expect("queue retries poisoned")
            .insert(record.clone())
        {
            return;
        }
        let handler = self.clone();
        tokio::spawn(async move {
            let mut delay = Duration::from_secs(1);
            loop {
                sleep(delay).await;
                let _operation = handler.turn_queue_operation.lock().await;
                let result = match &record {
                    QueueRecord::Goal(task) => handler.write_goal_locked(task).await,
                    QueueRecord::Command(key) => handler.write_commands_locked(&[key]).await,
                };
                if result.is_ok() {
                    handler
                        .retrying_queue_records
                        .lock()
                        .expect("queue retries poisoned")
                        .remove(&record);
                    return;
                }
                delay = (delay * 2).min(Duration::from_secs(60));
            }
        });
    }

    pub(super) async fn write_commands_locked(&self, keys: &[&str]) -> Result<(), AppIpcError> {
        let commands = {
            let journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            keys.iter()
                .map(|&key| (key.to_owned(), journal.get(key).cloned()))
                .collect()
        };
        self.commit_queue_changes(turn_queue_store::Changes {
            commands,
            ..Default::default()
        })
        .await
    }

    pub(super) async fn commit_queue_changes(
        &self,
        changes: turn_queue_store::Changes,
    ) -> Result<(), AppIpcError> {
        self.commit_queue_changes_with_owner(changes, None).await
    }

    async fn commit_queue_changes_with_owner(
        &self,
        mut changes: turn_queue_store::Changes,
        scoped_owner: Option<(String, stand_in_tasks::ScopedFollowupAdmission)>,
    ) -> Result<(), AppIpcError> {
        if self.queue_restore_failed {
            return Err(AppIpcError::new(
                "runtime_queue_failed",
                format!(
                    "Cannot update unreadable runtime queue. {}",
                    turn_queue_store::REPAIR
                ),
            ));
        }
        let legacy: Vec<_> = changes
            .commands
            .iter()
            .filter_map(|(journal_key, command)| {
                let command = command.as_ref()?;
                super::stand_in_arrangements::note_command_write(journal_key);
                let key = command.legacy_owner_replay_key(&self.device_id)?;
                Some((key, (command.fingerprint.clone(), command.id.clone())))
            })
            .collect();
        changes.isolation = self.queue_isolation.clone();
        let path = self.turn_queue_path.clone();
        let scoped_owner = scoped_owner.map(|(task, scope)| (self.clone(), task, scope));
        tokio::task::spawn_blocking(move || {
            // The queue lock serializes newer parent requests. Keep cancellation
            // outside this synchronous write as well until the receipt is durable.
            let _lifecycle = if let Some((handler, task, scope)) = &scoped_owner {
                let lifecycle = handler
                    .stand_in_lifecycle_gate
                    .lock()
                    .expect("stand-in lifecycle gate poisoned");
                scope.validate_admission(handler, task)?;
                Some(lifecycle)
            } else {
                None
            };
            turn_queue_store::write(&path, changes)
                .map_err(|error| AppIpcError::new("runtime_queue_failed", error.to_string()))
        })
        .await
        .map_err(|error| AppIpcError::new("runtime_queue_failed", error.to_string()))??;
        if !legacy.is_empty() {
            let mut index = self
                .legacy_owner_replays
                .lock()
                .expect("legacy owner replay index poisoned");
            for (key, candidate) in legacy {
                index.entry(key).or_default().insert(candidate);
            }
        }
        Ok(())
    }

    pub(super) fn set_goal_execution_status(&self, local_task_id: &str, status: Option<&str>) {
        self.store
            .update_task_without_snapshot(local_task_id, |link| {
                if link.goal_execution_status.as_deref() == status {
                    return;
                }
                link.goal_execution_status = status.map(ToOwned::to_owned);
                link.updated_at = now_ms().max(link.updated_at);
            });
    }

    pub(super) fn set_interaction_status(&self, local_task_id: &str, status: Option<&str>) {
        let _guard = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("turn lifecycle gate poisoned");
        self.set_interaction_status_under_gate(local_task_id, status);
    }

    pub(super) fn set_interaction_status_under_gate(
        &self,
        local_task_id: &str,
        status: Option<&str>,
    ) {
        let mut changed = false;
        let updated = self.store.update_task_metadata(local_task_id, |link| {
            changed = link.interaction_status.as_deref() != status;
            if changed {
                link.interaction_status = status.map(ToOwned::to_owned);
                link.updated_at = now_ms().max(link.updated_at);
                crate::runtime_work::stand_in_report::interaction(link, link.updated_at, status);
            }
        });
        if updated.is_some() && changed {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, local_task_id);
        }
    }

    #[cfg(test)]
    pub(super) async fn prepare_deferred_worktree(
        &self,
        turn: &mut SpawnTurnRequest,
    ) -> Result<(), AppIpcError> {
        let mut ledger = super::multi_worktree::PreparedWorktreeLedger::default();
        let Some(managed_paths) = self
            .prepare_deferred_worktree_with_ledger(turn, &mut ledger)
            .await?
        else {
            return Ok(());
        };
        let primary_path = turn.request.cwd().unwrap_or_default().to_owned();
        let updated_roots = turn.request.runtime_workspace_roots.clone();
        self.store.update_task(&turn.local_task_id, |link| {
            link.workspace_path = primary_path;
            link.runtime_workspace_roots = updated_roots;
            link.managed_worktree_paths = managed_paths;
            link.updated_at = now_ms();
        });
        Ok(())
    }

    async fn prepare_deferred_worktree_with_ledger(
        &self,
        turn: &mut SpawnTurnRequest,
        ledger: &mut super::multi_worktree::PreparedWorktreeLedger,
    ) -> Result<Option<Vec<String>>, AppIpcError> {
        let Some(managed_paths) = super::multi_worktree::prepare_deferred_worktrees_with_ledger(
            &self.worktrees,
            turn,
            ledger,
        )
        .await?
        else {
            return Ok(None);
        };
        self.schedule_worktree_prune();
        Ok(Some(managed_paths))
    }

    pub(super) fn reserve_turn_preparation(&self, turn: &SpawnTurnRequest) {
        if turn.platform_command.is_some()
            || self.is_task_archiving_or_archived_loaded(&turn.local_task_id)
        {
            return;
        }
        let quota = turn.request.extra.contains_key(quota_recovery::MARKER);
        let setup = project_preparation::needs_preparation(turn) || quota;
        let issue_grant_owner = (super::control::connection_events::ci::is_ci_input(&turn.request)
            || (!turn.request.extra.contains_key("resource_event_keys")
                && self.store.read_loaded_task(&turn.local_task_id, |link| {
                    (super::stand_in_task_permissions::task_permissions(link).is_none()
                        || needs_restored_issue_credentials(&turn.request))
                        && self.owned_issue_origin(link).is_some()
                }) == Some(true))
            || !matches!(
                self.saved_issue_role_requires_launch_verification(&turn.local_task_id),
                Ok(false)
            ))
        .then(|| turn.reservation_owner())
        .flatten();
        if !setup && issue_grant_owner.is_none() {
            return;
        }
        self.store
            .update_task_without_snapshot(&turn.local_task_id, |link| {
                if stand_in_proposal_continuations::stale_native_resume(link, &turn.request) {
                    return;
                }
                if quota {
                    // Checking quota does not start the deferred native turn.
                    crate::runtime_work::lifecycle::queue_native_execution(link, 0, false);
                } else {
                    link.running = true;
                    link.status = "active".to_owned();
                    link.thread_status = "active".to_owned();
                }
                link.updated_at = now_ms();
            });
        self.preparing_turns
            .lock()
            .expect("preparing turn map lock should not be poisoned")
            .insert(
                turn.local_task_id.clone(),
                PreparingTurn {
                    client_user_message_id: turn
                        .request
                        .extra
                        .get("client_user_message_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    quota_recheck: quota_recovery::recheck_key(turn)
                        .map(quota_recovery::QuotaRecheckCancellation::new)
                        .map(Arc::new),
                    reservation_owner: turn.reservation_owner(),
                    issue_grant_owner,
                    owner_request: turn
                        .request
                        .extra
                        .get(stand_in_proposal_continuations::OWNER)
                        .cloned(),
                    cancellation_requested: false,
                },
            );
    }

    pub(super) fn cancel_preparing_turn(&self, local_task_id: &str) -> bool {
        let mut preparing = self
            .preparing_turns
            .lock()
            .expect("preparing turn map lock should not be poisoned");
        let Some(preparation) = preparing.get_mut(local_task_id) else {
            return false;
        };
        preparation.cancellation_requested = true;
        true
    }

    pub(super) async fn wait_for_worktree_preparation_to_finish(
        &self,
        local_task_id: &str,
    ) -> bool {
        for attempt in 0..=WORKTREE_PREPARATION_STOP_WAIT_ATTEMPTS {
            let preparing = self
                .preparing_turns
                .lock()
                .expect("preparing turn map lock should not be poisoned")
                .contains_key(local_task_id);
            if !preparing {
                return true;
            }
            if attempt == WORKTREE_PREPARATION_STOP_WAIT_ATTEMPTS {
                return false;
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                WORKTREE_PREPARATION_STOP_WAIT_MS,
            ))
            .await;
        }
        false
    }

    fn mark_deferred_worktree_failed(&self, turn: &SpawnTurnRequest, error: &AppIpcError) {
        let local_task_id = &turn.local_task_id;
        log_executor_event(
            "runtime turn preparation failed",
            &[
                ("local_task_id", local_task_id.clone()),
                ("code", error.code.clone()),
                ("error", error.message.clone()),
            ],
        );
        let failure_info = error_info(None, Some(&error.message));
        let mut failed_at = None;
        self.store.update_task(local_task_id, |link| {
            let diagnostic = link.runtime_handle["startupFailure"].clone();
            apply_local_task_failure(link, error);
            link.runtime_handle["startupFailure"] = diagnostic;
            let timestamp = link.completed_at.unwrap_or_else(now_ms);
            record_preparation_failure(link, &turn.request, error, &failure_info, timestamp);
            link.completed_at = Some(timestamp);
            link.updated_at = timestamp;
            failed_at = Some(timestamp);
        });
        if let Some(timestamp) = failed_at {
            self.persist_failed_assistant_message_with_timestamp(
                local_task_id,
                &turn.request,
                &error.message,
                failure_info.clone(),
                false,
                timestamp,
            );
        }
    }

    fn mark_deferred_worktree_cancelled(&self, local_task_id: &str) {
        self.store.update_task(local_task_id, |link| {
            settle_pending_native_admission(link, "cancelled");
            link.running = false;
            link.status = "cancelled".to_owned();
            link.thread_status = "cancelled".to_owned();
            link.turn_status = Some("cancelled".to_owned());
            link.updated_at = now_ms();
            link.completed_at = Some(link.updated_at);
            normalize_settled_task_state(link);
            if let Some(runtime_handle) = link.runtime_handle.as_object_mut() {
                runtime_handle.remove("queuePosition");
            }
        });
    }

    async fn cleanup_cancelled_worktree(
        &self,
        turn: &SpawnTurnRequest,
        ledger: &mut super::multi_worktree::PreparedWorktreeLedger,
    ) {
        let worktrees = self.worktrees.clone();
        let worktree_id = turn.local_task_id.clone();
        if !ledger.is_empty() {
            let mut owned = std::mem::take(ledger);
            let warnings =
                tokio::task::spawn_blocking(move || owned.rollback(&worktrees, &worktree_id))
                    .await
                    .unwrap_or_else(|error| vec![error.to_string()]);
            if !warnings.is_empty() {
                log_executor_event(
                    "cancelled deferred worktree cleanup failed",
                    &[
                        ("local_task_id", turn.local_task_id.clone()),
                        ("error", warnings.join("; ")),
                    ],
                );
            }
            return;
        }
        // Fallback when cancellation happened before the preparation ledger recorded any path.
        // Only discard failed/preparing worktrees owned by this preparation; never delete reused paths.
        let mut fallback_paths: Vec<PathBuf> = Vec::new();
        if let Some(path) = turn
            .request
            .extra
            .get("deferred_worktree_path")
            .and_then(Value::as_str)
            .map(PathBuf::from)
        {
            fallback_paths.push(path);
        }
        if let Some(additional) = turn
            .request
            .extra
            .get(super::multi_worktree::DEFERRED_ADDITIONAL_WORKTREES)
            .and_then(Value::as_array)
        {
            for item in additional {
                if let Some(path) = item.get("path").and_then(Value::as_str).map(PathBuf::from) {
                    fallback_paths.push(path);
                }
            }
        }
        fallback_paths.retain(|path| self.worktrees.is_managed_path(path));
        if fallback_paths.is_empty() {
            return;
        }
        let result = tokio::task::spawn_blocking(move || {
            let mut errors = Vec::new();
            for path in fallback_paths {
                if let Err(error) = worktrees.discard_failed_preparation(&path, &worktree_id) {
                    if !error.contains("Pre-existing target") {
                        errors.push(format!("{}: {error}", path.display()));
                    }
                }
            }
            errors
        })
        .await
        .unwrap_or_else(|error| vec![error.to_string()]);
        if !result.is_empty() {
            log_executor_event(
                "cancelled deferred worktree cleanup failed",
                &[
                    ("local_task_id", turn.local_task_id.clone()),
                    ("error", result.join("; ")),
                ],
            );
        }
    }

    pub(super) async fn prepare_and_start_reserved_turn(
        &self,
        turn: SpawnTurnRequest,
    ) -> Result<bool, AppIpcError> {
        self.prepare_and_start_reserved_turn_inner(turn, false)
            .await
    }

    async fn prepare_and_start_reserved_turn_inner(
        &self,
        mut turn: SpawnTurnRequest,
        await_launch: bool,
    ) -> Result<bool, AppIpcError> {
        // Deferred setup persists the request before the usual launch-time check.
        if turn.request.extra.get(stand_in_subagents::RESUME_MARKER) == Some(&Value::Bool(true))
            && !self.stand_in_owner_request_matches(&turn.request, &turn.local_task_id)
        {
            self.clear_unlaunched_turn_preparation(&turn);
            self.finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                .await;
            return Ok(false);
        }
        let workspace_policy = super::providers::unsupported_workspace_setup(&turn.runtime, || {
            self.store.read_loaded_task(&turn.local_task_id, |link| {
                super::super::stand_in_task_permissions::task_permission_state(link).1
            }) == Some(true)
        });
        if let Some(error) = workspace_policy {
            let cancelled = self
                .preparing_turns
                .lock()
                .expect("preparing turn map lock should not be poisoned")
                .remove(&turn.local_task_id)
                .is_some_and(|preparation| preparation.cancellation_requested);
            if cancelled {
                self.mark_deferred_worktree_cancelled(&turn.local_task_id);
                self.finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                    .await;
                return Ok(false);
            }
            self.mark_deferred_worktree_failed(&turn, &error);
            self.finish_prepared_command(&turn, command_journal::CommandState::Failed)
                .await;
            return Err(error);
        }
        let mut ledger = super::multi_worktree::PreparedWorktreeLedger::default();
        let preparation = async {
            self.prepare_project_environment(&mut turn).await?;
            let managed_paths = self
                .prepare_deferred_worktree_with_ledger(&mut turn, &mut ledger)
                .await?;
            self.prepare_creation_branch(&mut turn.request).await?;
            self.commit_prepared_workspace(&turn, managed_paths).await
        }
        .await;
        if preparation.is_ok() {
            let proceed = {
                let mut preparing = self
                    .preparing_turns
                    .lock()
                    .expect("preparing turn map lock should not be poisoned");
                if !preparing
                    .get(&turn.local_task_id)
                    .is_some_and(|preparation| preparation.cancellation_requested)
                {
                    if preparing
                        .get(&turn.local_task_id)
                        .is_some_and(|preparation| preparation.issue_grant_owner.is_none())
                    {
                        preparing.remove(&turn.local_task_id);
                    }
                    true
                } else {
                    preparing.remove(&turn.local_task_id);
                    false
                }
            };
            if proceed {
                if await_launch {
                    if turn.request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true)) {
                        return Ok(super::dispatch::boxed_rpc(|| {
                            self.acquire_restore_permit_and_launch(turn)
                        })
                        .await);
                    }
                    return Ok(super::dispatch::boxed_rpc(|| {
                        self.launch_turn_with_restore_permit(turn, None)
                    })
                    .await);
                }
                return Ok(self.start_queued_turn(turn));
            }
            self.cleanup_cancelled_worktree(&turn, &mut ledger).await;
            self.mark_deferred_worktree_cancelled(&turn.local_task_id);
            self.finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                .await;
            return Ok(false);
        }
        let cancelled = {
            let mut preparing = self
                .preparing_turns
                .lock()
                .expect("preparing turn map lock should not be poisoned");
            preparing
                .remove(&turn.local_task_id)
                .is_some_and(|preparation| preparation.cancellation_requested)
        };
        if cancelled {
            self.cleanup_cancelled_worktree(&turn, &mut ledger).await;
            self.mark_deferred_worktree_cancelled(&turn.local_task_id);
            self.finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                .await;
            return Ok(false);
        }
        let error = preparation.expect_err("failed preparation should contain an error");
        if !ledger.is_empty() {
            let worktrees = self.worktrees.clone();
            let worktree_id = turn.local_task_id.clone();
            let warnings =
                tokio::task::spawn_blocking(move || ledger.rollback(&worktrees, &worktree_id))
                    .await
                    .unwrap_or_else(|err| vec![err.to_string()]);
            if !warnings.is_empty() {
                log_executor_event(
                    "failed preparation worktree rollback warnings",
                    &[
                        ("local_task_id", turn.local_task_id.clone()),
                        ("warnings", warnings.join("; ")),
                    ],
                );
            }
        }
        self.mark_deferred_worktree_failed(&turn, &error);
        self.finish_prepared_command(&turn, command_journal::CommandState::Failed)
            .await;
        Err(error)
    }

    /// Start an admitted turn, propagating synchronous worktree preparation failures to the caller.
    pub(super) async fn launch_reserved_turn(
        &self,
        turn: SpawnTurnRequest,
    ) -> Result<bool, AppIpcError> {
        if self.turn_is_archiving_or_archived_loaded(&turn, None) {
            self.cancel_unlaunched_archived_turn(turn);
            return Ok(false);
        }
        if turn.request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true)) {
            return Ok(self.start_queued_turn(turn));
        }
        if project_preparation::needs_preparation(&turn)
            && !turn
                .request
                .extra
                .contains_key(project_preparation::DEFERRED_ENVIRONMENT)
            && !turn.request.extra.contains_key(quota_recovery::MARKER)
        {
            return self.prepare_and_start_reserved_turn(turn).await;
        }
        Ok(self.start_queued_turn(turn))
    }

    /// Start a force-started turn and wait for restore permits, deferred project preparation,
    /// and async authorization before reporting whether execution actually registered.
    pub(super) async fn launch_force_started_turn(
        &self,
        turn: SpawnTurnRequest,
    ) -> Result<ForceStartOutcome, AppIpcError> {
        if self.turn_is_archiving_or_archived_loaded(&turn, None) {
            self.cancel_unlaunched_archived_turn(turn);
            return Ok(ForceStartOutcome::NotStarted);
        }
        let deferred_environment = turn
            .request
            .extra
            .contains_key(project_preparation::DEFERRED_ENVIRONMENT);
        if turn.request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true)) {
            return match self.launch_restored_turn(turn, true).await {
                Ok(true) => Ok(ForceStartOutcome::Started),
                Ok(false) => Ok(ForceStartOutcome::NotStarted),
                Err(_) if deferred_environment => Ok(ForceStartOutcome::PreparationFailed),
                Err(error) => Err(error),
            };
        }
        if turn.request.extra.contains_key(quota_recovery::MARKER) {
            return Ok(if self.start_quota_turn_with_mode(turn, true).await {
                ForceStartOutcome::Started
            } else {
                ForceStartOutcome::NotStarted
            });
        }
        if project_preparation::needs_preparation(&turn) {
            return match self.prepare_and_start_reserved_turn_inner(turn, true).await {
                Ok(true) => Ok(ForceStartOutcome::Started),
                Ok(false) => Ok(ForceStartOutcome::NotStarted),
                Err(_) if deferred_environment => Ok(ForceStartOutcome::PreparationFailed),
                Err(error) => Err(error),
            };
        }
        Ok(if self.launch_turn_with_restore_permit(turn, None).await {
            ForceStartOutcome::Started
        } else {
            ForceStartOutcome::NotStarted
        })
    }

    async fn acquire_restore_permit_and_start(&self, turn: SpawnTurnRequest) -> bool {
        log_executor_event(
            "runtime restored turn waiting for startup permit",
            &[("local_task_id", turn.local_task_id.clone())],
        );
        let waits_for_issue = self.issue_grant_preparation_cancelled(&turn).is_some();
        let permit = tokio::select! {
            biased;
            _ = self.wait_for_issue_grant_cancellation(&turn), if waits_for_issue => None,
            permit = Arc::clone(&self.restore_startup_semaphore).acquire_owned() => permit.ok(),
        };
        if let Some(permit) = permit {
            self.start_turn_with_restore_permit(turn, Some(permit))
        } else {
            if waits_for_issue {
                self.finish_cancelled_issue_grant(&turn).await;
            }
            false
        }
    }

    async fn acquire_restore_permit_and_launch(&self, turn: SpawnTurnRequest) -> bool {
        log_executor_event(
            "runtime restored turn waiting for startup permit",
            &[("local_task_id", turn.local_task_id.clone())],
        );
        let waits_for_issue = self.issue_grant_preparation_cancelled(&turn).is_some();
        let permit = tokio::select! {
            biased;
            _ = self.wait_for_issue_grant_cancellation(&turn), if waits_for_issue => None,
            permit = Arc::clone(&self.restore_startup_semaphore).acquire_owned() => permit.ok(),
        };
        if let Some(permit) = permit {
            self.launch_turn_with_restore_permit(turn, Some(permit))
                .await
        } else {
            if waits_for_issue {
                self.finish_cancelled_issue_grant(&turn).await;
            }
            false
        }
    }

    async fn launch_restored_turn(
        &self,
        turn: SpawnTurnRequest,
        await_launch: bool,
    ) -> Result<bool, AppIpcError> {
        if self.turn_is_archiving_or_archived(&turn, None) {
            self.cancel_unlaunched_archived_turn(turn);
            return Ok(false);
        }
        if let Err(error) = self
            .record_assistant_execution_placement(&turn.request, &turn.local_task_id)
            .await
        {
            if error.code == "stand_in_role_stopped"
                && self
                    .cancel_task_with_stop_policy(
                        json!({"taskId": turn.local_task_id}),
                        Duration::from_secs(10),
                        true,
                        None,
                    )
                    .await
                    .is_ok()
            {
                return Ok(false);
            }
            self.fail_session_shell_preparation(turn, error);
            return Ok(false);
        }
        if turn.request.extra.contains_key(quota_recovery::MARKER) {
            return Ok(self.start_quota_turn_with_mode(turn, await_launch).await);
        }
        if project_preparation::needs_preparation(&turn) {
            return self
                .prepare_and_start_reserved_turn_inner(turn, await_launch)
                .await;
        }
        if await_launch {
            Ok(self.acquire_restore_permit_and_launch(turn).await)
        } else {
            Ok(self.acquire_restore_permit_and_start(turn).await)
        }
    }

    pub(super) fn start_queued_turn(&self, turn: SpawnTurnRequest) -> bool {
        if self.turn_is_archiving_or_archived_loaded(&turn, None) {
            self.cancel_unlaunched_archived_turn(turn);
            return false;
        }
        if turn.request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true)) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _ = handler.launch_restored_turn(turn, false).await;
            }));
            return true;
        }
        self.start_registered_queued_turn(turn)
    }

    fn start_registered_queued_turn(&self, turn: SpawnTurnRequest) -> bool {
        if turn.request.extra.contains_key(quota_recovery::MARKER) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _ = handler.start_quota_turn(turn).await;
            }));
            return true;
        }
        if project_preparation::needs_preparation(&turn) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _ = handler.prepare_and_start_reserved_turn(turn).await;
            }));
            return true;
        }
        if turn
            .request
            .extra
            .get(RESTORED_TURN_MARKER)
            .and_then(Value::as_bool)
            == Some(true)
        {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _ = handler.acquire_restore_permit_and_start(turn).await;
            }));
            return true;
        }
        self.start_turn(turn)
    }

    pub(super) async fn observe_execution_codex_notification(
        &self,
        local_task_id: &str,
        execution_id: u64,
        request: &ExecutionRequest,
        active_turn: Option<ActiveCodexTurn>,
        message: CodexNotification,
    ) {
        if let (Some(turn), Some(thread)) =
            (active_turn.as_ref(), codex_notification_thread_id(&message))
        {
            self.register_scoped_child_route(turn, &thread);
            // Record past a requested stop: the worker drains these before it
            // acknowledges, so the stop then sees every command it must end.
            if turn.thread_id == thread {
                if let Some(control) = self
                    .active_local_executions
                    .lock()
                    .expect("active local execution map lock should not be poisoned")
                    .get(local_task_id)
                    .filter(|control| control.execution_id == execution_id)
                {
                    control.running_commands.record(&message);
                }
            }
        }
        // Request resources do not depend on the independently owned native publication.
        if !self.is_local_task_execution_accepting_notifications(local_task_id, execution_id) {
            return;
        }
        let (Some(turn), Some(cwd)) = (active_turn, request.cwd()) else {
            return;
        };
        let (model, _) = super::hooks::hook_model_identity(request);
        let context = CodexHookContext {
            user: hook_user(request),
            session_id: turn.thread_id,
            turn_id: turn.turn_id,
            cwd: PathBuf::from(cwd),
            model,
            permission_mode: "workspace-write".into(),
        };
        match post_tool_use_from_notification(&context, &message) {
            Ok(Some(input)) => self.hook_service.dispatch(input).await,
            Ok(None) => {}
            Err(error) => log_executor_event(
                "runtime work hook notification mapping failed",
                &[("error", error.to_string())],
            ),
        }
    }

    pub(super) fn request_for_codex_event(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        turn_id: Option<&str>,
    ) -> ExecutionRequest {
        if turn_id.is_some() {
            self.store.refresh_index_from_disk_if_changed();
        }
        self.map_loaded_codex_event_request(local_task_id, request.clone(), turn_id)
    }

    // Notification routing refreshes the index before acquiring the route lock.
    // Reuse that live index for the entire notification, including child routes.
    pub(super) fn map_loaded_codex_event_request(
        &self,
        local_task_id: &str,
        mut request: ExecutionRequest,
        turn_id: Option<&str>,
    ) -> ExecutionRequest {
        request.extra.remove("standInGuidanceSources");
        let continuation = turn_id.is_some_and(|turn_id| {
            request.subtask_id = turn_id.to_owned();
            // Resolve guidance and the opening turn against the same task revision.
            self.store
                .read_loaded_indexed_task(local_task_id, |link, index| {
                    let replies = &link.runtime_handle["standInGuidanceReplies"];
                    if replies["turnId"] == turn_id {
                        request
                            .extra
                            .insert("standInGuidanceSources".into(), replies["sources"].clone());
                    }
                    let Some(client_id) = request
                        .extra
                        .get("client_user_message_id")
                        .or_else(|| request.extra.get("clientUserMessageId"))
                        .and_then(Value::as_str)
                    else {
                        return false;
                    };
                    // A new send may reuse a subtask before turn/start returns.
                    // Only this client's native binding distinguishes a continuation.
                    index
                        .first_client_turn(&link.runtime_handle, client_id)
                        .is_some_and(|initial| initial != turn_id)
                })
                == Some(true)
        });
        if request
            .extra
            .get(RESUME_GOAL_ONLY_MARKER)
            .and_then(Value::as_bool)
            == Some(true)
            || continuation
        {
            request.extra.remove("client_user_message_id");
            request.extra.remove("clientUserMessageId");
            request.extra.remove("runtime_generated_user_message");
        }
        request
    }

    pub(super) fn start_turn(&self, turn: SpawnTurnRequest) -> bool {
        self.start_turn_with_restore_permit(turn, None)
    }

    pub(super) fn schedule_restore_startup_timeout(
        &self,
        local_task_id: String,
        execution_id: u64,
        restore_startup: Arc<RestoreStartupGate>,
    ) {
        let handler = self.clone();
        tokio::spawn(async move {
            sleep(RESTORE_STARTUP_TIMEOUT).await;
            if !restore_startup.try_timeout() {
                return;
            }
            if handler.is_current_local_task_execution(&local_task_id, execution_id) {
                handler.force_settle_local_task_execution(
                    &local_task_id,
                    None,
                    "failed",
                    "restore_startup_timeout",
                );
                log_executor_event(
                    "runtime restored turn startup timed out",
                    &[("local_task_id", local_task_id)],
                );
            }
        });
    }

    pub(super) async fn launch_turn_with_restore_permit(
        &self,
        turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> bool {
        if self.turn_is_archiving_or_archived_loaded(&turn, None) {
            drop(restore_permit);
            self.cancel_unlaunched_archived_turn(turn);
            return false;
        }
        if self.issue_grant_preparation_cancelled(&turn) == Some(true) {
            super::dispatch::boxed_rpc(|| self.finish_cancelled_issue_grant(&turn)).await;
            return false;
        }
        if self.automatic_input_waits(&turn) {
            super::dispatch::boxed_rpc(|| self.park_waiting_prepared_turn(turn)).await;
            return false;
        }
        if turn.request.extra.get("standInAutomatic") == Some(&Value::Bool(true)) {
            return super::dispatch::boxed_rpc(|| self.start_automatic_turn(turn, restore_permit))
                .await;
        }
        self.launch_authorized_turn(turn, restore_permit).await
    }

    fn start_turn_with_restore_permit(
        &self,
        turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> bool {
        if self.turn_is_archiving_or_archived_loaded(&turn, None) {
            drop(restore_permit);
            self.cancel_unlaunched_archived_turn(turn);
            return false;
        }
        if self.issue_grant_preparation_cancelled(&turn) == Some(true) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                handler.finish_cancelled_issue_grant(&turn).await;
            }));
            return false;
        }
        if self.automatic_input_waits(&turn) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                handler.park_waiting_prepared_turn(turn).await;
            }));
            return false;
        }
        if turn.request.extra.get("standInAutomatic") == Some(&Value::Bool(true)) {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _ = handler.start_automatic_turn(turn, restore_permit).await;
            }));
            return true;
        }
        if self.turn_role(&turn).is_some() {
            let handler = self.clone();
            tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                handler.launch_authorized_turn(turn, restore_permit).await;
            }));
            return true;
        }
        self.start_authorized_turn(turn, restore_permit)
    }

    pub(super) fn start_authorized_turn(
        &self,
        turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> bool {
        match self.begin_authorized_turn(turn, restore_permit, None) {
            AuthorizedLaunchAction::Finished(started) => started,
            AuthorizedLaunchAction::Async {
                turn,
                restore_permit,
                refresh_credentials,
                account_role,
                revalidate_role,
            } => {
                let handler = self.clone();
                tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                    let _ = handler
                        .finish_authorized_turn_async(
                            *turn,
                            restore_permit,
                            refresh_credentials,
                            account_role,
                            revalidate_role,
                        )
                        .await;
                }));
                true
            }
        }
    }

    pub(super) async fn launch_authorized_turn(
        &self,
        turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> bool {
        let connection = match self.role_grant(&turn).await {
            Ok(connection) => connection,
            Err(error) => {
                self.fail_session_shell_preparation(turn, error);
                return false;
            }
        };
        match self.begin_authorized_turn(turn, restore_permit, connection) {
            AuthorizedLaunchAction::Finished(started) => started,
            AuthorizedLaunchAction::Async {
                turn,
                restore_permit,
                refresh_credentials,
                account_role,
                revalidate_role,
            } => {
                super::dispatch::boxed_rpc(|| {
                    self.finish_authorized_turn_async(
                        *turn,
                        restore_permit,
                        refresh_credentials,
                        account_role,
                        revalidate_role,
                    )
                })
                .await
            }
        }
    }

    pub(super) fn begin_authorized_turn(
        &self,
        mut turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        connection: Option<super::stand_in_role_grant::RoleGrant>,
    ) -> AuthorizedLaunchAction {
        if turn
            .request
            .extra
            .get("origin")
            .is_some_and(|origin| origin["initiatedBy"] == "stand_in")
        {
            if let Err(error) = self.reconcile_ci_before_launch(&turn.local_task_id) {
                self.fail_session_shell_preparation(turn, error);
                return AuthorizedLaunchAction::Finished(false);
            }
        }
        let refresh_credentials = if needs_restored_issue_credentials(&turn.request) {
            let previous = turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT).cloned();
            self.bind_saved_task_grant_account(&mut turn, false);
            if previous.as_ref().is_some_and(|account| {
                account["issueIdentity"].is_string()
                    && !super::stand_in_task_permissions::same_saved_permission_account(
                        Some(account),
                        turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT),
                    )
            }) {
                self.fail_session_shell_preparation(
                    turn,
                    super::stand_in_role_delegation::denied(),
                );
                return AuthorizedLaunchAction::Finished(false);
            }
            turn.request
                .extra
                .get(SAVED_TASK_GRANT_ACCOUNT)
                .is_some_and(|account| account["issueIdentity"].is_string())
        } else {
            false
        };
        let account_role = (!turn.request.extra.contains_key("resource_event_keys"))
            .then(|| self.bound_issue_account_role(&turn.local_task_id))
            .flatten();
        let revalidate_role =
            match self.saved_issue_role_requires_launch_verification(&turn.local_task_id) {
                Ok(required) => required,
                Err(error) => {
                    self.fail_session_shell_preparation(turn, error);
                    return AuthorizedLaunchAction::Finished(false);
                }
            };
        if account_role.is_some() || self.issue_grant_preparation_cancelled(&turn).is_some() {
            AuthorizedLaunchAction::Async {
                turn: Box::new(turn),
                restore_permit,
                refresh_credentials,
                account_role,
                revalidate_role,
            }
        } else if revalidate_role {
            // A verified specialist must own a cancellable preparation before launch.
            self.fail_session_shell_preparation(turn, super::stand_in_role_delegation::denied());
            AuthorizedLaunchAction::Finished(false)
        } else if let Some(launch) =
            self.prepare_authorized_launch(turn, restore_permit, None, connection)
        {
            launch();
            AuthorizedLaunchAction::Finished(true)
        } else {
            AuthorizedLaunchAction::Finished(false)
        }
    }

    #[inline(never)]
    async fn finish_authorized_turn_ci_grant(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Option<Result<Option<super::stand_in_task_permissions::IssueAccountGrant>, AppIpcError>>
    {
        tokio::select! {
            biased;
            _ = self.wait_for_issue_grant_cancellation(turn) => None,
            result = tokio::time::timeout(
                ISSUE_ACCOUNT_GRANT_TIMEOUT,
                super::dispatch::boxed_rpc(|| async {
                    self.authorize_queued_ci(&turn.local_task_id, &turn.request, true)
                        .await?;
                    match self.bound_issue_account_role(&turn.local_task_id) {
                        Some(role) => self.read_issue_account_grant(role).await.map(Some),
                        None => Ok(None),
                    }
                }),
            ) => Some(result.unwrap_or_else(|_| Err(AppIpcError::new(
                "cloud_unavailable",
                "Timed out verifying CI wait authority",
            )))),
        }
    }

    #[inline(never)]
    async fn finish_authorized_turn_refresh_credentials(
        &self,
        turn: &mut SpawnTurnRequest,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<
        Option<Result<Option<super::stand_in_task_permissions::IssueAccountGrant>, AppIpcError>>,
        (),
    > {
        let used_restore_permit = restore_permit.take().is_some();
        let mut uncredentialed = turn.request.clone();
        uncredentialed.clear_backend_credentials();
        uncredentialed
            .extra
            .remove(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT);
        let refreshed = match self
            .validate_saved_task_grant_account(&turn.local_task_id, &uncredentialed)
        {
            Ok(Some(connection)) => tokio::select! {
                biased;
                _ = self.wait_for_issue_grant_cancellation(turn) => None,
                result = tokio::time::timeout(
                    ISSUE_ACCOUNT_GRANT_TIMEOUT,
                    async {
                        let _permit = self.restore_issue_materialization_semaphore.acquire().await
                            .map_err(|_| AppIpcError::new("runtime_unavailable", "Issue credential restoration is unavailable"))?;
                        self.refresh_restored_issue_credentials(turn, &connection).await
                    },
                ) => Some(result.unwrap_or_else(|_| Err(AppIpcError::new(
                    "cloud_unavailable", "Timed out restoring Issue credentials",
                )))),
            },
            Ok(None) => Some(Err(super::stand_in_role_delegation::denied())),
            Err(error) => Some(Err(error)),
        };
        if matches!(&refreshed, Some(Err(error)) if matches!(error.code.as_str(), CONTROL_ACCOUNT_PENDING | ISSUE_DEVICE_REGISTRATION_PENDING))
        {
            return Err(());
        }
        let refreshed = if used_restore_permit && matches!(refreshed, Some(Ok(_))) {
            tokio::select! {
                biased;
                _ = self.wait_for_issue_grant_cancellation(turn) => None,
                permit = Arc::clone(&self.restore_startup_semaphore).acquire_owned() => {
                    match permit {
                        Ok(permit) => {
                            *restore_permit = Some(permit);
                            refreshed
                        }
                        Err(_) => Some(Err(AppIpcError::new(
                            "runtime_unavailable", "Unable to acquire an Issue restore permit",
                        ))),
                    }
                }
            }
        } else {
            refreshed
        };
        Ok(refreshed.map(|result| {
            result.map(|credentials| {
                turn.request.auth_token = credentials.auth_token;
                turn.request.runtime_auth_token = credentials.runtime_auth_token;
                turn.request.skill_identity_token = credentials.skill_identity_token;
                turn.request.backend_url = credentials.backend_url;
                if let Some(payload) = turn.send_payload.as_mut() {
                    for field in ["executionRequest", "execution_request"] {
                        if let Some(request) = payload.get_mut(field).and_then(Value::as_object_mut)
                        {
                            for credential in [
                                "auth_token",
                                "runtime_auth_token",
                                "skill_identity_token",
                                "backend_url",
                                super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT,
                            ] {
                                request.remove(credential);
                            }
                        }
                    }
                }
                if let Some(account) = credentials
                    .extra
                    .get(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT)
                {
                    turn.request.extra.insert(
                        super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT.into(),
                        account.clone(),
                    );
                }
                None
            })
        }))
    }

    #[inline(never)]
    async fn finish_authorized_turn_account_grant(
        &self,
        turn: &SpawnTurnRequest,
        role: super::stand_in_task_permissions::IssueAccountRole,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Option<Result<Option<super::stand_in_task_permissions::IssueAccountGrant>, AppIpcError>>
    {
        tokio::select! {
            biased;
            _ = self.wait_for_issue_grant_cancellation(turn) => None,
            grant = self.wait_for_issue_account_grant(turn, role, restore_permit) => grant,
        }
    }

    #[inline(never)]
    async fn finish_authorized_turn_revalidate_role(
        &self,
        turn: &SpawnTurnRequest,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<Option<Result<issue_role_launch::IssueRoleLaunch, AppIpcError>>, ()> {
        let ci_ok = if super::control::connection_events::ci::is_ci_input(&turn.request) {
            tokio::select! {
                biased;
                _ = self.wait_for_issue_grant_cancellation(turn) => None,
                result = tokio::time::timeout(
                    ISSUE_ACCOUNT_GRANT_TIMEOUT,
                    super::dispatch::boxed_rpc(|| {
                        self.authorize_queued_ci(&turn.local_task_id, &turn.request, false)
                    }),
                ) => {
                    Some(result.unwrap_or_else(|_| Err(AppIpcError::new(
                        "cloud_unavailable",
                        "Timed out verifying CI wait authority",
                    ))))
                }
            }
        } else {
            Some(Ok(()))
        };
        if matches!(&ci_ok, Some(Err(error)) if error.code == "cloud_unavailable")
            && self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .waiting_for_control_account(turn)
        {
            return Err(());
        }
        Ok(match ci_ok {
            None => None,
            Some(Err(error)) => Some(Err(error)),
            Some(Ok(())) => {
                super::dispatch::boxed_rpc(|| {
                    self.wait_for_saved_issue_role_launch(turn, restore_permit)
                })
                .await
            }
        })
    }

    pub(super) async fn finish_authorized_turn_async(
        &self,
        mut turn: SpawnTurnRequest,
        mut restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        refresh_credentials: bool,
        account_role: Option<super::stand_in_task_permissions::IssueAccountRole>,
        revalidate_role: bool,
    ) -> bool {
        let mut role_launch = None;
        let mut park_turn = false;
        let grant = if !revalidate_role
            && super::control::connection_events::ci::is_ci_input(&turn.request)
        {
            let checked =
                super::dispatch::boxed_rpc(|| self.finish_authorized_turn_ci_grant(&turn)).await;
            if matches!(&checked, Some(Err(error)) if error.code == "cloud_unavailable")
                && self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .waiting_for_control_account(&turn)
            {
                park_turn = true;
            }
            checked
        } else if refresh_credentials {
            match super::dispatch::boxed_rpc(|| {
                self.finish_authorized_turn_refresh_credentials(&mut turn, &mut restore_permit)
            })
            .await
            {
                Ok(grant) => grant,
                Err(()) => {
                    park_turn = true;
                    None
                }
            }
        } else if revalidate_role {
            match self.validate_saved_task_grant_account(&turn.local_task_id, &turn.request) {
                Err(error) if error.code == CONTROL_ACCOUNT_PENDING => {
                    park_turn = true;
                    None
                }
                Err(error) => Some(Err(error)),
                Ok(_) => Some(Ok(None)),
            }
        } else if let Some(role) = account_role {
            super::dispatch::boxed_rpc(|| {
                self.finish_authorized_turn_account_grant(&turn, role, &mut restore_permit)
            })
            .await
        } else {
            Some(Ok(None))
        };
        // Credential restoration must not bypass the specialist's Issue check
        // or the queued CI binding checks.
        let grant = if !park_turn && revalidate_role && matches!(grant, Some(Ok(_))) {
            match super::dispatch::boxed_rpc(|| {
                self.finish_authorized_turn_revalidate_role(&turn, &mut restore_permit)
            })
            .await
            {
                Ok(result) => result.map(|result| {
                    result.map(|launch| {
                        role_launch = Some(launch);
                        None
                    })
                }),
                Err(()) => {
                    park_turn = true;
                    None
                }
            }
        } else {
            grant
        };
        if park_turn {
            drop(restore_permit);
            super::dispatch::boxed_rpc(|| self.park_waiting_prepared_turn(turn)).await;
            self.quota_wake.notify_one();
            return false;
        }
        let task = turn.local_task_id.clone();
        let owner = turn.reservation_owner();
        let (proof, role_guard, send, handing_off) = match role_launch {
            Some(launch) => (
                Some(launch.proof),
                Some(launch.processing),
                launch.send,
                launch.handing_off,
            ),
            None => {
                let send = self.task_send_gate(&task).lock_owned().await;
                let handing_off = self.set_issue_reservation_handoff(&task, owner, true).await;
                (None, None, send, handing_off)
            }
        };
        let cancelled = self.issue_grant_preparation_cancelled(&turn);
        let mut cancelled_projection = None;
        let grant = grant
            .filter(|_| handing_off && cancelled == Some(false))
            .map(|result| {
                result.and_then(|grant| {
                    if let Some(proof) = proof.as_ref() {
                        let attempt = turn
                            .request
                            .extra
                            .get("standInDelegation")
                            .filter(|delegation| delegation.is_object())
                            .map(|delegation| delegation["attempt"].as_u64().unwrap_or_default());
                        self.saved_issue_role_launch_still_current(&task, attempt, proof)?;
                    }
                    Ok(grant)
                })
            });
        let (state, failed_projection) = match grant {
            Some(Ok(grant)) => {
                let launch = self.prepare_authorized_launch(turn, restore_permit, grant, None);
                self.set_issue_reservation_handoff(&task, owner, false)
                    .await;
                drop(send);
                drop(role_guard);
                if let Some(launch) = launch {
                    launch();
                    return true;
                }
                return false;
            }
            Some(Err(error)) => {
                let projection = self
                    .store
                    .update_task(&task, |link| {
                        fail_unlaunched_turn(link, &turn.request, &error);
                    })
                    .map(Box::new);
                (command_journal::CommandState::Failed, projection)
            }
            None => {
                if handing_off && cancelled == Some(true) {
                    cancelled_projection = self.settle_unlaunched_issue_grant(&task).map(Box::new);
                }
                (command_journal::CommandState::Cancelled, None)
            }
        };
        self.take_issue_grant_preparation(&turn);
        drop(send);
        drop(role_guard);
        drop(restore_permit);
        super::dispatch::boxed_rpc(|| self.finish_prepared_command(&turn, state)).await;
        self.publish_cancelled_issue_grant(&turn, cancelled_projection.map(|b| *b));
        if let Some(link) = failed_projection {
            self.record_unlaunched_stand_in_completion(&turn, &link, "failed");
        }
        false
    }

    async fn refresh_restored_issue_credentials(
        &self,
        turn: &SpawnTurnRequest,
        connection: &ConnectionConfig,
    ) -> Result<ExecutionRequest, AppIpcError> {
        let mut payload = turn
            .send_payload
            .clone()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let mut request = turn.request.clone();
        request.clear_backend_credentials();
        request
            .extra
            .remove(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT);
        payload["executionRequest"] = serde_json::to_value(request).map_err(|_| {
            AppIpcError::new("invalid_params", "Cannot restore Issue execution request")
        })?;
        payload["taskId"] = json!(turn.local_task_id);
        if payload["message"].is_null() {
            payload["message"] = turn.request.prompt.clone();
        }
        let payload = self
            .materialize_saved_issue_continuation(payload, Some(connection))
            .await?;
        execution_request(&payload)
            .filter(|request| {
                request
                    .extra
                    .get(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT)
                    .is_some_and(|account| account["taskId"] == turn.local_task_id)
            })
            .ok_or_else(super::stand_in_role_delegation::denied)
    }

    pub(super) async fn finish_cancelled_issue_grant(&self, turn: &SpawnTurnRequest) {
        let task = &turn.local_task_id;
        let gate = self.task_send_gate(task);
        let send = gate.lock().await;
        let handing_off = self
            .set_issue_reservation_handoff(task, turn.reservation_owner(), true)
            .await;
        let preparation = self.take_issue_grant_preparation(turn);
        let projection = if handing_off && preparation.is_some() {
            self.settle_unlaunched_issue_grant(task)
        } else {
            None
        };
        drop(send);
        self.finish_prepared_command(turn, command_journal::CommandState::Cancelled)
            .await;
        self.publish_cancelled_issue_grant(turn, projection);
    }

    fn settle_unlaunched_issue_grant(&self, task: &str) -> Option<(RuntimeTaskLink, i64)> {
        if self.is_active_local_task(task) {
            return None;
        }
        let observed_at = super::robot_queue_rpc::next_runtime_status_observation();
        let mut settled = false;
        let link = self.store.update_task_clearing_messages(task, |link| {
            use crate::runtime_work::lifecycle::{native_execution_state, NativeExecutionPhase};
            if link.interaction_status.is_none()
                && native_execution_state(link).is_some_and(|state| {
                    state.awaits_admission()
                        || (state.phase == NativeExecutionPhase::Starting
                            && state.process_generation.is_none()
                            && state.request_turn_id.is_none())
                })
            {
                super::execution_control::settle_local_execution_link(link, None, "cancelled");
                settled = true;
            }
        })?;
        settled.then_some((link, observed_at))
    }

    fn publish_cancelled_issue_grant(
        &self,
        turn: &SpawnTurnRequest,
        projection: Option<(RuntimeTaskLink, i64)>,
    ) {
        if let Some((link, observed_at)) = projection {
            self.project_runtime_link_status_at(&link, observed_at);
            self.record_unlaunched_stand_in_completion(turn, &link, "cancelled");
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &link.local_task_id);
        }
    }

    pub(super) fn issue_grant_preparation_cancelled(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Option<bool> {
        let owner = turn.reservation_owner()?;
        self.preparing_turns
            .lock()
            .expect("preparation map poisoned")
            .get(&turn.local_task_id)
            .filter(|preparation| preparation.issue_grant_owner == Some(owner))
            .map(|preparation| preparation.cancellation_requested)
    }

    async fn wait_for_issue_grant_cancellation(&self, turn: &SpawnTurnRequest) {
        while self.issue_grant_preparation_cancelled(turn) == Some(false) {
            sleep(Duration::from_millis(WORKTREE_PREPARATION_STOP_WAIT_MS)).await;
        }
    }

    pub(super) fn take_issue_grant_preparation(&self, turn: &SpawnTurnRequest) -> Option<bool> {
        let owner = turn.reservation_owner()?;
        let mut preparing = self
            .preparing_turns
            .lock()
            .expect("preparation map poisoned");
        let pending = preparing.get_mut(&turn.local_task_id)?;
        if pending.issue_grant_owner != Some(owner) {
            return None;
        }
        let cancelled = pending.cancellation_requested;
        if pending.quota_recheck.is_some() {
            pending.issue_grant_owner = None;
        } else {
            preparing.remove(&turn.local_task_id);
        }
        Some(cancelled)
    }

    pub(super) fn claim_issue_grant_parking(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<Option<PreparingTurn>, ()> {
        let mut preparing = self
            .preparing_turns
            .lock()
            .expect("preparation map poisoned");
        if let Some(pending) = preparing.get(&turn.local_task_id).filter(|pending| {
            pending.issue_grant_owner.is_some()
                && pending.issue_grant_owner == turn.reservation_owner()
        }) {
            if pending.cancellation_requested {
                return Err(());
            }
            return Ok(preparing.remove(&turn.local_task_id));
        }
        Ok(None)
    }

    async fn set_issue_reservation_handoff(
        &self,
        task: &str,
        owner: Option<ReservationOwner>,
        handing_off: bool,
    ) -> bool {
        // Queue rollbacks must not erase changes to a reservation's handoff.
        let _operation = self.turn_queue_operation.lock().await;
        self.turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .set_reservation_handoff(task, owner, handing_off)
    }

    async fn wait_for_issue_account_grant(
        &self,
        turn: &SpawnTurnRequest,
        role: super::stand_in_task_permissions::IssueAccountRole,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Option<Result<Option<super::stand_in_task_permissions::IssueAccountGrant>, AppIpcError>>
    {
        let mut role = role;
        let mut delay = Duration::from_secs(1);
        let mut remaining = ISSUE_ACCOUNT_GRANT_TIMEOUT;
        let uses_restore_permit = restore_permit.is_some();
        let timeout_error = || {
            AppIpcError::new(
                "cloud_unavailable",
                "Timed out waiting for the Issue account grant",
            )
        };
        loop {
            let started = tokio::time::Instant::now();
            let result =
                match tokio::time::timeout(remaining, self.read_issue_account_grant(role)).await {
                    Ok(result) => result,
                    Err(_) => return Some(Err(timeout_error())),
                };
            match result {
                Ok(grant) => return Some(Ok(Some(grant))),
                Err(error)
                    if !super::stand_in_role_delegation::retryable_role_dispatch(&error.code) =>
                {
                    return Some(Err(error));
                }
                Err(_) => {}
            }
            drop(restore_permit.take());
            sleep(delay.min(remaining.saturating_sub(started.elapsed()))).await;
            remaining = remaining.saturating_sub(started.elapsed());
            self.with_reservation_owner(&turn.local_task_id, turn.reservation_owner(), || ())?;
            if remaining.is_zero() {
                return Some(Err(timeout_error()));
            }
            if uses_restore_permit {
                // Local restore throttling is independent of the remote grant deadline.
                let permit = Arc::clone(&self.restore_startup_semaphore).acquire_owned();
                tokio::pin!(permit);
                let permit = loop {
                    tokio::select! {
                        result = &mut permit => break result,
                        _ = sleep(Duration::from_secs(1)) => {
                            self.with_reservation_owner(
                                &turn.local_task_id,
                                turn.reservation_owner(),
                                || (),
                            )?;
                        }
                    }
                };
                *restore_permit = match permit {
                    Ok(permit) => Some(permit),
                    Err(_) => {
                        return Some(Err(AppIpcError::new(
                            "runtime_unavailable",
                            "Unable to acquire an Issue restore permit",
                        )));
                    }
                };
                self.with_reservation_owner(&turn.local_task_id, turn.reservation_owner(), || ())?;
            }
            let Some(current) = self.bound_issue_account_role(&turn.local_task_id) else {
                // An owner can add an explicit task override while authorization is pending.
                return Some(Ok(None));
            };
            role = current;
            delay = (delay * 2).min(Duration::from_secs(60));
        }
    }

    fn turn_is_archiving_or_archived_loaded(
        &self,
        turn: &SpawnTurnRequest,
        binding: Option<&platform_turns::Delivery>,
    ) -> bool {
        if self.is_task_archiving_or_archived_loaded(&turn.local_task_id) {
            return true;
        }
        if let Some(session) = binding.and_then(|delivery| delivery.local_session.as_deref()) {
            return self.is_task_archiving_or_archived_loaded(session);
        }
        if turn.platform_command.is_some() {
            return self
                .delivery_for_turn(turn)
                .and_then(|delivery| delivery.local_session.clone())
                .is_some_and(|session| self.is_task_archiving_or_archived_loaded(&session));
        }
        false
    }

    fn turn_is_archiving_or_archived(
        &self,
        turn: &SpawnTurnRequest,
        binding: Option<&platform_turns::Delivery>,
    ) -> bool {
        self.store.refresh_index_from_disk_if_changed();
        self.turn_is_archiving_or_archived_loaded(turn, binding)
    }

    fn clear_unlaunched_turn_preparation(&self, turn: &SpawnTurnRequest) {
        let mut preparing = self
            .preparing_turns
            .lock()
            .expect("preparation map poisoned");
        let should_remove = preparing.get(&turn.local_task_id).is_some_and(|pending| {
            match (pending.reservation_owner, turn.reservation_owner()) {
                (Some(pending_owner), Some(turn_owner)) => pending_owner == turn_owner,
                (None, _) => {
                    pending.issue_grant_owner.is_none()
                        || pending.issue_grant_owner == turn.reservation_owner()
                }
                (Some(_), None) => false,
            }
        });
        if should_remove {
            preparing.remove(&turn.local_task_id);
        }
    }

    pub(in crate::runtime_work::handler) fn fail_removed_handoff_turn(
        &self,
        turn: &SpawnTurnRequest,
    ) {
        if turn
            .request
            .extra
            .get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
            == Some(&Value::Bool(true))
        {
            if let (Some(seg_id), Some(launch_token)) = (
                turn.request
                    .extra
                    .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
                    .and_then(Value::as_str),
                turn.request
                    .extra
                    .get("handoffLaunchToken")
                    .and_then(Value::as_str),
            ) {
                // A peer discarding its copy of a queue entry cannot fail the owner's launch.
                if launch_token.split_once(':').map(|(owner, _)| owner)
                    != Some(self.boot_id.as_str())
                {
                    return;
                }
                self.fail_handoff_launch(&turn.local_task_id, seg_id, launch_token);
            }
        }
    }

    fn is_stale_queued_handoff_turn(&self, turn: &SpawnTurnRequest) -> bool {
        if turn
            .request
            .extra
            .get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
            != Some(&Value::Bool(true))
        {
            return false;
        }
        let boot_prefix = format!("{}:", self.boot_id);
        let Some(turn_token) = turn
            .request
            .extra
            .get("handoffLaunchToken")
            .and_then(Value::as_str)
        else {
            return true;
        };
        if !turn_token.starts_with(&boot_prefix) {
            return true;
        }
        let Some(seg_id) = turn
            .request
            .extra
            .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
            .and_then(Value::as_str)
        else {
            return true;
        };
        let Some(seg) = self
            .store
            .handoff_segment_by_id(&turn.local_task_id, seg_id)
            .ok()
            .flatten()
        else {
            return true;
        };
        seg.launch_token.as_deref() != Some(turn_token)
            || !matches!(
                seg.execution_state,
                crate::runtime_work::store::HandoffExecutionState::PendingLaunch
                    | crate::runtime_work::store::HandoffExecutionState::Running
            )
    }

    fn cancel_unlaunched_archived_turn(&self, turn: SpawnTurnRequest) {
        self.clear_unlaunched_turn_preparation(&turn);
        self.fail_removed_handoff_turn(&turn);
        let platform_delivery = turn.platform_command.as_ref().and_then(|command_id| {
            let key = (turn.local_task_id.clone(), command_id.clone());
            self.turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .remove_platform_turn(&key)
                .map(|delivery| (key, delivery))
        });
        let handler = self.clone();
        tokio::spawn(async move {
            handler
                .finish_owned_scheduled_turn(&turn.local_task_id, turn.reservation_owner())
                .await;
            if let Some((key, delivery)) = platform_delivery {
                if let Err(error) = delivery.deliver_queue_cancellation(&handler, &key).await {
                    log_executor_event(
                        "runtime work archived platform turn cancellation failed",
                        &[
                            ("platform_task_id", key.0),
                            ("command_id", key.1),
                            ("error", error.message),
                        ],
                    );
                }
            } else if turn.platform_command.is_none() {
                handler
                    .finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                    .await;
            }
        });
    }

    pub(super) fn prepare_authorized_launch(
        &self,
        turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        issue_grant: Option<super::stand_in_task_permissions::IssueAccountGrant>,
        connection: Option<super::stand_in_role_grant::RoleGrant>,
    ) -> Option<impl FnOnce() + Send + '_> {
        self.store.refresh_index_from_disk_if_changed();
        let _lifecycle_guard = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("stand-in lifecycle gate poisoned");
        let binding = self.delivery_for_turn(&turn);
        let missing_platform_delivery = turn.platform_command.is_some() && binding.is_none();
        let reservation_revoked = turn.reservation_owner().is_some_and(|expected| {
            self.turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .reservation_owner(&turn.local_task_id)
                != Some(expected)
        });
        if self.turn_is_archiving_or_archived_loaded(&turn, binding.as_deref())
            || missing_platform_delivery
            || reservation_revoked
        {
            drop(restore_permit);
            self.cancel_unlaunched_archived_turn(turn);
            return None;
        }
        let provider_turn_id = (binding.is_none()
            && matches!(turn.runtime.as_str(), "claude_code" | "acp"))
        .then(|| turn.request.subtask_id.clone());
        let shell = match binding {
            Some(binding) => {
                self.take_issue_grant_preparation(&turn);
                Some(self.prepare_delivery_shell(turn, binding))
            }
            None => self.prepare_session_shell(
                turn,
                restore_permit,
                issue_grant.as_ref(),
                connection.as_ref(),
            ),
        };
        shell.map(|mut shell| {
            shell.provider_turn_id = provider_turn_id;
            self.register_shell_turn(shell)
        })
    }

    pub(super) fn fail_session_shell_preparation(
        &self,
        turn: SpawnTurnRequest,
        error: AppIpcError,
    ) {
        let projection = self
            .with_reservation_owner(&turn.local_task_id, turn.reservation_owner(), || {
                self.store.update_task(&turn.local_task_id, |link| {
                    if link.status != "archived" {
                        fail_unlaunched_turn(link, &turn.request, &error);
                    }
                })
            })
            .flatten();
        if let Some(link) = projection {
            self.record_unlaunched_stand_in_completion(&turn, &link, "failed");
        }
        let handler = self.clone();
        tokio::spawn(async move {
            handler
                .finish_prepared_command(&turn, command_journal::CommandState::Failed)
                .await;
        });
    }

    fn prepare_session_shell(
        &self,
        mut turn: SpawnTurnRequest,
        restore_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        issue_grant: Option<&super::stand_in_task_permissions::IssueAccountGrant>,
        connection: Option<&super::stand_in_role_grant::RoleGrant>,
    ) -> Option<PreparedShell<'_>> {
        // Earlier queue records did not persist the account required by an already-bound grant.
        let queued_grant_account = turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT).cloned();
        self.bind_saved_task_grant_account(&mut turn, false);
        let protected_automatic = turn
            .request
            .extra
            .contains_key(super::super::stand_in_task_permissions::TASK_PERMISSION_REVISION);
        if (protected_automatic
            || queued_grant_account
                .as_ref()
                .is_some_and(|account| account.get("issueIdentity").is_some()))
            && !super::stand_in_task_permissions::same_saved_permission_account(
                queued_grant_account.as_ref(),
                turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT),
            )
        {
            self.fail_session_shell_preparation(turn, super::stand_in_role_delegation::denied());
            return None;
        }
        let control_connection = match self
            .validate_stand_in_lifecycle(&turn.request, &turn.local_task_id)
            .and_then(|()| {
                self.validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            }) {
            Ok(connection) => connection,
            Err(error) if error.code == CONTROL_ACCOUNT_PENDING => {
                let handler = self.clone();
                tokio::spawn(async move {
                    drop(restore_permit);
                    handler.park_waiting_prepared_turn(turn).await;
                    handler.quota_wake.notify_one();
                });
                return None;
            }
            Err(error) => {
                self.fail_session_shell_preparation(turn, error);
                return None;
            }
        };
        let replace_unscoped_credentials =
            control_connection.is_some() && !Self::preserves_saved_grant_credentials(&turn.request);
        if let Some(owner) = control_connection
            .as_ref()
            .and_then(|scope| scope.authenticated_user_id)
        {
            turn.request.extra.insert("user_id".into(), json!(owner));
        }
        let runtime_actor = turn
            .request
            .extra
            .remove(super::runtime_rpc::REMOTE_RUNTIME_USER)
            .and_then(|v| v.as_i64());
        if turn
            .request
            .extra
            .remove(super::runtime_rpc::REMOTE_PERSONAL_RUNTIME_IDENTITY)
            == Some(Value::Bool(true))
            && !turn.request.project_group_execution()
            && !self
                .store
                .read_task(&turn.local_task_id, |link| {
                    personal_runtime_scope(&turn.request, &link.runtime_handle)
                        || private_assistant_turn(
                            &turn.request,
                            &link.runtime_handle,
                            runtime_actor,
                        )
                })
                .unwrap_or(false)
        {
            turn.request.runtime_auth_token = None;
        }
        let restored_bot_grants =
            match self.restore_personal_bot_grants(&turn.local_task_id, &mut turn.request) {
                Ok(restored) => restored,
                Err(error) => {
                    self.fail_session_shell_preparation(turn, error);
                    return None;
                }
            };
        if self.automatic_input_waits(&turn) {
            let handler = self.clone();
            tokio::spawn(async move {
                handler.park_waiting_prepared_turn(turn).await;
            });
            return None;
        }
        self.take_issue_grant_preparation(&turn);
        if !self.stand_in_owner_request_matches(&turn.request, &turn.local_task_id)
            || turn
                .scoped_followup
                .as_ref()
                .is_some_and(|scope| !scope.is_after_last_stop(self))
        {
            let handler = self.clone();
            tokio::spawn(async move {
                handler
                    .finish_prepared_command(&turn, command_journal::CommandState::Cancelled)
                    .await;
            });
            return None;
        }
        let schedule_grant =
            match self.validate_stand_in_schedule_start(&turn.request, &turn.local_task_id) {
                Ok(grant) => grant,
                Err(error) => {
                    self.reject_stand_in_schedule_turn(&turn.request, &turn.local_task_id, error);
                    return None;
                }
            };
        if let Err(error) = self.apply_stand_in_turn_permissions(&mut turn, issue_grant) {
            self.fail_session_shell_preparation(turn, error);
            return None;
        }
        let connection = if turn.request.extra.get("standInAutomatic") == Some(&Value::Bool(true)) {
            // Already checked under the per-user automatic processing gate.
            connection
        } else if turn.request.extra.contains_key("standInSourceBindings")
            && turn.request.extra.get("origin").is_some_and(|origin| {
                origin["initiatedBy"] == "stand_in"
                    && matches!(
                        origin["type"].as_str(),
                        Some("connection_work" | "dingtalk_work")
                    )
            })
        {
            match self.refresh_source_policy(&turn.local_task_id, &turn.runtime, &mut turn.request)
            {
                Ok(true) => connection,
                Ok(false) => None,
                Err(error) => {
                    self.fail_session_shell_preparation(turn, error);
                    return None;
                }
            }
        } else {
            connection
        };
        // Pin the same backend for grant validation and credential binding.
        let backend =
            control_connection.or_else(|| self.backend_connection_for_launch(&turn.request));
        let inherit_local_grant = self.apply_role_grant(&mut turn, connection, backend.as_ref());
        if inherit_local_grant {
            turn.request.stand_in_task_permissions = schedule_grant;
        }
        let task_policy = self.store.read_task(&turn.local_task_id, |link| {
            super::providers::session_permission_policy(&turn.runtime, &turn.request, link)
        });
        let has_task_link = task_policy.is_some();
        let permission_revision = match task_policy.transpose() {
            Ok(revision) => revision.flatten(),
            Err(error) => {
                self.fail_session_shell_preparation(turn, error);
                return None;
            }
        };
        let direct_private_owner = super::providers::allows_direct_private_owner(&turn);
        if let Some(expected) = turn
            .request
            .extra
            .remove(super::conversation_sessions::AUTOMATIC_SEGMENT_FROM)
        {
            let still_eligible = self
                .store
                .read_task(&turn.local_task_id, |link| {
                    link.thread_id.as_deref() == expected.as_str()
                        && link.interaction_status.is_none()
                        && link.goal_status.as_deref() != Some("active")
                        && !super::stand_in_subagents::has_pending_native_children(link)
                        && link.status != "archived"
                })
                .unwrap_or(false);
            if !still_eligible {
                turn.request.new_session = false;
                if let Some(context) = turn
                    .request
                    .extra
                    .get_mut("additionalContext")
                    .and_then(Value::as_object_mut)
                {
                    context.remove(super::conversation_sessions::SEGMENT_CONTEXT);
                }
            }
        }
        if let Some(payload) = turn.send_payload.as_ref() {
            if !turn.request.new_session {
                if let Some(link) = self
                    .local_task_link(&turn.local_task_id)
                    .filter(super::super::conversation_sessions::is_identity_conversation)
                {
                    turn.resume_thread_id = link.thread_id;
                }
            }
            let thread_id = turn
                .resume_thread_id
                .as_deref()
                .or(turn.direct_thread_id.as_deref())
                .or(turn.fork_thread_id.as_deref())
                .unwrap_or_default();
            let workspace_path = turn
                .request
                .project_workspace_path
                .as_deref()
                .unwrap_or_default();
            // Guidance corrections edit a second, existing prompt. An ordinary
            // handoff only writes its opening prompt and the admitted request.
            if let Some(launch) = super::providers::handoff_launch(&turn.request)
                .filter(|_| guidance_correction(payload).is_none())
            {
                let write = self.store.record_handoff_launch(
                    &turn.local_task_id,
                    launch,
                    user_message_presentation(payload),
                    |link| {
                        super::tasks::apply_send_metadata(
                            link,
                            thread_id,
                            workspace_path,
                            &turn.request,
                            payload,
                        );
                        store_runtime_execution_request(&mut link.runtime_handle, &turn.request);
                    },
                );
                match write {
                    Ok(Some(())) => {}
                    Ok(None) => {
                        self.cancel_unlaunched_archived_turn(turn);
                        return None;
                    }
                    Err(error) => {
                        self.fail_removed_handoff_turn(&turn);
                        self.fail_session_shell_preparation(
                            turn,
                            AppIpcError::new("storage_error", error.to_string()),
                        );
                        return None;
                    }
                }
            } else {
                self.mark_task_running_for_send(
                    &turn.local_task_id,
                    thread_id,
                    workspace_path,
                    &turn.request,
                    payload,
                );
                self.store.update_task(&turn.local_task_id, |link| {
                    store_runtime_execution_request(&mut link.runtime_handle, &turn.request);
                });
            }
        }
        let claude_resumed = is_claude_runtime(&turn.runtime)
            && (self
                .store
                .read_task(&turn.local_task_id, |link| {
                    link.runtime_handle
                        .pointer("/executorSession/sessionId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| !id.is_empty())
                })
                .unwrap_or(false)
                || crate::agent_session::resumed_session_id(&turn.request).is_some());
        let resumed = !turn.request.new_session
            && (turn.resume_thread_id.is_some()
                || turn.direct_thread_id.is_some()
                || claude_resumed);
        turn.restore_direct_owner();
        turn.request.extra.remove(RESTORED_TURN_MARKER);
        let restore_startup = restore_permit.map(RestoreStartupGate::new);
        turn.request.extra.insert(
            "runtimeLocalTaskId".to_owned(),
            Value::String(turn.local_task_id.clone()),
        );
        Self::apply_backend_connection_with_snapshot(
            &mut turn.request,
            backend,
            replace_unscoped_credentials,
        );
        let original_quota_model = turn
            .request
            .extra
            .contains_key(quota_recovery::MARKER)
            .then(|| turn.request.model_config.clone());
        let execution_context = self
            .resolve_local_model_reference(&mut turn.request, &turn.local_task_id)
            .and_then(|()| {
                original_quota_model.as_ref().map_or(Ok(()), |original| {
                    quota_recovery::validate_model(original, &turn.request.model_config)
                })
            })
            .map_err(|error| error.message)
            .and_then(|_| {
                self.refresh_stand_in_context_for_turn(
                    &turn.local_task_id,
                    resumed,
                    &mut turn.request,
                    inherit_local_grant,
                )
            });
        // The source request must qualify before the host injects its own context.
        let portable_input = is_codex_runtime(&turn.runtime)
            .then(|| super::transcript_sync::codex_portable_candidate_input(&turn.request))
            .flatten();
        crate::runtime_work::api_context::inject_current_session(
            &mut turn.request,
            &self.device_id,
            &turn.local_task_id,
        );
        self.prepare_provider_session(
            turn,
            super::providers::SessionContext {
                restore_startup,
                execution_context,
                portable_input,
                direct_private_owner,
                restored_bot_grants,
                has_task_link,
                permission_revision,
            },
        )
    }

    pub(super) fn is_queued_local_task(&self, local_task_id: &str) -> bool {
        self.queued_local_task_position(local_task_id).is_some()
    }

    pub(super) fn queued_local_task_position(&self, local_task_id: &str) -> Option<usize> {
        self.turn_scheduler
            .lock()
            .expect("runtime turn scheduler lock should not be poisoned")
            .queued_position(local_task_id)
    }

    pub(super) fn is_busy_for_message_sequence(&self, task: &str) -> bool {
        // Multiple pending wakeups can observe the same queued task. Consult
        // native storage only when memory cannot already establish liveness.
        self.is_active_local_task(task)
            || self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .has_queued_task(task)
            || self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .contains_key(task)
            || self.native_task_holds_capacity(task)
    }

    pub(super) fn is_busy_local_task(&self, local_task_id: &str) -> bool {
        self.is_active_local_task(local_task_id)
            || self.native_task_holds_capacity(local_task_id)
            || self.is_queued_local_task(local_task_id)
            || self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .contains_key(local_task_id)
    }

    async fn persist_removed_queued_turns(
        &self,
        mut before_entries: HashMap<String, (i64, SpawnTurnRequest)>,
        after_entries: Vec<(String, i64, SpawnTurnRequest)>,
    ) -> Result<(), AppIpcError> {
        let mut changes = turn_queue_store::Changes {
            replace: false,
            keep_quota_rechecks: true,
            ..Default::default()
        };
        let mut changed_turns = VecDeque::new();
        let mut replaced = Vec::new();
        for (key, seq, turn) in after_entries {
            match before_entries.remove(&key) {
                Some((old_seq, before)) if before == turn => {
                    if old_seq != seq {
                        changes.moved.push((key, seq));
                    }
                }
                before => {
                    if let Some((_, previous_turn)) = before {
                        replaced.push(previous_turn);
                    }
                    changes.queued.push((key, seq, turn.clone()));
                    changed_turns.push_back(turn);
                }
            }
        }
        let mut commands = {
            let saved = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            before_entries
                .values()
                .map(|(_, turn)| turn)
                .chain(replaced.iter())
                .chain(changed_turns.iter())
                .filter_map(|turn| {
                    let id = turn.request.extra.get("runtime_command_id")?.as_str()?;
                    let key = command_journal::key(&turn.local_task_id, id);
                    Some((key.clone(), saved.get(&key)?.clone()))
                })
                .collect()
        };
        command_journal::project_queue(&mut commands, &changed_turns, &[])?;
        changes.removed.extend(before_entries.into_keys());
        changes
            .removed
            .extend(changed_turns.iter().filter_map(quota_recovery::recheck_key));
        changes.commands.extend(
            commands
                .iter()
                .map(|(key, value)| (key.clone(), Some(value.clone()))),
        );
        self.commit_queue_changes(changes).await?;
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .extend(commands);
        Ok(())
    }

    fn settle_removed_queued_tasks<'a>(
        &self,
        local_task_id: &str,
        idle_tasks: impl IntoIterator<Item = &'a str>,
    ) {
        let mut emitted = false;
        for task_id in idle_tasks {
            let mut changed = false;
            self.store.update_task_without_snapshot(task_id, |link| {
                let before_state = crate::runtime_work::lifecycle::native_execution_state(link);
                let had_quota_wait = link.runtime_handle.get("quotaWait").is_some();
                if before_state
                    .as_ref()
                    .is_some_and(|state| state.awaits_admission())
                {
                    crate::runtime_work::lifecycle::settle_native_execution(link, "cancelled");
                }
                if let Some(handle) = link.runtime_handle.as_object_mut() {
                    handle.remove("quotaWait");
                }
                changed = before_state
                    != crate::runtime_work::lifecycle::native_execution_state(link)
                    || had_quota_wait;
            });
            if changed {
                emit_runtime_work_changed(&self.event_tx, &self.device_id, task_id);
                emitted = true;
            }
        }
        // Always emit at least one work-changed signal when queued turns were removed so
        // the desktop sidebar refreshes live queue positions for any shifted subsequent tasks.
        if !emitted {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, local_task_id);
        }
    }

    pub(super) async fn remove_all_queued_turns(
        &self,
        local_task_id: &str,
    ) -> Result<bool, AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        if self.cancel_preparing_turn(local_task_id) {
            self.request_active_turn_stop(local_task_id);
        }
        let (
            affected_tasks,
            before_entries,
            after_entries,
            removed_turns,
            deliveries,
            still_queued_or_active,
        ) = {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            let has_local = scheduler.queued_turns.contains_task(local_task_id);
            let bound_keys = scheduler.queued_platform_keys_for_session(local_task_id);
            if !has_local && bound_keys.is_empty() {
                return Ok(false);
            }
            let mut affected_tasks = Vec::new();
            let mut seen_tasks = HashSet::new();
            if has_local && seen_tasks.insert(local_task_id.to_owned()) {
                affected_tasks.push(local_task_id.to_owned());
            }
            for (platform_task_id, _) in &bound_keys {
                if seen_tasks.insert(platform_task_id.clone()) {
                    affected_tasks.push(platform_task_id.clone());
                }
            }
            let mut before_entries = HashMap::new();
            for task_id in &affected_tasks {
                for (key, seq, turn) in scheduler.queued_turns.entries_for_task(task_id) {
                    before_entries.insert(key, (seq, turn));
                }
            }
            let removed_turns = scheduler
                .queued_turns
                .remove_by_task_and_platform_keys(local_task_id, &bound_keys);
            let mut deliveries = Vec::new();
            for (_, turn) in &removed_turns {
                if let Some(id) = turn.platform_command.as_ref() {
                    let key = (turn.local_task_id.clone(), id.clone());
                    if let Some(delivery) = scheduler.remove_platform_turn(&key) {
                        deliveries.push((key, delivery));
                    }
                }
            }
            let mut after_entries = Vec::new();
            let mut still_queued_or_active = HashSet::new();
            for task_id in &affected_tasks {
                if scheduler.active_task_ids.contains_key(task_id)
                    || scheduler.queued_turns.contains_task(task_id)
                {
                    still_queued_or_active.insert(task_id.clone());
                }
                after_entries.extend(scheduler.queued_turns.entries_for_task(task_id));
            }
            (
                affected_tasks,
                before_entries,
                after_entries,
                removed_turns,
                deliveries,
                still_queued_or_active,
            )
        };
        if let Err(error) = self
            .persist_removed_queued_turns(before_entries, after_entries)
            .await
        {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            for (seq, turn) in removed_turns {
                scheduler.queued_turns.insert_with_seq(seq, turn);
            }
            for (key, delivery) in deliveries {
                scheduler.insert_platform_turn(key, delivery);
            }
            return Err(error);
        }
        for (_, turn) in &removed_turns {
            self.fail_removed_handoff_turn(turn);
        }
        self.settle_removed_queued_tasks(
            local_task_id,
            affected_tasks
                .iter()
                .map(String::as_str)
                .filter(|id| !still_queued_or_active.contains(*id)),
        );
        drop(_operation);
        self.wake_message_sequence(local_task_id);
        let mut first_error = None;
        for (key, delivery) in &deliveries {
            if let Err(error) = delivery.deliver_queue_cancellation(self, key).await {
                log_executor_event(
                    "runtime work queued platform cancellation delivery failed",
                    &[
                        ("local_task_id", local_task_id.to_owned()),
                        ("platform_task_id", key.0.clone()),
                        ("command_id", key.1.clone()),
                        ("error", error.message.clone()),
                    ],
                );
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        Ok(true)
    }

    pub(super) async fn remove_queued_event_turn(
        &self,
        task: &str,
        operation: &str,
    ) -> Result<(), AppIpcError> {
        let guard = self.turn_queue_operation.lock().await;
        // An event owns only its original command, never a reused delivery.
        // The journal retains the actual subtask even if admission changed its ID.
        let subtask = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&command_journal::key(task, operation))
            .filter(|command| command.state == command_journal::CommandState::Queued)
            .map(|command| command.turn.request.subtask_id.clone());
        let Some(subtask) = subtask else {
            return Ok(());
        };
        let removed = self
            .remove_queued_subtask(task, &subtask, |turn| {
                turn.request
                    .extra
                    .get("runtime_command_id")
                    .and_then(Value::as_str)
                    == Some(operation)
            })
            .await?;
        drop(guard);
        if removed {
            self.wake_message_sequence(task);
        }
        Ok(())
    }

    pub(super) async fn remove_queued_manager_reply(
        &self,
        task: &str,
        subtask: &str,
        record_removal: impl FnOnce() -> Result<(), AppIpcError>,
    ) -> Result<bool, AppIpcError> {
        let guard = self.turn_queue_operation.lock().await;
        if !self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .queued_manager_reply(task, subtask)
        {
            return Ok(false);
        }
        // Persist intent before the separate queue transaction. A retry will
        // remove a surviving entry again or reconcile the committed deletion.
        // Release the global queue lock for task storage I/O. Admission may
        // win meanwhile, so remove_queued_subtask must recheck the exact key.
        drop(guard);
        record_removal()?;
        let guard = self.turn_queue_operation.lock().await;
        let removed = self.remove_queued_subtask(task, subtask, |_| true).await?;
        drop(guard);
        if removed {
            self.wake_message_sequence(task);
        }
        Ok(removed)
    }

    // The caller holds turn_queue_operation across lookup, removal and persistence.
    // Only entries with the same task and subtask can have their ordinal shifted.
    async fn remove_queued_subtask(
        &self,
        task: &str,
        subtask: &str,
        matches: impl Fn(&SpawnTurnRequest) -> bool,
    ) -> Result<bool, AppIpcError> {
        let (before, after, seq, removed, still_busy) = {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            let queue = &mut scheduler.queued_turns;
            let entries = queue.entries_for_task_subtask(task, subtask);
            let Some(seq) = entries.iter().find_map(|(_, seq, turn)| {
                (turn.platform_command.is_none() && matches(turn)).then_some(*seq)
            }) else {
                return Ok(false);
            };
            let removed = queue.remove_by_seq(seq).expect("indexed queued turn");
            let after = queue.entries_for_task_subtask(task, subtask);
            let busy = queue.contains_task(task) || scheduler.active_task_ids.contains_key(task);
            (entries, after, seq, removed, busy)
        };
        let before = before
            .into_iter()
            .map(|(key, seq, turn)| (key, (seq, turn)))
            .collect();
        if let Err(error) = self.persist_removed_queued_turns(before, after).await {
            self.turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .queued_turns
                .insert_with_seq(seq, removed);
            return Err(error);
        }
        self.settle_removed_queued_tasks(task, (!still_busy).then_some(task));
        Ok(true)
    }

    pub(super) async fn remove_queued_turn(
        &self,
        local_task_id: &str,
    ) -> Result<bool, AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        // Cancellation and queue-to-preparation admission share this transaction.
        // A checking turn must not repark after cancellation found no queued turn.
        if self.cancel_preparing_turn(local_task_id) {
            self.request_active_turn_stop(local_task_id);
        }
        let removed = self
            .remove_queued_command_locked(local_task_id, None, true)
            .await?;
        drop(_operation);
        if removed.is_some() {
            self.wake_message_sequence(local_task_id);
        }
        if let Some((key, delivery)) = removed.as_ref().and_then(|turn| turn.delivery.as_ref()) {
            delivery.deliver_queue_cancellation(self, key).await?;
        }
        Ok(removed.is_some())
    }

    pub(super) async fn remove_queued_command_locked(
        &self,
        session: &str,
        command_id: Option<&str>,
        match_local_session: bool,
    ) -> Result<Option<RemovedTurn>, AppIpcError> {
        self.remove_queued_turn_matching(session, match_local_session, |turn| {
            command_id.is_none_or(|id| {
                turn.request
                    .extra
                    .get("runtime_command_id")
                    .and_then(Value::as_str)
                    == Some(id)
            })
        })
        .await
    }

    pub(super) async fn remove_queued_turn_for_client_message(
        &self,
        task_id: &str,
        message_id: &str,
    ) -> Result<bool, AppIpcError> {
        let _operation = self.turn_queue_operation.lock().await;
        let removed = self
            .remove_queued_turn_matching(task_id, false, |turn| {
                turn.platform_command.is_none()
                    && turn
                        .request
                        .extra
                        .get("client_user_message_id")
                        .and_then(Value::as_str)
                        == Some(message_id)
            })
            .await?;
        drop(_operation);
        if removed.is_some() {
            self.wake_message_sequence(task_id);
        }
        Ok(removed.is_some())
    }

    async fn remove_queued_turn_matching(
        &self,
        session: &str,
        match_local_session: bool,
        matches: impl Fn(&SpawnTurnRequest) -> bool,
    ) -> Result<Option<RemovedTurn>, AppIpcError> {
        let (previous, remaining_turns, delivery, removed_turn_for_handoff) = {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            let Some(position) = scheduler.queued_turns.iter().position(|turn| {
                let bound = match_local_session
                    && turn.platform_command.as_ref().is_some_and(|id| {
                        scheduler
                            .platform_turns
                            .get(&(turn.local_task_id.clone(), id.clone()))
                            .and_then(|binding| binding.local_session.as_deref())
                            == Some(session)
                    });
                (turn.local_task_id == session || bound) && matches(turn)
            }) else {
                return Ok(None);
            };
            let previous = scheduler.clone();
            let turn = scheduler
                .remove_queued_at(position)
                .expect("matched queue entry");
            let removed_turn_for_handoff = (turn
                .request
                .extra
                .get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                == Some(&Value::Bool(true)))
            .then(|| turn.clone());
            let delivery = turn.platform_command.and_then(|id| {
                let key = (turn.local_task_id, id);
                scheduler
                    .remove_platform_turn(&key)
                    .map(|delivery| (key, delivery))
            });
            (
                previous,
                scheduler.queued_turns.snapshot_with_seq(),
                delivery,
                removed_turn_for_handoff,
            )
        };
        if let Err(error) = self
            .persist_turn_queue(remaining_turns, Some(&previous), &[])
            .await
        {
            *self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned") = previous;
            return Err(error);
        }
        if let Some(removed_turn) = removed_turn_for_handoff {
            self.fail_removed_handoff_turn(&removed_turn);
        }
        Ok(Some(RemovedTurn { delivery }))
    }

    // Recovery may admit work before event maintenance. Validate before
    // replacing the task's completion generation. Don't reserve a corrupt
    // command's slot or allow an explicit force-start to run another task.
    fn screen_ci_admissions(
        &self,
        delta: &mut AdmittedQueueDelta,
        parking: bool,
    ) -> Result<(), AppIpcError> {
        use super::control::connection_events::ci;
        if !delta
            .starting
            .iter()
            .any(|turn| ci::is_ci_input(&turn.request))
        {
            return Ok(());
        }
        self.check_ci_queue(|check| {
            let mut rejected = None;
            let mut checked = HashMap::new();
            let mut eligible = |seq, turn: &SpawnTurnRequest| {
                *checked.entry(seq).or_insert_with(|| match check(turn) {
                    Ok(()) => true,
                    Err(error) => {
                        if error.code != "subscription_cancelled" {
                            log_executor_event(
                                "queued CI command blocked by unreadable event state",
                                &[
                                    ("local_task_id", turn.local_task_id.clone()),
                                    ("code", error.code.clone()),
                                ],
                            );
                        }
                        rejected.get_or_insert(error);
                        false
                    }
                })
            };
            if delta
                .admitted_seqs
                .iter()
                .copied()
                .zip(&delta.starting)
                .all(|(seq, turn)| eligible(seq, turn))
            {
                return Ok(());
            }
            if !delta.forced {
                let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
                delta.reselect(&mut scheduler, eligible);
                if parking || !delta.starting.is_empty() {
                    return Ok(());
                }
            }
            Err(rejected.expect("a queue candidate failed validation"))
        })
    }

    // Parking inserts the waiting turn in the same commit as the new admissions.
    // Keep that insertion even when every selected CI delivery was cancelled.
    pub(super) async fn persist_parked_queue(
        &self,
        previous: &RuntimeTurnScheduler,
        admitted: Vec<(i64, SpawnTurnRequest)>,
    ) -> Result<Vec<SpawnTurnRequest>, AppIpcError> {
        let (admitted_seqs, starting) = admitted.into_iter().unzip();
        let mut delta = AdmittedQueueDelta {
            admitted_seqs,
            starting,
            ..Default::default()
        };
        self.screen_ci_admissions(&mut delta, true)?;
        let queued = {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            scheduler.queued_turns.snapshot_with_seq()
        };
        self.persist_turn_queue(queued, Some(previous), &delta.starting)
            .await?;
        Ok(delta.starting)
    }

    async fn persist_admitted_queue_delta(
        &self,
        delta: &mut AdmittedQueueDelta,
    ) -> Result<(), AppIpcError> {
        self.screen_ci_admissions(delta, false)?;
        if let Some((previous, remaining_slot)) = delta.full_replace.as_mut() {
            let remaining = remaining_slot.take().unwrap_or_default();
            return self
                .persist_turn_queue(remaining, Some(previous), &delta.starting)
                .await;
        }
        for turn in &delta.starting {
            self.queue_isolation
                .check(&turn.local_task_id)
                .map_err(|error| AppIpcError::new("runtime_queue_failed", error.to_string()))?;
        }
        let mut before_entries = std::mem::take(&mut delta.before_entries);
        let after_entries = std::mem::take(&mut delta.after_entries);
        let mut changes = turn_queue_store::Changes {
            replace: false,
            keep_quota_rechecks: true,
            ..Default::default()
        };
        let mut changed_turns = VecDeque::new();
        let mut replaced = Vec::new();
        for (key, seq, turn) in after_entries {
            match before_entries.remove(&key) {
                Some((old_seq, before)) if before == turn => {
                    if old_seq != seq {
                        changes.moved.push((key, seq));
                    }
                }
                before => {
                    if let Some((_, previous_turn)) = before {
                        replaced.push(previous_turn);
                    }
                    changes.queued.push((key, seq, turn.clone()));
                    changed_turns.push_back(turn);
                }
            }
        }
        let mut commands = {
            let saved = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            before_entries
                .values()
                .map(|(_, turn)| turn)
                .chain(replaced.iter())
                .chain(changed_turns.iter())
                .chain(delta.starting.iter())
                .filter_map(|turn| {
                    let id = turn.request.extra.get("runtime_command_id")?.as_str()?;
                    let key = command_journal::key(&turn.local_task_id, id);
                    Some((key.clone(), saved.get(&key)?.clone()))
                })
                .collect()
        };
        command_journal::project_queue(&mut commands, &changed_turns, &delta.starting)?;
        changes.removed.extend(before_entries.into_keys());
        changes
            .removed
            .extend(changed_turns.iter().filter_map(quota_recovery::recheck_key));
        changes
            .queued
            .extend(delta.starting.iter().filter_map(|turn| {
                quota_recovery::recheck_key(turn)
                    .map(|key| (key, turn_queue_store::QUOTA_RECHECK_POSITION, turn.clone()))
            }));
        changes.commands.extend(
            commands
                .iter()
                .map(|(key, value)| (key.clone(), Some(value.clone()))),
        );
        {
            let goals = self
                .active_goal_turns
                .lock()
                .expect("active Goal map poisoned");
            let tasks: HashSet<_> = changed_turns
                .iter()
                .chain(delta.starting.iter())
                .map(|turn| &turn.local_task_id)
                .collect();
            changes.goals.extend(
                tasks
                    .into_iter()
                    .map(|task| (task.clone(), goals.get(task).cloned())),
            );
        }
        let owner_admissions: Vec<_> = changed_turns
            .iter()
            .chain(delta.starting.iter())
            .filter(|turn| turn.platform_command.is_none())
            .filter_map(|turn| {
                turn.request
                    .extra
                    .get("standInOwnerRequest")
                    .map(|owner| (turn.local_task_id.clone(), owner.clone()))
            })
            .collect();
        self.commit_queue_changes(changes).await?;
        for turn in &delta.starting {
            if turn.request.extra.contains_key(quota_recovery::MARKER) {
                let durable_dispatch = quota_recovery::recheck_key(turn).is_some()
                    || turn
                        .request
                        .extra
                        .get("runtime_command_id")
                        .and_then(Value::as_str)
                        .and_then(|id| commands.get(&command_journal::key(&turn.local_task_id, id)))
                        .is_some_and(|command| {
                            command.state == command_journal::CommandState::Dispatching
                        });
                log_executor_event(
                    "quota recovery dispatch committed",
                    &[
                        ("task_id", turn.local_task_id.clone()),
                        ("durable_dispatch", durable_dispatch.to_string()),
                    ],
                );
            }
        }
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .extend(commands);
        for (task, owner) in &owner_admissions {
            self.record_stand_in_owner_admission(task, owner);
        }
        let mut emitted = false;
        for turn in delta.starting.iter().filter(|turn| {
            turn.platform_command.is_none() && !self.is_stale_queued_handoff_turn(turn)
        }) {
            let quota_wait_update = delta.remaining_quota_waits.get(&turn.local_task_id);
            self.store
                .update_task_metadata(&turn.local_task_id, |link| {
                    project_admitted_turn(link, turn);
                    if let Some(next_wait) = quota_wait_update {
                        match next_wait {
                            Some(wait) => {
                                link.runtime_handle["quotaWait"] = wait.clone();
                            }
                            None => {
                                if let Some(handle) = link.runtime_handle.as_object_mut() {
                                    handle.remove("quotaWait");
                                }
                            }
                        }
                    }
                });
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &turn.local_task_id);
            emitted = true;
        }
        if !emitted {
            if let Some(first) = delta.starting.first() {
                emit_runtime_work_changed(&self.event_tx, &self.device_id, &first.local_task_id);
            }
        }
        Ok(())
    }

    async fn commit_admitted_queue_delta(
        &self,
        mut delta: AdmittedQueueDelta,
    ) -> Result<Vec<SpawnTurnRequest>, AppIpcError> {
        if let Err(error) = self.persist_admitted_queue_delta(&mut delta).await {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            delta.rollback(&mut scheduler);
            return Err(error);
        }
        for turn in &delta.starting {
            self.reserve_turn_preparation(turn);
        }
        Ok(delta.starting)
    }

    /// Commit the reservation and register cancellable preparation before the admission lock is released.
    #[cfg(test)]
    pub(super) async fn commit_reserved_turns(
        &self,
        previous: RuntimeTurnScheduler,
        remaining: impl Into<QueuedTurnSnapshot>,
        starting: &[SpawnTurnRequest],
    ) -> Result<(), AppIpcError> {
        self.commit_reserved_turns_with_owner(previous, remaining.into(), starting, None)
            .await
    }

    async fn commit_reserved_turns_with_owner(
        &self,
        previous: RuntimeTurnScheduler,
        remaining: QueuedTurnSnapshot,
        starting: &[SpawnTurnRequest],
        scoped_owner: Option<(String, stand_in_tasks::ScopedFollowupAdmission)>,
    ) -> Result<(), AppIpcError> {
        if let Err(error) = self
            .persist_turn_queue_with_owner(remaining, Some(&previous), starting, scoped_owner)
            .await
        {
            *self.turn_scheduler.lock().expect("turn scheduler poisoned") = previous;
            return Err(error);
        }
        for turn in starting {
            self.reserve_turn_preparation(turn);
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) async fn finish_scheduled_turn(&self, local_task_id: &str) {
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        self.finish_scheduled_turn_locked(local_task_id, operation)
            .await;
    }

    pub(super) async fn finish_scheduled_turn_locked(
        &self,
        local_task_id: &str,
        operation: tokio::sync::OwnedMutexGuard<()>,
    ) {
        self.release_scheduled_turn_locked(
            local_task_id,
            ReservationRelease::TaskControl,
            operation,
        )
        .await;
    }

    pub(super) async fn finish_owned_scheduled_turn(
        &self,
        local_task_id: &str,
        owner: Option<ReservationOwner>,
    ) {
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        self.finish_owned_scheduled_turn_locked(local_task_id, owner, operation)
            .await;
    }

    pub(super) async fn finish_owned_scheduled_turn_locked(
        &self,
        local_task_id: &str,
        owner: Option<ReservationOwner>,
        operation: tokio::sync::OwnedMutexGuard<()>,
    ) {
        self.release_scheduled_turn_locked(
            local_task_id,
            ReservationRelease::Owned(owner),
            operation,
        )
        .await;
    }

    async fn release_scheduled_turn_locked(
        &self,
        local_task_id: &str,
        release: ReservationRelease,
        operation: tokio::sync::OwnedMutexGuard<()>,
    ) {
        let current = {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if matches!(release, ReservationRelease::TaskControl)
                && scheduler.reservation_is_handing_off(local_task_id)
            {
                return;
            }
            scheduler.reservation_owner(local_task_id)
        };
        if matches!(release, ReservationRelease::TaskControl)
            && current.is_some()
            && self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .get(local_task_id)
                .is_some_and(|preparation| preparation.issue_grant_owner == current)
        {
            return;
        }
        let already_released = match release {
            ReservationRelease::Owned(expected) if expected != current => {
                if current.is_some() {
                    log_executor_event(
                        "runtime stale reservation release skipped",
                        &[
                            ("task_id", local_task_id.to_owned()),
                            ("owner", format!("{expected:?}")),
                            ("current_owner", format!("{current:?}")),
                        ],
                    );
                    return;
                }
                true
            }
            _ => false,
        };
        // A native Goal can outlive the local request that admitted it. Its
        // task keeps the reservation until native execution actually settles.
        if self.native_task_holds_capacity(local_task_id) {
            return;
        }
        self.dispatch_waits.release(local_task_id);
        let queue_reconciled = self.queue_reconciled.load(Ordering::Acquire);
        let mut delta = {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            // Parking already released its reservation. Wake the queue without releasing a successor.
            if !already_released {
                scheduler.release_session(local_task_id);
            }
            if !scheduler.has_schedulable_kind() {
                return;
            }
            scheduler.refresh_automatic_waits(&self.store, None);
            let seqs = scheduler.peek_available_seqs();
            if seqs.is_empty() {
                return;
            }
            AdmittedQueueDelta::capture_seqs(&mut scheduler, seqs, queue_reconciled)
        };
        if let Err(error) = self.persist_admitted_queue_delta(&mut delta).await {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            let was_full_replace = delta.full_replace.is_some();
            delta.rollback(&mut scheduler);
            if was_full_replace {
                scheduler.release_session(local_task_id);
            }
            log_executor_event(
                "runtime turn queue drain persistence failed",
                &[("error", error.message)],
            );
            return;
        }
        self.dispatch_queued_turns(operation, delta.starting);
    }

    pub(super) fn with_reservation_owner<T>(
        &self,
        task: &str,
        owner: Option<ReservationOwner>,
        apply: impl FnOnce() -> T,
    ) -> Option<T> {
        // Admission cannot replace the owner while its task metadata is being updated.
        let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
        if scheduler.reservation_owner(task) != owner {
            return None;
        }
        Some(apply())
    }

    pub(super) async fn update_concurrency_settings(&self, settings: RuntimeSettings) {
        let operation = self.turn_queue_operation.clone().lock_owned().await;
        let queue_reconciled = self.queue_reconciled.load(Ordering::Acquire);
        let mut delta = {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            scheduler.settings = settings.clone();
            if !scheduler.has_schedulable_kind() {
                return;
            }
            scheduler.refresh_automatic_waits(&self.store, None);
            let seqs = scheduler.peek_available_seqs();
            if seqs.is_empty() {
                return;
            }
            AdmittedQueueDelta::capture_seqs(&mut scheduler, seqs, queue_reconciled)
        };
        if let Err(error) = self.persist_admitted_queue_delta(&mut delta).await {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            let was_full_replace = delta.full_replace.is_some();
            delta.rollback(&mut scheduler);
            if was_full_replace {
                scheduler.settings = settings;
            }
            log_executor_event(
                "runtime turn queue limit persistence failed",
                &[("error", error.message)],
            );
            return;
        }
        self.dispatch_queued_turns(operation, delta.starting);
    }

    pub(super) async fn resume_persisted_turns(&self) {
        self.ensure_quota_waker();
        if let Err(error) = self.drain_queued_turns().await {
            log_executor_event(
                "runtime turn queue drain persistence failed",
                &[("error", error.message)],
            );
        }
    }

    pub(super) async fn force_start_queued_turn(
        &self,
        local_task_id: &str,
    ) -> Result<ForceStartOutcome, AppIpcError> {
        let operation = self.turn_queue_operation.lock().await;
        let queue_reconciled = self.queue_reconciled.load(Ordering::Acquire);
        let delta = {
            self.store.refresh_index_from_disk_if_changed();
            let lifecycle_guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            if self.is_task_archiving_or_archived_loaded(local_task_id) {
                return Ok(ForceStartOutcome::NotStarted);
            }
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            let delta = AdmittedQueueDelta::capture_force_start(
                &mut scheduler,
                &self.store,
                local_task_id,
                queue_reconciled,
            )?;
            drop(lifecycle_guard);
            delta
        };
        let Some(delta) = delta else {
            return Ok(ForceStartOutcome::NotStarted);
        };
        let turns = self.commit_admitted_queue_delta(delta).await?;
        drop(operation);
        if turns.is_empty() {
            return Ok(ForceStartOutcome::NotStarted);
        }
        self.store.refresh_index_from_disk_if_changed();
        let mut outcome = ForceStartOutcome::NotStarted;
        for turn in turns {
            if self.turn_is_archiving_or_archived_loaded(&turn, None)
                || self.is_stale_queued_handoff_turn(&turn)
            {
                self.cancel_unlaunched_archived_turn(turn);
                continue;
            }
            outcome = self.launch_force_started_turn(turn).await?;
            if outcome == ForceStartOutcome::Started {
                log_executor_event(
                    "runtime work queued turn force started",
                    &[("local_task_id", local_task_id.to_owned())],
                );
            }
        }
        Ok(outcome)
    }

    pub(super) async fn drain_queued_turns(&self) -> Result<bool, AppIpcError> {
        let operation = self.turn_queue_operation.lock().await;
        let queue_reconciled = self.queue_reconciled.load(Ordering::Acquire);
        let delta = {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if !scheduler.has_schedulable_kind() {
                return Ok(false);
            }
            scheduler.refresh_automatic_waits(&self.store, None);
            let seqs = scheduler.peek_available_seqs();
            if seqs.is_empty() {
                return Ok(false);
            }
            AdmittedQueueDelta::capture_seqs(&mut scheduler, seqs, queue_reconciled)
        };
        let turns = self.commit_admitted_queue_delta(delta).await?;
        drop(operation);
        if !turns.is_empty() {
            self.store.refresh_index_from_disk_if_changed();
        }
        let mut started_any = false;
        for turn in turns {
            if self.turn_is_archiving_or_archived_loaded(&turn, None)
                || self.is_stale_queued_handoff_turn(&turn)
            {
                self.cancel_unlaunched_archived_turn(turn);
                continue;
            }
            if self.start_queued_turn(turn) {
                started_any = true;
            }
        }
        Ok(started_any)
    }

    pub(super) fn dispatch_queued_turns(
        &self,
        operation: tokio::sync::OwnedMutexGuard<()>,
        turns: Vec<SpawnTurnRequest>,
    ) {
        if !turns.is_empty() {
            self.store.refresh_index_from_disk_if_changed();
        }
        let mut launchable = Vec::with_capacity(turns.len());
        let mut cancelled = Vec::new();
        for turn in turns {
            if self.turn_is_archiving_or_archived_loaded(&turn, None)
                || self.is_stale_queued_handoff_turn(&turn)
            {
                cancelled.push(turn);
            } else {
                self.reserve_turn_preparation(&turn);
                launchable.push(turn);
            }
        }
        drop(operation);
        for turn in cancelled {
            self.cancel_unlaunched_archived_turn(turn);
        }
        for turn in launchable {
            self.start_queued_turn(turn);
        }
    }

    pub(super) fn handle_turn_result(
        &self,
        local_task_id: &str,
        execution_id: u64,
        request: &ExecutionRequest,
        active_turn: Option<&ActiveCodexTurn>,
        result: Result<crate::agents::CodexAppServerTurn, String>,
    ) {
        if interrupted_by_runtime_stop(&result) {
            log_executor_event(
                "runtime work turn interrupted by runtime stop",
                &[
                    ("local_task_id", local_task_id.to_owned()),
                    ("execution_id", execution_id.to_string()),
                ],
            );
            return;
        }
        let event_request = self.request_for_codex_event(
            local_task_id,
            request,
            active_turn.map(|turn| turn.turn_id.as_str()),
        );
        let outcome = result
            .as_ref()
            .map(|turn| &turn.outcome)
            .map_err(String::as_str);
        let settlement = TurnSettlement::from_codex(result.as_ref().map_err(String::as_str));
        self.record_project_router_assessment(request, outcome);
        let Some(settlement) = settlement else { return };
        match result {
            Ok(turn) => {
                let status = settlement.status;
                let thread_id = turn.thread_id.clone();
                let interrupted_turn = request
                    .extra
                    .get(command_journal::INTERRUPTED_TURN)
                    .and_then(Value::as_str);
                let parent_turn = active_turn
                    .map(|turn| turn.turn_id.as_str())
                    .or(interrupted_turn);
                let aborted_handoff_first_turn =
                    request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
                        == Some(&Value::Bool(true))
                        && !matches!(
                            &turn.outcome,
                            ExecutionOutcome::Completed { .. }
                                | ExecutionOutcome::WaitingForUserInput { .. }
                        );
                let finished = self.finish_codex_local_task(
                    local_task_id,
                    execution_id,
                    &turn,
                    execution_control::CodexTaskCompletion {
                        status,
                        aborted_handoff_first_turn,
                        recovered: active_turn.is_none() && interrupted_turn.is_some(),
                        parent_turn,
                    },
                );
                if !finished {
                    log_executor_event(
                        "runtime work terminal result ignored for stale execution",
                        &[
                            ("local_task_id", local_task_id.to_owned()),
                            ("execution_id", execution_id.to_string()),
                            ("status", status.to_owned()),
                        ],
                    );
                    return;
                }
                if turn.goal_status_observed {
                    self.observe_runtime_task_goal_status(local_task_id, turn.goal_status.clone());
                }
                if !aborted_handoff_first_turn {
                    // Failed and interrupted native turns can still grow the rollout.
                    self.observe_conversation_rollout(local_task_id, &thread_id, &event_request);
                    self.register_thread_event_route(
                        &thread_id,
                        local_task_id.to_owned(),
                        event_request.clone(),
                        false,
                    );
                    self.mark_thread_event_route_idle(&thread_id);
                    self.register_codex_thread_workspace_root(&thread_id, &event_request, false);
                }
                if let Some(active_turn) = active_turn.filter(|_| turn.goal_status_observed) {
                    self.settle_completed_goal_turn(local_task_id, &event_request, active_turn);
                }
                let response_item_id = turn.response_item_id;
                let response_value_origin = turn.response_value_origin;
                if response_value_origin == crate::agents::CodexResponseValueOrigin::Final
                    && matches!(&turn.outcome, ExecutionOutcome::Completed {content} if !content.trim().is_empty())
                {
                    self.record_identity_completion(
                        local_task_id,
                        request,
                        active_turn,
                        response_item_id.as_deref(),
                        turn.completed_at_ms,
                    );
                }
                match turn.outcome {
                    ExecutionOutcome::Completed { .. }
                    | ExecutionOutcome::Cancelled { .. }
                    | ExecutionOutcome::Failed { .. }
                        if !aborted_handoff_first_turn
                            && self.local_task_link(local_task_id).is_some_and(|link| {
                                crate::runtime_work::lifecycle::native_execution_state(&link)
                                    .is_some_and(|state| state.request_turn_id.is_some())
                            }) => {}
                    ExecutionOutcome::Completed { content } => self.emit_task_response(
                        "response.completed",
                        local_task_id,
                        &event_request,
                        json!({
                            "value": content,
                            "valueOrigin": response_value_origin.for_event(&event_request),
                            "turnId": active_turn.map(|turn| &turn.turn_id),
                            "itemId": response_item_id,
                            "startedAt": turn.started_at_ms,
                            "completedAt": turn.completed_at_ms,
                            "durationMs": turn.duration_ms,
                        }),
                    ),
                    ExecutionOutcome::WaitingForUserInput { stop_reason } => self
                        .emit_task_response(
                            "response.completed",
                            local_task_id,
                            &event_request,
                            json!({
                                "value": "",
                                "valueOrigin": "empty",
                                "turnId": active_turn.map(|turn| &turn.turn_id),
                                "startedAt": turn.started_at_ms,
                                "completedAt": turn.completed_at_ms,
                                "durationMs": turn.duration_ms,
                                "stop_reason": stop_reason,
                                "silent_exit": true,
                                "silent_exit_reason": "waiting_for_user_input"
                            }),
                        ),
                    ExecutionOutcome::Cancelled { message } => self.emit_task_response(
                        "response.incomplete",
                        local_task_id,
                        &event_request,
                        json!({
                            "error": {"message": message},
                            "startedAt": turn.started_at_ms,
                            "completedAt": turn.completed_at_ms,
                            "durationMs": turn.duration_ms,
                        }),
                    ),
                    ExecutionOutcome::Failed { message } => {
                        let failure_info = error_info(turn.error_type.as_deref(), Some(&message));
                        // A detached first turn has no native route left to emit
                        // its terminal event. Keep the durable failure on the segment.
                        if !aborted_handoff_first_turn {
                            self.persist_failed_assistant_message_with_info(
                                local_task_id,
                                &event_request,
                                &message,
                                failure_info.clone(),
                                false,
                            );
                        }
                        let mut fields =
                            task_fields(&event_request.task_id, &event_request.subtask_id);
                        fields.push(("local_task_id", local_task_id.to_owned()));
                        fields.push(("error", message.clone()));
                        fields.push(("error_len", message.len().to_string()));
                        log_executor_event("runtime work turn failed", &fields);
                        self.emit_task_response(
                            "response.failed",
                            local_task_id,
                            &event_request,
                            json!({
                                "error": {"message": message, "code": failure_info["code"]},
                                "error_info": failure_info,
                                "type": failure_info["code"],
                                "startedAt": turn.started_at_ms,
                                "completedAt": turn.completed_at_ms,
                                "durationMs": turn.duration_ms,
                            }),
                        );
                    }
                    ExecutionOutcome::Running => {}
                }
            }
            Err(error) => {
                if !self.finish_local_task(local_task_id, execution_id, None, "failed") {
                    log_executor_event(
                        "runtime work failed result ignored for stale execution",
                        &[
                            ("local_task_id", local_task_id.to_owned()),
                            ("execution_id", execution_id.to_string()),
                        ],
                    );
                    return;
                }
                if let Some(turn) = active_turn {
                    self.observe_conversation_rollout(
                        local_task_id,
                        &turn.thread_id,
                        &event_request,
                    );
                }
                self.mark_thread_event_routes_idle_for_local_task(local_task_id);
                let failure_info = error_info(None, Some(&error));
                self.persist_failed_assistant_message(local_task_id, &event_request, &error);
                let mut fields = task_fields(&event_request.task_id, &event_request.subtask_id);
                fields.push(("local_task_id", local_task_id.to_owned()));
                fields.push(("error", error.clone()));
                fields.push(("error_len", error.len().to_string()));
                log_executor_event("runtime work turn failed", &fields);
                self.emit_task_response(
                    "response.failed",
                    local_task_id,
                    &event_request,
                    json!({
                        "error": {"message": error, "code": failure_info["code"]},
                        "error_info": failure_info,
                    }),
                );
            }
        }
        settlement.deliver(self, local_task_id, &event_request);
    }

    pub(super) fn persist_failed_assistant_message(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        error: &str,
    ) {
        self.persist_failed_assistant_message_with_info(
            local_task_id,
            request,
            error,
            error_info(None, Some(error)),
            true,
        );
    }

    fn persist_failed_assistant_message_with_info(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        error: &str,
        failure_info: Value,
        preparation: bool,
    ) {
        let timestamp = if preparation {
            self.store
                .read_task(local_task_id, |link| link.completed_at)
                .flatten()
                .unwrap_or_else(now_ms)
        } else {
            now_ms()
        };
        self.persist_failed_assistant_message_with_timestamp(
            local_task_id,
            request,
            error,
            failure_info,
            preparation,
            timestamp,
        );
    }

    fn persist_failed_assistant_message_with_timestamp(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        error: &str,
        failure_info: Value,
        preparation: bool,
        timestamp: i64,
    ) {
        let message = json!({
            "id": format!("{local_task_id}:assistant:{}", request.subtask_id),
            "role": "assistant",
            "content": "",
            "status": "failed",
            "error": error,
            "errorType": "response.failed",
            "errorCode": failure_info["code"],
            "errorInfo": failure_info,
            "subtaskId": request.subtask_id,
            "createdAt": timestamp,
            "completedAt": timestamp,
        });
        self.store
            .update_task_maybe_append_message(local_task_id, |link| {
                if preparation {
                    let diagnostic = link.runtime_handle["startupFailure"].clone();
                    let startup_error = AppIpcError::new("runtime_start_failed", error);
                    apply_local_task_failure_at(link, &startup_error, timestamp);
                    link.runtime_handle["startupFailure"] = diagnostic;
                    record_preparation_failure(
                        link,
                        request,
                        &startup_error,
                        &message["errorInfo"],
                        timestamp,
                    );
                }
                if link.thread_id.is_some() {
                    return None;
                }
                link.updated_at = timestamp;
                Some(message.clone())
            });
    }

    pub(super) fn apply_project_workspace_roots(&self, request: &mut ExecutionRequest) {
        if !request.runtime_workspace_roots.is_empty() {
            return;
        }
        let Some(cwd) = request.cwd() else {
            return;
        };
        let project_index = CodexGlobalProjectIndex::load_shared();
        let Some(project) = project_index.project_for_path(cwd) else {
            return;
        };
        request.runtime_workspace_roots = project.roots.clone();
    }

    pub(super) fn register_codex_thread_workspace_root(
        &self,
        thread_id: &str,
        request: &ExecutionRequest,
        is_new_thread: bool,
    ) {
        let Some(workspace_path) = request.cwd() else {
            return;
        };
        if infer_workspace_kind(workspace_path) != "chat" {
            match register_codex_global_thread_workspace_root(
                thread_id,
                workspace_path,
                request.runtime_project_key.as_deref(),
                is_new_thread,
            ) {
                Ok(Some(workspace_root)) => {
                    log_executor_event(
                        "runtime work codex thread workspace root registered",
                        &[
                            ("thread_id", thread_id.to_owned()),
                            ("workspace_root", workspace_root),
                        ],
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    log_executor_event(
                        "runtime work codex thread workspace root registration failed",
                        &[("thread_id", thread_id.to_owned()), ("error", error)],
                    );
                }
            }
        }
        // The rollout observer needs every thread it started, including
        // standalone chats, because subagent rollouts are matched to it.
        if let Err(error) = self.hook_service.rollout.register_root(
            thread_id,
            hook_user(request),
            PathBuf::from(workspace_path),
            super::hooks::hook_model_identity(request).0,
        ) {
            log_executor_event(
                "runtime work codex rollout thread registration failed",
                &[("thread_id", thread_id.to_owned()), ("error", error)],
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_issue_credentials_require_native_provenance_and_current_tokens() {
        let mut request = ExecutionRequest {
            auth_token: Some("previous-credential".into()),
            ..Default::default()
        };
        assert!(!needs_restored_issue_credentials(&request));
        request
            .extra
            .insert(RESTORED_TURN_MARKER.into(), Value::Bool(true));
        assert!(needs_restored_issue_credentials(&request));
        request.extra.insert(
            super::super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT.into(),
            json!({}),
        );
        assert!(!needs_restored_issue_credentials(&request));
        request.auth_token = Some("header.eyJleHAiOjF9.signature".into());
        assert!(needs_restored_issue_credentials(&request));
        request.clear_backend_credentials();
        assert!(!needs_restored_issue_credentials(&request));
    }

    #[test]
    fn remote_personal_identity_respects_the_stored_task_scope() {
        let request = ExecutionRequest::default();
        assert!(personal_runtime_scope(&request, &json!({})));
        for handle in [
            json!({"origin": {"type": "connection_work"}}),
            json!({"executionRequest": {"origin": {"type": "issue_dispatch"}}}),
            json!({"executionRequest": {"standInDelegation": {}}}),
            json!({"cloudProjectId": "shared"}),
            json!({"wegentTeam": {"id": 42}}),
        ] {
            assert!(!personal_runtime_scope(&request, &handle));
        }
    }

    #[test]
    fn private_assistant_requires_matching_owner_and_unscoped_chat() {
        let mut request = ExecutionRequest::default();
        let origin = json!({"type":"stand_in_identity","userId":7,"standInId":"helper"});
        let mut handle = json!({"origin":origin,"executionRequest":{"user_id":7}});
        request.extra.insert("origin".into(), origin);
        assert!(private_assistant_turn(&request, &handle, Some(7)));
        assert!(!private_assistant_turn(&request, &handle, Some(8)));
        assert!(!private_assistant_turn(&request, &handle, None));
        handle["origin"]["conversationScope"] = json!({"teamId":"shared"});
        assert!(!private_assistant_turn(&request, &handle, Some(7)));
    }

    #[test]
    fn recovered_goal_does_not_rebind_persisted_user_message() {
        let mut request = ExecutionRequest {
            subtask_id: "submitted-subtask".to_owned(),
            extra: serde_json::from_value(json!({
                "client_user_message_id": "original-user",
                "clientUserMessageId": "original-user",
                "runtime_generated_user_message": true,
            }))
            .unwrap(),
            ..ExecutionRequest::default()
        };
        assert_eq!(
            initial_turn_presentation(&request),
            Some((
                "submitted-subtask".to_owned(),
                Some("original-user".to_owned())
            ))
        );
        let handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        let normal = handler.request_for_codex_event("missing-task", &request, None);
        assert_eq!(normal.extra, request.extra);
        request
            .extra
            .insert(RESUME_GOAL_ONLY_MARKER.to_owned(), json!(true));
        assert_eq!(initial_turn_presentation(&request), None);

        for turn_id in [None, Some("recovered-turn")] {
            let recovered = handler.request_for_codex_event("missing-task", &request, turn_id);
            assert_eq!(recovered.subtask_id, turn_id.unwrap_or("submitted-subtask"));
            for key in [
                "client_user_message_id",
                "clientUserMessageId",
                "runtime_generated_user_message",
            ] {
                assert!(
                    !recovered.extra.contains_key(key),
                    "Recovered turn retained {key}"
                );
            }
        }
        assert_eq!(request.extra["client_user_message_id"], "original-user");
    }

    #[test]
    fn codex_deltas_follow_the_first_exact_client_binding() {
        let root = tempfile::tempdir().unwrap();
        let mut handler =
            super::super::tests::isolated_runtime_work_handler_for_device(root.path(), "device");
        let mut task = RuntimeTaskLink::new_pending("task".into(), String::new(), "Task".into());
        task.thread_id = Some("thread".into());
        task.runtime_handle["userMessagePresentations"] = json!([
            {"clientUserMessageId":" client ","turnId":"other"},
            {"client_user_message_id":"client","turn_id":"opening"},
            {"clientUserMessageId":"client","turnId":"next"},
            {"clientUserMessageId":"pending","turnId":null,"turn_id":"other"},
            {"clientUserMessageId":"pending","turnId":"other"},
            {"clientUserMessageId":null,"client_user_message_id":"display","turnId":"other"}
        ]);
        handler.upsert_local_task(task);
        assert_eq!(
            handler.accepted_reconciliation_ids(
                "task",
                &json!({"threadId":"thread"}),
                &["display".into()],
            ),
            Some(vec!["display".into()])
        );
        assert!(handler.register_thread_event_route(
            "thread",
            "task".into(),
            ExecutionRequest::default(),
            true
        ));
        let (tx, mut rx) = broadcast::channel(4);
        handler.event_tx = Some(tx);
        for (client, turn, expected) in [
            ("client", "opening", Some("client")),
            ("client", "next", None),
            ("pending", "next", Some("pending")),
            ("display", "next", Some("display")),
        ] {
            let mut request = ExecutionRequest::default();
            request
                .extra
                .insert("clientUserMessageId".into(), json!(client));
            handler.update_thread_event_route_request("thread", "task", request);
            handler.route_codex_notification(json!({
                "method":"item/agentMessage/delta",
                "params":{"threadId":"thread","turnId":turn,"itemId":"answer",
                          "phase":"final_answer","delta":"text"}
            }));
            let event = rx.try_recv().unwrap();
            assert_eq!(event["event"], "response.output_text.delta");
            assert_eq!(event["payload"]["subtaskId"], turn);
            assert_eq!(
                event["payload"].get("clientUserMessageId"),
                expected.map(|id| json!(id)).as_ref()
            );
        }
    }

    fn scheduled_turn(local_task_id: &str) -> SpawnTurnRequest {
        SpawnTurnRequest::new(
            local_task_id.to_owned(),
            "codex".to_owned(),
            ExecutionRequest::default(),
        )
    }

    #[tokio::test]
    async fn claude_delegation_requires_policy_enforcement_even_without_a_valid_grant() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        for (task_id, grant, use_grant) in [
            ("owner", Some(json!({"permissionMode":"read-only"})), true),
            (
                "unattended",
                Some(json!({"permissionMode":"read-only"})),
                false,
            ),
            ("invalid", Some(json!({"permissionMode":"invalid"})), true),
            ("legacy", None, false),
            (
                "corrupt-provenance",
                Some(json!({"permissionMode":"full-access"})),
                true,
            ),
        ] {
            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                task_id.into(),
                "".into(),
                task_id.into(),
                "claude_code",
            );
            link.runtime_handle = json!({
                "origin": {
                    "type":"stand_in_task", "initiatedBy":"stand_in", "deviceId":"device",
                    "userId":7, "sourceTaskId":"parent"
                },
                "executionRequest": {
                    "user_id":7,
                    "standInDelegation":{"userId":7,"sourceTaskId":"parent","askBeforeAct":true}
                },
            });
            if let Some(grant) = grant {
                link.runtime_handle["taskPermissions"] = grant;
            }
            if task_id == "corrupt-provenance" {
                link.runtime_handle["executionRequest"] = json!({"user_id":7});
            }
            handler.store.upsert_task(link);
            let mut request = ExecutionRequest::default();
            if use_grant {
                request
                    .extra
                    .insert(USE_SAVED_STAND_IN_PERMISSIONS.into(), Value::Bool(true));
            }
            let turn = SpawnTurnRequest::new(task_id.into(), "claude_code".into(), request);
            assert!(handler
                .prepare_session_shell(turn, None, None, None)
                .is_none());
            let task = handler.store.get_task(task_id).unwrap();
            assert_eq!(task.status, "failed");
            assert_eq!(
                task.runtime_handle["lastErrorCode"],
                "unsupported_execution_policy"
            );
        }
    }

    #[tokio::test]
    async fn cancelling_an_issue_grant_wait_keeps_a_successor_preparation_independent() {
        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("issue-grant-preparation-stop");
        let mut link =
            RuntimeTaskLink::new_pending("issue".into(), "/tmp/issue".into(), "Issue".into());
        link.runtime_handle = json!({
            "origin": {
                "type": "issue_dispatch", "initiatedBy": "stand_in",
                "publicConversation": true, "userId": 7, "deviceId": handler.device_id,
            },
            "executionRequest": {"user_id": 7},
        });
        crate::runtime_work::lifecycle::begin_native_request(&mut link);
        handler.store.upsert_task(link);
        let reserve = || {
            let turn = handler
                .turn_scheduler
                .lock()
                .unwrap()
                .enqueue_forced(scheduled_turn("issue"));
            handler.reserve_turn_preparation(&turn);
            turn
        };
        let first = reserve();
        assert_eq!(
            handler.issue_grant_preparation_cancelled(&first),
            Some(false)
        );
        let receipt = handler
            .cancel_task(json!({"taskId": "issue"}))
            .await
            .unwrap();
        assert_eq!(receipt["accepted"], true);
        handler.wait_for_issue_grant_cancellation(&first).await;
        handler.park_waiting_prepared_turn(first.clone()).await;
        assert_eq!(handler.take_issue_grant_preparation(&first), None);
        assert_eq!(handler.get_runtime_capacity().await.unwrap()["active"], 0);
        assert!(!handler.is_queued_local_task("issue"));
        let settled = handler.local_task_link("issue").unwrap();
        assert_eq!(settled.status, "cancelled");
        assert!(!settled.running);
        let state = crate::runtime_work::lifecycle::native_execution_state(&settled).unwrap();
        assert_eq!(
            state.phase,
            crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
        );

        let replacement = reserve();
        assert_eq!(handler.take_issue_grant_preparation(&first), None);
        assert_eq!(
            handler.issue_grant_preparation_cancelled(&replacement),
            Some(false)
        );
        handler.store.update_task("issue", |link| {
            link.status = "running".into();
            link.interaction_status = Some("waitingForUserInput".into());
            crate::runtime_work::lifecycle::begin_native_request(link);
        });
        assert_eq!(
            handler
                .cancel_task(json!({"taskId": "issue"}))
                .await
                .unwrap()["accepted"],
            true
        );
        handler.park_waiting_prepared_turn(replacement).await;
        assert_eq!(handler.get_runtime_capacity().await.unwrap()["active"], 0);
        let waiting = handler.local_task_link("issue").unwrap();
        assert_eq!(waiting.status, "running");
        assert_eq!(
            waiting.interaction_status.as_deref(),
            Some("waitingForUserInput")
        );
        assert!(!handler.is_queued_local_task("issue"));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn restored_issue_specialist_does_not_launch_a_cancelled_attempt() {
        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("restored-issue-specialist-stop");
        let task = "specialist";
        let branch = json!({"root":"root","ancestors":["issue"]});
        let mut link = RuntimeTaskLink::new_pending(task.into(), "/tmp/issue".into(), task.into());
        link.runtime_handle = json!({
            "lastTurnId":"previous-turn",
            "origin": {"type":"stand_in_task","userId":7,"deviceId":handler.device_id,
                "standInId":"specialist","sourceTaskId":"issue","roleDelegation":branch},
            "executionRequest":{"user_id":7},
        });
        handler.store.upsert_task(link);
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store
            .reserve_stand_in_role_request(
                task,
                7,
                "root",
                &json!({"roleId":"specialist","sourceTaskId":"issue","roleDelegation":branch,
                    "issueDelegationGrant":{"userId":7,"root":"root","rootTaskId":"issue",
                        "backend":"https://example.invalid"}}),
                1,
            )
            .unwrap();
        let mut turn = scheduled_turn(task);
        turn.request
            .extra
            .insert("client_user_message_id".into(), json!("queued-follow-up"));
        turn.request
            .extra
            .insert(RESTORED_TURN_MARKER.into(), json!(true));
        let turn = handler.turn_scheduler.lock().unwrap().enqueue_forced(turn);
        handler.reserve_turn_preparation(&turn);
        assert_eq!(
            handler.issue_grant_preparation_cancelled(&turn),
            Some(false)
        );
        store
            .mark_inbound_stand_in_role_cancellation(task, 7, 0)
            .unwrap();

        handler.start_queued_turn(turn);
        tokio::time::timeout(Duration::from_secs(5), async {
            while handler.get_runtime_capacity().await.unwrap()["active"] != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("The revoked specialist reservation must settle without a native turn");
        let link = handler.local_task_link(task).unwrap();
        assert_eq!(link.runtime_handle["lastErrorCode"], "permission_denied");
        let wire = crate::runtime_work::response::local_task_json(link.list_summary());
        let failure = &wire["runtimeHandle"]["startupFailure"];
        assert_eq!(failure["clientUserMessageId"], "queued-follow-up");
        assert_eq!(failure["code"], "permission_denied");
        assert_eq!(failure["errorInfo"]["code"], "permission_denied");
        assert_eq!(failure["failedAt"], wire["completedAt"]);
        assert!(!link.running);
        assert!(!handler.is_active_local_task(task));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_restore_before_launch_releases_its_reservation() {
        use command_journal::{self, CommandState};

        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("failed-restore-before-launch");
        let mut turn = scheduled_turn("restored");
        turn.request.extra.extend([
            ("user_id".into(), json!(7)),
            ("runtime_command_id".into(), json!("restored-command")),
            ("runtime_command_input".into(), json!(["original input"])),
        ]);
        let turn = handler.turn_scheduler.lock().unwrap().enqueue_forced(turn);
        handler
            .persist_turn_queue(VecDeque::new(), None, std::slice::from_ref(&turn))
            .await
            .unwrap();
        let key = command_journal::key("restored", "restored-command");
        {
            let mut journal = handler.command_journal.lock().unwrap();
            let command = journal.get_mut(&key).unwrap();
            command.native = Some((0, "original-thread".into(), "original-turn".into()));
        }
        assert!(
            !handler
                .set_issue_reservation_handoff("restored", None, true)
                .await
        );
        assert!(
            handler
                .set_issue_reservation_handoff("restored", turn.reservation_owner(), true)
                .await
        );
        handler.finish_scheduled_turn("restored").await;
        assert_eq!(handler.get_runtime_capacity().await.unwrap()["active"], 1);

        handler
            .finish_prepared_command(&turn, CommandState::Failed)
            .await;
        assert_eq!(handler.get_runtime_capacity().await.unwrap()["active"], 0);
        let state = read_runtime_turn_state(handler.turn_queue_path.as_ref()).unwrap();
        let command = &state.commands[&key];
        assert_eq!(command.state, CommandState::Failed);
        assert_eq!(
            command.native,
            Some((0, "original-thread".into(), "original-turn".into()))
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn stand_in_role_followup_survives_delayed_stop_and_replays_visible_message() {
        let home = tempfile::tempdir().unwrap();
        let (handler, root) = {
            let _lock = crate::test_env::lock();
            let _home = super::super::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                home.path().to_str().unwrap(),
            );
            super::super::tests::isolated_runtime_work_handler("role-followup-replay")
        };
        let task = "specialist";
        let branch = json!({"root":"request","ancestors":["parent"]});
        let delegation =
            json!({"sourceTaskId":"parent","userId":7,"roleDelegation":branch,"attempt":1});
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: task.into(),
            runtime_handle: json!({
                "origin": {
                    "type": "stand_in_task",
                    "standInId": "specialist-role",
                    "sourceTaskId": "parent",
                    "userId": 7,
                    "deviceId": handler.device_id,
                    "roleDelegation": branch,
                },
                "executionRequest": {"user_id": 7},
            }),
            ..Default::default()
        });
        handler.check_role_stop_attempt(task, Some(0)).unwrap();

        let gate = handler.task_send_gate(task);
        let guard = gate.lock().await;
        let mut stop = Box::pin(handler.cancel_task_with_stop_policy(
            json!({"taskId":task}),
            Duration::from_secs(1),
            true,
            Some(0),
        ));
        assert!(futures_util::poll!(stop.as_mut()).is_pending());
        let mut payload = json!({
            "taskId":task, "commandId":super::super::stand_in_tasks::role_attempt_command(task, 1),
            "runtime":"claude_code", "message":"Native instructions", "clientUserMessageId":"message",
            "userMessagePresentation":{"content":"Visible message"},
            "executionRequest":ExecutionRequest::default()
        });
        payload["executionRequest"]["user_id"] = json!(7);
        payload["executionRequest"]["standInDelegation"] = delegation;
        let mut first = payload.clone();
        normalize_user_message_presentation(&mut first).unwrap();
        let mut turn = scheduled_turn(task);
        turn.runtime = "claude_code".into();
        turn.request = execution_request(&first).unwrap();
        apply_runtime_payload_metadata(&mut turn.request, &first);
        turn.send_payload = Some(first);
        handler.queue_turn(turn).await.unwrap();
        drop(guard);
        assert_eq!(stop.await.unwrap_err().code, "permission_denied");

        let intent = json!({
            "followupRequestId": "followup",
            "roleId": "specialist-role",
            "sourceTaskId": "parent",
            "roleDelegation": branch,
        });
        let receipt = handler
            .send_stand_in_role_retry(&intent, payload.clone(), 1)
            .await
            .unwrap();
        assert_eq!(receipt["commandId"], payload["commandId"]);
        assert_eq!(receipt["state"], "queued");
        payload["userMessagePresentation"]["content"] = json!("Changed message");
        assert_eq!(
            handler
                .send_stand_in_role_retry(&intent, payload, 1)
                .await
                .unwrap_err()
                .code,
            "command_conflict"
        );
        assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.len(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Isolate the native model catalog and account settings.
    async fn stand_in_role_retired_default_keeps_previous_attempt_until_admission() {
        use super::super::tests::{
            install_native_history, isolated_runtime_work_handler, ScalarEnv,
        };

        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let _executor = ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.path().to_str().unwrap());
        let _codex = ScalarEnv::set("WEGENT_CODEX_HOME", home.path().to_str().unwrap());
        fs::write(home.path().join("config.toml"), "model = \"gpt-5.5\"\n").unwrap();
        fs::write(home.path().join("auth.json"), r#"{"auth_mode":"chatgpt"}"#).unwrap();
        let (mut handler, root) = isolated_runtime_work_handler("role-followup-model");
        install_native_history(&mut handler, &root, vec![], None);
        fs::write(
            root.join("config_read.json"),
            json!({"config":{"model":"gpt-5.5"}}).to_string(),
        )
        .unwrap();
        fs::write(
            root.join("model_list.json"),
            json!({"data":[{"id":"available","model":"available","isDefault":true}]}).to_string(),
        )
        .unwrap();
        let task = "specialist";
        let mut delegation = json!({"roleDelegation":{},"attempt":0});
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: task.into(),
            runtime_handle: json!({"executionRequest":{"standInDelegation":delegation},
                "standInResult":{"status":"done"},"standInResultReceipt":"receipt"}),
            ..Default::default()
        });
        let mut turn = scheduled_turn(task);
        // Verified role retries reach the scheduler with the task kind already bound.
        turn.task_kind = Some(RuntimeTaskKind::StandIn);
        delegation["attempt"] = json!(1);
        turn.request
            .extra
            .insert("standInDelegation".into(), delegation);
        handler.queue_turn(turn).await.unwrap();
        let queued = handler.local_task_link(task).unwrap();
        assert_eq!(
            queued.runtime_handle["executionRequest"]["model_config"]["model_id"],
            "available"
        );
        assert_eq!(
            queued.runtime_handle["executionRequest"]["standInDelegation"]["attempt"],
            0
        );
        assert_eq!(queued.runtime_handle["standInResultReceipt"], "receipt");

        let turn = handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .pop_front()
            .unwrap();
        handler
            .persist_turn_queue(VecDeque::new(), None, &[turn])
            .await
            .unwrap();
        let started = handler.local_task_link(task).unwrap();
        assert_eq!(
            started.runtime_handle["executionRequest"]["standInDelegation"]["attempt"],
            1
        );
        assert!(started.runtime_handle["standInResult"].is_null());
        assert!(started.runtime_handle["standInResultReceipt"].is_null());
        handler.codex_app_server.restart().await;
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn restore_startup_timeout_prevents_late_activation() {
        let semaphore = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&semaphore)
            .acquire_owned()
            .await
            .expect("restore startup permit should be available");
        let startup = RestoreStartupGate::new(permit);

        assert_eq!(semaphore.available_permits(), 0);
        assert!(startup.try_timeout());
        assert_eq!(semaphore.available_permits(), 1);
        assert!(!startup.try_activate());
    }

    #[tokio::test]
    async fn restore_startup_activation_prevents_late_timeout() {
        let semaphore = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&semaphore)
            .acquire_owned()
            .await
            .expect("restore startup permit should be available");
        let startup = RestoreStartupGate::new(permit);

        assert_eq!(semaphore.available_permits(), 0);
        assert!(startup.try_activate());
        assert_eq!(semaphore.available_permits(), 1);
        assert!(!startup.try_timeout());
    }

    #[tokio::test]
    async fn restore_startup_allows_overload_continuation_until_execution_finishes() {
        let semaphore = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&semaphore).acquire_owned().await.unwrap();
        let startup = RestoreStartupGate::new(permit);

        assert!(startup.try_activate());
        assert!(startup.try_activate());
        assert_eq!(semaphore.available_permits(), 1);
        assert!(!startup.try_timeout());
        startup.finish();
        assert!(!startup.try_activate());
        assert!(!startup.try_timeout());
    }

    #[test]
    fn mixed_admission_keeps_unrelated_work_and_can_still_roll_back() {
        for reconciled in [false, true] {
            let tasks = ["first", "cancelled", "last"];
            let mut scheduler = RuntimeTurnScheduler::new(
                RuntimeSettings::uniform(3),
                VecDeque::from(tasks.map(scheduled_turn)),
            );
            let seqs = scheduler.peek_available_seqs();
            assert_eq!(seqs.len(), 3);
            let mut delta =
                AdmittedQueueDelta::capture_seqs(&mut scheduler, seqs.clone(), reconciled);
            delta.reselect(&mut scheduler, |seq, _| seq != seqs[1]);
            assert_eq!(
                delta
                    .starting
                    .iter()
                    .map(|turn| turn.local_task_id.as_str())
                    .collect::<Vec<_>>(),
                ["first", "last"]
            );
            assert_eq!(scheduler.queued_position("cancelled"), Some(0));
            assert_eq!(scheduler.active_task_ids.len(), 2);
            delta.rollback(&mut scheduler);
            assert!(scheduler.active_task_ids.is_empty());
            assert_eq!(scheduler.peek_available_seqs(), seqs);
        }
    }

    #[test]
    fn scheduler_queues_over_limit_and_starts_in_fifo_order() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());

        assert_eq!(
            scheduler
                .enqueue(scheduled_turn("task-1"))
                .map(|turn| turn.local_task_id),
            Some("task-1".to_owned())
        );
        assert_eq!(
            scheduler
                .enqueue(scheduled_turn("task-2"))
                .map(|turn| turn.local_task_id),
            Some("task-2".to_owned())
        );
        assert!(scheduler.enqueue(scheduled_turn("task-3")).is_none());
        assert!(scheduler.enqueue(scheduled_turn("task-4")).is_none());

        assert_eq!(
            scheduler
                .finish("task-1")
                .into_iter()
                .map(|turn| turn.local_task_id)
                .collect::<Vec<_>>(),
            vec!["task-3"]
        );
        assert_eq!(
            scheduler
                .finish("task-2")
                .into_iter()
                .map(|turn| turn.local_task_id)
                .collect::<Vec<_>>(),
            vec!["task-4"]
        );
        assert_eq!(scheduler.active_task_ids.len(), 2);
        assert!(scheduler.queued_turns.is_empty());
    }

    #[test]
    fn scheduler_serializes_turns_for_the_same_task() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());

        assert!(scheduler.enqueue(scheduled_turn("task-1")).is_some());
        assert!(scheduler.enqueue(scheduled_turn("task-1")).is_none());
        assert!(scheduler.force_start("task-1").is_none());
        assert_eq!(scheduler.queued_turns.len(), 1);
        assert_eq!(scheduler.active_task_ids.len(), 1);

        let started = scheduler.finish("task-1");

        assert_eq!(started.len(), 1);
        assert_eq!(started[0].local_task_id, "task-1");
        assert_eq!(scheduler.active_task_ids.len(), 1);
        assert!(scheduler.queued_turns.is_empty());
    }

    #[test]
    fn scheduler_skips_queued_turns_for_tasks_that_are_still_active() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());
        assert!(scheduler.enqueue(scheduled_turn("task-1")).is_some());
        assert!(scheduler.enqueue(scheduled_turn("task-2")).is_some());
        scheduler.enqueue_queued(scheduled_turn("task-1"));
        scheduler.enqueue_queued(scheduled_turn("task-3"));

        let started = scheduler.finish("task-2");

        assert_eq!(started.len(), 1);
        assert_eq!(started[0].local_task_id, "task-3");
        assert_eq!(scheduler.queued_turns.len(), 1);
        assert_eq!(scheduler.queued_turns[0].local_task_id, "task-1");
        assert!(scheduler.active_task_ids.contains_key("task-1"));
        assert!(scheduler.active_task_ids.contains_key("task-3"));
    }

    #[test]
    fn forced_turn_overcommits_without_releasing_more_queued_work() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
        assert!(scheduler.enqueue(scheduled_turn("running")).is_some());
        assert!(scheduler.enqueue(scheduled_turn("forced")).is_none());
        assert!(scheduler.enqueue(scheduled_turn("waiting")).is_none());

        assert_eq!(
            scheduler
                .force_start("forced")
                .map(|turn| turn.local_task_id),
            Some("forced".to_owned())
        );
        assert_eq!(scheduler.active_task_ids.len(), 2);
        assert!(scheduler.finish("running").is_empty());
        assert_eq!(scheduler.active_task_ids.len(), 1);
        assert_eq!(
            scheduler
                .finish("forced")
                .into_iter()
                .map(|turn| turn.local_task_id)
                .collect::<Vec<_>>(),
            vec!["waiting"]
        );
        assert_eq!(scheduler.active_task_ids.len(), 1);
    }

    #[test]
    fn forced_enqueue_starts_new_work_without_disturbing_the_existing_queue() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
        assert!(scheduler.enqueue(scheduled_turn("running")).is_some());
        assert!(scheduler.enqueue(scheduled_turn("waiting")).is_none());

        assert_eq!(
            scheduler
                .enqueue_forced(scheduled_turn("forced"))
                .local_task_id,
            "forced"
        );
        assert_eq!(scheduler.active_task_ids.len(), 2);
        assert_eq!(
            scheduler
                .queued_turns
                .iter()
                .map(|turn| turn.local_task_id.as_str())
                .collect::<Vec<_>>(),
            vec!["waiting"]
        );
    }

    #[test]
    fn increasing_limit_starts_queued_turns_immediately() {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
        assert!(scheduler.enqueue(scheduled_turn("task-1")).is_some());
        assert!(scheduler.enqueue(scheduled_turn("task-2")).is_none());
        assert!(scheduler.enqueue(scheduled_turn("task-3")).is_none());

        let started = scheduler
            .update_limits(RuntimeSettings::uniform(3))
            .into_iter()
            .map(|turn| turn.local_task_id)
            .collect::<Vec<_>>();

        assert_eq!(started, vec!["task-2", "task-3"]);
        assert_eq!(scheduler.active_task_ids.len(), 3);
        assert!(scheduler.queued_turns.is_empty());
    }

    #[test]
    fn scheduler_reorders_the_real_fifo_queue() {
        let scheduler = RuntimeTurnScheduler::new(
            RuntimeSettings::uniform(1),
            VecDeque::from([
                scheduled_turn("task-1"),
                scheduled_turn("task-2"),
                scheduled_turn("task-3"),
            ]),
        );

        let reordered = scheduler
            .reordered_queue("task-3", 1)
            .expect("queued task should be reorderable");

        assert_eq!(
            reordered
                .iter()
                .map(|turn| turn.local_task_id.as_str())
                .collect::<Vec<_>>(),
            vec!["task-3", "task-1", "task-2"]
        );
        assert_eq!(
            scheduler
                .queued_turns
                .iter()
                .map(|turn| turn.local_task_id.as_str())
                .collect::<Vec<_>>(),
            vec!["task-1", "task-2", "task-3"]
        );
    }

    #[test]
    fn isolated_queue_preserves_legacy_files_and_unrelated_ciphertexts() {
        use rusqlite::Connection;
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .join(runtime_turn_queue_path().file_name().unwrap());
        let legacy = root.path().join("turn-queue.json");
        let legacy_key = root.path().join("turn-queue.key");
        fs::write(&legacy, b"opaque legacy ciphertext").unwrap();
        fs::write(&legacy_key, [47; 32]).unwrap();
        assert!(read_runtime_turn_state(&path)
            .unwrap()
            .queued_turns
            .is_empty());
        let waiting = VecDeque::from([scheduled_turn("waiting")]);
        write_runtime_turn_queue(&path, &waiting).unwrap();
        let db = Connection::open(&path).unwrap();
        let queued_bytes = || {
            db.query_row("SELECT data FROM records WHERE kind=1", [], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .unwrap()
        };
        let before = queued_bytes();
        turn_queue_store::write(
            &path,
            turn_queue_store::Changes {
                goals: vec![("active".into(), Some(scheduled_turn("active")))],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(queued_bytes(), before);
        assert_eq!(fs::read(&legacy).unwrap(), b"opaque legacy ciphertext");
        assert_eq!(fs::read(&legacy_key).unwrap(), [47; 32]);
        // A rolled-back writer can advance its queue without changing the target queue.
        fs::write(&legacy, b"legacy write after rollback").unwrap();
        let reopened = read_runtime_turn_state(&path).unwrap();
        assert_eq!(reopened.queued_turns[0].local_task_id, "waiting");
        assert!(reopened.active_goal_turns.contains_key("active"));
    }

    #[test]
    fn queue_restore_rolls_back_interrupted_write() {
        use rusqlite::{Connection, ErrorCode, OpenFlags};

        let source = tempfile::tempdir().unwrap();
        let restart = tempfile::tempdir().unwrap();
        let path = source.path().join(turn_queue_store::FILE_NAME);
        let restored_path = restart.path().join(turn_queue_store::FILE_NAME);
        write_runtime_turn_queue(&path, &VecDeque::from([scheduled_turn("waiting")])).unwrap();

        let mut db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;")
            .unwrap();
        let tx = db.transaction().unwrap();
        tx.execute("DELETE FROM records", []).unwrap();
        tx.cache_flush().unwrap();

        // Copy the interrupted state without carrying over the writer's locks.
        let journal_name = format!("{}-journal", turn_queue_store::FILE_NAME);
        fs::copy(&path, &restored_path).unwrap();
        fs::copy(
            turn_queue_store::key_path(&path),
            turn_queue_store::key_path(&restored_path),
        )
        .unwrap();
        fs::copy(
            source.path().join(&journal_name),
            restart.path().join(&journal_name),
        )
        .unwrap();
        tx.rollback().unwrap();

        let read_only =
            Connection::open_with_flags(&restored_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let error = read_only
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap_err();
        assert_eq!(error.sqlite_error_code(), Some(ErrorCode::ReadOnly));
        drop(read_only);

        let restored = read_runtime_turn_state(&restored_path).unwrap();
        assert_eq!(restored.queued_turns.len(), 1);
        assert_eq!(restored.queued_turns[0].local_task_id, "waiting");
        assert!(!restart.path().join(journal_name).exists());
    }

    #[test]
    fn damaged_payload_isolates_its_task_and_survives_reconciliation() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(turn_queue_store::FILE_NAME);
        let turns = VecDeque::from([scheduled_turn("broken"), scheduled_turn("healthy")]);
        let goals = HashMap::from([("broken".into(), scheduled_turn("broken"))]);
        write_runtime_turn_state(&path, &turns, &goals, &Default::default()).unwrap();
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute("UPDATE records SET data=x'01' WHERE kind=2", [])
            .unwrap();
        let restored = read_runtime_turn_state(&path).unwrap();
        assert_eq!(restored.queued_turns.len(), 1);
        assert_eq!(restored.queued_turns[0].local_task_id, "healthy");
        assert!(restored.active_goal_turns.is_empty());
        let isolation = Arc::new(restored.isolation);
        assert!(turn_queue_store::write(
            &path,
            turn_queue_store::Changes {
                isolation: isolation.clone(),
                goals: vec![("broken".into(), None)],
                ..Default::default()
            }
        )
        .is_err());
        turn_queue_store::write(
            &path,
            turn_queue_store::Changes {
                isolation,
                replace: true,
                goals: vec![("new".into(), Some(scheduled_turn("new")))],
                ..Default::default()
            },
        )
        .unwrap();
        let reopened = read_runtime_turn_state(&path).unwrap();
        assert!(reopened.active_goal_turns.contains_key("new"));
        assert!(reopened.isolation.tasks.contains("broken"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM records", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            3
        );
    }

    #[test]
    fn persisted_queue_round_trips_without_plaintext_credentials() {
        let temp = tempfile::tempdir().expect("temporary queue directory should exist");
        let queue_path = temp.path().join("turn-queue.json");
        let mut turn = scheduled_turn("task-secret");
        turn.runtime = "claude_code".to_owned();
        turn.request.auth_token = Some("top-secret-auth-token".to_owned());
        turn.request.runtime_auth_token = Some("runtime-secret-token".to_owned());
        turn.request.model_config = json!({"api_key": "model-secret-key"});
        turn.request.extra.insert(
            "deferred_worktree_repo_root_fingerprint".to_owned(),
            Value::String("sha256:planned-repository".to_owned()),
        );
        let turns = VecDeque::from([turn]);

        write_runtime_turn_queue(&queue_path, &turns).expect("runtime queue should be persisted");
        let disk = String::from_utf8_lossy(&fs::read(&queue_path).unwrap()).into_owned();
        assert!(!disk.contains("top-secret-auth-token"));
        assert!(!disk.contains("runtime-secret-token"));
        assert!(!disk.contains("model-secret-key"));

        let restored =
            read_runtime_turn_queue(&queue_path).expect("runtime queue should be restored");
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].runtime, "claude_code");
        assert_eq!(
            restored[0].request.auth_token.as_deref(),
            Some("top-secret-auth-token")
        );
        assert_eq!(
            restored[0].request.runtime_auth_token.as_deref(),
            Some("runtime-secret-token")
        );
        assert_eq!(
            restored[0].request.model_config["api_key"],
            "model-secret-key"
        );
        assert_eq!(
            restored[0].request.extra["deferred_worktree_repo_root_fingerprint"],
            "sha256:planned-repository"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let queue_mode = fs::metadata(&queue_path)
                .expect("runtime queue metadata should be readable")
                .permissions()
                .mode()
                & 0o777;
            let key_mode = fs::metadata(turn_queue_store::key_path(&queue_path))
                .expect("runtime queue key metadata should be readable")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(queue_mode, 0o600);
            assert_eq!(key_mode, 0o600);
        }
    }

    #[test]
    fn accepted_command_and_waiting_queue_share_one_encrypted_commit() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("turn-queue.json");
        let mut turn = scheduled_turn("task-command");
        turn.request.prompt = json!("durable input");
        turn.request.extra.insert("user_id".into(), json!(7));
        turn.request.auth_token = Some("command-secret".into());
        apply_runtime_payload_metadata(
            &mut turn.request,
            &json!({"commandId":"stable-command","message":"durable input"}),
        );
        let command = command_journal::RuntimeCommand::from_turn(
            &turn,
            command_journal::CommandState::Dispatching,
        )
        .unwrap()
        .unwrap();
        let journal = std::collections::BTreeMap::from([(command.key(), command)]);
        write_runtime_turn_state(&path, &VecDeque::new(), &HashMap::new(), &journal).unwrap();
        let restored = read_runtime_turn_state(&path).unwrap();
        let command = restored.commands.values().next().unwrap();
        assert_eq!(command.state, command_journal::CommandState::Dispatching);
        assert_eq!(command.turn.request.prompt, json!("durable input"));
        assert_eq!(
            command.turn.request.auth_token.as_deref(),
            Some("command-secret")
        );
        let disk = String::from_utf8_lossy(&fs::read(&path).unwrap()).into_owned();
        assert!(!disk.contains("durable input"));
        assert!(!disk.contains("command-secret"));
        assert!(restored.queued_turns.is_empty());
    }

    #[test]
    fn persisted_queue_retains_active_goal_turns_separately_from_waiting_turns() {
        let temp = tempfile::tempdir().expect("temporary queue directory should exist");
        let queue_path = temp.path().join("turn-queue.json");
        let queued = VecDeque::from([scheduled_turn("task-queued")]);
        let active_goal_turns =
            HashMap::from([("task-goal".to_owned(), scheduled_turn("task-goal"))]);

        write_runtime_turn_state(
            &queue_path,
            &queued,
            &active_goal_turns,
            &Default::default(),
        )
        .expect("runtime queue state should be persisted");

        let restored =
            read_runtime_turn_state(&queue_path).expect("runtime queue state should be restored");
        assert_eq!(restored.queued_turns.len(), 1);
        assert_eq!(restored.queued_turns[0].local_task_id, "task-queued");
        assert_eq!(restored.active_goal_turns.len(), 1);
        assert_eq!(
            restored.active_goal_turns["task-goal"].local_task_id,
            "task-goal"
        );
    }

    #[test]
    fn handoff_restore_excludes_foreign_first_launches_before_admission() {
        crate::test_env::run_with_executor_home(async {
            let mut turn = scheduled_turn("foreign");
            turn.request
                .extra
                .insert("handoffFirstTurn".into(), json!(true));
            turn.request
                .extra
                .insert("handoffLaunchToken".into(), json!("other:launch"));
            let queue = VecDeque::from([turn, scheduled_turn("ordinary")]);
            write_runtime_turn_queue(&runtime_turn_queue_path(), &queue).unwrap();
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "test-device",
                "/bin/false",
                tokio::sync::broadcast::channel(16).0,
                None,
                None,
            );
            assert!(!handler.is_queued_local_task("foreign"));
            assert!(handler.is_queued_local_task("ordinary"));
        })
    }

    #[test]
    fn restored_control_queue_waits_for_its_account_without_blocking_other_work() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("turn-queue.json");
        let connection = ConnectionConfig {
            backend_url: "https://original.example".into(),
            auth_token: "wg-device-auth".into(),
            ..Default::default()
        };
        let mut control = scheduled_turn("control");
        let scope = ControlAccountScope::new(7).unwrap();
        control.request.extra.insert(
            USE_SAVED_STAND_IN_PERMISSIONS.into(),
            StandInPermissionSource::ControlSavedTask(scope)
                .queued_value()
                .unwrap(),
        );
        control.request.prompt = json!("original accepted input");
        write_runtime_turn_queue(
            &path,
            &VecDeque::from([control, scheduled_turn("ordinary")]),
        )
        .unwrap();
        let recovered = || {
            let state = read_runtime_turn_state(&path).unwrap();
            RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), state.queued_turns)
        };
        let snapshot = Arc::new(Mutex::new(Some(connection.clone())));
        let owner_cache = super::super::runtime_owner::ConnectionOwnerCache::default();
        let mut scheduler = recovered();
        scheduler.bind_backend_connection(snapshot.clone());
        scheduler.bind_connection_owner_cache(owner_cache.clone());
        assert!(scheduler.force_start("control").is_none());
        let ready = scheduler.take_available();
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].local_task_id, "ordinary");
        assert!(scheduler.finish("ordinary").is_empty());
        assert_eq!(scheduler.queued_position("control"), Some(0));

        let claimed = ConnectionConfig {
            authenticated_user_id: Some(7),
            ..connection.clone()
        };
        *snapshot.lock().unwrap() = Some(claimed.clone());
        assert!(scheduler.take_available().is_empty());
        *owner_cache.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&claimed),
            Some(7),
        ));
        let ready = scheduler.take_available();
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].local_task_id, "control");
        assert_eq!(ready[0].request.prompt, json!("original accepted input"));
        assert!(ready[0].reservation_owner().is_some());
        assert!(scheduler.take_available().is_empty());

        let desktop = ConnectionConfig {
            authenticated_user_id: Some(7),
            auth_token: "desktop-session".into(),
            ..connection.clone()
        };
        *snapshot.lock().unwrap() = Some(desktop.clone());
        let owner_cache = super::super::runtime_owner::ConnectionOwnerCache::default();
        let mut scheduler = recovered();
        scheduler.bind_backend_connection(snapshot.clone());
        scheduler.bind_connection_owner_cache(owner_cache.clone());
        assert!(scheduler.force_start("control").is_none());
        assert_eq!(scheduler.take_available()[0].local_task_id, "ordinary");
        assert!(scheduler.finish("ordinary").is_empty());
        *owner_cache.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&desktop),
            Some(7),
        ));
        assert_eq!(scheduler.take_available()[0].local_task_id, "control");

        // Another entry point still waits until the Backend authenticates the
        // account, then reaches normal terminal validation.
        let replacement = ConnectionConfig {
            backend_url: "https://replacement.example".into(),
            ..connection
        };
        *snapshot.lock().unwrap() = Some(replacement.clone());
        let owner_cache = super::super::runtime_owner::ConnectionOwnerCache::default();
        let mut scheduler = recovered();
        scheduler.bind_backend_connection(snapshot.clone());
        scheduler.bind_connection_owner_cache(owner_cache.clone());
        let route = Arc::new(Mutex::new(None));
        scheduler.bind_backend_device_route(Some(route.clone()));
        let mut control = scheduler.queued_turns.pop_front().unwrap();
        control.request.auth_token = Some("saved-cloud-credential".into());
        control
            .request
            .extra
            .insert(RESTORED_TURN_MARKER.into(), json!(true));
        control.request.extra.insert(
            SAVED_TASK_GRANT_ACCOUNT.into(),
            json!({
                "controlUserId": 7,
                "issueIdentity": "saved-issue",
            }),
        );
        scheduler.queued_turns.push_front(control);
        assert_eq!(scheduler.take_available()[0].local_task_id, "ordinary");
        assert!(scheduler.finish("ordinary").is_empty());
        assert_eq!(scheduler.queued_position("control"), Some(0));
        assert!(scheduler.take_available().is_empty());
        *owner_cache.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&replacement),
            Some(7),
        ));
        assert!(scheduler.force_start("control").is_none());
        assert!(scheduler.take_available().is_empty());
        assert_eq!(scheduler.queued_position("control"), Some(0));
        let mut compiled = scheduler.queued_turns[0].clone();
        compiled.request.extra.insert(
            super::super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT.into(),
            json!({"controlUserId": 7, "taskId": "control"}),
        );
        assert!(scheduler.has_capacity(&compiled));
        *route.lock().unwrap() = Some("app-record-42".into());
        assert!(scheduler.take_device_registration_wait());
        assert!(!scheduler.take_device_registration_wait());
        assert_eq!(scheduler.take_available()[0].local_task_id, "control");
        assert!(scheduler.take_available().is_empty());
    }

    #[test]
    fn restored_remote_delegation_waits_for_device_registration() {
        let connection = ConnectionConfig {
            backend_url: "https://original.example".into(),
            auth_token: "wg-device-auth".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let snapshot = Arc::new(Mutex::new(None));
        let owner_cache = super::super::runtime_owner::ConnectionOwnerCache::default();
        let route = Arc::new(Mutex::new(None));
        let mut child = scheduled_turn("team-child");
        child
            .request
            .extra
            .insert(RESTORED_TURN_MARKER.into(), json!(true));
        child.request.extra.insert(
            "origin".into(),
            json!({
                "type": "stand_in_task",
                "initiatedBy": "stand_in",
                "userId": 7,
                "standInId": "specialist",
                "sourceDeviceId": "team-coordinator",
                "roleDelegation": {"root": "branch", "team": true},
            }),
        );
        let mut scheduler = RuntimeTurnScheduler::new(
            RuntimeSettings::uniform(1),
            VecDeque::from([child, scheduled_turn("ordinary")]),
        );
        scheduler.bind_backend_connection(snapshot.clone());
        scheduler.bind_connection_owner_cache(owner_cache.clone());
        scheduler.bind_backend_device_route(Some(route.clone()));
        assert_eq!(scheduler.take_available()[0].local_task_id, "ordinary");
        assert!(scheduler.finish("ordinary").is_empty());
        *snapshot.lock().unwrap() = Some(connection.clone());
        assert!(scheduler.take_available().is_empty());
        *owner_cache.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&connection),
            Some(7),
        ));
        assert!(scheduler.force_start("team-child").is_none());
        assert!(scheduler.take_available().is_empty());
        assert_eq!(scheduler.queued_position("team-child"), Some(0));
        *route.lock().unwrap() = Some("registered-target".into());
        assert!(scheduler.take_device_registration_wait());
        let dispatched = scheduler.take_available();
        assert_eq!(dispatched.len(), 1);
        assert_eq!(dispatched[0].local_task_id, "team-child");
        assert!(scheduler.take_available().is_empty());
    }

    #[test]
    fn concurrent_queue_writes_use_one_key_and_unique_temporary_files() {
        let temp = tempfile::tempdir().expect("temporary queue directory should exist");
        let queue_path = Arc::new(temp.path().join("turn-queue.json"));
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let writers = (0..8)
            .map(|index| {
                let queue_path = Arc::clone(&queue_path);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    let turns =
                        VecDeque::from([scheduled_turn(&format!("task-concurrent-{index}"))]);
                    barrier.wait();
                    write_runtime_turn_queue(&queue_path, &turns)
                })
            })
            .collect::<Vec<_>>();

        for writer in writers {
            writer
                .join()
                .expect("queue writer should not panic")
                .expect("concurrent queue write should succeed");
        }

        let restored =
            read_runtime_turn_queue(&queue_path).expect("final queue should remain decryptable");
        assert_eq!(restored.len(), 1);
        assert!(restored[0].local_task_id.starts_with("task-concurrent-"));
        let temporary_files = fs::read_dir(temp.path())
            .expect("queue directory should remain readable")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.ends_with(".tmp"))
            })
            .count();
        assert_eq!(temporary_files, 0);
    }

    #[test]
    fn restored_worktree_turns_are_removed_from_resumable_queue() {
        let temp = tempfile::tempdir().expect("temporary worktree directory should exist");
        let worktrees = WorktreeManager::new(temp.path().join("runtime-work/worktrees.json"));
        let managed_root = temp.path().join("workspace/worktrees");
        worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(managed_root.display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .expect("managed worktree root should be configured");

        let normal = scheduled_turn("normal");
        let mut deferred = scheduled_turn("deferred-worktree");
        deferred.request.extra.insert(
            "deferred_worktree_source_path".to_owned(),
            Value::String(temp.path().join("source").display().to_string()),
        );
        let mut existing = scheduled_turn("existing-worktree");
        existing.request.project_workspace_path = Some(
            managed_root
                .join("existing-worktree/repository")
                .display()
                .to_string(),
        );

        let mut restored = VecDeque::from([normal, deferred, existing]);
        let removed =
            remove_worktree_turns_after_restart(&worktrees, &mut restored, &mut Default::default());

        assert_eq!(
            restored
                .iter()
                .map(|turn| turn.local_task_id.as_str())
                .collect::<Vec<_>>(),
            vec!["normal"]
        );
        assert_eq!(removed, 2);
    }

    #[test]
    fn resolves_anonymous_hook_user_without_private_config_fallbacks() {
        assert_eq!(
            hook_user(&ExecutionRequest::default()),
            HookUser {
                id: None,
                name: "anonymous".to_owned(),
            }
        );
    }
}

#[cfg(test)]
#[path = "preparation_terminal_tests.rs"]
mod preparation_terminal_tests;
