use super::*;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
pub(super) struct RoleChildKey {
    user: i64,
    device: String,
    root: String,
    parent: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct DeletedRoleAttempt {
    key: RoleChildKey,
    attempt: u64,
}

impl DeletedRoleAttempt {
    fn from_task(task: &RuntimeTaskLink) -> Option<Self> {
        let key = RoleChildKey::from_task(task)?;
        if task.ephemeral
            || task.runtime_handle["origin"]["type"] != "stand_in_task"
            || task.runtime_handle["executionRequest"]["user_id"] != key.user
        {
            return None;
        }
        let attempt = task.runtime_handle["executionRequest"]["standInDelegation"]["attempt"]
            .as_u64()
            .unwrap_or(0);
        Some(Self { key, attempt })
    }
}

impl RoleChildKey {
    fn new(user: i64, device: &str, root: &str, parent: &str) -> Self {
        Self {
            user,
            device: device.to_owned(),
            root: root.to_owned(),
            parent: parent.to_owned(),
        }
    }

    pub(super) fn position(task: &RuntimeTaskLink) -> Option<(Self, i64)> {
        Some((Self::from_task(task)?, task.updated_at))
    }

    fn from_task(task: &RuntimeTaskLink) -> Option<Self> {
        let origin = &task.runtime_handle["origin"];
        Some(Self::new(
            origin["userId"].as_i64()?,
            origin["deviceId"].as_str()?,
            origin["roleDelegation"]["root"].as_str()?,
            origin["sourceTaskId"].as_str()?,
        ))
    }
}

impl RuntimeWorkIndex {
    pub(super) fn snapshot_deleted_role_attempt(&mut self, task: &RuntimeTaskLink) {
        let Some(deleted) = DeletedRoleAttempt::from_task(task) else {
            return;
        };
        if self
            .deleted_role_attempts
            .get(&task.local_task_id)
            .is_some_and(|previous| {
                previous.key == deleted.key && previous.attempt > deleted.attempt
            })
        {
            return;
        }
        self.deleted_role_attempts
            .insert(task.local_task_id.clone(), deleted);
    }

    pub(super) fn matches_deleted_role_attempt(&self, task: &RuntimeTaskLink) -> bool {
        self.deleted_role_attempts
            .get(&task.local_task_id)
            .is_some_and(|previous| {
                DeletedRoleAttempt::from_task(task).is_some_and(|deleted| {
                    previous.key == deleted.key && previous.attempt == deleted.attempt
                })
            })
    }

    pub(super) fn remove_deleted_role_attempt(&mut self, task: &RuntimeTaskLink) -> bool {
        self.matches_deleted_role_attempt(task)
            && self
                .deleted_role_attempts
                .remove(&task.local_task_id)
                .is_some()
    }
}

impl RuntimeWorkStore {
    /// Role deletion evidence retains its execution identity beyond the UI tombstone TTL.
    pub(in crate::runtime_work) fn deleted_role_attempt(
        &self,
        id: &str,
        user: i64,
        device: &str,
        root: &str,
        parent: &str,
        attempt: u64,
    ) -> bool {
        self.refresh_index_from_disk_if_changed();
        self.index.lock().is_ok_and(|index| {
            index.deleted_role_attempts.get(id).is_some_and(|deleted| {
                deleted.attempt == attempt
                    && deleted.key == RoleChildKey::new(user, device, root, parent)
            })
        })
    }

    pub(in crate::runtime_work) fn role_history_task_batch(
        &self,
        user: i64,
        device: &str,
        root: &str,
        parent: &str,
        cursor: &str,
        limit: usize,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        let mut page: Vec<_> = index
            .role_children
            .ids_after(&RoleChildKey::new(user, device, root, parent), cursor)
            .take(limit)
            .filter_map(|id| index.tasks.get(id).map(RuntimeTaskLink::list_summary))
            .collect();
        if parent > cursor {
            if let Some(task) = index.tasks.get(parent) {
                if let Err(position) =
                    page.binary_search_by(|task| task.local_task_id.as_str().cmp(parent))
                {
                    if position < limit {
                        page.insert(position, task.list_summary());
                        page.truncate(limit);
                    }
                }
            }
        }
        page
    }

