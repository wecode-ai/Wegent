//! Indexed recovery of persisted cloud collaboration rounds.
use super::*;

pub(crate) const KEY: &str = "cloudCollaborationRound";
pub(super) const INDEX: &str = "runtime_work_pending_collaboration_rounds";
pub(super) const ROUND: &str =
    "json_extract(CAST(metadata AS TEXT), '$.runtime_handle.cloudCollaborationRound')";
pub(super) const READY: &str = "
    COALESCE(json_extract(CAST(metadata AS TEXT), '$.archived'), 0) = 0
    AND json_type(CAST(metadata AS TEXT), '$.runtime_handle.cloudCollaborationRound') = 'object'
    AND json_type(CAST(metadata AS TEXT), '$.runtime_handle.cloudCollaborationRound.report_error') IS NULL
";

fn pending_round(handle: &Value) -> Option<&Value> {
    let round = handle.get(KEY)?;
    (round.is_object() && round.get("report_error").is_none()).then_some(round)
}

pub(super) fn ready(task: &RuntimeTaskLink) -> bool {
    task.status != "archived" && pending_round(&task.runtime_handle).is_some()
}

pub(super) fn active_round_id(task: &RuntimeTaskLink) -> Option<String> {
    if task.status == "archived" {
        return None;
    }
    pending_round(&task.runtime_handle)?
        .get("round_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned)
}

impl RuntimeWorkIndex {
    pub(super) fn update_collaboration_round(&mut self, id: &str, ready: bool) {
        if ready {
            self.collaboration_rounds.insert(id.to_owned());
        } else {
            self.collaboration_rounds.remove(id);
        }
    }
}

fn round_index_poisoned() -> io::Error {
    io::Error::other("Collaboration round index lock is poisoned")
}

impl RuntimeWorkStore {
    pub(crate) fn is_pending_collaboration_round(
        &self,
        id: &str,
        dispatch_id: &str,
        round_id: &str,
    ) -> io::Result<bool> {
        if let Some(sqlite) = &self.sqlite {
            return sqlite
                .lock()
                .map_err(|_| round_index_poisoned())?
                .database
                .is_pending_collaboration_round(id, dispatch_id, round_id);
        }
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().map_err(|_| round_index_poisoned())?;
        Ok(index.collaboration_rounds.contains(id)
            && index
                .tasks
                .get(id)
                .and_then(|task| pending_round(&task.runtime_handle))
                .is_some_and(|round| {
                    round["round_id"] == round_id && round["dispatch_id"] == dispatch_id
                }))
    }

    pub(crate) fn pending_collaboration_rounds(
        &self,
        after: &str,
        limit: usize,
    ) -> io::Result<Vec<(String, Value)>> {
        if let Some(sqlite) = &self.sqlite {
            return sqlite
                .lock()
                .map_err(|_| round_index_poisoned())?
                .database
                .pending_collaboration_rounds(after, limit);
        }
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().map_err(|_| round_index_poisoned())?;
        use std::ops::Bound::{Excluded, Unbounded};
        Ok(index
            .collaboration_rounds
            .range::<str, _>((Excluded(after), Unbounded))
            .take(limit)
            .filter_map(|id| {
                let round = pending_round(&index.tasks.get(id)?.runtime_handle)?;
                Some((id.clone(), round.clone()))
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pending_round_page_survives_restart_and_excludes_settled_rounds() {
        for sqlite in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let legacy = directory.path().join("index.json");
            let database = directory.path().join("tasks.sqlite");
            let open = || {
                if sqlite {
                    RuntimeWorkStore::open_device(legacy.clone(), &database, true)
                } else {
                    RuntimeWorkStore::new(legacy.clone())
                }
            };
            let store = open();
            for i in 0..35 {
                let id = format!("manager-{i:02}");
                let mut link = RuntimeTaskLink::new_pending(id.clone(), ".".into(), id.clone());
                if i != 34 {
                    link.runtime_handle[KEY] = json!({"manager_runtime_task_id":id});
                }
                if i == 0 {
                    link.status = "archived".into();
                }
                if i == 33 {
                    link.runtime_handle[KEY]["report_error"] = Value::Null;
                }
                store.upsert_task(link);
            }
            let page = store.pending_collaboration_rounds("", 32).unwrap();
            assert_eq!(page.len(), 32);
            assert_eq!(page[0].0, "manager-01");
            assert_eq!(page[31].0, "manager-32");
            assert!(store
                .pending_collaboration_rounds(&page[31].0, 32)
                .unwrap()
                .is_empty());
            store
                .try_update_task("manager-02", |link| {
                    link.runtime_handle[KEY]["report_error"] = json!("rejected");
                })
                .unwrap();
            drop(store);
            let reopened = open();
            let page = reopened
                .pending_collaboration_rounds("manager-01", 32)
                .unwrap();
            assert_eq!(page.len(), 30);
            assert_eq!(page[0].0, "manager-03");
        }
    }
}
