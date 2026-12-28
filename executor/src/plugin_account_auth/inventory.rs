//! One immutable installation snapshot shared with source recovery.
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

#[derive(Clone, Default)]
pub(super) struct InventoryEntries(Arc<HashMap<u64, Value>>);

impl From<HashMap<u64, Value>> for InventoryEntries {
    fn from(entries: HashMap<u64, Value>) -> Self {
        Self(Arc::new(entries))
    }
}

impl InventoryEntries {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn get(&self, id: &u64) -> Option<Value> {
        self.0.get(id).cloned()
    }

    pub(super) fn matches(&self, entries: &HashMap<u64, Value>) -> bool {
        self.0.as_ref() == entries
    }
}

pub(super) fn remove_installation<T>(entries: &mut BTreeMap<(u64, String), T>, id: u64) {
    let keys: Vec<_> = entries
        .range((id, String::new())..)
        .take_while(|((target, _), _)| *target == id)
        .map(|(key, _)| key.clone())
        .collect();
    for key in keys {
        entries.remove(&key);
    }
}
