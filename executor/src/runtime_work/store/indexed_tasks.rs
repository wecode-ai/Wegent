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
    interaction_cursor: Option<Arc<()>>,
    #[serde(skip)]
    changed_tasks: HashSet<String>,
    #[serde(skip)]
    watched_tasks: HashSet<String>,
    #[serde(skip)]
    encoded: HashMap<String, Vec<u8>>,
    #[serde(skip)]
    attachments: HashMap<String, super::attachment_index::AttachmentIndex>,
    #[cfg(test)]
    #[serde(skip)]
    pub(super) attachment_full_scans: u64,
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
    // A scheduler rollback or whole-index reload invalidates the consumer cursor.
    // Reconcile once in that case, then check only links touched since the last drain.
    pub(super) fn changed_automatic_tasks(
        &mut self,
        cursor: &mut Option<Arc<()>>,
        automatic: &HashMap<String, usize>,
        dirty: &HashSet<String>,
    ) -> Option<HashSet<String>> {
        let current = cursor
            .as_ref()
            .zip(self.interaction_cursor.as_ref())
            .is_some_and(|(a, b)| Arc::ptr_eq(a, b));
        if current {
            for id in dirty {
                if automatic.contains_key(id) {
                    self.watched_tasks.insert(id.clone());
                } else {
                    self.watched_tasks.remove(id);
                }
            }
            if self.changed_tasks.is_empty() && dirty.is_empty() {
                return Some(HashSet::new());
            }
        } else {
            self.watched_tasks = automatic.keys().cloned().collect();
        }
        self.interaction_cursor = Some(Arc::new(()));
        *cursor = self.interaction_cursor.clone();
        current.then_some(std::mem::take(&mut self.changed_tasks))
    }

    fn mark_changed(&mut self, id: &str) {
        // Unrelated transcript writes must never invalidate the scheduler's entire queue.
        if self.watched_tasks.contains(id) {
            self.changed_tasks.insert(id.to_owned());
        }
    }

    pub(super) fn task_attachment_index(
        &self,
        id: &str,
    ) -> Option<(&str, Option<&super::attachment_index::AttachmentIndex>)> {
        let task = self.links.get(id)?;
        if task.status == "archived" {
            return None;
        }
        Some((&task.workspace_path, self.attachments.get(id)))
    }

    pub(super) fn take_attachments(
        &mut self,
        id: &str,
    ) -> super::attachment_index::AttachmentIndex {
        self.attachments.remove(id).unwrap_or_default()
    }

    pub(super) fn set_attachment_entry(
        &mut self,
        id: &str,
        source: usize,
        ordinal: usize,
        entry: &Value,
    ) {
        if let Some(index) = self.attachments.get_mut(id) {
            index.set_entry(source, ordinal, entry);
            if index.is_empty() {
                self.attachments.remove(id);
            }
            return;
        }
        let mut index = super::attachment_index::AttachmentIndex::default();
        index.set_entry(source, ordinal, entry);
        if !index.is_empty() {
            self.attachments.insert(id.to_owned(), index);
        }
    }

    pub(super) fn clear_attachment_source(&mut self, id: &str, source: usize) {
        if let Some(index) = self.attachments.get_mut(id) {
            index.clear_source(source);
            if index.is_empty() {
                self.attachments.remove(id);
            }
        }
    }

    pub(super) fn sync_attachment_source(&mut self, id: &str, source: usize) {
        let Some(task) = self.links.get(id) else {
            self.attachments.remove(id);
            return;
        };
        #[cfg(test)]
        {
            self.attachment_full_scans += 1;
        }
        if let Some(index) = self.attachments.get_mut(id) {
            index.replace_source(source, &task.runtime_handle);
            if index.is_empty() {
                self.attachments.remove(id);
            }
            return;
        }
        let mut index = super::attachment_index::AttachmentIndex::default();
        index.replace_source(source, &task.runtime_handle);
        if !index.is_empty() {
            self.attachments.insert(id.to_owned(), index);
        }
    }

    pub(super) fn sync_attachments(&mut self, id: &str) {
        let Some(task) = self.links.get(id) else {
            self.attachments.remove(id);
            return;
        };
        #[cfg(test)]
        {
            self.attachment_full_scans += 1;
        }
        let index = super::attachment_index::AttachmentIndex::from_handle(&task.runtime_handle);
        if index.is_empty() {
            self.attachments.remove(id);
        } else {
            self.attachments.insert(id.to_owned(), index);
        }
    }

    pub(super) fn rebuild_attachments(&mut self) {
        self.attachments.clear();
        for (id, task) in &self.links {
            #[cfg(test)]
            {
                self.attachment_full_scans += 1;
            }
            let index = super::attachment_index::AttachmentIndex::from_handle(&task.runtime_handle);
            if !index.is_empty() {
                self.attachments.insert(id.clone(), index);
            }
        }
    }

    pub(super) fn insert(&mut self, id: String, task: RuntimeTaskLink) -> Option<RuntimeTaskLink> {
        self.update_native_child_results(&id, native_child_result_keys(&task));
        self.replace_preserving_child_results(id, task)
    }

    pub(super) fn insert_with_attachments(
        &mut self,
        id: String,
        task: RuntimeTaskLink,
        attachments: super::attachment_index::AttachmentIndex,
    ) -> Option<RuntimeTaskLink> {
        self.update_native_child_results(&id, native_child_result_keys(&task));
        self.replace_preserving_child_results_with_attachments(id, task, attachments)
    }

    pub(super) fn replace_preserving_child_results_with_attachments(
        &mut self,
        id: String,
        mut task: RuntimeTaskLink,
        attachments: super::attachment_index::AttachmentIndex,
    ) -> Option<RuntimeTaskLink> {
        task.task_list_connection_events = Default::default();
        self.encoded.remove(&id);
        if attachments.is_empty() {
            self.attachments.remove(&id);
        } else {
            self.attachments.insert(id.clone(), attachments);
        }
        self.mark_changed(&id);
        self.links.insert(id, task)
    }

    pub(super) fn replace_preserving_child_results(
        &mut self,
        id: String,
        mut task: RuntimeTaskLink,
    ) -> Option<RuntimeTaskLink> {
        task.task_list_connection_events = Default::default();
        self.encoded.remove(&id);
        #[cfg(test)]
        {
            self.attachment_full_scans += 1;
        }
        let index = super::attachment_index::AttachmentIndex::from_handle(&task.runtime_handle);
        if index.is_empty() {
            self.attachments.remove(&id);
        } else {
            self.attachments.insert(id.clone(), index);
        }
        self.mark_changed(&id);
        self.links.insert(id, task)
    }

    /// Temporarily swap a task record for serialization staging without rescanning derived indexes.
    pub(super) fn swap_link(
        &mut self,
        id: String,
        mut task: RuntimeTaskLink,
    ) -> Option<RuntimeTaskLink> {
        task.task_list_connection_events = Default::default();
        self.encoded.remove(&id);
        self.mark_changed(&id);
        self.links.insert(id, task)
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        self.attachments.remove(id);
        self.native_child_results.remove(id);
        self.mark_changed(id);
        self.links.remove(id)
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
        let task = self.transcript_mut(id)?;
        task.task_list_connection_events = Default::default();
        Some(task)
    }

    // Removing a wait changes the projection, never the bound URLs.
    pub(super) fn ci_removal_mut(&mut self, id: &str) -> Option<&mut RuntimeTaskLink> {
        let task = self.transcript_mut(id)?;
        task.task_list_connection_events.invalidate_projection();
        Some(task)
    }

    // Transcript edits leave the live subscription layout untouched.
    pub(super) fn transcript_mut(&mut self, id: &str) -> Option<&mut RuntimeTaskLink> {
        self.encoded.remove(id);
        self.mark_changed(id);
        self.links.get_mut(id)
    }

    /// Update identity metadata without touching messages or presentations.
    pub(super) fn update<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut RuntimeTaskLink) -> T,
    ) -> Option<T> {
        let task = self.get_mut_preserving_attachments(id)?;
        let result = update(task);
        let children = native_child_result_keys(task);
        self.update_native_child_results(id, children);
        Some(result)
    }

    pub(super) fn iter_mut(&mut self) -> impl Iterator<Item = (&String, &mut RuntimeTaskLink)> {
        self.interaction_cursor = None;
        self.encoded.clear();
        self.links.iter_mut().map(|(id, task)| {
            task.task_list_connection_events = Default::default();
            (id, task)
        })
    }

    pub(super) fn merge(&mut self, tasks: HashMap<String, PersistedRuntimeTask>) {
        self.interaction_cursor = None;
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
