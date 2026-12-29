// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Build missing history links only on demand. A completed batch is durable, so
//! another reader can take over after interruption without duplicating attempts.
use super::*;

// The newest run marks the boundary of old data until a new writer takes
// over. Record that boundary once before the first already-indexed append.
// Internal progress and attempt links share the project/run lifetime via
// parent_id. They are not project content and must not change its fingerprint.
pub(super) fn preserve_boundary(
    connection: &Connection,
    project: &str,
    stamp: &str,
) -> Result<(), TaskRuntimeError> {
    let mut latest = connection.prepare_cached(
        "SELECT rowid FROM (
             SELECT rowid,path FROM loop_items INDEXED BY idx_loop_items_project_type
              WHERE cloud_project_id=?1 AND resource_type='automation_run' ORDER BY rowid DESC LIMIT 1
         ) WHERE path IS NULL",
    )?;
    let boundary: Option<i64> = latest.query_row([project], |row| row.get(0)).optional()?;
    if let Some(boundary) = boundary {
        let saved = connection.execute(
            "INSERT INTO loop_items(id,resource_type,parent_id,sequence_number,created_at,updated_at)
             VALUES ('automation-cursor:' || ?1,'automation_history_cursor',?1,?2,?3,?3)
             ON CONFLICT(id) DO UPDATE SET sequence_number=excluded.sequence_number
               WHERE resource_type='automation_history_cursor' AND parent_id=?1",
            params![project, boundary, stamp],
        )?;
        if saved != 1 {
            return Err(TaskRuntimeError::Invalid(
                "Invalid automation history cursor".into(),
            ));
        }
    }
    Ok(())
}

// The implicit rowid suffix on the project/type index bounds each seek.
pub(super) const BACKLOG: &str = "
    bounds AS MATERIALIZED (
        SELECT coalesce(cursor.sort_order,0) AS lo,
               max(coalesce(cursor.sequence_number,0),coalesce((
                   SELECT CASE WHEN path IS NULL THEN rowid END
                     FROM loop_items INDEXED BY idx_loop_items_project_type
                    WHERE cloud_project_id=?1 AND resource_type='automation_run'
                    ORDER BY rowid DESC LIMIT 1),0)) AS hi
          FROM (SELECT 1)
          LEFT JOIN loop_items cursor ON cursor.id='automation-cursor:' || ?1
           AND cursor.resource_type='automation_history_cursor' AND cursor.parent_id=?1
    ), backlog AS MATERIALIZED (
        SELECT max(lo,hi) AS boundary,
               EXISTS(SELECT 1 FROM loop_items INDEXED BY idx_loop_items_project_type
                       WHERE cloud_project_id=?1 AND resource_type='automation_run'
                         AND rowid>(SELECT lo FROM bounds) AND rowid<=(SELECT hi FROM bounds)) AS missing_keys
          FROM bounds
    )";

struct Build {
    path: PathBuf,
    project: String,
    worker: std::thread::JoinHandle<Result<(), TaskRuntimeError>>,
}

// Only an actual history miss starts work. Do not share the request-side
// connection mutex or create a database if a project disappears in the meantime.
static BUILDS: Mutex<Vec<Build>> = Mutex::new(Vec::new());
const MAX_BUILDS: usize = 4;

pub(super) fn start(path: &Path, project: &str) -> Result<(), TaskRuntimeError> {
    let mut builds = BUILDS.lock().map_err(|_| TaskRuntimeError::LockPoisoned)?;
    if let Some(index) = builds
        .iter()
        .position(|build| build.path == path && build.project == project)
    {
        if !builds[index].worker.is_finished() {
            return Ok(());
        }
        // Report a failed background write on the next affected read. Its
        // committed cursor is still usable after the underlying fault clears.
        builds.swap_remove(index).worker.join().map_err(|_| {
            TaskRuntimeError::ProviderRequest("Local history indexing was interrupted.".into())
        })??;
    }
    builds.retain(|build| !build.worker.is_finished());
    if builds.len() >= MAX_BUILDS {
        return Err(TaskRuntimeError::ProviderRequest(
            "Local history indexing is busy. Try this request again later.".into(),
        ));
    }
    let database = path.to_owned();
    let id = project.to_owned();
    let worker = std::thread::Builder::new()
        .name("automation-history".into())
        .spawn(move || {
            let result = finish(&database, &id);
            if let Err(error) = &result {
                crate::logging::log_executor_event(
                    "local automation history indexing stopped",
                    &[("error", error.to_string())],
                );
            }
            result
        })
        .map_err(|error| TaskRuntimeError::ProviderRequest(error.to_string()))?;
    builds.push(Build {
        path: path.to_owned(),
        project: project.to_owned(),
        worker,
    });
    Ok(())
}

