// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist intermediate CI cancellations without rewriting the task's metadata blob.

use super::ci_waits::{active_wait, Removal, Removals};
use super::*;
use crate::runtime_work::CONNECTION_EVENT_SUBSCRIPTIONS;

// A normal write has already folded the removals into the new revision. An
// in-place migration of unrelated fields keeps the revision and its removals.
pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_ci_wait_removals (
        task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id) ON DELETE CASCADE,
        wait_id TEXT NOT NULL,
        binding TEXT NOT NULL,
        subscription_key TEXT NOT NULL,
        revision TEXT NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY (task_id, generation)
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS runtime_work_ci_waits_replaced
    AFTER UPDATE OF metadata ON runtime_work_tasks
    WHEN CASE WHEN EXISTS (
        SELECT 1 FROM runtime_work_ci_wait_removals WHERE task_id = OLD.task_id
    ) THEN json_extract(CAST(OLD.metadata AS TEXT), '$.snapshot_revision')
        IS NOT json_extract(CAST(NEW.metadata AS TEXT), '$.snapshot_revision') END
    BEGIN
        DELETE FROM runtime_work_ci_wait_removals WHERE task_id = OLD.task_id;
    END;
";

pub(super) const TABLE: &str = "runtime_work_ci_wait_removals";

// Opening a complete legacy database must remain read-only even while a peer
// holds the write lock. Install both objects atomically on the first removal.
pub(super) fn repair_partial_schema(db: &mut Connection) -> io::Result<()> {
    let installed: i64 = db
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE
             (type = 'table' AND name = 'runtime_work_ci_wait_removals') OR
             (type = 'trigger' AND name = 'runtime_work_ci_waits_replaced')",
            [],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    if installed == 1 {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        tx.execute_batch(SCHEMA).map_err(io::Error::other)?;
        tx.commit().map_err(io::Error::other)?;
    }
    Ok(())
}

// Fetch a task and its deltas in one snapshot, including for binding-only readers.
// The bulk loader below instead walks the sparse removal table just once.
pub(super) fn for_task(installed: bool) -> &'static str {
    if !installed {
        return "CAST('[]' AS BLOB)";
    }
    "(SELECT CAST(json_group_array(json_array(
        binding, wait_id, subscription_key, revision, generation)) AS BLOB)
    FROM runtime_work_ci_wait_removals WHERE task_id = t.task_id)"
}

impl TaskDatabase {
    // The previous desktop release reads the base metadata directly. Materialize
    // only dirty tasks on graceful shutdown, without changing their logical
    // revision or emitting another change. An interrupted transaction leaves
    // its durable removals intact.
    pub(in crate::runtime_work::store) fn checkpoint_ci_waits(
        &mut self,
        deadline: Instant,
    ) -> io::Result<()> {
        self.checkpointing = true;
        if !table_exists(&self.connection, TABLE)? {
            return Ok(());
        }
        let mut after = String::new();
        let mut failure = None;
        while let Some(task_id) = self
            .connection
            .query_row(
                "SELECT task_id FROM runtime_work_ci_wait_removals
             WHERE task_id > ?1 ORDER BY task_id LIMIT 1",
                [&after],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(io::Error::other)?
        {
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "CI checkpoint deadline reached",
                ));
            }
            if let Err(error) = self.checkpoint_ci_task(&task_id) {
                failure.get_or_insert(error);
            }
            after = task_id;
        }
        failure.map_or(Ok(()), Err)
    }

    fn checkpoint_ci_task(&mut self, id: &str) -> io::Result<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let (task, _) = read_task_metadata(&tx, id)?.ok_or_else(invalid)?;
        if task.local_task_id != id
            || tx
                .execute(
                    "UPDATE runtime_work_tasks SET metadata=?2 WHERE task_id=?1",
                    params![id, serde_json::to_vec(&task)?],
                )
                .map_err(io::Error::other)?
                != 1
        {
            return Err(invalid());
        }
        tx.commit().map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn remove_ci_wait(
        &mut self,
        expected_generation: &mut u64,
        task_id: &str,
        binding: &str,
        id: &str,
        subscription_key: &str,
        revision: &str,
    ) -> io::Result<bool> {
        // A cancellation racing shutdown must use the full projection.
        if self.checkpointing {
            return Ok(false);
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let generation = advance_generation(&tx, *expected_generation)?;
        if !table_exists(&tx, TABLE)? {
            tx.execute_batch(SCHEMA).map_err(io::Error::other)?;
        }
        let inserted = tx
            .execute(
                "INSERT INTO runtime_work_ci_wait_removals
                 (task_id, binding, wait_id, subscription_key, revision, generation)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![task_id, binding, id, subscription_key, revision, generation],
            )
            .map_err(io::Error::other)?;
        if inserted != 1 {
            return Err(invalid());
        }
        record_change(&tx, generation, &[task_id], false)?;
        record_turn_change(&tx, generation, None, None, false)?;
        tx.commit().map_err(io::Error::other)?;
        *expected_generation = generation;
        Ok(true)
    }
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Inconsistent CI wait projection",
    )
}

