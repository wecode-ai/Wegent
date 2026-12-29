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

// Keep history ordered by task ID. Automatic dispatch only needs to know if
// any live conversation for a matching role has already accepted the assignment.
#[derive(Clone, Default)]
pub(super) struct AssignmentTasks {
    history: BTreeMap<String, Option<AssignmentOwner>>,
    by_role: BTreeSet<(String, bool, String)>,
}

#[derive(Clone, PartialEq)]
struct AssignmentOwner {
    role: String,
    pending: bool,
}

impl AssignmentOwner {
    fn from_task(task: &RuntimeTaskLink, deleted: Option<&BTreeSet<String>>) -> Option<Self> {
        let origin = &task.runtime_handle["origin"];
        if origin["type"] != "issue_dispatch" {
            return None;
        }
        let role = origin["standInId"].as_str()?;
        let assignment = origin["humanAssignmentId"].as_str()?;
        let pending = task.runtime_handle[issue_wakeups::KEY]
            .as_object()
            .is_some_and(|ids| !ids.contains_key(assignment))
            && !deleted.is_some_and(|ids| ids.contains(assignment));
        Some(Self {
            role: role.to_owned(),
            pending,
        })
    }

    fn position(&self, task: &str) -> (String, bool, String) {
        (self.role.clone(), self.pending, task.to_owned())
    }
}

impl AssignmentTasks {
    pub(super) fn update(&mut self, task: &RuntimeTaskLink, deleted: Option<&BTreeSet<String>>) {
        let id = &task.local_task_id;
        let previous = self.history.get(id);
        let current = AssignmentOwner::from_task(task, deleted);
        if previous == Some(&current) {
            return;
        }
        self.remove(id);
        if let Some(owner) = &current {
            self.by_role.insert(owner.position(id));
        }
        self.history.insert(id.clone(), current);
    }

    fn remove(&mut self, id: &str) {
        if let Some(Some(owner)) = self.history.remove(id) {
            self.by_role.remove(&owner.position(id));
        }
    }
}

