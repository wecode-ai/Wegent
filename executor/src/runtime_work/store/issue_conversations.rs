//! Issue identity survives thread deletion; consumed wakeups must survive it too.
use super::*;

pub(super) fn snapshot_deleted_issue_wakeups(index: &mut RuntimeWorkIndex, task_id: &str) {
    let Some(task) = index.tasks.get(task_id) else {
        return;
    };
    let origin = &task.runtime_handle["origin"];
    if origin["type"] != "issue_dispatch" || origin["initiatedBy"] != "stand_in" {
        return;
    }
    let mut wakes = task.runtime_handle[issue_wakeups::KEY]
        .as_object()
        .into_iter()
        .flat_map(|ids| ids.keys().map(String::as_str))
        .chain(origin["humanAssignmentId"].as_str())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .peekable();
    // Unknown legacy grants cannot prove which event is safe to replay.
    if wakes.peek().is_none() {
        return;
    }
    let accepted = index
        .deleted_issue_wakeups
        .entry(task_id.into())
        .or_default();
    accepted.extend(wakes);
    index.refresh_deleted_assignment(task_id);
}

impl RuntimeWorkIndex {
    // Deletion receipts are append-only and survive undoing a deletion.
    pub(super) fn added_issue_wakeups(&self, before: &Self, task: &str) -> bool {
        self.deleted_issue_wakeups.get(task).map(BTreeSet::len)
            != before.deleted_issue_wakeups.get(task).map(BTreeSet::len)
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn issue_conversation(&self, identity: &str) -> Option<String> {
        self.read_issue_conversations(|bindings| bindings.get(identity).cloned())
            .flatten()
    }

    pub(in crate::runtime_work) fn read_issue_conversations<T>(
        &self,
        read: impl FnOnce(&HashMap<String, String>) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        Some(read(&self.index.lock().ok()?.issue_conversations))
    }

    pub(in crate::runtime_work) fn read_task_with_conversation_bindings<T>(
        &self,
        task: &str,
        read: impl FnOnce(&RuntimeTaskLink, &HashMap<String, String>, Option<&str>) -> T,
    ) -> Option<T> {
        self.refresh_index_from_disk_if_changed();
        self.read_loaded_task_with_conversation_bindings(task, read)
    }

    pub(in crate::runtime_work) fn read_loaded_task_with_conversation_bindings<T>(
        &self,
        task: &str,
        read: impl FnOnce(&RuntimeTaskLink, &HashMap<String, String>, Option<&str>) -> T,
    ) -> Option<T> {
        let index = self.index.lock().ok()?;
        index.tasks.get(task).map(|link| {
            let identity = index
                .identity_conversation_instances
                .get(task)
                .map(String::as_str);
            read(link, &index.issue_conversations, identity)
        })
    }

    /// Return None when an old deletion has no recoverable wakeup history.
    pub(in crate::runtime_work) fn deleted_issue_wakeup(
        &self,
        task: &str,
        wake: &str,
    ) -> Option<bool> {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .ok()?
            .deleted_issue_wakeups
            .get(task)
            .map(|accepted| accepted.contains(wake))
    }

    pub(in crate::runtime_work) fn bind_issue_conversation(
        &self,
        identity: &str,
        task: &str,
    ) -> io::Result<()> {
        if let Some(existing) = self.issue_conversation(identity) {
            return if existing == task {
                Ok(())
            } else {
                Err(io::Error::other("Issue conversation is already bound"))
            };
        }
        self.change_index(
            |_| Vec::new(),
            |index| {
                if let Some(existing) = index.issue_conversations.get(identity) {
                    return if existing == task {
                        Ok(false)
                    } else {
                        Err(io::Error::other("Issue conversation is already bound"))
                    };
                }
                index
                    .issue_conversations
                    .insert(identity.into(), task.into());
                Ok(true)
            },
        )
    }

    /// Clear only the task tombstone after cleanup, never the deleted thread or consumed wakes.
    pub(in crate::runtime_work) fn reopen_deleted_issue_conversation(
        &self,
        task: &str,
    ) -> io::Result<()> {
        self.change_index(
            |_| vec![task.to_owned()],
            |index| {
                if index.tasks.contains_key(task) {
                    return Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "Issue conversation cleanup is still running",
                    ));
                }
                if !index.deleted_issue_wakeups.contains_key(task) {
                    return Err(io::Error::other(
                        "Deleted Issue wakeup history is unavailable",
                    ));
                }
                Ok(index.deleted_archived_task_ids.remove(task).is_some())
            },
        )
    }

    pub(super) fn change_index(
        &self,
        select_tasks: impl FnOnce(&RuntimeWorkIndex) -> Vec<String>,
        change: impl FnOnce(&mut RuntimeWorkIndex) -> io::Result<bool>,
    ) -> io::Result<()> {
        self.change_index_when(|_| true, select_tasks, Clone::clone, change)
    }

    pub(super) fn change_index_when(
        &self,
        matches: impl FnOnce(&RuntimeWorkIndex) -> bool,
        select_tasks: impl FnOnce(&RuntimeWorkIndex) -> Vec<String>,
        project: fn(&RuntimeTaskLink) -> RuntimeTaskLink,
        change: impl FnOnce(&mut RuntimeWorkIndex) -> io::Result<bool>,
    ) -> io::Result<()> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        self.refresh_index_with_write_lock(true);
        let mut current = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        if !matches(&current) {
            return Ok(());
        }
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        if self.sqlite.is_some() {
            let selected = select_tasks(&current);
            return self.change_sqlite_collection(&mut current, selected, project, change);
        }
        let mut next = current.clone();
        if !change(&mut next)? {
            return Ok(());
        }
        let payload = serialize_index(&mut next)?;
        self.write_index_payload(&payload)?;
        *current = next;
        drop(current);
        *self
            .last_written_payload
            .lock()
            .map_err(|_| io::Error::other("Runtime payload lock is poisoned"))? = Some(payload);
        self.update_index_signature();
        Ok(())
    }

    // The caller holds the runtime write and index locks.
    pub(super) fn change_sqlite_collection(
        &self,
        current: &mut RuntimeWorkIndex,
        selected: Vec<String>,
        project: fn(&RuntimeTaskLink) -> RuntimeTaskLink,
        change: impl FnOnce(&mut RuntimeWorkIndex) -> io::Result<bool>,
    ) -> io::Result<()> {
        let sqlite = self
            .sqlite
            .as_ref()
            .ok_or_else(|| io::Error::other("Runtime work SQLite is unavailable"))?;
        let mut before = RuntimeWorkIndex::default();
        before.apply_collection_metadata(collection_metadata(current));
        for id in selected {
            if let Some(task) = current.tasks.get(&id) {
                before.tasks.insert(id, project(task));
            }
        }
        let mut next = before.clone();
        if !change(&mut next)? {
            return Ok(());
        }
        let mut state = sqlite
            .lock()
            .map_err(|_| io::Error::other("Runtime work SQLite lock is poisoned"))?;
        let MigratedDatabase {
            database,
            generation,
        } = &mut *state;
        database.replace_collection(generation, &before, &next)?;
        current.apply_collection_metadata(collection_metadata(&next));
        for id in before
            .tasks
            .keys()
            .filter(|id| !next.tasks.contains_key(*id))
        {
            current.remove_task(id);
        }
        for (id, task) in next.tasks {
            let previous = before.tasks.get(&id);
            if previous.is_some_and(|p| task.archive_marker_changed(p)) {
                let original = current
                    .tasks
                    .get_mut_preserving_attachments(&id)
                    .expect("selected task is locked");
                original.pending_archive_deletion_at = task.pending_archive_deletion_at;
                if original.snapshot_revision != task.snapshot_revision {
                    original.runtime_handle["standInIdentityHistorical"] = Value::Bool(true);
                    original.snapshot_revision = task.snapshot_revision;
                }
            } else if previous.is_none_or(|p| p.snapshot_revision != task.snapshot_revision) {
                current.replace_task(task);
                continue;
            }
            if current.added_issue_wakeups(&before, &id) {
                current.refresh_deleted_assignment(&id);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleted_issue_wakeups_outlive_task_tombstone_retention() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        store.upsert_task(RuntimeTaskLink {
            local_task_id: "issue".into(),
            runtime_handle: serde_json::json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in","humanAssignmentId":"accepted"}}),
            ..RuntimeTaskLink::default()
        });
        store
            .mark_deleted_archived_task_ids(["issue".into()])
            .unwrap();
        store.delete_task("issue");
        let expired_at = current_time_ms() - DELETED_ARCHIVED_TASK_ID_TTL_MS - 1;
        store
            .index
            .lock()
            .unwrap()
            .deleted_archived_task_ids
            .insert("issue".into(), expired_at);
        let stored = fs::read(&path).unwrap();
        assert!(!store.is_deleted_archived_task_id("issue"));
        assert_eq!(fs::read(&path).unwrap(), stored);

        let mut persisted: Value = serde_json::from_slice(&stored).unwrap();
        persisted["deleted_archived_task_ids"]["issue"] = Value::from(expired_at);
        fs::write(&path, serde_json::to_vec(&persisted).unwrap()).unwrap();
        let reopened = RuntimeWorkStore::new(path);
        assert!(!reopened.is_deleted_archived_task_id("issue"));
        assert_eq!(
            reopened.deleted_issue_wakeup("issue", "accepted"),
            Some(true)
        );
        assert_eq!(reopened.deleted_issue_wakeup("issue", "new"), Some(false));
    }
}
