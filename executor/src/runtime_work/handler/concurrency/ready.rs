// SPDX-License-Identifier: Apache-2.0

use super::super::order_queue::OrderQueue;
use super::*;
use std::collections::BTreeSet;
mod registration;
use registration::{RegistrationIndex, Window};
const EXPIRING: u8 = 1 << 5;

// Turns with identical account predicates always wake together. Keep one FIFO
// head per task and predicate, so a connection change only selects other lanes.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct Lane {
    kind: usize,
    automatic: bool,
    account: u8,
}

fn account_class(turn: &SpawnTurnRequest) -> u8 {
    use ControlConnectionReadiness::*;
    let request = &turn.request;
    let restored = u8::from(restored_remote(turn)) << 3;
    let scoped = account_scoped(turn);
    if !scoped && restored == 0 {
        return 0;
    }
    restored
        | u8::from(Disconnected.waits_for(request))
        | (u8::from(Authenticating.waits_for(request)) << 1)
        | (u8::from(AwaitingRegistration.waits_for(request)) << 2)
        | (u8::from(scoped) << 4)
}

fn lane(turn: &SpawnTurnRequest) -> Lane {
    Lane {
        kind: turn.task_kind() as usize,
        automatic: turn.is_automatic_input(),
        account: account_class(turn),
    }
}

#[derive(Clone, Default)]
pub(super) struct ReadyIndex {
    tasks: HashMap<String, HashMap<Lane, BTreeSet<i64>>>,
    restored_lanes: HashMap<i64, (Lane, Option<Window>)>,
    registration: RegistrationIndex,
    heads: [HashMap<u8, BTreeSet<i64>>; 3],
    deadlines: HashMap<Lane, OrderQueue<()>>,
    wake_times: BTreeSet<(i64, i64)>,
    owner_probes: usize,
    remote_probes: usize,
    batches: HashMap<String, HashMap<(Lane, i64), BTreeSet<i64>>>,
    bound: HashSet<platform_turns::Key>,
    waiting: HashSet<String>,
    automatic: HashMap<String, usize>,
    dirty: HashSet<String>,
    cursor: Option<Arc<()>>,
}

impl ReadyIndex {
    fn change(&mut self, seq: i64, turn: &SpawnTurnRequest, insert: bool, deadline: Option<i64>) {
        // Restored credentials can expire while queued. Unlink from the lane
        // selected at insertion, even if the registration predicate changed.
        let lane = if turn.request.extra.get(RESTORED_TURN_MARKER) != Some(&Value::Bool(true)) {
            lane(turn)
        } else if insert {
            let mut selected = lane(turn);
            let window = Window::new(turn, deadline);
            if let Some(window) = window {
                selected.account |= EXPIRING;
                self.registration
                    .change(seq, selected, turn, window, insert, &self.waiting);
            }
            self.restored_lanes.insert(seq, (selected, window));
            selected
        } else {
            let (selected, window) = self
                .restored_lanes
                .remove(&seq)
                .expect("restored turn indexed");
            if let Some(window) = window {
                self.registration
                    .change(seq, selected, turn, window, insert, &self.waiting);
            }
            selected
        };
        let id = &turn.local_task_id;
        if let Some(at) = deadline {
            self.change_deadline(id, seq, lane, at, insert);
            return;
        }
        let lanes = self.tasks.entry(id.clone()).or_default();
        let entries = lanes.entry(lane).or_default();
        let before = entries.first().copied();
        if insert {
            entries.insert(seq);
        } else {
            entries.remove(&seq);
        }
        let after = entries.first().copied();
        if before != after && !(lane.automatic && self.waiting.contains(id)) {
            let heads = self.heads[lane.kind].entry(lane.account).or_default();
            if let Some(old) = before {
                heads.remove(&old);
            }
            if let Some(new) = after {
                heads.insert(new);
            }
        }
        if entries.is_empty() {
            lanes.remove(&lane);
        }
        if lanes.is_empty() {
            self.tasks.remove(id);
        }
    }

    fn change_deadline(&mut self, id: &str, seq: i64, lane: Lane, at: i64, insert: bool) {
        // A task can hold many turns with the same quota reset. Only its
        // oldest sequence can compete for a slot in this batch.
        let batches = self.batches.entry(id.to_owned()).or_default();
        let entries = batches.entry((lane, at)).or_default();
        let before = entries.first().copied();
        if insert {
            entries.insert(seq);
        } else {
            entries.remove(&seq);
        }
        let after = entries.first().copied();
        if before != after && !(lane.automatic && self.waiting.contains(id)) {
            let deadlines = self.deadlines.entry(lane).or_default();
            if let Some(old) = before {
                deadlines.remove_by_seq(old);
            }
            if let Some(new) = after {
                deadlines.schedule(new, at);
            }
        }
        if entries.is_empty() {
            batches.remove(&(lane, at));
        }
        if batches.is_empty() {
            self.batches.remove(id);
        }
    }

