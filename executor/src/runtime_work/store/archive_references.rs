// SPDX-License-Identifier: Apache-2.0

use super::*;
use regex::bytes::Regex;
use std::sync::{LazyLock, MutexGuard, TryLockError};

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

fn collection_guard<T>(mutex: &Mutex<T>) -> io::Result<MutexGuard<'_, T>> {
    mutex.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => {
            io::Error::new(io::ErrorKind::WouldBlock, "Runtime index is busy")
        }
        TryLockError::Poisoned(_) => io::Error::other("Runtime index lock is poisoned"),
    })
}

impl RuntimeWorkStore {
    pub(crate) fn with_unreferenced_archive_ids<T>(
        &self,
        mut candidates: HashMap<String, String>,
        collect: impl FnOnce(&HashMap<String, String>) -> io::Result<T>,
    ) -> io::Result<T> {
        // Archive collection already holds a SQLite write transaction on the attached
        // task database. Defer if a task writer holds a store guard and needs that transaction.
        let _write_guard = collection_guard(&self.write_lock)?;
        let index = collection_guard(&self.index)?;
        // The usual startup reader tolerates an unreadable file. Collection needs
        // positive evidence from both the on-disk index and unpublished live links.
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if let Some(sqlite) = self.sqlite.as_ref() {
            let state = collection_guard(sqlite)?;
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
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn sqlite_archive_collection_defers_to_task_writer() {
        let dir = tempfile::tempdir().unwrap();
        let tasks = dir.path().join("tasks.sqlite");
        let store = RuntimeWorkStore::open_device(dir.path().join("index.json"), &tasks, true);
        assert!(store.sqlite.is_some());
        let parent = uuid::Uuid::new_v4().to_string();
        let candidates = HashMap::from([(parent.clone(), String::new())]);
        let mut sweep = rusqlite::Connection::open_in_memory().unwrap();
        sweep
            .execute("ATTACH DATABASE ? AS tasks", [tasks.to_str().unwrap()])
            .unwrap();
        let transaction = sweep
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        let (ready, writer_ready) = mpsc::channel();
        let (release, writer_release) = mpsc::channel();
        thread::scope(|scope| {
            let store = &store;
            let writer = scope.spawn(move || {
                let _guard = store.write_lock.lock().unwrap();
                ready.send(()).unwrap();
                let _ = writer_release.recv_timeout(Duration::from_secs(5));
            });
            writer_ready.recv_timeout(Duration::from_secs(5)).unwrap();
            let result = store.with_unreferenced_archive_ids(candidates.clone(), |_| Ok(()));
            drop(transaction);
            let _ = release.send(());
            writer.join().unwrap();
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        });

        let mut fork = RuntimeTaskLink::new_pending("fork".into(), "/work".into(), "Fork".into());
        fork.parent = Some(serde_json::json!({"threadId": parent}));
        store.try_upsert_task(fork).unwrap();
        store
            .with_unreferenced_archive_ids(candidates, |remaining| {
                assert!(remaining.is_empty());
                Ok(())
            })
            .unwrap();
    }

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
