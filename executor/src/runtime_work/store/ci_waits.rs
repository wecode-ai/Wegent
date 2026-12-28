// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::CONNECTION_EVENT_SUBSCRIPTIONS;

#[derive(serde::Deserialize)]
pub(super) struct Removal {
    pub(super) binding: String,
    pub(super) id: String,
    pub(super) key: String,
    pub(super) revision: String,
    pub(super) generation: u64,
}

pub(super) struct Removals {
    slots: Arc<HashMap<String, usize>>,
    changes: Vec<Removal>,
}

fn subscription_slots(
    task: &RuntimeTaskLink,
    items: &[Value],
) -> Option<Arc<HashMap<String, usize>>> {
    task.task_list_connection_events
        .slots
        .get_or_init(|| {
            let mut slots = HashMap::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                if let Some(key) = item["subscription_key"].as_str() {
                    if slots.insert(key.to_owned(), index).is_some() {
                        return None;
                    }
                }
            }
            Some(Arc::new(slots))
        })
        .clone()
}

impl RuntimeTaskLink {
    pub(in crate::runtime_work) fn projected_ci_subscription(&self, key: &str) -> Option<&Value> {
        let items = self.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS].as_array()?;
        let slots = subscription_slots(self, items)?;
        items
            .get(*slots.get(key)?)
            .filter(|item| item["subscription_key"] == key)
    }
}

pub(super) fn active_wait(item: &Value) -> bool {
    item["wait_for_event"] == true
        && matches!(
            item["status"].as_str(),
            Some("preparing" | "armed" | "pending")
        )
}

fn matches_slot(items: &[Value], slots: &HashMap<String, usize>, key: &str) -> bool {
    slots
        .get(key)
        .and_then(|&slot| items.get(slot))
        .is_some_and(|item| item["subscription_key"] == key && active_wait(item))
}

impl Removals {
    // Validate the whole batch before changing any live task. The index lock
    // protects the checked slots until the database snapshot has committed.
    pub(super) fn prepare(task: &RuntimeTaskLink, changes: Vec<Removal>) -> Option<Self> {
        let items = task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS].as_array()?;
        let slots = subscription_slots(task, items)?;
        let mut keys = HashSet::new();
        let mut by_binding = HashMap::<&str, HashSet<&str>>::new();
        for change in &changes {
            let waits = task.runtime_handle["delegatedCiWait"][&change.binding].as_object()?;
            let ids = by_binding.entry(&change.binding).or_default();
            if waits.get(&change.id) != Some(&Value::Bool(true))
                || !ids.insert(&change.id)
                || ids.len() >= waits.len()
                || !keys.insert(&change.key)
                || !matches_slot(items, &slots, &change.key)
            {
                return None;
            }
        }
        Some(Self { slots, changes })
    }

    pub(super) fn apply(self, task: &mut RuntimeTaskLink) {
        for change in self.changes {
            apply_removal(
                task,
                &change.binding,
                &change.id,
                &change.key,
                &self.slots,
                change.revision,
            );
        }
    }
}

fn apply_removal(
    task: &mut RuntimeTaskLink,
    binding: &str,
    id: &str,
    key: &str,
    slots: &Arc<HashMap<String, usize>>,
    revision: String,
) {
    task.runtime_handle["delegatedCiWait"][binding]
        .as_object_mut()
        .expect("checked waits")
        .remove(id);
    task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS][slots[key]] = Value::Null;
    task.task_list_connection_events.slots = Some(Arc::clone(slots)).into();
    task.snapshot_revision = Some(revision);
    if let Some(state) = task.execution_state.as_mut() {
        state.revision = super::super::events::next_runtime_event_sequence().to_string();
    }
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
        let slots = subscription_slots(task, items)
            .ok_or_else(|| io::Error::other("Duplicate subscription key in task projection"))?;
        if !matches_slot(items, &slots, key) {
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
        let task = index.tasks.ci_removal_mut(task_id).expect("locked task");
        apply_removal(task, binding, id, key, &slots, revision);
        Ok(true)
    }
}
