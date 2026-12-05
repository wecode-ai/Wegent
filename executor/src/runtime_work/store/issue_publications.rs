//! Durable task-level readiness for the existing Issue publication receipts.
use super::*;

pub(crate) const PUBLIC_REPLIES: &str = "standInIssueReplies";
pub(crate) const HUMAN_REQUESTS: &str = "issueHumanRequestOutbox";
const REPLY_COUNT: &str = "standInIssueReplyPendingCount";
const QUESTION_COUNT: &str = "issueHumanRequestPendingCount";

fn count_key(kind: &str) -> &str {
    match kind {
        PUBLIC_REPLIES => REPLY_COUNT,
        HUMAN_REQUESTS => QUESTION_COUNT,
        _ => unreachable!("invalid Issue publication kind"),
    }
}

fn count(handle: &Value, kind: &str) -> u64 {
    handle[count_key(kind)].as_u64().unwrap_or(0)
}

fn pending(kind: &str, report: &Value) -> bool {
    if !report.is_object() {
        return false;
    }
    match kind {
        PUBLIC_REPLIES => report["sent"] != true && report["rejected"] != true,
        HUMAN_REQUESTS => report.get("error").is_none(),
        _ => unreachable!("invalid Issue publication kind"),
    }
}

pub(super) fn seed_counts(handle: &mut Value) {
    for kind in [PUBLIC_REPLIES, HUMAN_REQUESTS] {
        if handle[count_key(kind)].is_number() {
            continue;
        }
        if let Some(reports) = handle[kind].as_object() {
            handle[count_key(kind)] = serde_json::json!(reports
                .values()
                .filter(|report| pending(kind, report))
                .count());
        }
    }
}

pub(crate) fn has_pending(task: &RuntimeTaskLink, kind: &str) -> bool {
    task.status != "archived" && count(&task.runtime_handle, kind) > 0
}

pub(super) fn ready(task: &RuntimeTaskLink) -> bool {
    has_pending(task, PUBLIC_REPLIES) || has_pending(task, HUMAN_REQUESTS)
}

pub(crate) fn update(
    handle: &mut Value,
    kind: &str,
    id: &str,
    replacement: Option<Value>,
    insert_only: bool,
) {
    // Previous releases did not store counters for their retained receipts.
    seed_counts(handle);
    if !handle[kind].is_object() {
        handle[kind] = serde_json::json!({});
    }
    let previous = handle[kind].get(id);
    if (insert_only && previous.is_some()) || (previous.is_none() && replacement.is_none()) {
        return;
    }
    let old = previous.is_some_and(|report| pending(kind, report));
    let new = replacement
        .as_ref()
        .is_some_and(|report| pending(kind, report));
    let current = count(handle, kind) - u64::from(old) + u64::from(new);
    if kind == PUBLIC_REPLIES
        && (previous.is_some_and(|report| report["sent"] == true)
            || replacement
                .as_ref()
                .is_some_and(|report| report["sent"] == true))
    {
        handle["assignmentPublicResultRevision"] = serde_json::json!(handle
            ["assignmentPublicResultRevision"]
            .as_u64()
            .unwrap_or_default()
            .saturating_add(1));
    }
    let reports = handle[kind].as_object_mut().expect("publication map");
    if let Some(replacement) = replacement {
        reports.insert(id.to_owned(), replacement);
    } else {
        reports.remove(id);
    }
    handle[count_key(kind)] = serde_json::json!(current);
}

