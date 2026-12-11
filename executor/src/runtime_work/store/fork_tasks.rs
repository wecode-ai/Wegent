use super::*;

#[derive(Debug)]
struct ForkIdentityConflict;

impl std::fmt::Display for ForkIdentityConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Fork task identity conflict")
    }
}

impl std::error::Error for ForkIdentityConflict {}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn fork_insert_may_have_committed(error: &io::Error) -> bool {
        error
            .get_ref()
            .is_some_and(|source| source.is::<ForkIdentityConflict>())
            || persistence::index_commit_is_uncertain(error)
    }

    /// Publish a native fork only after its parent link is durable.
    pub(in crate::runtime_work) fn try_insert_fork_task(
        &self,
        link: RuntimeTaskLink,
    ) -> io::Result<RuntimeTaskLink> {
        let id = &link.local_task_id;
        let inserted = if self.sqlite.is_some() {
            self.try_upsert_task_if_source_matches(link.clone(), Some(id), None, |task| {
                task.is_none()
            })?
        } else {
            self.try_insert_legacy_fork_task(link.clone(), |payload| {
                self.write_index_payload(payload)
            })?
        };
        if let Some(inserted) = inserted {
            return Ok(inserted);
        }

        // The native catalog may have been acted on while the fork was in
        // progress. Preserve that task's state and add its fork metadata.
        self.try_update_task_when(
            id,
            |current| {
                current.thread_id == link.thread_id
                    && current.runtime.eq_ignore_ascii_case(&link.runtime)
                    && (current.parent.is_none() || current.parent == link.parent)
            },
            |current| {
                current.parent = link.parent.clone();
                if current.runtime_project_key.is_none() {
                    current.runtime_project_key = link.runtime_project_key.clone();
                }
                if current.runtime_workspace_roots.is_empty() {
                    current.runtime_workspace_roots = link.runtime_workspace_roots.clone();
                }
                if current.managed_worktree_paths.is_empty() {
                    current.managed_worktree_paths = link.managed_worktree_paths.clone();
                }
                if current.project_instructions.is_empty() {
                    current.project_instructions = link.project_instructions.clone();
                }
                if current.project_plugin_ids.is_empty() {
                    current.project_plugin_ids = link.project_plugin_ids.clone();
                }
                for key in ["executionRequest", "modelSelection"] {
                    if current.runtime_handle.get(key).is_none() {
                        if let Some(value) = link.runtime_handle.get(key) {
                            current.runtime_handle[key] = value.clone();
                        }
                    }
                }
            },
        )?
        .ok_or_else(|| io::Error::new(io::ErrorKind::AlreadyExists, ForkIdentityConflict))
    }

    fn try_insert_legacy_fork_task(
        &self,
        mut link: RuntimeTaskLink,
        write: impl FnOnce(&[u8]) -> io::Result<()>,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        self.refresh_index_with_write_lock(true);
        let payload = {
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            if self.persistence_unavailable {
                return Err(io::Error::other("Runtime work persistence is unavailable"));
            }
            if index.tasks.contains_key(&link.local_task_id) {
                return Ok(None);
            }
            index.advance_task_revision(&mut link);
            // Only the new entry is staged. Existing records use their cached
            // encoding and readers continue seeing the committed index.
            serialize_index_with_new_task(&mut index, Some(&link))?
        };
        write(&payload)?;
        self.index
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))?
            .insert_task(link.clone());
        *self
            .last_written_payload
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))? = Some(payload);
        self.update_index_signature();
        drop(write_guard);
        self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&link));
        self.flush_stand_in();
        Ok(Some(link))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fork_link() -> RuntimeTaskLink {
        let mut link =
            RuntimeTaskLink::new_pending("fork".into(), "/workspace".into(), "Fork".into());
        link.thread_id = Some("fork".into());
        link.parent =
            Some(serde_json::json!({"taskId":"source","threadId":"source","lastTurnId":"turn"}));
        link
    }

    #[test]
    fn legacy_fork_leaves_index_readable_and_publishes_after_persistence() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        store
            .try_upsert_task(RuntimeTaskLink::new_pending(
                "source".into(),
                "/workspace".into(),
                "Source".into(),
            ))
            .unwrap();
        let fork = fork_link();
        let inserted = std::thread::scope(|scope| {
            store
                .try_insert_legacy_fork_task(fork.clone(), |payload| {
                    assert!(store.index.try_lock().is_ok());
                    assert!(store.get_task("source").is_some());
                    assert!(store.get_task("fork").is_none());
                    // An unrelated update may change the in-memory index now.
                    // Its persistence must wait behind the staged insert.
                    let (updated, observed) = std::sync::mpsc::channel();
                    let writer = store.clone();
                    scope.spawn(move || {
                        writer
                            .update_task("source", |task| {
                                task.title = "Updated".into();
                                updated.send(()).unwrap();
                            })
                            .unwrap();
                    });
                    observed
                        .recv_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                    assert_eq!(store.get_task("source").unwrap().title, "Updated");
                    store.write_index_payload(payload)
                })
                .unwrap()
                .unwrap()
        });
        assert!(inserted.snapshot_revision.is_some());
        assert_eq!(store.get_task("fork").unwrap().parent, fork.parent);
        let reopened = RuntimeWorkStore::new(path);
        assert_eq!(reopened.get_task("fork").unwrap().parent, fork.parent);
        assert_eq!(reopened.get_task("source").unwrap().title, "Updated");
        assert_eq!(
            reopened
                .workspace_task_summaries("/workspace", |_| true)
                .len(),
            2
        );
    }

    #[test]
    fn failed_legacy_fork_write_does_not_publish_task() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        fs::write(&path, b"not JSON").unwrap();
        let store = RuntimeWorkStore::new(path.clone());
        let failure = store.try_insert_fork_task(fork_link()).unwrap_err();
        assert!(!RuntimeWorkStore::fork_insert_may_have_committed(&failure));
        assert!(!RuntimeWorkStore::fork_insert_may_have_committed(
            &io::Error::new(io::ErrorKind::AlreadyExists, "Temporary path exists",)
        ));
        assert!(store.get_task("fork").is_none());
        assert!(store
            .workspace_task_summaries("/workspace", |_| true)
            .is_empty());
        assert_eq!(fs::read(path).unwrap(), b"not JSON");
    }

    #[test]
    fn post_replacement_failure_does_not_permit_native_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let failure = store
            .try_insert_legacy_fork_task(fork_link(), |payload| {
                store.write_index_payload(payload)?;
                Err(persistence::uncertain_index_commit(io::Error::other(
                    "Unconfirmed parent directory sync",
                )))
            })
            .unwrap_err();
        assert_eq!(failure.kind(), io::ErrorKind::Other);
        assert!(RuntimeWorkStore::fork_insert_may_have_committed(&failure));
        assert!(RuntimeWorkStore::new(path).get_task("fork").is_some());
    }

    #[test]
    fn existing_native_link_keeps_committed_state_and_gains_fork_parent() {
        for sqlite in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("index.json");
            let database = root.path().join("tasks.sqlite");
            let store = RuntimeWorkStore::open_device(path.clone(), &database, sqlite);
            let fork = fork_link();
            let mut discovered = fork.clone();
            discovered.parent = None;
            discovered.title = "Renamed".into();
            store.materialize_discovered_task(discovered).unwrap();
            let result = store.try_insert_fork_task(fork.clone()).unwrap();
            assert_eq!(result.title, "Renamed");
            assert_eq!(result.parent, fork.parent);
            let mut other = fork.clone();
            other.thread_id = Some("other-thread".into());
            let conflict = store.try_insert_fork_task(other).unwrap_err();
            assert_eq!(conflict.kind(), io::ErrorKind::AlreadyExists);
            assert!(RuntimeWorkStore::fork_insert_may_have_committed(&conflict));
            let reopened = RuntimeWorkStore::open_device(path, &database, false);
            let result = reopened.get_task("fork").unwrap();
            assert_eq!(result.title, "Renamed");
            assert_eq!(result.parent, fork.parent);
        }
    }
}
