//! Persist a child admission before publishing it without rewriting unrelated tasks.
use super::super::handler::stand_in_task_results::{
    assistant_result_epoch, has_result_recipient, stand_in_result_command,
    stand_in_result_completion, ASSISTANT_RESULT_CHILD, ASSISTANT_RESULT_OUTPUT,
};
use super::super::stand_in_task_permissions::{
    assistant_child_parent, assistant_root_allows, assistant_scope_root, ASSISTANT_CHILD_CREATION,
    ASSISTANT_CHILD_INITIAL,
};
use super::*;
use crate::local::app_ipc::AppIpcError;
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(super) const ASSISTANT_CHILD_PROCESSED_RESULT: &str = "assistantChildProcessedResult";
pub(in crate::runtime_work) const ASSISTANT_EVIDENCE_OWNER: &str = "standInAssistantEvidenceOwner";

pub(in crate::runtime_work) fn assistant_evidence_owner(link: &RuntimeTaskLink) -> &str {
    link.runtime_handle[ASSISTANT_EVIDENCE_OWNER]
        .as_str()
        .unwrap_or(&link.local_task_id)
}

fn has_result_command(link: &RuntimeTaskLink, command: &str) -> bool {
    stand_in_result_completion(link).is_some_and(|(status, completed)| {
        command == stand_in_result_command(link, completed, status)
    })
}

pub(super) fn assistant_result_processed(link: &RuntimeTaskLink) -> bool {
    link.runtime_handle[ASSISTANT_CHILD_PROCESSED_RESULT]
        .as_str()
        .is_some_and(|command| has_result_command(link, command))
}

pub(super) fn assistant_start_owner(link: &RuntimeTaskLink) -> Option<i64> {
    if link.thread_id.is_some()
        || matches!(link.status.as_str(), "archived" | "cancelled" | "failed")
        || !link.runtime_handle[ASSISTANT_CHILD_INITIAL].is_object()
    {
        return None;
    }
    link.runtime_handle["origin"]["userId"].as_i64()
}

pub(super) fn pending_result(link: &RuntimeTaskLink) -> bool {
    let origin = &link.runtime_handle["origin"];
    let routed_elsewhere = link.runtime_handle[ASSISTANT_CHILD_CREATION] != true
        && origin["roleDelegation"].is_object()
        && origin["sourceDeviceId"].is_string()
        && origin["deviceId"].is_string()
        && origin["sourceDeviceId"] != origin["deviceId"];
    link.status != "archived"
        && link.interaction_status.is_none()
        && !(origin["type"] == "stand_in_schedule" && origin["memoryReview"] == true)
        && !routed_elsewhere
        && has_result_recipient(link)
        && stand_in_result_completion(link).is_some_and(|(status, completed)| {
            let receipt = &link.runtime_handle["standInResultReceipt"];
            let discarded = &link.runtime_handle["standInResultTargetDeleted"];
            if !receipt.is_string()
                && !discarded.is_string()
                && !link.runtime_handle[ASSISTANT_CHILD_PROCESSED_RESULT].is_string()
            {
                return true;
            }
            let command = stand_in_result_command(link, completed, status);
            *discarded != command
                && if link.runtime_handle[ASSISTANT_CHILD_CREATION] == true {
                    !assistant_result_processed(link)
                } else {
                    *receipt != command
                }
        })
}

