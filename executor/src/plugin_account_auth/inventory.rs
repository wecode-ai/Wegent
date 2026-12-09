//! Shared indexed inventory; updates never copy a snapshot held by source recovery.
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, RwLock},
};

#[derive(Clone, Default)]
pub(super) struct InventoryEntries(Arc<RwLock<HashMap<u64, Value>>>);

impl From<HashMap<u64, Value>> for InventoryEntries {
    fn from(entries: HashMap<u64, Value>) -> Self {
        Self(Arc::new(RwLock::new(entries)))
    }
}

impl InventoryEntries {
    pub(super) fn get(&self, id: &u64) -> Option<Value> {
        self.0.read().expect("plugin inventory").get(id).cloned()
    }

    pub(super) fn matches(&self, entries: &HashMap<u64, Value>) -> bool {
        *self.0.read().expect("plugin inventory") == *entries
    }

    pub(super) fn apply(&self, entries: &BTreeMap<u64, Option<Value>>) {
        let mut current = self.0.write().expect("plugin inventory");
        for (id, entry) in entries {
            match entry
                .as_ref()
                .filter(|entry| entry["managed"] == true && entry["enabled"] == true)
            {
                Some(entry) => {
                    current.insert(*id, entry.clone());
                }
                None => {
                    current.remove(id);
                }
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn coalesced_changes_update_a_shared_index_without_copying_or_losing_removals() {
        let index =
            InventoryEntries::from(HashMap::from([(1, json!({"managed":true,"enabled":true}))]));
        let source_reader = index.clone();
        index.apply(&BTreeMap::from([
            (1, None),
            (
                2,
                Some(json!({"managed":true,"enabled":true,"version":"new"})),
            ),
        ]));
        assert!(source_reader.get(&1).is_none());
        assert_eq!(source_reader.get(&2).unwrap()["version"], "new");
        assert!(Arc::ptr_eq(&index.0, &source_reader.0));
    }
}
