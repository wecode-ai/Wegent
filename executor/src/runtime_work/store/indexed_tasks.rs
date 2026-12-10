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
    #[serde(skip)]
    active_assistants: BTreeMap<(i64, String), BTreeSet<String>>,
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
        let count = count_background_terminals(&task);
        let next_assistant = active_assistant(&task);
        let previous = self.links.insert(id.clone(), task);
        self.update_assistant_index(
            &id,
            previous.as_ref().and_then(active_assistant),
            next_assistant,
        );
        self.background_terminal_count += count;
        self.background_terminal_count -= previous.as_ref().map_or(0, count_background_terminals);
        previous
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        let removed = self.links.remove(id)?;
        self.native_child_results.remove(id);
        self.background_terminal_count -= count_background_terminals(&removed);
        self.update_assistant_index(id, active_assistant(&removed), None);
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
        let previous_assistant = active_assistant(task);
        task.task_list_connection_events = Default::default();
        let result = update(task);
        self.background_terminal_count =
            self.background_terminal_count - previous_count + count_background_terminals(task);
        let next_assistant = active_assistant(task);
        let no_child_results = task.runtime_handle[super::super::handler::NATIVE_CHILD_RESULTS]
            .as_object()
            .is_none_or(|results| results.is_empty());
        self.update_assistant_index(id, previous_assistant, next_assistant);
        if no_child_results {
            self.native_child_results.remove(id);
        }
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
        self.active_assistants.clear();
        self.native_child_results.clear();
        for (id, task) in &self.links {
            let results = native_child_result_keys(task);
            if !results.is_empty() {
                self.native_child_results.insert(id.clone(), results);
            }
            if let Some(assistant) = active_assistant(task) {
                self.active_assistants
                    .entry(assistant)
                    .or_default()
                    .insert(id.clone());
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

    fn update_assistant_index(
        &mut self,
        id: &str,
        previous: Option<(i64, String)>,
        next: Option<(i64, String)>,
    ) {
        if previous == next {
            return;
        }
        if let Some(previous) = previous {
            if let Entry::Occupied(mut entry) = self.active_assistants.entry(previous) {
                entry.get_mut().remove(id);
                if entry.get().is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some(next) = next {
            self.active_assistants
                .entry(next)
                .or_default()
                .insert(id.to_owned());
        }
    }

    pub(super) fn active_assistant_tasks(&self, user: i64, role: &str) -> Vec<String> {
        self.active_assistants
            .get(&(user, role.to_owned()))
            .into_iter()
            .flatten()
            .cloned()
            .collect()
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

fn native_child_result_keys(task: &RuntimeTaskLink) -> BTreeSet<String> {
    task.runtime_handle[crate::runtime_work::handler::NATIVE_CHILD_RESULTS]
        .as_object()
        .into_iter()
        .flat_map(|results| results.keys().cloned())
        .collect()
}

fn active_assistant(task: &RuntimeTaskLink) -> Option<(i64, String)> {
    if !task.running
        && !matches!(
            task.status.as_str(),
            "active" | "running" | "pending" | "queued"
        )
        && task.interaction_status.is_none()
    {
        return None;
    }
    let (user, role) = assistant_task_owner(&task.runtime_handle["origin"])?;
    Some((user, role.to_owned()))
}
