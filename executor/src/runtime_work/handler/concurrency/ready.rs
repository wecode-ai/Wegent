// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::collections::BTreeSet;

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
    heads: [HashMap<u8, BTreeSet<i64>>; 3],
    deadlines: BTreeSet<(i64, i64)>,
    bound: HashSet<platform_turns::Key>,
    waiting: HashSet<String>,
    automatic: HashMap<String, usize>,
    dirty: HashSet<String>,
    cursor: Option<Arc<()>>,
}

impl ReadyIndex {
    fn change(&mut self, seq: i64, turn: &SpawnTurnRequest, insert: bool) {
        let lane = lane(turn);
        let id = &turn.local_task_id;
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

    pub(super) fn update(&mut self, seq: i64, turn: &SpawnTurnRequest, insert: bool) {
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
        } else if let Some(at) = quota_recovery::next_check_at(turn) {
            if insert {
                self.deadlines.insert((at, seq));
                return;
            }
            if self.deadlines.remove(&(at, seq)) {
                return;
            }
        }
        self.change(seq, turn, insert);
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
                    self.ready.change(*seq, &self.turns[seq], bound);
                }
            }
        }
    }

    pub(super) fn wake_due(&mut self, now: i64) {
        while let Some(&(at, seq)) = self.ready.deadlines.first() {
            if at > now {
                break;
            }
            self.ready.deadlines.pop_first();
            self.ready.change(seq, &self.turns[&seq], true);
        }
    }
}

impl RuntimeTurnScheduler {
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

    pub(super) fn automatic_waits(&self, turn: &SpawnTurnRequest) -> bool {
        turn.is_automatic_input()
            && self
                .queued_turns
                .ready
                .waiting
                .contains(&turn.local_task_id)
    }

    pub(super) fn ready_heads(&self, kinds: [bool; 3]) -> Heads<'_> {
        let control = OnceCell::new();
        let queue = &self.queued_turns;
        let mut streams = Vec::new();
        for (kind, enabled) in kinds.into_iter().enumerate() {
            if !enabled {
                continue;
            }
            for heads in queue.ready.heads[kind].values() {
                if let Some(seq) = heads.first() {
                    if !self.account_waits(&queue.turns[seq], &control) {
                        streams.push((kind, heads.iter().peekable()));
                    }
                }
            }
        }
        Heads { streams }
    }
}

pub(super) struct Heads<'a> {
    streams: Vec<(
        usize,
        std::iter::Peekable<std::collections::btree_set::Iter<'a, i64>>,
    )>,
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
        let (_, i) = streams
            .iter_mut()
            .enumerate()
            .filter_map(|(i, (_, iter))| iter.peek().map(|seq| (**seq, i)))
            .min()?;
        let (kind, iter) = &mut streams[i];
        Some((*iter.next()?, *kind))
    }
}
