// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::portable_handoff::{
    apply_segment_label, estimate_tokens, truncate_head_tail,
};
use serde_json::value::RawValue;
use std::io::{Read, Seek, Write};

const HISTORY_BATCH_BYTES: usize = 2 * 1024 * 1024;
const HISTORY_BATCH_ROWS: usize = 64;
pub(super) const NAVIGATION_PAGE: &str =
    "SELECT v.ordinal,n.preview FROM runtime_work_visible_messages v
    LEFT JOIN runtime_work_message_navigation n
    ON n.task_id=v.task_id AND n.ordinal=v.ordinal
    WHERE v.task_id=?1 AND v.ordinal>?2 AND v.ordinal<=?3
    ORDER BY v.ordinal LIMIT ?4";
const VISIBLE_TAIL: &str = "SELECT m.payload, v.ordinal, v.position
    FROM runtime_work_visible_messages v
    CROSS JOIN runtime_work_messages m
    WHERE v.task_id=?1 AND m.task_id=v.task_id AND m.ordinal=v.ordinal
    ORDER BY v.position DESC LIMIT ?2";
const FROZEN_TAIL: &str = "SELECT m.payload, v.ordinal, v.position
    FROM runtime_work_visible_messages v
    CROSS JOIN runtime_work_messages m
    WHERE v.task_id=?1 AND v.ordinal<=?3 AND m.task_id=v.task_id AND m.ordinal=v.ordinal
    ORDER BY v.ordinal DESC LIMIT ?2";

type FrozenMessageBlob = (i64, i64, Vec<u8>);
type PreviewRow = (i64, Option<Vec<u8>>);

// Navigation normalizes whitespace and clips prompts to 96 characters. It cannot
// stand in for the original text, command outcomes or attachment counts. Borrow
// JSON slices from the current SQLite row so tool results never become Values.
fn handoff_context_message(bytes: &[u8], token_cap: usize) -> io::Result<Value> {
    let fields: HashMap<String, &RawValue> = serde_json::from_slice(bytes)?;
    let mut message = serde_json::Map::new();
    for (key, raw) in fields {
        let field = match key.as_str() {
            "id"
            | "role"
            | "suppressedUserMessage"
            | "status"
            | "modelLabel"
            | "model_label"
            | "modelName"
            | "content"
            | "text" => serde_json::from_str(raw.get())?,
            "attachments" | "images" | "questionReplies" if raw.get().starts_with('[') => {
                let items: Vec<serde::de::IgnoredAny> = serde_json::from_str(raw.get())?;
                Value::Array(vec![Value::Null; items.len()])
            }
            "attachments" | "images" => serde_json::from_str(raw.get())?,
            "blocks" | "fileChanges" | "file_changes" if raw.get().starts_with('[') => {
                handoff_outcome_fields(raw, key == "blocks")?
            }
            _ => continue,
        };
        message.insert(key, field);
    }
    let mut message = Value::Object(message);
    validate_visible_message(&message)?;
    for key in ["content", "text"] {
        if let Some(Value::String(text)) = message.get_mut(key) {
            if estimate_tokens(text) > token_cap {
                *text = truncate_head_tail(text.trim(), token_cap);
            }
        }
    }
    Ok(message)
}

fn handoff_outcome_fields(raw: &RawValue, blocks: bool) -> io::Result<Value> {
    let keys: &[&str] = if blocks {
        &["command", "title", "exitCode", "exit_code"]
    } else {
        &["path", "kind"]
    };
    let items: Vec<&RawValue> = serde_json::from_str(raw.get())?;
    let nonempty = !items.is_empty();
    let mut projected = Vec::new();
    for item in items {
        if !item.get().starts_with('{') {
            if !blocks {
                projected.push(Value::Null);
            }
            continue;
        }
        let fields: HashMap<String, &RawValue> = serde_json::from_str(item.get())?;
        let mut outcome = serde_json::Map::new();
        if blocks {
            let Some(kind) = fields.get("type") else {
                continue;
            };
            let kind: Value = serde_json::from_str(kind.get())?;
            if !matches!(kind.as_str(), Some("command" | "exec")) {
                continue;
            }
            outcome.insert("type".into(), kind);
        }
        for key in keys {
            if let Some(field) = fields.get(*key) {
                outcome.insert((*key).into(), serde_json::from_str(field.get())?);
            }
        }
        projected.push(Value::Object(outcome));
    }
    // A user message consisting only of rich blocks is still a valid prompt.
    if blocks && nonempty && projected.is_empty() {
        projected.push(Value::Null);
    }
    Ok(Value::Array(projected))
}