impl RuntimeWorkIndex {
    pub(super) fn apply_assistant_result_consumption(&mut self, parent_id: &str) -> bool {
        let Some(parent) = self.tasks.get(parent_id) else {
            return false;
        };
        let request = &parent.runtime_handle["executionRequest"];
        let Some(id) = request[ASSISTANT_RESULT_CHILD].as_str() else {
            return false;
        };
        let Some(command) = request["runtime_command_id"].as_str() else {
            return false;
        };
        let Some(device) = parent.runtime_handle["origin"]["deviceId"].as_str() else {
            return false;
        };
        let Some(child) = self.tasks.get(id) else {
            return false;
        };
        if stand_in_result_completion(parent).is_none()
            || parent.runtime_handle["standInResult"]["generation"]["commandId"] != command
            || child.runtime_handle[ASSISTANT_CHILD_PROCESSED_RESULT] == command
            || !has_result_command(child, command)
            || !super::super::stand_in_task_permissions::assistant_child_of(child, parent, device)
        {
            return false;
        }
        let id = id.to_owned();
        let command = command.to_owned();
        let previous = RoleChildKey::from_task(child);
        self.tasks.update(&id, |child| {
            let before = MetadataSnapshot::capture(child);
            child.runtime_handle[ASSISTANT_CHILD_PROCESSED_RESULT] = Value::String(command);
            before.advance(child);
        });
        self.update_role_child_task(&id, previous, None);
        self.pending_results.remove(&id);
        true
    }

    pub(super) fn update_assistant_task_indexes(&mut self, id: &str, previous_start: Option<i64>) {
        let link = self.tasks.get(id);
        let start = link.and_then(assistant_start_owner);
        if previous_start != start {
            if let Some(owner) = previous_start {
                if let Entry::Occupied(mut entry) = self.assistant_child_starts.entry(owner) {
                    entry.get_mut().remove(id);
                    if entry.get().is_empty() {
                        entry.remove();
                    }
                }
            }
            if let Some(owner) = start {
                self.assistant_child_starts
                    .entry(owner)
                    .or_default()
                    .insert(id.to_owned());
            }
        }
        if link.is_some_and(pending_result) {
            self.pending_results.insert(id.to_owned());
        } else {
            self.pending_results.remove(id);
        }
    }
}

#[derive(Default)]
pub(super) struct AssistantAdmissions {
    ids: BTreeSet<String>,
    signature: Option<IndexFileSignature>,
    directory_view_invalid: bool,
}

impl AssistantAdmissions {
    pub(super) fn changed_on_disk(&self, index_path: &Path) -> bool {
        self.directory_view_invalid
            || self.signature != index_file_signature(&admission_dir(index_path))
    }

    pub(super) fn invalidate_directory_view(&mut self) {
        self.directory_view_invalid = true;
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) async fn stage_assistant_branch_result(
        &self,
        parent: &RuntimeTaskLink,
        child: &RuntimeTaskLink,
        receipt: &str,
    ) -> io::Result<()> {
        let Some((status, _)) = stand_in_result_completion(child) else {
            return Err(io::Error::other(
                "Child completion changed before recording its result",
            ));
        };
        let directory = assistant_result_directory(
            &self.index_path,
            assistant_evidence_owner(parent),
            &parent.local_task_id,
            &assistant_result_epoch(parent),
        );
        let path = directory.join(format!("{:x}.json", Sha256::digest(receipt.as_bytes())));
        let original = &child.runtime_handle[ASSISTANT_RESULT_OUTPUT];
        let legacy = &child.runtime_handle["standInResultTurns"][0];
        let output = original
            .get("text")
            .or_else(|| legacy.get("text"))
            .cloned()
            .unwrap_or(Value::Null);
        let evidence = serde_json::json!({
            "taskId": child.local_task_id, "resultId": receipt,
            "status": status, "errorCode": child.runtime_handle["standInResult"]["errorCode"],
            "conclusion": output, "epoch": original["epoch"],
            "owner": assistant_evidence_owner(child),
        });
        tokio::task::spawn_blocking(move || {
            if path.try_exists()? {
                return Ok(());
            }
            create_durable_directory(&directory)?;
            atomic_write_file(&path, &serde_json::to_vec(&evidence)?)
        })
        .await
        .map_err(io::Error::other)?
    }

