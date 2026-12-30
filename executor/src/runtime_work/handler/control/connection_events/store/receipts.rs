//! Keep receipt lifetimes atomic with the operation that acquires or releases a wait.
use super::*;
use merge_failure::SECTION;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

// Delay physical expiry through in-flight reads, without caching any receipt or
// changing eligibility for later readers. An abandoned request drops its guard.
type Stamp = (i64, uuid::Uuid);
static RENEWALS: Mutex<BTreeMap<PathBuf, BTreeSet<Stamp>>> = Mutex::new(BTreeMap::new());

pub(in super::super) struct Renewal {
    path: PathBuf,
    stamp: Stamp,
}

impl Renewal {
    pub(in super::super) fn acquire(
        path: &Path,
        key: &str,
    ) -> Result<Option<(Self, Value)>, AppIpcError> {
        let stamp = {
            // Order registration with the maintenance transaction. No lock spans the read or awaits.
            let _writer = lock_writer();
            let stamp = (now_ms(), uuid::Uuid::new_v4());
            RENEWALS
                .lock()
                .map_err(storage)?
                .entry(path.to_owned())
                .or_default()
                .insert(stamp);
            stamp
        };
        let guard = Self {
            path: path.to_owned(),
            stamp,
        };
        let digest = read(path, Scope::MergeReceipt(key, stamp.0), |state| {
            Ok(state[SECTION].get(key).map(|row| row["digest"].clone()))
        })?;
        Ok(digest.map(|digest| (guard, digest)))
    }
}

impl Drop for Renewal {
    fn drop(&mut self) {
        let mut pending = RENEWALS.lock().expect("merge renewal registry");
        let stamps = pending.get_mut(&self.path).expect("registered renewal");
        stamps.remove(&self.stamp);
        if stamps.is_empty() {
            pending.remove(&self.path);
        }
    }
}

const IDLE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub(super) const WAITS: &str = "merge_failure_waits";

fn listening(record: &Value) -> bool {
    matches!(
        record["status"].as_str(),
        Some("preparing" | "armed" | "pending" | "resuming_goal")
    )
}

pub(super) fn transition(
    tx: &Transaction<'_>,
    id: &str,
    previous: &Value,
    current: &Value,
) -> Result<(), AppIpcError> {
    let entering = listening(current);
    let changed = entering != listening(previous);
    let delivered = current["status"] == "delivered";
    let cancelled = current["status"] == "cancelled";
    if !changed && !delivered && !cancelled {
        return Ok(());
    }
    let record = if current.is_null() { previous } else { current };
    let Some(key) = merge_failure::record_key(record) else {
        return Ok(());
    };
    let task = &record["task_id"];

    // Replacements can be written in either order. Track each holder by operation
    // and use the existing source index to find siblings without reading their payloads.
    if changed && entering {
        // Only a new wait with a server-generated exclusion accepted this
        // receipt before validation. Never restore a deleted or replaced row.
        let now = now_ms();
        let accepted = if previous.is_null() {
            merge_failure::excluded_digest(record)
        } else {
            None
        };
        tx.execute(
            "DELETE FROM records WHERE section=?1 AND id=?2 AND active=0 AND expires<=?3
             AND (?4 IS NULL OR json_extract(value,'$.digest') IS NOT ?4)",
            params![SECTION, key, now, accepted],
        )
        .map_err(storage)?;
        save(
            tx,
            WAITS,
            id,
            &json!({"task_id":task,"observation_id":key,"expires_at":now+IDLE_MS}),
        )?;
    } else if changed {
        tx.execute(
            "DELETE FROM records WHERE section=?1 AND id=?2",
            params![WAITS, id],
        )
        .map_err(storage)?;
    }
    publish(tx, id, record, &key, changed)
}

