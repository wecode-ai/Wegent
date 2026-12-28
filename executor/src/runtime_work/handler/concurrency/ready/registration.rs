// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::turns::{restored_credential_expiry, SAVED_TASK_GRANT_ACCOUNT};

#[derive(Clone, Copy)]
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

    fn bucket(self) -> (u32, i64) {
        let shift = i64::BITS - (self.start ^ self.end).leading_zeros();
        (shift, self.start >> shift)
    }
}

#[derive(Clone, Default)]
struct Bucket {
    starts: OrderQueue<()>,
    ends: OrderQueue<()>,
}

#[derive(Clone, Default)]
pub(super) struct RegistrationIndex {
    buckets: [HashMap<(u32, i64), Bucket>; 3],
    automatic: HashMap<String, HashMap<i64, (usize, Window)>>,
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
        if lane.automatic {
            let id = &turn.local_task_id;
            let entries = self.automatic.entry(id.clone()).or_default();
            if insert {
                entries.insert(seq, (lane.kind, window));
            } else {
                entries.remove(&seq);
                if entries.is_empty() {
                    self.automatic.remove(id);
                }
            }
            if waiting.contains(id) {
                return;
            }
        }
        Self::update(&mut self.buckets[lane.kind], seq, window, insert);
    }

    pub(super) fn set_waiting(&mut self, id: &str, waiting: bool) {
        if let Some(items) = self.automatic.get(id) {
            for (&seq, &(kind, window)) in items {
                Self::update(&mut self.buckets[kind], seq, window, !waiting);
            }
        }
    }

    fn update(buckets: &mut HashMap<(u32, i64), Bucket>, seq: i64, window: Window, insert: bool) {
        let key = window.bucket();
        let bucket = buckets.entry(key).or_default();
        if insert {
            bucket.starts.schedule(seq, window.start);
            bucket.ends.schedule(seq, !window.end);
        } else {
            bucket.starts.remove_by_seq(seq);
            bucket.ends.remove_by_seq(seq);
            if bucket.starts.len() == 0 {
                buckets.remove(&key);
            }
        }
    }

    // Each validity interval straddles the midpoint of its smallest binary time
    // bucket. Left of the midpoint only the quota start matters, right of it only
    // expiry matters. Probe one bucket per bit, even for simultaneous expiries.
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
                let Some(bucket) = buckets.get(&(shift, now >> shift)) else {
                    continue;
                };
                let (deadlines, threshold) = if shift == 0 || now & (1 << (shift - 1)) == 0 {
                    (&bucket.starts, now)
                } else {
                    (&bucket.ends, !now)
                };
                if let Some(seq) = deadlines.due_after(None, threshold) {
                    streams.push((
                        kind,
                        Stream::Due {
                            deadlines,
                            next: Some(seq),
                            now: threshold,
                        },
                    ));
                }
            }
        }
    }
}
