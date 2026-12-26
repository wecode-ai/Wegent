// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::io::{Read, Seek, Write};

const HISTORY_BATCH_BYTES: usize = 2 * 1024 * 1024;

type FrozenMessageBlob = (i64, i64, Vec<u8>);
type PreviewRow = (i64, Option<Vec<u8>>);

#[derive(Deserialize)]
struct MessageIdOnly {
    #[serde(default)]
    id: Option<String>,
}

// Only small bindings and offsets survive projection. Large serializations spill
// to an anonymous file and are automatically discarded on cancellation or CAS failure.
struct PreparedMaterializedMessage {
    id: Option<String>,
    turn_id: Option<String>,
    size: usize,
    preview: Vec<u8>,
}

pub(in crate::runtime_work) struct PreparedHistory {
    rows: Vec<PreparedMaterializedMessage>,
    data: tempfile::SpooledTempFile,
}

impl Default for PreparedHistory {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            data: tempfile::spooled_tempfile(HISTORY_BATCH_BYTES),
        }
    }
}

impl PreparedHistory {
    pub(in crate::runtime_work) fn bulk(&self) -> bool {
        self.rows.len() > 64 || self.data.is_rolled()
    }

    pub(in crate::runtime_work) fn push_with_formatter(
        &mut self,
        msg: &Value,
        formatter: impl serde_json::ser::Formatter,
    ) -> io::Result<()> {
        let id = msg.get("id").and_then(Value::as_str).map(str::to_owned);
        let turn_id = msg
            .get("turnId")
            .or_else(|| msg.get("turn_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let start = self.data.stream_position()?;
        let mut writer = std::io::BufWriter::new(&mut self.data);
        serde::Serialize::serialize(
            msg,
            &mut serde_json::Serializer::with_formatter(&mut writer, formatter),
        )?;
        writer.flush()?;
        drop(writer);
        let size =
            usize::try_from(self.data.stream_position()? - start).map_err(io::Error::other)?;
        self.rows.push(PreparedMaterializedMessage {
            id,
            turn_id,
            size,
            preview: navigation_blob(msg)?,
        });
        Ok(())
    }
}

#[cfg(test)]
pub(in crate::runtime_work::store) fn prepare_materialized_messages(
    messages: Vec<Value>,
) -> io::Result<PreparedHistory> {
    let mut history = PreparedHistory::default();
    for message in messages {
        history.push_with_formatter(&message, serde_json::ser::CompactFormatter)?;
    }
    Ok(history)
}

/// O(log N) PK lookup returning the exact visible frozen message count from
/// `runtime_work_visible_messages(task_id, position)` (contiguous `0..count-1`).
/// Zero manual count bookkeeping, zero triggers, zero `COUNT(*)` scans, and
/// automatically excludes hidden portable shadow rows and retired turn revisions.
pub(super) fn task_message_count_in_tx(connection: &Connection, task_id: &str) -> io::Result<i64> {
    let max_pos: Option<i64> = connection
        .prepare_cached(
            "SELECT position FROM runtime_work_visible_messages
             WHERE task_id = ?1
             ORDER BY position DESC LIMIT 1",
        )
        .map_err(io::Error::other)?
        .query_row([task_id], |row| row.get(0))
        .optional()
        .map_err(io::Error::other)?;
    Ok(max_pos.map_or(0, |pos| pos.saturating_add(1)))
}

pub(in crate::runtime_work::store::sqlite) fn first_frozen_message_payload_in_tx(
    connection: &Connection,
    task_id: &str,
    frozen_end: i64,
) -> io::Result<Option<Vec<u8>>> {
    connection
        .prepare_cached(
            "SELECT CASE WHEN n.preview IS NOT NULL AND json_type(CAST(n.preview AS TEXT),'$.id')='text'
                          THEN n.preview ELSE m.payload END
             FROM runtime_work_visible_messages v
             CROSS JOIN runtime_work_messages m
             LEFT JOIN runtime_work_message_navigation n ON n.task_id=v.task_id AND n.ordinal=v.ordinal
             WHERE v.task_id = ?1 AND v.ordinal <= ?2
               AND m.task_id = v.task_id AND m.ordinal = v.ordinal
             ORDER BY v.ordinal ASC LIMIT 1",
        )
        .map_err(io::Error::other)?
        .query_row(params![task_id, frozen_end], |row| row.get(0))
        .optional()
        .map_err(io::Error::other)
}

/// O(log N) unique-index seek returning the `id` field of the first VISIBLE frozen
/// message row, used by `write_replaced_task` to distinguish frozen-prefixed vs.
/// active-only slices even when hidden portable shadow rows or retired turns exist.
pub(in crate::runtime_work::store::sqlite) fn first_frozen_message_id_in_tx(
    connection: &Connection,
    task_id: &str,
    frozen_end: i64,
) -> io::Result<Option<String>> {
    let bytes = first_frozen_message_payload_in_tx(connection, task_id, frozen_end)?;
    bytes
        .map(|raw| Ok(serde_json::from_slice::<MessageIdOnly>(&raw)?.id))
        .transpose()
        .map(Option::flatten)
}

// The canonical table is WITHOUT ROWID and older builds read its payload
// directly. Stage only oversized rows in a private rowid BLOB so Rust never
// allocates the whole message. SQLite still owns the final record assembly.
fn insert_large_message(
    tx: &rusqlite::Transaction<'_>,
    task: &str,
    ordinal: i64,
    msg: &PreparedMaterializedMessage,
    source: &mut impl Read,
) -> io::Result<()> {
    tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS handoff_spool(payload BLOB NOT NULL)")
        .map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO temp.handoff_spool(rowid,payload) VALUES(1,zeroblob(?1))",
        [msg.size],
    )
    .map_err(io::Error::other)?;
    let mut blob = tx
        .blob_open(
            rusqlite::DatabaseName::Temp,
            "handoff_spool",
            "payload",
            1,
            false,
        )
        .map_err(io::Error::other)?;
    let size = msg.size as u64;
    if io::copy(&mut source.take(size), &mut blob)? != size {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Incomplete handoff message",
        ));
    }
    blob.close().map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO runtime_work_messages(task_id,ordinal,turn_id,payload)
         SELECT ?1,?2,?3,payload FROM temp.handoff_spool WHERE rowid=1",
        params![task, ordinal, msg.turn_id],
    )
    .map_err(io::Error::other)?;
    tx.execute("DELETE FROM temp.handoff_spool WHERE rowid=1", [])
        .map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO runtime_work_message_navigation(task_id,ordinal,preview) VALUES(?1,?2,?3)",
        params![task, ordinal, msg.preview],
    )
    .map_err(io::Error::other)?;
    Ok(())
}