fn publish(
    tx: &Transaction<'_>,
    id: &str,
    record: &Value,
    key: &str,
    changed: bool,
) -> Result<(), AppIpcError> {
    let delivered = record["status"] == "delivered";
    if delivered {
        if let Some(digest) = merge_failure::receipt(record) {
            if digest.is_null() {
                tx.execute(
                    "DELETE FROM records WHERE section=?1 AND id=?2",
                    params![SECTION, key],
                )
                .map_err(storage)?;
                return Ok(());
            }
            save(
                tx,
                SECTION,
                key,
                &json!({"task_id":record["task_id"],"operation":id,"digest":digest}),
            )?;
        }
    } else if record["status"] == "cancelled" {
        tx.execute("DELETE FROM records WHERE section=?1 AND id=?2 AND json_extract(value,'$.operation')=?3",
            params![SECTION,key,id]).map_err(storage)?;
    }
    if changed || delivered {
        tx.execute(
            "UPDATE records SET active=EXISTS(
                SELECT 1 FROM records WHERE section=?1 AND source=?2
            ), expires=?3 WHERE section=?4 AND id=?2",
            params![WAITS, key, now_ms() + IDLE_MS, SECTION],
        )
        .map_err(storage)?;
    }
    Ok(())
}

pub(super) fn expire(
    tx: &Transaction<'_>,
    path: &Path,
    now: i64,
    tasks: &RuntimeWorkStore,
) -> Result<(), AppIpcError> {
    let cutoff = RENEWALS
        .lock()
        .map_err(storage)?
        .get(path)
        .and_then(BTreeSet::first)
        .map_or(now, |(at, _)| now.min(*at));
    tx.execute(
        "DELETE FROM records WHERE rowid IN (
            SELECT rowid FROM records
            WHERE section=?1 AND active=0 AND expires<=?2 ORDER BY expires LIMIT 100
        )",
        params![SECTION, cutoff],
    )
    .map_err(storage)?;

    recheck_holders(tx, now, tasks)
}

fn recheck_holders(
    tx: &Transaction<'_>,
    now: i64,
    tasks: &RuntimeWorkStore,
) -> Result<(), AppIpcError> {
    // A crash or busy database can interrupt the delete after the task is gone.
    // Recheck only due holders, using the loaded tombstone and task index together.
    let mut statement = tx
        .prepare(
            "SELECT rowid,task FROM records
        WHERE section IN (?1,?2) AND active=1 AND expires<=?3 LIMIT 32",
        )
        .map_err(storage)?;
    let rows = statement
        .query_map(params![SECTION, WAITS, now], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(storage)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage)?;
    let mut deleted = Vec::new();
    let mut retained = Vec::new();
    for (row, task) in rows {
        if tasks.has_loaded_tombstone(&task)
            && tasks.with_loaded_task(&task, |link| link.is_none()) == Some(true)
        {
            deleted.push(row);
        } else {
            retained.push(row);
        }
    }
    if !deleted.is_empty() {
        tx.execute(
            "DELETE FROM records WHERE rowid IN (SELECT value FROM json_each(?1))",
            [serde_json::to_string(&deleted).map_err(storage)?],
        )
        .map_err(storage)?;
    }
    if !retained.is_empty() {
        tx.execute(
            "UPDATE records SET expires=?1 WHERE rowid IN (SELECT value FROM json_each(?2))",
            params![
                now.saturating_add(IDLE_MS),
                serde_json::to_string(&retained).map_err(storage)?
            ],
        )
        .map_err(storage)?;
    }
    Ok(())
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn remove_merge_receipts(&self, task: &str) {
        let path = self.event_subscription_path();
        loop {
            let result = {
                let _projection = lock_projection(task);
                if self.store.with_loaded_task(task, |link| link.is_none()) != Some(true) {
                    return;
                }
                remove_task_batch(&path, task)
            };
            match result {
                Ok(100) => tokio::task::yield_now().await,
                Ok(_) => return,
                Err(error) => {
                    log_executor_event("Merge receipt cleanup deferred", &[("code", error.code)]);
                    return;
                }
            }
        }
    }
}

fn remove_task_batch(path: &Path, task: &str) -> Result<usize, AppIpcError> {
    if !path.try_exists().map_err(storage)? {
        return Ok(0);
    }
    let _writer = lock_writer();
    open(path)?
        .execute(
            "DELETE FROM records WHERE rowid IN (
            SELECT rowid FROM records WHERE section IN (?1,?2) AND task=?3 LIMIT 100
        )",
            params![SECTION, WAITS, task],
        )
        .map_err(storage)
}

