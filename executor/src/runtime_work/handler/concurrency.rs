// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::util::runtime_origin;
use super::turns::ControlConnectionReadiness;
use super::*;
use std::cell::OnceCell;

const RESERVATION_OWNER: &str = "runtimeReservationOwner";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ReservationOwner(pub(super) u64);

impl ReservationOwner {
    pub(super) fn from_request(request: &ExecutionRequest) -> Option<Self> {
        request
            .extra
            .get(RESERVATION_OWNER)?
            .as_str()?
            .parse()
            .ok()
            .map(Self)
    }
}

#[derive(Clone, Copy, Debug)]
// The scheduler owns capacity; requests carry only a receipt for that reservation.
pub(super) struct RuntimeReservation {
    kind: RuntimeTaskKind,
    owner: ReservationOwner,
    handing_off: bool,
}

impl From<RuntimeTaskKind> for RuntimeReservation {
    fn from(kind: RuntimeTaskKind) -> Self {
        Self {
            kind,
            owner: ReservationOwner(crate::runtime_work::events::next_runtime_event_sequence()),
            handing_off: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum RuntimeTaskKind {
    Personal,
    StandIn,
    Agent,
}

impl SpawnTurnRequest {
    pub(super) fn reservation_owner(&self) -> Option<ReservationOwner> {
        ReservationOwner::from_request(&self.request)
    }

    pub(super) fn clear_reservation_owner(&mut self) {
        // A queued request must not inherit a previous execution's ownership.
        self.request.extra.remove(RESERVATION_OWNER);
    }
    pub(super) fn new(local_task_id: String, runtime: String, request: ExecutionRequest) -> Self {
        Self {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id,
            runtime,
            request,
            send_payload: None,
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: None,
            initial_thread_goal: None,
        }
    }

    pub(super) fn is_automatic_input(&self) -> bool {
        super::automatic_turns::is_automatic_input(&self.request)
    }

    pub(super) fn task_kind(&self) -> RuntimeTaskKind {
        self.task_kind.unwrap_or_else(|| {
            RuntimeTaskKind::from_origin(self.request.extra.get("origin").unwrap_or(&Value::Null))
        })
    }

    pub(super) fn bind_task_kind(&mut self, store: &RuntimeWorkStore) {
        if self.task_kind.is_some() {
            return;
        }
        let origin = store
            .get_task_summary(&self.local_task_id)
            .and_then(|link| {
                let origin = runtime_origin(&link.runtime_handle).cloned();
                if !link
                    .runtime_handle
                    .get("origin")
                    .is_some_and(Value::is_object)
                {
                    if let Some(origin) = origin.as_ref() {
                        store.update_task(&self.local_task_id, |task| {
                            if let Some(handle) = task.runtime_handle.as_object_mut() {
                                handle.insert("origin".into(), origin.clone());
                            }
                        });
                    }
                }
                restore_origin(&mut self.request, &link.runtime_handle);
                origin
            });
        self.task_kind = Some(
            origin
                .as_ref()
                .map(RuntimeTaskKind::from_origin)
                .unwrap_or_else(|| self.task_kind()),
        );
    }
}

impl RuntimeTaskKind {
    fn from_origin(origin: &Value) -> Self {
        // The execution owner takes precedence over the trigger (Issue, timer, etc.).
        if origin["initiatedBy"] == "stand_in"
            || matches!(
                origin["type"].as_str(),
                Some(
                    "stand_in_identity"
                        | "stand_in_coordinator"
                        | "stand_in_task"
                        | "stand_in_schedule"
                        | "connection_work"
                        | "dingtalk_work"
                )
            )
        {
            RuntimeTaskKind::StandIn
        } else if (matches!(
            origin["type"].as_str(),
            Some("board_task" | "board_comment")
        ) && origin
            .get("executionId")
            .or_else(|| origin.get("execution_id"))
            .is_some_and(|id| !id.is_null()))
            || origin["initiatedBy"] == "project_coordinator"
            || origin
                .get("project_coordination")
                .is_some_and(Value::is_object)
            || matches!(
                origin["type"].as_str(),
                Some("project_coordinator" | "issue_dispatch" | "project_automation")
            )
        {
            RuntimeTaskKind::Agent
        } else {
            RuntimeTaskKind::Personal
        }
    }
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", from = "StoredRuntimeSettings")]
pub(super) struct RuntimeSettings {
    pub(super) max_concurrent_tasks: usize,
    pub(super) max_concurrent_stand_in_tasks: usize,
    pub(super) max_concurrent_agent_tasks: usize,
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredRuntimeSettings {
    max_concurrent_tasks: Option<usize>,
    max_concurrent_stand_in_tasks: Option<usize>,
    max_concurrent_agent_tasks: Option<usize>,
}

impl From<StoredRuntimeSettings> for RuntimeSettings {
    fn from(stored: StoredRuntimeSettings) -> Self {
        let initial = stored
            .max_concurrent_tasks
            .unwrap_or(DEFAULT_MAX_CONCURRENT_TASKS);
        Self {
            max_concurrent_tasks: initial,
            max_concurrent_stand_in_tasks: stored.max_concurrent_stand_in_tasks.unwrap_or(initial),
            max_concurrent_agent_tasks: stored.max_concurrent_agent_tasks.unwrap_or(initial),
        }
        .normalized()
    }
}

impl Default for RuntimeSettings {
    fn default() -> Self {
        Self::uniform(DEFAULT_MAX_CONCURRENT_TASKS)
    }
}

impl RuntimeSettings {
    pub(super) fn uniform(limit: usize) -> Self {
        Self {
            max_concurrent_tasks: limit,
            max_concurrent_stand_in_tasks: limit,
            max_concurrent_agent_tasks: limit,
        }
    }

    pub(super) fn normalized(mut self) -> Self {
        self.max_concurrent_tasks = self
            .max_concurrent_tasks
            .clamp(MIN_MAX_CONCURRENT_TASKS, MAX_MAX_CONCURRENT_TASKS);
        self.max_concurrent_stand_in_tasks = self
            .max_concurrent_stand_in_tasks
            .clamp(MIN_MAX_CONCURRENT_TASKS, MAX_MAX_CONCURRENT_TASKS);
        self.max_concurrent_agent_tasks = self
            .max_concurrent_agent_tasks
            .clamp(MIN_MAX_CONCURRENT_TASKS, MAX_MAX_CONCURRENT_TASKS);
        self
    }

    pub(super) fn limit(&self, kind: RuntimeTaskKind) -> usize {
        match kind {
            RuntimeTaskKind::Personal => self.max_concurrent_tasks,
            RuntimeTaskKind::StandIn => self.max_concurrent_stand_in_tasks,
            RuntimeTaskKind::Agent => self.max_concurrent_agent_tasks,
        }
    }

    pub(super) fn total_limit(&self) -> usize {
        self.max_concurrent_tasks
            + self.max_concurrent_stand_in_tasks
            + self.max_concurrent_agent_tasks
    }
}

#[derive(Clone, Default)]
struct QueuedTask {
    // Ordered sequence keys preserve FIFO position and first-entry visibility without scans.
    seqs: std::collections::BTreeSet<i64>,
    local_seqs: std::collections::BTreeSet<i64>,
    by_kind: [std::collections::BTreeSet<i64>; 3],
}

#[derive(Clone, Default)]
pub(super) struct QueuedTurns {
    // Order-statistic AVL tree stores only monotonic sequence IDs; turns live in a HashMap
    // so keyed lookups during scheduling and per-task scans stay O(1) instead of O(log N).
    order: super::order_queue::OrderQueue<()>,
    turns: HashMap<i64, SpawnTurnRequest>,
    tasks: HashMap<String, QueuedTask>,
    task_subtasks: HashMap<(String, String), std::collections::BTreeSet<i64>>,
    platform_keys: HashMap<platform_turns::Key, std::collections::BTreeSet<i64>>,
    by_kind: [std::collections::BTreeSet<i64>; 3],
    // Stores only the earliest queued seq per (local_task_id, kind) so scheduling skips all
    // follow-ups behind an active session in O(1) instead of scanning every queued follow-up.
    task_heads_by_kind: [std::collections::BTreeSet<i64>; 3],
    automatic_seqs: std::collections::BTreeSet<i64>,
}

pub(super) struct QueuedTurnsIter<'a> {
    seqs: super::order_queue::OrderQueueSeqIter<'a, ()>,
    turns: &'a HashMap<i64, SpawnTurnRequest>,
}

impl<'a> Iterator for QueuedTurnsIter<'a> {
    type Item = &'a SpawnTurnRequest;

    fn next(&mut self) -> Option<Self::Item> {
        let (seq, ()) = self.seqs.next()?;
        self.turns.get(&seq)
    }
}

pub(super) struct QueuedTurnsSeqIter<'a> {
    seqs: super::order_queue::OrderQueueSeqIter<'a, ()>,
    turns: &'a HashMap<i64, SpawnTurnRequest>,
}

impl<'a> Iterator for QueuedTurnsSeqIter<'a> {
    type Item = (i64, &'a SpawnTurnRequest);

    fn next(&mut self) -> Option<Self::Item> {
        let (seq, ()) = self.seqs.next()?;
        self.turns.get(&seq).map(|turn| (seq, turn))
    }
}

impl std::ops::Index<usize> for QueuedTurns {
    type Output = SpawnTurnRequest;

    fn index(&self, index: usize) -> &Self::Output {
        let seq = self
            .order
            .seq_at(index)
            .expect("queued turn index out of bounds");
        self.turns
            .get(&seq)
            .expect("queued turn entry missing for sequence")
    }
}

impl<'a> IntoIterator for &'a QueuedTurns {
    type Item = &'a SpawnTurnRequest;
    type IntoIter = QueuedTurnsIter<'a>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

#[derive(Clone, Default)]
pub(super) struct QueuedTurnSnapshot(pub(super) Vec<(i64, SpawnTurnRequest)>);

impl QueuedTurnSnapshot {
    pub(super) fn iter(&self) -> impl Iterator<Item = &SpawnTurnRequest> {
        self.0.iter().map(|(_, turn)| turn)
    }

    pub(super) fn iter_with_seq(&self) -> impl Iterator<Item = (i64, &SpawnTurnRequest)> {
        self.0.iter().map(|(seq, turn)| (*seq, turn))
    }
}

impl From<VecDeque<SpawnTurnRequest>> for QueuedTurnSnapshot {
    fn from(turns: VecDeque<SpawnTurnRequest>) -> Self {
        Self(
            turns
                .into_iter()
                .enumerate()
                .map(|(idx, turn)| {
                    (
                        super::order_queue::OrderQueue::<SpawnTurnRequest>::INITIAL_SEQ
                            + idx as i64,
                        turn,
                    )
                })
                .collect(),
        )
    }
}

impl QueuedTurns {
    fn new(turns: VecDeque<SpawnTurnRequest>) -> Self {
        let mut queue = Self::default();
        for turn in turns {
            queue.push_back(turn);
        }
        queue
    }

    pub(super) fn len(&self) -> usize {
        self.order.len()
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    #[cfg(test)]
    pub(super) fn front(&self) -> Option<&SpawnTurnRequest> {
        let seq = self.order.front_seq()?;
        self.turns.get(&seq)
    }

    #[cfg(test)]
    pub(super) fn back(&self) -> Option<&SpawnTurnRequest> {
        let seq = self.order.back_seq()?;
        self.turns.get(&seq)
    }

    pub(super) fn iter(&self) -> QueuedTurnsIter<'_> {
        QueuedTurnsIter {
            seqs: self.order.iter_with_seq(),
            turns: &self.turns,
        }
    }

    pub(super) fn iter_with_seq(&self) -> QueuedTurnsSeqIter<'_> {
        QueuedTurnsSeqIter {
            seqs: self.order.iter_with_seq(),
            turns: &self.turns,
        }
    }

    pub(super) fn snapshot(&self) -> VecDeque<SpawnTurnRequest> {
        self.iter().cloned().collect()
    }

    pub(super) fn snapshot_with_seq(&self) -> QueuedTurnSnapshot {
        QueuedTurnSnapshot(
            self.iter_with_seq()
                .map(|(seq, turn)| (seq, turn.clone()))
                .collect(),
        )
    }

    pub(super) fn replace(&mut self, turns: VecDeque<SpawnTurnRequest>) {
        *self = Self::new(turns);
    }

    fn index_turn(
        &mut self,
        seq: i64,
        task_id: String,
        subtask_id: String,
        platform_command: Option<String>,
        kind: RuntimeTaskKind,
        automatic_input: bool,
    ) {
        let kind_idx = kind as usize;
        self.by_kind[kind_idx].insert(seq);
        if automatic_input {
            self.automatic_seqs.insert(seq);
        }
        self.task_subtasks
            .entry((task_id.clone(), subtask_id))
            .or_default()
            .insert(seq);
        let task = self.tasks.entry(task_id.clone()).or_default();
        let previous_head = task.by_kind[kind_idx].first().copied();
        task.by_kind[kind_idx].insert(seq);
        let next_head = task.by_kind[kind_idx].first().copied();
        if previous_head != next_head {
            if let Some(old) = previous_head {
                self.task_heads_by_kind[kind_idx].remove(&old);
            }
            if let Some(new) = next_head {
                self.task_heads_by_kind[kind_idx].insert(new);
            }
        }
        task.seqs.insert(seq);
        if let Some(command_id) = platform_command {
            self.platform_keys
                .entry((task_id, command_id))
                .or_default()
                .insert(seq);
        } else {
            task.local_seqs.insert(seq);
        }
    }

    fn unindex_turn(&mut self, seq: i64, turn: &SpawnTurnRequest) {
        let kind_idx = turn.task_kind() as usize;
        self.by_kind[kind_idx].remove(&seq);
        if turn.is_automatic_input() {
            self.automatic_seqs.remove(&seq);
        }
        let subtask_key = (turn.local_task_id.clone(), turn.request.subtask_id.clone());
        if let Some(seqs) = self.task_subtasks.get_mut(&subtask_key) {
            seqs.remove(&seq);
            if seqs.is_empty() {
                self.task_subtasks.remove(&subtask_key);
            }
        }
        if let Some(task) = self.tasks.get_mut(&turn.local_task_id) {
            let previous_head = task.by_kind[kind_idx].first().copied();
            task.by_kind[kind_idx].remove(&seq);
            let next_head = task.by_kind[kind_idx].first().copied();
            if previous_head != next_head {
                if let Some(old) = previous_head {
                    self.task_heads_by_kind[kind_idx].remove(&old);
                }
                if let Some(new) = next_head {
                    self.task_heads_by_kind[kind_idx].insert(new);
                }
            }
            task.seqs.remove(&seq);
            if turn.platform_command.is_none() {
                task.local_seqs.remove(&seq);
            }
            if task.seqs.is_empty() {
                self.tasks.remove(&turn.local_task_id);
            }
        }
        if let Some(command_id) = turn.platform_command.as_ref() {
            let key = (turn.local_task_id.clone(), command_id.clone());
            if let Some(seqs) = self.platform_keys.get_mut(&key) {
                seqs.remove(&seq);
                if seqs.is_empty() {
                    self.platform_keys.remove(&key);
                }
            }
        }
    }

    pub(super) fn remove_by_seq(&mut self, seq: i64) -> Option<SpawnTurnRequest> {
        self.order.remove_by_seq(seq)?;
        let turn = self.turns.remove(&seq)?;
        self.unindex_turn(seq, &turn);
        Some(turn)
    }

    pub(super) fn push_back(&mut self, turn: SpawnTurnRequest) {
        let task_id = turn.local_task_id.clone();
        let subtask_id = turn.request.subtask_id.clone();
        let platform_command = turn.platform_command.clone();
        let kind = turn.task_kind();
        let automatic_input = turn.is_automatic_input();
        let seq = self.order.push_back(());
        self.turns.insert(seq, turn);
        self.index_turn(
            seq,
            task_id,
            subtask_id,
            platform_command,
            kind,
            automatic_input,
        );
    }

    pub(super) fn push_front(&mut self, turn: SpawnTurnRequest) {
        let task_id = turn.local_task_id.clone();
        let subtask_id = turn.request.subtask_id.clone();
        let platform_command = turn.platform_command.clone();
        let kind = turn.task_kind();
        let automatic_input = turn.is_automatic_input();
        let seq = self.order.push_front(());
        self.turns.insert(seq, turn);
        self.index_turn(
            seq,
            task_id,
            subtask_id,
            platform_command,
            kind,
            automatic_input,
        );
    }

    pub(super) fn insert_with_seq(&mut self, seq: i64, turn: SpawnTurnRequest) {
        let task_id = turn.local_task_id.clone();
        let subtask_id = turn.request.subtask_id.clone();
        let platform_command = turn.platform_command.clone();
        let kind = turn.task_kind();
        let automatic_input = turn.is_automatic_input();
        self.order.insert_with_seq(seq, ());
        self.turns.insert(seq, turn);
        self.index_turn(
            seq,
            task_id,
            subtask_id,
            platform_command,
            kind,
            automatic_input,
        );
    }

    pub(super) fn task_subtask_for_seq(&self, seq: i64) -> Option<(String, String)> {
        self.turns
            .get(&seq)
            .map(|turn| (turn.local_task_id.clone(), turn.request.subtask_id.clone()))
    }

    pub(super) fn entries_for_task_subtask(
        &self,
        task_id: &str,
        subtask_id: &str,
    ) -> Vec<(String, i64, SpawnTurnRequest)> {
        let Some(seqs) = self
            .task_subtasks
            .get(&(task_id.to_owned(), subtask_id.to_owned()))
        else {
            return Vec::new();
        };
        seqs.iter()
            .enumerate()
            .filter_map(|(ordinal, seq)| {
                let turn = self.turns.get(seq)?;
                let key = json!([task_id, subtask_id, ordinal]).to_string();
                Some((key, *seq, turn.clone()))
            })
            .collect()
    }

    pub(super) fn first_quota_wait_for_task(&self, task_id: &str) -> Option<Value> {
        let task = self.tasks.get(task_id)?;
        task.seqs
            .iter()
            .find_map(|seq| super::quota_recovery::wait_projection(self.turns.get(seq)?))
    }

    pub(super) fn entries_for_task(&self, task_id: &str) -> Vec<(String, i64, SpawnTurnRequest)> {
        let Some(task) = self.tasks.get(task_id) else {
            return Vec::new();
        };
        let mut occurrences = HashMap::new();
        task.seqs
            .iter()
            .filter_map(|seq| {
                let turn = self.turns.get(seq)?;
                let subtask = turn.request.subtask_id.as_str();
                let ordinal = occurrences.entry(subtask).or_insert(0usize);
                let key = json!([task_id, subtask, *ordinal]).to_string();
                *ordinal += 1;
                Some((key, *seq, turn.clone()))
            })
            .collect()
    }

    pub(super) fn remove(&mut self, position: usize) -> Option<SpawnTurnRequest> {
        if position == 0 {
            return self.pop_front();
        }
        let (seq, ()) = if position == self.order.len().saturating_sub(1) {
            self.order.pop_back()?
        } else {
            self.order.remove_at(position)?
        };
        let turn = self.turns.remove(&seq)?;
        self.unindex_turn(seq, &turn);
        Some(turn)
    }

    pub(super) fn retain_for_task(
        &mut self,
        local_task_id: &str,
        mut predicate: impl FnMut(&SpawnTurnRequest) -> bool,
    ) {
        let Some(seqs) = self
            .tasks
            .get(local_task_id)
            .map(|entry| entry.seqs.iter().copied().collect::<Vec<_>>())
        else {
            return;
        };
        for seq in seqs {
            if self.turns.get(&seq).is_some_and(|turn| !predicate(turn)) {
                self.remove_by_seq(seq);
            }
        }
    }

    pub(super) fn remove_by_task_and_platform_keys(
        &mut self,
        local_task_id: &str,
        platform_keys: &[platform_turns::Key],
    ) -> Vec<(i64, SpawnTurnRequest)> {
        let mut seqs = std::collections::BTreeSet::new();
        if let Some(task) = self.tasks.get(local_task_id) {
            seqs.extend(task.seqs.iter().copied());
        }
        for key in platform_keys {
            if let Some(key_seqs) = self.platform_keys.get(key) {
                seqs.extend(key_seqs.iter().copied());
            }
        }
        let mut removed = Vec::with_capacity(seqs.len());
        for seq in seqs {
            if let Some(turn) = self.remove_by_seq(seq) {
                removed.push((seq, turn));
            }
        }
        removed
    }

    pub(super) fn pop_front(&mut self) -> Option<SpawnTurnRequest> {
        let (seq, ()) = self.order.pop_front()?;
        let turn = self.turns.remove(&seq)?;
        self.unindex_turn(seq, &turn);
        Some(turn)
    }

    #[cfg(test)]
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    pub(super) fn positions_for_tasks<'a>(
        &self,
        task_ids: impl IntoIterator<Item = &'a str>,
    ) -> HashMap<String, usize> {
        task_ids
            .into_iter()
            .filter_map(|id| {
                self.local_position(id)
                    .map(|position| (id.to_owned(), position))
            })
            .collect()
    }

    fn local_position(&self, task: &str) -> Option<usize> {
        let seq = *self.tasks.get(task)?.local_seqs.first()?;
        self.order.rank_of_seq(seq)
    }

    pub(super) fn contains_task(&self, task: &str) -> bool {
        self.tasks.contains_key(task)
    }

    pub(super) fn contains_platform_key(&self, key: &platform_turns::Key) -> bool {
        self.platform_keys.contains_key(key)
    }

    pub(super) fn first_private(&self, task: &str) -> Option<bool> {
        let seq = *self.tasks.get(task)?.seqs.first()?;
        self.turns
            .get(&seq)
            .map(|turn| super::super::util::is_private_discussion(&turn.request))
    }
}

#[derive(Clone)]
pub(super) struct RuntimeTurnScheduler {
    pub(super) settings: RuntimeSettings,
    pub(super) active_task_ids: HashMap<String, RuntimeReservation>,
    pub(super) queued_turns: QueuedTurns,
    waiting_automatic_task_ids: HashSet<String>,
    backend_connection: Option<Arc<Mutex<Option<ConnectionConfig>>>>,
    backend_device_route: Option<Arc<Mutex<Option<String>>>>,
    waiting_for_device_registration: Arc<AtomicBool>,
    connection_owner_cache: Option<super::runtime_owner::ConnectionOwnerCache>,
    bound_sessions: HashMap<String, String>,
    occupied_sessions: HashSet<String>,
    occupied_session_owners: HashMap<String, String>,
    platform_turns_by_session: HashMap<String, std::collections::BTreeSet<platform_turns::Key>>,
    pub(super) platform_turns: platform_turns::DeliveryBindings,
}

impl RuntimeTurnScheduler {
    pub(super) fn new(
        settings: RuntimeSettings,
        mut queued_turns: VecDeque<SpawnTurnRequest>,
    ) -> Self {
        for turn in &mut queued_turns {
            turn.clear_reservation_owner();
        }
        Self {
            settings,
            active_task_ids: HashMap::new(),
            queued_turns: QueuedTurns::new(queued_turns),
            waiting_automatic_task_ids: HashSet::new(),
            backend_connection: None,
            backend_device_route: None,
            waiting_for_device_registration: Arc::default(),
            connection_owner_cache: None,
            platform_turns: Default::default(),
            bound_sessions: Default::default(),
            occupied_sessions: Default::default(),
            occupied_session_owners: Default::default(),
            platform_turns_by_session: Default::default(),
        }
    }

    pub(super) fn bind_backend_connection(
        &mut self,
        connection: Arc<Mutex<Option<ConnectionConfig>>>,
    ) {
        self.backend_connection = Some(connection);
    }

    pub(super) fn bind_connection_owner_cache(
        &mut self,
        cache: super::runtime_owner::ConnectionOwnerCache,
    ) {
        self.connection_owner_cache = Some(cache);
    }

    pub(super) fn bind_backend_device_route(&mut self, route: Option<Arc<Mutex<Option<String>>>>) {
        self.backend_device_route = route;
    }

    pub(super) fn take_device_registration_wait(&self) -> bool {
        self.waiting_for_device_registration
            .swap(false, Ordering::Relaxed)
    }

    pub(super) fn owner_verification_readiness(&self) -> Option<ControlConnectionReadiness> {
        let connection = self.backend_connection.as_ref()?.lock().ok()?;
        let connection = connection
            .as_ref()
            .filter(|connection| super::runtime_owner::usable_owner_credential(connection))?;
        let readiness = ControlConnectionReadiness::from_connection(
            Some(connection),
            self.connection_owner_cache.as_ref(),
        );
        matches!(readiness, ControlConnectionReadiness::Authenticating).then_some(readiness)
    }

    pub(super) fn active(&self, kind: RuntimeTaskKind) -> usize {
        self.active_task_ids
            .values()
            .filter(|value| value.kind == kind)
            .count()
    }

    #[cfg(test)]
    pub(super) fn queued(&self, kind: RuntimeTaskKind) -> usize {
        self.queued_turns.by_kind[kind as usize].len()
    }

    pub(super) fn available(&self, kind: RuntimeTaskKind) -> usize {
        let slots = self.settings.limit(kind).saturating_sub(self.active(kind));
        slots - self.ready_queued_turns(kind).take(slots).count()
    }

    pub(super) fn has_capacity(&self, turn: &SpawnTurnRequest) -> bool {
        self.has_capacity_with_control(turn, &OnceCell::new())
    }

    fn has_capacity_with_control(
        &self,
        turn: &SpawnTurnRequest,
        control: &OnceCell<ControlConnectionReadiness>,
    ) -> bool {
        self.ready(turn, now_ms(), control)
            && self.active(turn.task_kind()) < self.settings.limit(turn.task_kind())
            && !self.session_reserved(turn)
    }

    fn local_session<'a>(&'a self, turn: &SpawnTurnRequest) -> Option<&'a String> {
        self.platform_turns
            .get(&(turn.local_task_id.clone(), turn.platform_command.clone()?))?
            .local_session
            .as_ref()
    }

    pub(super) fn session_reserved(&self, turn: &SpawnTurnRequest) -> bool {
        let session = self.local_session(turn).unwrap_or(&turn.local_task_id);
        self.active_task_ids.contains_key(&turn.local_task_id)
            || self.active_task_ids.contains_key(session)
            || self.occupied_sessions.contains(session)
    }

    pub(super) fn release_session(&mut self, task: &str) {
        self.active_task_ids.remove(task);
        if let Some(session) = self.bound_sessions.remove(task) {
            self.occupied_sessions.remove(&session);
            if self
                .occupied_session_owners
                .get(&session)
                .is_some_and(|owner| owner == task)
            {
                self.occupied_session_owners.remove(&session);
            }
        }
    }

    pub(super) fn release_session_and_bound(&mut self, session: &str) {
        self.release_session(session);
        if let Some(bound_task) = self.occupied_session_owners.remove(session) {
            self.active_task_ids.remove(&bound_task);
            self.bound_sessions.remove(&bound_task);
            self.occupied_sessions.remove(session);
        }
    }

    pub(super) fn insert_platform_turn(
        &mut self,
        key: platform_turns::Key,
        binding: Arc<platform_turns::Delivery>,
    ) {
        if let Some(previous) = self.platform_turns.insert(key.clone(), binding.clone()) {
            if let Some(old_session) = previous.local_session.as_deref() {
                self.unindex_platform_turn_session(old_session, &key);
            }
        }
        if let Some(session) = binding.local_session.as_deref() {
            self.platform_turns_by_session
                .entry(session.to_owned())
                .or_default()
                .insert(key);
        }
    }

    pub(super) fn remove_platform_turn(
        &mut self,
        key: &platform_turns::Key,
    ) -> Option<Arc<platform_turns::Delivery>> {
        let removed = self.platform_turns.remove(key)?;
        if let Some(session) = removed.local_session.as_deref() {
            self.unindex_platform_turn_session(session, key);
        }
        Some(removed)
    }

    fn unindex_platform_turn_session(&mut self, session: &str, key: &platform_turns::Key) {
        if let Some(keys) = self.platform_turns_by_session.get_mut(session) {
            keys.remove(key);
            if keys.is_empty() {
                self.platform_turns_by_session.remove(session);
            }
        }
    }

    pub(super) fn queued_platform_keys_for_session(
        &self,
        session: &str,
    ) -> Vec<platform_turns::Key> {
        let Some(keys) = self.platform_turns_by_session.get(session) else {
            return Vec::new();
        };
        keys.iter()
            .filter(|key| self.queued_turns.contains_platform_key(key))
            .cloned()
            .collect()
    }

    pub(super) fn reservation_owner(&self, task: &str) -> Option<ReservationOwner> {
        self.active_task_ids
            .get(task)
            .map(|reservation| reservation.owner)
    }

    pub(super) fn set_reservation_handoff(
        &mut self,
        task: &str,
        owner: Option<ReservationOwner>,
        handing_off: bool,
    ) -> bool {
        let Some(reservation) = self.active_task_ids.get_mut(task) else {
            return false;
        };
        if Some(reservation.owner) != owner || reservation.handing_off == handing_off {
            return false;
        }
        reservation.handing_off = handing_off;
        true
    }

    pub(super) fn reservation_is_handing_off(&self, task: &str) -> bool {
        self.active_task_ids
            .get(task)
            .is_some_and(|reservation| reservation.handing_off)
    }

    pub(super) fn is_restored_remote_delegation(&self, turn: &SpawnTurnRequest) -> bool {
        self.backend_device_route.is_some()
            && turn.request.extra.get(RESTORED_TURN_MARKER) == Some(&Value::Bool(true))
            && turn.request.extra.get("origin").is_some_and(|origin| {
                origin["roleDelegation"].is_object() && origin["sourceDeviceId"].is_string()
            })
    }

    fn account_waits(
        &self,
        turn: &SpawnTurnRequest,
        control: &OnceCell<ControlConnectionReadiness>,
    ) -> bool {
        let restored_remote_delegation = self.is_restored_remote_delegation(turn);
        if !restored_remote_delegation
            && !super::turns::StandInPermissionSource::has_account_scope(&turn.request)
            && !super::turns::ci_requires_control_account(&turn.request)
        {
            return false;
        }
        let readiness = control.get_or_init(|| {
            let readiness = self
                .backend_connection
                .as_ref()
                .and_then(|connection| connection.lock().ok())
                .map(|connection| {
                    ControlConnectionReadiness::from_connection(
                        connection.as_ref(),
                        self.connection_owner_cache.as_ref(),
                    )
                })
                .unwrap_or(ControlConnectionReadiness::Resolved);
            if matches!(readiness, ControlConnectionReadiness::Resolved)
                && self.backend_device_route.as_ref().is_some_and(|slot| {
                    !slot.lock().is_ok_and(|route| {
                        route.as_ref().is_some_and(|value| !value.trim().is_empty())
                    })
                })
            {
                ControlConnectionReadiness::AwaitingRegistration
            } else {
                readiness
            }
        });
        // The persisted admission still needs to verify placement on the registered device.
        let waits = readiness.waits_for(&turn.request)
            || (restored_remote_delegation
                && !matches!(readiness, ControlConnectionReadiness::Resolved));
        if waits && matches!(readiness, ControlConnectionReadiness::AwaitingRegistration) {
            self.waiting_for_device_registration
                .store(true, Ordering::Relaxed);
        }
        waits
    }

    pub(super) fn waiting_for_control_account(&self, turn: &SpawnTurnRequest) -> bool {
        self.account_waits(turn, &OnceCell::new())
    }

    fn ready(
        &self,
        turn: &SpawnTurnRequest,
        now: i64,
        control: &OnceCell<ControlConnectionReadiness>,
    ) -> bool {
        if self.account_waits(turn, control) {
            return false;
        }
        if let Some(command) = &turn.platform_command {
            return self
                .platform_turns
                .contains_key(&(turn.local_task_id.clone(), command.clone()));
        }
        super::quota_recovery::is_ready(turn, now)
    }

    fn ready_queued_turns(&self, kind: RuntimeTaskKind) -> impl Iterator<Item = &SpawnTurnRequest> {
        let now = now_ms();
        let control = OnceCell::new();
        // Only runnable sessions can reserve a slot ahead of independent work.
        let queue = &self.queued_turns;
        queue.task_heads_by_kind[kind as usize]
            .iter()
            .filter_map(move |seq| {
                let head = queue.turns.get(seq)?;
                if self.session_reserved(head) {
                    return None;
                }
                queue.tasks.get(&head.local_task_id)?.by_kind[kind as usize]
                    .iter()
                    .filter_map(|seq| queue.turns.get(seq))
                    .find(|turn| {
                        !self.session_reserved(turn)
                            && !self.automatic_waits(turn)
                            && self.ready(turn, now, &control)
                    })
            })
    }

    pub(super) fn has_ready_queued_kind(&self, kind: RuntimeTaskKind) -> bool {
        self.ready_queued_turns(kind).next().is_some()
    }

    pub(super) fn refresh_automatic_waits(
        &mut self,
        store: &RuntimeWorkStore,
        incoming: Option<&str>,
    ) {
        if self.queued_turns.automatic_seqs.is_empty() && incoming.is_none() {
            self.waiting_automatic_task_ids.clear();
            return;
        }
        store.refresh_index_from_disk_if_changed();
        self.waiting_automatic_task_ids = self
            .queued_turns
            .automatic_seqs
            .iter()
            .filter_map(|seq| self.queued_turns.turns.get(seq))
            .map(|turn| turn.local_task_id.as_str())
            .chain(incoming)
            .filter(|id| {
                store.read_loaded_task(id, |link| {
                    link.interaction_status
                        .as_deref()
                        .is_some_and(|status| !status.is_empty())
                }) == Some(true)
            })
            .map(str::to_owned)
            .collect();
    }

    fn automatic_waits(&self, turn: &SpawnTurnRequest) -> bool {
        turn.is_automatic_input()
            && self
                .waiting_automatic_task_ids
                .contains(&turn.local_task_id)
    }

    #[cfg(test)]
    pub(super) fn enqueue(&mut self, turn: SpawnTurnRequest) -> Option<SpawnTurnRequest> {
        let predecessor = self.has_ready_queued_kind(turn.task_kind());
        self.enqueue_with_predecessor(turn, predecessor)
    }

    pub(super) fn enqueue_with_predecessor(
        &mut self,
        turn: SpawnTurnRequest,
        ready_predecessor: bool,
    ) -> Option<SpawnTurnRequest> {
        if !self.has_capacity(&turn) || self.automatic_waits(&turn) || ready_predecessor {
            self.enqueue_queued(turn);
            return None;
        }
        Some(self.enqueue_forced(turn))
    }

    pub(super) fn enqueue_forced(&mut self, mut turn: SpawnTurnRequest) -> SpawnTurnRequest {
        let reservation = RuntimeReservation::from(turn.task_kind());
        turn.request.extra.insert(
            RESERVATION_OWNER.into(),
            json!(reservation.owner.0.to_string()),
        );
        if let Some(session) = self.local_session(&turn).cloned() {
            self.occupied_sessions.insert(session.clone());
            self.occupied_session_owners
                .insert(session.clone(), turn.local_task_id.clone());
            self.bound_sessions
                .insert(turn.local_task_id.clone(), session);
        }
        self.active_task_ids
            .insert(turn.local_task_id.clone(), reservation);
        turn
    }

    pub(super) fn enqueue_queued(&mut self, mut turn: SpawnTurnRequest) {
        turn.clear_reservation_owner();
        self.queued_turns.push_back(turn);
    }

    pub(super) fn enqueue_queued_first(&mut self, mut turn: SpawnTurnRequest) {
        turn.clear_reservation_owner();
        self.queued_turns.push_front(turn);
    }

    pub(super) fn has_queued_task(&self, task: &str) -> bool {
        self.queued_turns.local_position(task).is_some()
    }

    pub(super) fn has_queued_platform_task(&self, task: &str) -> bool {
        self.queued_turns
            .tasks
            .get(task)
            .is_some_and(|entry| entry.seqs.len() > entry.local_seqs.len())
    }

    pub(super) fn remove_queued_at(&mut self, position: usize) -> Option<SpawnTurnRequest> {
        self.queued_turns.remove(position)
    }

    pub(super) fn retain_queued_for_task(
        &mut self,
        local_task_id: &str,
        keep: impl FnMut(&SpawnTurnRequest) -> bool,
    ) {
        self.queued_turns.retain_for_task(local_task_id, keep);
    }

    pub(super) fn queued_position(&self, local_task_id: &str) -> Option<usize> {
        self.queued_turns.local_position(local_task_id)
    }

    pub(super) fn reordered_queue(
        &self,
        local_task_id: &str,
        target_position: usize,
    ) -> Result<VecDeque<SpawnTurnRequest>, &'static str> {
        let current_position = self
            .queued_position(local_task_id)
            .ok_or("runtime task is not queued")?;
        let mut reordered = self.queued_turns.snapshot();
        let turn = reordered
            .remove(current_position)
            .ok_or("queued runtime task disappeared")?;
        reordered.insert(target_position.saturating_sub(1).min(reordered.len()), turn);
        Ok(reordered)
    }