    pub(in crate::runtime_work) fn role_history_search_batch(
        &self,
        user: i64,
        device: &str,
        root: &str,
        parent: &str,
        after: Option<(i64, &str)>,
        limit: usize,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .role_children
            .recent_ids_after(&RoleChildKey::new(user, device, root, parent), after)
            .take(limit)
            .filter_map(|id| {
                index
                    .tasks
                    .get(id)
                    .map(RuntimeTaskLink::context_search_summary)
            })
            .collect()
    }

    /// All parents in a bounded delegation group are adjacent in the existing child index.
    pub(in crate::runtime_work) fn role_group_summaries(
        &self,
        user: i64,
        device: &str,
        root: &str,
    ) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        let start = RoleChildKey::new(user, device, root, "");
        let mut tasks: Vec<_> = index
            .role_children
            .ids_starting_at(start, |key| {
                key.user == user && key.device == device && key.root == root
            })
            .filter_map(|id| index.tasks.get(id))
            .filter(|task| task.status != "archived")
            .collect();
        tasks.sort_by_key(|task| Reverse(task.updated_at));
        tasks
            .into_iter()
            .map(RuntimeTaskLink::list_summary)
            .collect()
    }

    /// Project only the unarchived children of the requested role parent.
    pub(in crate::runtime_work) fn role_child_task_values<T>(
        &self,
        user: i64,
        device: &str,
        root: &str,
        parent: &str,
        project: impl Fn(&RuntimeTaskLink) -> Option<T>,
    ) -> Vec<T> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .role_children
            .ids(&RoleChildKey::new(user, device, root, parent))
            .filter_map(|id| index.tasks.get(id))
            .filter(|task| task.status != "archived")
            .filter_map(project)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn child(id: &str, user: i64, device: &str, root: &str, parent: &str) -> RuntimeTaskLink {
        RuntimeTaskLink {
            local_task_id: id.into(),
            runtime_handle: serde_json::json!({"origin":{
                "userId":user,"deviceId":device,"roleDelegation":{"root":root},"sourceTaskId":parent},
                "executionRequest":{"user_id":user}}),
            ..Default::default()
        }
    }

    #[test]
    fn delegation_search_follows_recency_within_one_branch_across_updates_and_reload() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("index.json");
        let sqlite = directory.path().join("tasks.sqlite");
        let store = RuntimeWorkStore::open_device(path.clone(), &sqlite, true);
        for (id, root, parent, updated_at) in [
            ("b", "root", "parent", 2),
            ("a", "root", "parent", 2),
            ("other-parent", "root", "other", 5),
            ("other-root", "other", "parent", 6),
        ] {
            let mut task = child(id, 7, "desktop", root, parent);
            task.updated_at = updated_at;
            store.try_upsert_task(task).unwrap();
        }
        let read = |store: &RuntimeWorkStore, after, limit| {
            store
                .role_history_search_batch(7, "desktop", "root", "parent", after, limit)
                .into_iter()
                .map(|task| task.local_task_id)
                .collect::<Vec<_>>()
        };
        let reader = RuntimeWorkStore::open_device(path.clone(), &sqlite, false);
        assert_eq!(read(&reader, None, 1), ["a"]);
        assert_eq!(read(&reader, Some((2, "a")), 2), ["b"]);
        store
            .update_task("b", |task| {
                task.updated_at = 3;
                task.title = "Updated child".into();
            })
            .unwrap();
        assert_eq!(read(&reader, None, 2), ["b", "a"]);
        store
            .update_task("b", |task| {
                task.runtime_handle["origin"]["sourceTaskId"] = serde_json::json!("other");
            })
            .unwrap();
        assert_eq!(read(&reader, None, 2), ["a"]);

