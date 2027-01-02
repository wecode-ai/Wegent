// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

pub(super) use native_restore::RuntimeEventOwnershipReader;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    time::Duration,
};

use super::*;
mod changes;
mod ci_removals;
mod collaboration_rounds;
mod manager_replies;
pub(super) use manager_replies::ManagerReplies;
pub(in crate::runtime_work::store) mod handoff_segments;
mod native_restore;
mod presentation_eligibility;
mod visible_transcript;
pub(super) use changes::{DatabaseChanges, TaskRowChange};

fn codex_native_turn<'a>(
    task: &'a PersistedRuntimeTask,
    request_turn: &str,
    message: &'a Value,
) -> Option<portable_sync_feed::NativeTurn<'a>> {
    if !crate::runtime_work::util::is_codex_runtime(&task.runtime) || message["role"] != "assistant"
    {
        return None;
    }
    let session = task.thread_id.as_deref().filter(|id| !id.is_empty())?;
    let turn = message["turnId"].as_str().filter(|id| !id.is_empty())?;
    let initial = &task.runtime_handle["portableInitialCodexTurn"];
    let continuation = &task.runtime_handle["portableCodexContinuation"];
    let matches_turn =
        |proof: &Value| proof["requestTurnId"] == request_turn && proof["nativeTurnId"] == turn;
    ((task.active_segment_id.is_none() && matches_turn(initial))
        || (continuation["threadId"] == session && matches_turn(continuation)))
    .then_some(portable_sync_feed::NativeTurn { session, turn })
}

