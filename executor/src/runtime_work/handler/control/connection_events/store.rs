//! Indexed storage for connection consumers and collectors. No hot path loads a whole journal.
use super::*;
use rusqlite::{params, Connection, Transaction};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

mod dispatch;
mod receipts;
pub(super) use dispatch::dispatch_batch;
#[cfg(test)]
pub(in crate::runtime_work::handler) use receipts::test_merge_failure;
pub(super) use receipts::Renewal;

// An executor owns one event database. Queue its writes before acquiring a SQLite lock.
static WRITER: Mutex<()> = Mutex::new(());

const TASK_PROJECTION_SQL: &str = "SELECT section,id,metadata FROM records
    WHERE section='operations' AND task=?1
      AND status IN ('preparing','armed','pending','resuming_goal','needs_attention','error','delivered')
      AND metadata<>'null'";

// A cancelled or delivered operation is relevant to a role stop only while
// the journal is still waiting for the task write.
const ACTIVE_TASK_WAITS_SQL: &str =
    "SELECT section,id,value FROM records INDEXED BY records_task_active
    WHERE section='operations' AND active=1 AND task=?1
    AND status IN ('preparing','armed','pending')
    UNION ALL
    SELECT section,id,value FROM records INDEXED BY records_ci_settlement
    WHERE section='operations' AND active=1 AND task=?1 AND expires IS NULL
    AND status IN ('needs_attention','cancelled','delivered')
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_settlement_pending')=1 ELSE 0 END";

// Use the identical expression in the active index and the release query.
// Non-pending rows never need their provider payload parsed for this key.
macro_rules! local_ci_wakeup {
    () => {
        "CASE WHEN status='pending' THEN CASE WHEN json_valid(value) THEN
            json_type(value,'$.ci_binding')='text'
            AND json_type(value,'$.pending_wakeup')='true'
            AND json_extract(value,'$.cloud_subscription') IS NULL
        ELSE 0 END ELSE 0 END"
    };
}

const PENDING_TASK_SQL: &str = concat!(
    "SELECT section,id,value FROM records INDEXED BY records_task_active
     WHERE section='operations' AND active=1 AND task=?1 AND status='pending' AND ",
    local_ci_wakeup!(),
    "=1 AND id>?2 ORDER BY id LIMIT 1"
);

// Invalid history must not prevent building the index for other tasks. A
// binary sentinel cannot collide with the text operation ID. Include it in
// lookups so malformed rows for this task still fail the JSON check below.
macro_rules! operation_key {
    () => {
        "CASE WHEN json_valid(value) THEN json_extract(value,'$.operation_id') ELSE X'' END"
    };
}

// The raw predicate also keeps the original v1 expression index usable.
macro_rules! matches_operation {
    () => {
        concat!(
            operation_key!(),
            " IN (?2, X'') AND json_extract(value,'$.operation_id')=?2"
        )
    };
}

const CANCELLED_OPERATION_SQL: &str = concat!(
    "SELECT EXISTS(SELECT 1 FROM records INDEXED BY records_task_operation
     WHERE section='operations' AND task=?1 AND status='cancelled' AND ",
    matches_operation!(),
    ")"
);

