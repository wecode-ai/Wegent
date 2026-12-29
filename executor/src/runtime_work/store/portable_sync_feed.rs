// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io;
use uuid::Uuid;

pub(super) const LINEAGES: &str = "runtime_work_portable_lineage";

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_portable_lineage (
        task_id TEXT PRIMARY KEY REFERENCES runtime_work_sync_enrollments(task_id)
            ON DELETE CASCADE ON UPDATE CASCADE,
        native_session_id TEXT,
        tainted INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_work_portable_lineage_segments (
        task_id TEXT NOT NULL REFERENCES runtime_work_portable_lineage(task_id)
            ON DELETE CASCADE ON UPDATE CASCADE,
        segment_id TEXT NOT NULL,
        account_scope TEXT NOT NULL,
        runtime TEXT NOT NULL,
        provider_instance_id TEXT,
        first_turn_id TEXT NOT NULL,
        binding_state TEXT NOT NULL CHECK(binding_state IN ('pending_first_turn', 'bound')),
        native_session_id TEXT,
        PRIMARY KEY(task_id, segment_id)
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS runtime_work_portable_lineage_segments_session
        ON runtime_work_portable_lineage_segments(task_id, native_session_id)
        WHERE native_session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS runtime_work_portable_continuation (
        task_id TEXT NOT NULL REFERENCES runtime_work_sync_enrollments(task_id)
            ON DELETE CASCADE ON UPDATE CASCADE,
        turn_id TEXT NOT NULL,
        account_scope TEXT NOT NULL,
        generation TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(task_id, turn_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS runtime_work_portable_feed_epoch (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        epoch TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_work_portable_feed (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK(sequence <= 9007199254740991),
        account_scope TEXT NOT NULL,
        receipt_id TEXT NOT NULL,
        anchor TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES runtime_work_sync_turn_provenance(task_id)
            ON DELETE CASCADE ON UPDATE CASCADE,
        turn_id TEXT NOT NULL,
        user_message_ordinal INTEGER NOT NULL,
        native_session_id TEXT,
        native_turn_id TEXT,
        UNIQUE (account_scope, receipt_id),
        UNIQUE (task_id, turn_id),
        FOREIGN KEY (task_id, turn_id) REFERENCES runtime_work_portable_turns(task_id, turn_id)
            ON DELETE CASCADE ON UPDATE CASCADE,
        FOREIGN KEY (task_id, user_message_ordinal) REFERENCES runtime_work_messages(task_id, ordinal)
            ON DELETE CASCADE ON UPDATE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS runtime_work_portable_feed_scope_sequence
        ON runtime_work_portable_feed(account_scope, sequence);
";

const SOURCE: &str = "
    SELECT enrollment.account_scope, first.ordinal
    FROM runtime_work_sync_initial_turns AS initial
    JOIN runtime_work_sync_enrollments AS enrollment USING (task_id)
    JOIN runtime_work_sync_turn_provenance AS provenance USING (task_id)
    JOIN runtime_work_portable_turns AS terminal
        ON terminal.task_id = initial.task_id AND terminal.turn_id = initial.turn_id
    JOIN runtime_work_messages AS first ON first.task_id = initial.task_id AND first.ordinal = (
        SELECT message.ordinal FROM runtime_work_messages AS message
        WHERE message.task_id = initial.task_id AND message.turn_id = initial.turn_id
        ORDER BY message.ordinal LIMIT 1
    )
    WHERE initial.task_id = ?1 AND initial.turn_id = ?2
      AND terminal.status = 'completed' AND first.ordinal < terminal.message_ordinal
      AND json_extract(CAST(first.payload AS TEXT), '$.role') = 'user'
      AND json_type(CAST(first.payload AS TEXT), '$.content') = 'text'
";

const READ: &str = "
    SELECT json_extract(CAST(first.payload AS TEXT), '$.content'), terminal.assistant_text,
           terminal.status
    FROM runtime_work_portable_feed AS feed
    JOIN runtime_work_messages AS first
        ON first.task_id = feed.task_id AND first.ordinal = feed.user_message_ordinal
    JOIN runtime_work_portable_turns AS terminal
        ON terminal.task_id = feed.task_id AND terminal.turn_id = feed.turn_id
    WHERE feed.account_scope = ?1 AND feed.receipt_id = ?2
";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work) struct Cursor {
    epoch: String,
    sequence: i64,
    anchor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work) struct Locator {
    receipt_id: String,
    task_id: String,
    turn_id: String,
    turn_sequence: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work) struct Page {
    items: Vec<Locator>,
    next_cursor: Cursor,
    reset_required: bool,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work) struct Turn {
    user_text: String,
    assistant_text: String,
    status: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LineageBindOutcome {
    Bound,
    AlreadyBoundIdempotent,
    RejectedTainted,
}

/// Links a verified portable completion to its native turn identity.
pub(super) struct NativeTurn<'a> {
    pub session: &'a str,
    pub turn: &'a str,
}

pub(super) fn ensure(connection: &Connection) -> io::Result<()> {
    connection.execute_batch(SCHEMA).map_err(io::Error::other)?;
    let has_sequence: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('runtime_work_portable_feed') WHERE name = 'turn_sequence')",
        [], |row| row.get(0),
    ).map_err(io::Error::other)?;
    if !has_sequence {
        connection.execute_batch(
            "ALTER TABLE runtime_work_portable_feed ADD COLUMN turn_sequence INTEGER NOT NULL DEFAULT 1;
             CREATE UNIQUE INDEX runtime_work_portable_feed_turn_sequence
                ON runtime_work_portable_feed(task_id, turn_sequence);",
        ).map_err(io::Error::other)?;
    }
    let has_native_turn: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('runtime_work_portable_feed') WHERE name = 'native_turn_id')",
            [],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    if !has_native_turn {
        connection
            .execute_batch(
                "SAVEPOINT portable_native_identity;
                 ALTER TABLE runtime_work_portable_feed ADD COLUMN native_session_id TEXT;
                 ALTER TABLE runtime_work_portable_feed ADD COLUMN native_turn_id TEXT;
                 RELEASE portable_native_identity;",
            )
            .map_err(io::Error::other)?;
    }
    connection
        .execute(
            "INSERT OR IGNORE INTO runtime_work_portable_feed_epoch(id, epoch) VALUES (1, ?1)",
            [Uuid::new_v4().to_string()],
        )
        .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn record(
    tx: &Transaction<'_>,
    task_id: &str,
    turn_id: &str,
    native_turn: Option<NativeTurn<'_>>,
) -> io::Result<()> {
    let source: Option<(String, i64)> = tx
        .query_row(SOURCE, params![task_id, turn_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()
        .map_err(io::Error::other)?;
    let source = match source {
        Some(source) => Some(source),
        None => tx.query_row(
            "SELECT admission.account_scope, first.ordinal
             FROM runtime_work_portable_continuation AS admission
             JOIN runtime_work_portable_lineage AS lineage USING (task_id)
             JOIN runtime_work_portable_turns AS terminal USING (task_id, turn_id)
             JOIN runtime_work_messages AS first ON first.task_id = admission.task_id AND first.ordinal = (
                 SELECT message.ordinal FROM runtime_work_messages AS message
                 WHERE message.task_id = admission.task_id AND message.turn_id = admission.turn_id
                 ORDER BY message.ordinal LIMIT 1
             )
             WHERE admission.task_id = ?1 AND admission.turn_id = ?2
               AND admission.delivered = 1 AND lineage.tainted = 0
               AND terminal.status = 'completed' AND first.ordinal < terminal.message_ordinal
               AND json_extract(CAST(first.payload AS TEXT), '$.role') = 'user'
               AND json_type(CAST(first.payload AS TEXT), '$.content') = 'text'",
            params![task_id, turn_id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(io::Error::other)?,
    };
    if let Some((account_scope, ordinal)) = source {
        let identity =
            serde_json::to_vec(&["wework-portable-turn-v1", &account_scope, task_id, turn_id])?;
        let receipt_id = format!("{:x}", Sha256::digest(identity));
        let (native_session, native_id) = if let Some(native) = native_turn {
            let session_matches: bool = tx
                .query_row(
                    "SELECT EXISTS (
                        SELECT 1 FROM runtime_work_portable_lineage
                        WHERE task_id = ?1 AND tainted = 0 AND native_session_id = ?2
                        UNION ALL
                        SELECT 1 FROM runtime_work_portable_lineage_segments seg
                        JOIN runtime_work_portable_lineage lineage USING (task_id)
                        WHERE seg.task_id = ?1 AND lineage.tainted = 0
                          AND seg.binding_state = 'bound' AND seg.native_session_id = ?2
                    )",
                    params![task_id, native.session],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            if session_matches {
                (Some(native.session), Some(native.turn))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };
        tx.execute(
            "INSERT INTO runtime_work_portable_feed
                (account_scope, receipt_id, anchor, task_id, turn_id, user_message_ordinal, turn_sequence,
                 native_session_id, native_turn_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, COALESCE((
                 SELECT turn_sequence FROM runtime_work_portable_feed WHERE task_id = ?4
                 ORDER BY turn_sequence DESC LIMIT 1
             ), 0) + 1, ?7, ?8)
             ON CONFLICT(task_id, turn_id) DO NOTHING",
            params![
                account_scope,
                receipt_id,
                Uuid::new_v4().to_string(),
                task_id,
                turn_id,
                ordinal,
                native_session,
                native_id
            ],
        )
        .map_err(io::Error::other)?;
    }
    tx.execute(
        "DELETE FROM runtime_work_portable_continuation WHERE task_id = ?1 AND turn_id = ?2",
        params![task_id, turn_id],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn retire_lineage(tx: &Transaction<'_>, task_id: &str) -> io::Result<()> {
    tx.execute(
        "UPDATE runtime_work_portable_lineage SET tainted = 1 WHERE task_id = ?1",
        [task_id],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn enroll_continuation(
    db: &Connection,
    task_id: &str,
    turn_id: &str,
    scope: &str,
    generation: &str,
) -> io::Result<()> {
    db.execute(
        "INSERT INTO runtime_work_portable_continuation (task_id, turn_id, account_scope, generation)
         SELECT task_id, ?2, account_scope, ?4 FROM runtime_work_sync_enrollments
         WHERE task_id = ?1 AND account_scope = ?3",
        params![task_id, turn_id, scope, generation],
    ).map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn bind_initial_session(
    db: &Connection,
    task: &str,
    turn: &str,
    session: &str,
) -> io::Result<()> {
    db.execute(
        "INSERT INTO runtime_work_portable_lineage (task_id, native_session_id)
         SELECT task_id, ?3 FROM runtime_work_sync_initial_turns WHERE task_id = ?1 AND turn_id = ?2
         ON CONFLICT(task_id) DO NOTHING",
        params![task, turn, session],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn has_continuation(db: &Connection, task: &str, turn: &str) -> io::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM runtime_work_portable_continuation WHERE task_id = ?1 AND turn_id = ?2)",
        params![task, turn], |row| row.get(0),
    ).map_err(io::Error::other)
}

pub(super) fn register_handoff_lineage_segment(
    tx: &Transaction<'_>,
    task_id: &str,
    segment_id: &str,
    account_scope: &str,
    runtime: &str,
    provider_instance_id: Option<&str>,
    first_turn_id: &str,
) -> io::Result<bool> {
    let inserted = tx
        .execute(
            "INSERT INTO runtime_work_portable_lineage_segments (
                task_id, segment_id, account_scope, runtime, provider_instance_id,
                first_turn_id, binding_state, native_session_id
             )
             SELECT lineage.task_id, ?2, enrollment.account_scope, ?4, ?5, ?6, 'pending_first_turn', NULL
             FROM runtime_work_portable_lineage AS lineage
             JOIN runtime_work_sync_enrollments AS enrollment USING (task_id)
             WHERE lineage.task_id = ?1
               AND lineage.tainted = 0
               AND enrollment.account_scope = ?3
             ON CONFLICT(task_id, segment_id) DO NOTHING",
            params![
                task_id,
                segment_id,
                account_scope,
                runtime,
                provider_instance_id,
                first_turn_id
            ],
        )
        .map_err(io::Error::other)?;
    Ok(inserted == 1)
}

#[cfg(test)]
fn bind_handoff_lineage_session(
    db: &mut Connection,
    task_id: &str,
    segment_id: &str,
    account_scope: &str,
    first_turn_id: &str,
    native_session_id: &str,
) -> io::Result<LineageBindOutcome> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(io::Error::other)?;
    let result = bind_handoff_in_tx(
        &tx,
        task_id,
        segment_id,
        account_scope,
        first_turn_id,
        native_session_id,
    )?;
    tx.commit().map_err(io::Error::other)?;
    Ok(result)
}

pub(super) fn bind_handoff_in_tx(
    tx: &Transaction<'_>,
    task_id: &str,
    segment_id: &str,
    account_scope: &str,
    first_turn_id: &str,
    native_session_id: &str,
) -> io::Result<LineageBindOutcome> {
    let already_bound: bool = tx
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM runtime_work_portable_lineage_segments seg
                JOIN runtime_work_portable_lineage lineage USING (task_id)
                WHERE seg.task_id = ?1
                  AND seg.segment_id = ?2
                  AND seg.account_scope = ?3
                  AND seg.first_turn_id = ?4
                  AND seg.binding_state = 'bound'
                  AND seg.native_session_id = ?5
                  AND lineage.tainted = 0
            )",
            params![
                task_id,
                segment_id,
                account_scope,
                first_turn_id,
                native_session_id
            ],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    if already_bound {
        return Ok(LineageBindOutcome::AlreadyBoundIdempotent);
    }
    let update_result = tx.execute(
        "UPDATE runtime_work_portable_lineage_segments
         SET native_session_id = ?5, binding_state = 'bound'
         WHERE task_id = ?1
           AND segment_id = ?2
           AND account_scope = ?3
           AND first_turn_id = ?4
           AND binding_state = 'pending_first_turn'
           AND native_session_id IS NULL
           AND EXISTS (
               SELECT 1 FROM runtime_work_portable_lineage
               WHERE task_id = ?1 AND tainted = 0
                 AND (native_session_id IS NULL OR native_session_id != ?5)
           )",
        params![
            task_id,
            segment_id,
            account_scope,
            first_turn_id,
            native_session_id
        ],
    );
    match update_result {
        Ok(1) => Ok(LineageBindOutcome::Bound),
        Ok(_)
        | Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error {
                extended_code: rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE,
                ..
            },
            _,
        )) => {
            retire_lineage(tx, task_id)?;
            Ok(LineageBindOutcome::RejectedTainted)
        }
        Err(error) => Err(io::Error::other(error)),
    }
}

pub(super) fn is_authorized_handoff_first_turn(
    db: &Connection,
    task_id: &str,
    segment_id: &str,
    turn_id: &str,
) -> io::Result<bool> {
    let mut stmt = db
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM runtime_work_portable_lineage_segments seg
                JOIN runtime_work_portable_lineage lineage USING (task_id)
                WHERE seg.task_id = ?1
                  AND seg.segment_id = ?2
                  AND seg.first_turn_id = ?3
                  AND lineage.tainted = 0
            )",
        )
        .map_err(io::Error::other)?;
    stmt.query_row(params![task_id, segment_id, turn_id], |row| row.get(0))
        .map_err(io::Error::other)
}

pub(super) fn deliver_continuation(
    db: &Connection,
    task_id: &str,
    turn_id: &str,
    session: Option<&str>,
    scope: Option<(&str, &str)>,
) -> io::Result<bool> {
    let initial_turn: Option<String> = db
        .query_row(
            "SELECT turn_id FROM runtime_work_sync_initial_turns WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    if initial_turn
        .as_deref()
        .is_none_or(|initial| initial == turn_id)
    {
        return Ok(false);
    }
    let tx = db.unchecked_transaction().map_err(io::Error::other)?;
    // Existing first-turn handling owns the only native input before continuation.
    tx.execute(
        "INSERT INTO runtime_work_portable_lineage (task_id, tainted)
         SELECT existing.task_id, 1 FROM runtime_work_sync_initial_turns AS existing
         WHERE existing.task_id = ?1 AND existing.turn_id != ?2
         ON CONFLICT(task_id) DO NOTHING",
        params![task_id, turn_id],
    )
    .map_err(io::Error::other)?;
    let (scope, generation) = scope.unzip();
    let has_handoff_segments: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_work_portable_lineage_segments WHERE task_id = ?1)",
            [task_id],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    let verified = if has_handoff_segments {
        // When handoff segments exist, continuation MUST match the currently active
        // segment only (never reusing an older frozen segment's native session).
        let active_segment_id: Option<String> = tx
            .query_row(
                "SELECT segment_id FROM runtime_work_handoff_segments
                 WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1",
                [task_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)?;
        match active_segment_id {
            None => 0,
            Some(active_segment_id) => tx
                .execute(
                    "UPDATE runtime_work_portable_continuation SET delivered = 1
                     WHERE task_id = ?1 AND turn_id = ?2 AND account_scope = ?4 AND generation = ?5
                       AND EXISTS (
                           SELECT 1 FROM runtime_work_portable_lineage AS lineage
                           JOIN runtime_work_portable_lineage_segments AS seg
                             ON seg.task_id = lineage.task_id AND seg.segment_id = ?6
                           WHERE lineage.task_id = ?1
                             AND lineage.tainted = 0
                             AND seg.account_scope = ?4
                             AND (
                                 (seg.first_turn_id = ?2 AND (
                                     (seg.binding_state = 'pending_first_turn' AND ?3 IS NULL)
                                     OR (seg.binding_state = 'bound' AND seg.native_session_id = ?3)
                                 ))
                                 OR (seg.first_turn_id != ?2
                                     AND seg.binding_state = 'bound'
                                     AND seg.native_session_id = ?3)
                             )
                       )
                       AND EXISTS (SELECT 1 FROM runtime_work_portable_feed
                         WHERE task_id = ?1 AND turn_sequence = 1)",
                    params![
                        task_id,
                        turn_id,
                        session,
                        scope,
                        generation,
                        active_segment_id
                    ],
                )
                .map_err(io::Error::other)?,
        }
    } else {
        tx.execute(
            "UPDATE runtime_work_portable_continuation SET delivered = 1
         WHERE task_id = ?1 AND turn_id = ?2 AND account_scope = ?4 AND generation = ?5
           AND EXISTS (SELECT 1 FROM runtime_work_portable_lineage
             WHERE task_id = ?1 AND tainted = 0 AND native_session_id = ?3)
           AND EXISTS (SELECT 1 FROM runtime_work_portable_feed
             WHERE task_id = ?1 AND turn_sequence = 1)",
            params![task_id, turn_id, session, scope, generation],
        )
        .map_err(io::Error::other)?
    };
    if verified == 0 {
        tx.execute(
            "UPDATE runtime_work_portable_lineage SET tainted = 1
             WHERE task_id = ?1 AND EXISTS (SELECT 1 FROM runtime_work_sync_initial_turns
                WHERE task_id = ?1 AND turn_id != ?2)",
            params![task_id, turn_id],
        )
        .map_err(io::Error::other)?;
    }
    tx.commit().map_err(io::Error::other)?;
    Ok(verified != 0)
}

pub(super) fn taint_mismatched_continuation_approval(
    db: &Connection,
    task_id: &str,
    turn_id: &str,
    scope: Option<&str>,
) -> io::Result<()> {
    db.execute(
        "UPDATE runtime_work_portable_lineage SET tainted = 1 WHERE task_id = ?1
         AND NOT EXISTS (SELECT 1 FROM runtime_work_portable_continuation
             WHERE task_id = ?1 AND turn_id = ?2 AND delivered = 1 AND account_scope = ?3)",
        params![task_id, turn_id, scope],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn read(
    connection: &Connection,
    account_scope: &str,
    receipt_id: &str,
) -> io::Result<Option<Turn>> {
    connection
        .query_row(READ, params![account_scope, receipt_id], |row| {
            Ok(Turn {
                user_text: row.get(0)?,
                assistant_text: row.get(1)?,
                status: row.get(2)?,
            })
        })
        .optional()
        .map_err(io::Error::other)
}

pub(super) fn contains(connection: &Connection, scope: &str, receipt: &str) -> io::Result<bool> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_work_portable_feed
             WHERE account_scope = ?1 AND receipt_id = ?2)",
            params![scope, receipt],
            |row| row.get(0),
        )
        .map_err(io::Error::other)
}

pub(super) fn page(
    connection: &Connection,
    account_scope: &str,
    cursor: Option<&Cursor>,
    limit: usize,
) -> io::Result<Page> {
    read_page(connection, account_scope, cursor, limit.clamp(1, 50)).map_err(io::Error::other)
}

fn read_page(
    connection: &Connection,
    account_scope: &str,
    cursor: Option<&Cursor>,
    limit: usize,
) -> rusqlite::Result<Page> {
    let tx = connection.unchecked_transaction()?;
    let epoch = tx.query_row(
        "SELECT epoch FROM runtime_work_portable_feed_epoch WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    let start = Cursor {
        epoch,
        sequence: 0,
        anchor: None,
    };
    let cursor = cursor.unwrap_or(&start);
    if !valid_cursor(&tx, account_scope, cursor, &start)? {
        return Ok(Page {
            items: Vec::new(),
            next_cursor: start,
            reset_required: true,
        });
    }
    let mut stmt = tx.prepare_cached(
        "SELECT sequence, anchor, receipt_id, task_id, turn_id, turn_sequence FROM runtime_work_portable_feed
         WHERE account_scope = ?1 AND sequence > ?2 ORDER BY sequence LIMIT ?3",
    )?;
    let mut rows = stmt.query(params![account_scope, cursor.sequence, limit])?;
    let mut page = Page {
        items: Vec::new(),
        next_cursor: cursor.clone(),
        reset_required: false,
    };
    while let Some(row) = rows.next()? {
        page.next_cursor.sequence = row.get(0)?;
        page.next_cursor.anchor = Some(row.get(1)?);
        page.items.push(Locator {
            receipt_id: row.get(2)?,
            task_id: row.get(3)?,
            turn_id: row.get(4)?,
            turn_sequence: row.get(5)?,
        });
    }
    Ok(page)
}

fn valid_cursor(
    tx: &Transaction<'_>,
    account_scope: &str,
    cursor: &Cursor,
    start: &Cursor,
) -> rusqlite::Result<bool> {
    if cursor.epoch != start.epoch || cursor.sequence < 0 {
        return Ok(false);
    }
    let Some(anchor) = &cursor.anchor else {
        return Ok(cursor.sequence == 0);
    };
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM runtime_work_portable_feed
         WHERE sequence = ?1 AND account_scope = ?2 AND anchor = ?3)",
        params![cursor.sequence, account_scope, anchor],
        |row| row.get(0),
    )
}

#[cfg(test)]
#[path = "portable_sync_feed_tests.rs"]
mod tests;
