// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::CONNECTION_EVENT_SUBSCRIPTIONS;

fn subscription_slots(
    task: &RuntimeTaskLink,
    items: &[Value],
) -> io::Result<Arc<HashMap<String, usize>>> {
    if let Some(slots) = &task.task_list_connection_events.slots {
        return Ok(Arc::clone(slots));
    }
    let mut slots = HashMap::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        if let Some(key) = item["subscription_key"].as_str() {
            if slots.insert(key.to_owned(), index).is_some() {
                return Err(io::Error::other(
                    "Duplicate subscription key in task projection",
                ));
            }
        }
    }
    Ok(Arc::new(slots))
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn checkpoint_ci_waits(&self, deadline: Instant) -> io::Result<()> {
        if let Some(sqlite) = &self.sqlite {
            sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?
                .database
                .checkpoint_ci_waits(deadline)?;
        }
        Ok(())
    }

    /// Only remove a wait when a sibling is both journaled and visible to the
    /// completing turn. Otherwise the caller must reconcile the full projection.
    pub(in crate::runtime_work) fn remove_ci_wait(
        &self,
        task_id: &str,
        binding: &str,
        id: &str,
        key: &str,
        sibling: &str,
    ) -> io::Result<bool> {
        let Some(sqlite) = &self.sqlite else {
            return Ok(false);
        };
        self.refresh_index_from_disk_if_changed();
        let mut index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime work index is poisoned"))?;
        let Some(task) = index.tasks.get(task_id) else {
            return Ok(false);
        };
        let waits = &task.runtime_handle["delegatedCiWait"][binding];
        if id == sibling || waits[id] != true || waits[sibling] != true {
            return Ok(false);
        }
        let Some(items) = task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS].as_array() else {
            return Ok(false);
        };
        let slots = subscription_slots(task, items)?;
        let Some(&slot) = slots.get(key) else {
            return Ok(false);
        };
        let item = &items[slot];
        if item["subscription_key"] != key
            || item["wait_for_event"] != true
            || !matches!(
                item["status"].as_str(),
                Some("preparing" | "armed" | "pending")
            )
        {
            return Ok(false);
        }
        let revision = next_snapshot_revision(task.snapshot_revision.as_deref());
        let mut state = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
        let MigratedDatabase {
            database,
            generation,
        } = &mut *state;
        if !database.remove_ci_wait(generation, task_id, binding, id, key, &revision)? {
            return Ok(false);
        }
        // The index lock spans the generation check and commit. No cached
        // response or task state can observe an uncommitted removal.
        let task = index.tasks.get_mut(task_id).expect("locked task");
        task.runtime_handle["delegatedCiWait"][binding]
            .as_object_mut()
            .expect("checked waits")
            .remove(id);
        task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS][slot] = Value::Null;
        task.task_list_connection_events.slots = Some(slots);
        task.snapshot_revision = Some(revision);
        if let Some(state) = task.execution_state.as_mut() {
            state.revision = super::super::events::next_runtime_event_sequence().to_string();
        }
        Ok(true)
    }
}