pub(super) fn read_changes(
    db: &Connection,
    task: &RuntimeTaskLink,
    generations: &[u64],
) -> io::Result<Option<Removals>> {
    let Some(first) = generations.first() else {
        return Ok(None);
    };
    let mut query = db
        .prepare_cached(
            "SELECT binding, wait_id, subscription_key, revision, generation
             FROM runtime_work_ci_wait_removals
             WHERE task_id = ?1 AND generation >= ?2 ORDER BY generation",
        )
        .map_err(io::Error::other)?;
    let changes = query
        .query_map(params![task.local_task_id, first], |row| {
            Ok(Removal {
                binding: row.get(0)?,
                id: row.get(1)?,
                key: row.get(2)?,
                revision: row.get(3)?,
                generation: row.get(4)?,
            })
        })
        .map_err(io::Error::other)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(io::Error::other)?;
    // Normal metadata writes have the same empty turn record. Checkpoints
    // may also have folded a prefix of the changes into the base task.
    if !changes
        .iter()
        .map(|r| r.generation)
        .eq(generations.iter().copied())
    {
        return Ok(None);
    }
    Ok(Removals::prepare(task, changes))
}

fn apply(task: &mut PersistedRuntimeTask, bytes: &[u8]) -> io::Result<()> {
    if bytes == b"[]" {
        return Ok(());
    }
    let removals: Vec<Removal> = serde_json::from_slice(bytes)?;
    let latest = removals
        .iter()
        .max_by_key(|r| r.generation)
        .ok_or_else(invalid)?;
    task.snapshot_revision = Some(latest.revision.clone());
    let mut keys = HashMap::with_capacity(removals.len());
    for removal in removals {
        let waits = task
            .runtime_handle
            .get_mut("delegatedCiWait")
            .and_then(|bindings| bindings.get_mut(&removal.binding))
            .and_then(Value::as_object_mut)
            .ok_or_else(invalid)?;
        if waits.remove(&removal.id) != Some(Value::Bool(true))
            || waits.is_empty()
            || keys.insert(removal.key, false).is_some()
        {
            return Err(invalid());
        }
    }
    remove_subscriptions(&mut task.runtime_handle, keys)
}

fn remove_subscriptions(handle: &mut Value, mut keys: HashMap<String, bool>) -> io::Result<()> {
    let items = handle
        .get_mut(CONNECTION_EVENT_SUBSCRIPTIONS)
        .and_then(Value::as_array_mut)
        .ok_or_else(invalid)?;
    let mut valid = true;
    items.retain(|item| {
        let Some(seen) = item["subscription_key"]
            .as_str()
            .and_then(|key| keys.get_mut(key))
        else {
            return true;
        };
        valid &= !*seen && active_wait(item);
        *seen = true;
        false
    });
    if !valid || !keys.values().all(|seen| *seen) {
        return Err(invalid());
    }
    Ok(())
}

fn apply_live(task: &mut PersistedRuntimeTask, bytes: &[u8]) -> bool {
    if let Err(error) = apply(task, bytes) {
        eprintln!("[runtime-work-store] isolating task with invalid CI wait removals: {error}");
        return false;
    }
    true
}

fn blob<'a>(row: &'a rusqlite::Row<'_>, column: usize) -> io::Result<&'a [u8]> {
    row.get_ref(column)
        .map_err(io::Error::other)?
        .as_blob()
        .map_err(io::Error::other)
}

pub(super) fn decode_task(row: &rusqlite::Row<'_>) -> io::Result<Option<PersistedRuntimeTask>> {
    apply_row(row, 2, serde_json::from_slice(blob(row, 1)?)?)
}

pub(super) fn apply_row(
    row: &rusqlite::Row<'_>,
    column: usize,
    mut task: PersistedRuntimeTask,
) -> io::Result<Option<PersistedRuntimeTask>> {
    Ok(apply_live(&mut task, blob(row, column)?).then_some(task))
}