const WORKSPACE_UNLINKS: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_workspace_unlinks (
        key TEXT PRIMARY KEY,
        unlinked_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
";

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_import (
        version INTEGER PRIMARY KEY,
        collection_metadata BLOB NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_work_changes (
        generation INTEGER PRIMARY KEY,
        task_ids BLOB NOT NULL,
        metadata_changed INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_work_tasks (
        task_id TEXT PRIMARY KEY,
        metadata BLOB NOT NULL,
        has_messages INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_work_message_operations (
        task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        operation_id TEXT NOT NULL,
        PRIMARY KEY(task_id, operation_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_work_messages (
        task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        turn_id TEXT,
        payload BLOB NOT NULL,
        PRIMARY KEY(task_id, ordinal)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_work_presentations (
        task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        client_id TEXT,
        payload BLOB NOT NULL,
        PRIMARY KEY(task_id, ordinal)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS runtime_work_presentation_id
        ON runtime_work_presentations(task_id, client_id, ordinal);
    CREATE INDEX IF NOT EXISTS runtime_work_messages_by_turn
        ON runtime_work_messages(task_id, turn_id, ordinal);
";

fn has_legacy_message_count_artifacts(connection: &Connection) -> io::Result<bool> {
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE (type = 'trigger' AND name IN ('runtime_work_messages_count_insert', 'runtime_work_messages_count_delete'))
                OR (type = 'table' AND name = 'runtime_work_task_message_counts')",
            [],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    Ok(count > 0)
}

const ISSUE_PUBLICATION_INDEX: &str = "runtime_work_pending_issue_publications";
const ISSUE_PUBLICATION_PREDICATE: &str = "
    COALESCE(json_extract(CAST(metadata AS TEXT), '$.archived'), 0) = 0
    AND (COALESCE(json_extract(CAST(metadata AS TEXT), '$.runtime_handle.standInIssueReplyPendingCount'), 0) > 0
         OR COALESCE(json_extract(CAST(metadata AS TEXT), '$.runtime_handle.issueHumanRequestPendingCount'), 0) > 0)
";

fn index_exists(connection: &Connection, name: &str) -> io::Result<bool> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?1)",
            [name],
            |row| row.get(0),
        )
        .map_err(io::Error::other)
}

fn ensure_issue_publication_index(connection: &Connection) -> io::Result<()> {
    if index_exists(connection, ISSUE_PUBLICATION_INDEX)? {
        return Ok(());
    }
    connection.execute_batch(&format!(
        "UPDATE runtime_work_tasks SET metadata = CAST(json_set(CAST(metadata AS TEXT),
           '$.runtime_handle.standInIssueReplyPendingCount',
           (SELECT count(*) FROM json_each(CAST(metadata AS TEXT), '$.runtime_handle.standInIssueReplies')
            WHERE CASE WHEN type='object' THEN
                json_extract(value, '$.sent') IS NOT 1 AND json_extract(value, '$.rejected') IS NOT 1 ELSE 0 END),
           '$.runtime_handle.issueHumanRequestPendingCount',
           (SELECT count(*) FROM json_each(CAST(metadata AS TEXT), '$.runtime_handle.issueHumanRequestOutbox')
            WHERE CASE WHEN type='object' THEN json_type(value, '$.error') IS NULL ELSE 0 END)
         ) AS BLOB)
         WHERE json_type(CAST(metadata AS TEXT), '$.runtime_handle.standInIssueReplies') = 'object'
            OR json_type(CAST(metadata AS TEXT), '$.runtime_handle.issueHumanRequestOutbox') = 'object';
         CREATE INDEX {ISSUE_PUBLICATION_INDEX} ON runtime_work_tasks(task_id)
         WHERE {ISSUE_PUBLICATION_PREDICATE};"
    )).map_err(io::Error::other)
}

const ASSIGNMENT_STATE_INDEX: &str = "runtime_work_pending_assignment_states";
const ASSIGNMENT_BACKEND: &str =
    "json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.backendUrl')";
const ASSIGNMENT_OWNER: &str =
    "json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.userId')";
const ASSIGNMENT_STATE_PREDICATE: &str = "
    json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.type') = 'issue_dispatch'
    AND json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.initiatedBy') = 'stand_in'
    AND json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.projectStore') = 'cloud'
    AND json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.trigger') = 'assignment'
    AND json_extract(CAST(metadata AS TEXT),'$.runtime_handle.origin.roundId') = 'direct'
    AND json_type(CAST(metadata AS TEXT),'$.runtime_handle.origin.assignmentId') = 'text'
    AND COALESCE(json_extract(CAST(metadata AS TEXT),'$.runtime_handle.assignmentReceiptPending'),1) = 1
";

fn ensure_assignment_state_index(connection: &Connection) -> io::Result<()> {
    connection
        .execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS {ASSIGNMENT_STATE_INDEX}
        ON runtime_work_tasks({ASSIGNMENT_BACKEND}, {ASSIGNMENT_OWNER}, task_id)
        WHERE {ASSIGNMENT_STATE_PREDICATE}"
        ))
        .map_err(io::Error::other)
}

const ROLE_RECEIPTS_TABLE: &str = "runtime_work_role_receipts";
const ROLE_RECEIPTS_FIELD: &str = "standInRoleConsumedResults";
const TURN_CHANGES_TABLE: &str = "runtime_work_turn_changes";
const SYNC_ENROLLMENTS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_sync_enrollments (
        task_id TEXT PRIMARY KEY REFERENCES runtime_work_tasks(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        account_scope TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
";
const SYNC_INITIAL_TURNS_TABLE: &str = "runtime_work_sync_initial_turns";
const SYNC_INITIAL_TURNS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_sync_initial_turns (
        task_id TEXT PRIMARY KEY REFERENCES runtime_work_sync_enrollments(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        turn_id TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
";
const SYNC_TURN_PROVENANCE_TABLE: &str = "runtime_work_sync_turn_provenance";
// Absence means an enrollment predates approval verification or received unverified input.
const SYNC_TURN_PROVENANCE_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_sync_turn_provenance (
        task_id TEXT PRIMARY KEY REFERENCES runtime_work_sync_initial_turns(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
";
const PORTABLE_TURNS_TABLE: &str = "runtime_work_portable_turns";
const PORTABLE_TURNS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_portable_turns (
        task_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        message_ordinal INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('completed', 'failed', 'cancelled')),
        assistant_text TEXT NOT NULL,
        PRIMARY KEY(task_id, turn_id),
        UNIQUE(task_id, message_ordinal),
        FOREIGN KEY(task_id, message_ordinal) REFERENCES runtime_work_messages(task_id, ordinal)
            ON UPDATE CASCADE ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
";
const TURN_REVISIONS_TABLE: &str = "runtime_work_turn_revisions";
const TURN_REVISIONS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_turn_revisions (
        task_id TEXT NOT NULL,
        source_turn_id TEXT NOT NULL,
        replacement_turn_id TEXT NOT NULL,
        generation INTEGER NOT NULL UNIQUE,
        PRIMARY KEY(task_id, source_turn_id),
        UNIQUE(task_id, replacement_turn_id),
        FOREIGN KEY(task_id, source_turn_id) REFERENCES runtime_work_portable_turns(task_id, turn_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        FOREIGN KEY(task_id, replacement_turn_id) REFERENCES runtime_work_portable_turns(task_id, turn_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        CHECK(source_turn_id <> replacement_turn_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS runtime_work_revision_protect_messages
    BEFORE DELETE ON runtime_work_messages
    WHEN EXISTS (SELECT 1 FROM runtime_work_tasks WHERE task_id = OLD.task_id)
      AND (EXISTS (SELECT 1 FROM runtime_work_turn_revisions
                   WHERE task_id = OLD.task_id AND source_turn_id = OLD.turn_id)
       OR EXISTS (SELECT 1 FROM runtime_work_turn_revisions
                   WHERE task_id = OLD.task_id AND replacement_turn_id = OLD.turn_id))
    BEGIN
      SELECT RAISE(ABORT, 'Cannot remove the history of a revised turn');
    END;
";

const PORTABLE_TURN_QUERY: &str = "
    SELECT turns.status, turns.assistant_text
    FROM runtime_work_tasks AS tasks
    LEFT JOIN runtime_work_portable_turns AS turns
        ON turns.task_id = tasks.task_id AND turns.turn_id = ?2
    WHERE tasks.task_id = ?1
";
const TURN_CHANGES_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_turn_changes (
        generation INTEGER PRIMARY KEY REFERENCES runtime_work_changes(generation) ON DELETE CASCADE,
        message_ordinal INTEGER,
        presentation_ordinal INTEGER,
        clear_messages INTEGER NOT NULL
    ) STRICT;
";

fn ensure_role_receipts(db: &Connection) -> io::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS runtime_work_role_receipts (
            task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id) ON DELETE CASCADE,
            command_id TEXT NOT NULL,
            PRIMARY KEY(task_id, command_id)
        ) STRICT, WITHOUT ROWID;
        INSERT OR IGNORE INTO runtime_work_role_receipts(task_id, command_id)
        SELECT task_id, receipt.value FROM runtime_work_tasks
        JOIN json_each(CAST(metadata AS TEXT), '$.runtime_handle.standInRoleConsumedResults') AS receipt
        WHERE receipt.type = 'text';
        UPDATE runtime_work_tasks
        SET metadata = CAST(json_remove(CAST(metadata AS TEXT), '$.runtime_handle.standInRoleConsumedResults') AS BLOB)
        WHERE json_type(CAST(metadata AS TEXT), '$.runtime_handle.standInRoleConsumedResults') IS NOT NULL;",
    ).map_err(io::Error::other)
}

fn table_exists(db: &Connection, table: &str) -> io::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
    .map_err(io::Error::other)
}

fn write_role_receipt(db: &Connection, task_id: &str, command_id: &str) -> io::Result<bool> {
    let mut statement = db
        .prepare_cached(
            "INSERT INTO runtime_work_role_receipts(task_id, command_id) VALUES (?1, ?2)
             ON CONFLICT(task_id, command_id) DO NOTHING",
        )
        .map_err(io::Error::other)?;
    statement
        .execute(params![task_id, command_id])
        .map(|changed| changed != 0)
        .map_err(io::Error::other)
}

#[derive(Clone, Copy)]
enum TaskAdmission<'a> {
    Personal { scope: &'a str, turn_id: &'a str },
    Restore(&'a NativeRestoreBinding),
}

pub(super) struct TaskDatabase {
    connection: Connection,
    checkpointing: bool,
}

pub(super) struct TurnRevision<'a> {
    pub(super) retired: Option<&'a mut Vec<usize>>,
    pub(super) source_turn_id: &'a str,
    pub(super) source_session_id: &'a str,
    pub(super) user: &'a Value,
}

pub(super) struct IncrementalWrite<'a> {
    pub(super) handoff: Option<HandoffWrite<'a>>,
    pub(super) turn: Option<(&'a str, &'a str, &'a Value)>,
    pub(super) revision: Option<TurnRevision<'a>>,
    pub(super) presentation: Option<(&'a Value, usize)>,
    pub(super) clear_messages: bool,
    pub(super) allow_duplicate_message: bool,
    pub(super) fallback_local_execution: Option<Option<&'a PersistedLocalExecution>>,
    pub(super) role_receipt: Option<&'a str>,
    pub(super) removed_workspaces: &'a [String],
    pub(super) terminal_status: Option<PortableTurnStatus>,
    pub(super) changed: bool,
}

impl TaskDatabase {
    pub(super) fn open(path: &Path, legacy: &Path) -> io::Result<Self> {
        Self::open_with_mode(path, legacy, false)
    }

    pub(super) fn migrate_stopped(path: &Path, legacy: &Path) -> io::Result<Self> {
        Self::open_with_mode(path, legacy, true)
    }

    fn open_with_mode(path: &Path, legacy: &Path, require_exclusive: bool) -> io::Result<Self> {
        let mut connection = Connection::open(path).map_err(io::Error::other)?;
        connection
            .busy_timeout(if require_exclusive {
                Duration::ZERO
            } else {
                Duration::from_secs(5)
            })
            .map_err(io::Error::other)?;
        connection
            .pragma_update(None, "foreign_keys", true)
            .map_err(io::Error::other)?;
        if require_exclusive {
            connection
                .pragma_update(None, "locking_mode", "EXCLUSIVE")
                .map_err(io::Error::other)?;
        }
        let tx = connection
            .transaction_with_behavior(if require_exclusive {
                TransactionBehavior::Exclusive
            } else {
                TransactionBehavior::Immediate
            })
            .map_err(|error| {
                if require_exclusive {
                    io::Error::new(
                        io::ErrorKind::WouldBlock,
                        format!("Runtime work storage migration is blocked by an active writer: {error}"),
                    )
                } else {
                    io::Error::other(error)
                }
            })?;
        tx.execute_batch(SCHEMA).map_err(io::Error::other)?;
        manager_replies::ensure(&tx)?;
        tx.execute_batch(ci_removals::SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(WORKSPACE_UNLINKS)
            .map_err(io::Error::other)?;
        tx.execute_batch(native_restore::SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(SYNC_ENROLLMENTS_SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(SYNC_INITIAL_TURNS_SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(SYNC_TURN_PROVENANCE_SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(TURN_CHANGES_SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(PORTABLE_TURNS_SCHEMA)
            .map_err(io::Error::other)?;
        tx.execute_batch(TURN_REVISIONS_SCHEMA)
            .map_err(io::Error::other)?;
        visible_transcript::ensure(&tx)?;
        portable_sync_feed::ensure(&tx)?;
        handoff_segments::ensure(&tx)?;
        if !table_exists(&tx, ROLE_RECEIPTS_TABLE)? {
            ensure_role_receipts(&tx)?;
        }
        let imported = tx
            .query_row("SELECT version FROM runtime_work_import", [], |row| {
                row.get::<_, u64>(0)
            })
            .optional()
            .map_err(io::Error::other)?;
        let legacy_snapshot = match imported {
            Some(INDEX_VERSION) => None,
            Some(version) => {
                return Err(io::Error::other(format!(
                    "Unsupported runtime work storage version: {version}"
                )));
            }
            None => {
                let (snapshot, bytes) = LegacyIndexSnapshot::read(legacy)?;
                import_legacy_bytes(&tx, bytes.as_deref())?;
                drop(bytes);
                Some(snapshot)
            }
        };
        ensure_issue_publication_index(&tx)?;
        collaboration_rounds::ensure(&tx)?;
        ensure_assignment_state_index(&tx)?;
        if require_exclusive {
            if let Some(snapshot) = legacy_snapshot.as_ref() {
                snapshot.verify_unchanged(legacy)?;
            }
        }
        tx.commit().map_err(io::Error::other)?;
        crate::task_runtime::LocalTaskStore::ensure_runtime_binding_journal(&connection)
            .map_err(io::Error::other)?;
        if require_exclusive {
            let _ = connection.pragma_update(None, "locking_mode", "NORMAL");
            let _ = connection.query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()));
        }
        Ok(Self {
            connection,
            checkpointing: false,
        })
    }

    pub(super) fn replace_staged_snapshot(&mut self, legacy: &Path) -> io::Result<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        tx.execute_batch(
            "DELETE FROM runtime_work_tasks;
             DELETE FROM runtime_work_workspace_unlinks;
             DELETE FROM runtime_work_changes;
             DELETE FROM runtime_work_import;",
        )
        .map_err(io::Error::other)?;
        import_legacy(&tx, legacy)?;
        tx.commit().map_err(io::Error::other)
    }

    pub(super) fn open_migrated(path: &Path) -> io::Result<Option<Self>> {
        if !path.try_exists()? {
            return Ok(None);
        }
        let connection =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
                .map_err(io::Error::other)?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(io::Error::other)?;
        connection
            .pragma_update(None, "foreign_keys", true)
            .map_err(io::Error::other)?;
        if !table_exists(&connection, "runtime_work_import")? {
            return Ok(None);
        }
        let mut database = Self {
            connection,
            checkpointing: false,
        };
        if database.generation().is_err() {
            return Err(io::Error::other(
                "Runtime work SQLite migration is incomplete or incompatible",
            ));
        }
        manager_replies::ensure(&database.connection)?;
        if !table_exists(&database.connection, "runtime_work_workspace_unlinks")? {
            database
                .connection
                .execute_batch(WORKSPACE_UNLINKS)
                .map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, ROLE_RECEIPTS_TABLE)? {
            let tx = database
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(io::Error::other)?;
            if !table_exists(&tx, ROLE_RECEIPTS_TABLE)? {
                ensure_role_receipts(&tx)?;
            }
            tx.commit().map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, TURN_CHANGES_TABLE)? {
            database
                .connection
                .execute_batch(TURN_CHANGES_SCHEMA)
                .map_err(io::Error::other)?;
        }
        ci_removals::repair_partial_schema(&mut database.connection)?;
        if !table_exists(&database.connection, PORTABLE_TURNS_TABLE)? {
            database
                .connection
                .execute_batch(PORTABLE_TURNS_SCHEMA)
                .map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, TURN_REVISIONS_TABLE)? {
            database
                .connection
                .execute_batch(TURN_REVISIONS_SCHEMA)
                .map_err(io::Error::other)?;
        }
        visible_transcript::migrate(&mut database.connection)?;
        if !table_exists(&database.connection, "runtime_work_native_restores")? {
            database
                .connection
                .execute_batch(native_restore::SCHEMA)
                .map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, "runtime_work_sync_enrollments")? {
            database
                .connection
                .execute_batch(SYNC_ENROLLMENTS_SCHEMA)
                .map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, SYNC_INITIAL_TURNS_TABLE)? {
            database
                .connection
                .execute_batch(SYNC_INITIAL_TURNS_SCHEMA)
                .map_err(io::Error::other)?;
        }
        if !table_exists(&database.connection, SYNC_TURN_PROVENANCE_TABLE)? {
            database
                .connection
                .execute_batch(SYNC_TURN_PROVENANCE_SCHEMA)
                .map_err(io::Error::other)?;
        }
        let needs_lineage_ensure =
            !table_exists(&database.connection, portable_sync_feed::LINEAGES)?
                || !table_exists(
                    &database.connection,
                    "runtime_work_portable_lineage_segments",
                )?;
        let needs_handoff_ensure =
            !table_exists(&database.connection, "runtime_work_message_navigation")?
                || !table_exists(&database.connection, "runtime_work_handoff_segments")?
                || !handoff_segments::has_frozen_message_count_column(&database.connection)?
                || !handoff_segments::has_retry_input_column(&database.connection)?
                || !handoff_segments::has_lookup_indexes(&database.connection)?;
        let needs_drop_legacy = has_legacy_message_count_artifacts(&database.connection)?;
        if needs_lineage_ensure || needs_handoff_ensure || needs_drop_legacy {
            let tx = database
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(io::Error::other)?;
            if needs_lineage_ensure {
                portable_sync_feed::ensure(&tx)?;
            }
            if needs_handoff_ensure {
                handoff_segments::ensure(&tx)?;
            }
            if needs_drop_legacy {
                tx.execute_batch(
                    "DROP TRIGGER IF EXISTS runtime_work_messages_count_insert;
                     DROP TRIGGER IF EXISTS runtime_work_messages_count_delete;
                     DROP TABLE IF EXISTS runtime_work_task_message_counts;",
                )
                .map_err(io::Error::other)?;
            }
            tx.commit().map_err(io::Error::other)?;
        }
        if !index_exists(&database.connection, ISSUE_PUBLICATION_INDEX)? {
            let tx = database
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(io::Error::other)?;
            ensure_issue_publication_index(&tx)?;
            tx.commit().map_err(io::Error::other)?;
        }
        crate::task_runtime::LocalTaskStore::ensure_runtime_binding_journal(&database.connection)
            .map_err(io::Error::other)?;
        ensure_assignment_state_index(&database.connection)?;
        Ok(Some(database))
    }

    pub(super) fn pending_assignment_state_tasks(
        &self,
        backend: &str,
        owner: i64,
        after: &str,
        limit: usize,
    ) -> io::Result<Vec<(String, Option<PersistedRuntimeTask>)>> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let mut statement = tx
            .prepare_cached(&format!(
                "SELECT task_id, metadata, {} FROM runtime_work_tasks AS t INDEXED BY {ASSIGNMENT_STATE_INDEX}
                 WHERE {ASSIGNMENT_STATE_PREDICATE} AND {ASSIGNMENT_BACKEND}=?1
                   AND {ASSIGNMENT_OWNER}=?2 AND task_id>?3 ORDER BY task_id LIMIT ?4",
                ci_removals::for_task(table_exists(&tx, ci_removals::TABLE)?)
            ))
            .map_err(io::Error::other)?;
        let mut rows = statement
            .query(params![backend, owner, after, limit])
            .map_err(io::Error::other)?;
        let mut tasks = Vec::new();
        while let Some(row) = rows.next().map_err(io::Error::other)? {
            // Preserve the cursor even if a whole page has invalid removals.
            tasks.push((
                row.get(0).map_err(io::Error::other)?,
                ci_removals::decode_task(row)?,
            ));
        }
        drop(rows);
        drop(statement);
        tx.commit().map_err(io::Error::other)?;
        Ok(tasks)
    }

    pub(super) fn pending_issue_publications(
        &self,
        after: &str,
        limit: usize,
    ) -> io::Result<Vec<String>> {
        let mut statement = self.connection.prepare_cached(&format!(
            "SELECT task_id FROM runtime_work_tasks INDEXED BY {ISSUE_PUBLICATION_INDEX} WHERE task_id > ?1
             AND {ISSUE_PUBLICATION_PREDICATE} ORDER BY task_id LIMIT ?2"
        )).map_err(io::Error::other)?;
        let rows = statement
            .query_map(params![after, limit], |row| row.get(0))
            .map_err(io::Error::other)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(io::Error::other)
    }

    pub(super) fn frozen_prompt_cursor(
        &self,
        task: &str,
        previous: Option<super::FrozenPrefix>,
    ) -> io::Result<(super::FrozenPrefix, i64)> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let (end, count) =
            handoff_segments::frozen_end_and_count_in_tx(&tx, task)?.unwrap_or((-1, 0));
        let data_version = tx
            .pragma_query_value(None, "data_version", |row| row.get::<_, i64>(0))
            .map_err(io::Error::other)?;
        let generation = self.generation()?;
        let mut cursor = super::FrozenPrefix {
            data_version,
            generation,
            last_ordinal: -1,
            length: 0,
        };
        if let Some(saved) =
            previous.filter(|p| p.length > 0 && p.length <= count && p.last_ordinal <= end)
        {
            let reusable = saved.data_version == data_version
                || changes::unrelated_commits(&tx, task, saved.generation, generation)?;
            if reusable {
                let ordinal = tx.query_row(
                    "SELECT ordinal FROM runtime_work_visible_messages WHERE task_id=?1 AND position=?2",
                    params![task, saved.length - 1], |row| row.get::<_, i64>(0),
                ).map_err(io::Error::other)?;
                if ordinal == saved.last_ordinal {
                    cursor.last_ordinal = ordinal;
                    cursor.length = saved.length;
                }
            }
        }
        tx.commit().map_err(io::Error::other)?;
        Ok((cursor, end))
    }

    pub(super) fn generation(&self) -> io::Result<u64> {
        self.connection
            .prepare_cached("SELECT generation FROM runtime_work_import WHERE version = ?1")
            .and_then(|mut query| query.query_row([INDEX_VERSION], |row| row.get(0)))
            .map_err(io::Error::other)
    }

    pub(super) fn has_role_receipt(&self, task_id: &str, command_id: &str) -> io::Result<bool> {
        self.connection.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM runtime_work_role_receipts WHERE task_id = ?1 AND command_id = ?2)",
        ).and_then(|mut query| query.query_row(params![task_id, command_id], |row| row.get(0)))
        .map_err(io::Error::other)
    }

    pub(super) fn has_user_message_presentation(
        &self,
        task_id: &str,
        client_id: &str,
    ) -> io::Result<bool> {
        Ok(presentation_ordinal(&self.connection, task_id, client_id)?.is_some())
    }

    pub(super) fn prompt_ordinal(
        &self,
        task_id: &str,
        client_id: &str,
    ) -> io::Result<Option<usize>> {
        // An older snake_case ID has no indexed client_id. Keep first-match
        // semantics if one of those rows precedes the indexed prompt.
        let Some(ordinal) = presentation_ordinal(&self.connection, task_id, client_id)? else {
            return Ok(None);
        };
        let legacy: bool = self
            .connection
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM runtime_work_presentations
             WHERE task_id = ?1 AND client_id IS NULL AND ordinal < ?2)",
            )
            .and_then(|mut query| query.query_row(params![task_id, ordinal], |row| row.get(0)))
            .map_err(io::Error::other)?;
        Ok((!legacy).then_some(ordinal))
    }

    pub(super) fn workspace_unlink_time(
        &self,
        task: &str,
        workspace: &str,
    ) -> io::Result<Option<i64>> {
        self.connection
            .query_row(
                "SELECT MAX(unlinked_at) FROM runtime_work_workspace_unlinks WHERE key IN (?1, ?2)",
                params![task_unlink_key(task), workspace_task_key(workspace)],
                |row| row.get(0),
            )
            .map_err(io::Error::other)
    }

    pub(super) fn workspace_unlink_times(&self) -> io::Result<HashMap<String, i64>> {
        read_workspace_unlinks(&self.connection)
    }

    pub(super) fn read_index(&self) -> io::Result<(u64, PersistedRuntimeWorkIndex)> {
        self.read_index_snapshot(false)
    }

    pub(super) fn read_index_with_native_catalog(
        &self,
    ) -> io::Result<(u64, PersistedRuntimeWorkIndex)> {
        self.read_index_snapshot(true)
    }

    fn read_index_snapshot(
        &self,
        include_native_catalog: bool,
    ) -> io::Result<(u64, PersistedRuntimeWorkIndex)> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let (generation, bytes): (u64, Vec<u8>) = tx.query_row(
            "SELECT generation, collection_metadata FROM runtime_work_import WHERE version = ?1",
            [INDEX_VERSION], |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(io::Error::other)?;
        let mut index = serde_json::from_slice(&bytes)?;
        let mut legacy_edits = BTreeSet::new();
        read_export_rows(&tx, &mut index, false, &mut legacy_edits)?;
        ci_removals::restore(&tx, &mut index, true)?;
        if include_native_catalog {
            index.private_catalog_tasks = native_restore::catalog_threads(&tx)?;
        }
        tx.commit().map_err(io::Error::other)?;
        let isolated = match handoff_segments::recover_legacy_edits(&self.connection, &legacy_edits)
        {
            Ok(isolated) => isolated,
            Err(error) => {
                eprintln!("[runtime-work-store] Isolating pending Claude revisions: {error}");
                legacy_edits
            }
        };
        for id in isolated {
            index.tasks.remove(&id);
        }
        Ok((generation, index))
    }

    pub(super) fn replace_task(
        &mut self,
        expected_generation: &mut u64,
        previous: Option<&RuntimeTaskLink>,
        current: Option<&RuntimeTaskLink>,
    ) -> io::Result<Vec<usize>> {
        self.replace_task_with_admission(expected_generation, previous, current, None)
    }

    pub(super) fn replace_task_metadata(
        &mut self,
        expected_generation: &mut u64,
        previous: &RuntimeTaskLink,
        current: &RuntimeTaskLink,
        has_messages: bool,
        latest_message: Option<&Value>,
    ) -> io::Result<()> {
        if previous.local_task_id != current.local_task_id {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Metadata-only task write cannot change task_id",
            ));
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let generation = advance_generation(&tx, *expected_generation)?;
        let next_keys: HashSet<_> = task_workspace(current).0.into_iter().collect();
        for key in task_workspace(previous).0 {
            if !next_keys.contains(&key) {
                write_workspace_unlink(&tx, &key)?;
            }
        }
        let id = &current.local_task_id;
        let mut task = PersistedRuntimeTask::from_runtime(current);
        task.local_execution =
            PersistedLocalExecution::from_runtime_with_latest_message(current, latest_message);
        if let Some(handle) = task.runtime_handle.as_object_mut() {
            handle.remove("messages");
            handle.remove("userMessagePresentations");
        }
        let receipts = task
            .runtime_handle
            .as_object_mut()
            .and_then(|handle| handle.remove(ROLE_RECEIPTS_FIELD));
        let persisted_has_messages = current.handoff_count > 0
            || (has_messages && matches!(current.runtime.as_str(), "claude_code" | "acp"));
        if tx
            .execute(
                "UPDATE runtime_work_tasks SET metadata = ?2, has_messages = ?3 WHERE task_id = ?1",
                params![id, serde_json::to_vec(&task)?, persisted_has_messages],
            )
            .map_err(io::Error::other)?
            != 1
        {
            return Err(io::Error::other("Runtime work task is not materialized"));
        }
        import_role_receipts(&tx, id, receipts)?;
        record_change(&tx, generation, &[id.as_str()], false)?;
        record_turn_change(&tx, generation, None, None, false)?;
        tx.commit().map_err(io::Error::other)?;
        *expected_generation = generation;
        Ok(())
    }

    pub(super) fn create_scoped_task(
        &mut self,
        generation: &mut u64,
        task: &RuntimeTaskLink,
        scope: &str,
        turn_id: &str,
    ) -> io::Result<()> {
        self.replace_task_with_admission(
            generation,
            None,
            Some(task),
            Some(TaskAdmission::Personal { scope, turn_id }),
        )
        .map(|_| ())
    }

    pub(super) fn restore_binding(
        &self,
        id: &str,
        by_thread: bool,
    ) -> io::Result<Option<NativeRestoreBinding>> {
        native_restore::lookup(&self.connection, id, by_thread)
    }

    pub(super) fn restore_scoped_task(
        &mut self,
        generation: &mut u64,
        previous: Option<&RuntimeTaskLink>,
        task: &RuntimeTaskLink,
        binding: &NativeRestoreBinding,
    ) -> io::Result<()> {
        self.replace_task_with_admission(
            generation,
            previous,
            Some(task),
            Some(TaskAdmission::Restore(binding)),
        )
        .map(|_| ())
    }

    pub(super) fn other_account_tasks(
        &self,
        candidates: &BTreeMap<String, String>,
        account: Option<&str>,
    ) -> io::Result<HashSet<String>> {
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT candidate.value FROM json_each(?1) candidate
             WHERE EXISTS (SELECT 1 FROM runtime_work_sync_enrollments
                           WHERE task_id = candidate.value AND account_scope IS NOT ?2)",
            )
            .map_err(io::Error::other)?;
        let ids = serde_json::to_string(candidates).map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![ids, account], |row| row.get(0))
            .map_err(io::Error::other)?;
        rows.collect::<Result<_, _>>().map_err(io::Error::other)
    }

    pub(super) fn sync_enrollment(&self, task_id: &str) -> io::Result<Option<String>> {
        Self::enrollment_on(&self.connection, task_id)
    }

    fn enrollment_on(db: &Connection, task_id: &str) -> io::Result<Option<String>> {
        db.query_row(
            "SELECT account_scope FROM runtime_work_sync_enrollments WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)
    }

    pub(super) fn sync_initial_turn_scope(
        &self,
        task_id: &str,
        turn_id: &str,
        require_verified: bool,
    ) -> io::Result<Option<String>> {
        self.connection
            .query_row(
                "SELECT enrollment.account_scope
                 FROM runtime_work_sync_initial_turns AS initial
                 JOIN runtime_work_sync_enrollments AS enrollment USING (task_id)
                 WHERE initial.task_id = ?1 AND initial.turn_id = ?2
                   AND (
                       NOT ?3 OR EXISTS (
                           SELECT 1 FROM runtime_work_sync_turn_provenance
                           WHERE task_id = initial.task_id
                       )
                   )",
                params![task_id, turn_id, require_verified],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)
    }

    pub(super) fn bind_initial_portable_session(
        &self,
        task: &str,
        turn: &str,
        session: &str,
    ) -> io::Result<()> {
        portable_sync_feed::bind_initial_session(&self.connection, task, turn, session)
    }

    pub(super) fn is_authorized_handoff_first_turn(
        &self,
        task: &str,
        segment_id: &str,
        turn_id: &str,
    ) -> io::Result<bool> {
        portable_sync_feed::is_authorized_handoff_first_turn(
            &self.connection,
            task,
            segment_id,
            turn_id,
        )
    }

    pub(super) fn has_portable_continuation(&self, task: &str, turn: &str) -> io::Result<bool> {
        portable_sync_feed::has_continuation(&self.connection, task, turn)
    }

    pub(super) fn enroll_portable_continuation(
        &self,
        task: &str,
        turn: &str,
        scope: &str,
        generation: &str,
    ) -> io::Result<()> {
        portable_sync_feed::enroll_continuation(&self.connection, task, turn, scope, generation)
    }

    pub(super) fn deliver_portable_continuation(
        &self,
        task: &str,
        turn: &str,
        session: Option<&str>,
        scope: Option<(&str, &str)>,
    ) -> io::Result<bool> {
        portable_sync_feed::deliver_continuation(&self.connection, task, turn, session, scope)
    }

    pub(super) fn record_shell_approval_scope(
        &self,
        task_id: &str,
        turn_id: &str,
        account_scope: Option<&str>,
    ) -> io::Result<()> {
        if self
            .sync_initial_turn_scope(task_id, turn_id, false)?
            .is_none()
        {
            return portable_sync_feed::taint_mismatched_continuation_approval(
                &self.connection,
                task_id,
                turn_id,
                account_scope,
            );
        }
        let current = self.sync_initial_turn_scope(task_id, turn_id, true)?;
        if current.is_none() || current.as_deref() == account_scope {
            return Ok(());
        }
        self.connection
            .execute(
                "DELETE FROM runtime_work_sync_turn_provenance
                 WHERE task_id = ?1 AND EXISTS (
                     SELECT 1 FROM runtime_work_sync_initial_turns AS initial
                     JOIN runtime_work_sync_enrollments AS enrollment USING (task_id)
                     WHERE initial.task_id = ?1 AND initial.turn_id = ?2
                       AND enrollment.account_scope IS NOT ?3
                 ) AND NOT EXISTS (
                     SELECT 1 FROM runtime_work_portable_feed WHERE task_id = ?1 AND turn_id = ?2
                 )",
                params![task_id, turn_id, account_scope],
            )
            .map_err(io::Error::other)?;
        Ok(())
    }

    fn replace_task_with_admission(
        &mut self,
        expected_generation: &mut u64,
        previous: Option<&RuntimeTaskLink>,
        current: Option<&RuntimeTaskLink>,
        admission: Option<TaskAdmission<'_>>,
    ) -> io::Result<Vec<usize>> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .inspect_err(|error| {
                if let Some(code) = error.sqlite_error() {
                    crate::logging::log_executor_event(
                        "runtime task write transaction start failed",
                        &[("sqlite_extended_code", code.extended_code.to_string())],
                    );
                }
            })
            .map_err(io::Error::other)?;
        let generation = advance_generation(&tx, *expected_generation)?;
        let created_task = current.filter(|_| admission.is_some() && previous.is_none());
        if let Some(task) = created_task {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime_work_tasks WHERE task_id = ?1)",
                    [&task.local_task_id],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            if exists {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "Task already exists",
                ));
            }
        }
        let (can_record_delta, changed_presentations) =
            write_replaced_task(&tx, previous, current)?;
        if let Some(TaskAdmission::Restore(binding)) = admission {
            native_restore::write(&tx, binding, previous.is_some())?;
        }
        if let (
            Some(task),
            Some(TaskAdmission::Personal {
                scope: account_scope,
                turn_id,
            }),
        ) = (created_task, admission)
        {
            let task_id = &task.local_task_id;
            // General Codex task metadata omits local messages in favor of native
            // history. Keep the enrolled input alongside its account receipt instead.
            if task.runtime == "codex" {
                if let Some(message) = task.runtime_handle["messages"]
                    .as_array()
                    .and_then(|messages| messages.first())
                    .filter(|message| message["role"] == "user" && message["turnId"] == turn_id)
                {
                    let text_input = serde_json::json!({
                        "id": message["id"],
                        "turnId": turn_id,
                        "role": "user",
                        "content": message["content"],
                        "status": "done",
                        "createdAt": message["createdAt"],
                    });
                    write_messages(&tx, task_id, None, &[text_input])?;
                }
            }
            tx.execute("INSERT INTO runtime_work_sync_enrollments (task_id, account_scope) VALUES (?1, ?2)", params![task_id, account_scope]).map_err(io::Error::other)?;
            tx.execute(
                "INSERT INTO runtime_work_sync_initial_turns (task_id, turn_id) VALUES (?1, ?2)",
                params![task_id, turn_id],
            )
            .map_err(io::Error::other)?;
            tx.execute(
                "INSERT INTO runtime_work_sync_turn_provenance (task_id) VALUES (?1)",
                [task_id],
            )
            .map_err(io::Error::other)?;
        }
        let mut ids = Vec::with_capacity(2);
        if let Some(previous) = previous {
            ids.push(previous.local_task_id.as_str());
        }
        if let Some(current) =
            current.filter(|current| !ids.contains(&current.local_task_id.as_str()))
        {
            ids.push(&current.local_task_id);
        }
        record_change(&tx, generation, &ids, false)?;
        if can_record_delta {
            record_turn_change(
                &tx,
                generation,
                None,
                changed_presentations.first().copied(),
                false,
            )?;
        }
        tx.commit().map_err(io::Error::other)?;
        *expected_generation = generation;
        Ok(changed_presentations)
    }

    pub(super) fn replace_collection(
        &mut self,
        expected_generation: &mut u64,
        before: &RuntimeWorkIndex,
        after: &RuntimeWorkIndex,
    ) -> io::Result<()> {
        let generation = expected_generation
            .checked_add(1)
            .ok_or_else(|| io::Error::other("Runtime work storage generation exhausted"))?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        if tx.execute(
            "UPDATE runtime_work_import SET generation = ?1, collection_metadata = ?2 WHERE generation = ?3",
            params![generation, serde_json::to_vec(&collection_metadata(after))?, *expected_generation],
        ).map_err(io::Error::other)? != 1 {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "Runtime work data changed on another writer"));
        }
        let mut ids = Vec::new();
        let mut metadata_only = false;
        for (id, task) in after.tasks.iter() {
            let previous = before.tasks.get(id);
            if previous.is_some_and(|p| task.archive_marker_changed(p)) {
                write_archive_deletion_marker(&tx, id, task)?;
                ids.push(id.as_str());
                metadata_only = true;
            } else if previous.is_none_or(|p| p.snapshot_revision != task.snapshot_revision) {
                write_replaced_task(&tx, previous, Some(task))?;
                ids.push(id.as_str());
            } else if after.added_issue_wakeups(before, id) {
                // A peer may read only after the tombstone has been cleared.
                // Invalidate the assignment owner without rewriting the task.
                ids.push(id.as_str());
                metadata_only = true;
            }
        }
        for (id, task) in before.tasks.iter() {
            if !after.tasks.contains_key(id) {
                write_replaced_task(&tx, Some(task), None)?;
                ids.push(id.as_str());
            }
        }
        record_change(&tx, generation, &ids, true)?;
        if metadata_only && ids.len() == 1 {
            record_turn_change(&tx, generation, None, None, false)?;
        }
        tx.commit().map_err(io::Error::other)?;
        *expected_generation = generation;
        Ok(())
    }

    pub(super) fn binding_task(&self, id: &str) -> io::Result<Option<PersistedRuntimeTask>> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let task = read_task_metadata(&tx, id)?.map(|(task, _)| task);
        tx.commit().map_err(io::Error::other)?;
        Ok(task)
    }

    #[cfg(test)]
    pub(super) fn task(&self, id: &str) -> io::Result<Option<PersistedRuntimeTask>> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let task = read_task_row(&tx, &TaskMetadataQuery::new(&tx)?, id, &mut BTreeSet::new())?;
        tx.commit().map_err(io::Error::other)?;
        Ok(task)
    }

    pub(super) fn record_turn(
        &mut self,
        expected_generation: &mut u64,
        metadata: &PersistedRuntimeTask,
        write: IncrementalWrite<'_>,
    ) -> io::Result<Option<(Option<usize>, bool, bool)>> {
        let IncrementalWrite {
            handoff,
            turn,
            mut revision,
            presentation,
            clear_messages,
            allow_duplicate_message,
            fallback_local_execution,
            role_receipt,
            removed_workspaces,
            terminal_status,
            changed,
        } = write;
        if metadata.runtime_handle.get("messages").is_some()
            || metadata
                .runtime_handle
                .get("userMessagePresentations")
                .is_some()
        {
            return Err(io::Error::other(
                "Runtime work task metadata contains a transcript",
            ));
        }
        if revision.is_some()
            && (clear_messages
                || turn.is_none()
                || !matches!(terminal_status, Some(PortableTurnStatus::Completed)))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "A revision requires a completed replacement turn",
            ));
        }
        let id = &metadata.local_task_id;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let generation = advance_generation(&tx, *expected_generation)?;
        if let Some(HandoffWrite::Launch { segment, token }) = handoff {
            let current: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime_work_handoff_segments
                 WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND runtime=?4
                   AND ended_at IS NULL AND execution_state IN ('pending_launch','running')
                   AND (?5 IS NULL OR (first_turn_id=?5 AND native_session_id IS NULL)))",
                    params![
                        id,
                        segment,
                        token,
                        metadata.runtime,
                        turn.map(|(_, id, _)| id)
                    ],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            if !current {
                return Ok(None);
            }
        }
        let tail = turn.map(|_| last_message(&tx, id)).transpose()?.flatten();
        if let Some(revision) = &revision {
            let Some((ordinal, Some(last_turn))) = &tail else {
                return Ok(None);
            };
            if last_turn != revision.source_turn_id
                || !completed_terminal_at(&tx, id, revision.source_turn_id, *ordinal)?
            {
                return Ok(None);
            }
            let user_id = revision.user["id"].as_str().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Revision user message requires an id",
                )
            })?;
            if !register_message_operation(&tx, id, user_id)? {
                return Ok(None);
            }
        }
        let inserted_receipt = role_receipt
            .map(|receipt| write_role_receipt(&tx, id, receipt))
            .transpose()?
            .unwrap_or(false);
        if !changed && !inserted_receipt {
            return Ok(Some((None, false, false)));
        }
        let native_turn = turn.and_then(|(_, turn_id, message)| {
            matches!(terminal_status, Some(PortableTurnStatus::Completed))
                .then(|| codex_native_turn(metadata, turn_id, message))
                .flatten()
        });
        if let Some((_, turn_id, _)) = turn {
            // Committing a reply consumes its continuation. Check under the
            // write transaction so even a peer with the old operation ID
            // cannot publish the same handoff reply twice.
            if metadata.active_segment_id.is_some()
                && native_turn.is_some()
                && !portable_sync_feed::has_continuation(&tx, id, turn_id)?
            {
                return Ok(None);
            }
        }
        let (turn, dropped_duplicate) = match turn {
            Some((operation, turn_id, message)) => {
                if register_message_operation(&tx, id, operation)? {
                    (Some((operation, turn_id, message)), false)
                } else if allow_duplicate_message {
                    (None, true)
                } else {
                    return Ok(None);
                }
            }
            None => (None, false),
        };
        let fallback_metadata;
        let persisted_metadata = if dropped_duplicate {
            if let Some(fallback) = fallback_local_execution {
                let mut cloned = metadata.clone();
                cloned.local_execution = fallback.cloned();
                fallback_metadata = cloned;
                &fallback_metadata
            } else {
                metadata
            }
        } else {
            metadata
        };
        let effective_clear = clear_messages && !dropped_duplicate;
        for key in removed_workspaces {
            write_workspace_unlink(&tx, key)?;
        }
        let frozen_end = if metadata.handoff_count > 0 && (effective_clear || turn.is_some()) {
            handoff_segments::frozen_end_ordinal_in_tx(&tx, id)?
        } else {
            None
        };
        let has_messages_after = turn.is_some() || frozen_end.is_some();
        if tx
            .execute(
                "UPDATE runtime_work_tasks SET metadata = ?1,
                 has_messages = CASE WHEN ?2 THEN ?3 ELSE max(has_messages, ?3) END
                 WHERE task_id = ?4",
                params![
                    serde_json::to_vec(persisted_metadata)?,
                    effective_clear,
                    has_messages_after,
                    id
                ],
            )
            .map_err(io::Error::other)?
            != 1
        {
            return Err(io::Error::other("Runtime work task is not materialized"));
        }
        if effective_clear {
            if let Some(frozen) = frozen_end {
                tx.execute(
                    "DELETE FROM runtime_work_messages WHERE task_id = ?1 AND ordinal > ?2",
                    params![id, frozen],
                )
                .map_err(io::Error::other)?;
            } else {
                tx.execute("DELETE FROM runtime_work_messages WHERE task_id = ?1", [id])
                    .map_err(io::Error::other)?;
            }
        }
        let message_ordinal = if let Some((_, turn_id, message)) = turn {
            let previous = tail
                .filter(|_| !effective_clear)
                .map(|(ordinal, _)| ordinal)
                .max(frozen_end);
            let mut ordinal = next_message_ordinal(previous)?;
            if let Some(revision) = &mut revision {
                if let Some(ordinal) = revision_presentation(&tx, id, revision.source_turn_id)? {
                    retire_revision_prompts(&tx, id, ordinal, 1)?;
                    if let Some(retired) = revision.retired.as_mut() {
                        retired.push(ordinal);
                    }
                }
                visible_transcript::retire_turn(&tx, id, revision.source_turn_id)?;
                insert_message(&tx, id, ordinal, Some(turn_id), revision.user)?;
                ordinal = next_message_ordinal(Some(ordinal))?;
            }
            insert_message(&tx, id, ordinal, Some(turn_id), message)?;
            if let Some(HandoffWrite::Bind(binding)) = handoff {
                if metadata.active_segment_id.as_deref() != Some(binding.segment)
                    || metadata.runtime != binding.runtime
                    || metadata.runtime_handle["executorSession"]["sessionId"] != binding.session
                {
                    return Err(io::Error::other("Handoff session does not match its task"));
                }
                if handoff_segments::commit_handoff_session_in_tx(&tx, id, binding)?.as_deref()
                    != Some(turn_id)
                {
                    return Err(io::Error::other("Handoff was superseded"));
                }
            }
            if let Some(status) = terminal_status {
                let status = match status {
                    PortableTurnStatus::Completed => "completed",
                    PortableTurnStatus::Failed => "failed",
                    PortableTurnStatus::Cancelled => "cancelled",
                };
                let terminal_added = tx.execute(
                    "INSERT INTO runtime_work_portable_turns(task_id, turn_id, message_ordinal, status, assistant_text)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(task_id, turn_id) DO NOTHING",
                    params![id, turn_id, ordinal, status, message["content"].as_str().unwrap_or_default()],
                ).map_err(io::Error::other)?;
                if revision.is_some() {
                    if terminal_added == 0 {
                        return Ok(None);
                    }
                    portable_sync_feed::retire_lineage(&tx, id)?;
                } else {
                    portable_sync_feed::record(&tx, id, turn_id, native_turn)?;
                }
            }
            if let Some(revision) = &revision {
                if metadata.active_segment_id.is_some() {
                    handoff_segments::revise_claude_session_in_tx(
                        &tx,
                        metadata,
                        revision.source_session_id,
                        revision.source_turn_id,
                        turn_id,
                        generation,
                        revision.user["clientUserMessageId"].as_str(),
                    )?;
                }
                tx.execute(
                    "INSERT INTO runtime_work_turn_revisions
                     (task_id, source_turn_id, replacement_turn_id, generation)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![id, revision.source_turn_id, turn_id, generation],
                )
                .map_err(io::Error::other)?;
            }
            Some(ordinal)
        } else {
            None
        };
        let presentation_index = presentation
            .map(|(presentation, current_len)| {
                let ordinal = upsert_presentation(&tx, id, presentation)?;
                if ordinal > current_len {
                    return Err(io::Error::other("Runtime work presentation offset changed"));
                }
                Ok(ordinal)
            })
            .transpose()?;
        record_change(&tx, generation, &[id], false)?;
        record_turn_change(
            &tx,
            generation,
            message_ordinal,
            presentation_index,
            effective_clear,
        )?;
        tx.commit().map_err(io::Error::other)?;
        *expected_generation = generation;
        Ok(Some((
            presentation_index,
            message_ordinal.is_some(),
            effective_clear,
        )))
    }

    pub(super) fn shell_turn_replacement(
        &self,
        task: &str,
        turn: &str,
    ) -> io::Result<Option<String>> {
        self.connection
            .query_row(
                "SELECT replacement_turn_id FROM runtime_work_turn_revisions
             WHERE task_id = ?1 AND source_turn_id = ?2",
                params![task, turn],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)
    }

    pub(super) fn shell_revision_sources(
        &self,
        task: &str,
        visible_through: &str,
    ) -> io::Result<Vec<String>> {
        shell_revision_sources(&self.connection, task, visible_through, None)
    }

    pub(super) fn portable_feed_page(
        &self,
        scope: &str,
        cursor: Option<&PortableFeedCursor>,
    ) -> io::Result<portable_sync_feed::Page> {
        portable_sync_feed::page(&self.connection, scope, cursor, 16)
    }

    pub(super) fn read_portable_feed_turn(
        &self,
        scope: &str,
        receipt_id: &str,
    ) -> io::Result<Option<portable_sync_feed::Turn>> {
        portable_sync_feed::read(&self.connection, scope, receipt_id)
    }

    pub(super) fn has_portable_feed_receipt(
        &self,
        scope: &str,
        receipt_id: &str,
    ) -> io::Result<bool> {
        portable_sync_feed::contains(&self.connection, scope, receipt_id)
    }

    pub(super) fn portable_turn(&self, task_id: &str, turn_id: &str) -> io::Result<Option<Value>> {
        let row = self
            .connection
            .query_row(PORTABLE_TURN_QUERY, params![task_id, turn_id], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            })
            .optional()
            .map_err(io::Error::other)?;
        match row {
            Some((Some(status), Some(text))) => Ok(Some(serde_json::json!({
                "turnId": turn_id,
                "status": status,
                "text": text,
            }))),
            Some((None, None)) => Ok(Some(
                serde_json::json!({"turnId": turn_id, "status": "not_committed"}),
            )),
            Some(_) => Err(io::Error::other("Portable turn receipt is incomplete")),
            None => Ok(None),
        }
    }

    pub(super) fn export_legacy(&self, path: &Path) -> io::Result<()> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let bytes: Vec<u8> = tx
            .query_row(
                "SELECT collection_metadata FROM runtime_work_import",
                [],
                |row| row.get(0),
            )
            .map_err(io::Error::other)?;
        let mut index: PersistedRuntimeWorkIndex = serde_json::from_slice(&bytes)?;
        index.version = INDEX_VERSION;
        read_export_rows(&tx, &mut index, true, &mut BTreeSet::new())?;
        ci_removals::restore(&tx, &mut index, false)?;
        export_role_receipts(&tx, &mut index)?;
        index.manager_replies = manager_replies::export(&tx)?;
        for (key, time) in read_workspace_unlinks(&tx)? {
            let known = index.workspace_last_unlinked.entry(key).or_default();
            *known = (*known).max(time);
        }
        let bytes = serde_json::to_vec(&index)?;
        tx.commit().map_err(io::Error::other)?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options.open(path)?;
        let result = output.write_all(&bytes).and_then(|()| output.sync_all());
        if result.is_err() {
            drop(output);
            let _ = fs::remove_file(path);
        }
        result
    }
}

