// SPDX-License-Identifier: Apache-2.0

use super::super::store::exclude_archive_references;
use super::*;
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use std::{io, time::SystemTime};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub(super) fn index_is_absent(id: &str) -> Result<bool> {
    let home = crate::agents::wework_codex_home();
    let db = super::super::native_transcript::codex_state_home(&home).join("state_5.sqlite");
    if !db.try_exists()? {
        return Ok(true);
    }
    index_is_absent_at(&db, id)
}

pub(super) fn index_is_absent_at(db: &Path, id: &str) -> Result<bool> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    Ok(conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM threads WHERE id=?)",
        [id],
        |r| r.get(0),
    )?)
}

// An index may point at a previous Home or a rollout with a different date.
// Check native identities and history references inside both live and archived rollouts.
fn protect_rollouts(
    dir: &Path,
    candidates: &mut HashMap<String, String>,
    inventory: &mut Vec<(PathBuf, Option<SystemTime>)>,
) -> Result<()> {
    let entries = match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() => {
            inventory.push((dir.to_owned(), Some(meta.modified()?)));
            fs::read_dir(dir)?
        }
        Ok(_) => return Err("Unexpected rollout directory type".into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            inventory.push((dir.to_owned(), None));
            return Ok(());
        }
        Err(err) => return Err(err.into()),
    };
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            protect_rollouts(&entry.path(), candidates, inventory)?;
            continue;
        }
        if kind.is_symlink() {
            return Err("Cannot verify linked rollout history".into());
        }
        let path = entry.path();
        if !crate::agents::is_rollout_path(&path) {
            continue;
        }
        if !kind.is_file() {
            return Err("Cannot verify non-regular rollout entry".into());
        }
        exclude_archive_references(candidates, entry.file_name().as_encoded_bytes());
        let header = crate::agents::read_rollout_header(&path)?;
        if header["type"] != "session_meta" || !header["payload"]["id"].is_string() {
            return Err("Cannot verify rollout identity".into());
        }
        let meta = &header["payload"];
        exclude_archive_references(candidates, &serde_json::to_vec(&meta["source"])?);
        for id in [
            &meta["id"],
            &meta["session_id"],
            &meta["parent_thread_id"],
            &meta["forked_from_id"],
            &meta["history_base"]["thread_id"],
        ] {
            if let Some(id) = id.as_str() {
                candidates.remove(id);
            }
        }
    }
    Ok(())
}

fn attach(db: &Connection, path: &Path, schema: &str) -> Result<bool> {
    if !path.try_exists()? {
        return Ok(false);
    }
    db.execute(
        &format!("ATTACH DATABASE ? AS {schema}"),
        [path.to_string_lossy()],
    )?;
    Ok(true)
}

fn eligibility(db: &Connection, state: &Path) -> Result<String> {
    let mut sql = String::from("archived=1 AND project_id IS NULL AND is_pinned=0
        AND attached_thread_parent_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM thread_spawn_edges WHERE parent_thread_id=t.id OR child_thread_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM threads WHERE attached_thread_parent_id=t.id)");
    let mut tables = vec![
        "thread_attachments",
        "thread_dynamic_tools",
        "thread_read_receipts",
        "guardian_review_feedback",
    ];
    for (name, schema, related) in [
        (
            "thread_history_1.sqlite",
            "history",
            &[
                "history.thread_items",
                "history.thread_turns",
                "history.thread_realtime_items",
                "history.thread_history_projection_state",
            ][..],
        ),
        (
            "goals_1.sqlite",
            "goals",
            &[
                "goals.thread_goals",
                "goals.thread_goal_continuation_deferrals",
            ][..],
        ),
        (
            "queue_1.sqlite",
            "queue",
            &["queue.queued_items", "queue.queued_thread_revisions"][..],
        ),
        (
            "memories_1.sqlite",
            "memories",
            &["memories.stage1_outputs"][..],
        ),
    ] {
        if attach(db, &state.join(name), schema)? {
            tables.extend(related);
        }
    }
    for table in tables {
        sql.push_str(&format!(
            " AND NOT EXISTS(SELECT 1 FROM {table} WHERE thread_id=t.id)"
        ));
    }
    sql.push_str(" AND NOT EXISTS(SELECT 1 FROM session_model_ids WHERE session_id=t.id)");
    Ok(sql)
}

