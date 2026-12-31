// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Scope-only readers for event publication and Issue status projection.
/// Neither shares the task writer's connection, busy handler, or catalog.
pub(crate) struct RuntimeEventOwnershipReader {
    path: PathBuf,
    connection: Mutex<Option<Connection>>,
    issue_status_connection: Mutex<Option<Connection>>,
}

impl RuntimeEventOwnershipReader {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            connection: Mutex::new(None),
            issue_status_connection: Mutex::new(None),
        }
    }

    pub(crate) fn addresses_are_public(&self, addresses: &[Option<&str>]) -> bool {
        self.read_addresses(&self.connection, addresses)
    }

    pub(crate) fn issue_status_address_is_public(&self, task_id: &str) -> bool {
        self.read_addresses(&self.issue_status_connection, &[Some(task_id)])
    }

    fn read_addresses(
        &self,
        connection: &Mutex<Option<Connection>>,
        addresses: &[Option<&str>],
    ) -> bool {
        let Ok(mut slot) = connection.try_lock() else {
            return false;
        };
        read_public_event_addresses(&self.path, &mut slot, addresses).unwrap_or(false)
    }
}

// Avoid building two temporary IN indexes for a single event address.
// Only the prepared statement is reused. Ownership may change between events.
const NO_NATIVE_ADDRESS_BINDING: &str = "SELECT NOT EXISTS (
    SELECT 1 FROM runtime_work_native_restores WHERE task_id = ?1
) AND NOT EXISTS (
    SELECT 1 FROM runtime_work_native_restores WHERE thread_id = ?1
)";

const NO_NATIVE_EVENT_BINDING: &str = "SELECT NOT EXISTS (
    SELECT 1 FROM runtime_work_native_restores WHERE task_id IN (?1, ?2, ?3, ?4, ?5)
) AND NOT EXISTS (
    SELECT 1 FROM runtime_work_native_restores WHERE thread_id IN (?1, ?2, ?3, ?4, ?5)
)";