fn read_task_row(
    db: &Connection,
    query: &TaskMetadataQuery,
    id: &str,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<Option<PersistedRuntimeTask>> {
    let Some((mut task, has_messages)) = read_index_metadata(db, query, id, legacy_edits)? else {
        return Ok(None);
    };
    // Handed-off Codex tasks stitch bounded frozen history directly from SQLite;
    // keep `runtime_handle["messages"]` unloaded in RAM so peer sync stays O(1)
    // and `write_replaced_task` keeps `can_record_delta == true`.
    if has_messages && !(task.runtime == "codex" && task.handoff_count > 0) {
        task.runtime_handle["messages"] = Value::Array(if task.handoff_count > 0 {
            read_handoff_messages(db, id, false)?
        } else {
            read_messages(db, id)?
        });
    }
    let presentations = read_presentations(db, id)?;
    if !presentations.is_empty() {
        task.runtime_handle["userMessagePresentations"] = Value::Array(presentations);
    }
    if let Some(tip) = legacy_revision_tip(&task) {
        let tips = [(id.to_owned(), tip.to_owned())];
        restore_legacy_revisions(db, &tips, |_, ordinal| {
            retire_loaded_prompt(&mut task, ordinal)
        })?;
    }
    Ok(Some(task))
}

// Older writers recorded edits in the revision ledger without marking the
// presentation. Project the ledger during the existing full load. A switch
// then needs no historical payload writes or per-edit change notifications.
fn legacy_revision_tip(task: &PersistedRuntimeTask) -> Option<&str> {
    let handle = &task.runtime_handle;
    let tip = handle["lastShellRevisionTurnId"].as_str()?;
    (handle["lastRetiredShellRevisionTurnId"] != tip).then_some(tip)
}

fn retire_loaded_prompt(task: &mut PersistedRuntimeTask, ordinal: i64) -> io::Result<()> {
    let ordinal = usize::try_from(ordinal).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidData, "Invalid legacy revision source")
    })?;
    let row = task.runtime_handle["userMessagePresentations"]
        .get_mut(ordinal)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "Missing revision presentation")
        })?;
    mark_revised(row)
}

