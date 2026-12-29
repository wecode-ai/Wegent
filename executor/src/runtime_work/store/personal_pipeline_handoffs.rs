// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{Reverse, RuntimeTaskLink, RuntimeWorkIndex, RuntimeWorkStore};

pub(super) const KEY: &str = "personalPipeline";

pub(super) fn updated_at(task: &RuntimeTaskLink) -> Option<i64> {
    (matches!(
        task.runtime_handle[KEY]["phase"].as_str(),
        Some("ready" | "dispatching")
    ) && !matches!(task.status.as_str(), "archived" | "cancelled" | "failed"))
    .then_some(task.updated_at)
}

impl RuntimeWorkIndex {
    pub(super) fn update_personal_pipeline_handoff(
        &mut self,
        task: &str,
        previous: Option<i64>,
        current: Option<i64>,
    ) {
        if previous == current {
            return;
        }
        if let Some(previous) = previous {
            self.personal_pipeline_handoffs
                .remove(&(Reverse(previous), task.to_owned()));
        }
        if let Some(current) = current {
            self.personal_pipeline_handoffs
                .insert((Reverse(current), task.to_owned()));
        }
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn pending_personal_pipeline_task_ids(&self) -> Vec<String> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .personal_pipeline_handoffs
            .iter()
            .map(|(_, id)| id.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_stale_stage_cannot_append_a_shell_outcome() {
        for sqlite in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let database = directory.path().join("tasks.sqlite");
            let store = RuntimeWorkStore::open_device(
                directory.path().join("index.json"),
                &database,
                sqlite,
            );
            let mut task = RuntimeTaskLink::new_pending_with_runtime(
                "work".into(),
                ".".into(),
                "Review".into(),
                "acp",
            );
            task.runtime_handle[KEY] = json!({"phase":"active","stage":2,"root":"command"});
            store.upsert_task(task);
            assert!(store
                .record_shell_outcome_if(
                    "work",
                    "old-turn",
                    json!({"id":"old-reply","type":"assistant"}),
                    101,
                    None,
                    None,
                    |task| task.runtime_handle[KEY]["stage"] == 1,
                    |_| {},
                )
                .unwrap()
                .is_none());
            assert!(store
                .record_shell_outcome_if(
                    "work",
                    "current-turn",
                    json!({"id":"current-reply","type":"assistant"}),
                    102,
                    None,
                    None,
                    |task| task.runtime_handle[KEY]["stage"] == 2,
                    |_| {},
                )
                .unwrap()
                .is_some());
            assert_eq!(store.get_task("work").unwrap().updated_at, 102);
        }
    }

    #[test]
    fn handoffs_resume_in_recency_order_after_reopening_either_store() {
        for sqlite in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let index_path = directory.path().join("index.json");
            let database = directory.path().join("tasks.sqlite");
            let open = || RuntimeWorkStore::open_device(index_path.clone(), &database, sqlite);
            let store = open();
            for (id, phase, updated_at) in [
                ("first", "ready", 1),
                ("newest", "dispatching", 2),
                ("needs-confirmation", "confirmation", 3),
                ("settled", "finished", 4),
            ] {
                let mut task = RuntimeTaskLink::new_pending_with_runtime(
                    id.into(),
                    ".".into(),
                    id.into(),
                    "claude_code",
                );
                task.updated_at = updated_at;
                task.runtime_handle[KEY] = json!({"phase": phase, "stage": 0, "root": id});
                store.upsert_task(task);
            }
            assert_eq!(
                store.pending_personal_pipeline_task_ids(),
                ["newest", "first"]
            );
            let reopened = open();
            assert_eq!(
                reopened.pending_personal_pipeline_task_ids(),
                ["newest", "first"]
            );
            store
                .try_update_task("newest", |task| {
                    task.runtime_handle[KEY]["phase"] = json!("finished");
                })
                .unwrap()
                .unwrap();
            assert_eq!(reopened.pending_personal_pipeline_task_ids(), ["first"]);
            store.delete_task("first").unwrap();
            assert!(open().pending_personal_pipeline_task_ids().is_empty());
        }
    }
}