#[derive(Deserialize)]
struct MessageIdOnly {
    #[serde(default)]
    id: Option<String>,
}

// Bindings and bodies are retained for at most one batch. Oversized bodies
// spill to an anonymous file for incremental SQLite BLOB writes.
struct PreparedMaterializedMessage {
    id: Option<String>,
    turn_id: Option<String>,
    size: usize,
    preview: Vec<u8>,
}

pub(in crate::runtime_work) struct PreparedHistory {
    rows: Vec<PreparedMaterializedMessage>,
    data: tempfile::SpooledTempFile,
    staged_rows: usize,
    writer: Option<TaskDatabase>,
}

impl Default for PreparedHistory {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            data: tempfile::spooled_tempfile(HISTORY_BATCH_BYTES),
            staged_rows: 0,
            writer: None,
        }
    }
}

impl PreparedHistory {
    pub(in crate::runtime_work) fn bulk(&self) -> bool {
        self.writer.is_some() || self.batch_full()
    }

    fn batch_full(&self) -> bool {
        self.rows.len() >= HISTORY_BATCH_ROWS || self.data.is_rolled()
    }

    pub(in crate::runtime_work) fn stage_batch(
        &mut self,
        store: &RuntimeWorkStore,
    ) -> io::Result<()> {
        if !self.batch_full() {
            return Ok(());
        }
        if self.writer.is_none() {
            let path = store
                .sqlite
                .as_ref()
                .ok_or_else(|| io::Error::other("Missing handoff database"))?
                .lock()
                .map_err(|_| io::Error::other("Runtime work storage lock is poisoned"))?
                .database
                .handoff_writer_path()?;
            let writer = TaskDatabase::open_migrated(&path)?
                .ok_or_else(|| io::Error::other("Missing handoff database"))?;
            // This connection is private to one export. Only its TEMP database
            // is written until the task and generation fences pass.
            writer
                .connection
                .execute_batch(
                    "CREATE TEMP TABLE handoff_history(
                    id TEXT UNIQUE, turn_id TEXT, preview BLOB NOT NULL, payload BLOB NOT NULL
                 ) STRICT",
                )
                .map_err(io::Error::other)?;
            self.writer = Some(writer);
        }
        self.flush_batch()
    }

    fn flush_batch(&mut self) -> io::Result<()> {
        let writer = self
            .writer
            .as_mut()
            .ok_or_else(|| io::Error::other("Missing handoff writer"))?;
        self.data.rewind()?;
        let tx = writer.connection.transaction().map_err(io::Error::other)?;
        let staged = stage_messages(&tx, &self.rows, &mut self.data)?;
        tx.commit().map_err(io::Error::other)?;
        self.staged_rows += staged;
        self.rows.clear();
        self.data = tempfile::spooled_tempfile(HISTORY_BATCH_BYTES);
        Ok(())
    }

    pub(in crate::runtime_work::store) fn take_writer(
        &mut self,
        store: &RuntimeWorkStore,
    ) -> io::Result<Option<TaskDatabase>> {
        self.stage_batch(store)?;
        if self.writer.is_some() && !self.rows.is_empty() {
            self.flush_batch()?;
        }
        Ok(self.writer.take())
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

// SQLite assigns dense rowids to retained messages. The unique key covers
// duplicate presentation IDs across batches without a second in-memory index.
fn stage_messages(
    tx: &rusqlite::Transaction<'_>,
    mut rows: &[PreparedMaterializedMessage],
    source: &mut (impl Read + Seek),
) -> io::Result<usize> {
    let mut added = 0;
    let mut buffer = Vec::new();
    while let Some(first) = rows.first() {
        if first.size > HISTORY_BATCH_BYTES {
            added += stage_large_message(tx, first, source)?;
            rows = &rows[1..];
            continue;
        }
        buffer.clear();
        let mut pending = Vec::with_capacity(HISTORY_BATCH_ROWS);
        for msg in rows.iter().take(HISTORY_BATCH_ROWS) {
            let start = buffer.len();
            if msg.size > HISTORY_BATCH_BYTES - start {
                break;
            }
            buffer.resize(start + msg.size, 0);
            pending.push((msg, start..buffer.len()));
        }
        source.read_exact(&mut buffer)?;
        let values = std::iter::repeat_n("(?,?,?,?)", pending.len())
            .collect::<Vec<_>>()
            .join(",");
        let payloads: Vec<_> = pending
            .iter()
            .map(|(_, range)| &buffer[range.clone()])
            .collect();
        let mut args: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(pending.len() * 4);
        for ((msg, _), payload) in pending.iter().zip(&payloads) {
            args.push(&msg.id);
            args.push(&msg.turn_id);
            args.push(&msg.preview);
            args.push(payload);
        }
        added += tx
            .prepare_cached(&format!(
                "INSERT INTO temp.handoff_history(id,turn_id,preview,payload)
             VALUES {values} ON CONFLICT(id) DO NOTHING"
            ))
            .and_then(|mut stmt| stmt.execute(args.as_slice()))
            .map_err(io::Error::other)?;
        rows = &rows[pending.len()..];
    }
    Ok(added)
}

// The canonical table is WITHOUT ROWID. Populate oversized temporary rows
// incrementally before the main transaction, then let SQLite copy them.
fn stage_large_message(
    tx: &rusqlite::Transaction<'_>,
    msg: &PreparedMaterializedMessage,
    source: &mut (impl Read + Seek),
) -> io::Result<usize> {
    let inserted = tx
        .execute(
            "INSERT INTO temp.handoff_history(id,turn_id,preview,payload)
         VALUES(?1,?2,?3,zeroblob(?4)) ON CONFLICT(id) DO NOTHING",
            params![msg.id, msg.turn_id, msg.preview, msg.size],
        )
        .map_err(io::Error::other)?;
    if inserted == 0 {
        source.seek(io::SeekFrom::Current(
            i64::try_from(msg.size).map_err(io::Error::other)?,
        ))?;
        return Ok(0);
    }
    let mut blob = tx
        .blob_open(
            rusqlite::DatabaseName::Temp,
            "handoff_history",
            "payload",
            tx.last_insert_rowid(),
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
    Ok(1)
}

fn publish_staged(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
    prior: Option<i64>,
    count: usize,
) -> io::Result<i64> {
    let base = prior.unwrap_or(-1);
    let end = base
        .checked_add(i64::try_from(count).map_err(io::Error::other)?)
        .ok_or_else(|| io::Error::other("Message ordinal exhausted"))?;
    for sql in [
        "INSERT INTO runtime_work_messages(task_id,ordinal,turn_id,payload)
         SELECT ?1,?2+rowid,turn_id,payload FROM temp.handoff_history ORDER BY rowid",
        "INSERT INTO runtime_work_message_navigation(task_id,ordinal,preview)
         SELECT ?1,?2+rowid,preview FROM temp.handoff_history ORDER BY rowid",
    ] {
        if tx
            .execute(sql, params![task_id, base])
            .map_err(io::Error::other)?
            != count
        {
            return Err(io::Error::other("Incomplete staged history"));
        }
    }
    Ok(end)
}

// A small export fits in one in-memory batch. Keep it on the existing
// connection and avoid opening a second database or creating a TEMP table.
fn publish_inline(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
    prior: Option<i64>,
    history: &mut PreparedHistory,
) -> io::Result<i64> {
    let mut ordinal = prior.unwrap_or(-1);
    let mut seen = HashSet::new();
    let mut pending = Vec::with_capacity(history.rows.len());
    let mut buffer = Vec::new();
    history.data.rewind()?;
    for msg in &history.rows {
        if msg.id.as_ref().is_some_and(|id| !seen.insert(id)) {
            history.data.seek(io::SeekFrom::Current(
                i64::try_from(msg.size).map_err(io::Error::other)?,
            ))?;
            continue;
        }
        ordinal = ordinal
            .checked_add(1)
            .ok_or_else(|| io::Error::other("Message ordinal exhausted"))?;
        let start = buffer.len();
        buffer.resize(start + msg.size, 0);
        history.data.read_exact(&mut buffer[start..])?;
        pending.push((ordinal, msg, start..buffer.len()));
    }
    let values = std::iter::repeat_n("(?1,?,?,?)", pending.len())
        .collect::<Vec<_>>()
        .join(",");
    let payloads: Vec<_> = pending
        .iter()
        .map(|(_, _, range)| &buffer[range.clone()])
        .collect();
    let mut args: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(1 + pending.len() * 3);
    args.push(&task_id);
    for ((ordinal, msg, _), payload) in pending.iter().zip(&payloads) {
        args.push(ordinal);
        args.push(&msg.turn_id);
        args.push(payload);
    }
    tx.prepare_cached(&format!(
        "INSERT INTO runtime_work_messages(task_id,ordinal,turn_id,payload) VALUES {values}"
    ))
    .and_then(|mut stmt| stmt.execute(args.as_slice()))
    .map_err(io::Error::other)?;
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
    .and_then(|mut stmt| stmt.execute(args.as_slice()))
    .map_err(io::Error::other)?;
    Ok(ordinal)
}

pub(super) fn materialize_messages_in_tx(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
    outgoing_runtime: &str,
    prev_frozen_end: Option<i64>,
    history: &mut PreparedHistory,
) -> io::Result<Option<i64>> {
    let prior: Option<i64> = tx
        .prepare_cached("SELECT MAX(ordinal) FROM runtime_work_messages WHERE task_id = ?1")
        .map_err(io::Error::other)?
        .query_row([task_id], |row| row.get(0))
        .map_err(io::Error::other)?;
    // Shell runtimes already own their durable messages and never export rows.
    if history.rows.is_empty() && history.staged_rows == 0 {
        return Ok(prior);
    }
    if !crate::runtime_work::util::is_codex_runtime(outgoing_runtime)
        || (history.staged_rows != 0 && !history.rows.is_empty())
    {
        return Err(io::Error::other("Invalid prepared Codex history"));
    }
    // Hide portable shadow rows for this segment only. Their physical rows
    // remain intact for portable feed foreign keys.
    let floor = prev_frozen_end.unwrap_or(-1);
    if prior.is_some_and(|ordinal| ordinal > floor) {
        tx.execute(
            "DELETE FROM runtime_work_visible_messages WHERE task_id = ?1 AND ordinal > ?2",
            params![task_id, floor],
        )
        .map_err(io::Error::other)?;
    }
    let end = if history.staged_rows == 0 {
        publish_inline(tx, task_id, prior, history)?
    } else {
        publish_staged(tx, task_id, prior, history.staged_rows)?
    };
    tx.execute(
        "UPDATE runtime_work_tasks SET has_messages = 1 WHERE task_id = ?1",
        [task_id],
    )
    .map_err(io::Error::other)?;
    Ok(Some(end))
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn read_handoff_context_tail(
        path: &Path,
        task: &str,
        limit: usize,
        frozen_only: bool,
        token_cap: usize,
    ) -> io::Result<(Vec<Value>, usize)> {
        // Stream the selected rows on a private snapshot. Never hold the shared
        // database mutex while reading or projecting a large provider payload.
        let mut reader =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(io::Error::other)?;
        let tx = reader.transaction().map_err(io::Error::other)?;
        let end = if frozen_only {
            let Some((end, count)) =
                super::handoff_segments::frozen_end_and_count_in_tx(&tx, task)?
            else {
                return Ok((Vec::new(), 0));
            };
            if limit == 0 {
                return Ok((Vec::new(), count));
            }
            Some(end)
        } else {
            None
        };
        // Read only the recent segment boundaries, including the active one.
        // Empty segments may exhaust this window. Leave unknown speakers neutral.
        let mut labels = tx
            .prepare(
                "SELECT start_ordinal, CASE WHEN ended_at IS NULL THEN ?3 ELSE end_ordinal END,
                    model_label FROM runtime_work_handoff_segments
             WHERE task_id=?1 ORDER BY segment_seq DESC LIMIT ?2",
            )
            .map_err(io::Error::other)?;
        let labels = labels
            .query_map(params![task, limit.saturating_add(1), i64::MAX], |row| {
                Ok((
                    row.get::<_, Option<i64>>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(io::Error::other)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(io::Error::other)?;
        let mut labels = labels.into_iter().peekable();
        let mut statement = tx
            .prepare(if frozen_only {
                FROZEN_TAIL
            } else {
                VISIBLE_TAIL
            })
            .map_err(io::Error::other)?;
        let mut rows = match end {
            Some(end) => statement.query(params![task, limit, end]),
            None => statement.query(params![task, limit]),
        }
        .map_err(io::Error::other)?;
        let mut messages = Vec::new();
        let mut earlier = 0;
        while let Some(row) = rows.next().map_err(io::Error::other)? {
            let ordinal: i64 = row.get(1).map_err(io::Error::other)?;
            // Visible positions are dense and zero-based, even after an edit.
            earlier = row.get(2).map_err(io::Error::other)?;
            let payload = row
                .get_ref(0)
                .map_err(io::Error::other)?
                .as_blob()
                .map_err(io::Error::other)?;
            let mut message = handoff_context_message(payload, token_cap)?;
            while labels
                .peek()
                .is_some_and(|(start, _, _)| start.is_some_and(|s| s > ordinal))
            {
                labels.next();
            }
            if let Some((Some(start), Some(end), label)) = labels.peek() {
                if (*start..=*end).contains(&ordinal) {
                    apply_segment_label(&mut message, label);
                }
            }
            messages.push(message);
        }
        messages.reverse();
        Ok((messages, earlier))
    }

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
            .prepare_cached(NAVIGATION_PAGE)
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
            .prepare_cached(VISIBLE_TAIL)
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
