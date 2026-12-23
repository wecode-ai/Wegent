//! Bounded pending-result reads shared by JSON and SQLite indexes.
use super::super::stand_in_result::PendingAt;
use super::{RuntimeTaskLink, RuntimeWorkIndex, RuntimeWorkStore};
use std::ops::Bound::{Excluded, Unbounded};

pub(super) type ResultKey = (PendingAt, String);

impl RuntimeWorkIndex {
    pub(super) fn update_stand_in_result(
        &mut self,
        id: &str,
        previous: Option<PendingAt>,
        current: Option<PendingAt>,
    ) {
        if previous == current {
            return;
        }
        if let Some(previous) = previous {
            self.stand_in_results.remove(&(previous, id.to_owned()));
        }
        if let Some(current) = current {
            self.stand_in_results.insert((current, id.to_owned()));
        }
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn pending_stand_in_results(&self) -> Vec<RuntimeTaskLink> {
        self.pending_stand_in_results_at(super::super::util::now_ms())
    }

    pub(in crate::runtime_work) fn pending_stand_in_results_at(
        &self,
        now: i64,
    ) -> Vec<RuntimeTaskLink> {
        const LIMIT: usize = 32;
        let due = |key: &&ResultKey| key.0 <= PendingAt::FollowUp(now);
        self.refresh_index_from_disk_if_changed();
        let (Ok(mut cursor), Ok(index)) = (self.stand_in_result_cursor.lock(), self.index.lock())
        else {
            return Vec::new();
        };
        let mut pending = match cursor.as_ref() {
            Some(after) => index
                .stand_in_results
                .range::<ResultKey, _>((Excluded(after), Unbounded)),
            None => index.stand_in_results.range::<ResultKey, _>(..),
        }
        .take_while(due)
        .take(LIMIT)
        .peekable();
        if pending.peek().is_none() && cursor.is_some() {
            pending = index
                .stand_in_results
                .range::<ResultKey, _>(..)
                .take_while(due)
                .take(LIMIT)
                .peekable();
        }
        let mut last = None;
        let results = pending
            .filter_map(|key| {
                last = Some(key.clone());
                index
                    .tasks
                    .get(&key.1)
                    .map(super::super::stand_in_result::delivery_snapshot)
            })
            .collect();
        *cursor = last;
        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::stand_in_result::{completion_generation, stand_in_result_command};
    use serde_json::{json, Value};

    fn record_completion(task: &mut RuntimeTaskLink, when: i64) {
        task.updated_at = when;
        task.completed_at = Some(when);
        task.status = "done".into();
        task.runtime_handle["standInResult"] = json!({
            "status": "done",
            "completedAt": when,
            "generation": completion_generation(&task.runtime_handle)
        });
    }

    fn completed(id: &str, when: i64) -> RuntimeTaskLink {
        let mut task = RuntimeTaskLink::new_pending(id.into(), ".".into(), id.into());
        task.runtime_handle["origin"] =
            json!({"type":"stand_in_task","userId":7,"sourceTaskId":"parent"});
        task.runtime_handle["executionRequest"] = json!({"user_id":7});
        record_completion(&mut task, when);
        task
    }

    #[test]
    fn pending_stand_in_results_rebuild_and_follow_terminal_receipts_in_both_stores() {
        for sqlite in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let index_path = directory.path().join("runtime.json");
            let db = directory.path().join("runtime.sqlite");
            let open = || RuntimeWorkStore::open_device(index_path.clone(), &db, sqlite);
            let store = open();
            for index in 0..34 {
                store.upsert_task(completed(&format!("child-{index:02}"), index));
            }
            let mut archived = completed("archived", 100);
            archived.status = "archived".into();
            let mut awaiting = completed("awaiting", 101);
            awaiting.interaction_status = Some("awaiting_user_reply".into());
            let mut unrelated = completed("unrelated", 102);
            unrelated.runtime_handle["origin"] = Value::Null;
            for excluded in [archived, awaiting, unrelated] {
                store.upsert_task(excluded);
            }
            drop(store);

            let store = open();
            let ids = || {
                store
                    .pending_stand_in_results()
                    .into_iter()
                    .map(|link| link.local_task_id)
                    .collect::<Vec<_>>()
            };
            let first = ids();
            assert_eq!(first.len(), 32, "sqlite={sqlite}");
            assert_eq!(first[0], "child-33");
            assert_eq!(ids(), ["child-01", "child-00"]);

            store
                .try_update_task("child-33", |task| {
                    task.runtime_handle["standInResultReceipt"] =
                        json!(stand_in_result_command(task, 33, "done"));
                })
                .unwrap();
            assert!(!ids().iter().any(|id| id == "child-33"));

            store
                .try_update_task("child-33", |task| {
                    task.runtime_handle["executionRequest"]["runtime_command_id"] = json!("retry");
                    record_completion(task, 200);
                })
                .unwrap();
            assert_eq!(
                open().pending_stand_in_results()[0].local_task_id,
                "child-33"
            );
        }
    }
}
