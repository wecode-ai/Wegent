// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::turns::{restored_credential_expiry, SAVED_TASK_GRANT_ACCOUNT};

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub(super) struct Window {
    start: i64,
    end: i64,
}

impl Window {
    pub(super) fn new(turn: &SpawnTurnRequest, deadline: Option<i64>) -> Option<Self> {
        let request = &turn.request;
        if restored_remote(turn)
            || !request
                .extra
                .get(SAVED_TASK_GRANT_ACCOUNT)
                .is_some_and(|account| account["issueIdentity"].is_string())
        {
            return None;
        }
        let expiry = restored_credential_expiry(request)?;
        let start = deadline.unwrap_or(0).max(0);
        let end = expiry.saturating_mul(1000).saturating_sub(1);
        Some(Self { start, end })
    }

    // Cover the inclusive window with disjoint aligned blocks. Each level
    // contributes at most two boundary blocks. A point hits exactly one.
    fn visit(self, mut visit: impl FnMut((u32, i64))) {
        let (mut start, mut end) = (self.start, self.end);
        for shift in 0..i64::BITS {
            if start > end {
                break;
            }
            if start & 1 == 1 {
                visit((shift, start));
            }
            if end & 1 == 0 {
                visit((shift, end));
            }
            start = (start >> 1) + (start & 1);
            end = (end - 1) >> 1;
        }
    }
}

type Block = (u32, i64);
type Buckets = HashMap<Block, BTreeSet<i64>>;

#[derive(Clone, Default)]
struct TaskWindows {
    windows: HashMap<Window, BTreeSet<i64>>,
    entries: BTreeSet<(Block, i64)>,
    heads: HashMap<Block, i64>,
}

impl TaskWindows {
    fn change(&mut self, seq: i64, window: Window, insert: bool, visible: Option<&mut Buckets>) {
        // Only project a window's first turn into the time index, even if many
        // restored turns carry the same credentials and quota.
        let entries = self.windows.entry(window).or_default();
        let before = entries.first().copied();
        if insert {
            entries.insert(seq);
        } else {
            entries.remove(&seq);
        }
        let after = entries.first().copied();
        if entries.is_empty() {
            self.windows.remove(&window);
        }
        if before == after {
            return;
        }
        let mut visible = visible;
        window.visit(|key| {
            if let Some(old) = before {
                self.entries.remove(&(key, old));
            }
            if let Some(new) = after {
                self.entries.insert((key, new));
            }
            let head = self
                .entries
                .range((key, i64::MIN)..=(key, i64::MAX))
                .next()
                .map(|(_, seq)| *seq);
            let old = match head {
                Some(new) => self.heads.insert(key, new),
                None => self.heads.remove(&key),
            };
            if head != old {
                if let Some(buckets) = visible.as_deref_mut() {
                    change_head(buckets, key, old, head);
                }
            }
        });
    }
}

fn change_head(buckets: &mut Buckets, key: Block, before: Option<i64>, after: Option<i64>) {
    let heads = buckets.entry(key).or_default();
    if let Some(old) = before {
        heads.remove(&old);
    }
    if let Some(new) = after {
        heads.insert(new);
    }
    if heads.is_empty() {
        buckets.remove(&key);
    }
}

#[derive(Clone, Default)]
pub(super) struct RegistrationIndex {
    buckets: [Buckets; 3],
    automatic: [HashMap<String, TaskWindows>; 3],
    manual: [HashMap<String, TaskWindows>; 3],
}

impl RegistrationIndex {
    pub(super) fn change(
        &mut self,
        seq: i64,
        lane: Lane,
        turn: &SpawnTurnRequest,
        window: Window,
        insert: bool,
        waiting: &HashSet<String>,
    ) {
        if window.start > window.end {
            return;
        }
        let id = &turn.local_task_id;
        let tasks = if lane.automatic {
            &mut self.automatic[lane.kind]
        } else {
            &mut self.manual[lane.kind]
        };
        let task = tasks.entry(id.clone()).or_default();
        let visible = !(lane.automatic && waiting.contains(id));
        task.change(
            seq,
            window,
            insert,
            visible.then_some(&mut self.buckets[lane.kind]),
        );
        if task.windows.is_empty() {
            tasks.remove(id);
        }
    }

    pub(super) fn set_waiting(&mut self, id: &str, waiting: bool) {
        // Change visibility only for automatic heads. Never rebuild the
        // window index or visit manual inputs during an interaction.
        for (kind, tasks) in self.automatic.iter().enumerate() {
            if let Some(task) = tasks.get(id) {
                for (&key, &seq) in &task.heads {
                    change_head(
                        &mut self.buckets[kind],
                        key,
                        waiting.then_some(seq),
                        (!waiting).then_some(seq),
                    );
                }
            }
        }
    }

    // At most one head per task, input class and level, regardless of backlog.
    pub(super) fn append<'a>(
        &'a self,
        kinds: [bool; 3],
        now: i64,
        streams: &mut Vec<(usize, Stream<'a>)>,
    ) {
        for (kind, buckets) in self.buckets.iter().enumerate() {
            if !kinds[kind] || buckets.is_empty() {
                continue;
            }
            for shift in 0..i64::BITS {
                if let Some(heads) = buckets.get(&(shift, now >> shift)) {
                    streams.push((kind, Stream::Ready(heads.iter().peekable())));
                }
            }
        }
    }
}
