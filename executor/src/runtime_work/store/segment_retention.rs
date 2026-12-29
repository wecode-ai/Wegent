// SPDX-License-Identifier: Apache-2.0

use super::{RuntimeTaskLink, RuntimeWorkStore};
use crate::runtime_work::conversation_sessions::{
    is_identity_conversation, stored_sessions, ConversationSession, SESSIONS_KEY,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Excluded, Unbounded};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(in crate::runtime_work) struct RetentionCandidate {
    pub task_id: String,
    pub thread_id: String,
    pub closed_at: i64,
    pub retired: bool,
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(in crate::runtime_work) struct ClosedRolloutMeasurement {
    pub task_id: String,
    pub closed_at: i64,
    pub thread_id: String,
    pub native_home: String,
}

pub(in crate::runtime_work) enum ClosedHistoryChange<'a> {
    Detect,
    Bind,
    Retire,
    Acknowledge,
    Measure(&'a ClosedRolloutMeasurement),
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
    closed_measurements: BTreeSet<ClosedRolloutMeasurement>,
}

impl SegmentRetentionIndex {
    // Hydration indexes a head only after decoding that conversation's closed history.
    pub(super) fn validate_head(&self, link: &RuntimeTaskLink) -> std::io::Result<bool> {
        if self.by_task.contains_key(&link.local_task_id) {
            return Ok(true);
        }
        if link
            .runtime_handle
            .get(SESSIONS_KEY)
            .is_none_or(|sessions| sessions.as_array().is_some_and(Vec::is_empty))
        {
            return Ok(false);
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Retained conversation history cannot be read",
        ))
    }

    pub(super) fn remove(&mut self, task_id: &str) {
        if let Some((_, bytes)) = self.active_bytes.remove(task_id) {
            self.active_total_bytes -= bytes;
        }
        self.remove_closed(task_id);
        self.pending_measurements.remove(task_id);
    }

    fn remove_closed(&mut self, task_id: &str) {
        if !self.remove_closed_summary(task_id) {
            return;
        }
        let first = ClosedRolloutMeasurement {
            task_id: task_id.into(),
            closed_at: i64::MIN,
            thread_id: String::new(),
            native_home: String::new(),
        };
        let measurements: Vec<_> = self
            .closed_measurements
            .range(first..)
            .take_while(|measurement| measurement.task_id == task_id)
            .cloned()
            .collect();
        for measurement in measurements {
            self.closed_measurements.remove(&measurement);
        }
    }

    fn remove_closed_summary(&mut self, task_id: &str) -> bool {
        let Some((first, bytes)) = self.by_task.remove(task_id) else {
            return false;
        };
        self.oldest
            .remove(&(!first.retired, first.closed_at, first));
        self.total_bytes -= bytes;
        true
    }

    pub(super) fn replace(&mut self, link: &RuntimeTaskLink, previous: Option<&RuntimeTaskLink>) {
        self.update(link, previous, ClosedHistoryChange::Detect);
    }

    pub(super) fn update(
        &mut self,
        link: &RuntimeTaskLink,
        previous: Option<&RuntimeTaskLink>,
        change: ClosedHistoryChange<'_>,
    ) {
        if !is_identity_conversation(link) {
            self.remove(&link.local_task_id);
            return;
        }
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
        if previous.is_some_and(|previous| {
            is_identity_conversation(previous)
                && self.apply_closed_change(previous, link, change).is_some()
        }) {
            return;
        }
        self.remove_closed(&link.local_task_id);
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
        self.insert_closed_summary(&link.local_task_id, segment, bytes);
        for session in sessions {
            if let Some(measurement) =
                ClosedRolloutMeasurement::from_session(&link.local_task_id, &session)
            {
                self.closed_measurements.insert(measurement);
            }
        }
    }

    fn insert_closed_summary(&mut self, task: &str, segment: &ConversationSession, bytes: u64) {
        let candidate = RetentionCandidate {
            task_id: task.into(),
            thread_id: segment.thread_id.clone(),
            closed_at: segment.closed_at,
            retired: segment.retired_at.is_some(),
        };
        self.oldest
            .insert((!candidate.retired, candidate.closed_at, candidate.clone()));
        self.by_task.insert(task.into(), (candidate, bytes));
        self.total_bytes += bytes;
    }

    // A checked store mutation changes at most one closed segment. Arbitrary
    // replacements still fall back to rebuilding from their durable metadata.
    fn apply_closed_change(
        &mut self,
        previous: &RuntimeTaskLink,
        link: &RuntimeTaskLink,
        change: ClosedHistoryChange<'_>,
    ) -> Option<()> {
        let task = &link.local_task_id;
        let old = previous.runtime_handle.get(SESSIONS_KEY);
        let next = link.runtime_handle.get(SESSIONS_KEY);
        if matches!(change, ClosedHistoryChange::Detect) {
            return (old == next).then_some(());
        }
        let old = history_values(old)?;
        let next = history_values(next)?;
        let (removed, added) = match change {
            ClosedHistoryChange::Bind if next.len() == old.len() + 1 => (None, next.last()),
            ClosedHistoryChange::Acknowledge if old.len() == next.len() + 1 => (old.first(), None),
            ClosedHistoryChange::Bind | ClosedHistoryChange::Acknowledge
                if old.len() == next.len() =>
            {
                return Some(());
            }
            ClosedHistoryChange::Retire if old.len() == next.len() => (old.first(), next.first()),
            ClosedHistoryChange::Measure(measurement) if old.len() == next.len() => {
                let position = measurement.position(previous)?;
                (old.get(position), next.get(position))
            }
            _ => return None,
        };
        if removed == added {
            return Some(());
        }
        let removed: Option<ConversationSession> =
            removed.map(Deserialize::deserialize).transpose().ok()?;
        let added: Option<ConversationSession> =
            added.map(Deserialize::deserialize).transpose().ok()?;
        let head: Option<ConversationSession> = next
            .first()
            .map(Deserialize::deserialize)
            .transpose()
            .ok()?;
        let old_total = if old.is_empty() {
            0
        } else {
            self.by_task.get(task)?.1
        };
        let bytes = old_total
            .checked_sub(
                removed
                    .as_ref()
                    .and_then(|segment| segment.rollout_bytes)
                    .unwrap_or_default(),
            )?
            .saturating_add(
                added
                    .as_ref()
                    .and_then(|segment| segment.rollout_bytes)
                    .unwrap_or_default(),
            );
        self.remove_closed_summary(task);
        if let Some(head) = head {
            self.insert_closed_summary(task, &head, bytes);
        }
        if let Some(old_measurement) = removed
            .as_ref()
            .and_then(|session| ClosedRolloutMeasurement::from_session(task, session))
        {
            self.closed_measurements.remove(&old_measurement);
        }
        if let Some(measurement) = added
            .as_ref()
            .and_then(|session| ClosedRolloutMeasurement::from_session(task, session))
        {
            self.closed_measurements.insert(measurement);
        }
        Some(())
    }
}

