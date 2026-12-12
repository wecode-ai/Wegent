use super::*;

#[derive(Debug)]
struct ForkIdentityConflict(&'static str);

impl std::fmt::Display for ForkIdentityConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for ForkIdentityConflict {}

// The writer lock outlives this reservation, including write errors and unwinds.
struct StagedTaskWrite<'a>(&'a RuntimeWorkStore);

impl Drop for StagedTaskWrite<'_> {
    fn drop(&mut self) {
        let cleanup_deferred = self.0.index.lock().is_ok_and(|mut index| {
            index.staged_task = None;
            std::mem::take(&mut index.worktree_cleanup_deferred)
        });
        if let Ok(mut file) = self.0.index_file.lock() {
            file.staged_signature = None;
            #[cfg(windows)]
            {
                file.staged_file_id = None;
            }
        }
        if cleanup_deferred {
            self.0.deferred_worktree_cleanup.notify_one();
        }
    }
}

enum LegacyTaskWrite {
    Fork,
    Admission,
}

fn same_fork(current: &RuntimeTaskLink, link: &RuntimeTaskLink) -> bool {
    current.thread_id == link.thread_id
        && current.runtime.eq_ignore_ascii_case(&link.runtime)
        && (current.parent.is_none()
            || current.parent == link.parent
            || current
                .parent
                .as_ref()
                .zip(link.parent.as_ref())
                .is_some_and(|(current, next)| {
                    let operations_match = current["forkOperationId"]
                        .as_str()
                        .zip(next["forkOperationId"].as_str())
                        .is_none_or(|(current, next)| current == next);
                    operations_match
                        && ["threadId", "lastTurnId"].iter().all(|key| {
                            current[*key]
                                .as_str()
                                .is_some_and(|id| !id.is_empty() && next[*key].as_str() == Some(id))
                        })
                }))
}

fn fill_fork_metadata(current: &mut RuntimeTaskLink, link: &RuntimeTaskLink) {
    match &mut current.parent {
        Some(parent) if parent.get("forkOperationId").is_none() => {
            if let Some(operation) = link
                .parent
                .as_ref()
                .and_then(|parent| parent.get("forkOperationId"))
            {
                parent["forkOperationId"] = operation.clone();
            }
        }
        None => current.parent = link.parent.clone(),
        Some(_) => {}
    }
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
    io::Error::new(
        io::ErrorKind::AlreadyExists,
        ForkIdentityConflict("Fork task identity conflict"),
    )
}

/// Resolve the current child key under the index writer lock. Transcript sync
/// can change the task ID without changing the native child or fork parent.
fn resolve_fork_task(index: &RuntimeWorkIndex, link: &mut RuntimeTaskLink) -> io::Result<bool> {
    let child_id = link
        .thread_id
        .as_deref()
        .ok_or_else(fork_identity_conflict)?;
    let now = current_time_ms();
    if index.has_current_tombstone(child_id, now) {
        return Err(fork_identity_conflict());
    }
    if let Some(ids) = index.native_tasks.get(child_id) {
        if ids.len() != 1 {
            return Err(fork_identity_conflict());
        }
        link.local_task_id
            .clone_from(ids.first().expect("one native task"));
    }
    if index.has_current_tombstone(&link.local_task_id, now) {
        return Err(fork_identity_conflict());
    }
    match index.tasks.get(&link.local_task_id) {
        Some(current) if same_fork(current, link) => {
            let mut updated = current.clone();
            fill_fork_metadata(&mut updated, link);
            *link = updated;
            Ok(false)
        }
        Some(_) => Err(fork_identity_conflict()),
        None => Ok(true),
    }
}

fn archived_fork_cleanup_target<'a>(
    index: &'a RuntimeWorkIndex,
    original: &RuntimeTaskLink,
    completed_scope_matches: Option<&dyn Fn(&RuntimeTaskLink) -> bool>,
) -> io::Result<Option<&'a RuntimeTaskLink>> {
    let child = original
        .thread_id
        .as_deref()
        .ok_or_else(|| io::Error::other("Archived fork has no native child"))?;
    let Some(ids) = index.native_tasks.get(child) else {
        return Ok(None);
    };
    let current = (ids.len() == 1)
        .then(|| index.task_by_native_id(child))
        .flatten()
        .filter(|current| {
            current.status == "archived"
                && current.thread_id.as_deref() == Some(child)
                && current.parent == original.parent
                && completed_scope_matches.map_or_else(
                    || {
                        current.local_task_id != original.local_task_id
                            || original.snapshot_revision.is_none()
                            || current.snapshot_revision == original.snapshot_revision
                    },
                    |matches| matches(current),
                )
        });
    current.map(Some).ok_or_else(|| {
        io::Error::other(ForkIdentityConflict(
            "Archived fork task changed before cleanup could finish",
        ))
    })
}