pub(super) fn restore(
    db: &Connection,
    index: &mut PersistedRuntimeWorkIndex,
    live: bool,
) -> io::Result<()> {
    if !table_exists(db, TABLE)? {
        return Ok(());
    }
    let mut query = db
        .prepare(
            "SELECT task_id, CAST(json_group_array(json_array(
                 binding, wait_id, subscription_key, revision, generation)) AS BLOB)
             FROM runtime_work_ci_wait_removals GROUP BY task_id",
        )
        .map_err(io::Error::other)?;
    let mut rows = query.query([]).map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let id: String = row.get(0).map_err(io::Error::other)?;
        let Some(task) = index.tasks.get_mut(&id) else {
            if !live {
                return Err(invalid());
            }
            eprintln!("[runtime-work-store] orphaned CI wait removal");
            continue;
        };
        let bytes = blob(row, 1)?;
        if !live {
            // A backup must never silently omit a task.
            apply(task, bytes)?;
        } else if !apply_live(task, bytes) {
            index.tasks.remove(&id);
        }
    }
    Ok(())
}

#[test]
fn peers_apply_only_new_ci_removals_and_reload_after_other_writes() {
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("index.json");
    let path = root.path().join("tasks.sqlite");
    let owner = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    // Only shell runtimes persist local message echoes for other SQLite readers.
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        "".into(),
        "Task".into(),
        "claude_code",
    );
    let mut items = Vec::new();
    for key in ["a", "b", "c", "d", "e", "keep"] {
        task.runtime_handle["delegatedCiWait"]["scope"][format!("wait-{key}")] = Value::Bool(true);
        items.push(serde_json::json!({
            "subscription_key":key, "wait_for_event":true, "status":"armed"
        }));
    }
    task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS] = Value::Array(items);
    task.runtime_handle["userMessagePresentations"] = serde_json::json!([{
        "clientUserMessageId": "initial",
        "attachments": [{"id": 1, "local_path": "initial.txt"}]
    }]);
    owner.try_upsert_task(task).unwrap();
    drop(owner);
    // Model a pre-upgrade database before it has ever received a removal.
    let mut db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DROP TRIGGER runtime_work_ci_waits_replaced;
                      DROP TABLE runtime_work_ci_wait_removals;",
    )
    .unwrap();
    let writer = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let owner = RuntimeWorkStore::open_device(legacy.clone(), &path, false);
    assert!(owner.get_task_summary("task").is_some());
    let reader = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert!(reader.binding_task("task").unwrap().is_some());
    assert!(reader
        .pending_assignment_state_tasks("example", 1, "", 1)
        .unwrap()
        .is_empty());
    assert!(!table_exists(&writer, TABLE).unwrap());
    drop(writer);
    let peer = RuntimeWorkStore::open_device(legacy.clone(), &path, false);
    let lagging = RuntimeWorkStore::open_device(legacy, &path, false);
    let remove = |key: &str| {
        assert!(owner
            .remove_ci_wait("task", "scope", &format!("wait-{key}"), key, "wait-keep")
            .unwrap())
    };
    let visible = |store: &RuntimeWorkStore| {
        let task = store.get_task_summary("task").unwrap();
        (task.snapshot_revision, task.runtime_handle)
    };
    let projection = || {
        peer.read_task("task", |task| {
            let items = task.runtime_handle[CONNECTION_EVENT_SUBSCRIPTIONS]
                .as_array()
                .unwrap();
            (
                items.as_ptr(),
                task.task_list_connection_events
                    .slots
                    .get()
                    .cloned()
                    .flatten(),
            )
        })
        .unwrap()
    };
    let original = projection().0;
    let scans = || peer.index.lock().unwrap().tasks.attachment_full_scans;
    let before_removals = scans();
    remove("a");
    assert!(
        reader.binding_task("task").unwrap().unwrap().runtime_handle["delegatedCiWait"]["scope"]
            .get("wait-a")
            .is_none()
    );
    let first = projection().1.unwrap();
    remove("b");
    remove("c");
    let (items, slots) = projection();
    assert_eq!(items, original);
    assert!(Arc::ptr_eq(&first, &slots.unwrap()));
    assert_eq!(
        peer.task_attachment_path("task", Some(1), None).unwrap().1,
        "initial.txt"
    );
    assert_eq!(scans(), before_removals);
    assert_eq!(visible(&peer), visible(&owner));

    // A checkpoint can fold just a prefix of another reader's pending changes.
    peer.checkpoint_ci_waits(Instant::now() + Duration::from_secs(5))
        .unwrap();
    remove("d");
    assert_eq!(visible(&lagging), visible(&owner));
    owner
        .try_update_task("task", |task| {
            task.runtime_handle["executionRequest"]["user_id"] = serde_json::json!(42);
        })
        .unwrap()
        .unwrap();
    remove("e");
    let check_owner = |reader: &RuntimeWorkStore| {
        assert_eq!(
            reader.read_task("task", |task| {
                task.runtime_handle["executionRequest"]["user_id"].as_i64()
            }),
            Some(Some(42))
        );
        assert_eq!(visible(reader), visible(&owner));
    };
    check_owner(&peer);
    // A gap before an otherwise valid point removal must not hide a changed owner.
    let sql = Connection::open(&path).unwrap();
    assert_eq!(
        sql.execute(
            "DELETE FROM runtime_work_changes WHERE generation =
             (SELECT generation - 1 FROM runtime_work_import)",
            []
        )
        .unwrap(),
        1
    );
    check_owner(&lagging);
    let owner_slots = || {
        owner
            .read_task("task", |task| {
                task.task_list_connection_events
                    .slots
                    .get()
                    .cloned()
                    .flatten()
            })
            .unwrap()
            .unwrap()
    };
    let slots = owner_slots();
    let before_append = scans();
    owner
        .record_shell_message(
            "task",
            "turn",
            Some(serde_json::json!({
                "role":"user","id":"message","turnId":"turn","content":"Continue",
                "attachments":[{"id": 2, "local_path": "next.txt"}]
            })),
            None,
            |_| {},
        )
        .unwrap();
    assert!(Arc::ptr_eq(&slots, &owner_slots()));
    for store in [&owner, &peer] {
        assert_eq!(
            store.task_attachment_path("task", Some(1), None).unwrap().1,
            "initial.txt"
        );
        assert_eq!(
            store.task_attachment_path("task", Some(2), None).unwrap().1,
            "next.txt"
        );
        assert_eq!(
            store
                .task_attachment_path("task", Some(1), Some("next.txt"))
                .unwrap_err()
                .code,
            "workspace_access_denied"
        );
    }
    assert_eq!(scans(), before_append);
    assert_eq!(
        owner.read_task("task", |task| task
            .projected_ci_subscription("keep")
            .is_some()),
        Some(true)
    );
    assert_eq!(
        owner.read_task("task", |task| task.projected_ci_subscription("e").is_none()),
        Some(true)
    );
}