impl RuntimeWorkStore {
    pub(crate) fn pending_issue_publications(&self) -> io::Result<Vec<String>> {
        const LIMIT: usize = 32;
        let poisoned = || io::Error::other("Issue publication index lock is poisoned");
        let mut cursor = self
            .issue_publication_cursor
            .lock()
            .map_err(|_| poisoned())?;
        let read = |after: &str| -> io::Result<Vec<String>> {
            if let Some(sqlite) = &self.sqlite {
                let sqlite = sqlite.lock().map_err(|_| poisoned())?;
                return sqlite.database.pending_issue_publications(after, LIMIT);
            }
            self.refresh_index_from_disk_if_changed();
            let index = self.index.lock().map_err(|_| poisoned())?;
            use std::ops::Bound::{Excluded, Unbounded};
            Ok(index
                .issue_publications
                .range::<str, _>((Excluded(after), Unbounded))
                .take(LIMIT)
                .cloned()
                .collect())
        };
        let mut ids = read(cursor.as_deref().unwrap_or_default())?;
        if ids.is_empty() && cursor.is_some() {
            ids = read("")?;
        }
        *cursor = ids.last().cloned();
        Ok(ids)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ready_tasks_survive_restart_and_remain_bounded_in_both_stores() {
        for sqlite in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let legacy = dir.path().join("index.json");
            let db = dir.path().join("tasks.sqlite");
            let open = || {
                if sqlite {
                    RuntimeWorkStore::open_device(legacy.clone(), &db, true)
                } else {
                    RuntimeWorkStore::new(legacy.clone())
                }
            };
            let store = open();
            for index in 0..34 {
                let id = format!("ready-{index:03}");
                store.upsert_task(RuntimeTaskLink::new_pending(
                    id.clone(),
                    dir.path().display().to_string(),
                    id.clone(),
                ));
                store.try_update_task(&id, |link| {
                    update(&mut link.runtime_handle, PUBLIC_REPLIES, "reply", Some(json!({"body":"Visible reply"})), true);
                    update(&mut link.runtime_handle, HUMAN_REQUESTS, "question", Some(json!({"question":"Clarify scope","backendUrl":"https://example.test","userId":7})), true);
                }).unwrap();
            }
            drop(store);
            let reopened = open();
            let page = reopened.pending_issue_publications().unwrap();
            assert_eq!(page.len(), 32);
            assert_eq!(page.first().unwrap(), "ready-000");
            assert_eq!(
                reopened.pending_issue_publications().unwrap(),
                ["ready-032", "ready-033"]
            );
            reopened
                .try_update_task("ready-000", |link| {
                    update(
                        &mut link.runtime_handle,
                        PUBLIC_REPLIES,
                        "reply",
                        Some(json!({"sent":true,"messageId":"reply"})),
                        false,
                    );
                    assert!(ready(link));
                    assert_eq!(link.runtime_handle[HUMAN_REQUESTS]["question"]["userId"], 7);
                    update(
                        &mut link.runtime_handle,
                        HUMAN_REQUESTS,
                        "question",
                        None,
                        false,
                    );
                    assert!(!ready(link));
                })
                .unwrap();
            let next = reopened.pending_issue_publications().unwrap();
            assert_eq!(next.len(), 32);
            assert_eq!(next.first().unwrap(), "ready-001");
        }
    }

    #[test]
    fn legacy_pending_replies_are_restored_without_republishing_settled_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("index.json");
        let db = dir.path().join("tasks.sqlite");
        let mut index = PersistedRuntimeWorkIndex::default();
        for (id, report) in [
            ("pending", json!({"body":"Pending"})),
            ("settled", json!({"sent":true})),
        ] {
            let mut task = PersistedRuntimeTask::from_runtime(&RuntimeTaskLink::new_pending(
                id.to_owned(),
                dir.path().display().to_string(),
                id.to_owned(),
            ));
            task.runtime_handle = json!({"standInIssueReplies":{"old-reply":report}});
            index.tasks.insert(id.to_owned(), task);
        }
        fs::write(&legacy, serde_json::to_vec(&index).unwrap()).unwrap();
        let json_store = RuntimeWorkStore::new(legacy.clone());
        assert_eq!(
            json_store.pending_issue_publications().unwrap(),
            ["pending"]
        );
        drop(json_store);
        let _staged = sqlite::TaskDatabase::open(&db, &legacy).unwrap();
        let migrated = RuntimeWorkStore::open_device(legacy, &db, true);
        assert_eq!(migrated.pending_issue_publications().unwrap(), ["pending"]);
    }
}