#[cfg(test)]
pub(super) fn wait_for_build(path: &Path, project: &str) {
    let mut builds = BUILDS.lock().unwrap();
    if let Some(index) = builds
        .iter()
        .position(|build| build.path == path && build.project == project)
    {
        let build = builds.swap_remove(index);
        drop(builds);
        build.worker.join().unwrap().unwrap();
    }
}

fn writer(path: &Path, timeout: Duration) -> Result<Connection, TaskRuntimeError> {
    let connection =
        Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(timeout)?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    Ok(connection)
}

// A small history can be ready on first open. Never wait for another writer
// or run more than one fixed-size transaction on the foreground path.
pub(super) fn try_small_batch(path: &Path, project: &str) -> Result<bool, TaskRuntimeError> {
    if BUILDS
        .lock()
        .map_err(|_| TaskRuntimeError::LockPoisoned)?
        .iter()
        .any(|build| build.path == path && build.project == project && !build.worker.is_finished())
    {
        return Ok(false);
    }
    match writer(path, Duration::ZERO)
        .and_then(|mut connection| advance(&mut connection, project, true))
    {
        Err(TaskRuntimeError::Database(error))
            if matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) =>
        {
            Ok(false)
        }
        result => result.map(|_| true),
    }
}

fn finish(path: &Path, project: &str) -> Result<(), TaskRuntimeError> {
    let mut connection = writer(path, Duration::from_secs(5))?;
    while advance(&mut connection, project, false)? {
        std::thread::yield_now();
    }
    Ok(())
}

