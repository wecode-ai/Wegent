// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

// A snapshot is one atomic file, but unchanged task records need encoding only once.
// All mutable access to a link invalidates its persisted representation.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub(super) struct IndexedTasks {
    links: HashMap<String, RuntimeTaskLink>,
    #[serde(skip)]
    encoded: HashMap<String, Vec<u8>>,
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
        self.links.insert(id, task)
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        self.links.remove(id)
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut RuntimeTaskLink> {
        self.encoded.remove(id);
        let task = self.links.get_mut(id)?;
        task.task_list_connection_events = Default::default();
        Some(task)
    }

    pub(super) fn update<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut RuntimeTaskLink) -> T,
    ) -> Option<T> {
        self.get_mut(id).map(update)
    }

    pub(super) fn iter_mut(&mut self) -> impl Iterator<Item = (&String, &mut RuntimeTaskLink)> {
        self.encoded.clear();
        self.links.iter_mut().map(|(id, task)| {
            task.task_list_connection_events = Default::default();
            (id, task)
        })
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

impl IntoIterator for IndexedTasks {
    type Item = (String, RuntimeTaskLink);
    type IntoIter = std::collections::hash_map::IntoIter<String, RuntimeTaskLink>;

    fn into_iter(self) -> Self::IntoIter {
        self.links.into_iter()
    }
}
