// SPDX-License-Identifier: Apache-2.0

use super::{RuntimeTaskLink, RuntimeWorkStore};
use crate::runtime_work::conversation_sessions::{is_identity_conversation, stored_sessions};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Excluded, Unbounded};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(in crate::runtime_work) struct RetentionCandidate {
    pub task_id: String,
    pub thread_id: String,
    pub closed_at: i64,
    pub retired: bool,
}

#[derive(Clone, Default)]
pub(super) struct SegmentRetentionIndex {
    // Only a conversation's first closed segment can become the next gap-free eviction.
    oldest: BTreeSet<(bool, i64, RetentionCandidate)>,
    by_task: BTreeMap<String, (RetentionCandidate, u64)>,
    total_bytes: u64,
    active_bytes: BTreeMap<String, (String, u64)>,
    active_total_bytes: u64,
    pending_measurements: BTreeMap<String, String>,
}

impl SegmentRetentionIndex {
    pub(super) fn remove(&mut self, task_id: &str) {
        if let Some((_, bytes)) = self.active_bytes.remove(task_id) {
            self.active_total_bytes -= bytes;
        }
        self.remove_closed(task_id);
        self.pending_measurements.remove(task_id);
    }

    fn remove_closed(&mut self, task_id: &str) {
        if let Some((first, bytes)) = self.by_task.remove(task_id) {
            self.oldest
                .remove(&(!first.retired, first.closed_at, first));
            self.total_bytes -= bytes;
        }
    }

    pub(super) fn replace(&mut self, link: &RuntimeTaskLink) {
        if !is_identity_conversation(link) {
            self.remove(&link.local_task_id);
            return;
        }
        self.remove_closed(&link.local_task_id);
        let current = link.thread_id.as_deref();
        if self
            .active_bytes
            .get(&link.local_task_id)
            .is_some_and(|(thread, _)| Some(thread.as_str()) != current)
        {
            if let Some((_, bytes)) = self.active_bytes.remove(&link.local_task_id) {
                self.active_total_bytes -= bytes;
            }
        }
        let observed = &link.runtime_handle[super::ROLLOUT_OBSERVATION];
        if let Some(thread) = current.filter(|thread| {
            observed["threadId"] == *thread && !self.active_bytes.contains_key(&link.local_task_id)
        }) {
            if let Some(bytes) = observed["bytes"].as_u64() {
                self.observe(&link.local_task_id, thread, bytes);
            }
        }
        if let Some(thread) = current {
            if !self.active_bytes.contains_key(&link.local_task_id) {
                self.pending_measurements
                    .insert(link.local_task_id.clone(), thread.into());
            }
        } else {
            self.pending_measurements.remove(&link.local_task_id);
        }
        let Ok(sessions) = stored_sessions(link) else {
            return;
        };
        let bytes = sessions
            .iter()
            .filter_map(|segment| segment.rollout_bytes)
            .sum();
        let Some(segment) = sessions.first() else {
            return;
        };
        let candidate = RetentionCandidate {
            task_id: link.local_task_id.clone(),
            thread_id: segment.thread_id.clone(),
            closed_at: segment.closed_at,
            retired: segment.retired_at.is_some(),
        };
        self.oldest
            .insert((!candidate.retired, candidate.closed_at, candidate.clone()));
        self.by_task
            .insert(link.local_task_id.clone(), (candidate, bytes));
        self.total_bytes += bytes;
    }
}