pub(super) fn materialize_messages_in_tx(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
    outgoing_runtime: &str,
    prev_frozen_end: Option<i64>,
    history: &mut PreparedHistory,
) -> io::Result<Option<i64>> {
    let messages = &history.rows;
    let mut max_ordinal: Option<i64> = tx
        .prepare_cached("SELECT MAX(ordinal) FROM runtime_work_messages WHERE task_id = ?1")
        .map_err(io::Error::other)?
        .query_row([task_id], |row| row.get(0))
        .map_err(io::Error::other)?;
    if messages.is_empty() {
        return Ok(max_ordinal);
    }
    // For cloud-sync-enrolled Codex segments, portable shadow rows (`user-...` /
    // `assistant-...`) were written into `runtime_work_messages` and mirrored into
    // `runtime_work_visible_messages` during the outgoing Codex segment (`ordinal >
    // prev_frozen_end`). Hide those tail shadow rows from `runtime_work_visible_messages`
    // before inserting canonical Codex items so turns never render twice while keeping
    // `runtime_work_messages` rows intact for `runtime_work_portable_feed` foreign keys.
    if outgoing_runtime == "codex" && max_ordinal.is_some() {
        match prev_frozen_end {
            Some(prev_end) => {
                tx.execute(
                    "DELETE FROM runtime_work_visible_messages
                     WHERE task_id = ?1 AND ordinal > ?2",
                    params![task_id, prev_end],
                )
                .map_err(io::Error::other)?;
            }
            None => {
                tx.execute(
                    "DELETE FROM runtime_work_visible_messages WHERE task_id = ?1",
                    [task_id],
                )
                .map_err(io::Error::other)?;
            }
        }
    }
    // Skip dedup when the current outgoing segment has no persisted rows yet (i.e.
    // `max_ordinal <= prev_frozen_end`); otherwise scope dedup strictly to rows
    // above `prev_frozen_end` so earlier frozen segments never mask current segment rows.
    let has_current_segment_rows = match (max_ordinal, prev_frozen_end) {
        (Some(max_ord), Some(prev_end)) => max_ord > prev_end,
        (Some(_), None) => true,
        (None, _) => false,
    };
    // For outgoing Codex segments we just retired visible tail rows above
    // `prev_frozen_end`; skip querying raw `runtime_work_messages` so hidden
    // portable shadow rows never mask freshly materialized canonical items and
    // we avoid an unnecessary DB scan.
    let mut seen_ids: HashSet<String> = if has_current_segment_rows && outgoing_runtime != "codex" {
        let dedup_limit =
            i64::try_from(messages.len().saturating_mul(2).clamp(32, 96)).unwrap_or(64);
        let floor_exclusive = prev_frozen_end.unwrap_or(-1);
        let mut stmt = tx
            .prepare_cached(
                "SELECT payload FROM runtime_work_messages
                 WHERE task_id = ?1 AND ordinal > ?2
                 ORDER BY ordinal DESC LIMIT ?3",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, floor_exclusive, dedup_limit], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .map_err(io::Error::other)?;
        let mut ids = HashSet::new();
        for row in rows {
            let bytes = row.map_err(io::Error::other)?;
            if let Some(id) = serde_json::from_slice::<MessageIdOnly>(&bytes)?.id {
                ids.insert(id);
            }
        }
        ids
    } else {
        HashSet::new()
    };
    // Keep the publish atomic. Batch adjacent rows to avoid one SQLite
    // statement per message while holding the writer lock.
    let initial = max_ordinal;
    history.data.rewind()?;
    let mut remaining = messages.iter().peekable();
    let mut buffer = Vec::new();
    while remaining.peek().is_some() {
        buffer.clear();
        let mut pending = Vec::with_capacity(64);
        while pending.len() < 64 {
            let Some(&msg) = remaining.peek() else { break };
            if !pending.is_empty() && msg.size > HISTORY_BATCH_BYTES - buffer.len() {
                break;
            }
            remaining.next();
            if msg
                .id
                .as_ref()
                .is_some_and(|id| !seen_ids.insert(id.clone()))
            {
                history.data.seek(io::SeekFrom::Current(
                    i64::try_from(msg.size).map_err(io::Error::other)?,
                ))?;
                continue;
            }
            let ordinal = max_ordinal
                .unwrap_or(-1)
                .checked_add(1)
                .ok_or_else(|| io::Error::other("Message ordinal exhausted"))?;
            max_ordinal = Some(ordinal);
            if msg.size > HISTORY_BATCH_BYTES {
                insert_large_message(tx, task_id, ordinal, msg, &mut history.data)?;
                continue;
            }
            let start = buffer.len();
            buffer.resize(start + msg.size, 0);
            history.data.read_exact(&mut buffer[start..])?;
            pending.push((ordinal, msg, start..buffer.len()));
        }
        if pending.is_empty() {
            continue;
        }
        let values = std::iter::repeat_n("(?1,?,?,?)", pending.len())
            .collect::<Vec<_>>()
            .join(",");
        let mut args: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(1 + pending.len() * 3);
        args.push(&task_id);
        let payloads: Vec<_> = pending
            .iter()
            .map(|(_, _, range)| &buffer[range.clone()])
            .collect();
        for ((ordinal, msg, _), payload) in pending.iter().zip(&payloads) {
            args.push(ordinal);
            args.push(&msg.turn_id);
            args.push(payload);
        }
        tx.prepare_cached(&format!("INSERT INTO runtime_work_messages (task_id, ordinal, turn_id, payload) VALUES {values}"))
            .and_then(|mut statement|statement.execute(args.as_slice())).map_err(io::Error::other)?;
        let values = std::iter::repeat_n("(?1,?,?)", pending.len())
            .collect::<Vec<_>>()
            .join(",");
        args.truncate(1);
        for (ordinal, msg, _) in &pending {
            args.push(ordinal);
            args.push(&msg.preview);
        }
        tx.prepare_cached(&format!(
            "INSERT INTO runtime_work_message_navigation(task_id,ordinal,preview) VALUES {values}"
        ))
        .and_then(|mut statement| statement.execute(args.as_slice()))
        .map_err(io::Error::other)?;
    }
    if max_ordinal != initial {
        tx.execute(
            "UPDATE runtime_work_tasks SET has_messages = 1 WHERE task_id = ?1",
            [task_id],
        )
        .map_err(io::Error::other)?;
    }
    Ok(max_ordinal)
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn handoff_writer_path(&self) -> io::Result<PathBuf> {
        self.connection
            .path()
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::other("Missing handoff database path"))
    }

    pub(in crate::runtime_work::store) fn navigation_page(
        &self,
        task: &str,
        after: i64,
        limit: i64,
        frozen_only: bool,
    ) -> io::Result<Vec<PreviewRow>> {
        let end = if frozen_only {
            let Some(end) = frozen_end_ordinal_in_tx(&self.connection, task)? else {
                return Ok(Vec::new());
            };
            end
        } else {
            i64::MAX
        };
        // Older databases have no preview for existing rows. Upgrade only the
        // requested page, never scan message bodies at database startup.
        let mut select = self
            .connection
            .prepare_cached(
                "SELECT v.ordinal,n.preview FROM runtime_work_visible_messages v
             LEFT JOIN runtime_work_message_navigation n
             ON n.task_id=v.task_id AND n.ordinal=v.ordinal
             WHERE v.task_id=?1 AND v.ordinal>?2 AND v.ordinal<=?3
             ORDER BY v.ordinal LIMIT ?4",
            )
            .map_err(io::Error::other)?;
        let rows = select
            .query_map(params![task, after, end, limit], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, Option<Vec<u8>>>(1)?))
            })
            .map_err(io::Error::other)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(io::Error::other)?;
        Ok(rows)
    }

    pub(in crate::runtime_work::store) fn backfill_navigation(
        &mut self,
        task: &str,
        rows: &[PreviewRow],
    ) -> io::Result<()> {
        let missing: Vec<_> = rows
            .iter()
            .filter(|(_, preview)| preview.is_none())
            .collect();
        for group in missing.chunks(32) {
            let ids: Vec<_> = group.iter().map(|row| row.0).collect();
            let tx = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(io::Error::other)?;
            {
                let mut query = tx.prepare_cached(
                    "SELECT m.ordinal,m.payload FROM json_each(?2) ids CROSS JOIN runtime_work_messages m
                     WHERE m.task_id=?1 AND m.ordinal=ids.value"
                ).map_err(io::Error::other)?;
                let mut insert=tx.prepare_cached(
                    "INSERT OR IGNORE INTO runtime_work_message_navigation(task_id,ordinal,preview) VALUES(?1,?2,?3)"
                ).map_err(io::Error::other)?;
                let mut found = query
                    .query(params![task, serde_json::to_string(&ids)?])
                    .map_err(io::Error::other)?;
                while let Some(row) = found.next().map_err(io::Error::other)? {
                    let ordinal: i64 = row.get(0).map_err(io::Error::other)?;
                    let payload: Vec<u8> = row.get(1).map_err(io::Error::other)?;
                    let preview = navigation_blob(&decode_visible_message(&payload)?)?;
                    insert
                        .execute(params![task, ordinal, preview])
                        .map_err(io::Error::other)?;
                }
            }
            tx.commit().map_err(io::Error::other)?;
        }
        Ok(())
    }

    /// Reads visible message payloads for global visible positions `[start_pos, end_pos)`
    /// via PK seeks on `runtime_work_visible_messages(task_id, position)` (`O(log N + page_size)`),
    /// returning `(raw_blobs, total_visible_count)`.
    pub(in crate::runtime_work::store) fn read_visible_message_blobs_in_position_range(
        &self,
        task_id: &str,
        start_pos: usize,
        end_pos: usize,
    ) -> io::Result<(Vec<Vec<u8>>, usize)> {
        let total =
            usize::try_from(task_message_count_in_tx(&self.connection, task_id)?).unwrap_or(0);
        let clamped_end = end_pos.min(total);
        if start_pos >= clamped_end {
            return Ok((Vec::new(), total));
        }
        let start_i64 = i64::try_from(start_pos).unwrap_or(i64::MAX);
        let end_i64 = i64::try_from(clamped_end).unwrap_or(i64::MAX);
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.payload
                 FROM runtime_work_visible_messages v
                 CROSS JOIN runtime_work_messages m
                 WHERE v.task_id = ?1 AND v.position >= ?2 AND v.position < ?3
                   AND m.task_id = v.task_id AND m.ordinal = v.ordinal
                 ORDER BY v.position ASC",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, start_i64, end_i64], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .map_err(io::Error::other)?;
        let mut out = Vec::with_capacity(clamped_end.saturating_sub(start_pos));
        for row in rows {
            out.push(row.map_err(io::Error::other)?);
        }
        Ok((out, total))
    }

    /// Single-statement `O(log N + limit)` PK seek returning the latest `limit` visible
    /// message blobs in chronological order (`ORDER BY v.position DESC LIMIT ?2`, then
    /// reversed in memory).
    pub(in crate::runtime_work::store) fn read_visible_message_blobs_tail(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Vec<u8>>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.payload
                 FROM runtime_work_visible_messages v
                 CROSS JOIN runtime_work_messages m
                 WHERE v.task_id = ?1
                   AND m.task_id = v.task_id AND m.ordinal = v.ordinal
                 ORDER BY v.position DESC
                 LIMIT ?2",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, limit as i64], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .map_err(io::Error::other)?;
        let mut out = Vec::with_capacity(limit.min(32));
        for row in rows {
            out.push(row.map_err(io::Error::other)?);
        }
        out.reverse();
        Ok(out)
    }

    pub(in crate::runtime_work::store) fn first_frozen_message_id(
        &self,
        task_id: &str,
    ) -> io::Result<Option<String>> {
        let Some((frozen_end, count)) =
            super::handoff_segments::frozen_end_and_count_in_tx(&self.connection, task_id)?
        else {
            return Ok(None);
        };
        if count == 0 {
            return Ok(None);
        }
        first_frozen_message_id_in_tx(&self.connection, task_id, frozen_end)
    }

    /// Reads up to `limit` visible frozen predecessor-segment message blobs strictly
    /// older than `before_ordinal` (or up to `frozen_end` when `before_ordinal` is
    /// `None`), returning raw `(ordinal, position, payload_bytes)` in ASC order plus `has_more`.
    /// Joins `runtime_work_visible_messages` (`UNIQUE(task_id, ordinal)`) so retired
    /// turn revisions and superseded portable shadow rows are excluded in
    /// O(log N + page_size) and JSON parsing happens outside the global SQLite mutex.
    pub(in crate::runtime_work::store) fn read_frozen_handoff_message_blobs_before(
        &self,
        task_id: &str,
        before_ordinal: Option<i64>,
        limit: usize,
    ) -> io::Result<(Vec<FrozenMessageBlob>, bool)> {
        let Some(frozen_end) = frozen_end_ordinal_in_tx(&self.connection, task_id)? else {
            return Ok((Vec::new(), false));
        };
        let upper_bound = match before_ordinal {
            Some(before) => before.saturating_sub(1).min(frozen_end),
            None => frozen_end,
        };
        if upper_bound < 0 {
            return Ok((Vec::new(), false));
        }
        let requested = limit.max(1);
        let cap = i64::try_from(requested).map_err(io::Error::other)?;
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.ordinal, v.position, m.payload
                 FROM runtime_work_visible_messages v
                 CROSS JOIN runtime_work_messages m
                 WHERE v.task_id = ?1 AND v.ordinal <= ?2
                   AND m.task_id = v.task_id AND m.ordinal = v.ordinal
                 ORDER BY v.ordinal DESC LIMIT ?3",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, upper_bound, cap], |row| {
                let ord: i64 = row.get(0)?;
                let position: i64 = row.get(1)?;
                let bytes: Vec<u8> = row.get(2)?;
                Ok((ord, position, bytes))
            })
            .map_err(io::Error::other)?;
        let mut out = rows
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(io::Error::other)?;
        // Visible positions are dense even when physical ordinals have gaps.
        let has_more = out.last().is_some_and(|(_, position, _)| *position > 0);
        out.reverse();
        Ok((out, has_more))
    }

    /// Reads matching `runtime_work_presentations` blobs for the given `client_id`s
    /// using the `runtime_work_presentation_id(task_id, client_id, ordinal)` index
    /// (`O(K * log P)`), returning raw bytes for off-lock JSON deserialization.
    pub(in crate::runtime_work::store) fn read_presentation_blobs_for_client_ids(
        &self,
        task_id: &str,
        client_ids_json: &str,
    ) -> io::Result<Vec<Vec<u8>>> {
        let mut stmt = self
            .connection
            .prepare_cached(PRESENTATIONS_FOR_PAGE)
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, client_ids_json], |row| {
                row.get::<_, Option<Vec<u8>>>(0)
            })
            .map_err(io::Error::other)?;
        rows.filter_map(Result::transpose)
            .collect::<rusqlite::Result<_>>()
            .map_err(io::Error::other)
    }
}

pub(super) const PRESENTATIONS_FOR_PAGE: &str = "SELECT (SELECT payload FROM runtime_work_presentations INDEXED BY runtime_work_presentation_id WHERE task_id = ?1 AND client_id = ids.value ORDER BY ordinal DESC LIMIT 1) FROM json_each(?2) AS ids";