pub(super) fn advance(
    connection: &mut Connection,
    project: &str,
    foreground: bool,
) -> Result<bool, TaskRuntimeError> {
    static BATCH: LazyLock<String> = LazyLock::new(|| {
        format!(
            "WITH {BACKLOG}
         SELECT lo,hi,(SELECT MAX(rowid) FROM (
             SELECT rowid FROM loop_items INDEXED BY idx_loop_items_project_type
              WHERE cloud_project_id=?1 AND resource_type='automation_run'
                AND rowid>(SELECT lo FROM bounds) AND rowid<=(SELECT hi FROM bounds)
              ORDER BY rowid LIMIT ?2))
         FROM bounds"
        )
    });
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (lo, boundary, hi): (i64, i64, Option<i64>) = tx.query_row(
        &BATCH,
        params![project, if foreground { 16 } else { 128 }],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if let Some(hi) = hi {
        index_runs(&tx, project, lo, hi)?;
    }
    let changed = if hi.is_none() || (foreground && hi == Some(boundary)) {
        index_attempts(&tx, project, if foreground { 32 } else { 512 })?
    } else {
        true
    };
    tx.commit()?;
    Ok(changed)
}

fn index_runs(
    connection: &Connection,
    project: &str,
    lo: i64,
    hi: i64,
) -> Result<(), TaskRuntimeError> {
    let stamp = now();
    // Coalesce all historical runs for the same Issue into one execution seek.
    connection.execute(
        "INSERT INTO loop_items(id,resource_type,parent_id,task_id,created_at,updated_at)
         SELECT 'automation-history:' || hex(?1) || '/' || hex(json_extract(metadata,'$.issueId')),
                'automation_history_issue',?1,json_extract(metadata,'$.issueId'),?4,?4
           FROM loop_items INDEXED BY idx_loop_items_project_type
          WHERE cloud_project_id=?1 AND resource_type='automation_run' AND path IS NULL
            AND rowid>?2 AND rowid<=?3
         ON CONFLICT(id) DO NOTHING",
        params![project, lo, hi, stamp],
    )?;
    connection.execute(
        "UPDATE loop_items INDEXED BY idx_loop_items_project_type
            SET path='/automation/' || hex(json_extract(metadata,'$.automationId')) || '/' || created_at || '/' || id
          WHERE cloud_project_id=?1 AND resource_type='automation_run' AND path IS NULL
            AND rowid>?2 AND rowid<=?3",
        params![project, lo, hi],
    )?;
    let saved = connection.execute(
        "INSERT INTO loop_items(id,resource_type,parent_id,sort_order,created_at,updated_at)
         VALUES ('automation-cursor:' || ?1,'automation_history_cursor',?1,?2,?3,?3)
         ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order,updated_at=excluded.updated_at
           WHERE resource_type='automation_history_cursor' AND parent_id=?1",
        params![project, hi, stamp],
    )?;
    if saved != 1 {
        return Err(TaskRuntimeError::Invalid(
            "Could not advance automation history".into(),
        ));
    }
    Ok(())
}

// Group bounded execution IDs in SQLite to update all Issue cursors in bulk.
// No bodies, prompts or task descriptions pass through the batch.
fn index_attempts(
    connection: &Connection,
    project: &str,
    budget: i64,
) -> Result<bool, TaskRuntimeError> {
    // Share the same 512-row budget across the selected Issues. A single
    // long-lived Issue should not need a transaction for every 32 attempts.
    let (batch, quota): (String, i64) = connection.query_row(
        "WITH tickets AS MATERIALIZED (
             SELECT rowid,task_id,sort_order FROM loop_items INDEXED BY idx_loop_items_parent_type
              WHERE parent_id=?1 AND resource_type='automation_history_issue' LIMIT 16
         ), budget AS MATERIALIZED (SELECT ?2 / max(1,count(*)) AS quota FROM tickets)
         SELECT json_group_array(json_object('row',ticket.rowid,'ids',(
             SELECT json_group_array(id) FROM (
                SELECT id FROM loop_item_executions INDEXED BY ix_exec_item_latest
                 WHERE loop_item_id=ticket.task_id AND id>ticket.sort_order ORDER BY id LIMIT (SELECT quota FROM budget)
             )
         ))), (SELECT quota FROM budget) FROM tickets ticket",
        params![project, budget],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if batch == "[]" {
        return Ok(false);
    }
    connection.execute(
        "INSERT INTO loop_items(id,resource_type,parent_id,sort_order,created_at,updated_at)
         SELECT 'automation-attempt:' || e.id,'automation_run_attempt',r.id,e.id,e.created_at,e.created_at
           FROM json_each(?2) ticket
          CROSS JOIN json_each(ticket.value,'$.ids') page
          CROSS JOIN loop_item_executions e
          CROSS JOIN loop_items r
          WHERE e.id=page.value AND e.cloud_project_id=?1
            AND r.id=CAST(json_extract(e.execution_payload,'$.automation_run_id') AS TEXT)
            AND r.resource_type='automation_run' AND r.cloud_project_id=?1
            AND e.loop_item_id=json_extract(r.metadata,'$.issueId')
         ON CONFLICT(id) DO NOTHING",
        params![project, batch],
    )?;
    connection.execute(
        "DELETE FROM loop_items WHERE rowid IN
          (SELECT json_extract(value,'$.row') FROM json_each(?1) WHERE json_array_length(value,'$.ids')<?2)",
        params![batch, quota],
    )?;
    connection.execute(
        "UPDATE loop_items AS ticket SET sort_order=json_extract(page.value,'$.ids[#-1]')
           FROM json_each(?1) page
          WHERE ticket.rowid=json_extract(page.value,'$.row') AND json_array_length(page.value,'$.ids')=?2",
        params![batch, quota],
    )?;
    Ok(true)
}
