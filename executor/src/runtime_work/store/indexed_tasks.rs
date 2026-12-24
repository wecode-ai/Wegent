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
    #[serde(skip)]
    pub(super) attachments: HashMap<String, Arc<super::attachment_index::AttachmentIndex>>,
    #[serde(skip)]
    native_child_results: BTreeMap<String, BTreeSet<String>>,
}

impl std::ops::Deref for IndexedTasks {
    type Target = HashMap<String, RuntimeTaskLink>;

    fn deref(&self) -> &Self::Target {
        &self.links
    }
}

impl IndexedTasks {
    pub(super) fn task_attachment_index(
        &mut self,
        id: &str,
    ) -> Option<(&str, &super::attachment_index::AttachmentIndex, usize)> {
        let task = self.links.get(id)?;
        if task.status == "archived" {
            return None;
        }
        let index = self.attachments.entry(id.to_owned()).or_default();
        let remaining =
            super::attachment_index::AttachmentIndex::advance(index, &task.runtime_handle);
        Some((&task.workspace_path, &**index, remaining))
    }

    pub(super) fn insert(&mut self, id: String, task: RuntimeTaskLink) -> Option<RuntimeTaskLink> {
        self.update_native_child_results(&id, native_child_result_keys(&task));
        self.replace_preserving_child_results(id, task)
    }

    pub(super) fn replace_preserving_child_results(
        &mut self,
        id: String,
        mut task: RuntimeTaskLink,
    ) -> Option<RuntimeTaskLink> {
        task.task_list_connection_events = Default::default();
        self.encoded.remove(&id);
        self.attachments.remove(&id);
        self.links.insert(id, task)
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        self.attachments.remove(id);
        self.native_child_results.remove(id);
        self.links.remove(id)
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut RuntimeTaskLink> {
        self.attachments.remove(id);
        self.get_mut_preserving_attachments(id)
    }

    pub(super) fn update_completed_command(
        &mut self,
        commands: &mut BackgroundCommands,
        id: &str,
        command: &str,
        update: impl FnMut(&mut serde_json::Map<String, Value>),
    ) {
        // Commands only mutate completedTranscriptMessages, never either attachment source.
        if let Some(link) = self.get_mut_preserving_attachments(id) {
            commands.update(link, command, update);
        }
    }

    pub(super) fn get_mut_preserving_attachments(
        &mut self,
        id: &str,
    ) -> Option<&mut RuntimeTaskLink> {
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
        let task = self.get_mut(id)?;
        let result = update(task);
        let children = native_child_result_keys(task);
        self.update_native_child_results(id, children);
        Some(result)
    }

    pub(super) fn iter_mut(&mut self) -> impl Iterator<Item = (&String, &mut RuntimeTaskLink)> {
        self.encoded.clear();
        self.attachments.clear();
        self.links.iter_mut().map(|(id, task)| {
            task.task_list_connection_events = Default::default();
            (id, task)
        })
    }

    pub(super) fn merge(&mut self, tasks: HashMap<String, PersistedRuntimeTask>) {
        self.encoded.clear();
        self.attachments.clear();
        self.links.retain(|id, _| tasks.contains_key(id));
        for (id, persisted) in tasks {
            if let Some(link) = self.links.get_mut(&id) {
                link.task_list_connection_events = Default::default();
                persisted.apply_to(link);
            } else {
                self.links.insert(id, persisted.into_runtime());
            }
        }
        self.native_child_results.clear();
        for (id, task) in &self.links {
            let results = native_child_result_keys(task);
            if !results.is_empty() {
                self.native_child_results.insert(id.clone(), results);
            }
        }
    }

    fn update_native_child_results(&mut self, task: &str, results: BTreeSet<String>) {
        if results.is_empty() {
            self.native_child_results.remove(task);
        } else {
            self.native_child_results.insert(task.to_owned(), results);
        }
    }

    pub(super) fn update_native_child_result_key(&mut self, task: &str, child: &str) {
        let present = self.links[task].runtime_handle[super::super::handler::NATIVE_CHILD_RESULTS]
            .get(child)
            .is_some();
        if present {
            self.native_child_results
                .entry(task.to_owned())
                .or_default()
                .insert(child.to_owned());
        } else if let Some(children) = self.native_child_results.get_mut(task) {
            children.remove(child);
            if children.is_empty() {
                self.native_child_results.remove(task);
            }
        }
    }

    pub(super) fn deferred_native_child_results(
        &self,
        after: Option<(&str, &str)>,
        limit: usize,
    ) -> Vec<(String, String, Value)> {
        use std::ops::Bound::{Excluded, Included, Unbounded};
        let start = after.map_or(Unbounded, |(task, _)| Included(task));
        self.native_child_results
            .range::<str, _>((start, Unbounded))
            .flat_map(|(task, children)| {
                let start = after
                    .filter(|(after_task, _)| task.as_str() == *after_task)
                    .map_or(Unbounded, |(_, child)| Excluded(child));
                let records = &self.links[task].runtime_handle
                    [crate::runtime_work::handler::NATIVE_CHILD_RESULTS];
                children
                    .range::<str, _>((start, Unbounded))
                    .map(move |child| (task.clone(), child.clone(), records[child].clone()))
            })
            .take(limit)
            .collect()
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

fn native_child_result_keys(task: &RuntimeTaskLink) -> BTreeSet<String> {
    task.runtime_handle[crate::runtime_work::handler::NATIVE_CHILD_RESULTS]
        .as_object()
        .into_iter()
        .flat_map(|results| results.keys().cloned())
        .collect()
}
