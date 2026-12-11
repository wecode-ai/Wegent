// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
pub(super) struct AssignmentTaskKey {
    user: i64,
    project: String,
    issue: String,
    assignment: String,
}

impl AssignmentTaskKey {
    fn new(user: i64, project: &Value, issue: &Value, assignment: &Value) -> Option<Self> {
        let [project, issue, assignment] =
            [project.as_str()?, issue.as_str()?, assignment.as_str()?];
        [project, issue, assignment]
            .iter()
            .all(|value| !value.is_empty())
            .then(|| Self {
                user,
                project: project.to_owned(),
                issue: issue.to_owned(),
                assignment: assignment.to_owned(),
            })
    }

    pub(super) fn from_task(task: &RuntimeTaskLink) -> Option<Self> {
        let origin = &task.runtime_handle["origin"];
        if origin["initiatedBy"] != "stand_in" || origin["projectStore"] != "cloud" {
            return None;
        }
        Self::new(
            origin["userId"].as_i64()?,
            &origin["cloudProjectId"],
            &origin["loopItemId"],
            &origin["humanAssignmentId"],
        )
    }
}

impl RuntimeWorkIndex {
    pub(super) fn update_assignment_task(
        &mut self,
        task_id: &str,
        previous: Option<AssignmentTaskKey>,
        current: Option<AssignmentTaskKey>,
    ) {
        if previous == current {
            return;
        }
        if let Some(previous) = previous {
            if let Entry::Occupied(mut entry) = self.assignment_tasks.entry(previous) {
                entry.get_mut().remove(task_id);
                if entry.get().is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some(current) = current {
            self.assignment_tasks
                .entry(current)
                .or_default()
                .insert(task_id.to_owned());
        }
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn stand_in_assignment_task_summaries(
        &self,
        user: i64,
        assignments: &[Value],
    ) -> Vec<RuntimeTaskLink> {
        let keys: BTreeSet<_> = assignments
            .iter()
            .filter_map(|assignment| {
                AssignmentTaskKey::new(
                    user,
                    &assignment["projectId"],
                    &assignment["itemId"],
                    &assignment["humanAssignmentId"],
                )
            })
            .collect();
        if keys.is_empty() {
            return Vec::new();
        }
        self.refresh_index_from_disk_if_changed();
        let Ok(index) = self.index.lock() else {
            return Vec::new();
        };
        let now_ms = current_time_ms();
        let deleted = |id: &str| index.has_current_tombstone(id, now_ms);
        let mut tasks: Vec<_> = keys
            .iter()
            .filter_map(|key| index.assignment_tasks.get(key))
            .flatten()
            .filter_map(|id| index.tasks.get(id))
            .filter(|task| {
                !deleted(&task.local_task_id) && !task.thread_id.as_deref().is_some_and(deleted)
            })
            .collect();
        tasks.sort_by_key(|task| Reverse(task.updated_at));
        tasks
            .into_iter()
            .map(RuntimeTaskLink::list_summary)
            .collect()
    }
}

type AssignmentScope = (String, i64);
pub(super) type AssignmentStateCursor = (AssignmentScope, String);
const STATE_BATCH: usize = 32;

#[derive(PartialEq, Eq)]
pub(super) struct AssignmentIndexKey {
    pub(super) scope: AssignmentScope,
    pub(super) device: String,
    pub(super) pending: bool,
}

pub(super) type AssignmentDeviceCursor = (AssignmentScope, String, (String, String));

pub(super) fn assignment_index_key(task: &RuntimeTaskLink) -> Option<AssignmentIndexKey> {
    let (backend, owner) = receipt_scope(task)?;
    Some(AssignmentIndexKey {
        scope: (backend.to_owned(), owner),
        device: task.runtime_handle["assignmentReceiptDevice"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        pending: receipt_pending(task),
    })
}

fn replace_assignment_key<T: Ord>(
    index: &mut BTreeMap<AssignmentScope, BTreeSet<T>>,
    previous: Option<(AssignmentScope, T)>,
    current: Option<(AssignmentScope, T)>,
) {
    if previous == current {
        return;
    }
    if let Some((scope, key)) = previous {
        if let Entry::Occupied(mut entry) = index.entry(scope) {
            entry.get_mut().remove(&key);
            if entry.get().is_empty() {
                entry.remove();
            }
        }
    }
    if let Some((scope, key)) = current {
        index.entry(scope).or_default().insert(key);
    }
}

impl RuntimeWorkIndex {
    pub(super) fn update_pending_assignment_state(
        &mut self,
        id: &str,
        previous: Option<AssignmentIndexKey>,
        current: Option<AssignmentIndexKey>,
    ) {
        replace_assignment_key(
            &mut self.pending_assignment_states,
            previous
                .as_ref()
                .filter(|key| key.pending)
                .map(|key| (key.scope.clone(), id.to_owned())),
            current
                .as_ref()
                .filter(|key| key.pending)
                .map(|key| (key.scope.clone(), id.to_owned())),
        );
        let route = |key: AssignmentIndexKey| (key.scope, (key.device, id.to_owned()));
        replace_assignment_key(
            &mut self.assignment_receipt_devices,
            previous.map(route),
            current.map(route),
        );
    }
}

fn receipt_task(task: &RuntimeTaskLink) -> RuntimeTaskLink {
    task.with_runtime_handle(serde_json::json!({
        "origin": task.runtime_handle["origin"],
        "standInPublicTurn": task.runtime_handle["standInPublicTurn"],
        "lastTurnId": task.runtime_handle["lastTurnId"],
        "standInIssueReplies": task.runtime_handle["standInIssueReplies"],
        "assignmentReceiptState": task.runtime_handle["assignmentReceiptState"],
        "assignmentReceiptObservation": task.runtime_handle["assignmentReceiptObservation"],
        "assignmentReceiptDevice": task.runtime_handle["assignmentReceiptDevice"],
        "assignmentPublicResultRevision": task.runtime_handle["assignmentPublicResultRevision"],
    }))
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn assignment_state_tasks_on_previous_device(
        &self,
        backend: &str,
        owner: i64,
        device: &str,
    ) -> io::Result<Vec<RuntimeTaskLink>> {
        use std::ops::Bound::{Excluded, Unbounded};
        let poisoned = || io::Error::other("Runtime assignment state index lock is poisoned");
        let scope = (backend.to_owned(), owner);
        let mut cursor = self
            .assignment_device_cursor
            .lock()
            .map_err(|_| poisoned())?;
        let previous = cursor
            .as_ref()
            .filter(|(active, route, _)| active == &scope && route == device);
        let origin = (String::new(), String::new());
        let after = previous.map_or(&origin, |(_, _, key)| key);
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().map_err(|_| poisoned())?;
        let mut last = None;
        let tasks = if let Some(sqlite) = &self.sqlite {
            let sqlite = sqlite.lock().map_err(|_| poisoned())?;
            let read = |key: &(String, String)| {
                sqlite.database.assignment_state_tasks_on_previous_device(
                    backend,
                    owner,
                    device,
                    key,
                    STATE_BATCH,
                )
            };
            let mut rows = read(after)?;
            if rows.is_empty() && previous.is_some() {
                rows = read(&origin)?;
            }
            rows.into_iter()
                .map(|(key, row)| {
                    let persisted = row.into_runtime();
                    let live = index
                        .tasks
                        .get(&key.1)
                        .filter(|task| task.snapshot_revision == persisted.snapshot_revision);
                    last = Some(key);
                    receipt_task(live.unwrap_or(&persisted))
                })
                .collect()
        } else if let Some(keys) = index.assignment_receipt_devices.get(&scope) {
            let current = (device.to_owned(), String::new());
            let read = |after: &(String, String)| {
                let mut rows = if after < &current {
                    keys.range((Excluded(after.clone()), Excluded(current.clone())))
                        .take(STATE_BATCH)
                        .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                if rows.len() < STATE_BATCH {
                    // Seek past the current device without traversing its tasks.
                    let mut upper = device.to_owned();
                    upper.push('\0');
                    let above = (upper, String::new()).max(after.clone());
                    let remaining = STATE_BATCH - rows.len();
                    rows.extend(keys.range((Excluded(above), Unbounded)).take(remaining));
                }
                rows
            };
            let mut rows = read(after);
            if rows.is_empty() && previous.is_some() {
                rows = read(&origin);
            }
            rows.into_iter()
                .filter_map(|key| {
                    last = Some(key.clone());
                    index.tasks.get(&key.1).map(receipt_task)
                })
                .collect()
        } else {
            Vec::new()
        };
        *cursor = last.map(|key| (scope, device.to_owned(), key));
        Ok(tasks)
    }

    pub(in crate::runtime_work) fn pending_assignment_state_tasks(
        &self,
        backend: &str,
        owner: i64,
    ) -> io::Result<Vec<RuntimeTaskLink>> {
        use std::ops::Bound::{Excluded, Unbounded};
        let poisoned = || io::Error::other("Runtime assignment state index lock is poisoned");
        let scope = (backend.to_owned(), owner);
        let mut cursor = self
            .assignment_state_cursor
            .lock()
            .map_err(|_| poisoned())?;
        let after = cursor
            .as_ref()
            .filter(|(active, _)| active == &scope)
            .map_or("", |(_, id)| id.as_str());
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().map_err(|_| poisoned())?;
        let mut tasks = Vec::new();
        let mut last = None;
        if let Some(sqlite) = &self.sqlite {
            let sqlite = sqlite.lock().map_err(|_| poisoned())?;
            let read = |after| {
                sqlite
                    .database
                    .pending_assignment_state_tasks(backend, owner, after, STATE_BATCH)
            };
            let mut rows = read(after)?;
            if rows.is_empty() && !after.is_empty() {
                rows = read("")?;
            }
            for (id, persisted) in rows {
                let persisted = persisted.into_runtime();
                let live = index
                    .tasks
                    .get(&id)
                    .filter(|task| task.snapshot_revision == persisted.snapshot_revision);
                tasks.push(receipt_task(live.unwrap_or(&persisted)));
                last = Some(id);
            }
        } else if let Some(keys) = index.pending_assignment_states.get(&scope) {
            let mut ids = keys
                .range::<str, _>((Excluded(after), Unbounded))
                .take(STATE_BATCH)
                .peekable();
            if ids.peek().is_none() && !after.is_empty() {
                ids = keys
                    .range::<str, _>((Excluded(""), Unbounded))
                    .take(STATE_BATCH)
                    .peekable();
            }
            for id in ids {
                if let Some(task) = index.tasks.get(id) {
                    tasks.push(receipt_task(task));
                }
                last = Some(id.clone());
            }
        }
        *cursor = last.map(|id| (scope, id));
        Ok(tasks)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn assignment_receipt_candidates_are_scoped_bounded_and_durable() {
        for use_sqlite in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let legacy = directory.path().join("index.json");
            let database = directory.path().join("tasks.sqlite");
            let open = || RuntimeWorkStore::open_device(legacy.clone(), &database, use_sqlite);
            let store = open();
            for id in 0..(STATE_BATCH + 3) {
                let mut task = RuntimeTaskLink::new_pending(
                    format!("task-{id:03}"),
                    "/workspace".into(),
                    "Issue".into(),
                );
                task.runtime = "acp".into();
                task.runtime_handle["origin"] = json!({
                    "type":"issue_dispatch", "initiatedBy":"stand_in", "projectStore":"cloud",
                    "trigger":"assignment", "roundId":"direct", "assignmentId":"assignment",
                    "humanAssignmentId":"assignment", "backendUrl":"backend", "userId":7
                });
                store.try_upsert_task(task).unwrap();
            }
            assert!(
                store
                    .pending_assignment_state_tasks("other", 7)
                    .unwrap()
                    .is_empty()
            );
            assert!(
                store
                    .pending_assignment_state_tasks("backend", 8)
                    .unwrap()
                    .is_empty()
            );
            let first = store.pending_assignment_state_tasks("backend", 7).unwrap();
            assert_eq!(first.len(), STATE_BATCH);
            assert_eq!(
                store
                    .pending_assignment_state_tasks("backend", 7)
                    .unwrap()
                    .len(),
                3
            );
            for task in first {
                store
                    .try_update_task(&task.local_task_id, |task| {
                        task.runtime_handle["assignmentReceiptDevice"] = json!("old-device");
                        task.runtime_handle["assignmentReceiptState"] =
                            json!(["assignment", "queued", null]);
                        task.runtime_handle["assignmentReceiptObservation"] =
                            crate::runtime_work::handler::assignment_runtime_states::receipt_input(
                                task,
                            );
                    })
                    .unwrap()
                    .unwrap();
            }
            drop(store);
            let store = open();
            assert_eq!(
                store
                    .pending_assignment_state_tasks("backend", 7)
                    .unwrap()
                    .len(),
                3
            );
            let next = |device| {
                store
                    .assignment_state_tasks_on_previous_device("backend", 7, device)
                    .unwrap()
            };
            assert!(
                store
                    .assignment_state_tasks_on_previous_device("backend", 8, "new-device")
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(next("old-device").len(), 3);
            let first_device_batch = next("new-device");
            let second_device_batch = next("new-device");
            assert_eq!(first_device_batch.len(), STATE_BATCH);
            assert_eq!(second_device_batch.len(), 3);
            assert!(
                first_device_batch
                    .iter()
                    .chain(&second_device_batch)
                    .any(
                        |task| task.runtime_handle["assignmentReceiptDevice"] == "old-device"
                            && !task.running
                    )
            );
            for task in first_device_batch.into_iter().chain(second_device_batch) {
                store
                    .try_update_task(&task.local_task_id, |task| {
                        task.runtime_handle["assignmentReceiptDevice"] = json!("new-device");
                    })
                    .unwrap()
                    .unwrap();
            }
            assert!(next("new-device").is_empty());
            store
                .try_update_task("task-000", |task| {
                    task.status = "failed".to_owned();
                    task.completed_at = Some(current_time_ms());
                })
                .unwrap()
                .unwrap();
            drop(store);
            assert_eq!(
                open()
                    .pending_assignment_state_tasks("backend", 7)
                    .unwrap()
                    .len(),
                4
            );
        }
    }

    #[test]
    fn assignment_lookup_tracks_sqlite_peer_updates() {
        let directory = tempfile::tempdir().unwrap();
        let legacy = directory.path().join("index.json");
        let database = directory.path().join("tasks.sqlite");
        let owner = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
        let peer = RuntimeWorkStore::open_device(legacy, &database, true);
        let mut task =
            RuntimeTaskLink::new_pending("issue-task".into(), "/workspace".into(), "Issue".into());
        task.runtime = "acp".into();
        task.runtime_handle["origin"] = json!({
            "initiatedBy":"stand_in", "projectStore":"cloud", "userId":7,
            "cloudProjectId":"project", "loopItemId":"issue", "humanAssignmentId":"before"
        });
        owner.try_upsert_task(task).unwrap();

        let lookup = |assignment: &str| {
            peer.stand_in_assignment_task_summaries(
                7,
                &[json!({
                    "projectId":"project", "itemId":"issue", "humanAssignmentId":assignment
                })],
            )
        };
        assert_eq!(lookup("before")[0].local_task_id, "issue-task");
        owner
            .try_update_task("issue-task", |task| {
                task.runtime_handle["origin"]["humanAssignmentId"] = json!("after");
            })
            .unwrap()
            .unwrap();
        assert!(lookup("before").is_empty());
        assert_eq!(lookup("after")[0].runtime, "acp");
        owner.delete_task("issue-task").unwrap();
        assert!(lookup("after").is_empty());
    }
}