fn history_values(history: Option<&Value>) -> Option<&[Value]> {
    match history {
        Some(value) => value.as_array().map(Vec::as_slice),
        None => Some(&[]),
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
    pub(in crate::runtime_work) fn read_retention_head<T>(
        &self,
        task: &str,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> std::io::Result<Option<T>> {
        if self.persistence_unavailable {
            return Err(std::io::Error::other(
                "Runtime work persistence is unavailable",
            ));
        }
        let use_legacy_index = match self.refresh_database_index() {
            Some(true) => false,
            Some(false) => {
                return Err(std::io::Error::other(
                    "Runtime task database cannot be read",
                ));
            }
            None => {
                self.refresh_index_from_disk_if_changed();
                true
            }
        };
        let index = self
            .index
            .lock()
            .map_err(|_| std::io::Error::other("Runtime index lock is poisoned"))?;
        if use_legacy_index {
            let file = self
                .index_file
                .lock()
                .map_err(|_| std::io::Error::other("Runtime index file lock is poisoned"))?;
            if file.signature != super::index_file_signature(&self.index_path) {
                return Err(std::io::ErrorKind::WouldBlock.into());
            }
            if !file.readable && (file.signature.is_some() || index.tasks.contains_key(task)) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Runtime task index cannot be read",
                ));
            }
        }
        let Some(link) = index.tasks.get(task) else {
            return Ok(None);
        };
        Ok(index
            .segment_retention
            .validate_head(link)?
            .then(|| read(link)))
    }

    pub(in crate::runtime_work) fn pending_closed_rollout_measurements(
        &self,
        after: Option<&ClosedRolloutMeasurement>,
        limit: usize,
    ) -> Vec<ClosedRolloutMeasurement> {
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .segment_retention
            .closed_measurements
            .range((after.map_or(Unbounded, Excluded), Unbounded))
            .take(limit)
            .cloned()
            .collect()
    }

    pub(in crate::runtime_work) fn observe_closed_rollout(
        &self,
        measurement: &ClosedRolloutMeasurement,
        bytes: u64,
    ) -> std::io::Result<()> {
        self.try_update_task_segments(
            &measurement.task_id,
            ClosedHistoryChange::Measure(measurement),
            |link| {
                link.pending_archive_deletion_at.is_none() && measurement.position(link).is_some()
            },
            |link| {
                if let Some(position) = measurement.position(link) {
                    let session = &mut link.runtime_handle[SESSIONS_KEY][position];
                    session["rolloutBytes"] = json!(bytes);
                    if let Some(session) = session.as_object_mut() {
                        session.remove("rolloutMeasurementPending");
                    }
                }
            },
        )?;
        Ok(())
    }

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