    #[cfg(test)]
    pub(super) fn finish(&mut self, local_task_id: &str) -> Vec<SpawnTurnRequest> {
        self.release_session(local_task_id);
        self.take_available()
    }

    pub(super) fn force_start_with_seq(
        &mut self,
        local_task_id: &str,
    ) -> Option<(i64, SpawnTurnRequest)> {
        let seq = *self
            .queued_turns
            .tasks
            .get(local_task_id)?
            .local_seqs
            .first()?;
        let turn = self.queued_turns.turns.get(&seq)?;
        if self.session_reserved(turn)
            || self.automatic_waits(turn)
            || self.waiting_for_control_account(turn)
        {
            return None;
        }
        let turn = self.queued_turns.remove_by_seq(seq)?;
        Some((seq, self.enqueue_forced(turn)))
    }

    #[cfg(test)]
    pub(super) fn force_start(&mut self, local_task_id: &str) -> Option<SpawnTurnRequest> {
        self.force_start_with_seq(local_task_id)
            .map(|(_, turn)| turn)
    }

    pub(super) fn first_local_seq(&self, local_task_id: &str) -> Option<i64> {
        self.queued_turns
            .tasks
            .get(local_task_id)?
            .local_seqs
            .first()
            .copied()
    }

    #[cfg(test)]
    pub(super) fn update_limits(&mut self, settings: RuntimeSettings) -> Vec<SpawnTurnRequest> {
        self.settings = settings;
        self.take_available()
    }

