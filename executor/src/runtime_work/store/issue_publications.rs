//! Durable task-level readiness for the existing Issue publication receipts.
use super::*;

pub(crate) const PUBLIC_REPLIES: &str = "standInIssueReplies";
pub(crate) const HUMAN_REQUESTS: &str = "issueHumanRequestOutbox";
pub(super) const PENDING_REPLIES: &str = "pendingPublicReplyHeap";
const REPLY_COUNT: &str = "standInIssueReplyPendingCount";
const QUESTION_COUNT: &str = "issueHumanRequestPendingCount";

// Commit the receipt together with the local terminal state. Replays cannot
// change the first outcome, and recovery uses the normal publication outbox.
pub(crate) fn settle_turn(link: &mut RuntimeTaskLink, turn: &str, outcome: &str, sequence: u64) {
    let current = &link.runtime_handle["standInPublicTurn"];
    if current["reportOutcome"] != true
        || current["turn"] != turn
        || current["thread"].as_str() != link.thread_id.as_deref()
    {
        return;
    }
    let status = match outcome {
        "succeeded" => "completed",
        "failed" => "failed",
        "cancelled" => "cancelled",
        _ => return,
    };
    if link.runtime_handle[PUBLIC_REPLIES][turn]["rejected"] == true {
        return;
    }
    let mut receipt = current.clone();
    receipt["triggerCommentId"] = Value::Null;
    receipt["terminalStatus"] = serde_json::json!(status);
    link.runtime_handle["standInPublicTurn"]["reportOutcome"] = serde_json::json!(false);
    update(
        &mut link.runtime_handle,
        PUBLIC_REPLIES,
        &format!("terminal:{turn}"),
        Some(serde_json::json!({
            "origin": receipt["origin"], "body":"开始处理", "messageId":turn,
            "publicTurn":receipt, "phase":"terminal", "sequence":sequence
        })),
        true,
    );
}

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

fn priority(report: &Value) -> (u64, u64, u8) {
    let phase = match report["phase"].as_str() {
        Some("start") => 0,
        Some("terminal") => 2,
        _ => 1,
    };
    (
        report["publicTurn"]["generation"].as_u64().unwrap_or(0),
        report["sequence"].as_u64().unwrap_or(0),
        phase,
    )
}

// Capture priority before acknowledgements replace or remove the report.
// An in-flight reply can move below the root while new replies arrive.
fn heap_entry(id: &str, report: &Value) -> Value {
    let (generation, sequence, phase) = priority(report);
    serde_json::json!([id, generation, sequence, phase])
}

fn heap_rank(entry: &Value) -> (u64, u64, u64) {
    (
        entry[1].as_u64().unwrap_or_default(),
        entry[2].as_u64().unwrap_or_default(),
        entry[3].as_u64().unwrap_or_default(),
    )
}

// Taking the array avoids cloning or decoding the backlog on every delivery.
fn index_reply(handle: &mut Value, id: &str, enqueue: bool) {
    let mut heap = match handle[PENDING_REPLIES].take() {
        Value::Array(ids) => ids,
        _ => Vec::new(),
    };
    let reports = &handle[PUBLIC_REPLIES];
    if enqueue {
        let mut pos = heap.len();
        heap.push(heap_entry(id, &reports[id]));
        while pos > 0 && heap_rank(&heap[pos]) < heap_rank(&heap[(pos - 1) / 2]) {
            heap.swap(pos, (pos - 1) / 2);
            pos = (pos - 1) / 2;
        }
    } else {
        // A higher-priority reply can arrive while the current send is in flight.
        while heap
            .first()
            .and_then(|entry| entry[0].as_str())
            .is_some_and(|key| !pending(PUBLIC_REPLIES, &reports[key]))
        {
            heap.swap_remove(0);
            let mut pos = 0;
            while 2 * pos + 1 < heap.len() {
                let mut child = 2 * pos + 1;
                if child + 1 < heap.len() && heap_rank(&heap[child + 1]) < heap_rank(&heap[child]) {
                    child += 1;
                }
                if heap_rank(&heap[pos]) <= heap_rank(&heap[child]) {
                    break;
                }
                heap.swap(pos, child);
                pos = child;
            }
        }
    }
    handle[PENDING_REPLIES] = Value::Array(heap);
}