impl ClosedRolloutMeasurement {
    fn from_session(task: &str, session: &ConversationSession) -> Option<Self> {
        if session.rollout_bytes.is_some() && session.rollout_measurement_pending != Some(true) {
            return None;
        }
        Some(Self {
            task_id: task.into(),
            closed_at: session.closed_at,
            thread_id: session.thread_id.clone(),
            native_home: session.native_home.clone()?,
        })
    }

    fn position(&self, link: &RuntimeTaskLink) -> Option<usize> {
        if !is_identity_conversation(link) || link.thread_id.as_deref() == Some(&self.thread_id) {
            return None;
        }
        let sessions = link.runtime_handle[SESSIONS_KEY].as_array()?;
        let position = sessions.partition_point(|session| {
            session["closedAt"]
                .as_i64()
                .is_some_and(|at| at < self.closed_at)
        });
        let matches = |session: &Value| {
            session["closedAt"].as_i64() == Some(self.closed_at)
                && session["threadId"] == self.thread_id
                && session["nativeHome"] == self.native_home
                && (session["rolloutMeasurementPending"] == true
                    || session["rolloutBytes"].is_null())
        };
        if sessions.get(position).is_some_and(matches) {
            return Some(position);
        }
        // Older writers did not enforce monotonically increasing close times.
        sessions.iter().position(matches)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::conversation_sessions::{
        acknowledge_retired_session, bind_thread, retire_closed_session, ROLLOUT_OBSERVATION,
        SEGMENT_NATIVE_HOME,
    };
    use serde_json::json;

    #[test]
    fn cleanup_rejects_a_stale_candidate_after_history_becomes_unreadable() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime.json");
        let store = RuntimeWorkStore::new(path.clone());
        let mut task = RuntimeTaskLink {
            local_task_id: "task".into(),
            thread_id: Some("first".into()),
            runtime_handle: json!({"origin":{"type":"stand_in_identity"}}),
            ..Default::default()
        };
        assert!(bind_thread(&mut task, "second", 10, None));
        assert!(bind_thread(&mut task, "third", 20, None));
        store.upsert_task(task.clone());
        assert_eq!(store.read_retention_head("task", |_| ()).unwrap(), Some(()));
        assert_eq!(store.read_retention_head("missing", |_| ()).unwrap(), None);

        task.runtime_handle[SESSIONS_KEY][1] = json!({"invalid": true});
        RuntimeWorkStore::new(path.clone()).upsert_task(task);

        assert_eq!(
            store
                .read_retention_head("task", |_| ())
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        let updated = store.try_update_task_segments(
            "task",
            ClosedHistoryChange::Retire,
            |_| true,
            |_| panic!("a malformed history must not be retired"),
        );
        assert_eq!(updated.unwrap_err().kind(), std::io::ErrorKind::InvalidData);

        std::fs::write(path, "not JSON").unwrap();
        let error = store.read_retention_head("task", |_| ()).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(error.to_string(), "Runtime task index cannot be read");
    }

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
            .try_update_task_with_transcript("second", |task| {
                assert!(retire_closed_session(task, "b-1", 3, 4));
            })
            .unwrap();
        let (_, retry) = store.segment_retention_candidates(None, 2);
        assert_eq!(retry[0].thread_id, "b-1");
        assert!(retry[0].retired);
        assert_eq!(retry[1].thread_id, "a-1");

        store
            .try_update_task_with_transcript("first", |task| {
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

    #[test]
    fn restores_final_measurements_for_multiple_closed_rollouts() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime.json");
        let store = RuntimeWorkStore::new(path.clone());
        let task = RuntimeTaskLink {
            local_task_id: "task".into(),
            thread_id: Some("first".into()),
            runtime_handle: json!({"origin":{"type":"stand_in_identity"}}),
            ..Default::default()
        };
        store.upsert_task(task);
        for (thread, closed_at, estimate) in [("second", 10, None), ("third", 20, Some(100))] {
            store
                .try_update_task_segments(
                    "task",
                    ClosedHistoryChange::Bind,
                    |_| true,
                    |task| {
                        task.runtime_handle[SEGMENT_NATIVE_HOME] = json!("/managed/codex-home");
                        assert!(bind_thread(task, thread, closed_at, estimate));
                    },
                )
                .unwrap();
        }
        assert_eq!(store.pending_closed_rollout_measurements(None, 4).len(), 2);
        assert_eq!(store.segment_retention_candidates(None, 0).0, 100);
        let store = RuntimeWorkStore::new(path);
        let pending = store.pending_closed_rollout_measurements(None, 4);
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].thread_id, "first");
        assert_eq!(pending[1].thread_id, "second");
        assert_eq!(pending[0].native_home, "/managed/codex-home");
        store.observe_active_segment("task", "third", 50);
        assert_eq!(store.segment_retention_candidates(None, 0).0, 150);
        store.observe_closed_rollout(&pending[1], 140).unwrap();
        assert_eq!(store.segment_retention_candidates(None, 0).0, 190);
        assert_eq!(
            store.pending_closed_rollout_measurements(None, 4),
            pending[..1]
        );
        store
            .try_update_task_segments(
                "task",
                ClosedHistoryChange::Retire,
                |_| true,
                |task| {
                    assert!(retire_closed_session(task, "first", 10, 30));
                },
            )
            .unwrap();
        store.observe_closed_rollout(&pending[0], 600).unwrap();
        assert_eq!(store.segment_retention_candidates(None, 0).0, 790);
        store
            .try_update_task_segments(
                "task",
                ClosedHistoryChange::Acknowledge,
                |_| true,
                |task| {
                    acknowledge_retired_session(task, "first");
                },
            )
            .unwrap();
        store.observe_closed_rollout(&pending[0], 600).unwrap();
        assert_eq!(store.segment_retention_candidates(None, 0).0, 190);
        assert!(store
            .pending_closed_rollout_measurements(None, 4)
            .is_empty());
    }
}