    pub(super) fn update(&mut self, seq: i64, turn: &SpawnTurnRequest, insert: bool) {
        // The waker also observes unbound platform turns and blocked automatic inputs.
        let deadline = quota_recovery::next_check_at(turn);
        if let Some(at) = deadline {
            if insert {
                self.wake_times.insert((at, seq));
            } else {
                self.wake_times.remove(&(at, seq));
            }
        }
        if restored_remote(turn) {
            if insert {
                self.remote_probes += 1;
            } else {
                self.remote_probes -= 1;
            }
        }
        if super::super::turns::StandInPermissionSource::has_account_scope(&turn.request)
            && ControlConnectionReadiness::Authenticating.waits_for(&turn.request)
        {
            if insert {
                self.owner_probes += 1;
            } else {
                self.owner_probes -= 1;
            }
        }
        let id = &turn.local_task_id;
        if turn.is_automatic_input() {
            if insert {
                *self.automatic.entry(id.clone()).or_default() += 1;
                self.dirty.insert(id.clone());
            } else if let Some(count) = self.automatic.get_mut(id) {
                *count -= 1;
                if *count == 0 {
                    self.automatic.remove(id);
                    self.dirty.insert(id.clone());
                }
            }
        }
        if let Some(command) = &turn.platform_command {
            if !self.bound.contains(&(id.clone(), command.clone())) {
                return;
            }
        }
        self.change(
            seq,
            turn,
            insert,
            deadline.filter(|_| turn.platform_command.is_none()),
        );
    }

    fn set_waiting(&mut self, id: &str, waiting: bool) {
        if waiting == self.waiting.contains(id) {
            return;
        }
        if waiting {
            self.waiting.insert(id.to_owned());
        } else {
            self.waiting.remove(id);
        }
        self.registration.set_waiting(id, waiting);
        if let Some(items) = self.batches.get(id) {
            for (&(lane, at), entries) in items {
                if !lane.automatic {
                    continue;
                }
                let seq = *entries.first().expect("nonempty quota batch");
                let deadlines = self.deadlines.entry(lane).or_default();
                if waiting {
                    deadlines.remove_by_seq(seq);
                } else {
                    deadlines.schedule(seq, at);
                }
            }
        }
        if let Some(lanes) = self.tasks.get(id) {
            for (lane, entries) in lanes {
                if lane.automatic {
                    let heads = self.heads[lane.kind].entry(lane.account).or_default();
                    let seq = entries.first().unwrap();
                    if waiting {
                        heads.remove(seq);
                    } else {
                        heads.insert(*seq);
                    }
                }
            }
        }
    }
}

impl QueuedTurns {
    pub(in crate::runtime_work::handler) fn replace(&mut self, turns: VecDeque<SpawnTurnRequest>) {
        let mut queue = Self::default();
        queue.ready.bound = std::mem::take(&mut self.ready.bound);
        queue.ready.waiting = std::mem::take(&mut self.ready.waiting);
        for turn in turns {
            queue.push_back(turn);
        }
        *self = queue;
    }

    pub(super) fn bind(&mut self, key: &platform_turns::Key, bound: bool) {
        let changed = if bound {
            self.ready.bound.insert(key.clone())
        } else {
            self.ready.bound.remove(key)
        };
        if changed {
            if let Some(seqs) = self.platform_keys.get(key) {
                for seq in seqs {
                    self.ready.change(*seq, &self.turns[seq], bound, None);
                }
            }
        }
    }
}

impl RuntimeTurnScheduler {
    pub(in crate::runtime_work::handler) fn next_quota_wake(
        &self,
        last: i64,
    ) -> (Option<i64>, bool) {
        use std::ops::Bound::{Excluded, Unbounded};
        let index = &self.queued_turns.ready;
        let deadline = index
            .wake_times
            .range((Excluded((last, i64::MAX)), Unbounded))
            .next()
            .map(|&(at, _)| at);
        let verify = (index.owner_probes != 0
            || (self.backend_device_route.is_some() && index.remote_probes != 0))
            && self.owner_verification_readiness().is_some();
        (deadline, verify)
    }