fn archived_cleanup_target<'a>(
    index: &'a RuntimeWorkIndex,
    original: &RuntimeTaskLink,
) -> io::Result<Option<&'a RuntimeTaskLink>> {
    match index.tasks.get(&original.local_task_id) {
        Some(current)
            if current.thread_id == original.thread_id
                && current.status == original.status
                && current.snapshot_revision == original.snapshot_revision
                && current.parent == original.parent =>
        {
            Ok(Some(current))
        }
        None => Ok(None),
        Some(_) => Err(io::Error::other(ForkIdentityConflict(
            "Archived task changed before cleanup could finish",
        ))),
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn lock_fork_deletion_journal(path: &Path) -> io::Result<fs::File> {
        // The journal must remain writable when the index writer fails.
        persistence::lock_index_writer(path)
    }

    pub(in crate::runtime_work) fn archived_fork_deletion_target_matches(
        &self,
        task_id: &str,
        child_id: &str,
        parent: &Value,
        revision: Option<&str>,
    ) -> io::Result<bool> {
        let matches = |thread: Option<&str>,
                       archived: bool,
                       saved_parent: Option<&Value>,
                       saved_revision: Option<&str>| {
            thread == Some(child_id)
                && archived
                && saved_parent == Some(parent)
                && saved_revision == revision
        };
        self.read_durable_index(
            false,
            |index| {
                index.tasks.get(task_id).is_some_and(|task| {
                    matches(
                        task.thread_id.as_deref(),
                        task.status == "archived",
                        task.parent.as_ref(),
                        task.snapshot_revision.as_deref(),
                    )
                })
            },
            |persisted| {
                persisted.tasks.get(task_id).is_some_and(|task| {
                    matches(
                        task.thread_id.as_deref(),
                        task.archived,
                        task.parent.as_ref(),
                        task.snapshot_revision.as_deref(),
                    )
                })
            },
            |_| false,
        )
    }

    pub(in crate::runtime_work) fn is_fork_identity_conflict(error: &io::Error) -> bool {
        error
            .get_ref()
            .is_some_and(|source| source.is::<ForkIdentityConflict>())
    }

    /// Windows legacy index replacement must preserve existing readers. It cannot
    /// use the receipt's write-through move, so keep native recovery evidence.
    pub(in crate::runtime_work) fn fork_index_requires_child_receipt(&self) -> bool {
        cfg!(windows) && self.uses_legacy_storage()
    }

    /// Verify the persisted association without creating or resurrecting a task.
    pub(in crate::runtime_work) fn durable_fork_child(
        &self,
        child_id: &str,
        source_thread_id: &str,
        turn_id: &str,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        let matches_parent = |parent: Option<&Value>| {
            parent.is_some_and(|parent| {
                !source_thread_id.is_empty()
                    && !turn_id.is_empty()
                    && parent["threadId"] == source_thread_id
                    && parent["lastTurnId"] == turn_id
            })
        };
        let now = current_time_ms();
        self.read_durable_index(
            true,
            |index| {
                if index.has_current_tombstone(child_id, now) {
                    return None;
                }
                let ids = index.native_tasks.get(child_id)?;
                if ids.len() != 1 {
                    return None;
                }
                index
                    .tasks
                    .get(ids.first()?)
                    .filter(|task| {
                        task.thread_id.as_deref() == Some(child_id)
                            && task.runtime.eq_ignore_ascii_case("codex")
                            && !index.has_current_tombstone(&task.local_task_id, now)
                            && matches_parent(task.parent.as_ref())
                    })
                    .map(RuntimeTaskLink::list_summary)
            },
            |persisted| {
                let deleted = |id| {
                    persisted
                        .deleted_archived_task_ids
                        .get(id)
                        .is_some_and(|at| archived_task_tombstone_is_current(id, *at, now))
                };
                if deleted(child_id) {
                    return None;
                }
                let mut children = persisted
                    .tasks
                    .values()
                    .filter(|task| task.thread_id.as_deref() == Some(child_id));
                let task = children.next()?;
                (task.runtime.eq_ignore_ascii_case("codex")
                    && !deleted(&task.local_task_id)
                    && matches_parent(task.parent.as_ref())
                    && children.next().is_none())
                .then(|| task.clone().into_runtime().list_summary())
            },
            Option::is_some,
        )
    }

    pub(in crate::runtime_work) fn confirm_durable_fork_child(
        &self,
        child_id: &str,
        source_thread_id: &str,
        turn_id: &str,
    ) -> io::Result<bool> {
        self.durable_fork_child(child_id, source_thread_id, turn_id)
            .map(|task| task.is_some())
    }

    /// A deletion marker alone can precede native cleanup. Without a current
    /// tombstone, only a receipt that records completed cleanup can prove deletion.
    pub(in crate::runtime_work) fn confirm_deleted_fork_child(
        &self,
        child_id: &str,
    ) -> io::Result<bool> {
        self.durable_fork_child_absence(child_id, child_id, true)
    }

    pub(in crate::runtime_work) fn confirm_fork_child_absent(
        &self,
        child_id: &str,
    ) -> io::Result<bool> {
        self.durable_fork_child_absence(child_id, child_id, false)
    }

    fn durable_fork_child_absence(
        &self,
        local_id: &str,
        child_id: &str,
        require_tombstone: bool,
    ) -> io::Result<bool> {
        let now = current_time_ms();
        self.read_durable_index(
            false,
            |index| {
                (!require_tombstone || index.has_current_tombstone(child_id, now))
                    && !index.tasks.contains_key(local_id)
                    && !index.tasks.contains_key(child_id)
                    && !index.native_tasks.contains_key(child_id)
            },
            |persisted| {
                (!require_tombstone
                    || persisted
                        .deleted_archived_task_ids
                        .get(child_id)
                        .is_some_and(|at| archived_task_tombstone_is_current(child_id, *at, now)))
                    && !persisted.tasks.contains_key(local_id)
                    && !persisted.tasks.contains_key(child_id)
                    && !persisted
                        .tasks
                        .values()
                        .any(|task| task.thread_id.as_deref() == Some(child_id))
            },
            |deleted| *deleted,
        )
    }

    pub(in crate::runtime_work) fn verify_archived_fork_task_absent(
        &self,
        original: &RuntimeTaskLink,
    ) -> io::Result<()> {
        let id = &original.local_task_id;
        let child = original.thread_id.as_deref().unwrap_or(id);
        if self.durable_fork_child_absence(id, child, false)? {
            return Ok(());
        }
        Err(io::Error::other("Archived fork task is still indexed"))
    }

    pub(in crate::runtime_work) fn archived_fork_identity_absent(
        &self,
        local_id: &str,
        child_id: &str,
    ) -> io::Result<bool> {
        self.durable_fork_child_absence(local_id, child_id, false)
    }

    pub(in crate::runtime_work) fn current_archived_fork_cleanup_target(
        &self,
        original: &RuntimeTaskLink,
        has_intent: bool,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.refresh_index_from_disk_if_changed();
        let index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        let current = archived_fork_cleanup_target(&index, original, None)?;
        let now = current_time_ms();
        if !has_intent
            && current.is_some_and(|current| {
                !index.has_current_tombstone(&current.local_task_id, now)
                    && !current
                        .thread_id
                        .as_deref()
                        .is_some_and(|child| index.has_current_tombstone(child, now))
            })
        {
            return Err(io::Error::other("Archived fork deletion marker expired"));
        }
        Ok(current.cloned())
    }

    pub(in crate::runtime_work) fn unshared_archived_fork_worktree_paths(
        &self,
        original: &RuntimeTaskLink,
        sequence_task: &str,
        completed_scope: Option<(&[String], &dyn Fn(&RuntimeTaskLink) -> bool)>,
    ) -> io::Result<Option<Vec<String>>> {
        let original_paths;
        let (paths, scope_matches) = match completed_scope {
            Some((paths, matches)) => (paths, Some(matches)),
            None => {
                original_paths = original.associated_worktree_paths();
                (original_paths.as_slice(), None)
            }
        };
        self.refresh_index_from_disk_if_changed();
        let index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        let Some(current) = archived_fork_cleanup_target(&index, original, scope_matches)? else {
            return Ok(None);
        };
        if current.local_task_id != sequence_task && index.tasks.contains_key(sequence_task) {
            return Err(io::Error::other(ForkIdentityConflict(
                "Archived fork sequence now belongs to another task",
            )));
        }
        Ok(Some(
            paths
                .iter()
                .filter(|path| {
                    !index.workspace_has_other_worktree_task(path, &current.local_task_id)
                })
                .cloned()
                .collect(),
        ))
    }

    pub(in crate::runtime_work) fn finish_archived_task_deletion(
        &self,
        original: &RuntimeTaskLink,
    ) -> io::Result<()> {
        self.finish_archived_task_deletion_with(
            original,
            false,
            None,
            persistence::sync_parent_directory,
        )
    }

    // The caller must record completed native cleanup before removing the backlink.
    pub(in crate::runtime_work) fn finish_archived_fork_task_deletion(
        &self,
        original: &RuntimeTaskLink,
        completed_scope_matches: Option<&dyn Fn(&RuntimeTaskLink) -> bool>,
    ) -> io::Result<()> {
        self.finish_archived_task_deletion_with(
            original,
            true,
            completed_scope_matches,
            persistence::sync_parent_directory,
        )
    }

    #[cfg(test)]
    fn finish_archived_fork_task_deletion_with(
        &self,
        original: &RuntimeTaskLink,
        sync_parent: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        self.finish_archived_task_deletion_with(original, true, None, sync_parent)
    }

    fn finish_archived_task_deletion_with(
        &self,
        original: &RuntimeTaskLink,
        fork: bool,
        completed_scope_matches: Option<&dyn Fn(&RuntimeTaskLink) -> bool>,
        sync_parent: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let writer = self.write_lock.lock().map_err(|_| poisoned())?;
        let file_guard = self.lock_legacy_index_file()?;
        if self.sqlite.is_none() {
            self.refresh_index_with_write_lock(true);
            if !self.index_file.lock().map_err(|_| poisoned())?.readable {
                return Err(io::Error::other(
                    "Runtime task index is unreadable or unsupported",
                ));
            }
        } else if self.refresh_database_index() != Some(true) {
            return Err(io::Error::other("Runtime work SQLite reload failed"));
        }
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        let current = if fork {
            // Select and validate the current snapshot under the writer lock.
            archived_fork_cleanup_target(&index, original, completed_scope_matches)?
        } else {
            archived_cleanup_target(&index, original)?
        };
        let Some(current) = current else {
            drop(index);
            drop(file_guard);
            drop(writer);
            if fork {
                return self.verify_archived_fork_task_absent(original);
            }
            let id = &original.local_task_id;
            let absent = self.read_durable_index(
                false,
                |index| !index.tasks.contains_key(id),
                |persisted| !persisted.tasks.contains_key(id),
                |absent| *absent,
            )?;
            return if absent {
                Ok(())
            } else {
                Err(io::Error::other("Archived task is still indexed"))
            };
        };
        let id = current.local_task_id.clone();
        let legacy = self.sqlite.is_none();
        let payload = legacy
            .then(|| serialize_index_with_task_overlay(&mut index, None, Some(&id)))
            .transpose()?;
        let revision = index.tasks.revision();
        index.staged_task = Some(id.clone());
        drop(index);
        let _staged = StagedTaskWrite(self);
        if let Some(payload) = &payload {
            self.write_staged_task_payload(payload, sync_parent)?;
            let staged_signature = self
                .index_file
                .lock()
                .map_err(|_| poisoned())?
                .staged_signature;
            if staged_signature.is_none()
                || staged_signature != index_file_signature(&self.index_path)
            {
                return Err(persistence::uncertain_index_commit(io::Error::other(
                    "Runtime task index changed after replacement",
                )));
            }
        }
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        if !legacy {
            self.write_task_rows(index.tasks.get(&id), None)?;
        }
        let unchanged = index.tasks.revision() == revision;
        index.remove_task(&id);
        if legacy {
            index
                .workspace_last_unlinked
                .insert(task_unlink_key(&id), current_time_ms());
            *self.last_written_payload.lock().map_err(|_| poisoned())? = payload;
            let mut file = self.index_file.lock().map_err(|_| poisoned())?;
            file.signature = file.staged_signature;
            file.readable = true;
            file.persisted_task_revision = unchanged.then(|| index.tasks.revision());
            #[cfg(windows)]
            {
                file.persisted_file_id = file.staged_file_id.filter(|_| unchanged);
            }
        }
        Ok(())
    }

    /// Read committed metadata under the same guard used by index writers.
    /// Best-effort mutations can change the live index without replacing the
    /// disk snapshot. In that case, verify against the actual file.
    pub(super) fn read_durable_index<T>(
        &self,
        allow_missing_legacy_index: bool,
        read: impl FnOnce(&RuntimeWorkIndex) -> T,
        read_persisted: impl FnOnce(&PersistedRuntimeWorkIndex) -> T,
        found: impl FnOnce(&T) -> bool,
    ) -> io::Result<T> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _writer = self.write_lock.lock().map_err(|_| poisoned())?;
        if self.sqlite.is_some() {
            if self.refresh_database_index() != Some(true) {
                return Err(io::Error::other("Runtime work SQLite reload failed"));
            }
            return Ok(read(&*self.index.lock().map_err(|_| poisoned())?));
        }
        if self.persistence_unavailable {
            return Err(io::Error::other("Runtime work persistence is unavailable"));
        }
        let _file_guard = self.lock_legacy_index_file()?;
        self.refresh_index_with_write_lock(true);
        let committed = {
            let index = self.index.lock().map_err(|_| poisoned())?;
            let file = self.index_file.lock().map_err(|_| poisoned())?;
            (file.readable
                && file.signature.is_some()
                && file.signature == index_file_signature(&self.index_path)
                && file.persisted_task_revision == Some(index.tasks.revision())
                && legacy_proof_has_file_identity(&file, &self.index_path))
            .then(|| read(&index))
        };
        let result = match committed {
            Some(result) => result,
            None => {
                let persisted = match read_persisted_index_from_path(&self.index_path) {
                    Some(index) if index.version == INDEX_VERSION => index,
                    None if allow_missing_legacy_index
                        && fs::symlink_metadata(&self.index_path)
                            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound) =>
                    {
                        // Native recovery can recreate the first task row.
                        PersistedRuntimeWorkIndex::default()
                    }
                    _ => {
                        return Err(io::Error::other(
                            "Runtime task index is unreadable or unsupported",
                        ))
                    }
                };
                read_persisted(&persisted)
            }
        };
        if found(&result) {
            // A replacement may have been visible before its directory sync.
            persistence::sync_parent_directory(
                self.index_path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .unwrap_or(Path::new(".")),
            )?;
        }
        Ok(result)
    }

    pub(in crate::runtime_work) fn fork_insert_may_have_committed(error: &io::Error) -> bool {
        error
            .get_ref()
            .is_some_and(|source| source.is::<ForkIdentityConflict>())
            || persistence::index_commit_is_uncertain(error)
    }

    /// Publish a native fork only after its parent link is durable.
    pub(in crate::runtime_work) fn try_insert_fork_task(
        &self,
        mut link: RuntimeTaskLink,
    ) -> io::Result<RuntimeTaskLink> {
        if self.sqlite.is_none() {
            return self.try_insert_legacy_fork_task(link, |payload| {
                self.write_staged_task_payload(payload, persistence::sync_parent_directory)
            });
        }
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _writer = self.write_lock.lock().map_err(|_| poisoned())?;
        if self.refresh_database_index() != Some(true) {
            return Err(io::Error::other("Runtime work SQLite reload failed"));
        }
        let mut index = self.index.lock().map_err(|_| poisoned())?;
        let new_task = resolve_fork_task(&index, &mut link)?;
        index.advance_task_revision(&mut link);
        if new_task && link.status != "archived" && index.matches_deleted_role_attempt(&link) {
            self.change_sqlite_collection(&mut index, vec![link.local_task_id.clone()], |next| {
                next.insert_task(link.clone());
                Ok(true)
            })?;
        } else {
            self.write_task_rows(index.tasks.get(&link.local_task_id), Some(&link))?;
            index.replace_task(link.clone());
        }
        drop(index);
        drop(_writer);
        if new_task {
            self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&link));
            self.flush_stand_in();
        }
        Ok(link)
    }

    /// Persist the task row before accepting or scheduling a new turn.
    pub(in crate::runtime_work) fn try_admit_task(
        &self,
        link: RuntimeTaskLink,
    ) -> io::Result<RuntimeTaskLink> {
        if self.sqlite.is_some() {
            return self.try_upsert_task(link);
        }
        self.try_write_legacy_task(link, LegacyTaskWrite::Admission, |payload| {
            self.write_staged_task_payload(payload, persistence::sync_parent_directory)
        })
    }

    fn try_insert_legacy_fork_task(
        &self,
        link: RuntimeTaskLink,
        write: impl FnOnce(&[u8]) -> io::Result<()>,
    ) -> io::Result<RuntimeTaskLink> {
        self.try_write_legacy_task(link, LegacyTaskWrite::Fork, write)
    }

    fn try_write_legacy_task(
        &self,
        mut link: RuntimeTaskLink,
        mode: LegacyTaskWrite,
        write: impl FnOnce(&[u8]) -> io::Result<()>,
    ) -> io::Result<RuntimeTaskLink> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        let file_guard = self.lock_legacy_index_file()?;
        self.refresh_index_with_write_lock(true);
        let (payload, insert, staged_task_revision) = {
            let mut index = self.index.lock().map_err(|_| poisoned())?;
            if self.persistence_unavailable {
                return Err(io::Error::other("Runtime work persistence is unavailable"));
            }
            let insert = match mode {
                LegacyTaskWrite::Fork => resolve_fork_task(&index, &mut link)?,
                LegacyTaskWrite::Admission => true,
            };
            index.advance_task_revision(&mut link);
            // Preview removal of the matching role tombstone on admission.
            // The live index keeps it until the staged task is published.
            let role_tombstone = (matches!(mode, LegacyTaskWrite::Admission)
                && link.status != "archived"
                && index.matches_deleted_role_attempt(&link))
            .then(|| index.deleted_role_attempts.remove(&link.local_task_id))
            .flatten();
            // Other rows use cached encoding. Readers retain the committed
            // row and derived indexes while the staged write syncs.
            let payload = serialize_index_with_staged_task(&mut index, Some(&link));
            if let Some(role_tombstone) = role_tombstone {
                index
                    .deleted_role_attempts
                    .insert(link.local_task_id.clone(), role_tombstone);
            }
            let payload = payload?;
            index.staged_task = Some(link.local_task_id.clone());
            (payload, insert, index.tasks.revision())
        };
        let staged = StagedTaskWrite(self);
        let uncertain = match write(&payload) {
            Ok(()) => None,
            Err(error)
                if matches!(mode, LegacyTaskWrite::Fork)
                    && persistence::index_commit_is_uncertain(&error) =>
            {
                Some(error)
            }
            Err(error) => return Err(error),
        };
        let file = self
            .index_file
            .lock()
            .map_err(|_| persistence::uncertain_index_commit(poisoned()))?;
        let expected = file.staged_signature;
        #[cfg(windows)]
        let staged_file_id = file.staged_file_id;
        drop(file);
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
        let matches_snapshot = index.tasks.revision() == staged_task_revision;
        if insert {
            index.insert_task(link.clone());
        } else {
            index.replace_task(link.clone());
        }
        let persisted_task_revision = matches_snapshot.then(|| index.tasks.revision());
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
            #[cfg(windows)]
            staged_file_id: None,
            #[cfg(windows)]
            persisted_file_id: if uncertain.is_none()
                && expected == signature
                && persisted_task_revision.is_some()
            {
                staged_file_id
            } else {
                None
            },
            persisted_task_revision,
        };
        drop(staged);
        drop(file_guard);
        drop(write_guard);
        if let Some(error) = uncertain {
            return Err(error);
        }
        if insert {
            self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&link));
            self.flush_stand_in();
        }
        Ok(link)
    }

    fn write_staged_task_payload(
        &self,
        payload: &[u8],
        sync_parent: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        self.write_index_payload_with(
            payload,
            |temporary| {
                if let Ok(mut file) = self.index_file.lock() {
                    file.staged_signature = temporary
                        .metadata()
                        .ok()
                        .map(|metadata| index_metadata_signature(&metadata));
                    #[cfg(windows)]
                    {
                        file.staged_file_id = persistence::windows_open_file_id(temporary);
                    }
                }
            },
            sync_parent,
        )
    }
}

