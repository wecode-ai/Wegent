//! Persist a child admission before publishing it without rewriting unrelated tasks.
use super::*;
use crate::local::app_ipc::AppIpcError;
use sha2::{Digest, Sha256};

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
        let parent_id = origin["sourceTaskId"].as_str().ok_or_else(denied)?;
        let device = origin["deviceId"].as_str().ok_or_else(denied)?;
        self.refresh_task_from_disk(parent_id);
        let _write = self
            .write_lock
            .lock()
            .map_err(|_| write_failed(poisoned()))?;
        let mut index = self.index.lock().map_err(|_| write_failed(poisoned()))?;
        let allowed = index.tasks.get(parent_id).is_some_and(|parent| {
            super::super::stand_in_task_permissions::assistant_child_initial_authorized(
                &child, parent, device,
            )
        });
        if !allowed {
            return Err(denied());
        }
        let mut admissions = self
            .assistant_admissions
            .lock()
            .map_err(|_| write_failed(poisoned()))?;
        index.advance_task_revision(&mut child);
        let data = serde_json::to_vec(&PersistedRuntimeTask::from_runtime(&child))
            .map_err(io::Error::from)
            .map_err(write_failed)?;
        let directory = admission_dir(&self.index_path);
        if !directory.is_dir() {
            fs::create_dir_all(&directory).map_err(write_failed)?;
            let parent = directory
                .parent()
                .filter(|path| !path.as_os_str().is_empty());
            persistence::sync_parent_directory(parent.unwrap_or(Path::new(".")))
                .map_err(write_failed)?;
        }
        atomic_write_file(
            &admission_path(&self.index_path, &child.local_task_id),
            &data,
        )
        .map_err(write_failed)?;
        admissions.ids.insert(child.local_task_id.clone());
        // Publishing one record cannot establish the state of the whole
        // directory when another Runtime may also be admitting children.
        admissions.invalidate_directory_view();
        self.enqueue_stand_in(super::super::stand_in_telemetry::snapshot(&child));
        index.insert_task(child);
        drop(index);
        drop(admissions);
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
        let Some(parent) = self
            .read_task(id, |child| {
                child.runtime_handle["origin"]["sourceTaskId"]
                    .as_str()
                    .map(str::to_owned)
            })
            .flatten()
        else {
            return false;
        };
        self.refresh_task_from_disk(&parent);
        self.index.lock().ok().is_some_and(|index| {
            index
                .tasks
                .get(id)
                .zip(index.tasks.get(&parent))
                .is_some_and(|(child, parent)| {
                    super::super::stand_in_task_permissions::assistant_child_initial_authorized(
                        child, parent, device,
                    )
                })
        })
    }

    pub(crate) fn pending_assistant_child_starts(&self) -> Vec<String> {
        self.index
            .lock()
            .ok()
            .map(|index| {
                index
                    .tasks
                    .iter()
                    .filter(|(_, link)| {
                        link.thread_id.is_none()
                            && !matches!(link.status.as_str(), "archived" | "cancelled")
                            && link.runtime_handle
                                [super::super::stand_in_task_permissions::ASSISTANT_CHILD_INITIAL]
                                .is_object()
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    // The writer lock is held, and the snapshot already includes every pending
    // admission. An interrupted compaction can safely replay its records.
    pub(super) fn compact_assistant_admissions(&self) {
        let Ok(mut admissions) = self.assistant_admissions.lock() else {
            return;
        };
        if admissions.ids.is_empty() {
            return;
        }
        let removed: Vec<_> = admissions
            .ids
            .iter()
            .filter(
                |id| match fs::remove_file(admission_path(&self.index_path, id)) {
                    Ok(()) => true,
                    Err(error) => error.kind() == io::ErrorKind::NotFound,
                },
            )
            .cloned()
            .collect();
        if persistence::sync_parent_directory(&admission_dir(&self.index_path)).is_ok() {
            for id in removed {
                admissions.ids.remove(&id);
            }
            admissions.signature = index_file_signature(&admission_dir(&self.index_path));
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
        assert!(RuntimeWorkStore::new(path).get_task("child").is_none());
        assert!(peer.get_task("child").is_none());
    }
}