    pub(in crate::runtime_work::handler) fn refresh_automatic_waits(
        &mut self,
        store: &RuntimeWorkStore,
        incoming: Option<&str>,
    ) {
        let index = &mut self.queued_turns.ready;
        if index.automatic.is_empty() && incoming.is_none() && index.dirty.is_empty() {
            index.dirty.clear();
            index.waiting.clear();
            return;
        }
        store.refresh_index_from_disk_if_changed();
        let changed =
            store.changed_automatic_tasks(&mut index.cursor, &index.automatic, &index.dirty);
        let mut dirty = std::mem::take(&mut index.dirty);
        match changed {
            Some(ids) => dirty.extend(
                ids.into_iter()
                    .filter(|id| index.automatic.contains_key(id)),
            ),
            None => dirty.extend(index.automatic.keys().cloned()),
        }
        if let Some(id) = incoming {
            index.dirty.insert(id.to_owned());
            dirty.insert(id.to_owned());
        }
        for id in dirty {
            if !index.automatic.contains_key(&id) && incoming != Some(id.as_str()) {
                index.waiting.remove(&id);
                continue;
            }
            let waiting = store.read_loaded_task(&id, |link| {
                link.interaction_status
                    .as_deref()
                    .is_some_and(|status| !status.is_empty())
            }) == Some(true);
            index.set_waiting(&id, waiting);
        }
    }

    pub(in crate::runtime_work::handler) fn automatic_waits(
        &self,
        turn: &SpawnTurnRequest,
    ) -> bool {
        turn.is_automatic_input()
            && self
                .queued_turns
                .ready
                .waiting
                .contains(&turn.local_task_id)
    }

    pub(super) fn ready_heads(&self, kinds: [bool; 3]) -> Heads<'_> {
        self.ready_heads_at(kinds, now_ms())
    }

    pub(super) fn ready_heads_at(&self, kinds: [bool; 3], now: i64) -> Heads<'_> {
        let control = OnceCell::new();
        let queue = &self.queued_turns;
        let mut streams = Vec::new();
        let visible = |seq: i64, account: u8| {
            let waits = self.account_waits(&queue.turns[&seq], &control);
            if account & EXPIRING != 0
                && matches!(
                    control.get(),
                    Some(ControlConnectionReadiness::AwaitingRegistration)
                )
            {
                self.waiting_for_device_registration
                    .store(true, Ordering::Relaxed);
                return false;
            }
            !waits
        };
        for (kind, enabled) in kinds.into_iter().enumerate() {
            if !enabled {
                continue;
            }
            for (&account, heads) in &queue.ready.heads[kind] {
                if let Some(seq) = heads.first() {
                    if visible(*seq, account) {
                        streams.push((kind, Stream::Ready(heads.iter().peekable())));
                    }
                }
            }
        }
        for (lane, deadlines) in &queue.ready.deadlines {
            if !kinds[lane.kind] {
                continue;
            }
            if let Some(seq) = deadlines.due_after(None, now) {
                if visible(seq, lane.account) {
                    streams.push((
                        lane.kind,
                        Stream::Due {
                            deadlines,
                            next: Some(seq),
                            now,
                        },
                    ));
                }
            }
        }
        if matches!(
            control.get(),
            Some(ControlConnectionReadiness::AwaitingRegistration)
        ) {
            queue.ready.registration.append(kinds, now, &mut streams);
        }
        Heads { streams }
    }
}

enum Stream<'a> {
    Ready(std::iter::Peekable<std::collections::btree_set::Iter<'a, i64>>),
    Due {
        deadlines: &'a OrderQueue<()>,
        next: Option<i64>,
        now: i64,
    },
}
impl Stream<'_> {
    fn peek(&mut self) -> Option<i64> {
        match self {
            Self::Ready(iter) => iter.peek().copied().copied(),
            Self::Due { next, .. } => *next,
        }
    }
    fn advance(&mut self) {
        match self {
            Self::Ready(iter) => {
                iter.next();
            }
            Self::Due {
                deadlines,
                next,
                now,
            } => *next = deadlines.due_after(*next, *now),
        }
    }
}

pub(super) struct Heads<'a> {
    streams: Vec<(usize, Stream<'a>)>,
}

impl Heads<'_> {
    pub(super) fn close(&mut self, kind: usize) {
        self.streams.retain(|(k, _)| *k != kind);
    }
}

impl Iterator for Heads<'_> {
    type Item = (i64, usize);
    fn next(&mut self) -> Option<Self::Item> {
        let streams = &mut self.streams;
        // The number of account classes is constant independent of queue length.
        let (seq, i) = streams
            .iter_mut()
            .enumerate()
            .filter_map(|(i, (_, iter))| iter.peek().map(|seq| (seq, i)))
            .min()?;
        let (kind, iter) = &mut streams[i];
        iter.advance();
        Some((seq, *kind))
    }
}