fn mark_revised(row: &mut Value) -> io::Result<()> {
    let row = row.as_object_mut().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "Invalid revision presentation")
    })?;
    row.insert("ensureVisible".into(), Value::Bool(false));
    row.insert("retiredByRevision".into(), Value::Bool(true));
    Ok(())
}

fn restore_legacy_revisions(
    db: &Connection,
    tips: &[(String, String)],
    mut apply: impl FnMut(&str, i64) -> io::Result<()>,
) -> io::Result<()> {
    if tips.is_empty() {
        return Ok(());
    }
    // Use the same first user row and earliest client binding as revision_presentation.
    // Return a negative ordinal for malformed input so that startup can
    // quarantine only that task. NULL still means a valid unbound prompt.
    let mut stmt = db.prepare(
        "SELECT r.task_id,
          CASE WHEN json_valid(CAST(COALESCE(n.preview,m.payload) AS TEXT)) THEN
            (SELECT p.ordinal FROM runtime_work_presentations p
             WHERE p.task_id=r.task_id AND p.client_id=COALESCE(
               json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.clientUserMessageId'),
               json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.client_user_message_id'))
             ORDER BY p.ordinal LIMIT 1)
          ELSE -1 END
         FROM json_each(?1) ids
         CROSS JOIN runtime_work_turn_revisions tip
         CROSS JOIN runtime_work_turn_revisions r
         CROSS JOIN runtime_work_messages m
         LEFT JOIN runtime_work_message_navigation n ON n.task_id=m.task_id AND n.ordinal=m.ordinal
         WHERE tip.task_id=json_extract(ids.value,'$[0]') AND tip.replacement_turn_id=json_extract(ids.value,'$[1]')
           AND r.task_id=tip.task_id AND r.generation<=tip.generation
           AND m.task_id=r.task_id AND m.ordinal=(
               SELECT ordinal FROM runtime_work_messages
               WHERE task_id=r.task_id AND turn_id=r.source_turn_id ORDER BY ordinal LIMIT 1)",
    ).map_err(io::Error::other)?;
    let mut rows = stmt
        .query([serde_json::to_string(tips)?])
        .map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        if let Some(ordinal) = row.get::<_, Option<i64>>(1).map_err(io::Error::other)? {
            apply(&row.get::<_, String>(0).map_err(io::Error::other)?, ordinal)?;
        }
    }
    Ok(())
}