// Windows obtains identity only for the staged fork generation and its durable proof.
#[cfg(windows)]
fn legacy_proof_has_file_identity(file: &IndexFileState, path: &Path) -> bool {
    file.persisted_file_id
        .is_some_and(|expected| persistence::windows_file_id(path) == Some(expected))
}

#[cfg(not(windows))]
fn legacy_proof_has_file_identity(_: &IndexFileState, _: &Path) -> bool {
    // The Unix signature already includes identity.
    cfg!(unix)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    #[test]
    fn legacy_archive_finishes_only_after_the_index_writer_recovers() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let writer = persistence::index_writer_path(&path).unwrap();
        let store = RuntimeWorkStore::new(path.clone());
        let mut link = fork_link();
        link.parent = None;
        link.status = "archived".into();
        let link = store.try_upsert_task(link).unwrap();
        let id = &link.local_task_id;
        let before = fs::read(&path).unwrap();

        fs::remove_file(&writer).unwrap();
        fs::create_dir(&writer).unwrap();
        assert!(store.finish_archived_task_deletion(&link).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(store.get_task(id).is_some());

        fs::remove_dir(&writer).unwrap();
        store.finish_archived_task_deletion(&link).unwrap();
        assert!(RuntimeWorkStore::new(path).get_task(id).is_none());
    }

    fn fork_link() -> RuntimeTaskLink {
        let mut link =
            RuntimeTaskLink::new_pending("fork".into(), "/workspace".into(), "Fork".into());
        link.thread_id = Some("fork".into());
        link.parent =
            Some(serde_json::json!({"taskId":"source","threadId":"source","lastTurnId":"turn"}));
        link
    }

    #[test]
    fn archived_fork_retries_uncertain_removal_against_persisted_index() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        let mut archived = fork_link();
        archived.status = "archived".into();
        let archived = store.try_insert_fork_task(archived).unwrap();
        store.mark_deleted_archived_link(&archived).unwrap();

        let mut stale = archived.clone();
        stale.parent = None;
        assert!(store
            .finish_archived_fork_task_deletion(&stale, None)
            .is_err());

        let error = store
            .finish_archived_fork_task_deletion_with(&archived, |_| {
                Err(io::Error::other("directory sync failed"))
            })
            .unwrap_err();
        assert!(persistence::index_commit_is_uncertain(&error));
        let persisted = read_persisted_index_from_path(store.index_path()).unwrap();
        assert!(!persisted.tasks.contains_key("fork"));
        assert!(persisted.deleted_archived_task_ids.contains_key("fork"));

        store
            .finish_archived_fork_task_deletion(&archived, None)
            .unwrap();
        assert!(store.confirm_fork_child_absent("fork").unwrap());
    }

    #[test]
    fn archived_fork_finalization_follows_native_child_after_rekey() {
        for use_sqlite in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let json = root.path().join("index.json");
            let sqlite = root.path().join("tasks.sqlite");
            let open = || {
                if use_sqlite {
                    RuntimeWorkStore::open_device(json.clone(), &sqlite, true)
                } else {
                    RuntimeWorkStore::new(json.clone())
                }
            };
            let store = open();
            let mut archived = fork_link();
            archived.status = "archived".into();
            archived.managed_worktree_paths = vec!["/workspace".into(), "/worktree-private".into()];
            let archived = store.try_insert_fork_task(archived).unwrap();
            store.mark_deleted_archived_link(&archived).unwrap();
            let rekeyed = store
                .rekey_task_when("fork", "cloud-child", |_| true, |_| {})
                .unwrap()
                .unwrap();
            assert!(store.is_deleted_archived_task_id("fork"));
            assert!(!store.is_deleted_archived_task_id("cloud-child"));
            assert_eq!(
                store
                    .current_archived_fork_cleanup_target(&archived, false)
                    .unwrap()
                    .unwrap()
                    .local_task_id,
                rekeyed.local_task_id
            );
            store
                .try_upsert_task(RuntimeTaskLink::new_pending(
                    "shared-task".into(),
                    "/workspace".into(),
                    "Shared task".into(),
                ))
                .unwrap();
            assert_eq!(
                store
                    .unshared_archived_fork_worktree_paths(&archived, "fork", None)
                    .unwrap(),
                Some(vec!["/worktree-private".to_owned()]),
            );
            let mut unrelated = archived.clone();
            unrelated.parent = None;
            assert!(store
                .finish_archived_fork_task_deletion(&unrelated, None)
                .is_err());
            store
                .finish_archived_fork_task_deletion(&archived, None)
                .unwrap();
            let reopened = open();
            assert!(reopened.get_task("cloud-child").is_none());
            assert!(reopened.confirm_deleted_fork_child("fork").unwrap());
        }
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
        store.index.lock().unwrap().staged_task_waiter = Some(waiting);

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
                    assert!(store
                        .deferred_worktree_cleanup_ready()
                        .now_or_never()
                        .is_none());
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

        assert!(store
            .deferred_worktree_cleanup_ready()
            .now_or_never()
            .is_some());
        assert_eq!(
            store
                .with_reclaimable_worktree("unlinked", "/unlinked", false, |_| Ok(()))
                .unwrap(),
            Some(())
        );
        assert_eq!(
            store
                .with_reclaimable_worktree("source", "/workspace", false, |_| Ok(()))
                .unwrap(),
            None
        );
        assert!(store
            .deferred_worktree_cleanup_ready()
            .now_or_never()
            .is_none());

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
                    store.write_staged_task_payload(payload, |parent| {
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
                    store.write_staged_task_payload(payload, |parent| {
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
                            peer.try_admit_task(RuntimeTaskLink::new_pending(
                                "ordinary".into(),
                                "/workspace".into(),
                                "Ordinary task".into(),
                            ))
                            .unwrap();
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
        assert_eq!(
            reopened.get_task("ordinary").unwrap().title,
            "Ordinary task"
        );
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
                    store.write_staged_task_payload(payload, |_| {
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
                store.write_staged_task_payload(payload, |_| {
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
            assert!(!store
                .confirm_durable_fork_child("fork", "source", "turn")
                .unwrap());
            let result = store.try_insert_fork_task(fork.clone()).unwrap();
            assert_eq!(result.title, "Renamed");
            assert_eq!(result.parent, fork.parent);
            let mut other = fork.clone();
            other.thread_id = Some("other-thread".into());
            let conflict = store.try_insert_fork_task(other).unwrap_err();
            assert_eq!(conflict.kind(), io::ErrorKind::AlreadyExists);
            assert!(RuntimeWorkStore::fork_insert_may_have_committed(&conflict));
            // The caller's link still points to "fork". A second store has
            // already rekeyed that native child before the write transaction.
            let peer = RuntimeWorkStore::open_device(path.clone(), &database, false);
            peer.rekey_task_when("fork", "cloud-child", |_| true, |_| {})
                .unwrap()
                .unwrap();
            let mut replay = fork.clone();
            replay.parent.as_mut().unwrap()["taskId"] = serde_json::json!("cloud-source");
            let result = store.try_insert_fork_task(replay).unwrap();
            assert_eq!(result.local_task_id, "cloud-child");
            assert_eq!(result.parent, fork.parent);
            assert!(store.get_task("fork").is_none());
            let reopened = RuntimeWorkStore::open_device(path, &database, false);
            let result = reopened.get_task("cloud-child").unwrap();
            assert_eq!(result.title, "Renamed");
            assert_eq!(result.parent, fork.parent);
            assert!(reopened.get_task("fork").is_none());
            assert!(reopened
                .confirm_durable_fork_child("fork", "source", "turn")
                .unwrap());
            assert!(!reopened
                .confirm_durable_fork_child("fork", "source", "other-turn")
                .unwrap());
            reopened.mark_deleted_archived_link(&result).unwrap();
            assert!(!reopened.confirm_deleted_fork_child("fork").unwrap());
            assert!(!reopened
                .confirm_durable_fork_child("fork", "source", "turn")
                .unwrap());
            reopened.delete_task("cloud-child").unwrap();
            assert!(reopened.confirm_deleted_fork_child("fork").unwrap());
            assert!(reopened.try_insert_fork_task(fork).is_err());
        }
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn legacy_fork_proof_reuses_the_exact_index_and_rejects_unsaved_changes() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        store.try_insert_fork_task(fork_link()).unwrap();
        #[cfg(unix)]
        let identity_available = true;
        #[cfg(windows)]
        let identity_available = persistence::windows_file_id(store.index_path()).is_some();
        let (present, indexed) = store
            .read_durable_index(
                false,
                |index| (index.native_tasks.contains_key("fork"), true),
                |persisted| (persisted.tasks.contains_key("fork"), false),
                |(present, _)| *present,
            )
            .unwrap();
        assert!(present);
        assert_eq!(indexed, identity_available);

        let reopened = RuntimeWorkStore::new(store.index_path().to_path_buf());
        let indexed = reopened
            .read_durable_index(
                false,
                |index| index.native_tasks.contains_key("fork"),
                |_| false,
                |indexed| *indexed,
            )
            .unwrap();
        assert_eq!(indexed, identity_available);

        let other_fork = reopened
            .try_insert_fork_task(RuntimeTaskLink {
                local_task_id: "other-fork".into(),
                thread_id: Some("other-fork".into()),
                ..fork_link()
            })
            .unwrap();
        reopened.mark_deleted_archived_link(&other_fork).unwrap();
        let other_marker_is_indexed =
            |index: &RuntimeWorkIndex| index.has_current_tombstone("other-fork", current_time_ms());
        assert_eq!(
            reopened
                .read_durable_index(
                    false,
                    other_marker_is_indexed,
                    |_| false,
                    |indexed| *indexed,
                )
                .unwrap(),
            identity_available,
        );
        let indexed = store
            .read_durable_index(
                false,
                |index| index.native_tasks.contains_key("other-fork"),
                |_| false,
                |indexed| *indexed,
            )
            .unwrap();
        assert_eq!(indexed, identity_available);

        // A live row can change while the visible file signature is unchanged.
        store
            .index
            .lock()
            .unwrap()
            .tasks
            .get_mut("fork")
            .unwrap()
            .parent = Some(serde_json::json!({"threadId":"source","lastTurnId":"unsaved"}));
        assert!(!store
            .confirm_durable_fork_child("fork", "source", "unsaved")
            .unwrap());
        assert!(store
            .confirm_durable_fork_child("fork", "source", "turn")
            .unwrap());
    }
}