// Build the cancellation lookup first so old stores can use it while the
// remaining indexes are prepared.
const TASK_OPERATION_INDEXES: &str = concat!("
    CREATE INDEX IF NOT EXISTS records_task_ci_waits
        ON records(
            task,
            CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.ci_binding') END,
            CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END,
            id
        )
        WHERE section='operations' AND active=1
          AND status IN ('preparing','armed','pending')
          AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.wait_for_event')=1 ELSE 0 END;
    CREATE INDEX IF NOT EXISTS records_task_operation
        ON records(section,task,status,", operation_key!(), ")
        WHERE section='operations';
    CREATE INDEX IF NOT EXISTS records_task_active
        ON records(task,status,", local_ci_wakeup!(), ",id) WHERE section='operations' AND active=1;
    CREATE INDEX IF NOT EXISTS records_ci_settlement
        ON records(task) WHERE section='operations' AND active=1 AND expires IS NULL
        AND status IN ('needs_attention','cancelled','delivered')
        AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_settlement_pending')=1 ELSE 0 END;
    CREATE INDEX IF NOT EXISTS records_task_binding
        ON records(task,CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_binding') END)
        WHERE section='operations';
    CREATE INDEX IF NOT EXISTS records_task_projection
        ON records(section,task,status)
        WHERE section='operations' AND metadata<>'null';");

pub(super) enum Scope<'a> {
    Row(&'a str, &'a str),
    Task(&'a str),
    TaskBinding(&'a str, Option<&'a str>),
    TaskBindingWithTimers(&'a str, &'a str),
    MergeWaits(&'a str, &'a str),
    Replacement(&'a str, String),
    AwaitingEvent(&'a str),
    ActiveTaskWaits(&'a str),
    PendingTask(&'a str, &'a str),
    Waiting(&'a str),
    TaskProjection(&'a str),
    TaskEvents(&'a str),
    InquiryTask(&'a str),
    InquiryUser(&'a str),
    InquiryIntake(&'a str),
    InquirySource(&'a str),
    Source(&'a str),
    SourceConsumers(&'a str),
    Activation(&'a str, &'a str),
    Cloud(&'a str),
    #[cfg(test)]
    ActiveOperations,
    InquiryPolling(bool),
    Maintenance(i64, &'a RuntimeWorkStore),
    MergeReceipt(&'a str, i64),
    PendingStops,
    #[cfg(test)]
    All,
}

fn storage(error: impl std::fmt::Display) -> AppIpcError {
    AppIpcError::new("control_storage_failed", error.to_string())
}

// Goal notifications are synchronous and do not take the async send gate.
// Lock before reading the journal and through the task write. Fixed stripes
// bound memory without holding the global SQLite writer over task I/O.
pub(super) struct ProjectionGuard<'a> {
    pub(super) task: &'a str,
    _lock: MutexGuard<'static, ()>,
}

pub(super) fn lock_projection(task: &str) -> ProjectionGuard<'_> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    static LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];
    let mut hash = DefaultHasher::new();
    task.hash(&mut hash);
    let lock = &LOCKS[hash.finish() as usize % LOCKS.len()];
    ProjectionGuard {
        task,
        _lock: serialize(lock),
    }
}

// These gates contain no data. Each holder reads the authoritative journal again.
fn serialize(gate: &Mutex<()>) -> MutexGuard<'_, ()> {
    gate.lock().unwrap_or_else(|error| {
        gate.clear_poison();
        error.into_inner()
    })
}

fn lock_writer() -> MutexGuard<'static, ()> {
    serialize(&WRITER)
}

fn open(path: &Path) -> Result<Connection, AppIpcError> {
    std::fs::create_dir_all(path.parent().expect("event store parent")).map_err(storage)?;
    let mut connection = Connection::open(path).map_err(storage)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(storage)?;
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(storage)?;
    if version == 1 {
        return Ok(connection);
    }
    if version != 0 {
        return Err(storage("Unsupported connection event store version"));
    }
    connection
        .execute_batch("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL;")
        .map_err(storage)?;
    let transaction = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(storage)?;
    if transaction
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(storage)?
        == 1
    {
        transaction.commit().map_err(storage)?;
        return Ok(connection);
    }
    transaction
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS records (
        section TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        task TEXT, source TEXT, status TEXT, expires INTEGER, cloud TEXT, active INTEGER NOT NULL, metadata TEXT NOT NULL, waiting INTEGER NOT NULL, consuming INTEGER NOT NULL, consumers INTEGER NOT NULL DEFAULT 0, stop_pending INTEGER NOT NULL, stop_attempt INTEGER NOT NULL,
        PRIMARY KEY(section,id));
        CREATE INDEX IF NOT EXISTS records_task ON records(section,task,status);
        CREATE INDEX IF NOT EXISTS records_waiting ON records(section,task,waiting);
        CREATE INDEX IF NOT EXISTS records_active ON records(section,active,expires);
        CREATE INDEX IF NOT EXISTS records_source_status ON records(section,source,status);
        CREATE INDEX IF NOT EXISTS records_source ON records(section,source);
        CREATE INDEX IF NOT EXISTS records_status ON records(section,status);
        CREATE INDEX IF NOT EXISTS records_expiry ON records(section,expires);
        CREATE INDEX IF NOT EXISTS records_stops ON records(section,stop_pending,stop_attempt);
        CREATE INDEX IF NOT EXISTS records_cloud ON records(section,cloud);
        CREATE INDEX IF NOT EXISTS records_consumers ON records(section,consumers);
        CREATE INDEX IF NOT EXISTS records_consuming ON records(source,consuming);
        CREATE TRIGGER IF NOT EXISTS collector_insert AFTER INSERT ON records WHEN NEW.section='observations' BEGIN
          UPDATE records SET consumers=(SELECT COUNT(*) FROM records WHERE source=NEW.id AND consuming=1)
            WHERE section='observations' AND id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS consumer_insert AFTER INSERT ON records WHEN NEW.consuming=1 BEGIN
          UPDATE records SET consumers=consumers+1 WHERE section='observations' AND id=NEW.source;
        END;
        CREATE TRIGGER IF NOT EXISTS consumer_update AFTER UPDATE OF source,consuming ON records BEGIN
          UPDATE records SET consumers=consumers-OLD.consuming WHERE section='observations' AND id=OLD.source;
          UPDATE records SET consumers=consumers+NEW.consuming WHERE section='observations' AND id=NEW.source;
        END;
        CREATE TRIGGER IF NOT EXISTS consumer_delete AFTER DELETE ON records WHEN OLD.consuming=1 BEGIN
          UPDATE records SET consumers=consumers-1 WHERE section='observations' AND id=OLD.source;
        END;",
        )
        .map_err(storage)?;
    transaction
        .execute_batch(TASK_OPERATION_INDEXES)
        .map_err(storage)?;
    transaction
        .pragma_update(None, "user_version", 1)
        .map_err(storage)?;
    transaction.commit().map_err(storage)?;
    Ok(connection)
}

fn save(
    transaction: &Transaction<'_>,
    section: &str,
    id: &str,
    record: &Value,
) -> Result<(), AppIpcError> {
    // Preserve the stopped generation as a fence without retaining provider snapshots.
    let tombstone = (section == "observers"
        && record["status"] == "stopped"
        && record["cloud_stop_pending"] != true)
        .then(|| {
            json!({
                "id": id,
                "consumer_key": record["consumer_key"],
                "generation": record["generation"],
                "device_id": record["device_id"],
                "status": "stopped",
                "cloud_stop_pending": false,
                "stop_reason": record["stop_reason"],
                "change_request_number": record["change_request_number"],
            })
        });
    let record = tombstone.as_ref().unwrap_or(record);
    let value = serde_json::to_string(record).map_err(storage)?;
    let consuming = match section {
        "operations" => {
            !matches!(record["status"].as_str(), Some("cancelled" | "delivered"))
                && ci::settlement_status(record) != Some("failed")
        }
        "observers" => record["status"] != "stopped",
        "inquiries" => inquiries::is_collecting(record),
        _ => false,
    };
    let waiting = !record["waiting_goal"].is_null()
        && matches!(
            record["status"].as_str(),
            Some("preparing" | "armed" | "pending" | "resuming_goal")
        );
    let recover_ci = section == "operations"
        && (record["ci_settlement_pending"] == true || ci::queue_cleanup_pending(record));
    let active = match section {
        "operations" => {
            matches!(
                record["status"].as_str(),
                Some("preparing" | "armed" | "pending" | "resuming_goal")
            ) || recover_ci
                || record["cloud_cancel_pending"] == true
                || record["cloud_refresh_pending"] == true
        }
        "observers" => record["status"] != "stopped",
        "inquiries" => inquiries::is_active(record),
        receipts::WAITS => true,
        _ => false,
    };
    let metadata = if section == "observations" {
        let fields: serde_json::Map<String, Value> = record
            .as_object()
            .ok_or_else(|| storage("Invalid observation record"))?
            .iter()
            .filter(|(key, _)| !matches!(key.as_str(), "events" | "checkpoint"))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        serde_json::to_string(&fields).map_err(storage)?
    } else if section == "operations" && record["status"] == "cancelled" {
        "null".into()
    } else if section == "operations" && record["status"] == "delivered" {
        let projection = crate::runtime_work::response::task_connection_subscriptions([record]);
        serde_json::to_string(&projection.first()).map_err(storage)?
    } else if section == "operations" {
        let mut projection = public_subscription(record);
        if let Some(scope) = record.get("ci_binding") {
            projection["ci_binding"] = scope.clone();
        }
        if let Some(seq) = record.get("ci_wait_seq") {
            projection["ci_wait_seq"] = seq.clone();
        }
        serde_json::to_string(&projection).map_err(storage)?
    } else {
        "{}".into()
    };
    let cloud = record["cloud_subscription"]["id"]
        .as_str()
        .or_else(|| record["cloud_registration"]["subscription_id"].as_str())
        .or_else(|| {
            (section == "inquiries")
                .then(|| record["owner_key"].as_str())
                .flatten()
        });
    // The index tracks the next attempt. The event deadline stays in the payload.
    let expires = if recover_ci {
        None
    } else if section == "operations" && record["source"]["providerId"] == timer::ID {
        match record["status"].as_str() {
            Some("armed") => subscription_deadline(record),
            Some("preparing") => Some(now_ms().saturating_add(15_000)),
            // Preserve the scheduler's claim. An unclaimed receipt remains
            // immediately eligible for recovery by the existing dispatcher.
            Some("pending" | "resuming_goal") => Some(0),
            _ => None,
        }
    } else {
        record["expires_at"].as_i64()
    };
    transaction.execute("INSERT INTO records(section,id,value,task,source,status,expires,cloud,active,metadata,waiting,consuming,consumers,stop_pending,stop_attempt)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0,?13,?14) ON CONFLICT(section,id) DO UPDATE SET
        value=excluded.value,task=excluded.task,source=excluded.source,status=excluded.status,
        expires=CASE WHEN excluded.section='operations' AND excluded.expires=0
            AND excluded.status IN ('pending','resuming_goal') THEN COALESCE(records.expires,0)
            ELSE excluded.expires END,
        cloud=excluded.cloud,active=excluded.active,metadata=excluded.metadata,waiting=excluded.waiting,consuming=excluded.consuming,stop_pending=excluded.stop_pending,stop_attempt=excluded.stop_attempt",
        params![section,id,value,record["task_id"].as_str(),record["observation_id"].as_str(),record["status"].as_str(),expires,cloud,active,metadata,waiting,consuming,record["cloud_stop_pending"] == true,record["last_stop_attempt"].as_i64().unwrap_or(0)]).map_err(storage)?;
    Ok(())
}

// Older pending timers had no retry deadline. Restore only unfinished local
// timers without reading completed operations.
pub(super) fn recover_timer_retries(path: &Path) -> Result<(), AppIpcError> {
    if path.try_exists().map_err(storage)? {
        let _writer = lock_writer();
        open(path)?.execute(
            "UPDATE records SET expires=?1 WHERE section='operations' AND source IS NULL
             AND status IN ('preparing','pending','resuming_goal') AND active=1
             AND expires IS NULL AND json_valid(value) AND json_extract(value,'$.source.providerId')=?2",
            params![now_ms(), timer::ID],
        ).map_err(storage)?;
    }
    Ok(())
}

pub(super) fn next_timer(
    path: &Path,
    active: &[String],
) -> Result<Option<(String, i64)>, AppIpcError> {
    use rusqlite::OptionalExtension;
    if !path.try_exists().map_err(storage)? {
        return Ok(None);
    }
    open(path)?
        .query_row(
            "SELECT id,expires FROM records WHERE section='operations' AND active=1
             AND expires IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?1))
             ORDER BY expires LIMIT 1",
            [serde_json::to_string(active).map_err(storage)?],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(storage)
}

// Defer a claimed timer until recovery if delivery fails before saving a receipt.
pub(super) fn claim_due_timer(
    path: &Path,
    id: &str,
    deadline: i64,
) -> Result<Option<Value>, AppIpcError> {
    use rusqlite::OptionalExtension;
    let _writer = lock_writer();
    let now = now_ms();
    let value: Option<String> = open(path)?
        .query_row(
            "UPDATE records SET expires=?1 WHERE section='operations' AND id=?2
         AND active=1 AND expires=?3 AND expires<=?4 RETURNING value",
            params![now.saturating_add(15_000), id, deadline, now],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage)?;
    value
        .map(|raw| serde_json::from_str(&raw).map_err(storage))
        .transpose()
}

fn empty_state() -> Value {
    json!({"version":1,"operations":{},"observations":{},"observers":{},"inquiries":{}})
}

// During an upgrade the task index is available before the more selective CI
// indexes. Keep all predicates identical and only change the query plan. A
// prepared query on an up-to-date store costs no extra schema reads.
fn prepare_task_query<'db>(
    db: &'db Connection,
    sql: &str,
) -> Result<rusqlite::CachedStatement<'db>, AppIpcError> {
    const CI_INDEXES: [&str; 5] = [
        "records_task_operation",
        "records_task_active",
        "records_ci_settlement",
        "records_task_binding",
        "records_task_ci_waits",
    ];
    let error = match db.prepare_cached(sql) {
        Ok(statement) => return Ok(statement),
        Err(error) => error,
    };
    let missing = match &error {
        rusqlite::Error::SqliteFailure(_, Some(msg))
        | rusqlite::Error::SqlInputError { msg, .. } => msg.strip_prefix("no such index: "),
        _ => None,
    };
    if !missing.is_some_and(|name| CI_INDEXES.contains(&name)) {
        return Err(storage(error));
    }
    let mut early = sql.to_owned();
    for name in CI_INDEXES {
        early = early.replace(&format!("INDEXED BY {name}"), "INDEXED BY records_task");
    }
    db.prepare_cached(&early).map_err(storage)
}

fn load(connection: &Connection, scope: Scope<'_>) -> Result<Value, AppIpcError> {
    let mut state = empty_state();
    let now = now_ms();
    let (sql, args): (&str, Vec<&dyn rusqlite::ToSql>) = match &scope {
        Scope::Row(section, id) => ("SELECT section,id,value FROM records WHERE section=?1 AND id=?2", vec![section,id]),
        Scope::Task(task) => ("SELECT section,id,value FROM records WHERE section='operations' AND task=?1", vec![task]),
        Scope::TaskBinding(task, binding) => ("SELECT section,id,value FROM records INDEXED BY records_task_binding
            WHERE section='operations' AND task=?1 AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_binding') END IS ?2", vec![task,binding]),
        Scope::TaskBindingWithTimers(task, binding) => ("SELECT section,id,value FROM records INDEXED BY records_task_binding
            WHERE section='operations' AND task=?1 AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_binding') END IS ?2
            UNION ALL SELECT section,id,value FROM records INDEXED BY records_task_binding
            WHERE section='operations' AND task=?1 AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_binding') END IS NULL", vec![task,binding]),
        Scope::MergeWaits(task, id) => ("SELECT section,id,value FROM records WHERE section='operations' AND id=?2
            UNION ALL SELECT section,id,value FROM records INDEXED BY records_task_active
            WHERE section='operations' AND task=?1 AND active=1 AND status IN ('preparing','armed','pending') AND id<>?2", vec![task,id]),
        Scope::Replacement(id, old) => ("SELECT section,id,value FROM records WHERE section='operations'
            AND id IN (SELECT value FROM json_each(?2) UNION ALL SELECT ?1)", vec![id,old]),
        Scope::AwaitingEvent(task) => ("SELECT section,id,value FROM records WHERE section='operations' AND task=?1 AND status IN ('preparing','armed')", vec![task]),
        Scope::ActiveTaskWaits(task) => (ACTIVE_TASK_WAITS_SQL, vec![task]),
        Scope::PendingTask(task, after) => (PENDING_TASK_SQL, vec![task, after]),
        Scope::TaskProjection(task) => (TASK_PROJECTION_SQL, vec![task]),
        Scope::Waiting(task) => ("SELECT section,id,value FROM records WHERE section='operations' AND task=?1 AND waiting=1", vec![task]),
        Scope::TaskEvents(task) => ("SELECT section,id,value FROM records WHERE section='operations' AND task=?1 UNION ALL SELECT section,id,value FROM records WHERE section='observations' AND id IN (SELECT source FROM records WHERE section='operations' AND task=?1)", vec![task]),
        Scope::InquiryTask(task) => ("SELECT section,id,value FROM records WHERE section='inquiries' AND task=?1", vec![task]),
        Scope::InquiryUser(user) => ("SELECT section,id,value FROM records WHERE section='inquiries' AND cloud=?1", vec![user]),
        Scope::InquiryIntake(user) => ("SELECT section,id,value FROM records WHERE section='inquiries' AND cloud=?1 AND expires>?2 AND (active=1 OR status IN ('closed','revoked'))",vec![user,&now]),
        Scope::InquirySource(source) => ("SELECT section,id,value FROM records WHERE section='inquiries' AND source=?1 AND active=1",vec![source]),
        Scope::Source(id) => ("SELECT section,id,value FROM records WHERE section='observations' AND id=?1 UNION ALL SELECT section,id,value FROM records WHERE section='operations' AND source=?1 AND status='armed' UNION ALL SELECT section,id,value FROM records WHERE section='inquiries' AND source=?1 AND consuming=1", vec![id]),
        Scope::SourceConsumers(id) => ("SELECT section,id,value FROM records WHERE section='operations' AND source=?1 AND status='armed'", vec![id]),
        Scope::Activation(source, id) => ("SELECT section,id,value FROM records WHERE section='observations' AND id=?1 UNION ALL SELECT section,id,value FROM records WHERE section='operations' AND source=?1 AND status='armed' UNION ALL SELECT section,id,value FROM records WHERE section='operations' AND id=?2 AND status IS NOT 'armed'", vec![source,id]),
        Scope::Cloud(id) => ("SELECT section,id,value FROM records WHERE section='operations' AND cloud=?1", vec![id]),
        #[cfg(test)]
        Scope::ActiveOperations => (dispatch::ACTIVE_OPERATIONS, vec![&now]),
        Scope::InquiryPolling(true) => ("SELECT section,id,value FROM records INDEXED BY records_status WHERE section='inquiries' AND active=1 AND status IN ('submitting','receipting','waiting','archived','recovered') AND expires>?1 UNION ALL SELECT section,id,value FROM records WHERE section='inquiries' AND active=1 AND expires<=?1 UNION ALL SELECT section,id,value FROM records WHERE section='inquiries' AND active=1 AND expires IS NULL", vec![&now]),
        Scope::InquiryPolling(false) => ("SELECT section,id,value FROM records INDEXED BY records_status WHERE section='inquiries' AND active=1 AND status IN ('waiting','recovered')", vec![]),
        Scope::MergeReceipt(id, at) => ("SELECT section,id,value FROM records WHERE section=?1 AND id=?2 AND (active=1 OR expires>?3)", vec![&merge_failure::SECTION,id,at]),
        Scope::Maintenance(at, _) => ("SELECT section,id,value FROM records WHERE section='observers' AND active=1 AND expires<=?1 ORDER BY expires LIMIT 100", vec![at]),
        Scope::PendingStops => ("SELECT section,id,value FROM records WHERE section='observers' AND stop_pending=1 ORDER BY stop_attempt LIMIT 1", vec![]),
        #[cfg(test)]
        Scope::All => ("SELECT section,id,value FROM records", vec![]),
    };
    let mut statement = prepare_task_query(connection, sql)?;
    let rows = statement
        .query_map(args.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(storage)?;
    for row in rows {
        let (section, id, value) = row.map_err(storage)?;
        state[&section][&id] = serde_json::from_str(&value).map_err(storage)?;
    }
    Ok(state)
}

// Cloud cancellations stay active until acknowledged. They are not settlement work.
const PENDING_CI_SQL: &str =
    "SELECT EXISTS(SELECT 1 FROM records INDEXED BY records_ci_settlement
     WHERE section='operations' AND active=1 AND task=?1 AND expires IS NULL
       AND status IN ('needs_attention','cancelled','delivered')
       AND CASE WHEN json_valid(value) THEN json_extract(value,'$.ci_settlement_pending')=1 ELSE 0 END)";

pub(super) fn has_pending_ci_settlement(path: &Path, task: &str) -> Result<bool, AppIpcError> {
    let db = open(path)?;
    let mut statement = prepare_task_query(&db, PENDING_CI_SQL)?;
    statement
        .query_row([task], |row| row.get(0))
        .map_err(storage)
}

pub(super) fn read_task_projection(
    path: &Path,
    projection: &ProjectionGuard<'_>,
) -> Result<Value, AppIpcError> {
    load(&open(path)?, Scope::TaskProjection(projection.task))
}

pub(super) fn read<T>(
    path: &Path,
    scope: Scope<'_>,
    query: impl FnOnce(&Value) -> Result<T, AppIpcError>,
) -> Result<T, AppIpcError> {
    // Polls before the first subscription must not initialize an empty SQLite database.
    if !path.try_exists().map_err(storage)? {
        return query(&empty_state());
    }
    let connection = open(path)?;
    query(&load(&connection, scope)?)
}

pub(super) fn due_local_observations(
    path: &Path,
    now: i64,
    authorized_inquiry_owner: impl Fn(i64) -> bool,
) -> Result<std::collections::BTreeSet<(String, Option<String>)>, AppIpcError> {
    if !path.try_exists().map_err(storage)? {
        return Ok(Default::default());
    }
    let connection = open(path)?;
    let mut statement = connection
        .prepare(
            "WITH local_sources(id, task, inquiry_owner) AS (
                SELECT source, task, NULL FROM records
                 WHERE section='observers' AND active=1 AND status='observing' AND expires>?1
                   AND json_extract(value,'$.cloud_registration') IS NULL
                UNION
                SELECT source, task, NULL FROM records
                 WHERE section='operations' AND active=1 AND expires IS NULL AND status IN ('armed','pending')
                   AND json_extract(value,'$.operation_id') IS NULL
                   AND json_extract(value,'$.cloud_subscription') IS NULL
                   AND json_extract(value,'$.cloud_registration') IS NULL
                UNION
                SELECT source, task, json_extract(value,'$.user_id') FROM records INDEXED BY records_status
                 WHERE section='inquiries' AND status IN ('submitting','receipting','waiting','archived')
                   AND active=1 AND consuming=1 AND expires>?1
                   AND json_type(value,'$.user_id')='integer'
                   AND typeof(json_extract(value,'$.user_id'))='integer'
             )
             SELECT local_sources.id, local_sources.task, local_sources.inquiry_owner,
                    CASE WHEN json_type(observation.metadata,'$.source.providerId')='text'
                         THEN json_extract(observation.metadata,'$.source.providerId') END
             FROM local_sources
             LEFT JOIN records AS observation ON observation.section='observations'
              AND observation.id=local_sources.id
             WHERE local_sources.id IS NOT NULL
               AND CASE WHEN json_type(observation.metadata,'$.next_poll_at')='integer'
                        THEN json_extract(observation.metadata,'$.next_poll_at')
                        ELSE 0 END <= ?1",
        )
        .map_err(storage)?;
    let rows = statement
        .query_map([now], |row| {
            let owner: Option<i64> = row.get(2)?;
            if owner.is_some_and(|user| !authorized_inquiry_owner(user)) {
                return Ok(None);
            }
            let provider: Option<String> = row.get(3)?;
            let task = if provider.as_deref().is_some_and(is_temporary_provider) {
                row.get(1)?
            } else {
                None
            };
            Ok(Some((row.get(0)?, task)))
        })
        .map_err(storage)?;
    let mut sources = std::collections::BTreeSet::new();
    for row in rows {
        if let Some(source) = row.map_err(storage)? {
            sources.insert(source);
        }
    }
    Ok(sources)
}

fn edit<T>(
    transaction: &Transaction<'_>,
    scope: Scope<'_>,
    update: impl FnOnce(&mut Value) -> Result<T, AppIpcError>,
) -> Result<T, AppIpcError> {
    let mut state = load(transaction, scope)?;
    let original = state.clone();
    let result = update(&mut state)?;
    for section in ["operations", "observations", "observers", "inquiries"] {
        let rows = state[section]
            .as_object()
            .ok_or_else(|| storage("Invalid connection event section"))?;
        for (id, record) in rows {
            if original[section].get(id) != Some(record) {
                if section == "operations" && original[section][id]["status"] != record["status"] {
                    receipts::transition(transaction, id, &original[section][id], record)?;
                }
                save(transaction, section, id, record)?;
            }
        }
        for id in original[section]
            .as_object()
            .unwrap()
            .keys()
            .filter(|id| !rows.contains_key(*id))
        {
            if section == "operations" {
                receipts::transition(transaction, id, &original[section][id], &Value::Null)?;
            }
            transaction
                .execute(
                    "DELETE FROM records WHERE section=?1 AND id=?2",
                    params![section, id],
                )
                .map_err(storage)?;
        }
    }
    Ok(result)
}

pub(super) fn update<T>(
    path: &Path,
    scope: Scope<'_>,
    update: impl FnOnce(&mut Value) -> Result<T, AppIpcError>,
) -> Result<T, AppIpcError> {
    let _writer = lock_writer();
    let mut connection = open(path)?;
    let transaction = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(storage)?;
    if let Scope::Maintenance(at, tasks) = scope {
        receipts::expire(&transaction, path, at, tasks)?;
    }
    let result = edit(&transaction, scope, update)?;
    transaction.commit().map_err(storage)?;
    Ok(result)
}

// Return the highest committed ci_wait_seq among active CI waits in this binding.
pub(super) fn max_active_ci_wait_seq(
    transaction: &Transaction<'_>,
    task: &str,
    binding: &str,
) -> Result<u64, AppIpcError> {
    use rusqlite::OptionalExtension;
    let mut statement = prepare_task_query(transaction,
            "SELECT CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END
            FROM records INDEXED BY records_task_ci_waits
            WHERE section='operations' AND active=1 AND task=?1
            AND status IN ('preparing','armed','pending')
            AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.ci_binding') END=?2
            AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.wait_for_event')=1 ELSE 0 END
            ORDER BY CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END DESC, id DESC
            LIMIT 1",
        )?;
    let max_seq: Option<i64> = statement
        .query_row(params![task, binding], |row| row.get(0))
        .optional()
        .map_err(storage)?;
    Ok(max_seq.unwrap_or(0).max(0) as u64)
}

// Return the active sibling with the smallest ci_wait_seq. Because waits are
// projected monotonically, an active sibling with seq > observed_seq proves no
// earlier observed wait remains active without scanning late waits.
pub(super) fn another_ci_wait(
    transaction: &Transaction<'_>,
    task: &str,
    id: &str,
    binding: &str,
) -> Result<Option<(String, u64)>, AppIpcError> {
    use rusqlite::OptionalExtension;
    let mut statement = prepare_task_query(transaction,
            "SELECT id,
                    CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END
            FROM records INDEXED BY records_task_ci_waits
            WHERE section='operations' AND active=1 AND task=?1
            AND status IN ('preparing','armed','pending')
            AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.ci_binding') END=?2
            AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.wait_for_event')=1 ELSE 0 END
            AND id<>?3
            ORDER BY CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END ASC, id ASC
            LIMIT 1",
        )?;
    statement
        .query_row(params![task, binding, id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?.max(0) as u64,
            ))
        })
        .optional()
        .map_err(storage)
}

// Check whether any active wait with ci_wait_seq <= max_seq remains outside `closing`.
pub(super) fn has_active_observed_ci_wait(
    transaction: &Transaction<'_>,
    task: &str,
    binding: &str,
    max_seq: u64,
    closing: &[&str],
) -> Result<bool, AppIpcError> {
    let limit = closing.len().saturating_add(1) as i64;
    let closing_set = (closing.len() > 4).then(|| closing.iter().copied().collect::<HashSet<_>>());
    let is_closing = |candidate: &str| {
        closing_set.as_ref().map_or_else(
            || closing.contains(&candidate),
            |set| set.contains(candidate),
        )
    };
    let mut statement = prepare_task_query(transaction,
            "SELECT id FROM records INDEXED BY records_task_ci_waits
             WHERE section='operations' AND active=1 AND task=?1
               AND status IN ('preparing','armed','pending')
               AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.ci_binding') END=?2
               AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.wait_for_event')=1 ELSE 0 END
               AND CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END<=?3
             LIMIT ?4",
        )?;
    let mut rows = statement
        .query(params![task, binding, max_seq as i64, limit])
        .map_err(storage)?;
    while let Some(row) = rows.next().map_err(storage)? {
        let candidate = row.get_ref(0).map_err(storage)?.as_str().map_err(storage)?;
        if !is_closing(candidate) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn update_and_read(
    path: &Path,
    scope: Scope<'_>,
    update: impl FnOnce(&Transaction<'_>, &mut Value) -> Result<(), AppIpcError>,
    projection: Scope<'_>,
) -> Result<Value, AppIpcError> {
    update_and_project(
        path,
        scope,
        |tx, state| update(tx, state).map(|()| None),
        projection,
        std::convert::identity,
    )
}

/// Determine the projection while holding the journal writer. A point update
/// with a known delta does not need to read every other operation on the task.
pub(super) fn update_and_project<T>(
    path: &Path,
    scope: Scope<'_>,
    update: impl FnOnce(&Transaction<'_>, &mut Value) -> Result<Option<T>, AppIpcError>,
    projection: Scope<'_>,
    full: impl FnOnce(Value) -> T,
) -> Result<T, AppIpcError> {
    let _writer = lock_writer();
    let mut connection = open(path)?;
    let transaction = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(storage)?;
    let projected = match edit(&transaction, scope, |state| update(&transaction, state))? {
        Some(delta) => delta,
        None => full(load(&transaction, projection)?),
    };
    transaction.commit().map_err(storage)?;
    Ok(projected)
}

#[cfg(test)]
pub(in crate::runtime_work::handler) fn transact<T>(
    path: &Path,
    update: impl FnOnce(&mut Value) -> Result<T, AppIpcError>,
) -> Result<T, AppIpcError> {
    self::update(path, Scope::All, update)
}

/// The indexed consumer count is updated in the same transaction as each lease.
/// A bounded batch keeps reclamation independent of the number of past activations.
pub(super) fn unreferenced(path: &Path) -> Result<Vec<String>, AppIpcError> {
    if !path.try_exists().map_err(storage)? {
        return Ok(Vec::new());
    }
    let connection = open(path)?;
    let mut statement = connection
        .prepare("SELECT id FROM records WHERE section='observations' AND consumers=0 LIMIT 32")
        .map_err(storage)?;
    let rows = statement.query_map([], |row| row.get(0)).map_err(storage)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(storage)
}

pub(super) fn remove_unreferenced(path: &Path, id: &str) -> Result<(), AppIpcError> {
    let _writer = lock_writer();
    let connection = open(path)?;
    connection
        .execute(
            "DELETE FROM records WHERE section='observations' AND id=?1 AND consumers=0",
            [id],
        )
        .map_err(storage)?;
    let mut statement = connection
        .prepare("PRAGMA incremental_vacuum(64)")
        .map_err(storage)?;
    let mut rows = statement.query([]).map_err(storage)?;
    while rows.next().map_err(storage)?.is_some() {}
    Ok(())
}

fn has_task_operation_indexes(connection: &Connection) -> Result<bool, AppIpcError> {
    connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index'
               AND name IN ('records_task_operation', 'records_task_projection', 'records_task_active','records_ci_settlement','records_task_binding','records_task_ci_waits')",
            [],
            |row| row.get::<_, i64>(0).map(|count| count == 6),
        )
        .map_err(storage)
}

pub(super) fn needs_preparation(path: &Path) -> Result<bool, AppIpcError> {
    Ok(path.try_exists().map_err(storage)? && !has_task_operation_indexes(&open(path)?)?)
}

pub(in crate::runtime_work::handler) fn prepare_existing(path: &Path) -> Result<(), AppIpcError> {
    if !path.try_exists().map_err(storage)? {
        return Ok(());
    }
    let db = open(path)?;
    if !has_task_operation_indexes(&db)? {
        // Release both locks between indexes. A partially completed upgrade
        // resumes at the next maintenance pass via CREATE INDEX IF NOT EXISTS.
        for statement in rusqlite::Batch::new(&db, TASK_OPERATION_INDEXES) {
            let _writer = lock_writer();
            statement.map_err(storage)?.execute([]).map_err(storage)?;
        }
    }
    Ok(())
}

type CheckQueuedInput<'a> = dyn FnMut(&SpawnTurnRequest) -> Result<(), AppIpcError> + 'a;

impl RuntimeWorkRpcHandler {
    // Keep one read snapshot for the admission batch, including any replacement
    // candidates selected after a cancelled or unreadable command.
    pub(in crate::runtime_work::handler) fn check_ci_queue(
        &self,
        inspect: impl FnOnce(&mut CheckQueuedInput<'_>) -> Result<(), AppIpcError>,
    ) -> Result<(), AppIpcError> {
        let mut connection = open(&self.event_subscription_path())?;
        let snapshot = connection.transaction().map_err(storage)?;
        let mut cancelled = prepare_task_query(&snapshot, CANCELLED_OPERATION_SQL)?;
        inspect(&mut |turn| {
            if !ci::is_ci_input(&turn.request) {
                return Ok(());
            }
            let operation = turn
                .request
                .extra
                .get("runtime_command_id")
                .and_then(Value::as_str)
                .ok_or_else(ci::projection_error)?;
            if cancelled
                .query_row(params![turn.local_task_id, operation], |row| {
                    row.get::<_, bool>(0)
                })
                .map_err(storage)?
            {
                return Err(AppIpcError::new(
                    "subscription_cancelled",
                    "The queued CI wait was cancelled before admission",
                ));
            }
            Ok(())
        })?;
        drop(cancelled);
        snapshot.commit().map_err(storage)
    }
}

fn query_resuming_goal_operations(
    connection: &Connection,
    task: &str,
    operations: &[&str],
) -> Result<Vec<(String, Value)>, AppIpcError> {
    let mut statement = connection
        .prepare(concat!(
            "SELECT id, value FROM records INDEXED BY records_task_operation \
             WHERE section='operations' AND task=?1 AND status='resuming_goal' AND ",
            matches_operation!()
        ))
        .map_err(storage)?;
    let mut seen = std::collections::HashSet::new();
    let mut matches = Vec::new();
    for operation in operations {
        let rows = statement
            .query_map(params![task, *operation], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(storage)?;
        for row in rows {
            let (id, raw) = row.map_err(storage)?;
            if !seen.insert(id.clone()) {
                continue;
            }
            let record: Value = serde_json::from_str(&raw).map_err(storage)?;
            if record["native_guidance"] != "accepted" && !record["reused_operation_id"].is_string()
            {
                matches.push((id, record));
            }
        }
    }
    Ok(matches)
}

pub(super) fn fail_resuming_goal_operations(
    path: &Path,
    task: &str,
    operations: &[&str],
) -> Result<Option<Value>, AppIpcError> {
    if operations.is_empty() || !path.exists() {
        return Ok(None);
    }
    let connection = open(path)?;
    if query_resuming_goal_operations(&connection, task, operations)?.is_empty() {
        return Ok(None);
    }
    drop(connection);

    let _writer = lock_writer();
    let mut connection = open(path)?;
    let transaction = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(storage)?;
    let matches = query_resuming_goal_operations(&transaction, task, operations)?;
    if matches.is_empty() {
        transaction.commit().map_err(storage)?;
        return Ok(None);
    }
    for (id, mut record) in matches {
        receipts::transition(&transaction, &id, &record, &Value::Null)?;
        record["status"] = json!("needs_attention");
        record["error_code"] = json!("event_admission_failed");
        mark_cloud_cancellation(&mut record);
        save(&transaction, "operations", &id, &record)?;
    }
    let projected = load(&transaction, Scope::TaskProjection(task))?;
    transaction.commit().map_err(storage)?;
    Ok(Some(projected))
}

#[cfg(test)]
mod tests;