fn shell_revision_sources(
    db: &Connection,
    task: &str,
    visible_through: &str,
    candidates: Option<&[String]>,
) -> io::Result<Vec<String>> {
    if let Some(candidates) = candidates {
        return reconcile_shell_revision_sources(db, task, visible_through, candidates);
    }
    let mut query = db
        .prepare_cached(
            "SELECT source_turn_id FROM runtime_work_turn_revisions WHERE task_id = ?1
         AND generation <= (SELECT generation FROM runtime_work_turn_revisions
             WHERE task_id = ?1 AND replacement_turn_id = ?2)",
        )
        .map_err(io::Error::other)?;
    let rows = query
        .query_map(params![task, visible_through], |row| row.get(0))
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

fn reconcile_shell_revision_sources(
    db: &Connection,
    task: &str,
    visible_through: &str,
    candidates: &[String],
) -> io::Result<Vec<String>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let through = db
        .query_row(
            "SELECT generation FROM runtime_work_turn_revisions
             WHERE task_id = ?1 AND replacement_turn_id = ?2",
            params![task, visible_through],
            |row| row.get::<_, u64>(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    let Some(through) = through else {
        return Ok(Vec::new());
    };
    let mut query = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM runtime_work_turn_revisions
             WHERE task_id = ?1 AND source_turn_id = ?2 AND generation <= ?3)",
        )
        .map_err(io::Error::other)?;
    let mut sources = Vec::new();
    for candidate in candidates {
        if query
            .query_row(params![task, candidate, through], |row| {
                row.get::<_, bool>(0)
            })
            .map_err(io::Error::other)?
        {
            sources.push(candidate.clone());
        }
    }
    Ok(sources)
}

// A pre-handoff binary rewrites metadata without the active segment fields.
// Read the latest segment in the same snapshot as the task, for both startup
// and incremental refresh. The primary key supports a single reverse seek.
macro_rules! task_metadata_query {
    ($extra_columns:literal, $suffix:literal) => {
        concat!(
            "SELECT t.task_id, t.metadata, t.has_messages,
                      s.segment_id, s.segment_seq, s.runtime, s.ended_at,
                      s.handoff_meta, (s.native_session_id IS NOT NULL OR s.execution_state='completed'),
                      CASE WHEN s.runtime='claude_code' AND s.execution_state='completed' THEN s.native_session_id END,
                      CASE WHEN s.segment_id IS NOT NULL THEN (",
            handoff_segments::frozen_boundary_sql!("t.task_id", ""),
            ") END",
            $extra_columns,
            " FROM runtime_work_tasks t
                 LEFT JOIN runtime_work_handoff_segments s ON s.task_id=t.task_id
                 AND s.segment_seq=(SELECT segment_seq FROM runtime_work_handoff_segments
                     WHERE task_id=t.task_id ORDER BY segment_seq DESC LIMIT 1) ",
            $suffix
        )
    };
}

fn restore_segment_identity(
    task: &mut PersistedRuntimeTask,
    row: &rusqlite::Row<'_>,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<bool> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Inconsistent active handoff segment",
        )
    };
    if row
        .get_ref(0)
        .map_err(io::Error::other)?
        .as_str()
        .map_err(io::Error::other)?
        != task.local_task_id
    {
        return Err(invalid());
    }
    let id: Option<String> = row.get(3).map_err(io::Error::other)?;
    let Some(id) = id else {
        if task.active_segment_id.is_some()
            || task.active_segment_seq.is_some()
            || task.handoff_count != 0
        {
            return Err(invalid());
        }
        return Ok(false);
    };
    let seq: i64 = row.get(4).map_err(io::Error::other)?;
    let runtime: String = row.get(5).map_err(io::Error::other)?;
    let ended_at: Option<i64> = row.get(6).map_err(io::Error::other)?;
    // Reject a corrupt boundary before either bulk or incremental restoration
    // can expose a frozen prefix as active messages. An absent boundary is valid.
    let frozen_count: Option<i64> = row.get(10).map_err(|_| invalid())?;
    if seq <= 0
        || frozen_count.is_some_and(|count| count < 0)
        || id.trim().is_empty()
        || ended_at.is_some()
        || runtime != task.runtime
        || task
            .active_segment_id
            .as_ref()
            .is_some_and(|old| old != &id)
        || task.active_segment_seq.is_some_and(|old| old != seq)
        || (task.handoff_count != 0 && task.handoff_count != seq as u64)
    {
        return Err(invalid());
    }
    if task.active_segment_id.is_none()
        && task.active_segment_seq.is_none()
        && task.handoff_count == 0
    {
        let meta = row
            .get_ref(7)
            .map_err(io::Error::other)?
            .as_blob()
            .map_err(|_| invalid())?;
        handoff_segments::recover_legacy_settings(
            task,
            meta,
            row.get(8).map_err(io::Error::other)?,
        )?;
        if task.runtime == "claude_code" && legacy_revision_tip(task).is_some() {
            if let Some(bound) = row.get::<_, Option<String>>(9).map_err(io::Error::other)? {
                if task.runtime_handle["executorSession"]["sessionId"] != bound {
                    legacy_edits.insert(task.local_task_id.clone());
                }
            }
        }
    }
    task.active_segment_id = Some(id);
    task.active_segment_seq = Some(seq);
    task.handoff_count = seq as u64;
    Ok(true)
}

fn read_task_metadata(
    db: &Connection,
    id: &str,
) -> io::Result<Option<(PersistedRuntimeTask, bool)>> {
    read_index_metadata(db, &TaskMetadataQuery::new(db)?, id, &mut BTreeSet::new())
}

// Decode the same snapshot for a cold start, a peer refresh and a strict export.
// A truncated JSON blob is invalid row data, not an I/O failure of the store.
fn decode_task_metadata(
    row: &rusqlite::Row<'_>,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<(PersistedRuntimeTask, bool)> {
    let bytes = row
        .get_ref(1)
        .map_err(io::Error::other)?
        .as_blob()
        .map_err(io::Error::other)?;
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "Invalid runtime task metadata");
    let mut task: PersistedRuntimeTask = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if !task.runtime_handle.is_object() && !task.runtime_handle.is_null() {
        return Err(invalid());
    }
    let switched = restore_segment_identity(&mut task, row, legacy_edits)?;
    Ok((task, switched))
}

// A peer can install the optional CI table between transactions. Resolve its
// projection once per snapshot, including when recovering several old edits.
struct TaskMetadataQuery {
    sql: String,
    has_ci_removals: bool,
}

impl TaskMetadataQuery {
    fn new(db: &Connection) -> io::Result<Self> {
        let has_ci_removals = table_exists(db, ci_removals::TABLE)?;
        let sql = format!(
            task_metadata_query!(", {}", "WHERE t.task_id = ?1"),
            ci_removals::for_task(has_ci_removals)
        );
        Ok(Self {
            sql,
            has_ci_removals,
        })
    }
}

