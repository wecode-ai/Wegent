// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use serde_json::value::{to_raw_value, RawValue};

// A snapshot is one atomic file, but unchanged task records need encoding only once.
// All mutable access to a link invalidates its persisted representation.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub(super) struct IndexedTasks {
    links: HashMap<String, RuntimeTaskLink>,
    #[serde(skip)]
    encoded: HashMap<String, Box<RawValue>>,
}

impl std::ops::Deref for IndexedTasks {
    type Target = HashMap<String, RuntimeTaskLink>;

    fn deref(&self) -> &Self::Target {
        &self.links
    }
}

impl IndexedTasks {
    pub(super) fn insert(&mut self, id: String, task: RuntimeTaskLink) -> Option<RuntimeTaskLink> {
        self.encoded.remove(&id);
        self.links.insert(id, task)
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<RuntimeTaskLink> {
        self.encoded.remove(id);
        self.links.remove(id)
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut RuntimeTaskLink> {
        self.encoded.remove(id);
        self.links.get_mut(id)
    }

    pub(super) fn merge(&mut self, tasks: HashMap<String, PersistedRuntimeTask>) {
        self.encoded.clear();
        self.links.retain(|id, _| tasks.contains_key(id));
        for (id, persisted) in tasks {
            if let Some(link) = self.links.get_mut(&id) {
                persisted.apply_to(link);
            } else {
                self.links.insert(id, persisted.into_runtime());
            }
        }
    }

    pub(super) fn encoded(&mut self) -> serde_json::Result<&HashMap<String, Box<RawValue>>> {
        for (id, task) in &self.links {
            if !self.encoded.contains_key(id) {
                let raw = to_raw_value(&PersistedRuntimeTask::from_runtime(task))?;
                self.encoded.insert(id.clone(), raw);
            }
        }
        Ok(&self.encoded)
    }
}