pub(super) fn seed_counts(handle: &mut Value) {
    if let Some(reports) = handle[PUBLIC_REPLIES]
        .as_object()
        .filter(|_| !handle[PENDING_REPLIES].is_array())
    {
        let mut ids: Vec<_> = reports
            .iter()
            .filter(|(_, r)| pending(PUBLIC_REPLIES, r))
            .map(|(id, _)| id.as_str())
            .collect();
        ids.sort_by_key(|id| priority(&reports[*id]));
        let count = ids.len();
        let heap = Value::Array(
            ids.into_iter()
                .map(|id| heap_entry(id, &reports[id]))
                .collect(),
        );
        handle[REPLY_COUNT] = serde_json::json!(count);
        handle[PENDING_REPLIES] = heap;
    }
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

pub(crate) fn next_reply(link: &RuntimeTaskLink) -> Option<(String, Value)> {
    if !has_pending(link, PUBLIC_REPLIES) {
        return None;
    }
    let handle = &link.runtime_handle;
    let key = if let Some(heap) = handle[PENDING_REPLIES].as_array() {
        heap.first()?[0].as_str()?
    } else {
        // A pre-index SQLite row may be read before the first write seeds it.
        handle[PUBLIC_REPLIES]
            .as_object()?
            .iter()
            .filter(|(_, r)| pending(PUBLIC_REPLIES, r))
            .min_by_key(|(_, r)| priority(r))?
            .0
            .as_str()
    };
    let mut report = handle[PUBLIC_REPLIES][key].clone();
    if report["phase"] == "terminal" {
        let turn = report["messageId"].as_str()?;
        let start = &handle[PUBLIC_REPLIES][turn];
        if pending(PUBLIC_REPLIES, start) {
            return Some((turn.to_owned(), start.clone()));
        }
        report["startId"] = start["startId"].clone();
    }
    Some((key.to_owned(), report))
}

// Only the start ID is needed until the server settles an autonomous turn.
// Replayed outputs use the same server-side client key. Assignment and
// stand-in reports retain their local result receipts.
pub(crate) fn acknowledge(handle: &mut Value, key: &str, report: &Value, start_id: Option<&str>) {
    let terminal = report["phase"] == "terminal";
    let autonomous = report["publicTurn"]["reportOutcome"] == true
        && !report["origin"]["humanAssignmentId"].is_string();
    if terminal && autonomous {
        if let Some(turn) = report["messageId"].as_str() {
            let start = &handle[PUBLIC_REPLIES][turn];
            if start["sent"] == true && start["startId"] == report["startId"] {
                update(handle, PUBLIC_REPLIES, turn, None, false);
            }
        }
    }
    let receipt = if terminal || (autonomous && report["phase"] == "output") {
        None
    } else {
        let mut saved = serde_json::json!({"sent":true,"messageId":report["messageId"],
            "origin":report["origin"],"publicTurn":report["publicTurn"]});
        if let Some(id) = start_id {
            saved["startId"] = Value::String(id.to_owned());
        }
        Some(saved)
    };
    update(handle, PUBLIC_REPLIES, key, receipt, false);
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
    if kind == PUBLIC_REPLIES && old != new {
        index_reply(handle, id, new);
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
    fn pending_order_survives_upgrade_and_concurrent_insertion() {
        let mut link = RuntimeTaskLink {
            runtime_handle: json!({"standInIssueReplyPendingCount":2,"standInIssueReplies":{
                "b":{"sequence":2},"a":{"sequence":1},"old":{"sent":true}
            }}),
            ..Default::default()
        };
        assert_eq!(next_reply(&link).unwrap().0, "a");
        update(
            &mut link.runtime_handle,
            PUBLIC_REPLIES,
            "c",
            Some(json!({"sequence":0})),
            true,
        );
        update(
            &mut link.runtime_handle,
            PUBLIC_REPLIES,
            "a",
            Some(json!({"sent":true})),
            false,
        );
        for id in ["c", "b"] {
            assert_eq!(next_reply(&link).unwrap().0, id);
            update(&mut link.runtime_handle, PUBLIC_REPLIES, id, None, false);
        }
        assert!(next_reply(&link).is_none());
    }

    #[test]
    fn acknowledgement_below_the_root_preserves_priority() {
        let mut link = RuntimeTaskLink {
            runtime_handle: json!({}),
            ..Default::default()
        };
        for seq in [15, 30, 40, 50, 10, 1, 12, 9] {
            update(
                &mut link.runtime_handle,
                PUBLIC_REPLIES,
                &seq.to_string(),
                Some(json!({"sequence":seq})),
                true,
            );
        }
        acknowledge(
            &mut link.runtime_handle,
            "15",
            &json!({"sequence":15}),
            None,
        );
        for seq in [2, 3, 4, 5, 6, 7, 8] {
            update(
                &mut link.runtime_handle,
                PUBLIC_REPLIES,
                &seq.to_string(),
                Some(json!({"sequence":seq})),
                true,
            );
        }
        for seq in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 30, 40, 50] {
            let (key, report) = next_reply(&link).unwrap();
            assert_eq!(key, seq.to_string());
            acknowledge(&mut link.runtime_handle, &key, &report, None);
        }
        assert!(next_reply(&link).is_none());
    }

    #[test]
    fn terminal_receipts_are_bound_to_the_started_turn() {
        for (outcome, expected) in [
            ("succeeded", "completed"),
            ("cancelled", "cancelled"),
            ("failed", "failed"),
        ] {
            let mut link = RuntimeTaskLink {
                thread_id: Some("thread".into()),
                runtime_handle: json!({"standInPublicTurn":{"thread":"thread","turn":"t","reportOutcome":true}}),
                ..Default::default()
            };
            update(
                &mut link.runtime_handle,
                PUBLIC_REPLIES,
                "t",
                Some(json!({"phase":"start","sequence":3})),
                true,
            );
            settle_turn(&mut link, "other", outcome, 1);
            settle_turn(&mut link, "t", outcome, 2);
            settle_turn(&mut link, "t", "failed", 3);
            assert_eq!(next_reply(&link).unwrap().0, "t");
            update(
                &mut link.runtime_handle,
                PUBLIC_REPLIES,
                "t",
                Some(json!({"sent":true,"startId":"root"})),
                false,
            );
            let (key, receipt) = next_reply(&link).unwrap();
            assert_eq!(key, "terminal:t");
            assert_eq!(receipt["startId"], "root");
            assert_eq!(receipt["publicTurn"]["terminalStatus"], expected);
            acknowledge(&mut link.runtime_handle, &key, &receipt, None);
            assert!(link.runtime_handle[PUBLIC_REPLIES]
                .as_object()
                .unwrap()
                .is_empty());
            assert!(next_reply(&link).is_none());
        }
    }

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
            let persisted = store
                .read_task("ready-000", |link| {
                    persisted_runtime_handle(
                        &link.runtime_handle,
                        &link.runtime,
                        link.handoff_count > 0,
                    )
                })
                .unwrap();
            assert_eq!(persisted[PENDING_REPLIES], json!([["reply", 0, 0, 1]]));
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