fn read_index_metadata(
    db: &Connection,
    query: &TaskMetadataQuery,
    id: &str,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<Option<(PersistedRuntimeTask, bool)>> {
    let mut stmt = db.prepare_cached(&query.sql).map_err(io::Error::other)?;
    let mut rows = stmt.query([id]).map_err(io::Error::other)?;
    let Some(row) = rows.next().map_err(io::Error::other)? else {
        return Ok(None);
    };
    let has_messages = row.get::<_, bool>(2).map_err(io::Error::other)?;
    let (task, switched) = decode_task_metadata(row, legacy_edits)?;
    Ok(ci_removals::apply_row(row, 11, task)?.map(|task| (task, has_messages || switched)))
}

// The generation CAS already covers this row. Patch the original metadata
// without replacing messages, presentations, receipts or unknown fields.
fn write_archive_deletion_marker(
    db: &Connection,
    id: &str,
    task: &RuntimeTaskLink,
) -> io::Result<()> {
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    let mut metadata: serde_json::Map<String, Value> = serde_json::from_slice(&bytes)?;
    if let Some(at) = task.pending_archive_deletion_at {
        metadata.insert("pending_archive_deletion_at".into(), at.into());
        if task.runtime_handle["standInIdentityHistorical"] == true {
            let handle = metadata
                .get_mut("runtime_handle")
                .and_then(Value::as_object_mut)
                .ok_or_else(|| io::Error::other("Missing Stand-in conversation metadata"))?;
            handle.insert("standInIdentityHistorical".into(), true.into());
            metadata.insert(
                "snapshot_revision".into(),
                serde_json::to_value(&task.snapshot_revision)?,
            );
        }
    } else {
        metadata.remove("pending_archive_deletion_at");
    }
    if db
        .execute(
            "UPDATE runtime_work_tasks SET metadata = ?2 WHERE task_id = ?1",
            params![id, serde_json::to_vec(&metadata)?],
        )
        .map_err(io::Error::other)?
        != 1
    {
        return Err(io::Error::other("Archived task disappeared during cleanup"));
    }
    Ok(())
}

fn advance_generation(tx: &rusqlite::Transaction<'_>, expected: u64) -> io::Result<u64> {
    let generation = expected
        .checked_add(1)
        .ok_or_else(|| io::Error::other("Runtime work storage generation exhausted"))?;
    if tx
        .execute(
            "UPDATE runtime_work_import SET generation = ?1 WHERE generation = ?2",
            params![generation, expected],
        )
        .map_err(io::Error::other)?
        != 1
    {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "Runtime work data changed on another writer",
        ));
    }
    Ok(generation)
}

fn record_change(
    db: &Connection,
    generation: u64,
    ids: &[&str],
    metadata_changed: bool,
) -> io::Result<()> {
    db.execute(
        "INSERT INTO runtime_work_changes(generation, task_ids, metadata_changed) VALUES (?1, ?2, ?3)",
        params![generation, serde_json::to_vec(ids)?, metadata_changed],
    ).map_err(io::Error::other)?;
    Ok(())
}

fn register_message_operation(db: &Connection, id: &str, operation: &str) -> io::Result<bool> {
    db.execute(
        "INSERT INTO runtime_work_message_operations(task_id, operation_id) VALUES (?1, ?2)
         ON CONFLICT(task_id, operation_id) DO NOTHING",
        params![id, operation],
    )
    .map(|inserted| inserted == 1)
    .map_err(io::Error::other)
}

fn last_message(db: &Connection, id: &str) -> io::Result<Option<(i64, Option<String>)>> {
    db.query_row(
        "SELECT ordinal, turn_id FROM runtime_work_messages WHERE task_id = ?1
         ORDER BY ordinal DESC LIMIT 1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(io::Error::other)
}

fn completed_terminal_at(db: &Connection, id: &str, turn: &str, ordinal: i64) -> io::Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM runtime_work_portable_turns
         WHERE task_id = ?1 AND turn_id = ?2 AND message_ordinal = ?3 AND status = 'completed')",
        params![id, turn, ordinal],
        |row| row.get(0),
    )
    .map_err(io::Error::other)
}

fn next_message_ordinal(previous: Option<i64>) -> io::Result<i64> {
    previous
        .unwrap_or(-1)
        .checked_add(1)
        .ok_or_else(|| io::Error::other("Runtime work transcript ordinal exhausted"))
}

fn navigation_blob(message: &Value) -> io::Result<Vec<u8>> {
    Ok(serde_json::to_vec(
        &crate::runtime_work::handler::navigation_message(message),
    )?)
}

fn insert_message(
    db: &Connection,
    id: &str,
    ordinal: i64,
    turn: Option<&str>,
    message: &Value,
) -> io::Result<()> {
    db.prepare_cached(
        "INSERT INTO runtime_work_messages(task_id, ordinal, turn_id, payload)
         VALUES (?1, ?2, ?3, ?4)",
    )
    .map_err(io::Error::other)?
    .execute(params![id, ordinal, turn, serde_json::to_vec(message)?])
    .map_err(io::Error::other)?;
    db.prepare_cached(
        "INSERT INTO runtime_work_message_navigation(task_id,ordinal,preview) VALUES (?1,?2,?3)",
    )
    .map_err(io::Error::other)?
    .execute(params![id, ordinal, navigation_blob(message)?])
    .map_err(io::Error::other)?;
    Ok(())
}

fn record_turn_change(
    db: &Connection,
    generation: u64,
    message: Option<i64>,
    presentation: Option<usize>,
    clear_messages: bool,
) -> io::Result<()> {
    db.execute(
        "INSERT INTO runtime_work_turn_changes(generation, message_ordinal, presentation_ordinal, clear_messages)
         VALUES (?1, ?2, ?3, ?4)",
        params![generation, message, presentation, clear_messages],
    ).map_err(io::Error::other)?;
    Ok(())
}

// Seek each visible suffix before joining the message payload. Full exports include frozen rows.
const RESTORE_HANDOFF_MESSAGES: &str = concat!(
    "
    SELECT v.task_id, m.payload FROM runtime_work_tasks t
    CROSS JOIN runtime_work_visible_messages v
    CROSS JOIN runtime_work_messages m
    WHERE t.task_id IN (SELECT value FROM json_each(?1))
      AND v.task_id = t.task_id AND v.position >= CASE WHEN ?2 THEN 0 ELSE COALESCE((
        ",
    handoff_segments::frozen_boundary_sql!("t.task_id", ""),
    "), 0) END
      AND m.task_id = v.task_id AND m.ordinal = v.ordinal
    ORDER BY t.task_id, v.position"
);

fn read_export_rows(
    db: &Connection,
    index: &mut PersistedRuntimeWorkIndex,
    include_frozen_messages: bool,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<()> {
    let has_handoff_segments: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_work_handoff_segments)",
            [],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    let mut ordinary = Vec::new();
    let mut handed_off = Vec::new();
    let mut quarantined = BTreeSet::new();
    let mut legacy_tips = Vec::new();
    let mut tasks = db
        .prepare(if has_handoff_segments {
            task_metadata_query!("", "")
        } else {
            "SELECT task_id,metadata,has_messages,NULL FROM runtime_work_tasks"
        })
        .map_err(io::Error::other)?;
    let mut rows = tasks.query([]).map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let id: String = row.get(0).map_err(io::Error::other)?;
        let has_messages: bool = row.get(2).map_err(io::Error::other)?;
        let (mut task, has_segments) = match decode_task_metadata(row, legacy_edits) {
            Ok(decoded) => decoded,
            Err(error)
                if !include_frozen_messages && error.kind() == io::ErrorKind::InvalidData =>
            {
                // Skip only known bad parents and their children, never a genuine orphan.
                eprintln!("[runtime-work-store] Isolating invalid task {id}: {error}");
                quarantined.insert(id);
                continue;
            }
            Err(error) => return Err(error),
        };
        if let Some(tip) = legacy_revision_tip(&task) {
            legacy_tips.push((id.clone(), tip.to_owned()));
        }
        let skip_codex_handoff_messages =
            !include_frozen_messages && task.runtime == "codex" && task.handoff_count > 0;
        if (has_messages || has_segments) && !skip_codex_handoff_messages {
            task.runtime_handle["messages"] = Value::Array(Vec::new());
        }
        if has_segments {
            if !skip_codex_handoff_messages {
                handed_off.push(id.clone());
            }
        } else if has_handoff_segments && has_messages {
            ordinary.push(id.clone());
        }
        index.tasks.insert(id, task);
    }
    if !has_handoff_segments {
        restore_export_field(
            db,
            index,
            &quarantined,
            "messages",
            "SELECT task_id, payload FROM runtime_work_messages ORDER BY task_id, ordinal",
            [],
        )?;
    } else {
        if !ordinary.is_empty() {
            restore_export_field(db,index,&quarantined,"messages",
                "SELECT task_id, payload FROM runtime_work_messages WHERE task_id IN (SELECT value FROM json_each(?1)) ORDER BY task_id, ordinal",
                [serde_json::to_string(&ordinary)?])?;
        }
        if !handed_off.is_empty() {
            restore_export_field(
                db,
                index,
                &quarantined,
                "messages",
                RESTORE_HANDOFF_MESSAGES,
                params![serde_json::to_string(&handed_off)?, include_frozen_messages],
            )?;
        }
    }
    restore_export_field(
        db,
        index,
        &quarantined,
        "userMessagePresentations",
        "SELECT task_id, payload FROM runtime_work_presentations ORDER BY task_id, ordinal",
        [],
    )?;
    restore_legacy_revisions(db, &legacy_tips, |id, ordinal| {
        let task = index
            .tasks
            .get_mut(id)
            .ok_or_else(|| io::Error::other("Missing revision task"))?;
        match retire_loaded_prompt(task, ordinal) {
            Err(error)
                if !include_frozen_messages && error.kind() == io::ErrorKind::InvalidData =>
            {
                eprintln!("[runtime-work-store] Isolating invalid revision for {id}: {error}");
                quarantined.insert(id.to_owned());
                Ok(())
            }
            result => result,
        }
    })?;
    for id in quarantined {
        index.tasks.remove(&id);
        legacy_edits.remove(&id);
    }
    Ok(())
}

fn export_role_receipts(db: &Connection, index: &mut PersistedRuntimeWorkIndex) -> io::Result<()> {
    let mut query = db.prepare(
        "SELECT task_id, command_id FROM runtime_work_role_receipts ORDER BY task_id, command_id",
    ).map_err(io::Error::other)?;
    let rows = query
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(io::Error::other)?;
    for row in rows {
        let (id, receipt) = row.map_err(io::Error::other)?;
        let handle = index
            .tasks
            .get_mut(&id)
            .and_then(|task| task.runtime_handle.as_object_mut())
            .ok_or_else(|| io::Error::other("Runtime work role receipt parent is missing"))?;
        let receipts = handle
            .entry(ROLE_RECEIPTS_FIELD)
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
            .ok_or_else(|| io::Error::other("Runtime work role receipts must be an array"))?;
        receipts.push(Value::String(receipt));
    }
    Ok(())
}

fn import_role_receipts(db: &Connection, task_id: &str, receipts: Option<Value>) -> io::Result<()> {
    if let Some(Value::Array(receipts)) = receipts {
        for receipt in receipts.iter().filter_map(Value::as_str) {
            write_role_receipt(db, task_id, receipt)?;
        }
    }
    Ok(())
}

fn restore_export_field(
    db: &Connection,
    index: &mut PersistedRuntimeWorkIndex,
    quarantined: &BTreeSet<String>,
    field: &str,
    sql: &str,
    params: impl rusqlite::Params,
) -> io::Result<()> {
    let mut query = db.prepare(sql).map_err(io::Error::other)?;
    let rows = query
        .query_map(params, |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
        })
        .map_err(io::Error::other)?;
    for row in rows {
        let (id, bytes) = row.map_err(io::Error::other)?;
        if quarantined.contains(&id) {
            continue;
        }
        let handle = index
            .tasks
            .get_mut(&id)
            .and_then(|task| task.runtime_handle.as_object_mut())
            .ok_or_else(|| io::Error::other("Runtime work transcript parent is missing"))?;
        let values = handle
            .entry(field.to_owned())
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
            .ok_or_else(|| io::Error::other("Runtime work transcript field is invalid"))?;
        values.push(serde_json::from_slice(&bytes)?);
    }
    Ok(())
}

fn read_workspace_unlinks(db: &Connection) -> io::Result<HashMap<String, i64>> {
    let mut statement = db
        .prepare("SELECT key, unlinked_at FROM runtime_work_workspace_unlinks")
        .map_err(io::Error::other)?;
    let rows = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(io::Error::other)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(io::Error::other)
}

