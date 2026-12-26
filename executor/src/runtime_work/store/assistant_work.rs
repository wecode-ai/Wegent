//! Keep personal coordination proportional to the current batch, even on a busy device.
use super::*;

#[derive(Default, Clone)]
pub(super) struct AssistantWork {
    recent: HistoryTasks<i64>,
    changed: BTreeSet<(i64, String)>,
}

pub(super) fn position(task: &RuntimeTaskLink) -> Option<(i64, i64)> {
    let origin = &task.runtime_handle["origin"];
    if task.status == "archived" || origin["initiatedBy"] != "stand_in" {
        return None;
    }
    Some((origin["userId"].as_i64()?, task.updated_at))
}

impl AssistantWork {
    pub(super) fn update(
        &mut self,
        id: &str,
        previous: Option<(i64, i64)>,
        current: Option<(i64, i64)>,
    ) {
        self.recent.update(id, previous, current);
        if let Some((old, _)) =
            previous.filter(|(old, _)| current.is_none_or(|(user, _)| user != *old))
        {
            self.changed.remove(&(old, id.to_owned()));
        }
        if let Some((owner, _)) = current {
            self.changed.insert((owner, id.to_owned()));
        }
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn planning_at_capacity(
        &self,
        user: i64,
        role: &str,
        candidate: &str,
        limit: usize,
    ) -> bool {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return true;
        };
        index
            .active_assistants
            .get(&(user, role.to_owned()))
            .is_some_and(|active| {
                active
                    .range("assistant-plan-".to_owned()..)
                    .take_while(|id| id.starts_with("assistant-plan-"))
                    .filter(|id| id.as_str() != candidate)
                    .take(limit)
                    .count()
                    >= limit
            })
    }

    pub(in crate::runtime_work) fn coordinator_work(&self, user: i64) -> Vec<RuntimeTaskLink> {
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        index
            .assistant_work
            .recent
            .recent_ids_after(&user, None)
            .take(100)
            .filter_map(|id| index.tasks.get(id).map(RuntimeTaskLink::list_summary))
            .collect()
    }

    pub(in crate::runtime_work) fn acknowledge_assistant_changes(
        &self,
        user: i64,
        updates: &[(String, Value, Value)],
        signature: impl Fn(&RuntimeTaskLink) -> Value,
    ) {
        let Ok(mut index) = self.index.lock() else {
            return;
        };
        for (id, saved, role) in updates {
            if index.tasks.get(id).is_some_and(|link| {
                link.runtime_handle["origin"]["standInId"] == *role && signature(link) == *saved
            }) {
                index.assistant_work.changed.remove(&(user, id.clone()));
            }
        }
    }

    // Acknowledge only states already durable in the coordinator. A concurrent edit
    // re-inserts the ID under this same index lock, including equal-timestamp edits.
    pub(in crate::runtime_work) fn assistant_changes<T>(
        &self,
        user: i64,
        mut project: impl FnMut(&RuntimeTaskLink) -> Option<T>,
    ) -> Vec<T> {
        self.refresh_index_from_disk_if_changed();
        let Ok(mut index) = self.index.lock() else {
            return Vec::new();
        };
        let keys = index
            .assistant_work
            .changed
            .range((user, String::new())..)
            .take_while(|(owner, _)| *owner == user)
            .take(100)
            .cloned()
            .collect::<Vec<_>>();
        let mut result = Vec::new();
        for key in keys {
            if let Some(value) = index.tasks.get(&key.1).and_then(&mut project) {
                result.push(value);
            } else {
                index.assistant_work.changed.remove(&key);
            }
        }
        result
    }
}