impl SegmentRetentionIndex {
    fn observe(&mut self, task: &str, thread: &str, bytes: u64) {
        if let Some((_, old_bytes)) = self
            .active_bytes
            .insert(task.into(), (thread.into(), bytes))
        {
            self.active_total_bytes -= old_bytes;
        }
        self.active_total_bytes += bytes;
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn observe_active_segment(
        &self,
        task: &str,
        thread: &str,
        bytes: u64,
    ) {
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        if index
            .tasks
            .get(task)
            .is_some_and(|link| link.thread_id.as_deref() == Some(thread))
        {
            index.segment_retention.observe(task, thread, bytes);
            index.segment_retention.pending_measurements.remove(task);
        }
    }

    pub(in crate::runtime_work) fn defer_segment_measurement(&self, task: &str, thread: &str) {
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        if index
            .tasks
            .get(task)
            .is_some_and(|link| link.thread_id.as_deref() == Some(thread))
        {
            index
                .segment_retention
                .pending_measurements
                .insert(task.into(), thread.into());
        }
    }

    pub(in crate::runtime_work) fn pending_segment_measurements(
        &self,
        after: Option<&str>,
        limit: usize,
    ) -> Vec<(String, String)> {
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        let bound = after
            .map(|after| Excluded(after.to_owned()))
            .unwrap_or(Unbounded);
        index
            .segment_retention
            .pending_measurements
            .range((bound, Unbounded))
            .take(limit)
            .map(|(task, thread)| (task.clone(), thread.clone()))
            .collect()
    }

    pub(in crate::runtime_work) fn active_segment_bytes(
        &self,
        task: &str,
        thread: &str,
    ) -> Option<u64> {
        self.index
            .lock()
            .ok()?
            .segment_retention
            .active_bytes
            .get(task)
            .filter(|(current, _)| current == thread)
            .map(|(_, bytes)| *bytes)
    }

    pub(in crate::runtime_work) fn segment_retention_candidates(
        &self,
        after: Option<&RetentionCandidate>,
        limit: usize,
    ) -> (u64, Vec<RetentionCandidate>) {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return (0, Vec::new());
        };
        let retention = &index.segment_retention;
        let bound = after
            .map(|candidate| Excluded((!candidate.retired, candidate.closed_at, candidate.clone())))
            .unwrap_or(Unbounded);
        (
            retention
                .total_bytes
                .saturating_add(retention.active_total_bytes),
            retention
                .oldest
                .range((bound, Unbounded))
                .take(limit)
                .map(|(_, _, candidate)| candidate.clone())
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::conversation_sessions::{
        acknowledge_retired_session, bind_thread, retire_closed_session, ROLLOUT_OBSERVATION,
    };
    use serde_json::json;

    #[test]
    fn releasing_a_conversation_head_reinserts_its_next_segment_by_global_age() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let conversation = |task: &str, thread: &str| RuntimeTaskLink {
            local_task_id: task.into(),
            thread_id: Some(thread.into()),
            runtime_handle: json!({"origin":{"type":"stand_in_identity"}}),
            ..Default::default()
        };
        let mut first = conversation("first", "a-1");
        let mut second = conversation("second", "b-1");
        for (task, thread, bytes, at) in [(&mut first, "a-2", 100, 1), (&mut second, "b-2", 200, 3)]
        {
            task.runtime_handle[ROLLOUT_OBSERVATION] =
                json!({"threadId":task.thread_id,"bytes":bytes});
            assert!(bind_thread(task, thread, at, None));
        }
        first.runtime_handle[ROLLOUT_OBSERVATION] = json!({"threadId":"a-2","bytes":300});
        assert!(bind_thread(&mut first, "a-3", 2, None));
        store.upsert_task(first);
        store.upsert_task(second);
        store.observe_active_segment("first", "a-3", 50);
        let (bytes, candidates) = store.segment_retention_candidates(None, 2);
        assert_eq!(bytes, 650);
        assert_eq!(candidates[0].thread_id, "a-1");
        assert_eq!(candidates[1].thread_id, "b-1");

        store
            .try_update_task("second", |task| {
                assert!(retire_closed_session(task, "b-1", 3, 4));
            })
            .unwrap();
        let (_, retry) = store.segment_retention_candidates(None, 2);
        assert_eq!(retry[0].thread_id, "b-1");
        assert!(retry[0].retired);
        assert_eq!(retry[1].thread_id, "a-1");

        store
            .try_update_task("first", |task| {
                assert!(retire_closed_session(task, "a-1", 1, 4));
            })
            .unwrap();
        assert_eq!(store.segment_retention_candidates(None, 0).0, 650);
        store
            .try_update_task("first", |task| acknowledge_retired_session(task, "a-1"))
            .unwrap();
        let (bytes, candidates) = store.segment_retention_candidates(None, 2);
        assert_eq!(bytes, 550);
        assert_eq!(candidates[0].thread_id, "b-1");
        assert_eq!(candidates[1].thread_id, "a-2");
    }
}