fn write_workspace_unlink(db: &Connection, key: &str) -> io::Result<()> {
    db.execute(
        "INSERT INTO runtime_work_workspace_unlinks (key, unlinked_at) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET unlinked_at = MAX(unlinked_at, excluded.unlinked_at)",
        params![key, current_time_ms()],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

fn write_replaced_task(
    db: &Connection,
    previous: Option<&RuntimeTaskLink>,
    current: Option<&RuntimeTaskLink>,
) -> io::Result<(bool, Vec<usize>)> {
    if let Some(previous) = previous {
        let next_keys: HashSet<_> = current
            .into_iter()
            .flat_map(|task| task_workspace(task).0)
            .collect();
        for key in task_workspace(previous).0 {
            if !next_keys.contains(&key) {
                write_workspace_unlink(db, &key)?;
            }
        }
        if current.is_none_or(|task| task.local_task_id != previous.local_task_id) {
            write_workspace_unlink(db, &task_unlink_key(&previous.local_task_id))?;
        }
    }
    let previous_id = previous.map(|task| task.local_task_id.as_str());
    let current_id = current.map(|task| task.local_task_id.as_str());
    let Some(current) = current else {
        if let Some(id) = previous_id {
            db.execute("DELETE FROM runtime_work_tasks WHERE task_id = ?1", [id])
                .map_err(io::Error::other)?;
        }
        return Ok((false, Vec::new()));
    };
    if let Some(previous_id) = previous_id.filter(|id| Some(*id) != current_id) {
        if native_restore::lookup(db, previous_id, false)?.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "An account-scoped native restore cannot change its task ID",
            ));
        }
    }
    let id = &current.local_task_id;
    let mut task = PersistedRuntimeTask::from_runtime(current);
    let messages = task
        .runtime_handle
        .as_object_mut()
        .and_then(|handle| handle.remove("messages"));
    let presentations = task
        .runtime_handle
        .as_object_mut()
        .and_then(|handle| handle.remove("userMessagePresentations"));
    let receipts = task
        .runtime_handle
        .as_object_mut()
        .and_then(|handle| handle.remove(ROLE_RECEIPTS_FIELD));
    let has_messages_flag =
        messages.as_ref().is_some_and(Value::is_array) || current.handoff_count > 0;
    // An absent in-memory task can still have quarantined rows on disk.
    // Only update an existing identity that was actually loaded by this writer.
    let written = db.execute(
        "INSERT INTO runtime_work_tasks(task_id, metadata, has_messages) VALUES (?1, ?2, ?3)
         ON CONFLICT(task_id) DO UPDATE SET metadata = excluded.metadata, has_messages = excluded.has_messages
         WHERE runtime_work_tasks.task_id = ?4",
        params![id, serde_json::to_vec(&task)?, has_messages_flag, previous_id],
    ).map_err(io::Error::other)?;
    if written != 1 {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "Task already exists",
        ));
    }
    if let Some(previous_id) = previous_id.filter(|previous_id| Some(*previous_id) != current_id) {
        db.execute(
            "INSERT OR IGNORE INTO runtime_work_role_receipts(task_id, command_id)
             SELECT ?1, command_id FROM runtime_work_role_receipts WHERE task_id = ?2",
            params![id, previous_id],
        )
        .map_err(io::Error::other)?;
        db.execute(
            "DELETE FROM runtime_work_tasks WHERE task_id = ?1",
            [previous_id],
        )
        .map_err(io::Error::other)?;
    }
    import_role_receipts(db, id, receipts)?;
    // Codex updates never author `runtime_work_messages` via `runtime_handle["messages"]`;
    // skipping `previous_messages` for Codex keeps `can_record_delta == true` on metadata updates.
    let previous_messages = previous
        .filter(|_| previous_id == current_id && current.runtime != "codex")
        .filter(|previous| {
            matches!(previous.runtime.as_str(), "acp" | "claude_code") || previous.handoff_count > 0
        })
        .and_then(|previous| previous.runtime_handle["messages"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    let current_messages = if current.runtime == "codex" {
        &[]
    } else {
        messages
            .as_ref()
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default()
    };
    let common = previous_messages
        .iter()
        .zip(current_messages)
        .take_while(|(a, b)| a == b)
        .count();
    let messages_changed = common < previous_messages.len() || common < current_messages.len();
    // Codex updates never author `runtime_work_messages` via `runtime_handle["messages"]`
    // (Codex history is materialized exclusively inside `commit_handoff_segment`).
    if messages_changed && current.runtime != "codex" {
        let is_pure_append = previous.is_some()
            && previous_id == current_id
            && common == previous_messages.len()
            && (current.handoff_count == 0 || !previous_messages.is_empty());
        if is_pure_append {
            // O(1) / O(log N) pure-append fast path: zero OFFSET scans, zero COUNT(*), zero DELETEs.
            let previous_ord = if current.handoff_count > 0 {
                let mut stmt = db
                    .prepare_cached(
                        "SELECT MAX(ordinal) FROM runtime_work_messages WHERE task_id = ?1",
                    )
                    .map_err(io::Error::other)?;
                stmt.query_row([id], |row| row.get::<_, Option<i64>>(0))
                    .map_err(io::Error::other)?
            } else {
                i64::try_from(common)
                    .map_err(io::Error::other)?
                    .checked_sub(1)
            };
            write_messages(db, id, previous_ord, &current_messages[common..])?;
        } else {
            let frozen_bounds = if current.handoff_count > 0 {
                handoff_segments::frozen_end_and_count_in_tx(db, id)?
            } else {
                None
            };
            // Keep SQLite ordinal space (`frozen_floor_ord`) separate from Vec slice space
            // (`frozen_count`) using the persisted `frozen_message_count` scalar (O(log S),
            // zero COUNT(*) scans over `runtime_work_messages`).
            let (frozen_end_opt, frozen_floor_ord, frozen_count) = match frozen_bounds {
                Some((end, count)) => {
                    let floor_ord = end.checked_add(1).ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidData, "message ordinal overflow")
                    })?;
                    (Some(end), floor_ord, count)
                }
                None => (None, 0_i64, 0_usize),
            };
            // Distinguish frozen-prefixed slices (`[frozen..., active...]`) from active-only
            // slices (`[active...]` or `[]`) via a single O(log N) PK lookup of the first
            // frozen row's ID. This prevents both active-row deletion when an active-only
            // buffer grows past `frozen_count` and frozen-row duplication when `previous`
            // is absent/partial while `current_messages` includes the frozen prefix.
            let first_frozen_raw = match frozen_end_opt.filter(|_| frozen_count > 0) {
                Some(end) => handoff_segments::first_frozen_message_payload_in_tx(db, id, end)?,
                None => None,
            };
            let first_frozen_val: Option<Value> = first_frozen_raw
                .as_deref()
                .map(serde_json::from_slice)
                .transpose()?;
            let first_frozen_id = first_frozen_val
                .as_ref()
                .and_then(|v| v.get("id").and_then(Value::as_str))
                .map(str::to_owned);
            let slice_has_frozen_prefix = |slice: &[Value]| -> bool {
                if frozen_count == 0 {
                    return true;
                }
                if slice.len() < frozen_count {
                    return false;
                }
                match first_frozen_id.as_deref() {
                    Some(expected_id) => {
                        slice
                            .first()
                            .and_then(|m| m.get("id").and_then(Value::as_str))
                            == Some(expected_id)
                    }
                    None => first_frozen_val
                        .as_ref()
                        .is_some_and(|expected| slice.first() == Some(expected)),
                }
            };
            let current_has_frozen = slice_has_frozen_prefix(current_messages);
            let previous_has_frozen = slice_has_frozen_prefix(previous_messages);
            if frozen_count > 0 && !current_has_frozen {
                let mut incremental_deleted = false;
                if previous.is_some()
                    && previous_id == current_id
                    && !previous_has_frozen
                    && common > 0
                {
                    // O(log N) incremental edit within an active-only slice: resolve the
                    // first changed active row via `runtime_work_visible_messages` so
                    // unchanged earlier active rows (and their `runtime_work_portable_feed`
                    // FK rows) are preserved without `ON DELETE CASCADE` loss.
                    let target_pos = i64::try_from(frozen_count.saturating_add(common))
                        .map_err(io::Error::other)?;
                    let delete_ord: Option<i64> = db
                        .prepare_cached(
                            "SELECT ordinal FROM runtime_work_visible_messages
                             WHERE task_id = ?1 AND position = ?2",
                        )
                        .map_err(io::Error::other)?
                        .query_row(params![id, target_pos], |row| row.get(0))
                        .optional()
                        .map_err(io::Error::other)?;
                    if let Some(ord) = delete_ord {
                        db.execute(
                            "DELETE FROM runtime_work_messages WHERE task_id = ?1 AND ordinal >= ?2",
                            params![id, ord.max(frozen_floor_ord)],
                        )
                        .map_err(io::Error::other)?;
                        if common < current_messages.len() {
                            let max_remaining_ord: Option<i64> = db
                                .prepare_cached(
                                    "SELECT MAX(ordinal) FROM runtime_work_messages WHERE task_id = ?1",
                                )
                                .map_err(io::Error::other)?
                                .query_row([id], |row| row.get(0))
                                .map_err(io::Error::other)?;
                            let previous_ord = match max_remaining_ord {
                                Some(o) => Some(o.max(frozen_floor_ord.saturating_sub(1))),
                                None => frozen_floor_ord.checked_sub(1),
                            };
                            write_messages(db, id, previous_ord, &current_messages[common..])?;
                        }
                        incremental_deleted = true;
                    }
                }
                if !incremental_deleted {
                    db.execute(
                        "DELETE FROM runtime_work_messages WHERE task_id = ?1 AND ordinal >= ?2",
                        params![id, frozen_floor_ord],
                    )
                    .map_err(io::Error::other)?;
                    if !current_messages.is_empty() {
                        write_messages(db, id, frozen_floor_ord.checked_sub(1), current_messages)?;
                    }
                }
            } else {
                let delete_from_slice = if previous_has_frozen {
                    common.max(frozen_count)
                } else {
                    frozen_count
                };
                let delete_ord = if delete_from_slice == frozen_count {
                    // Direct PK range delete at `frozen_floor_ord`: zero OFFSET scan.
                    Some(frozen_floor_ord)
                } else if previous_has_frozen {
                    // O(log N) PK lookup on `runtime_work_visible_messages(task_id, position)`
                    // (falling back to direct ordinal seek for non-handed-off tasks without gaps):
                    // eliminates O(N) `LIMIT 1 OFFSET` scans across both handed-off and ordinary tasks.
                    let mut stmt = db
                        .prepare_cached(
                            "SELECT ordinal FROM runtime_work_visible_messages
                             WHERE task_id = ?1 AND position = ?2",
                        )
                        .map_err(io::Error::other)?;
                    let visible_ord: Option<i64> = stmt
                        .query_row(
                            params![
                                id,
                                i64::try_from(delete_from_slice).map_err(io::Error::other)?
                            ],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(io::Error::other)?;
                    visible_ord.or_else(|| {
                        (current.handoff_count == 0)
                            .then(|| i64::try_from(delete_from_slice).ok())
                            .flatten()
                    })
                } else {
                    Some(frozen_floor_ord)
                };
                if let Some(ord) = delete_ord {
                    db.execute(
                        "DELETE FROM runtime_work_messages WHERE task_id = ?1 AND ordinal >= ?2",
                        params![id, ord.max(frozen_floor_ord)],
                    )
                    .map_err(io::Error::other)?;
                }
                if delete_from_slice < current_messages.len() {
                    let mut stmt = db
                        .prepare_cached(
                            "SELECT MAX(ordinal) FROM runtime_work_messages WHERE task_id = ?1",
                        )
                        .map_err(io::Error::other)?;
                    let max_remaining_ord: Option<i64> = stmt
                        .query_row([id], |row| row.get(0))
                        .map_err(io::Error::other)?;
                    let previous_ord = match max_remaining_ord {
                        Some(ord) => Some(ord.max(frozen_floor_ord.saturating_sub(1))),
                        None => frozen_floor_ord.checked_sub(1),
                    };
                    write_messages(db, id, previous_ord, &current_messages[delete_from_slice..])?;
                }
            }
        }
    }
    let previous_presentations = previous
        .filter(|_| previous_id == current_id)
        .and_then(|task| task.runtime_handle["userMessagePresentations"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    let current_presentations = presentations
        .as_ref()
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let replaced_presentations =
        replace_presentations(db, id, previous_presentations, current_presentations)?;
    let can_record_delta = previous
        .is_some_and(|previous| previous_id == current_id && previous.runtime == current.runtime)
        && common == previous_messages.len()
        && common == current_messages.len()
        // A single prompt append or binding fits the turn log. A deletion
        // or multi-row replacement still requires a fresh snapshot.
        && current_presentations.len() >= previous_presentations.len()
        && replaced_presentations.len() <= 1;
    Ok((can_record_delta, replaced_presentations))
}

#[derive(PartialEq, Eq)]
struct LegacyFileIdentity {
    len: u64,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl LegacyFileIdentity {
    fn from_metadata(metadata: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                len: metadata.len(),
                dev: metadata.dev(),
                ino: metadata.ino(),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                len: metadata.len(),
            }
        }
    }
}