    fn active_counts_by_kind(&self) -> [usize; 3] {
        let mut active_by_kind = [0usize; 3];
        for reservation in self.active_task_ids.values() {
            active_by_kind[reservation.kind as usize] += 1;
        }
        active_by_kind
    }

    fn limits_by_kind(&self) -> [usize; 3] {
        [
            self.settings.limit(RuntimeTaskKind::Personal),
            self.settings.limit(RuntimeTaskKind::StandIn),
            self.settings.limit(RuntimeTaskKind::Agent),
        ]
    }

    pub(super) fn has_schedulable_kind(&self) -> bool {
        let active = self.active_counts_by_kind();
        let limits = self.limits_by_kind();
        (0..3)
            .any(|kind| active[kind] < limits[kind] && !self.queued_turns.by_kind[kind].is_empty())
    }

    pub(super) fn peek_available_seqs(&self) -> Vec<i64> {
        self.peek_available_seqs_where(|_, _| true)
    }

    pub(super) fn peek_available_seqs_where(
        &self,
        mut eligible: impl FnMut(i64, &SpawnTurnRequest) -> bool,
    ) -> Vec<i64> {
        use std::cmp::Reverse;
        use std::collections::BinaryHeap;
        use std::ops::Bound::{Excluded, Unbounded};

        let mut active_by_kind = self.active_counts_by_kind();
        let limits = self.limits_by_kind();
        let mut iterators: [Option<std::collections::btree_set::Iter<'_, i64>>; 3] =
            std::array::from_fn(|kind| {
                (active_by_kind[kind] < limits[kind]
                    && !self.queued_turns.task_heads_by_kind[kind].is_empty())
                .then(|| self.queued_turns.task_heads_by_kind[kind].iter())
            });
        // Heap entries: Reverse((seq, kind, from_kind_head_iter))
        let mut heap: BinaryHeap<Reverse<(i64, usize, bool)>> = BinaryHeap::new();
        for (kind, iter) in iterators.iter_mut().enumerate() {
            if let Some(next_seq) = iter.as_mut().and_then(Iterator::next).copied() {
                heap.push(Reverse((next_seq, kind, true)));
            } else {
                *iter = None;
            }
        }
        if heap.is_empty() {
            return Vec::new();
        }
        let now = now_ms();
        let control = OnceCell::new();
        let mut pending_tasks = HashSet::new();
        let mut pending_sessions = HashSet::new();
        let mut admitted_seqs = Vec::new();
        while let Some(Reverse((seq, kind, from_head_iter))) = heap.pop() {
            if from_head_iter && active_by_kind[kind] < limits[kind] {
                if let Some(next_seq) = iterators[kind].as_mut().and_then(Iterator::next).copied() {
                    heap.push(Reverse((next_seq, kind, true)));
                } else {
                    iterators[kind] = None;
                }
            }
            if active_by_kind[kind] >= limits[kind] {
                iterators[kind] = None;
                continue;
            }
            let Some(turn) = self.queued_turns.turns.get(&seq) else {
                continue;
            };
            let bound_session = self.local_session(turn);
            let session = bound_session.unwrap_or(&turn.local_task_id);
            let session_blocked = self.active_task_ids.contains_key(&turn.local_task_id)
                || self.active_task_ids.contains_key(session)
                || self.occupied_sessions.contains(session)
                || pending_tasks.contains(&turn.local_task_id)
                || pending_tasks.contains(session)
                || pending_sessions.contains(session);
            if session_blocked {
                // Skip all remaining follow-ups for this active/pending session in O(1):
                // task_heads_by_kind surfaces only one head seq per (task, kind).
                continue;
            }
            if !self.ready(turn, now, &control) || self.automatic_waits(turn) {
                // An idle task whose earliest turn is waiting (e.g. quota, automatic input, or
                // unbound restored platform delivery) may still have a ready turn behind it.
                if let Some(next_task_seq) = self
                    .queued_turns
                    .tasks
                    .get(&turn.local_task_id)
                    .and_then(|task| {
                        task.by_kind[kind]
                            .range((Excluded(seq), Unbounded))
                            .next()
                            .copied()
                    })
                {
                    heap.push(Reverse((next_task_seq, kind, false)));
                }
                continue;
            }
            // A quarantined command keeps its place at the head of this task.
            // Other tasks may use the slot, even with a concurrency limit of one.
            if !eligible(seq, turn) {
                continue;
            }
            active_by_kind[kind] += 1;
            pending_tasks.insert(turn.local_task_id.clone());
            if let Some(bound) = bound_session {
                pending_sessions.insert(bound.clone());
            }
            admitted_seqs.push(seq);
            if active_by_kind[kind] >= limits[kind] {
                iterators[kind] = None;
            }
        }
        admitted_seqs
    }

    pub(super) fn admit_seqs_with_seq(&mut self, seqs: Vec<i64>) -> Vec<(i64, SpawnTurnRequest)> {
        let mut turns = Vec::with_capacity(seqs.len());
        for seq in seqs {
            if let Some(turn) = self.queued_turns.remove_by_seq(seq) {
                turns.push((seq, self.enqueue_forced(turn)));
            }
        }
        turns
    }

    #[cfg(test)]
    pub(super) fn admit_seqs(&mut self, seqs: Vec<i64>) -> Vec<SpawnTurnRequest> {
        self.admit_seqs_with_seq(seqs)
            .into_iter()
            .map(|(_, turn)| turn)
            .collect()
    }

    #[cfg(test)]
    pub(super) fn take_available(&mut self) -> Vec<SpawnTurnRequest> {
        let seqs = self.peek_available_seqs();
        if seqs.is_empty() {
            return Vec::new();
        }
        self.admit_seqs(seqs)
    }

    pub(super) fn capacity_by_kind(&self) -> Value {
        let mut active = [Vec::new(), Vec::new(), Vec::new()];
        for (task_id, reservation) in &self.active_task_ids {
            active[reservation.kind as usize].push(task_id);
        }
        let capacity = |kind: RuntimeTaskKind| {
            let ids = &active[kind as usize];
            json!({"limit":self.settings.limit(kind),"active":ids.len(),"active_task_ids":ids,"queued":self.queued_turns.by_kind[kind as usize].len()})
        };
        json!({"personal":capacity(RuntimeTaskKind::Personal),"standIn":capacity(RuntimeTaskKind::StandIn),"agent":capacity(RuntimeTaskKind::Agent)})
    }
}

#[cfg(test)]
#[path = "concurrency_tests.rs"]
mod tests;