impl RuntimeWorkIndex {
    pub(super) fn update_assignment_task(
        &mut self,
        task_id: &str,
        previous: Option<AssignmentTaskKey>,
        current: Option<AssignmentTaskKey>,
    ) {
        if let Some(previous) = previous.filter(|k| Some(k) != current.as_ref()) {
            if let Entry::Occupied(mut entry) = self.assignment_tasks.entry(previous) {
                entry.get_mut().remove(task_id);
                if entry.get().history.is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some(current) = current {
            let task = &self.tasks[task_id];
            self.assignment_tasks
                .entry(current)
                .or_default()
                .update(task, self.deleted_issue_wakeups.get(task_id));
        }
    }

    // Deletion records consumed wakeups without changing the task row.
    // Preserve that receipt when a tombstone expires or deletion is undone.
    pub(super) fn refresh_deleted_assignment(&mut self, id: &str) {
        if let Some(key) = self.tasks.get(id).and_then(AssignmentTaskKey::from_task) {
            self.update_assignment_task(id, None, Some(key));
        }
    }

    fn assignment_task_deleted(&self, task: &RuntimeTaskLink, now: i64) -> bool {
        self.has_current_tombstone(&task.local_task_id, now)
            || task
                .thread_id
                .as_deref()
                .is_some_and(|id| self.has_current_tombstone(id, now))
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn accepted_matching_role<'a>(
        &self,
        matching: &[&'a Value],
        issue: &Value,
        binding: &Value,
    ) -> Option<&'a Value> {
        let (Some(user), Some(first)) = (issue["assignee_user_id"].as_i64(), matching.first())
        else {
            return None;
        };
        let key = AssignmentTaskKey::new(
            user,
            &first["projectId"],
            &issue["id"],
            &binding["humanAssignmentId"],
        )?;
        self.refresh_index_from_disk_if_changed();
        let index = self.index.lock().ok()?;
        let tasks = index.assignment_tasks.get(&key)?;
        let now = current_time_ms();
        matching.iter().copied().find(|role| {
            let Some(id) = role["id"].as_str() else {
                return false;
            };
            if role["userId"] != user
                || role["projectStore"] != "cloud"
                || role["projectId"] != key.project
            {
                return false;
            }
            // A deleted legacy assignment consumes the wake even if the
            // replacement conversation has only reserved it so far.
            let legacy = format!("stand-in-{}-{id}", key.assignment);
            let consumed = index.has_current_tombstone(&legacy, now);
            tasks
                .by_role
                .range((id.to_owned(), false, String::new())..)
                .take_while(|(owner, pending, _)| owner == id && (!pending || consumed))
                .any(|(_, _, task_id)| {
                    index
                        .tasks
                        .get(task_id)
                        .is_some_and(|task| !index.assignment_task_deleted(task, now))
                })
        })
    }

    #[cfg(test)]
    pub(in crate::runtime_work) fn matching_role_accepted_assignment(
        &self,
        matching: &[&Value],
        issue: &Value,
        binding: &Value,
    ) -> bool {
        self.accepted_matching_role(matching, issue, binding)
            .is_some()
    }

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
        let mut tasks: Vec<_> = keys
            .iter()
            .filter_map(|key| index.assignment_tasks.get(key))
            .flat_map(|tasks| tasks.history.keys())
            .filter_map(|id| index.tasks.get(id))
            .filter(|task| !index.assignment_task_deleted(task, now_ms))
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
pub(super) const STATE_BATCH: usize = 32;

pub(super) fn pending_scope(task: &RuntimeTaskLink) -> Option<AssignmentScope> {
    let (backend, owner) = receipt_scope(task)?;
    receipt_pending(task).then(|| (backend.to_owned(), owner))
}

impl RuntimeWorkIndex {
    pub(super) fn update_pending_assignment_state(
        &mut self,
        id: &str,
        previous: Option<AssignmentScope>,
        current: Option<AssignmentScope>,
    ) {
        if previous == current {
            return;
        }
        if let Some(previous) = previous {
            if let Entry::Occupied(mut entry) = self.pending_assignment_states.entry(previous) {
                entry.get_mut().remove(id);
                if entry.get().is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some(current) = current {
            self.pending_assignment_states
                .entry(current)
                .or_default()
                .insert(id.to_owned());
        }
    }
}

fn receipt_task(task: &RuntimeTaskLink) -> RuntimeTaskLink {
    let (status, running) =
        crate::runtime_work::handler::assignment_runtime_states::receipt_runtime(task);
    let mut projected = task.with_runtime_handle(serde_json::json!({
        "origin": task.runtime_handle["origin"],
        "standInPublicTurn": task.runtime_handle["standInPublicTurn"],
        "standInResult": {
            "businessOutcome": task.runtime_handle["standInResult"]["businessOutcome"],
            "turnId": task.runtime_handle["standInResult"]["turnId"],
        },
        "lastTurnId": task.runtime_handle["lastTurnId"],
        "standInIssueReplies": task.runtime_handle["standInIssueReplies"],
        "assignmentReceiptState": task.runtime_handle["assignmentReceiptState"],
        "assignmentReceiptObservation": task.runtime_handle["assignmentReceiptObservation"],
        "assignmentPublicResultRevision": task.runtime_handle["assignmentPublicResultRevision"],
    }));
    status.clone_into(&mut projected.status);
    projected.running = running;
    projected
}

impl RuntimeWorkStore {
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
                if let Some(persisted) = persisted {
                    let persisted = persisted.into_runtime();
                    let live = index
                        .tasks
                        .get(&id)
                        .filter(|task| task.snapshot_revision == persisted.snapshot_revision);
                    tasks.push(receipt_task(live.unwrap_or(&persisted)));
                }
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
            assert!(store
                .pending_assignment_state_tasks("other", 7)
                .unwrap()
                .is_empty());
            assert!(store
                .pending_assignment_state_tasks("backend", 8)
                .unwrap()
                .is_empty());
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
        task.thread_id = Some("assignment-thread".into());
        task.runtime_handle["origin"] = json!({
            "type":"issue_dispatch", "standInId":"review",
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
        let accepted_by = |store: &RuntimeWorkStore, assignment: &str, role: &str| {
            store.matching_role_accepted_assignment(
                &[&json!({"id":role,"userId":7,"projectStore":"cloud","projectId":"project"})],
                &json!({"id":"issue","assignee_user_id":7}),
                &json!({"humanAssignmentId":assignment}),
            )
        };
        let accepted = |assignment: &str, role: &str| accepted_by(&peer, assignment, role);
        assert_eq!(lookup("before")[0].local_task_id, "issue-task");
        assert!(accepted("before", "review"));
        assert!(!accepted("before", "docs"));
        owner
            .try_update_task("issue-task", |task| {
                task.runtime_handle["origin"]["humanAssignmentId"] = json!("after");
                task.runtime_handle["standInIssueWakeups"] = json!(["before"]);
            })
            .unwrap()
            .unwrap();
        assert!(lookup("before").is_empty());
        assert_eq!(lookup("after")[0].runtime, "acp");
        assert!(!accepted("before", "review"));
        assert!(!accepted("after", "review"));
        owner
            .update_task("issue-task", |task| task.title = "Reserved".into())
            .unwrap();
        assert!(!accepted_by(&owner, "after", "review"));
        assert!(!accepted("after", "review"));
        owner
            .try_update_task("issue-task", |task| {
                task.runtime_handle["standInIssueWakeups"] = json!(["after"]);
            })
            .unwrap()
            .unwrap();
        assert!(accepted("after", "review"));
        owner
            .try_update_task("issue-task", |task| {
                task.runtime_handle["origin"]["standInId"] = json!("docs");
                issue_wakeups::record(&mut task.runtime_handle, Some("before"));
                issue_wakeups::record(&mut task.runtime_handle, Some("after"));
            })
            .unwrap()
            .unwrap();
        assert!(!accepted("after", "review"));
        assert!(accepted("after", "docs"));
        assert_eq!(
            crate::runtime_work::response::local_task_json(lookup("after").remove(0))
                ["runtimeHandle"][issue_wakeups::KEY],
            json!(["after", "before"])
        );
        let task = owner
            .try_update_task("issue-task", |task| {
                task.runtime_handle["standInIssueWakeups"] = json!(["before", "different"]);
            })
            .unwrap()
            .unwrap();
        assert!(!accepted("after", "docs"));
        // The peer misses the intermediate tombstone but must see the receipt.
        owner.mark_deleted_archived_link(&task).unwrap();
        assert!(!accepted_by(&owner, "after", "docs"));
        owner.unmark_deleted_archived_link(&task).unwrap();
        assert!(accepted_by(&owner, "after", "docs"));
        assert!(accepted("after", "docs"));
        owner
            .mark_deleted_archived_task_ids(["assignment-thread".into()])
            .unwrap();
        assert!(!accepted("after", "docs"));
        owner.unmark_deleted_archived_link(&task).unwrap();
        assert!(accepted("after", "docs"));
        owner.delete_task("issue-task").unwrap();
        assert!(lookup("after").is_empty());
        assert!(!accepted("after", "docs"));
    }
}