struct LegacyIndexSnapshot {
    entry: Option<(LegacyFileIdentity, [u8; 32])>,
}

impl LegacyIndexSnapshot {
    fn read(legacy: &Path) -> io::Result<(Self, Option<Vec<u8>>)> {
        match fs::symlink_metadata(legacy) {
            Ok(metadata) => {
                if !metadata.is_file() {
                    return Err(io::Error::other(
                        "Legacy runtime work index must be a regular file",
                    ));
                }
                let bytes = fs::read(legacy)?;
                let digest: [u8; 32] = Sha256::digest(&bytes).into();
                Ok((
                    Self {
                        entry: Some((LegacyFileIdentity::from_metadata(&metadata), digest)),
                    },
                    Some(bytes),
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                Ok((Self { entry: None }, None))
            }
            Err(error) => Err(error),
        }
    }

    fn fingerprint(legacy: &Path) -> io::Result<Self> {
        match fs::symlink_metadata(legacy) {
            Ok(metadata) => {
                if !metadata.is_file() {
                    return Err(io::Error::other(
                        "Legacy runtime work index must be a regular file",
                    ));
                }
                let mut file = fs::File::open(legacy)?;
                let mut hasher = Sha256::new();
                let mut buffer = [0_u8; 64 * 1024];
                loop {
                    let read = file.read(&mut buffer)?;
                    if read == 0 {
                        break;
                    }
                    hasher.update(&buffer[..read]);
                }
                let digest: [u8; 32] = hasher.finalize().into();
                Ok(Self {
                    entry: Some((LegacyFileIdentity::from_metadata(&metadata), digest)),
                })
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self { entry: None }),
            Err(error) => Err(error),
        }
    }

    fn verify_unchanged(&self, legacy: &Path) -> io::Result<()> {
        let current = Self::fingerprint(legacy)?;
        if current.entry != self.entry {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Runtime work legacy index changed during migration; stop active writers and retry",
            ));
        }
        Ok(())
    }
}

fn import_legacy(db: &Connection, legacy: &Path) -> io::Result<()> {
    let (_snapshot, bytes) = LegacyIndexSnapshot::read(legacy)?;
    import_legacy_bytes(db, bytes.as_deref())
}

fn import_legacy_bytes(db: &Connection, bytes: Option<&[u8]>) -> io::Result<()> {
    let mut index: PersistedRuntimeWorkIndex = match bytes {
        Some(bytes) => serde_json::from_slice(bytes)?,
        None => Default::default(),
    };
    if !matches!(index.version, 0 | INDEX_VERSION) {
        return Err(io::Error::other(format!(
            "Unsupported legacy runtime work index version: {}",
            index.version
        )));
    }
    let mut insert_task = db
        .prepare_cached(
            "INSERT INTO runtime_work_tasks(task_id, metadata, has_messages) VALUES (?1, ?2, ?3)",
        )
        .map_err(io::Error::other)?;
    for (id, mut task) in std::mem::take(&mut index.tasks) {
        super::issue_publications::seed_counts(&mut task.runtime_handle);
        let messages = match task
            .runtime_handle
            .as_object_mut()
            .and_then(|handle| handle.remove("messages"))
        {
            Some(Value::Array(messages)) => Some(messages),
            Some(other) => {
                if let Some(handle) = task.runtime_handle.as_object_mut() {
                    handle.insert("messages".into(), other);
                }
                None
            }
            None => None,
        };
        let presentations = task
            .runtime_handle
            .as_object_mut()
            .and_then(|handle| handle.remove("userMessagePresentations"));
        let receipts = task
            .runtime_handle
            .as_object_mut()
            .and_then(|handle| handle.remove(ROLE_RECEIPTS_FIELD));
        insert_task
            .execute(params![id, serde_json::to_vec(&task)?, messages.is_some()])
            .map_err(io::Error::other)?;
        import_role_receipts(db, &id, receipts)?;
        if let Some(replies) = index.manager_replies.remove(&id) {
            manager_replies::import(db, &id, replies)?;
        }
        if let Some(messages) = messages {
            write_messages(db, &id, None, &messages)?;
        }
        if let Some(Value::Array(presentations)) = presentations {
            write_presentations(db, &id, 0, &presentations)?;
        }
    }
    db.execute(
        "INSERT INTO runtime_work_import(version, collection_metadata) VALUES (?1, ?2)",
        params![INDEX_VERSION, serde_json::to_vec(&index)?],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

fn write_messages(
    db: &Connection,
    task_id: &str,
    previous_ordinal: Option<i64>,
    messages: &[Value],
) -> io::Result<()> {
    let mut ordinal = previous_ordinal.unwrap_or(-1);
    for message in messages {
        ordinal = ordinal
            .checked_add(1)
            .ok_or_else(|| io::Error::other("Runtime work transcript ordinal exhausted"))?;
        let turn_id = message["turnId"]
            .as_str()
            .or_else(|| message["subtaskId"].as_str());
        insert_message(db, task_id, ordinal, turn_id, message)?;
    }
    Ok(())
}

fn read_handoff_messages(
    db: &Connection,
    task_id: &str,
    include_frozen: bool,
) -> io::Result<Vec<Value>> {
    let start = if include_frozen {
        0
    } else {
        handoff_segments::frozen_end_and_count_in_tx(db, task_id)?.map_or(0, |(_, count)| count)
    };
    let mut query = db
        .prepare_cached(
            "SELECT m.payload FROM runtime_work_visible_messages v
         CROSS JOIN runtime_work_messages m
         WHERE v.task_id = ?1 AND v.position >= ?2
           AND m.task_id = v.task_id AND m.ordinal = v.ordinal
         ORDER BY v.position ASC",
        )
        .map_err(io::Error::other)?;
    let rows = query
        .query_map(params![task_id, start], |row| row.get::<_, Vec<u8>>(0))
        .map_err(io::Error::other)?;
    rows.map(|row| Ok(serde_json::from_slice(&row.map_err(io::Error::other)?)?))
        .collect()
}

fn read_messages(db: &Connection, task_id: &str) -> io::Result<Vec<Value>> {
    if handoff_segments::frozen_end_ordinal_in_tx(db, task_id)?.is_some() {
        return read_handoff_messages(db, task_id, false);
    }
    let mut query = db
        .prepare_cached(
            "SELECT payload FROM runtime_work_messages WHERE task_id = ?1 ORDER BY ordinal",
        )
        .map_err(io::Error::other)?;
    let rows = query
        .query_map([task_id], |row| row.get::<_, Vec<u8>>(0))
        .map_err(io::Error::other)?;
    rows.map(|row| Ok(serde_json::from_slice(&row.map_err(io::Error::other)?)?))
        .collect()
}

fn retire_revision_prompts(
    db: &Connection,
    id: &str,
    ordinals: impl rusqlite::ToSql,
    count: usize,
) -> io::Result<()> {
    macro_rules! retire {
        ($predicate:literal) => {
            concat!(
                "UPDATE runtime_work_presentations
                 SET payload=CAST(json_set(CAST(payload AS TEXT),'$.ensureVisible',json('false'),
                     '$.retiredByRevision',json('true')) AS BLOB)
                 WHERE task_id=?1 AND ordinal ",
                $predicate
            )
        };
    }
    let sql = if count == 1 {
        retire!("= ?2")
    } else {
        retire!("IN (SELECT value FROM json_each(?2))")
    };
    let changed = db
        .execute(sql, params![id, ordinals])
        .map_err(io::Error::other)?;
    if changed != count {
        return Err(io::Error::other("Missing revision presentation"));
    }
    Ok(())
}

// The initial Claude presentation may not have a native turn ID. Resolve
// its client binding from the original user row, even after it was retired.
fn revision_presentation(db: &Connection, task: &str, turn: &str) -> io::Result<Option<usize>> {
    let client:Option<String>=db.prepare_cached(
        "SELECT COALESCE(json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.clientUserMessageId'),
                         json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.client_user_message_id'))
         FROM runtime_work_messages m LEFT JOIN runtime_work_message_navigation n
           ON n.task_id=m.task_id AND n.ordinal=m.ordinal
         WHERE m.task_id=?1 AND m.turn_id=?2 ORDER BY m.ordinal LIMIT 1"
    ).and_then(|mut q|q.query_row(params![task,turn],|row|row.get(0))).map_err(io::Error::other)?;
    match client {
        Some(key) => presentation_ordinal(db, task, &key),
        None => Ok(None),
    }
}

fn presentation_ordinal(db: &Connection, id: &str, key: &str) -> io::Result<Option<usize>> {
    db.prepare_cached(
        "SELECT ordinal FROM runtime_work_presentations WHERE task_id = ?1 AND client_id = ?2
         ORDER BY ordinal LIMIT 1",
    )
    .and_then(|mut query| query.query_row(params![id, key], |row| row.get(0)))
    .optional()
    .map_err(io::Error::other)
}

fn upsert_presentation(db: &Connection, id: &str, presentation: &Value) -> io::Result<usize> {
    let key = presentation["clientUserMessageId"]
        .as_str()
        .ok_or_else(|| io::Error::other("Runtime work presentation requires an id"))?;
    let payload = serde_json::to_vec(presentation)?;
    if let Some(ordinal) = presentation_ordinal(db, id, key)? {
        db.execute(
            "UPDATE runtime_work_presentations SET payload = ?1 WHERE task_id = ?2 AND ordinal = ?3",
            params![payload, id, ordinal],
        ).map_err(io::Error::other)?;
        Ok(ordinal)
    } else {
        let previous: Option<i64> = db.query_row(
            "SELECT ordinal FROM runtime_work_presentations WHERE task_id = ?1 ORDER BY ordinal DESC LIMIT 1",
            [id], |row| row.get(0),
        ).optional().map_err(io::Error::other)?;
        let ordinal = previous
            .unwrap_or(-1)
            .checked_add(1)
            .ok_or_else(|| io::Error::other("Runtime work presentation ordinal exhausted"))?;
        db.execute(
            "INSERT INTO runtime_work_presentations(task_id, ordinal, client_id, payload)
             VALUES (?1, ?2, ?3, ?4)",
            params![id, ordinal, key, payload],
        )
        .map_err(io::Error::other)?;
        usize::try_from(ordinal).map_err(io::Error::other)
    }
}

fn replace_presentations(
    db: &Connection,
    id: &str,
    previous: &[Value],
    current: &[Value],
) -> io::Result<Vec<usize>> {
    if previous.len() > current.len() {
        db.execute(
            "DELETE FROM runtime_work_presentations WHERE task_id = ?1",
            [id],
        )
        .map_err(io::Error::other)?;
        write_presentations(db, id, 0, current)?;
        return Ok((0..previous.len()).collect());
    }
    // Binding a native turn changes one prompt. Preserve the other rows and
    // the exact ordinal, even for legacy entries without a unique client ID.
    let mut changed = Vec::new();
    for (ordinal, (old, new)) in previous.iter().zip(current).enumerate() {
        if old == new {
            continue;
        }
        let count = db
            .execute(
                "UPDATE runtime_work_presentations SET client_id = ?1, payload = ?2
             WHERE task_id = ?3 AND ordinal = ?4 AND client_id IS ?5",
                params![
                    new["clientUserMessageId"].as_str(),
                    serde_json::to_vec(new)?,
                    id,
                    ordinal,
                    old["clientUserMessageId"].as_str()
                ],
            )
            .map_err(io::Error::other)?;
        if count != 1 {
            return Err(io::Error::other(
                "Runtime work presentation binding changed",
            ));
        }
        changed.push(ordinal);
    }
    if current.len() > previous.len() {
        write_presentations(db, id, previous.len(), &current[previous.len()..])?;
        changed.extend(previous.len()..current.len());
    }
    Ok(changed)
}

fn write_presentations(
    db: &Connection,
    id: &str,
    start: usize,
    values: &[Value],
) -> io::Result<()> {
    let mut insert = db
        .prepare_cached(
            "INSERT INTO runtime_work_presentations(task_id, ordinal, client_id, payload)
         VALUES (?1, ?2, ?3, ?4)",
        )
        .map_err(io::Error::other)?;
    for (ordinal, presentation) in values.iter().enumerate() {
        insert
            .execute(params![
                id,
                start + ordinal,
                presentation["clientUserMessageId"].as_str(),
                serde_json::to_vec(presentation)?
            ])
            .map_err(io::Error::other)?;
    }
    Ok(())
}

fn read_presentations(db: &Connection, id: &str) -> io::Result<Vec<Value>> {
    let mut query = db
        .prepare_cached(
            "SELECT payload FROM runtime_work_presentations WHERE task_id = ?1 ORDER BY ordinal",
        )
        .map_err(io::Error::other)?;
    let rows = query
        .query_map([id], |row| row.get::<_, Vec<u8>>(0))
        .map_err(io::Error::other)?;
    rows.map(|row| serde_json::from_slice(&row.map_err(io::Error::other)?).map_err(Into::into))
        .collect()
}

#[cfg(test)]
mod tests;