        let reopened = RuntimeWorkStore::open_device(path, &sqlite, false);
        assert_eq!(read(&reopened, None, 2), ["a"]);
        store.delete_task("a").unwrap();
        assert!(read(&reopened, None, 2).is_empty());
    }

    #[test]
    fn deleted_role_attempt_outlives_tombstone_and_cannot_settle_another_attempt() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let mut role = child("child", 7, "desktop", "root", "parent");
        role.status = "archived".into();
        role.runtime_handle["origin"]["type"] = serde_json::json!("stand_in_task");
        role.runtime_handle["executionRequest"]["standInDelegation"] =
            serde_json::json!({"attempt":1});
        store.try_upsert_task(role.clone()).unwrap();
        store.mark_deleted_archived_link(&role).unwrap();
        store.delete_task("child").unwrap();
        let mut persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        persisted["deleted_archived_task_ids"]["child"] =
            Value::from(current_time_ms() - DELETED_ARCHIVED_TASK_ID_TTL_MS - 1);
        fs::write(&path, serde_json::to_vec(&persisted).unwrap()).unwrap();
        let reopened = RuntimeWorkStore::new(path.clone());
        let was_deleted = |store: &RuntimeWorkStore, user, device, root, parent, attempt| {
            store.deleted_role_attempt("child", user, device, root, parent, attempt)
        };
        assert!(!reopened.is_deleted_archived_task_id("child"));
        assert!(was_deleted(&reopened, 7, "desktop", "root", "parent", 1));
        assert!(!was_deleted(&reopened, 7, "desktop", "root", "parent", 2));
        assert!(!was_deleted(&reopened, 8, "desktop", "root", "parent", 1));
        assert!(!was_deleted(&reopened, 7, "remote", "root", "parent", 1));
        assert!(!was_deleted(&reopened, 7, "desktop", "other", "parent", 1));
        assert!(!was_deleted(&reopened, 7, "desktop", "root", "other", 1));

        role.status = "active".into();
        reopened.try_upsert_task(role.clone()).unwrap();
        assert!(!was_deleted(&reopened, 7, "desktop", "root", "parent", 1));
        role.status = "archived".into();
        reopened.mark_deleted_archived_link(&role).unwrap();
        reopened.unmark_deleted_archived_link(&role).unwrap();
        let reopened = RuntimeWorkStore::new(path);
        assert!(!was_deleted(&reopened, 7, "desktop", "root", "parent", 1));
    }

    #[test]
    fn role_child_lookup_tracks_updates_rekeys_and_persisted_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let ids = |store: &RuntimeWorkStore, user, device, root, parent| {
            store.role_child_task_values(user, device, root, parent, |task| {
                Some(task.local_task_id.clone())
            })
        };
        store.upsert_task(child("child", 7, "desktop", "root", "parent"));
        store.upsert_task(child("other-owner", 8, "desktop", "root", "parent"));
        store.upsert_task(child("other-device", 7, "remote", "root", "parent"));
        store.upsert_task(child("other-root", 7, "desktop", "unrelated", "parent"));
        store.upsert_task(child("other-parent", 7, "desktop", "root", "unrelated"));
        let mut archived = child("archived", 7, "desktop", "root", "parent");
        archived.status = "archived".into();
        store.upsert_task(archived);
        let group = || {
            let mut ids: Vec<_> = store
                .role_group_summaries(7, "desktop", "root")
                .into_iter()
                .map(|task| task.local_task_id)
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(group(), ["child", "other-parent"]);
        assert_eq!(ids(&store, 7, "desktop", "root", "parent"), ["child"]);
        store.update_task("child", |task| task.status = "archived".into());
        assert!(ids(&store, 7, "desktop", "root", "parent").is_empty());
        store.update_task_without_snapshot("child", |task| task.status = "active".into());
        assert_eq!(ids(&store, 7, "desktop", "root", "parent"), ["child"]);

        store.update_task("child", |task| {
            task.runtime_handle["origin"]["sourceTaskId"] = serde_json::json!("moved");
        });
        assert!(ids(&store, 7, "desktop", "root", "parent").is_empty());
        assert_eq!(ids(&store, 7, "desktop", "root", "moved"), ["child"]);
        store
            .try_update_task("child", |task| {
                task.runtime_handle["origin"]["roleDelegation"]["root"] =
                    serde_json::json!("new-root");
            })
            .unwrap()
            .unwrap();
        assert!(ids(&store, 7, "desktop", "root", "moved").is_empty());

        let reopened = RuntimeWorkStore::new(path);
        assert_eq!(ids(&reopened, 7, "desktop", "new-root", "moved"), ["child"]);
        assert_eq!(group(), ["other-parent"]);
        reopened
            .rekey_task_when("child", "renamed", |_| true, |_| {})
            .unwrap();
        assert_eq!(ids(&store, 7, "desktop", "new-root", "moved"), ["renamed"]);
        reopened.upsert_task(child("renamed", 9, "desktop", "root", "parent"));
        assert!(ids(&store, 7, "desktop", "new-root", "moved").is_empty());
        assert_eq!(ids(&store, 9, "desktop", "root", "parent"), ["renamed"]);
        reopened.delete_task("renamed").unwrap();
        assert!(ids(&store, 9, "desktop", "root", "parent").is_empty());
    }
}