#[test]
fn corrupt_ci_removal_isolates_its_task_and_rejects_partial_export() {
    use crate::runtime_work::store::assignment_tasks::STATE_BATCH;
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("index.json");
    let path = root.path().join("runtime.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    for i in 0..=STATE_BATCH {
        let mut task = RuntimeTaskLink::new_pending(
            format!("task-{i:03}"),
            root.path().to_string_lossy().into_owned(),
            "Issue".into(),
        );
        task.runtime = "acp".into();
        task.runtime_handle["origin"] = serde_json::json!({
            "type":"issue_dispatch", "initiatedBy":"stand_in", "projectStore":"cloud",
            "trigger":"assignment", "roundId":"direct", "assignmentId":"assignment",
            "humanAssignmentId":"assignment", "backendUrl":"backend", "userId":7
        });
        store.try_upsert_task(task).unwrap();
    }
    drop(store);
    let valid = format!("task-{STATE_BATCH:03}");
    Connection::open(&path)
        .unwrap()
        .execute(
            "INSERT INTO runtime_work_ci_wait_removals
             (task_id, wait_id, binding, subscription_key, revision, generation)
             SELECT task_id,'missing','scope','key','1',1 FROM runtime_work_tasks WHERE task_id<>?1",
            [&valid],
        )
        .unwrap();
    let reopened = RuntimeWorkStore::open_device(legacy, &path, false);
    assert!(reopened.get_task(&valid).is_some());
    assert!(reopened.get_task("task-000").is_none());
    assert!(reopened
        .pending_assignment_state_tasks("backend", 7)
        .unwrap()
        .is_empty());
    let visible = reopened
        .pending_assignment_state_tasks("backend", 7)
        .unwrap();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].local_task_id, valid);
    let db = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert_eq!(
        db.export_legacy(&root.path().join("export.json"))
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
}
