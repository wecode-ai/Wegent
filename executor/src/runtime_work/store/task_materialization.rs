use super::*;

impl RuntimeWorkStore {
    /// Adopt an authorized native conversation before mutating it, without replacing newer state.
    pub fn materialize_discovered_task(
        &self,
        link: RuntimeTaskLink,
    ) -> io::Result<Option<RuntimeTaskLink>> {
        self.refresh_index_from_disk_if_changed();
        {
            let index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
            if index
                .deleted_archived_task_ids
                .contains_key(&link.local_task_id)
            {
                return Ok(None);
            }
            if let Some(existing) = index.tasks.get(&link.local_task_id) {
                return Ok(Some(existing.clone()));
            }
        }
        // An absent row still needs serialized creation. Recheck after
        // admission in case another writer inserted or deleted it meanwhile.
        let mut current = None;
        let key = link.local_task_id.clone();
        self.change_index(
            |_| vec![key],
            |index| {
                if index
                    .deleted_archived_task_ids
                    .contains_key(&link.local_task_id)
                {
                    return Ok(false);
                }
                if let Some(existing) = index.tasks.get(&link.local_task_id) {
                    current = Some(existing.clone());
                    return Ok(false);
                }
                current = Some(link.clone());
                index.insert_task(link);
                Ok(true)
            },
        )?;
        Ok(current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn materialization_keeps_current_state_and_never_resurrects_a_deleted_conversation() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let link = RuntimeTaskLink::new_pending(
            "native-thread".into(),
            "/workspace".into(),
            "Native".into(),
        );
        assert!(store
            .materialize_discovered_task(link.clone())
            .unwrap()
            .is_some());
        assert_eq!(
            store.workspace_task_summaries("/workspace", |_| true).len(),
            1
        );
        store.update_task("native-thread", |task| task.status = "done".into());
        assert_eq!(
            store
                .materialize_discovered_task(link.clone())
                .unwrap()
                .unwrap()
                .status,
            "done"
        );
        store
            .mark_deleted_archived_task_ids([link.local_task_id.clone()])
            .unwrap();
        assert!(store.materialize_discovered_task(link).unwrap().is_none());
    }

    #[test]
    fn materialization_reads_existing_rows_without_a_writable_legacy_lock() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let store = RuntimeWorkStore::new(path.clone());
        let link =
            RuntimeTaskLink::new_pending("existing".into(), "/workspace".into(), "Existing".into());
        store.try_upsert_task(link.clone()).unwrap();
        let lock = persistence::index_writer_path(&path).unwrap();
        fs::remove_file(&lock).unwrap();
        fs::create_dir(&lock).unwrap();
        let mut stale = link;
        stale.title = "Stale".into();
        assert_eq!(
            store
                .materialize_discovered_task(stale)
                .unwrap()
                .unwrap()
                .title,
            "Existing"
        );
        let absent =
            RuntimeTaskLink::new_pending("absent".into(), "/workspace".into(), "Absent".into());
        assert!(store.materialize_discovered_task(absent).is_err());
        assert!(store.get_task("absent").is_none());
    }
}