fn exclude_project_links(db: &Connection, candidates: &mut HashMap<String, String>) -> Result<()> {
    // Each source is scanned once, including nested references in execution payloads.
    let queries = [
        "SELECT task_id,source_task_binding_id,source_task_snapshot,metadata FROM tasks.loop_items",
        "SELECT runtime_task_id,runtime_instance_id,execution_payload FROM tasks.loop_item_executions",
        "SELECT task_id,metadata FROM tasks.loop_item_comments",
        "SELECT task_id FROM tasks.stand_in_telemetry_runs",
    ];
    for query in queries {
        let mut statement = db.prepare(query)?;
        let columns = statement.column_count();
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            for column in 0..columns {
                if let rusqlite::types::ValueRef::Text(value) = row.get_ref(column)? {
                    exclude_archive_references(candidates, value);
                }
            }
        }
    }
    Ok(())
}

pub(super) fn collect(
    home: &Path,
    state: &Path,
    store: &RuntimeWorkStore,
    tasks: &Path,
) -> Result<()> {
    let path = state.join("state_5.sqlite");
    if !path.try_exists()? {
        return Ok(());
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let mut candidates = HashMap::new();
    {
        let mut query = db.prepare("SELECT id,rollout_path FROM threads WHERE archived=1")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let path: String = row.get(1)?;
            if matches!(
                crate::agents::existing_rollout_path(Path::new(&path)),
                Ok(None)
            ) {
                let id: String = row.get(0)?;
                if uuid::Uuid::parse_str(&id).is_ok() {
                    candidates.insert(id, path);
                }
            }
        }
    }
    if candidates.is_empty() {
        return Ok(());
    }
    let eligible = eligibility(&db, state)?;
    let mut remaining = HashMap::new();
    {
        let mut query = db.prepare(&format!(
            "SELECT EXISTS(SELECT 1 FROM threads AS t WHERE t.id=? AND {eligible})"
        ))?;
        for (id, path) in candidates {
            if query.query_row([&id], |row| row.get::<_, bool>(0))? {
                remaining.insert(id, path);
            }
        }
    }
    if remaining.is_empty() {
        return Ok(());
    }
    db.pragma_update(None, "foreign_keys", true)?;
    let has_tasks = attach(&db, tasks, "tasks")?;
    let task_version =
        |db: &Connection| db.query_row("PRAGMA tasks.data_version", [], |row| row.get::<_, i64>(0));
    let version = if has_tasks {
        let before = task_version(&db)?;
        exclude_project_links(&db, &mut remaining)?;
        Some(before)
    } else {
        None
    };
    if remaining.is_empty() {
        return Ok(());
    }
    let mut inventory = Vec::new();
    for dir in ["sessions", "archived_sessions"] {
        protect_rollouts(&home.join(dir), &mut remaining, &mut inventory)?;
    }
    if remaining.is_empty() {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(previous) = version {
        if task_version(&tx)? != previous {
            exclude_project_links(&tx, &mut remaining)?;
        }
    } else if tasks.try_exists()? {
        return Ok(());
    }
    let locks = home.join("thread-writer-locks");
    fs::create_dir_all(&locks)?;
    let coordination = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(locks.join(".coordination.lock"))?;
    coordination.try_lock()?;
    // A native writer may have moved or published a rollout during inventory.
    // Defer that sweep before removing any row.
    for (dir, modified) in inventory {
        let current = match fs::symlink_metadata(dir) {
            Ok(meta) => Some(meta.modified()?),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        if current != modified {
            return Ok(());
        }
    }
    let result = store.with_unreferenced_archive_ids(remaining, |available| {
        let mut delete = tx
            .prepare(&format!(
                "DELETE FROM threads AS t WHERE id=?1 AND rollout_path=?2 AND {eligible}"
            ))
            .map_err(io::Error::other)?;
        for (id, path) in available {
            if matches!(
                crate::agents::existing_rollout_path(Path::new(path)),
                Ok(None)
            ) && !locks.join(format!("{id}.lock")).try_exists()?
            {
                delete
                    .execute(params![id, path])
                    .map_err(io::Error::other)?;
            }
        }
        drop(delete);
        tx.commit().map_err(io::Error::other)
    });
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
        Err(error) => Err(error.into()),
    }
}