    pub(in crate::runtime_work) fn assistant_branch_results(
        &self,
        owner: &str,
        task: &str,
        epoch: &str,
    ) -> io::Result<Vec<Value>> {
        let mut pending = vec![assistant_result_directory(
            &self.index_path,
            owner,
            task,
            epoch,
        )];
        let mut visited = HashSet::new();
        let mut receipts = HashSet::new();
        let mut results = Vec::new();
        while let Some(directory) = pending.pop() {
            if !visited.insert(directory.clone()) {
                continue;
            }
            let entries = match fs::read_dir(directory) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            for entry in entries {
                let entry = entry?;
                if entry.path().extension().and_then(|ext| ext.to_str()) != Some("json") {
                    continue;
                }
                let mut result: Value = serde_json::from_reader(fs::File::open(entry.path())?)?;
                let receipt = result["resultId"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("Stored assistant result has no receipt"))?;
                if !receipts.insert(receipt.to_owned()) {
                    continue;
                }
                if let (Some(owner), Some(task), Some(epoch)) = (
                    result["owner"].as_str(),
                    result["taskId"].as_str(),
                    result["epoch"].as_str(),
                ) {
                    pending.push(assistant_result_directory(
                        &self.index_path,
                        owner,
                        task,
                        epoch,
                    ));
                }
                if let Some(object) = result.as_object_mut() {
                    object.remove("epoch");
                    object.remove("owner");
                }
                results.push(result);
            }
        }
        Ok(results)
    }

