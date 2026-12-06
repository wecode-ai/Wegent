// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::runtime_handle_messages::count_background_terminals;

// A snapshot is one atomic file, but unchanged task records need encoding only once.
// All mutable access to a link invalidates its persisted representation.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub(super) struct IndexedTasks {
    links: HashMap<String, RuntimeTaskLink>,
    #[serde(skip)]
    encoded: HashMap<String, Vec<u8>>,
    #[serde(skip)]
    background_terminal_count: usize,
}

impl std::ops::Deref for IndexedTasks {
    type Target = HashMap<String, RuntimeTaskLink>;

    fn deref(&self) -> &Self::Target {
        &self.links
    }
}

impl IndexedTasks {
    pub(super) fn insert(
        &mut self,
        id: String,
        mut task: RuntimeTaskLink,
    ) -> Option<RuntimeTaskLink> {
        task.task_list_connection_events = Default::default();
        self.encoded.remove(&id);
        let count = count_background_terminals(&task);
        let previous = self.links.insert(id, task);
        self.background_terminal_count += count;
        self.background_terminal_count -= previous.as_ref().map_or(0, count_background_terminals);
        previous
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        let removed = self.links.remove(id)?;
        self.background_terminal_count -= count_background_terminals(&removed);
        Some(removed)
    }

    pub(super) fn update<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.encoded.remove(id);
        let task = self.links.get_mut(id)?;
        let previous_count = count_background_terminals(task);
        task.task_list_connection_events = Default::default();
        let result = update(task);
        self.background_terminal_count =
            self.background_terminal_count - previous_count + count_background_terminals(task);
        Some(result)
    }

    pub(super) fn merge(&mut self, tasks: HashMap<String, PersistedRuntimeTask>) {
        self.encoded.clear();
        self.links.retain(|id, _| tasks.contains_key(id));
        for (id, persisted) in tasks {
            if let Some(link) = self.links.get_mut(&id) {
                link.task_list_connection_events = Default::default();
                persisted.apply_to(link);
            } else {
                self.links.insert(id, persisted.into_runtime());
            }
        }
        self.background_terminal_count = self.links.values().map(count_background_terminals).sum();
    }

    pub(super) fn background_terminal_count(&self) -> usize {
        self.background_terminal_count
    }

    pub(super) fn write_encoded(&mut self, output: &mut Vec<u8>) -> serde_json::Result<()> {
        output.push(b'{');
        for (position, (id, task)) in self.links.iter().enumerate() {
            if position != 0 {
                output.push(b',');
            }
            if let Some(entry) = self.encoded.get(id) {
                output.extend_from_slice(entry);
                continue;
            }
            let mut entry = serde_json::to_vec(id)?;
            entry.push(b':');
            serde_json::to_writer(&mut entry, &PersistedRuntimeTask::from_runtime(task))?;
            output.extend_from_slice(&entry);
            self.encoded.insert(id.clone(), entry);
        }
        output.push(b'}');
        Ok(())
    }
}