fn read_public_event_addresses(
    path: &Path,
    slot: &mut Option<Connection>,
    addresses: &[Option<&str>],
) -> rusqlite::Result<bool> {
    let mut parameters = [None; 5];
    let Some(bound) = parameters.get_mut(..addresses.len()) else {
        return Ok(false);
    };
    bound.copy_from_slice(addresses);
    if slot.is_none() {
        let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::ZERO)?;
        *slot = Some(db);
    }
    let db = slot.as_ref().expect("event ownership reader opened above");
    let mut present = addresses.iter().flatten();
    if let (Some(address), None) = (present.next(), present.next()) {
        return db
            .prepare_cached(NO_NATIVE_ADDRESS_BINDING)?
            .query_row([address], |row| row.get(0));
    }
    db.prepare_cached(NO_NATIVE_EVENT_BINDING)?
        .query_row(parameters, |row| row.get(0))
}

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_native_restores (
        task_id TEXT PRIMARY KEY REFERENCES runtime_work_tasks(task_id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL UNIQUE,
        account_scope TEXT NOT NULL,
        transcript_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK(sequence > 0),
        UNIQUE(account_scope, transcript_id)
    ) STRICT, WITHOUT ROWID;
";

pub(super) fn catalog_threads(db: &Connection) -> io::Result<BTreeMap<String, String>> {
    let mut statement = db
        .prepare("SELECT task_id, thread_id FROM runtime_work_native_restores")
        .map_err(io::Error::other)?;
    let rows = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(io::Error::other)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(io::Error::other)
}

pub(super) fn catalog_changes(
    db: &Connection,
    changed: impl Iterator<Item = String>,
) -> io::Result<Vec<(String, Option<String>)>> {
    let ids = serde_json::to_string(&changed.collect::<Vec<_>>())?;
    let mut statement = db
        .prepare_cached(
            "SELECT requested.value, restore.thread_id
         FROM json_each(?1) AS requested
         LEFT JOIN runtime_work_native_restores AS restore ON restore.task_id = requested.value",
        )
        .map_err(io::Error::other)?;
    let rows = statement
        .query_map([ids], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(io::Error::other)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(io::Error::other)
}

pub(super) fn lookup(
    db: &Connection,
    id: &str,
    by_thread: bool,
) -> io::Result<Option<NativeRestoreBinding>> {
    let query = if by_thread {
        "SELECT task_id, thread_id, account_scope, transcript_id, sequence
         FROM runtime_work_native_restores WHERE thread_id = ?1"
    } else {
        "SELECT task_id, thread_id, account_scope, transcript_id, sequence
         FROM runtime_work_native_restores WHERE task_id = ?1"
    };
    db.query_row(query, [id], |row| {
        Ok(NativeRestoreBinding {
            task_id: row.get(0)?,
            thread_id: row.get(1)?,
            account_scope: row.get(2)?,
            transcript_id: row.get(3)?,
            sequence: row.get(4)?,
        })
    })
    .optional()
    .map_err(io::Error::other)
}

pub(super) fn write(
    db: &Connection,
    binding: &NativeRestoreBinding,
    replaces_task: bool,
) -> io::Result<()> {
    let changed = if replaces_task {
        db.execute(
            "UPDATE runtime_work_native_restores SET sequence = ?5
             WHERE task_id = ?1 AND thread_id = ?2 AND account_scope = ?3
               AND transcript_id = ?4 AND sequence < ?5",
            params![
                binding.task_id,
                binding.thread_id,
                binding.account_scope,
                binding.transcript_id,
                binding.sequence
            ],
        )
    } else {
        db.execute(
            "INSERT INTO runtime_work_native_restores
                 (task_id, thread_id, account_scope, transcript_id, sequence)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                binding.task_id,
                binding.thread_id,
                binding.account_scope,
                binding.transcript_id,
                binding.sequence
            ],
        )
    }
    .map_err(io::Error::other)?;
    if changed != 1 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The restore does not advance the existing account and conversation binding",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod event_reader_tests {
    use super::*;

    #[test]
    fn runtime_event_ownership_reader_uses_current_indexed_bindings_without_waiting_for_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("events.sqlite");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = DELETE;
                 CREATE TABLE runtime_work_tasks (task_id TEXT PRIMARY KEY);
                 INSERT INTO runtime_work_tasks VALUES ('restored-task');",
            )
            .unwrap();
        writer.execute_batch(SCHEMA).unwrap();
        let reader = RuntimeEventOwnershipReader::new(path);
        let ordinary = [
            Some("ordinary-task"),
            Some("ordinary-thread"),
            Some("ordinary-alias"),
            Some("another-task"),
            Some("another-thread"),
        ];
        assert!(reader.addresses_are_public(&ordinary));
        assert!(reader.issue_status_address_is_public("ordinary-task"));

        // A simultaneous Issue status read must not suppress an ordinary event.
        {
            let _status_read = reader.issue_status_connection.lock().unwrap();
            assert!(reader.addresses_are_public(&ordinary));
        }
        {
            let _event_read = reader.connection.lock().unwrap();
            assert!(reader.issue_status_address_is_public("ordinary-task"));
        }

        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert!(!reader.addresses_are_public(&ordinary));
        assert!(!reader.issue_status_address_is_public("ordinary-task"));
        writer.execute_batch("ROLLBACK").unwrap();
        assert!(reader.addresses_are_public(&ordinary));
        assert!(reader.issue_status_address_is_public("ordinary-task"));
        let busy_timeout_ms: u64 = reader
            .connection
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .pragma_query_value(None, "busy_timeout", |row| row.get(0))
            .unwrap();
        assert_eq!(busy_timeout_ms, 0);

        let binding = NativeRestoreBinding {
            task_id: "restored-task".to_owned(),
            thread_id: "restored-thread".to_owned(),
            account_scope: "a".repeat(64),
            transcript_id: "archive".to_owned(),
            sequence: 1,
        };
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        write(&writer, &binding, false).unwrap();
        assert!(reader.addresses_are_public(&ordinary));
        writer.execute_batch("COMMIT").unwrap();
        assert!(!reader.addresses_are_public(&[Some("restored-task")]));
        assert!(!reader.issue_status_address_is_public("restored-task"));
        let mut mixed = ordinary;
        mixed[4] = Some("restored-thread");
        assert!(!reader.addresses_are_public(&mixed));

        let mut plan = writer
            .prepare(&format!("EXPLAIN QUERY PLAN {NO_NATIVE_EVENT_BINDING}"))
            .unwrap();
        let details = plan
            .query_map(ordinary, |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        for key in ["task_id", "thread_id"] {
            assert!(
                details.iter().any(|line| {
                    line.starts_with("SEARCH runtime_work_native_restores")
                        && line.contains(&format!("({key}=?)"))
                }),
                "{details:?}"
            );
        }
        assert!(!details
            .iter()
            .any(|line| line.contains("SCAN runtime_work_native_restores")));
    }
}
