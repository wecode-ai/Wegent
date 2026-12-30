// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::ops::Range;

use super::*;

const TABLE: &str = "runtime_work_visible_messages";
// Message payloads use compact serde_json encoding. A leading brace identifies
// the objects included by the cached transcript without deserializing every row.
const SCHEMA: &str = "
    CREATE TABLE runtime_work_visible_messages (
        task_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position >= 0),
        ordinal INTEGER NOT NULL,
        PRIMARY KEY(task_id, position),
        UNIQUE(task_id, ordinal),
        FOREIGN KEY(task_id, ordinal) REFERENCES runtime_work_messages(task_id, ordinal)
            ON UPDATE CASCADE ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
    INSERT INTO runtime_work_visible_messages(task_id, position, ordinal)
    SELECT m.task_id, row_number() OVER (PARTITION BY m.task_id ORDER BY m.ordinal) - 1, m.ordinal
    FROM runtime_work_messages m
    WHERE substr(m.payload, 1, 1) = x'7b'
      AND NOT EXISTS (SELECT 1 FROM runtime_work_turn_revisions r
                      WHERE r.task_id = m.task_id AND r.source_turn_id = m.turn_id);
    CREATE TRIGGER runtime_work_visible_messages_append
    AFTER INSERT ON runtime_work_messages
    WHEN substr(NEW.payload, 1, 1) = x'7b'
      AND NOT EXISTS (SELECT 1 FROM runtime_work_turn_revisions
                      WHERE task_id = NEW.task_id AND source_turn_id = NEW.turn_id)
    BEGIN
        INSERT INTO runtime_work_visible_messages(task_id, position, ordinal)
        VALUES (NEW.task_id, COALESCE((SELECT position + 1 FROM runtime_work_visible_messages
                WHERE task_id = NEW.task_id ORDER BY position DESC LIMIT 1), 0), NEW.ordinal);
    END;
";

const PAGE_QUERY: &str = "
    SELECT m.payload
    FROM runtime_work_visible_messages v
    CROSS JOIN runtime_work_messages m
    WHERE v.task_id = ?1 AND v.position >= ?2 AND v.position < ?3
      AND m.task_id = v.task_id AND m.ordinal = v.ordinal
    ORDER BY v.position
";

pub(super) fn ensure(db: &Connection) -> io::Result<()> {
    if !table_exists(db, TABLE)? {
        db.execute_batch(SCHEMA).map_err(io::Error::other)?;
    }
    presentation_eligibility::ensure(db)
}

pub(super) fn migrate(db: &mut Connection) -> io::Result<()> {
    if !table_exists(db, TABLE)? || !table_exists(db, presentation_eligibility::TABLE)? {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        ensure(&tx)?;
        tx.commit().map_err(io::Error::other)?;
    }
    Ok(())
}