#[cfg(test)]
pub(in crate::runtime_work::handler) fn test_merge_failure(task: &str) -> Value {
    let source = json!({"providerId":"@wegent/dsh-connection-git/github","observeCurrentStatus":true,
        "kind":"repository","profile":"[\"https://github.com\",\"example\"]","name":"org/repo","id":"repo",
        "monitoredObjects":[{"entityKind":"change_request","number":1}]});
    let filter = conditions::resolve(&json!({"git_wait":"merge","source":source})).unwrap();
    json!({"task_id":task, "status":"delivered", "source":source,"match":filter,
        "events":[{"topicId":filter["/topicId"],"external":{"eventType":"tracked.status","payload":{
            "state":"OPEN","statusCheckRollup":{"state":"FAILURE"},"ciFailureIdentity":"b".repeat(64)}}}]})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_receipts_follow_terminal_delivery_and_last_listener() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.sqlite");
        let failure = test_merge_failure("task");
        let key = merge_failure::record_key(&failure).unwrap();
        let exists = || {
            read(&path, Scope::Row(SECTION, &key), |s| {
                Ok(s[SECTION].get(&key).is_some())
            })
            .unwrap()
        };
        let usable = |at| {
            read(&path, Scope::MergeReceipt(&key, at), |s| {
                Ok(s[SECTION].get(&key).is_some())
            })
            .unwrap()
        };
        let tasks = RuntimeWorkStore::new(dir.path().join("tasks.json"));
        let sweep = |now| update(&path, Scope::Maintenance(now, &tasks), |_| Ok(())).unwrap();
        let set = |id: &str, record: Value| {
            update(&path, Scope::Row("operations", id), |s| {
                s["operations"][id] = record;
                Ok(())
            })
            .unwrap()
        };
        for state in ["CLOSED", "MERGED"] {
            set(&format!("failure-{state}"), failure.clone());
            assert!(exists());
            let mut terminal = failure.clone();
            let payload = &mut terminal["events"][0]["external"]["payload"];
            payload["state"] = json!(state);
            if state == "MERGED" {
                payload.as_object_mut().unwrap().remove("ciFailureIdentity");
            }
            set(state, terminal);
            assert!(!exists());
        }

        let mut manager_failure = failure.clone();
        manager_failure["manager_binding"] = json!({"event_turn":"first"});
        set("manager", manager_failure.clone());
        assert!(
            !exists(),
            "A manager receipt must not suppress a personal wait"
        );
        manager_failure["manager_binding"]["event_turn"] = json!("second");
        let next = merge_failure::record_key(&manager_failure).unwrap();
        assert!(read(&path, Scope::MergeReceipt(&next, now_ms()), |s| {
            Ok(s[SECTION].get(&next).is_none())
        })
        .unwrap());

        set("latest", failure.clone());
        for cycle in 0..2 {
            let mut wait = failure.clone();
            wait["events"] = json!([]);
            wait["status"] = json!("armed");
            let a = format!("a-{cycle}");
            let b = format!("b-{cycle}");
            set(&a, wait.clone());
            set(&b, wait.clone());
            wait["status"] = json!("cancelled");
            set(&a, wait.clone());
            assert!(usable(i64::MAX));
            sweep(i64::MAX);
            assert!(exists());
            let before = now_ms();
            set(&b, wait);
            sweep(before + 7 * 86_400_000 - 1);
            assert!(exists());
        }
        assert!(!usable(now_ms() + 7 * 86_400_000));
        sweep(now_ms() + 7 * 86_400_000);
        assert!(!exists());

        set("last-failure", failure.clone());
        let mut wait = failure;
        wait["status"] = json!("armed");
        set("interrupted", wait);
        tasks
            .mark_deleted_archived_task_ids(["task".to_owned()])
            .unwrap();
        sweep(now_ms() + 7 * 86_400_000);
        assert!(!exists());
        read(&path, Scope::Row(WAITS, "interrupted"), |s| {
            assert!(s[WAITS].get("interrupted").is_none());
            Ok(())
        })
        .unwrap();
    }
}