    pub(super) fn remove_owned_assistant_evidence(&self, task: &RuntimeTaskLink) -> io::Result<()> {
        if assistant_evidence_owner(task) != task.local_task_id
            || (task.runtime_handle["origin"]["type"] != "stand_in_task"
                && !task.runtime_handle
                    [super::super::stand_in_task_permissions::ASSISTANT_CHILD_POLICY]
                    .is_object())
        {
            return Ok(());
        }
        match fs::remove_dir_all(assistant_evidence_directory(
            &self.index_path,
            &task.local_task_id,
        )) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    pub(super) fn lock_snapshot_publication(&self) -> io::Result<fs::File> {
        let lock = self.index_path.with_extension("snapshot.lock");
        let parent = lock
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        create_durable_directory(parent)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        FileExt::lock_exclusive(&file)?;
        Ok(file)
    }

    pub(super) fn include_peer_assistant_children(
        &self,
        index: &mut RuntimeWorkIndex,
        removed_task: Option<&str>,
    ) {
        let signature = index_file_signature(&self.index_path);
        if self
            .index_signature
            .lock()
            .is_ok_and(|saved| *saved == signature)
        {
            return;
        }
        // Another Runtime may have compacted a child while this writer was
        // preparing an unrelated change. Carry those committed children forward.
        let persisted = read_persisted_index_from_path(&self.index_path);
        for (id, task) in persisted.tasks {
            if removed_task == Some(id.as_str())
                || index.deleted_archived_task_ids.contains_key(&id)
            {
                continue;
            }
            if let Some(local) = index.tasks.get(&id) {
                let peer = &task.runtime_handle;
                let newer: Vec<_> = STAND_IN_FIELD_GROUPS
                    .iter()
                    .filter(|group| {
                        stand_in_field_revision(peer, group)
                            > stand_in_field_revision(&local.runtime_handle, group)
                    })
                    .collect();
                let lifecycle = "standInLifecycleRevision";
                let newer_lifecycle = peer[lifecycle].as_u64().unwrap_or_default()
                    > local.runtime_handle[lifecycle].as_u64().unwrap_or_default();
                if !newer.is_empty() || newer_lifecycle {
                    let mut local = local.clone();
                    let handle = local
                        .runtime_handle
                        .as_object_mut()
                        .expect("stand-in task metadata object");
                    for group in newer {
                        for &key in *group {
                            if let Some(value) = peer.get(key) {
                                handle.insert(key.into(), value.clone());
                            } else {
                                handle.remove(key);
                            }
                        }
                        handle
                            .entry("standInFieldRevisions")
                            .or_insert_with(|| serde_json::json!({}))[group[0]] =
                            serde_json::json!(stand_in_field_revision(peer, group));
                    }
                    if newer_lifecycle {
                        handle.insert(lifecycle.into(), peer[lifecycle].clone());
                        if task.archived {
                            local.status = "archived".into();
                            local.running = false;
                        } else {
                            if unavailable_stand_in_state(&local).is_some() {
                                local.status = "active".into();
                            }
                            if let Some(execution) = task.local_execution {
                                execution.restore(&mut local);
                            }
                        }
                    }
                    local.snapshot_revision =
                        Some(next_snapshot_revision(local.snapshot_revision.as_deref()));
                    index.insert_task(local);
                }
            } else if task.runtime_handle[ASSISTANT_CHILD_CREATION] == true {
                index.insert_task(task.into_runtime());
            }
        }
    }

    pub(crate) fn admit_assistant_child(
        &self,
        mut child: RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "permission_denied",
                "The parent task or its permissions changed during child creation",
            )
        };
        let write_failed =
            |error: io::Error| AppIpcError::new("runtime_task_save_failed", error.to_string());
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let origin = &child.runtime_handle["origin"];
        let parent_id = assistant_child_parent(&child).ok_or_else(denied)?;
        let root_id = assistant_scope_root(origin);
        let device = origin["deviceId"].as_str().ok_or_else(denied)?;
        let directory = admission_dir(&self.index_path);
        let (_write, _admission) = loop {
            self.refresh_task_from_disk(parent_id);
            if let Some(root) = root_id.filter(|root| *root != parent_id) {
                self.refresh_task_from_disk(root);
            }
            let write = self
                .write_lock
                .lock()
                .map_err(|_| write_failed(poisoned()))?;
            let publication = self.lock_snapshot_publication().map_err(write_failed)?;
            if self
                .index_signature
                .lock()
                .map_err(|_| write_failed(poisoned()))?
                .eq(&index_file_signature(&self.index_path))
            {
                break (write, publication);
            }
        };
        let mut index = self.index.lock().map_err(|_| write_failed(poisoned()))?;
        let path = admission_path(&self.index_path, &child.local_task_id);
        if index.tasks.contains_key(&child.local_task_id)
            || index
                .deleted_archived_task_ids
                .contains_key(&child.local_task_id)
            || path.try_exists().map_err(write_failed)?
            || compacted_admission_path(&self.index_path, &child.local_task_id)
                .try_exists()
                .map_err(write_failed)?
        {
            return Err(AppIpcError::new(
                "conflict",
                "Assistant child already exists",
            ));
        }
        let owner = index
            .tasks
            .get(parent_id)
            .filter(|parent| {
                super::super::stand_in_task_permissions::assistant_child_initial_authorized(
                    &child, parent, device,
                )
            })
            .map(assistant_evidence_owner)
            .ok_or_else(denied)?
            .to_owned();
        if let Some(root) = root_id {
            if !index
                .tasks
                .get(root)
                .is_some_and(|root| assistant_root_allows(&child, root, device))
            {
                return Err(denied());
            }
        }
        child.runtime_handle[ASSISTANT_EVIDENCE_OWNER] = Value::String(owner);
        let mut admissions = self
            .assistant_admissions
            .lock()
            .map_err(|_| write_failed(poisoned()))?;
        let was_current = !admissions.changed_on_disk(&self.index_path);
        index.advance_task_revision(&mut child);
        let data = serde_json::to_vec(&PersistedRuntimeTask::from_runtime(&child))
            .map_err(io::Error::from)
            .map_err(write_failed)?;
        create_durable_directory(&directory).map_err(write_failed)?;
        atomic_write_file(&path, &data).map_err(write_failed)?;
        admissions.ids.insert(child.local_task_id.clone());
        if was_current {
            admissions.signature = index_file_signature(&directory);
        } else {
            admissions.invalidate_directory_view();
        }
        self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&child));
        index.insert_task(child);
        drop(index);
        drop(admissions);
        drop(_admission);
        drop(_write);
        self.flush_stand_in();
        Ok(())
    }

    pub(super) fn refresh_assistant_admission(&self, id: &str) {
        // A keyed read must never scan a peer's pending admissions.
        if self
            .index
            .lock()
            .ok()
            .is_some_and(|index| index.tasks.contains_key(id))
        {
            return;
        }
        let Some(task) = fs::read(admission_path(&self.index_path, id))
            .ok()
            .and_then(|data| serde_json::from_slice::<PersistedRuntimeTask>(&data).ok())
            .filter(|task| task.local_task_id == id)
        else {
            return;
        };
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        if !index.tasks.contains_key(id) {
            if let Ok(mut state) = self.assistant_admissions.lock() {
                state.ids.insert(id.to_owned());
                index.insert_task(task.into_runtime());
            }
        }
    }

    pub(crate) fn can_start_assistant_child(&self, id: &str, device: &str) -> bool {
        let Some((parent, root)) = self
            .read_task(id, |child| {
                Some((
                    assistant_child_parent(child)?.to_owned(),
                    assistant_scope_root(&child.runtime_handle["origin"]).map(str::to_owned),
                ))
            })
            .flatten()
        else {
            return false;
        };
        self.refresh_task_from_disk(&parent);
        if let Some(root) = root.as_deref().filter(|root| *root != parent) {
            self.refresh_task_from_disk(root);
        }
        self.index.lock().ok().is_some_and(|index| {
            index
                .tasks
                .get(id)
                .zip(index.tasks.get(&parent))
                .is_some_and(|(child, parent)| {
                    super::super::stand_in_task_permissions::assistant_child_initial_authorized(
                        child, parent, device,
                    ) && root.as_deref().is_none_or(|root| {
                        index
                            .tasks
                            .get(root)
                            .is_some_and(|root| assistant_root_allows(child, root, device))
                    })
                })
        })
    }

    pub(crate) fn pending_assistant_child_starts(&self) -> BTreeMap<i64, BTreeSet<String>> {
        self.index
            .lock()
            .ok()
            .map(|index| index.assistant_child_starts.clone())
            .unwrap_or_default()
    }

    pub(in crate::runtime_work) fn pending_stand_in_result_tasks(&self) -> Vec<RuntimeTaskLink> {
        const BATCH_SIZE: usize = 32;
        self.refresh_index_state(false);
        let (Ok(index), Ok(mut cursor)) = (self.index.lock(), self.result_cursor.lock()) else {
            return Vec::new();
        };
        use std::ops::Bound::{Excluded, Unbounded};
        let from = cursor
            .as_ref()
            .map_or(Unbounded, |id| Excluded(id.as_str()));
        let mut ids = index.pending_results.range::<str, _>((from, Unbounded));
        let tasks: Vec<_> = ids
            .by_ref()
            .take(BATCH_SIZE)
            .filter_map(|id| index.tasks.get(id).map(RuntimeTaskLink::list_summary))
            .collect();
        *cursor = if ids.next().is_some() {
            tasks.last().map(|task| task.local_task_id.clone())
        } else {
            None
        };
        tasks
    }

    pub(in crate::runtime_work) fn assistant_result_receipt(&self, child: &str) -> Option<String> {
        fs::read_to_string(assistant_receipt_path(&self.index_path, child)).ok()
    }

    pub(in crate::runtime_work) fn assistant_result_parent_deleted(&self, parent: &str) -> bool {
        self.index.lock().is_ok_and(|index| {
            !index.tasks.contains_key(parent)
                && index
                    .deleted_archived_task_ids
                    .get(parent)
                    .is_some_and(|at| valid_archive_tombstone(parent, *at, current_time_ms()))
        })
    }

    pub(in crate::runtime_work) fn discard_assistant_results(
        &self,
        results: Vec<(String, String)>,
    ) {
        let mut changed = false;
        for (child, command) in results {
            self.update_task_with_persistence(
                &child,
                |link| {
                    if has_result_command(link, &command) {
                        link.runtime_handle["standInResultTargetDeleted"] = Value::String(command);
                        changed = true;
                    }
                },
                false,
                false,
                |_| (),
            );
        }
        if changed {
            self.persist_current_index();
        }
    }

    pub(in crate::runtime_work) fn record_assistant_result_receipt(
        &self,
        child: &str,
        command: &str,
        already_durable: bool,
    ) -> io::Result<bool> {
        self.refresh_task_from_disk(child);
        if !self
            .read_loaded_task(child, |link| {
                link.runtime_handle[ASSISTANT_CHILD_CREATION] == true
                    && has_result_command(link, command)
            })
            .unwrap_or(false)
        {
            return Ok(false);
        }
        if !already_durable {
            let path = assistant_receipt_path(&self.index_path, child);
            create_durable_directory(path.parent().expect("result receipt directory"))?;
            atomic_write_file(&path, command.as_bytes())?;
        }
        let mut index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
        let Some(link) = index.tasks.get(child) else {
            return Ok(false);
        };
        if link.runtime_handle[ASSISTANT_CHILD_CREATION] != true
            || !has_result_command(link, command)
        {
            return Ok(false);
        }
        index.tasks.update(child, |link| {
            link.runtime_handle["standInResultReceipt"] = Value::String(command.to_owned());
        });
        Ok(true)
    }

    pub(super) fn admissions_in_snapshot(&self, index: &RuntimeWorkIndex) -> Vec<String> {
        self.assistant_admissions
            .lock()
            .ok()
            .map(|admissions| {
                admissions
                    .ids
                    .iter()
                    .filter(|id| index.tasks.contains_key(id.as_str()))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    // A reader can discover another admission while the snapshot is being synced.
    // Compact only those records included in that exact snapshot. The caller
    // holds the cross-Runtime snapshot publication lock.
    pub(super) fn compact_assistant_admissions(&self, included: Vec<String>) {
        if included.is_empty() {
            return;
        }
        let Ok(mut admissions) = self.assistant_admissions.lock() else {
            return;
        };
        let directory = admission_dir(&self.index_path);
        let was_current = !admissions.changed_on_disk(&self.index_path);
        let removed: Vec<_> = included
            .into_iter()
            .filter(|id| compact_admission_record(&self.index_path, id).is_ok())
            .collect();
        if persistence::sync_parent_directory(&admission_dir(&self.index_path)).is_ok() {
            for id in removed {
                admissions.ids.remove(&id);
            }
            if was_current {
                admissions.signature = index_file_signature(&directory);
            } else {
                admissions.invalidate_directory_view();
            }
        }
    }

    pub(super) fn ensure_assistant_admission_compacted(&self, id: &str) -> Option<()> {
        if self.assistant_admissions.lock().ok()?.ids.contains(id) {
            self.persist_current_index();
        }
        (!self.assistant_admissions.lock().ok()?.ids.contains(id)).then_some(())
    }
}

pub(super) fn restore_assistant_admissions(
    index_path: &Path,
    index: &mut RuntimeWorkIndex,
) -> AssistantAdmissions {
    let mut admissions = AssistantAdmissions {
        signature: index_file_signature(&admission_dir(index_path)),
        ..Default::default()
    };
    let Ok(entries) = fs::read_dir(admission_dir(index_path)) else {
        return admissions;
    };
    for file in entries.flatten().map(|entry| entry.path()) {
        if file.extension().and_then(|suffix| suffix.to_str()) != Some("json") {
            continue;
        }
        let Some(task) = fs::read(&file)
            .ok()
            .and_then(|data| serde_json::from_slice::<PersistedRuntimeTask>(&data).ok())
            .filter(|task| file == admission_path(index_path, &task.local_task_id))
        else {
            crate::logging::log_executor_event(
                "Invalid assistant task admission record",
                &[("path", file.display().to_string())],
            );
            continue;
        };
        admissions.ids.insert(task.local_task_id.clone());
        if !index.tasks.contains_key(&task.local_task_id) {
            index.insert_task(task.into_runtime());
        }
    }
    admissions
}

fn admission_dir(index_path: &Path) -> PathBuf {
    index_path.with_extension("assistant-admissions")
}

fn admission_path(index_path: &Path, id: &str) -> PathBuf {
    admission_dir(index_path).join(format!("{:x}.json", Sha256::digest(id.as_bytes())))
}

fn compacted_admission_path(index_path: &Path, id: &str) -> PathBuf {
    index_path
        .with_extension("assistant-creation-claims")
        .join(format!("{:x}", Sha256::digest(id.as_bytes())))
}

fn create_durable_directory(directory: &Path) -> io::Result<()> {
    if !directory.is_dir() {
        fs::create_dir_all(directory)?;
        persistence::sync_parent_directory(
            directory
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
    }
    Ok(())
}

fn compact_admission_record(index_path: &Path, id: &str) -> io::Result<()> {
    // Keep the task identity reserved across index compaction and journal eviction.
    let claim = compacted_admission_path(index_path, id);
    if !claim.try_exists()? {
        create_durable_directory(claim.parent().expect("creation claim directory"))?;
        atomic_write_file(&claim, b"")?;
    }
    match fs::remove_file(admission_path(index_path, id)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn assistant_receipt_path(index_path: &Path, id: &str) -> PathBuf {
    index_path
        .with_extension("assistant-result-receipts")
        .join(format!("{:x}", Sha256::digest(id.as_bytes())))
}

fn assistant_evidence_directory(index_path: &Path, owner: &str) -> PathBuf {
    index_path
        .with_extension("assistant-result-evidence")
        .join(format!("{:x}", Sha256::digest(owner.as_bytes())))
}

fn assistant_result_directory(index_path: &Path, owner: &str, task: &str, epoch: &str) -> PathBuf {
    assistant_evidence_directory(index_path, owner).join(format!(
        "{:x}",
        Sha256::digest(serde_json::json!([task, epoch]).to_string())
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn delegated_task(id: &str, source: &str) -> RuntimeTaskLink {
        let mut task = RuntimeTaskLink::new_pending(id.into(), "/tmp/workspace".into(), id.into());
        task.runtime_handle = json!({
            "origin": {"type":"stand_in_task","initiatedBy":"stand_in","standInId":"@primary",
                "userId":7,"deviceId":"cloud","sourceTaskId":source},
            "executionRequest": {"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":source}},
            "taskPermissions":{"permissionMode":"full-access","commandApproval":"automatic"},
            "assistantChildCreation":true
        });
        task
    }

    #[tokio::test]
    async fn downgrade_while_child_is_preparing_denies_admission() {
        let dir = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(dir.path().join("index.json"));
        store.upsert_task(delegated_task("parent", "owner"));
        let child = delegated_task("child", "parent");
        let (continue_creation, prepared) = tokio::sync::oneshot::channel();
        let creating = tokio::spawn({
            let store = store.clone();
            async move {
                prepared.await.unwrap();
                store.admit_assistant_child(child)
            }
        });
        store
            .try_update_task("parent", |parent| {
                parent.runtime_handle["taskPermissions"] = json!({"permissionMode":"read-only"});
            })
            .unwrap()
            .unwrap();
        continue_creation.send(()).unwrap();
        assert_eq!(
            creating.await.unwrap().unwrap_err().code,
            "permission_denied"
        );
        assert!(store.get_task("child").is_none());
        assert!(!admission_path(store.index_path(), "child").exists());
    }

    #[test]
    fn keyed_assistant_child_read_only_loads_the_requested_peer_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let writer = RuntimeWorkStore::new(path.clone());
        writer.upsert_task(delegated_task("parent", "owner"));
        let reader = RuntimeWorkStore::new(path);
        writer
            .admit_assistant_child(delegated_task("first", "parent"))
            .unwrap();
        writer
            .admit_assistant_child(delegated_task("second", "parent"))
            .unwrap();
        assert!(reader.get_task("first").is_some());
        assert!(reader.read_loaded_task("second", |_| ()).is_none());
        assert!(reader.get_task("second").is_some());

        let peer = RuntimeWorkStore::new(writer.index_path().to_path_buf());
        writer
            .admit_assistant_child(delegated_task("third", "parent"))
            .unwrap();
        peer.admit_assistant_child(delegated_task("fourth", "parent"))
            .unwrap();
        assert!(peer.read_loaded_task("third", |_| ()).is_none());
        peer.refresh_index_from_disk_if_changed();
        assert!(peer.read_loaded_task("third", |_| ()).is_some());
    }

    #[test]
    fn child_admissions_recover_without_rewriting_index_and_compact_before_removal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        store.upsert_task(delegated_task("parent", "owner"));
        let peer = RuntimeWorkStore::new(path.clone());
        assert!(peer.get_task("child").is_none());
        let before = fs::read(&path).unwrap();
        store
            .admit_assistant_child(delegated_task("child", "parent"))
            .unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(peer.get_task("child").is_some());
        let reopened = RuntimeWorkStore::new(path.clone());
        let child = reopened.get_task("child").unwrap();
        assert_eq!(
            child.runtime_handle["taskPermissions"]["commandApproval"],
            "automatic"
        );
        assert_eq!(child.runtime_handle["assistantChildCreation"], true);
        reopened.delete_task("child").unwrap();
        let reopened = RuntimeWorkStore::new(path);
        assert!(reopened.get_task("child").is_none());
        assert_eq!(
            reopened
                .admit_assistant_child(delegated_task("child", "parent"))
                .unwrap_err()
                .code,
            "conflict"
        );
        assert!(peer.get_task("child").is_none());
    }

    #[test]
    fn assistant_child_compaction_survives_an_unrelated_stale_peer_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let writer = RuntimeWorkStore::new(path.clone());
        writer.upsert_task(delegated_task("parent", "owner"));
        let peer = RuntimeWorkStore::new(path.clone());
        writer
            .admit_assistant_child(delegated_task("child", "parent"))
            .unwrap();
        writer.persist_current_index();
        assert!(!admission_path(&path, "child").exists());
        assert!(peer.read_loaded_task("child", |_| ()).is_none());
        peer.persist_current_index();
        assert!(RuntimeWorkStore::new(path).get_task("child").is_some());
    }

    #[test]
    fn assistant_child_peer_publication_preserves_committed_downgrade_and_archive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let writer = RuntimeWorkStore::new(path.clone());
        writer.upsert_task(delegated_task("parent", "owner"));
        writer
            .admit_assistant_child(delegated_task("existing", "parent"))
            .unwrap();
        writer.persist_current_index();
        let peer = RuntimeWorkStore::new(path.clone());
        {
            let mut index = peer.index.lock().unwrap();
            index.tasks.update("parent", |task| {
                let before = MetadataSnapshot::capture(task);
                task.title = "unrelated task edit".into();
                before.advance(task);
            });
        }
        writer
            .try_update_task("parent", |task| {
                task.runtime_handle["taskPermissions"] =
                    json!({"permissionMode":"full-access","commandApproval":"manual"});
            })
            .unwrap()
            .unwrap();
        writer
            .try_update_task("existing", |task| task.status = "archived".into())
            .unwrap()
            .unwrap();
        peer.persist_current_index();
        let latest = RuntimeWorkStore::new(path);
        let parent = latest.get_task("parent").unwrap();
        assert_eq!(parent.title, "unrelated task edit");
        assert_eq!(
            parent.runtime_handle["taskPermissions"]["commandApproval"],
            "manual"
        );
        assert_eq!(latest.get_task("existing").unwrap().status, "archived");
        assert_eq!(
            latest
                .admit_assistant_child(delegated_task("stale-child", "parent"))
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
}
