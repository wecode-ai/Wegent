use super::*;

#[derive(Debug)]
struct ForkIdentityConflict;

impl std::fmt::Display for ForkIdentityConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Fork task identity conflict")
    }
}

impl std::error::Error for ForkIdentityConflict {}

// The writer lock outlives this reservation, including write errors and unwinds.
struct StagedForkTask<'a>(&'a RuntimeWorkStore);

impl Drop for StagedForkTask<'_> {
    fn drop(&mut self) {
        if let Ok(mut index) = self.0.index.lock() {
            index.staged_fork_task = None;
        }
        if let Ok(mut file) = self.0.index_file.lock() {
            file.staged_signature = None;
        }
    }
}

fn same_fork(current: &RuntimeTaskLink, link: &RuntimeTaskLink) -> bool {
    current.thread_id == link.thread_id
        && current.runtime.eq_ignore_ascii_case(&link.runtime)
        && (current.parent.is_none() || current.parent == link.parent)
}

fn fill_fork_metadata(current: &mut RuntimeTaskLink, link: &RuntimeTaskLink) {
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
}

fn fork_identity_conflict() -> io::Error {
    io::Error::new(io::ErrorKind::AlreadyExists, ForkIdentityConflict)
}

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
        if self.sqlite.is_none() {
            return self.try_insert_legacy_fork_task(link, |payload| {
                self.write_staged_fork_payload(payload, persistence::sync_parent_directory)
            });
        }
        let id = &link.local_task_id;
        let inserted =
            self.try_upsert_task_if_source_matches(link.clone(), Some(id), None, |task| {
                task.is_none()
            })?;
        if let Some(inserted) = inserted {
            return Ok(inserted);
        }

        // The native catalog may have been acted on while the fork was in
        // progress. Preserve that task's state and add its fork metadata.
        self.try_update_task_when(
            id,
            |current| same_fork(current, &link),
            |current| fill_fork_metadata(current, &link),
        )?
        .ok_or_else(fork_identity_conflict)
    }

    fn try_insert_legacy_fork_task(
        &self,
        mut link: RuntimeTaskLink,
        write: impl FnOnce(&[u8]) -> io::Result<()>,
    ) -> io::Result<RuntimeTaskLink> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        let file_guard = self.lock_legacy_index_file()?;
        self.refresh_index_with_write_lock(true);
        let (payload, new_task) = {
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            if self.persistence_unavailable {
                return Err(io::Error::other("Runtime work persistence is unavailable"));
            }
            let new_task = match index.tasks.get(&link.local_task_id) {
                Some(current) if same_fork(current, &link) => {
                    let mut updated = current.clone();
                    fill_fork_metadata(&mut updated, &link);
                    link = updated;
                    false
                }
                Some(_) => return Err(fork_identity_conflict()),
                None => true,
            };
            index.advance_task_revision(&mut link);
            // Only the fork row is staged. Other records use cached encoding
            // and readers keep seeing the committed row and its derived indexes.
            let payload = serialize_index_with_staged_task(&mut index, Some(&link))?;
            index.staged_fork_task = Some(link.local_task_id.clone());
            (payload, new_task)
        };
        let staged = StagedForkTask(self);
        let uncertain = match write(&payload) {
            Ok(()) => None,
            Err(error) if persistence::index_commit_is_uncertain(&error) => Some(error),
            Err(error) => return Err(error),
        };
        let expected = self
            .index_file
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))?
            .staged_signature;
        let signature = index_file_signature(&self.index_path);
        // On success use the prepared file signature, not an external
        // replacement's signature. On uncertainty verify the visible bytes
        // before publishing the staged row in memory. Keep the error and
        // force a subsequent durable write if directory sync was not confirmed.
        let visible = signature.is_some()
            && ((uncertain.is_none() && expected == signature)
                || (fs::read(&self.index_path).is_ok_and(|bytes| bytes == payload)
                    && index_file_signature(&self.index_path) == signature));
        if !visible {
            return Err(uncertain.unwrap_or_else(|| {
                persistence::uncertain_index_commit(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Runtime task index changed after replacement",
                ))
            }));
        }
        let mut index = self
            .index
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))?;
        if new_task {
            index.insert_task(link.clone());
        } else {
            index.replace_task(link.clone());
        }
        drop(index);
        *self
            .last_written_payload
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))? =
            uncertain.is_none().then_some(payload);
        *self
            .index_file
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))? = IndexFileState {
            signature,
            readable: true,
            staged_signature: None,
        };
        drop(staged);
        drop(file_guard);
        drop(write_guard);
        if let Some(error) = uncertain {
            return Err(error);
        }
        if new_task {
            self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&link));
            self.flush_stand_in();
        }
        Ok(link)
    }

    fn write_staged_fork_payload(
        &self,
        payload: &[u8],
        sync_parent: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        self.write_index_payload_with(
            payload,
            |temporary| {
                if let Ok(mut file) = self.index_file.lock() {
                    file.staged_signature = index_file_signature(temporary);
                }
            },
            sync_parent,
        )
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
    fn legacy_existing_fork_attach_keeps_readers_and_other_tasks_live() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let fork = fork_link();
        let mut discovered = fork.clone();
        discovered.parent = None;
        discovered.title = "Renamed".into();
        store.materialize_discovered_task(discovered).unwrap();
        store
            .try_upsert_task(RuntimeTaskLink::new_pending(
                "source".into(),
                "/workspace".into(),
                "Source".into(),
            ))
            .unwrap();
        let (waiting, observed) = std::sync::mpsc::channel();
        store.index.lock().unwrap().staged_fork_waiter = Some(waiting);

        std::thread::scope(|scope| {
            store
                .try_insert_legacy_fork_task(fork.clone(), |payload| {
                    assert!(store.index.try_lock().is_ok());
                    assert!(store.get_task("fork").unwrap().parent.is_none());
                    assert_eq!(
                        store
                            .with_reclaimable_worktree("unlinked", "/unlinked", false, |_| Ok(()))
                            .unwrap(),
                        None
                    );
                    let writer = store.clone();
                    let parent = fork.parent.clone();
                    scope.spawn(move || {
                        writer
                            .update_task("fork", |task| {
                                assert_eq!(task.parent, parent);
                                task.title = "Updated after fork".into();
                            })
                            .unwrap();
                    });
                    // The same-row mutation reached the write barrier, while
                    // the unrelated mutation still sees the committed index.
                    observed
                        .recv_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                    assert_eq!(store.get_task("fork").unwrap().title, "Renamed");
                    assert!(store.get_task("fork").unwrap().parent.is_none());
                    let (updated, visible) = std::sync::mpsc::channel();
                    let writer = store.clone();
                    scope.spawn(move || {
                        writer
                            .update_task("source", |task| {
                                task.title = "Updated source".into();
                                updated.send(()).unwrap();
                            })
                            .unwrap();
                    });
                    visible
                        .recv_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                    assert_eq!(store.get_task("source").unwrap().title, "Updated source");
                    store.write_index_payload(payload)
                })
                .unwrap();
        });

        let reopened = RuntimeWorkStore::new(path);
        let linked = reopened.get_task("fork").unwrap();
        assert_eq!(linked.parent, fork.parent);
        assert_eq!(linked.title, "Updated after fork");
        assert_eq!(reopened.get_task("source").unwrap().title, "Updated source");
    }

    #[cfg(unix)]
    #[test]
    fn legacy_fork_readers_stay_live_during_parent_directory_sync() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let fork = fork_link();
        let mut discovered = fork.clone();
        discovered.parent = None;
        store.materialize_discovered_task(discovered).unwrap();
        let mut source =
            RuntimeTaskLink::new_pending("source".into(), "/workspace".into(), "Source".into());
        source.runtime_handle["origin"] =
            serde_json::json!({"type":"stand_in_schedule","userId":7});
        store.try_upsert_task(source).unwrap();

        std::thread::scope(|scope| {
            store
                .try_insert_legacy_fork_task(fork.clone(), |payload| {
                    store.write_staged_fork_payload(payload, |parent| {
                        // The real rename has happened, but the directory
                        // sync and in-memory publication have not.
                        assert_eq!(fs::read(&path).unwrap(), payload);
                        let (read, observed) = std::sync::mpsc::channel();
                        let reader = store.clone();
                        scope.spawn(move || {
                            let fork = reader.get_task("fork").unwrap();
                            let active = reader.active_assistant_tasks(7, "@primary").unwrap();
                            read.send((fork, active)).unwrap();
                        });
                        let (committed_fork, active) = observed
                            .recv_timeout(std::time::Duration::from_secs(5))
                            .unwrap();
                        assert!(committed_fork.parent.is_none());
                        assert_eq!(active, ["source"]);
                        let (updated, visible) = std::sync::mpsc::channel();
                        let writer = store.clone();
                        scope.spawn(move || {
                            writer
                                .update_task("source", |task| {
                                    task.title = "Updated during sync".into();
                                    updated.send(()).unwrap();
                                })
                                .unwrap();
                        });
                        visible
                            .recv_timeout(std::time::Duration::from_secs(5))
                            .unwrap();
                        persistence::sync_parent_directory(parent)
                    })
                })
                .unwrap();
        });

        let reopened = RuntimeWorkStore::new(path);
        assert_eq!(reopened.get_task("fork").unwrap().parent, fork.parent);
        assert_eq!(
            reopened.get_task("source").unwrap().title,
            "Updated during sync"
        );
    }

    #[test]
    fn legacy_fork_serializes_independent_store_writers() {
        use std::sync::mpsc;
        use std::time::Duration;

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
        let peer = RuntimeWorkStore::new(path.clone());
        let fork = fork_link();
        let mut peer_fork = fork_link();
        peer_fork.local_task_id = "peer-fork".into();
        peer_fork.thread_id = Some("peer-fork".into());
        let (started, observed) = mpsc::channel();

        std::thread::scope(|scope| {
            store
                .try_insert_legacy_fork_task(fork.clone(), |payload| {
                    store.write_staged_fork_payload(payload, |parent| {
                        // Probe the actual sibling lock via a separate file
                        // handle while the first fork has been renamed.
                        let lock_path = persistence::index_writer_path(&path).unwrap();
                        let probe = fs::OpenOptions::new()
                            .read(true)
                            .write(true)
                            .open(lock_path)
                            .unwrap();
                        let error = fs2::FileExt::try_lock_exclusive(&probe).unwrap_err();
                        assert_eq!(
                            error.raw_os_error(),
                            fs2::lock_contended_error().raw_os_error()
                        );
                        scope.spawn(move || {
                            started.send(()).unwrap();
                            peer.try_insert_fork_task(peer_fork).unwrap();
                        });
                        observed.recv_timeout(Duration::from_secs(5)).unwrap();
                        persistence::sync_parent_directory(parent)
                    })
                })
                .unwrap();
        });

        let reopened = RuntimeWorkStore::new(path);
        assert_eq!(reopened.get_task("fork").unwrap().parent, fork.parent);
        assert_eq!(reopened.get_task("peer-fork").unwrap().parent, fork.parent);
        assert!(reopened.get_task("source").is_some());
    }

    #[test]
    fn legacy_existing_fork_attach_failure_preserves_the_committed_row() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let fork = fork_link();
        let mut discovered = fork.clone();
        discovered.parent = None;
        discovered.title = "Renamed".into();
        store.materialize_discovered_task(discovered).unwrap();
        store
            .try_upsert_task(RuntimeTaskLink::new_pending(
                "source".into(),
                "/workspace".into(),
                "Source".into(),
            ))
            .unwrap();
        let original = fs::read(&path).unwrap();

        let failure = store
            .try_insert_legacy_fork_task(fork.clone(), |_| {
                assert!(store.get_task("fork").unwrap().parent.is_none());
                Err(io::Error::other("Write failed before replacement"))
            })
            .unwrap_err();
        assert!(!RuntimeWorkStore::fork_insert_may_have_committed(&failure));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(store.get_task("fork").unwrap().parent.is_none());

        let uncertain = std::thread::scope(|scope| {
            store
                .try_insert_legacy_fork_task(fork.clone(), |payload| {
                    assert!(store.get_task("fork").unwrap().parent.is_none());
                    let (updated, visible) = std::sync::mpsc::channel();
                    let writer = store.clone();
                    scope.spawn(move || {
                        writer
                            .update_task("source", |task| {
                                task.title = "Updated source".into();
                                updated.send(()).unwrap();
                            })
                            .unwrap();
                    });
                    visible
                        .recv_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                    store.write_staged_fork_payload(payload, |_| {
                        Err(io::Error::other("Unconfirmed parent directory sync"))
                    })
                })
                .unwrap_err()
        });
        assert!(RuntimeWorkStore::fork_insert_may_have_committed(&uncertain));
        assert_eq!(
            RuntimeWorkStore::new(path.clone())
                .get_task("source")
                .unwrap()
                .title,
            "Updated source"
        );
        let recovered = store.try_insert_fork_task(fork.clone()).unwrap();
        assert_eq!(recovered.title, "Renamed");
        assert_eq!(recovered.parent, fork.parent);
        assert_eq!(
            RuntimeWorkStore::new(path).get_task("fork").unwrap().parent,
            fork.parent
        );
    }

    #[test]
    fn post_replacement_failure_does_not_permit_native_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let failure = store
            .try_insert_legacy_fork_task(fork_link(), |payload| {
                store.write_staged_fork_payload(payload, |_| {
                    Err(io::Error::other("Unconfirmed parent directory sync"))
                })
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
