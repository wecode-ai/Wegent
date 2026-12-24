// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Deserialize)]
struct MessageIdOnly<'a> {
    #[serde(default)]
    id: Option<&'a str>,
}

/// Pre-serialized message row prepared outside the SQLite mutex/transaction.
pub(in crate::runtime_work::store) struct PreparedMaterializedMessage {
    pub(super) id: Option<String>,
    pub(super) turn_id: Option<String>,
    pub(super) payload: Vec<u8>,
}

pub(in crate::runtime_work::store) fn prepare_materialized_messages(
    messages: &[Value],
) -> io::Result<Vec<PreparedMaterializedMessage>> {
    let mut prepared = Vec::with_capacity(messages.len());
    for msg in messages {
        let id = msg.get("id").and_then(Value::as_str).map(str::to_owned);
        let turn_id = msg
            .get("turnId")
            .or_else(|| msg.get("turn_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let payload = serde_json::to_vec(msg)?;
        prepared.push(PreparedMaterializedMessage {
            id,
            turn_id,
            payload,
        });
    }
    Ok(prepared)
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
            "SELECT m.payload
             FROM runtime_work_visible_messages v
             CROSS JOIN runtime_work_messages m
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
    Ok(bytes.and_then(|raw| {
        serde_json::from_slice::<MessageIdOnly<'_>>(&raw)
            .ok()
            .and_then(|msg| msg.id.map(str::to_owned))
    }))
}

pub(super) fn materialize_messages_in_tx(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
    outgoing_runtime: &str,
    prev_frozen_end: Option<i64>,
    messages: &[PreparedMaterializedMessage],
) -> io::Result<Option<i64>> {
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
        rows.filter_map(Result::ok)
            .filter_map(|bytes| {
                serde_json::from_slice::<MessageIdOnly<'_>>(&bytes)
                    .ok()
                    .and_then(|msg| msg.id.map(str::to_owned))
            })
            .collect()
    } else {
        HashSet::new()
    };
    let mut insert = tx
        .prepare_cached(
            "INSERT INTO runtime_work_messages (task_id, ordinal, turn_id, payload)
             VALUES (?1, ?2, ?3, ?4)",
        )
        .map_err(io::Error::other)?;
    let mut inserted_count = 0_i64;
    for msg in messages {
        if let Some(id) = msg.id.as_deref() {
            if !seen_ids.insert(id.to_owned()) {
                continue;
            }
        }
        let next_ordinal = max_ordinal.map_or(0, |ord| ord + 1);
        insert
            .execute(params![
                task_id,
                next_ordinal,
                msg.turn_id.as_deref(),
                msg.payload.as_slice()
            ])
            .map_err(io::Error::other)?;
        max_ordinal = Some(next_ordinal);
        inserted_count += 1;
    }
    if inserted_count > 0 {
        tx.execute(
            "UPDATE runtime_work_tasks SET has_messages = 1 WHERE task_id = ?1",
            [task_id],
        )
        .map_err(io::Error::other)?;
    }
    Ok(max_ordinal)
}

impl TaskDatabase {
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
    /// `None`), returning raw `(ordinal, payload_bytes)` in ASC order plus `has_more`.
    /// Joins `runtime_work_visible_messages` (`UNIQUE(task_id, ordinal)`) so retired
    /// turn revisions and superseded portable shadow rows are excluded in
    /// O(log N + page_size) and JSON parsing happens outside the global SQLite mutex.
    pub(in crate::runtime_work::store) fn read_frozen_handoff_message_blobs_before(
        &self,
        task_id: &str,
        before_ordinal: Option<i64>,
        limit: usize,
    ) -> io::Result<(Vec<(i64, Vec<u8>)>, bool)> {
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
        let cap = i64::try_from(requested.saturating_add(1)).unwrap_or(201);
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.ordinal, m.payload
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
                let bytes: Vec<u8> = row.get(1)?;
                Ok((ord, bytes))
            })
            .map_err(io::Error::other)?;
        let mut out = Vec::new();
        let mut fetched = 0usize;
        for row in rows {
            let (ord, bytes) = row.map_err(io::Error::other)?;
            fetched += 1;
            if fetched > requested {
                continue;
            }
            out.push((ord, bytes));
        }
        let has_more = fetched > requested;
        out.reverse();
        Ok((out, has_more))
    }

    /// Reads matching `runtime_work_presentations` blobs for the given `client_id`s
    /// using the `runtime_work_presentation_id(task_id, client_id, ordinal)` index
    /// (`O(K * log P)`), returning raw bytes for off-lock JSON deserialization.
    pub(in crate::runtime_work::store) fn read_presentation_blobs_for_client_ids(
        &self,
        task_id: &str,
        client_ids: &[String],
    ) -> io::Result<Vec<Vec<u8>>> {
        if client_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT payload FROM runtime_work_presentations INDEXED BY runtime_work_presentation_id
                 WHERE task_id = ?1 AND client_id = ?2
                 ORDER BY ordinal DESC LIMIT 1",
            )
            .map_err(io::Error::other)?;
        let mut out = Vec::with_capacity(client_ids.len());
        for client_id in client_ids {
            if let Some(bytes) = stmt
                .query_row(params![task_id, client_id], |row| row.get::<_, Vec<u8>>(0))
                .optional()
                .map_err(io::Error::other)?
            {
                out.push(bytes);
            }
        }
        Ok(out)
    }

    /// Reads all persisted `runtime_work_presentations` blobs for `task_id` (bounded
    /// to recent 512 entries) so `materialize_codex_segment_messages` can bind
    /// `clientUserMessageId` onto native Codex user items before materializing them.
    pub(in crate::runtime_work::store) fn read_task_presentation_blobs(
        &self,
        task_id: &str,
    ) -> io::Result<Vec<Vec<u8>>> {
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT payload FROM runtime_work_presentations
                 WHERE task_id = ?1
                 ORDER BY ordinal DESC LIMIT 512",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map([task_id], |row| row.get::<_, Vec<u8>>(0))
            .map_err(io::Error::other)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(io::Error::other)?);
        }
        out.reverse();
        Ok(out)
    }

    pub(in crate::runtime_work::store) fn read_recent_message_blobs(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Vec<u8>>> {
        let cap = i64::try_from(limit.max(1)).unwrap_or(64);
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.payload
                 FROM runtime_work_visible_messages v
                 CROSS JOIN runtime_work_messages m
                 WHERE v.task_id = ?1
                   AND m.task_id = v.task_id AND m.ordinal = v.ordinal
                 ORDER BY v.ordinal DESC LIMIT ?2",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, cap], |row| row.get::<_, Vec<u8>>(0))
            .map_err(io::Error::other)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(io::Error::other)?);
        }
        out.reverse();
        Ok(out)
    }

    pub(in crate::runtime_work::store) fn read_first_message_blobs(
        &self,
        task_id: &str,
        limit: usize,
    ) -> io::Result<Vec<Vec<u8>>> {
        let cap = i64::try_from(limit.max(1)).unwrap_or(16);
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT m.payload
                 FROM runtime_work_visible_messages v
                 CROSS JOIN runtime_work_messages m
                 WHERE v.task_id = ?1
                   AND m.task_id = v.task_id AND m.ordinal = v.ordinal
                 ORDER BY v.ordinal ASC LIMIT ?2",
            )
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, cap], |row| row.get::<_, Vec<u8>>(0))
            .map_err(io::Error::other)?;
        rows.map(|row| row.map_err(io::Error::other)).collect()
    }
}
