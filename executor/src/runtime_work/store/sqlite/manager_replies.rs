// SPDX-License-Identifier: Apache-2.0

//! Keep durable continuation identities out of the shared Manager task handle.
use super::*;

pub(in crate::runtime_work::store) type ManagerReplies = BTreeMap<String, BTreeMap<i64, Reply>>;

#[derive(Clone, Serialize, Deserialize)]
pub(in crate::runtime_work::store) struct Reply {
    dispatch: String,
    parent: i64,
    subtask: String,
    stopped: bool,
}

pub(super) fn ensure(db: &Connection) -> io::Result<()> {
    if !table_exists(db, "runtime_work_manager_replies")? {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS runtime_work_manager_replies (
                task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
                    ON UPDATE CASCADE ON DELETE CASCADE,
                dispatch TEXT NOT NULL,
                parent INTEGER NOT NULL,
                execution INTEGER NOT NULL,
                subtask TEXT NOT NULL,
                stopped INTEGER NOT NULL,
                PRIMARY KEY(task_id, dispatch, parent, execution)
            ) STRICT, WITHOUT ROWID;",
        )
        .map_err(io::Error::other)?;
    }
    Ok(())
}

fn write(db: &Connection, task: &str, execution: i64, reply: &Reply) -> io::Result<()> {
    db.prepare_cached(
        "INSERT INTO runtime_work_manager_replies(task_id, dispatch, parent, execution, subtask, stopped)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(task_id, dispatch, parent, execution) DO UPDATE
         SET subtask=excluded.subtask, stopped=excluded.stopped",
    ).and_then(|mut statement| statement.execute(params![task, reply.dispatch, reply.parent, execution, reply.subtask, reply.stopped]))
        .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn import(db: &Connection, task: &str, replies: BTreeMap<i64, Reply>) -> io::Result<()> {
    for (execution, reply) in replies {
        write(db, task, execution, &reply)?;
    }
    Ok(())
}

impl RuntimeWorkStore {
    pub(crate) fn manager_reply(
        &self,
        task: &str,
        dispatch: &str,
        parent: i64,
        execution: i64,
    ) -> io::Result<Option<(String, bool)>> {
        if let Some(sqlite) = &self.sqlite {
            let store = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime SQLite lock poisoned"))?;
            return store
                .database
                .connection
                .query_row(
                    "SELECT subtask, stopped FROM runtime_work_manager_replies
                 WHERE task_id=?1 AND dispatch=?2 AND parent=?3 AND execution=?4",
                    params![task, dispatch, parent, execution],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(io::Error::other);
        }
        self.refresh_index_from_disk_if_changed();
        let index = self
            .index
            .lock()
            .map_err(|_| io::Error::other("Runtime index lock poisoned"))?;
        Ok(index
            .manager_replies
            .get(task)
            .and_then(|entries| entries.get(&execution))
            .filter(|reply| reply.dispatch == dispatch && reply.parent == parent)
            .map(|reply| (reply.subtask.clone(), reply.stopped)))
    }

    pub(crate) fn set_manager_reply(
        &self,
        task: &str,
        dispatch: &str,
        parent: i64,
        execution: i64,
        value: Option<(&str, bool)>,
    ) -> io::Result<()> {
        let reply = value.map(|(subtask, stopped)| Reply {
            dispatch: dispatch.to_owned(),
            parent,
            subtask: subtask.to_owned(),
            stopped,
        });
        if let Some(sqlite) = &self.sqlite {
            let store = sqlite
                .lock()
                .map_err(|_| io::Error::other("Runtime SQLite lock poisoned"))?;
            let db = &store.database.connection;
            if let Some(reply) = reply {
                return write(db, task, execution, &reply);
            }
            db.execute(
                "DELETE FROM runtime_work_manager_replies
                WHERE task_id=?1 AND dispatch=?2 AND parent=?3 AND execution=?4",
                params![task, dispatch, parent, execution],
            )
            .map_err(io::Error::other)?;
            return Ok(());
        }
        self.change_index(
            |_| Vec::new(),
            |index| {
                if let Some(reply) = reply {
                    index
                        .manager_replies
                        .entry(task.to_owned())
                        .or_default()
                        .insert(execution, reply);
                } else if let Some(entries) = index.manager_replies.get_mut(task) {
                    if !entries
                        .get(&execution)
                        .is_some_and(|r| r.dispatch == dispatch && r.parent == parent)
                    {
                        return Ok(false);
                    }
                    entries.remove(&execution);
                    if entries.is_empty() {
                        index.manager_replies.remove(task);
                    }
                }
                Ok(true)
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manager_stop_retains_both_reply_bindings_across_storage_migration_and_restart() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("index.json");
        let database = root.path().join("tasks.sqlite");
        let store = RuntimeWorkStore::new(legacy.clone());
        store
            .try_upsert_task(RuntimeTaskLink::new_pending(
                "manager".into(),
                ".".into(),
                "Manager".into(),
            ))
            .unwrap();
        for (id, subtask) in [(43, "first"), (44, "second")] {
            store
                .set_manager_reply("manager", "dispatch", 42, id, Some((subtask, false)))
                .unwrap();
        }
        drop(store);
        drop(TaskDatabase::migrate_stopped(&database, &legacy).unwrap());
        let open = || RuntimeWorkStore::open_device(legacy.clone(), &database, false);
        let store = open();
        assert_eq!(
            store.manager_reply("manager", "dispatch", 42, 43).unwrap(),
            Some(("first".into(), false))
        );
        store
            .set_manager_reply("manager", "dispatch", 42, 43, Some(("first", true)))
            .unwrap();
        drop(store);
        let store = open();
        let lookup = |id| store.manager_reply("manager", "dispatch", 42, id).unwrap();
        assert_eq!(lookup(43), Some(("first".into(), true)));
        assert_eq!(lookup(44), Some(("second".into(), false)));
        store
            .set_manager_reply("manager", "dispatch", 42, 44, None)
            .unwrap();
        assert_eq!(lookup(44), None);
        assert_eq!(lookup(43), Some(("first".into(), true)));
    }
}
