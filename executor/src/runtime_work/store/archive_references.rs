// SPDX-License-Identifier: Apache-2.0

use super::*;
use regex::bytes::Regex;
use std::sync::LazyLock;

// Links can contain a bare UUID, a prefixed runtime task ID, or a rollout path.
pub(crate) fn exclude_archive_references(candidates: &mut HashMap<String, String>, bytes: &[u8]) {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}").unwrap());
    for found in ID.find_iter(bytes) {
        if let Ok(id) = std::str::from_utf8(found.as_bytes()) {
            candidates.remove(&id.to_ascii_lowercase());
        }
    }
}

fn exclude_index_references(
    candidates: &mut HashMap<String, String>,
    mut index: Value,
) -> io::Result<()> {
    let fields = index
        .as_object_mut()
        .ok_or_else(|| io::Error::other("Invalid runtime index"))?;
    for key in [
        "deleted_archived_task_ids",
        "deleted_issue_wakeups",
        "deleted_role_attempts",
    ] {
        fields.remove(key);
    }
    exclude_archive_references(candidates, &serde_json::to_vec(fields)?);
    Ok(())
}

impl RuntimeWorkStore {
    pub(crate) fn with_unreferenced_archive_ids<T>(
        &self,
        mut candidates: HashMap<String, String>,
        collect: impl FnOnce(&HashMap<String, String>) -> io::Result<T>,
    ) -> io::Result<T> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        let index = self.index.lock().map_err(|_| poisoned())?;
        // The usual startup reader tolerates an unreadable file. Collection needs
        // positive evidence from both the on-disk index and unpublished live links.
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if let Some(sqlite) = self.sqlite.as_ref() {
            let state = sqlite.lock().map_err(|_| poisoned())?;
            let (_, persisted) = state.database.read_index()?;
            exclude_index_references(&mut candidates, serde_json::to_value(persisted)?)?;
            exclude_index_references(&mut candidates, serde_json::to_value(&*index)?)?;
            return collect(&candidates);
        }
        match fs::read(self.index_path()) {
            Ok(bytes) => {
                let value: Value = serde_json::from_slice(&bytes)?;
                let _: PersistedRuntimeWorkIndex = Deserialize::deserialize(&value)?;
                exclude_index_references(&mut candidates, value)?;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && index.tasks.is_empty() => {}
            Err(e) => return Err(e),
        }
        exclude_index_references(&mut candidates, serde_json::to_value(&*index)?)?;
        collect(&candidates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deletion_marker_alone_does_not_keep_archive_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let deleted = uuid::Uuid::new_v4().to_string();
        let linked = uuid::Uuid::new_v4().to_string();
        let index = serde_json::json!({
            "deleted_archived_task_ids": { &deleted: current_time_ms(), &linked: current_time_ms() },
            "identity_conversations": { "active": &linked }
        });
        fs::write(&path, serde_json::to_vec(&index).unwrap()).unwrap();
        let store = RuntimeWorkStore::new(path);
        let candidates = HashMap::from([(deleted.clone(), String::new()), (linked, String::new())]);
        store
            .with_unreferenced_archive_ids(candidates, |remaining| {
                assert_eq!(remaining.len(), 1);
                assert!(remaining.contains_key(&deleted));
                Ok(())
            })
            .unwrap();
    }
}