pub(super) fn retire_turn(db: &Connection, id: &str, turn: &str) -> io::Result<()> {
    let start = db
        .query_row(
            "SELECT v.position FROM runtime_work_messages m
             CROSS JOIN runtime_work_visible_messages v
             WHERE m.task_id = ?1 AND m.turn_id = ?2
             AND v.task_id = m.task_id AND v.ordinal = m.ordinal
             ORDER BY m.ordinal LIMIT 1",
            params![id, turn],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(io::Error::other)?
        .ok_or_else(|| {
            io::Error::other("Revision source is missing from the visible transcript")
        })?;
    // Keep intervening messages in physical order, including untagged rows.
    let mut query = db
        .prepare_cached(
            "SELECT v.ordinal FROM runtime_work_visible_messages v
             CROSS JOIN runtime_work_messages m
             WHERE v.task_id = ?1 AND v.position >= ?2
             AND m.task_id = v.task_id AND m.ordinal = v.ordinal
             AND m.turn_id IS NOT ?3 ORDER BY v.position",
        )
        .map_err(io::Error::other)?;
    let remaining = query
        .query_map(params![id, start, turn], |row| row.get::<_, i64>(0))
        .map_err(io::Error::other)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)?;
    db.execute(
        "DELETE FROM runtime_work_visible_messages WHERE task_id = ?1 AND position >= ?2",
        params![id, start],
    )
    .map_err(io::Error::other)?;
    let mut insert = db
        .prepare_cached(
            "INSERT INTO runtime_work_visible_messages(task_id, position, ordinal) VALUES (?1, ?2, ?3)",
        )
        .map_err(io::Error::other)?;
    for (position, ordinal) in (start..).zip(remaining) {
        insert
            .execute(params![id, position, ordinal])
            .map_err(io::Error::other)?;
    }
    Ok(())
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn visible_transcript_page(
        &self,
        id: &str,
        revision_candidates: Option<&[String]>,
        select_range: impl FnOnce(usize) -> Range<usize>,
    ) -> io::Result<Option<VisibleTranscriptPage>> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let Some((task, _)) = read_task_metadata(&tx, id)? else {
            return Ok(None);
        };
        let total = tx
            .query_row(
                "SELECT position + 1 FROM runtime_work_visible_messages
                 WHERE task_id = ?1 ORDER BY position DESC LIMIT 1",
                [id],
                |row| row.get::<_, usize>(0),
            )
            .optional()
            .map_err(io::Error::other)?
            .unwrap_or_default();
        let range = select_range(total);
        if range.start > range.end || range.end > total {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid visible transcript range",
            ));
        }
        let messages = {
            let mut query = tx.prepare_cached(PAGE_QUERY).map_err(io::Error::other)?;
            let rows = query
                .query_map(params![id, range.start, range.end], |row| {
                    row.get::<_, Vec<u8>>(0)
                })
                .map_err(io::Error::other)?;
            rows.map(|row| {
                let payload = row.map_err(io::Error::other)?;
                serde_json::from_slice(&payload).map_err(io::Error::other)
            })
            .collect::<io::Result<Vec<_>>>()?
        };
        let projections = page_presentations(&tx, id, &messages)?;
        let revision_sources = match task.runtime_handle["lastShellRevisionTurnId"].as_str() {
            Some(through) => shell_revision_sources(&tx, id, through, revision_candidates)?,
            None => Vec::new(),
        };
        tx.commit().map_err(io::Error::other)?;
        Ok(Some(VisibleTranscriptPage {
            task: task.into_runtime(),
            total,
            range,
            messages,
            projections,
            revision_sources,
        }))
    }
}

fn page_presentations(
    db: &Connection,
    id: &str,
    messages: &[Value],
) -> io::Result<Option<Vec<Value>>> {
    // A synthetic user message changes visible offsets. Such histories still
    // use the cached projection until the message itself has a stored position.
    if presentation_eligibility::has_exceptions(db, id)? {
        return Ok(None);
    }
    let mut loaded = HashSet::new();
    let mut ids = Vec::new();
    for message in messages {
        let Some(client_id) = message["clientUserMessageId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .or_else(|| {
                message["client_user_message_id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
            })
        else {
            continue;
        };
        if loaded.insert(client_id) {
            ids.push(client_id);
        }
    }
    if ids.is_empty() {
        return Ok(Some(Vec::new()));
    }
    // Ordinary pages retain all matching rows in first-client, then ordinal order.
    let mut lookup = db
        .prepare_cached(
            "SELECT p.payload FROM json_each(?2) ids
         CROSS JOIN runtime_work_presentations p INDEXED BY runtime_work_presentation_id
         WHERE p.task_id = ?1 AND p.client_id = ids.value
         ORDER BY ids.key, p.ordinal",
        )
        .map_err(io::Error::other)?;
    let rows = lookup
        .query_map(params![id, serde_json::to_string(&ids)?], |row| {
            row.get::<_, Vec<u8>>(0)
        })
        .map_err(io::Error::other)?;
    let presentations = rows
        .map(|row| {
            serde_json::from_slice(&row.map_err(io::Error::other)?).map_err(io::Error::other)
        })
        .collect::<io::Result<Vec<_>>>()?;
    Ok(Some(presentations))
}
